import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  createSummaryStore,
  nodeIo,
  summarySessionDir,
  summaryBlocksOf,
  visibleTextOf,
  SUMMARY_TYPE,
} from '../src/summary/index.js';
import { STATE_FILE_NAME, RETENTION_FILE_NAME } from '../src/summary/constants.js';
import { makeTempRoot, textBlocks } from './summary-helpers.mjs';

const DAY = 86400000;
const T0 = 1_800_000_000_000; // 固定宿主时间基准
const S1 = 'session-main-0001';
const S2 = 'session-main-0002';

function statePath(root, sessionId) {
  return path.join(summarySessionDir(root, sessionId), STATE_FILE_NAME);
}
function retentionPath(root, sessionId) {
  return path.join(summarySessionDir(root, sessionId), RETENTION_FILE_NAME);
}

async function withRoot(fn) {
  const root = await makeTempRoot();
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function wrapIo(overrides) {
  return { ...nodeIo, ...overrides };
}

test('完整原样：多块、首尾空白换行、>8000、<!--、假凭据样式、CJK、特殊字符', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const blocks = [
      { type: 'text', text: '\n  leading whitespace\n' },
      { type: 'text', text: '<!-- not a comment -->\n' },
      { type: 'text', text: 'fake credential: sk-TEST-0000000000000000\n' },
      { type: 'text', text: `中间 CJK 片段\n${'长'.repeat(8200)}\n` },
      { type: 'text', text: '尾部标记 TAIL_MARKER_✓ <>&"\'\\ \u0000 \u2028 end\n\n' },
    ];
    const appended = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks });
    assert.equal(appended.status, 'success');
    assert.equal(appended.visible, true);
    const detail = await store.query(S1, { ids: [appended.entry.id] });
    assert.equal(detail.ok, true);
    assert.equal(detail.count, 1);
    const got = detail.entries[0];
    assert.deepEqual(got.blocks, blocks);
    assert.equal(got.text, visibleTextOf(blocks));
    assert.equal(got.type, SUMMARY_TYPE);
    assert.equal(got.title, '摘要');
    assert.equal(got.title.includes('CJK'), false);
    assert.equal(got.text.length, blocks.reduce((n, b) => n + b.text.length, 0));
    assert.ok(got.text.length > 8000);
    // 搜索尾部词句命中，列表不携带正文
    const list = await store.query(S1, { text: 'tail_marker_✓', type: '摘要' });
    assert.equal(list.count, 1);
    assert.equal(list.entries[0].id, appended.entry.id);
    assert.equal('text' in list.entries[0], false);
    assert.equal('blocks' in list.entries[0], false);
    assert.equal(JSON.stringify(list.entries).includes('TAIL_MARKER'), false);
    // CJK 中段命中
    const cjk = await store.query(S1, { text: '中间 cjk 片段' });
    assert.equal(cjk.count, 1);
    // 首尾空白不用于搜索，但纯内部词仍可命中
    const ws = await store.query(S1, { text: '   leading whitespace   ' });
    assert.equal(ws.count, 1);
    // 存储文件本身包含原文
    const raw = await fs.readFile(statePath(root, S1), 'utf8');
    assert.ok(raw.includes('TAIL_MARKER_✓'));
  });
});

test('未知非 text 块原样保留在 blocks，不静默丢失；text 投影只取 text 块', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const blocks = [
      { type: 'text', text: 'A' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
      { type: 'unknown_block', payload: { nested: [1, 2, null] } },
      { type: 'text', text: 'B' },
    ];
    const res = await store.append(S1, { cycle: 'c-mixed', hostTime: T0, blocks });
    assert.equal(res.status, 'success');
    const detail = await store.query(S1, { ids: [res.entry.id] });
    assert.deepEqual(detail.entries[0].blocks, blocks);
    assert.equal(detail.entries[0].text, 'AB');
  });
});

test('summaryBlocksOf 归一：数组原样、字符串兼容包装、其他 null', () => {
  const blocks = textBlocks('x', 'y');
  assert.equal(summaryBlocksOf(blocks), blocks);
  assert.deepEqual(summaryBlocksOf('abc'), [{ type: 'text', text: 'abc' }]);
  assert.equal(summaryBlocksOf(null), null);
  assert.equal(summaryBlocksOf({ text: 'abc' }), null);
});

test('追加/去重/排序/隔离：不同 cycle 同文各一条、同 cycle 恰一、跨会话隔离', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const same = textBlocks('同一段正文 same text');
    const a = await store.append(S1, { cycle: 'c1', hostTime: T0 - 2000, blocks: same });
    const b = await store.append(S1, { cycle: 'c2', hostTime: T0 - 1000, blocks: same });
    assert.equal(a.status, 'success');
    assert.equal(b.status, 'success');
    assert.notEqual(a.entry.id, b.entry.id);
    const dup = await store.append(S1, { cycle: 'c1', hostTime: T0 - 500, blocks: textBlocks('不同正文') });
    assert.equal(dup.ok, true);
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    assert.equal(dup.entry.id, a.entry.id);
    assert.equal(dup.entry.cycle, 'c1');
    const other = await store.append(S2, { cycle: 'c1', hostTime: T0 - 300, blocks: same });
    assert.equal(other.status, 'success');
    assert.notEqual(other.entry.id, a.entry.id);
    const list1 = await store.query(S1, {});
    assert.equal(list1.count, 2);
    assert.deepEqual(list1.entries.map((e) => e.id), [b.entry.id, a.entry.id]); // 新→旧
    assert.equal(list1.entries.every((e) => e.type === '摘要' && e.title === '摘要'), true);
    assert.equal(list1.entries.some((e) => 'text' in e || 'blocks' in e), false);
    const list2 = await store.query(S2, {});
    assert.equal(list2.count, 1);
    assert.equal(list2.entries[0].id, other.entry.id);
    // 跨会话 ids 取不到
    const cross = await store.query(S2, { ids: [a.entry.id, b.entry.id] });
    assert.equal(cross.count, 0);
    // 重开后仍去重
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const dup2 = await reopened.append(S1, { cycle: 'c2', hostTime: T0, blocks: same });
    assert.equal(dup2.status, 'already');
    assert.equal(dup2.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 2);
  });
});

test('按 hostTime 排序与到期，不随保存/访问时间变化（clock 故意相反）', async () => {
  await withRoot(async (root) => {
    let now = T0;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    const older = await store.append(S1, { cycle: 'c-old', hostTime: T0 - 10 * DAY, blocks: textBlocks('old') });
    now = T0 - 100 * DAY; // 保存/访问时间故意远早
    const newer = await store.append(S1, { cycle: 'c-new', hostTime: T0 - DAY, blocks: textBlocks('new') });
    now = T0;
    const list = await store.query(S1, {});
    assert.deepEqual(list.entries.map((e) => e.id), [newer.entry.id, older.entry.id]);
    // 默认 T=30 天：10 天与 1 天都未过期
    assert.equal(list.count, 2);
    // 推进到第 30 天边界：old 恰好到期，new 仍留
    now = T0 - 10 * DAY + 30 * DAY;
    const after = await store.query(S1, {});
    assert.deepEqual(after.entries.map((e) => e.id), [newer.entry.id]);
    assert.deepEqual(after.removed.map((r) => r.id), [older.entry.id]);
    assert.equal(after.removed[0].reason, 'ttl');
  });
});

test('保留默认 30/100：未设置时 getRetention 不写文件；写入超 N 清最旧', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const initial = await store.getRetention(S1);
    assert.deepEqual(initial, { ok: true, status: 'success', T: '30', N: '100', explicitT: false, explicitN: false });
    await assert.rejects(fs.stat(retentionPath(root, S1)), { code: 'ENOENT' });
    await store.setRetention(S1, { N: '2' });
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await store.append(S1, { cycle: `n${i}`, hostTime: T0 - (10 - i) * 1000, blocks: textBlocks(`b${i}`) });
      assert.equal(r.status, 'success');
      ids.push(r.entry.id);
    }
    const list = await store.query(S1, {});
    assert.equal(list.count, 2);
    assert.deepEqual(list.entries.map((e) => e.id), [ids[2], ids[1]]);
    assert.equal((await store.query(S1, { ids: [ids[0]] })).count, 0);
    // tombstone 存在且无正文
    const raw = JSON.parse(await fs.readFile(statePath(root, S1), 'utf8'));
    assert.deepEqual(raw.tombstones, [{ cycle: 'n0', status: 'deleted' }]);
    assert.equal(raw.live.length, 2);
  });
});

test('T 与 N 独立越界；改 T/N 立即全量重估；reset 只回当前会话默认', async () => {
  await withRoot(async (root) => {
    const now = T0;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    // S1 与 S2 各自显式值
    await store.setRetention(S2, { T: '9', N: '9' });
    for (let i = 0; i < 4; i += 1) {
      await store.append(S1, { cycle: `t${i}`, hostTime: T0 - (4 - i) * DAY, blocks: textBlocks(`body-${i}`) });
    }
    // 仅 N 越界
    const setN = await store.setRetention(S1, { N: '3' });
    assert.equal(setN.ok, true);
    assert.equal(setN.removed.length, 1);
    assert.equal(setN.removed[0].cycle, 't0');
    assert.equal((await store.query(S1, {})).count, 3);
    // 调长 N 不恢复已删；再调 T 使其到期
    const setT = await store.setRetention(S1, { T: '3' });
    assert.equal(setT.removed.length, 1);
    assert.equal(setT.removed[0].cycle, 't1');
    assert.equal((await store.query(S1, {})).count, 2);
    await store.setRetention(S1, { N: '100' });
    assert.equal((await store.query(S1, {})).count, 2);
    const beforeReset = await store.getRetention(S1);
    assert.equal(beforeReset.T, '3');
    assert.equal(beforeReset.N, '100');
    // 再写入一条很新的，reset 后 T 回 30 不删它
    await store.append(S1, { cycle: 't-new', hostTime: T0, blocks: textBlocks('new') });
    const reset = await store.resetRetention(S1);
    assert.equal(reset.ok, true);
    assert.equal(reset.T, '30');
    assert.equal(reset.N, '100');
    assert.equal(reset.explicitT, false);
    assert.equal(reset.explicitN, false);
    // S2 不受影响
    const s2 = await store.getRetention(S2);
    assert.equal(s2.T, '9');
    assert.equal(s2.N, '9');
    assert.equal(s2.explicitT, true);
    assert.equal(s2.explicitN, true);
    // 已删不复活
    assert.equal((await store.query(S1, { ids: [setN.removed[0].id] })).count, 0);
    const reappend = await store.append(S1, { cycle: 't0', hostTime: T0, blocks: textBlocks('t0 again') });
    assert.equal(reappend.status, 'already');
    assert.equal(reappend.kind, 'deleted');
  });
});

test('reset 立即按默认重估：把显式小 T/N 的旧摘要清掉', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    await store.setRetention(S1, { T: '1000', N: '100' });
    await store.append(S1, { cycle: 'a', hostTime: T0 - 40 * DAY, blocks: textBlocks('a') });
    await store.append(S1, { cycle: 'b', hostTime: T0 - DAY, blocks: textBlocks('b') });
    assert.equal((await store.query(S1, {})).count, 2);
    const reset = await store.resetRetention(S1);
    assert.equal(reset.removed.length, 1);
    assert.equal(reset.removed[0].cycle, 'a');
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('非法 T/N 不改原值、不触发清理；T/N 精确大数原样往返跨重开', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    await store.setRetention(S1, { T: '7', N: '8' });
    const before = await fs.readFile(retentionPath(root, S1), 'utf8');
    const bads = ['', '0', '-1', '+1', '01', '1.5', '1e3', ' 1', '1 ', 'abc', null, 7, 7n, undefined, true];
    for (const bad of bads) {
      const r = await store.setRetention(S1, { T: bad });
      assert.equal(r.ok, false, String(bad));
      assert.equal(r.status, 'invalid');
    }
    for (const bad of bads) {
      const r = await store.setRetention(S1, { N: bad });
      assert.equal(r.ok, false, String(bad));
      assert.equal(r.status, 'invalid');
    }
    assert.equal(await fs.readFile(retentionPath(root, S1), 'utf8'), before);
    assert.equal((await store.setRetention(S1, { T: '5', extra: '1' })).status, 'invalid');
    assert.equal((await store.setRetention(S1, {})).status, 'invalid');
    assert.equal((await store.getRetention(S1)).T, '7');

    // 大数往返
    for (const big of ['9007199254740993', '100000000000000000000']) {
      await store.setRetention(S1, { T: big, N: big });
      const got = await store.getRetention(S1);
      assert.equal(got.T, big);
      assert.equal(got.N, big);
      // 原值原样写回
      await store.setRetention(S1, { T: got.T, N: got.N });
      assert.deepEqual(await store.getRetention(S1), got);
      const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
      assert.deepEqual(await reopened.getRetention(S1), got);
      const disk = JSON.parse(await fs.readFile(retentionPath(root, S1), 'utf8'));
      assert.equal(disk.T, big);
      assert.equal(disk.N, big);
    }
    // 超大 T/N 下不误删
    const app = await store.append(S1, { cycle: 'big', hostTime: 0, blocks: textBlocks('ancient') });
    assert.equal(app.status, 'success');
    assert.equal(app.visible, true);
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('不同会话的 retention 与 state 互相隔离；同进程两个实例看到同一份', async () => {
  await withRoot(async (root) => {
    const a = createSummaryStore({ rootDir: root, clock: () => T0 });
    const b = createSummaryStore({ rootDir: root, clock: () => T0 });
    await a.setRetention(S1, { T: '3', N: '4' });
    assert.equal((await b.getRetention(S2)).T, '30');
    assert.equal((await b.getRetention(S1)).T, '3');
    const r = await a.append(S1, { cycle: 'x', hostTime: T0, blocks: textBlocks('x') });
    assert.equal((await b.query(S1, { ids: [r.entry.id] })).count, 1);
    await b.resetRetention(S1);
    assert.equal((await a.getRetention(S1)).T, '30');
  });
});

test('存储损坏 fail-closed：state 非法 JSON/字段损坏不默认为空覆盖；retention 损坏同样拒绝', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    await store.setRetention(S1, { N: '1' });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('keep me') });
    assert.equal(r.status, 'success');
    const file = statePath(root, S1);
    const original = await fs.readFile(file, 'utf8');
    for (const garbage of ['{not json', '{}', 'null', JSON.stringify({ version: 1, sessionId: 'other', generation: 0, live: [], tombstones: [] })]) {
      await fs.writeFile(file, garbage, 'utf8');
      const app = await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('new') });
      assert.equal(app.ok, false);
      assert.equal(app.status, 'failure');
      assert.equal(app.reason, 'state-corrupt');
      const q = await store.query(S1, {});
      assert.equal(q.ok, false);
      assert.equal(q.reason, 'state-corrupt');
      assert.equal(await fs.readFile(file, 'utf8'), garbage);
    }
    await fs.writeFile(file, original, 'utf8');
    assert.equal((await store.query(S1, { ids: [r.entry.id] })).count, 1);

    const rfile = retentionPath(root, S1);
    const originalRetention = await fs.readFile(rfile, 'utf8');
    await fs.writeFile(rfile, '{"version":1,"sessionId":"' + S1 + '","T":"0"}', 'utf8');
    const bad = await store.setRetention(S1, { N: '5' });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'retention-corrupt');
    assert.equal((await store.query(S1, {})).ok, false);
    assert.equal((await store.getRetention(S1)).ok, false);
    assert.equal(await fs.readFile(rfile, 'utf8'), '{"version":1,"sessionId":"' + S1 + '","T":"0"}');
    await fs.writeFile(rfile, originalRetention, 'utf8');
    assert.equal((await store.query(S1, {})).ok, true);
  });
});

test('真实 Node fs 原子 rename 行为：无 .bak、无残留 temp、写后回读一致、目录 fsync 实况', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('atomic') });
    assert.equal(r.status, 'success');
    const dir = summarySessionDir(root, S1);
    const names = (await fs.readdir(dir)).sort();
    assert.deepEqual(names, ['state.json']);
    assert.equal(names.some((n) => n.endsWith('.bak') || n.includes('.tmp-')), false);
    // Windows 下目录 fsync 实测结果
    if (process.platform === 'win32') {
      assert.equal(r.directorySync, 'unsupported');
      assert.equal(r.directorySyncCode, 'EPERM');
    } else {
      assert.equal(r.directorySync, 'synced');
    }
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(onDisk.generation, 1);
    assert.equal(onDisk.live[0].text, 'atomic');
    assert.deepEqual(Object.keys(onDisk).sort(), ['generation', 'live', 'sessionId', 'tombstones', 'version']);
  });
});

test('首次提交失败（temp fsync 注入 ENOSPC）→ uncommitted-failed、无摘要、无 tombstone；宿主重送可记一条', async () => {
  await withRoot(async (root) => {
    let failSync = true;
    const io = wrapIo({
      async open(file, flags) {
        const handle = await nodeIo.open(file, flags);
        if (flags === 'wx' && file.includes('state.json') && failSync) {
          return {
            writeFile: (d, e) => handle.writeFile(d, e),
            sync: async () => { throw Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }); },
            close: () => handle.close(),
          };
        }
        return handle;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.ok, false);
    assert.equal(first.status, 'uncommitted-failed');
    assert.equal(first.committed, false);
    await assert.rejects(fs.stat(statePath(root, S1)), { code: 'ENOENT' });
    const dirNames = await fs.readdir(summarySessionDir(root, S1));
    assert.deepEqual(dirNames.filter((n) => n.includes('.tmp-')), []);
    // 重送（宿主自行正常送达）→ 记恰一条
    failSync = false;
    const second = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(second.status, 'success');
    assert.equal((await store.query(S1, {})).count, 1);
    // 已提交后重送 → already existing，不覆盖
    const third = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('changed body') });
    assert.equal(third.status, 'already');
    assert.equal(third.kind, 'existing');
    assert.equal((await store.query(S1, { ids: [second.entry.id] })).entries[0].text, 'first attempt');
  });
});

test('temp write 失败（ENOSPC）→ uncommitted-failed，无 temp 残留，旧记录原样', async () => {
  await withRoot(async (root) => {
    let failWrite = false;
    const io = wrapIo({
      async open(file, flags) {
        const handle = await nodeIo.open(file, flags);
        if (flags === 'wx' && file.includes('state.json') && failWrite) {
          return {
            writeFile: async () => { throw Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }); },
            sync: () => handle.sync(),
            close: () => handle.close(),
          };
        }
        return handle;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const ok1 = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('existing') });
    assert.equal(ok1.status, 'success');
    failWrite = true;
    const failed = await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('new') });
    assert.equal(failed.status, 'uncommitted-failed');
    const list = await store.query(S1, {});
    assert.equal(list.count, 1);
    assert.equal(list.entries[0].id, ok1.entry.id);
    assert.deepEqual((await fs.readdir(summarySessionDir(root, S1))).filter((n) => n.includes('.tmp-')), []);
  });
});

test('rename 抛错且未生效 → uncommitted；rename 已生效才抛错 → 回读判定 committed（不重复）', async () => {
  await withRoot(async (root) => {
    let mode = 'before';
    const io = wrapIo({
      async rename(from, to) {
        if (to.includes('state.json')) {
          if (mode === 'before') throw Object.assign(new Error('injected rename fail'), { code: 'EACCES' });
          if (mode === 'after') {
            await nodeIo.rename(from, to);
            throw Object.assign(new Error('injected rename-after fail'), { code: 'EIO' });
          }
        }
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const before = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('x') });
    assert.equal(before.status, 'uncommitted-failed');
    await assert.rejects(fs.stat(statePath(root, S1)), { code: 'ENOENT' });
    mode = 'after';
    const after = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('x') });
    assert.equal(after.ok, true);
    assert.equal(after.status, 'success');
    assert.equal(after.recovered, true);
    mode = 'normal';
    const dup = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('x') });
    assert.equal(dup.status, 'already');
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('写后回读不可判 → ambiguous，重送不第二条/不覆盖；恢复可读后仍只有一条', async () => {
  await withRoot(async (root) => {
    let breakRead = false;
    const io = wrapIo({
      async readFile(file, encoding) {
        if (breakRead && file.includes('state.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
      async rename(from, to) {
        const out = await nodeIo.rename(from, to);
        if (to.includes('state.json')) breakRead = true;
        return out;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const ambiguous = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.committed, 'unknown');
    // 仍不可读：重送也不能猜成未写再写（明确 failure: state-unreadable，不落第二条）
    const again = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'state-unreadable');
    breakRead = false;
    const list = await store.query(S1, {});
    assert.equal(list.count, 1);
    assert.equal(list.entries[0].cycle, 'c1');
    // 可读后重送：已提交 → already existing，不覆盖
    const dup = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('overwrite attempt') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    const detail = await store.query(S1, { ids: [dup.entry.id] });
    assert.equal(detail.entries[0].text, 'once only');
  });
});

test('写后目录 fsync 失败：rename 已生效 → 回读判定 committed；不会当失败重写', async () => {
  await withRoot(async (root) => {
    let failDirSync = true;
    const io = wrapIo({
      async open(file, flags) {
        const handle = await nodeIo.open(file, flags);
        if (flags === 'r' && path.resolve(file) === path.resolve(summarySessionDir(root, S1)) && failDirSync) {
          return {
            sync: async () => { throw Object.assign(new Error('injected EIO'), { code: 'EIO' }); },
            close: () => handle.close(),
          };
        }
        return handle;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dir sync fail') });
    assert.equal(r.status, 'success');
    assert.equal(r.recovered, true);
    failDirSync = false;
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('写后回读不一致 → ambiguous，且不返回已删正文/不二次写', async () => {
  await withRoot(async (root) => {
    let corruptReadOnce = true;
    const io = wrapIo({
      async readFile(file, encoding) {
        const value = await nodeIo.readFile(file, encoding);
        if (corruptReadOnce && file.includes('state.json')) {
          return value.replace('"generation":1', '"generation":1 ').slice(0, -1);
        }
        return value;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('mismatch') });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'ambiguous');
    corruptReadOnce = false;
    assert.equal((await store.query(S1, {})).count, 1);
  });
});

test('清理的提交失败：不返回已过期正文、不误写 tombstone；重试后正确清理', async () => {
  await withRoot(async (root) => {
    let now = T0;
    let failRename = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failRename && to.includes('state.json')) throw Object.assign(new Error('injected'), { code: 'EACCES' });
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    now = T0 - 50 * DAY;
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0 - 40 * DAY, blocks: textBlocks('old body') });
    assert.equal(r.status, 'success');
    now = T0;
    failRename = true;
    const q = await store.query(S1, {});
    assert.equal(q.ok, false);
    assert.equal(q.status, 'uncommitted-failed');
    assert.equal('entries' in q, false);
    failRename = false;
    const q2 = await store.query(S1, {});
    assert.equal(q2.ok, true);
    assert.equal(q2.count, 0);
    assert.equal(q2.removed.length, 1);
    const raw = JSON.parse(await fs.readFile(statePath(root, S1), 'utf8'));
    assert.equal(raw.live.length, 0);
    assert.deepEqual(raw.tombstones, [{ cycle: 'c1', status: 'deleted' }]);
    assert.equal(JSON.stringify(raw).includes('old body'), false);
  });
});

test('写失败不改旧 tombstone / live；无效输入（空 cycle、非安全整数 hostTime、非 JSON blocks）拒绝', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    assert.equal((await store.append(S1, { cycle: '', hostTime: T0, blocks: textBlocks('x') })).status, 'invalid');
    assert.equal((await store.append(S1, { cycle: 'c', hostTime: 1.5, blocks: textBlocks('x') })).status, 'invalid');
    assert.equal((await store.append(S1, { cycle: 'c', hostTime: T0, blocks: [] })).status, 'invalid');
    assert.equal((await store.append(S1, { cycle: 'c', hostTime: T0, blocks: [{ type: 'text', text: undefined }] })).status, 'invalid');
    assert.equal((await store.append(S1, { cycle: 'c', hostTime: T0, blocks: 'str' })).status, 'invalid');
    assert.equal((await store.append('', { cycle: 'c', hostTime: T0, blocks: textBlocks('x') })).status, 'invalid');
    await assert.rejects(fs.stat(statePath(root, S1)), { code: 'ENOENT' });
    // status/type 过滤
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('x') });
    assert.equal((await store.query(S1, { type: 'decision' })).count, 0);
    assert.equal((await store.query(S1, { type: '摘要' })).count, 1);
    assert.equal((await store.query(S1, { status: 'expired' })).count, 0);
    assert.equal((await store.query(S1, { status: ['active'] })).count, 1);
    assert.equal((await store.query(S1, { limit: 0 })).count, 1);
    assert.equal((await store.query(S1, { ids: [r.entry.id], text: 'zzz' })).count, 1);
  });
});

test('重送（already）也是触达：按当前保留值先清理，清理与去重同一提交', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    const a = await store.append(S1, { cycle: 'a', hostTime: T0 - 40 * DAY, blocks: textBlocks('old-a') });
    const b = await store.append(S1, { cycle: 'b', hostTime: T0 - 39 * DAY, blocks: textBlocks('old-b') });
    assert.equal((await store.query(S1, {})).count, 2);
    now = T0;
    const dup = await store.append(S1, { cycle: 'a', hostTime: T0, blocks: textBlocks('different') });
    assert.equal(dup.status, 'already');
    // 该 cycle 的旧 live 已按 T 到期清掉 → 重送不得复活，报 already/deleted
    assert.equal(dup.kind, 'deleted');
    assert.equal('entry' in dup, false);
    assert.deepEqual(dup.removed.map((r) => r.cycle).sort(), ['a', 'b']);
    const list = await store.query(S1, {});
    assert.equal(list.count, 0);
    const raw = JSON.parse(await fs.readFile(statePath(root, S1), 'utf8'));
    assert.equal(raw.live.length, 0);
    assert.deepEqual(raw.tombstones.map((t) => t.cycle).sort(), ['a', 'b']);
    // 已删周期重送不复活
    const again = await store.append(S1, { cycle: 'b', hostTime: T0, blocks: textBlocks('old-b') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'deleted');
    // 未过期时重送：无 removed、无额外提交（generation 不变）
    const c = await store.append(S1, { cycle: 'c', hostTime: T0, blocks: textBlocks('c') });
    const genBefore = (await store.query(S1, {})).generation;
    const dupC = await store.append(S1, { cycle: 'c', hostTime: T0, blocks: textBlocks('c2') });
    assert.equal(dupC.status, 'already');
    assert.equal(dupC.generation, genBefore);
    assert.equal((await store.query(S1, { ids: [c.entry.id] })).entries[0].text, 'c');
  });
});

test('touch：无正文清理入口，按保留规则清理并返回被清定位元数据', async () => {
  await withRoot(async (root) => {
    let now = T0;
    const store = createSummaryStore({ rootDir: root, clock: () => now });
    await store.setRetention(S1, { N: '2' });
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await store.append(S1, { cycle: `c${i}`, hostTime: T0 - (10 - i) * 1000, blocks: textBlocks(`body${i}`) });
      ids.push(r.entry.id);
    }
    assert.equal((await store.query(S1, {})).count, 2);
    now = T0 + 40 * DAY;
    const touched = await store.touch(S1);
    assert.equal(touched.ok, true);
    assert.equal(touched.removed.length, 2);
    assert.equal(JSON.stringify(touched).includes('body'), false);
    assert.equal((await store.query(S1, {})).count, 0);
    const again = await store.touch(S1);
    assert.equal(again.removed.length, 0);
    // 从未写入的会话：成功、无副作用、不创建 state
    const empty = await store.touch(S2);
    assert.equal(empty.ok, true);
    await assert.rejects(fs.stat(statePath(root, S2)), { code: 'ENOENT' });
  });
});

test('setRetention 值未变不重写；reset 两次幂等；不写显式默认到别的会话', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const first = await store.setRetention(S1, { T: '30' });
    assert.equal(first.ok, true);
    assert.equal(first.explicitT, true);
    assert.equal(first.changed, true);
    const noop = await store.setRetention(S1, { T: '30' });
    assert.equal(noop.changed, false);
    const reset1 = await store.resetRetention(S1);
    assert.equal(reset1.changed, true);
    const reset2 = await store.resetRetention(S1);
    assert.equal(reset2.changed, false);
    assert.equal(reset2.T, '30');
    assert.equal(reset2.N, '100');
    const raw = JSON.parse(await fs.readFile(retentionPath(root, S1), 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['sessionId', 'version']);
    await assert.rejects(fs.stat(retentionPath(root, S2)), { code: 'ENOENT' });
  });
});

test('retention 写入 rename 后抛错 → 回读判定 committed，不把新值当失败', async () => {
  await withRoot(async (root) => {
    let afterRename = false;
    const io = wrapIo({
      async rename(from, to) {
        const out = await nodeIo.rename(from, to);
        if (afterRename && to.includes('retention.json')) {
          throw Object.assign(new Error('injected after rename'), { code: 'EIO' });
        }
        return out;
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    afterRename = true;
    const r = await store.setRetention(S1, { T: '9007199254740993', N: '100000000000000000000' });
    assert.equal(r.ok, true);
    assert.equal(r.T, '9007199254740993');
    assert.equal(r.N, '100000000000000000000');
    assert.equal((await store.getRetention(S1)).T, '9007199254740993');
  });
});

test('retention 写入 rename 前抛错 → uncommitted-failed，原值保持', async () => {
  await withRoot(async (root) => {
    let failRename = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failRename && to.includes('retention.json')) {
          throw Object.assign(new Error('injected'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    await store.setRetention(S1, { T: '7' });
    failRename = true;
    const r = await store.setRetention(S1, { T: '8' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'uncommitted-failed');
    assert.equal(r.changed, false);
    failRename = false;
    assert.equal((await store.getRetention(S1)).T, '7');
    assert.deepEqual((await fs.readdir(summarySessionDir(root, S1))).filter((n) => n.includes('.tmp-')), []);
  });
});

test('崩溃遗留 temp 不会被查询/恢复为记录，下次持锁触达被清理', async () => {
  await withRoot(async (root) => {
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('real') });
    assert.equal(r.status, 'success');
    const dir = summarySessionDir(root, S1);
    const fake = path.join(dir, '.tmp-state.json-99999-1-deadbeef');
    const fakeBody = JSON.stringify({
      version: 1, sessionId: S1, generation: 99,
      live: [{ id: 'SUM-fake', type: '摘要', title: '摘要', status: 'active', cycle: 'ghost', hostTime: T0, blocks: textBlocks('ghost'), text: 'ghost' }],
      tombstones: [],
    });
    await fs.writeFile(fake, fakeBody, 'utf8');
    // 读侧不读 temp：看不到 ghost；触达清理会顺手移除 temp
    const q = await store.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.entries[0].id, r.entry.id);
    assert.equal(JSON.stringify(q).includes('ghost'), false);
    await assert.rejects(fs.stat(fake), { code: 'ENOENT' });
    // 再次伪造 temp，验证 append 触达同样清掉它且不被当成记录
    await fs.writeFile(fake, fakeBody, 'utf8');
    await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('next') });
    await assert.rejects(fs.stat(fake), { code: 'ENOENT' });
    assert.equal((await store.query(S1, {})).count, 2);
  });
});
