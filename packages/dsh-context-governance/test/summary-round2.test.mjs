/**
 * 第二轮复核反例回归（P1-1 temp 清理失败、P1-2 junction 别名绕锁、P2-1 保留值半提交、P2-2 多块投影边界）。
 * 仅新建 summary-* 测试，不改第一轮用例。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  createSummaryStore,
  nodeIo,
  summarySessionDir,
  sweepTemps,
  commitFileAtomic,
  canonicalRootInfo,
  acquireSummaryLock,
  visibleTextOf,
} from '../src/summary/index.js';
import { STATE_FILE_NAME } from '../src/summary/constants.js';
import {
  makeTempRoot,
  spawnWorker,
  textBlocks,
  waitForFile,
} from './summary-helpers.mjs';

const DAY = 86400000;
const T0 = 1_800_000_000_000;
const S1 = 'session-round2-0001';

function statePath(root, sessionId) {
  return path.join(summarySessionDir(root, sessionId), STATE_FILE_NAME);
}

function wrapIo(overrides) {
  return { ...nodeIo, ...overrides };
}

async function withRoot(fn) {
  const root = await makeTempRoot('cg-summary-r2-');
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function makeJunction(real, alias) {
  try {
    await fs.symlink(real, alias, 'junction');
    return true;
  } catch {
    return false;
  }
}

async function withJunction(fn) {
  return withRoot(async (root) => {
    const real = path.join(root, 'real');
    const alias = path.join(root, 'alias');
    await fs.mkdir(real, { recursive: true });
    if (!(await makeJunction(real, alias))) {
      return undefined; // 调用方 t.skip 处理
    }
    return fn({ root, real, alias });
  });
}

// ---------- P1-1: temp 清理失败不得静默 ----------

test('sweepTemps：rm 失败/rm 后仍在/readdir 失败均结构化暴露，不吞错', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'd');
    await fs.mkdir(dir, { recursive: true });
    const name = '.tmp-state.json-99999-1-deadbeef';
    const file = path.join(dir, name);
    await fs.writeFile(file, '{"secret":"body marker"}', 'utf8');

    const rmFail = wrapIo({
      async rm() {
        throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
      },
    });
    const r1 = await sweepTemps(dir, rmFail);
    assert.equal(r1.ok, false);
    assert.equal(r1.removed, 0);
    assert.deepEqual(r1.residual, [{ name, code: 'EACCES', phase: 'rm' }]);
    assert.equal(r1.readdirError, null);
    assert.equal(JSON.stringify(r1).includes('body marker'), false);

    // rm 声称成功但文件其实还在（verify 发现）
    const rmNoop = wrapIo({ async rm() { /* no-op */ } });
    const r2 = await sweepTemps(dir, rmNoop);
    assert.equal(r2.ok, false);
    assert.deepEqual(r2.residual, [{ name, code: 'TEMP_REMAINS', phase: 'verify' }]);
    assert.equal(r2.removed, 0);

    // readdir 非 ENOENT 失败：不能当无残留
    const readdirFail = wrapIo({
      async readdir() { throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' }); },
    });
    const r3 = await sweepTemps(dir, readdirFail);
    assert.equal(r3.ok, false);
    assert.equal(r3.readdirError, 'EACCES');

    // ENOENT 目录 = 无残留
    const r4 = await sweepTemps(path.join(root, 'missing'), rmFail);
    assert.deepEqual(r4, { ok: true, removed: 0, residual: [], readdirError: null });

    // 正常清理：ok、计数、不留名字
    const r5 = await sweepTemps(dir, nodeIo);
    assert.deepEqual(r5, { ok: true, removed: 1, residual: [], readdirError: null });
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  });
});

test('遗留 temp 清理失败：query/append/touch/setRetention 全部拒绝继续（不宣称 success、不返回 entries、正文不外泄）', async () => {
  await withRoot(async (root) => {
    const dir = summarySessionDir(root, S1);
    const store0 = createSummaryStore({ rootDir: root, clock: () => T0 });
    const ok = await store0.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('canonical body') });
    assert.equal(ok.status, 'success');
    assert.deepEqual(ok.tempCleanup, { ok: true, complete: true, removed: 0, residual: [], readdirError: null });

    const tempName = '.tmp-state.json-99999-2-deadbeef';
    const tempFile = path.join(dir, tempName);
    const tempBody = '{"ghost":"TEMP_SECRET_MARKER"}';
    await fs.writeFile(tempFile, tempBody, 'utf8');
    const before = await fs.readFile(statePath(root, S1), 'utf8');

    let blockTempRm = true;
    const io = wrapIo({
      async rm(file, options) {
        if (blockTempRm && path.basename(file) === tempName) {
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rm(file, options);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });

    const q = await store.query(S1, {});
    assert.equal(q.ok, false);
    assert.equal(q.status, 'failure');
    assert.equal(q.reason, 'temp-cleanup-failed');
    assert.equal(q.committed, false);
    assert.equal('entries' in q, false);
    assert.equal(q.tempCleanup.ok, false);
    assert.equal(q.tempCleanup.complete, false);
    assert.equal(q.tempCleanup.residual[0].name, tempName);
    assert.equal(q.tempCleanup.residual[0].code, 'EACCES');
    assert.equal(q.tempCleanup.residual[0].phase, 'rm');
    assert.deepEqual(q.owner, { sessionId: S1 });
    assert.equal(JSON.stringify(q).includes('TEMP_SECRET_MARKER'), false);
    assert.equal(JSON.stringify(q).includes('canonical body'), false);

    const a = await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('new body') });
    assert.equal(a.ok, false);
    assert.equal(a.reason, 'temp-cleanup-failed');
    assert.equal(a.committed, false);
    assert.deepEqual(a.owner, { sessionId: S1, cycle: 'c2' });
    assert.equal(JSON.stringify(a).includes('new body'), false);

    const t = await store.touch(S1);
    assert.equal(t.ok, false);
    assert.equal(t.reason, 'temp-cleanup-failed');
    assert.deepEqual(t.owner, { sessionId: S1 });

    const s = await store.setRetention(S1, { T: '7' });
    assert.equal(s.ok, false);
    assert.equal(s.reason, 'temp-cleanup-failed');

    // 什么都没写：canonical 未变、新摘要不在、retention 未写；temp 仍在（如实）
    assert.equal(await fs.readFile(statePath(root, S1), 'utf8'), before);
    assert.equal(await fs.readFile(tempFile, 'utf8'), tempBody);
    await assert.rejects(fs.stat(path.join(dir, 'retention.json')), { code: 'ENOENT' });

    // 故障排除后：触达清理成功，随后正常
    blockTempRm = false;
    const q2 = await store.query(S1, {});
    assert.equal(q2.ok, true);
    assert.equal(q2.count, 1);
    assert.equal(q2.tempCleanup.ok, true);
    assert.equal(q2.tempCleanup.removed, 1);
    await assert.rejects(fs.stat(tempFile), { code: 'ENOENT' });
    assert.equal((await store.append(S1, { cycle: 'c2', hostTime: T0, blocks: textBlocks('new body') })).status, 'success');
  });
});

test('首次 append 失败且自有 temp 删不掉：结果带 tempRemoved/tempName/tempCleanup/owner，且不伪称清干净', async () => {
  await withRoot(async (root) => {
    const dir = summarySessionDir(root, S1);
    let failSync = true;
    let failTempRm = true;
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
      async rm(file, options) {
        if (failTempRm && path.basename(file).startsWith('.tmp-state.json-')) {
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rm(file, options);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('FIRST_SECRET_MARKER') });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'uncommitted-failed');
    assert.equal(r.committed, false);
    assert.equal(r.tempRemoved, false);
    assert.match(r.tempName, /^\.tmp-state\.json-\d+-\d+-[0-9a-f]{8}$/);
    assert.equal(r.tempErrorCode, 'EACCES');
    assert.equal(r.tempCleanup.ok, false);
    assert.equal(r.tempCleanup.complete, false);
    assert.equal(r.tempCleanup.residual.length, 1);
    assert.equal(r.tempCleanup.residual[0].code, 'EACCES');
    assert.deepEqual(r.owner, { sessionId: S1, cycle: 'c1' });
    assert.equal(JSON.stringify(r).includes('FIRST_SECRET_MARKER'), false);
    // 真实残留（可读、含正文），如实报告；无 canonical state
    const names = await fs.readdir(dir);
    assert.deepEqual(names.filter((n) => n.includes('.tmp-')), [r.tempName]);
    assert.equal((await fs.readFile(path.join(dir, r.tempName), 'utf8')).includes('FIRST_SECRET_MARKER'), true);
    await assert.rejects(fs.stat(statePath(root, S1)), { code: 'ENOENT' });
    // 同实例下次触达会再尝试清（仍失败则仍拒绝）；解除后清掉并能重送
    failSync = false;
    const blocked = await store.query(S1, {});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'temp-cleanup-failed');
    failTempRm = false;
    const q = await store.query(S1, {});
    assert.equal(q.ok, true);
    assert.equal(q.count, 0);
    assert.equal(q.tempCleanup.removed, 1);
    const second = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('FIRST_SECRET_MARKER') });
    assert.equal(second.status, 'success');
    assert.equal(second.tempCleanup.ok, true);
  });
});

test('首次 append 失败但 temp 已清：tempRemoved:true、tempCleanup 完整；无 temp 名字断言仅限真删', async () => {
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
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('body') });
    assert.equal(r.status, 'uncommitted-failed');
    assert.equal(r.committed, false);
    assert.equal(r.tempRemoved, true);
    assert.equal(r.tempCleanup.ok, true);
    assert.equal(r.tempCleanup.complete, true);
    assert.equal(r.tempCleanup.removed, 1);
    assert.equal(r.tempCleanup.residual.length, 0);
    assert.deepEqual(r.owner, { sessionId: S1, cycle: 'c1' });
    assert.equal((await fs.readdir(summarySessionDir(root, S1))).some((n) => n.includes('.tmp-')), false);
    failSync = false;
    assert.equal((await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('body') })).status, 'success');
  });
});

test('commitFileAtomic 失败结果带 tempCleanup/tempRemoved/tempName；成功也带完整 tempCleanup', async () => {
  await withRoot(async (root) => {
    const file = path.join(root, 'x.json');
    let fail = true;
    const io = wrapIo({
      async open(f, flags) {
        const handle = await nodeIo.open(f, flags);
        if (fail && flags === 'wx') {
          return {
            writeFile: async () => { throw Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }); },
            sync: () => handle.sync(),
            close: () => handle.close(),
          };
        }
        return handle;
      },
    });
    const bad = await commitFileAtomic(file, '{"a":1}', io);
    assert.equal(bad.ok, false);
    assert.equal(bad.tempRemoved, true);
    assert.equal(bad.tempCleanup.ok, true);
    assert.equal(bad.tempCleanup.removed, 1);
    fail = false;
    const good = await commitFileAtomic(file, '{"a":1}', io);
    assert.equal(good.ok, true);
    assert.equal(good.tempCleanup.ok, true);
    assert.equal(good.tempCleanup.removed, 0);
  });
});

// ---------- P1-2: junction 别名归一 ----------

test('canonicalRootInfo：已存在/不存在（父目录 junction）都归一到真实路径；不建目录', async () => {
  const done = await withJunction(async ({ root, real, alias }) => {
    const r1 = await canonicalRootInfo(real);
    const r2 = await canonicalRootInfo(alias);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.root, r2.root);
    assert.equal(r1.key, r2.key);
    assert.equal(r1.exists, true);
    const missing = path.join(alias, 'child', 'leaf');
    const r3 = await canonicalRootInfo(missing);
    assert.equal(r3.ok, true);
    assert.equal(r3.exists, false);
    assert.equal(r3.root, path.join(real, 'child', 'leaf'));
    await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
    return true;
  });
  if (done !== true) return; // junction 无权限时跳过（本机实测可建）
});

test('junction 别名同进程并发 append 不同 cycle：不丢更新（generation 递增、总数不丢）', async () => {
  const done = await withJunction(async ({ real, alias }) => {
    const a = createSummaryStore({ rootDir: real, clock: () => T0 });
    const b = createSummaryStore({ rootDir: alias, clock: () => T0 });
    const jobs = [];
    for (let i = 0; i < 6; i += 1) {
      jobs.push(a.append(S1, { cycle: `real-${i}`, hostTime: T0 - i, blocks: textBlocks(`R${i}`) }));
      jobs.push(b.append(S1, { cycle: `alias-${i}`, hostTime: T0 - i, blocks: textBlocks(`A${i}`) }));
    }
    const results = await Promise.all(jobs);
    assert.equal(results.filter((r) => r.status === 'success').length, 12);
    const list = await a.query(S1, { limit: 100 });
    assert.equal(list.count, 12);
    assert.equal(new Set(list.entries.map((e) => e.cycle)).size, 12);
    const raw = JSON.parse(await fs.readFile(statePath(real, S1), 'utf8'));
    assert.equal(raw.generation, 12);
    assert.equal(raw.live.length, 12);
    // alias 下读到的就是同一份
    assert.equal((await b.query(S1, {})).count, 12);
    return true;
  });
  if (done !== true) return;
});

test('junction 别名同进程并发同 cycle：恰一成功，其余 already existing，不双写', async () => {
  const done = await withJunction(async ({ real, alias }) => {
    const a = createSummaryStore({ rootDir: real, clock: () => T0 });
    const b = createSummaryStore({ rootDir: alias, clock: () => T0 });
    const jobs = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a : b).append(S1, {
      cycle: 'same',
      hostTime: T0,
      blocks: textBlocks(`attempt-${i}`),
    }));
    const results = await Promise.all(jobs);
    assert.equal(results.filter((r) => r.status === 'success').length, 1);
    assert.equal(results.filter((r) => r.status === 'already' && r.kind === 'existing').length, 11);
    const raw = JSON.parse(await fs.readFile(statePath(real, S1), 'utf8'));
    assert.equal(raw.generation, 1);
    assert.equal(raw.live.length, 1);
    return true;
  });
  if (done !== true) return;
});

test('junction 别名跨进程锁同身份：别名进程持锁时 real 侧 acquire 超时；别名进程 append 与父进程并发不丢', async () => {
  const done = await withJunction(async ({ root, real, alias }) => {
    // 1) 别名子进程持锁不放，父进程以 real 路径取锁必须超时
    const readyFile = path.join(root, 'alias-lock.ready');
    const holder = spawnWorker(['lock-hold', alias, S1, readyFile]);
    try {
      assert.equal(await waitForFile(readyFile), true, 'alias lock holder never became ready');
      const blocked = await acquireSummaryLock({ rootDir: real, sessionId: S1, timeoutMs: 300 });
      if (blocked.ok) await blocked.release();
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, 'lock-timeout');
    } finally {
      holder.child.kill('SIGKILL');
      await holder.done;
    }
    // 2) 子进程经别名 append，与父进程经 real append 并发：全部成功且一条不丢
    const worker = spawnWorker(['append-worker', alias, S1, 'alias', '5', String(T0)]);
    const store = createSummaryStore({ rootDir: real, clock: () => T0 });
    const jobs = [];
    for (let i = 0; i < 5; i += 1) {
      jobs.push(store.append(S1, { cycle: `real-${i}`, hostTime: T0 + 100 + i, blocks: textBlocks(`R${i}`) }));
    }
    const [workerDone, ...results] = await Promise.all([worker.done, ...jobs]);
    assert.equal(workerDone.code, 0, workerDone.stderr);
    assert.deepEqual(JSON.parse(workerDone.stdout).results, ['success', 'success', 'success', 'success', 'success']);
    assert.equal(results.filter((r) => r.status === 'success').length, 5);
    const list = await store.query(S1, { limit: 100 });
    assert.equal(list.count, 10);
    const raw = JSON.parse(await fs.readFile(statePath(real, S1), 'utf8'));
    assert.equal(raw.live.length, 10);
    return true;
  });
  if (done !== true) return;
});

test('根不存在且父目录是 junction：经别名创建后落在真实路径，后续读写与 real 同份', async () => {
  const done = await withJunction(async ({ real, alias }) => {
    const aliasRoot = path.join(alias, 'nested', 'summary-root');
    const store = createSummaryStore({ rootDir: aliasRoot, clock: () => T0 });
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('nested') });
    assert.equal(r.status, 'success');
    const realRoot = path.join(real, 'nested', 'summary-root');
    const raw = JSON.parse(await fs.readFile(statePath(realRoot, S1), 'utf8'));
    assert.equal(raw.live[0].text, 'nested');
    const realStore = createSummaryStore({ rootDir: realRoot, clock: () => T0 });
    assert.equal((await realStore.query(S1, {})).count, 1);
    return true;
  });
  if (done !== true) return;
});

// ---------- P2-1: setRetention/reset 半提交 ----------

test('setRetention 保留值已落盘但清理提交失败 → cleanup-failed/partial；重触达按新值清掉', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failStateRename && to.includes('state.json')) {
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    await store.setRetention(S1, { T: '1000' });
    const a = await store.append(S1, { cycle: 'old', hostTime: T0 - 40 * DAY, blocks: textBlocks('old body') });
    assert.equal(a.status, 'success');
    now = T0;
    failStateRename = true;
    const r = await store.setRetention(S1, { T: '1' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'cleanup-failed');
    assert.equal(r.committed, 'partial');
    assert.equal(r.changed, true);
    assert.equal(r.retentionCommitted, true);
    assert.equal(r.cleanupCommitted, false);
    assert.equal(r.T, '1');
    assert.equal(r.N, '100');
    // 保留值确实已经落盘，绝不能误报“值未写”
    const got = await store.getRetention(S1);
    assert.equal(got.T, '1');
    assert.equal(got.explicitT, true);
    const raw = JSON.parse(await fs.readFile(statePath(root, S1), 'utf8'));
    assert.equal(raw.live.length, 1);
    // 重触达按新值清掉
    failStateRename = false;
    const q = await store.query(S1, {});
    assert.equal(q.ok, true);
    assert.equal(q.count, 0);
    assert.equal(q.removed[0].cycle, 'old');
    assert.equal((await store.getRetention(S1)).T, '1');
    const after = JSON.parse(await fs.readFile(statePath(root, S1), 'utf8'));
    assert.deepEqual(after.tombstones, [{ cycle: 'old', status: 'deleted' }]);
  });
});

test('resetRetention 保留值已落盘（回默认）但清理提交失败 → 同样分层报告，后续按默认清理', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failStateRename && to.includes('state.json')) {
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    await store.setRetention(S1, { T: '1000' });
    await store.append(S1, { cycle: 'old', hostTime: T0 - 40 * DAY, blocks: textBlocks('old body') });
    now = T0;
    failStateRename = true;
    const r = await store.resetRetention(S1);
    assert.equal(r.ok, false);
    assert.equal(r.status, 'cleanup-failed');
    assert.equal(r.committed, 'partial');
    assert.equal(r.changed, true);
    assert.equal(r.retentionCommitted, true);
    assert.equal(r.cleanupCommitted, false);
    assert.equal(r.T, '30');
    assert.equal(r.N, '100');
    assert.equal(r.explicitT, false);
    assert.equal(r.explicitN, false);
    const got = await store.getRetention(S1);
    assert.equal(got.T, '30');
    assert.equal(got.explicitT, false);
    failStateRename = false;
    const t = await store.touch(S1);
    assert.equal(t.ok, true);
    assert.equal(t.removed.length, 1);
    assert.equal((await store.query(S1, {})).count, 0);
  });
});

test('retention 提交结果不明：retentionCommitted/changed 为 unknown，不误报未写；恢复后读回新值', async () => {
  await withRoot(async (root) => {
    let afterRename = false;
    let breakRead = false;
    const io = wrapIo({
      async rename(from, to) {
        const out = await nodeIo.rename(from, to);
        if (afterRename && to.includes('retention.json')) {
          breakRead = true;
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return out;
      },
      async readFile(file, encoding) {
        if (breakRead && file.includes('retention.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    await store.setRetention(S1, { T: '30' });
    afterRename = true;
    const r = await store.setRetention(S1, { T: '7' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'ambiguous');
    assert.equal(r.committed, 'unknown');
    assert.equal(r.retentionCommitted, 'unknown');
    assert.equal(r.changed, 'unknown');
    assert.equal(r.cleanupCommitted, null);
    breakRead = false;
    assert.equal((await store.getRetention(S1)).T, '7');
    afterRename = false;
  });
});

test('保留值本就未变但清理提交失败：changed:false、committed:false，retentionCommitted 仍为 true', async () => {
  await withRoot(async (root) => {
    let now = T0 - 50 * DAY;
    let failStateRename = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failStateRename && to.includes('state.json')) {
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => now });
    await store.setRetention(S1, { T: '1' });
    await store.append(S1, { cycle: 'old', hostTime: T0 - 40 * DAY, blocks: textBlocks('old body') });
    now = T0;
    failStateRename = true;
    const r = await store.setRetention(S1, { T: '1' }); // 值没变，但按当前时钟需要清理
    assert.equal(r.ok, false);
    assert.equal(r.status, 'cleanup-failed');
    assert.equal(r.changed, false);
    assert.equal(r.committed, false);
    assert.equal(r.retentionCommitted, true);
    assert.equal(r.cleanupCommitted, false);
    assert.equal((await store.getRetention(S1)).T, '1');
    failStateRename = false;
    assert.equal((await store.touch(S1)).removed.length, 1);
  });
});

// ---------- P2-2: text 投影是官方默认投影，多块边界风险记录 ----------

test('text 投影 = 官方 extractTextContent 默认语义（空 join、不 trim）；blocks 权威；多块边界风险显式记录', async () => {
  await withRoot(async (root) => {
    assert.equal(visibleTextOf([{ type: 'text', text: 'AB' }, { type: 'text', text: 'CD' }]), 'ABCD');
    assert.equal(visibleTextOf([{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }]), 'AB');
    const store = createSummaryStore({ rootDir: root, clock: () => T0 });
    const blocks = [
      { type: 'text', text: 'AB' },
      { type: 'text', text: 'CD' },
      { type: 'text', text: '  tail  ' },
    ];
    const r = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks });
    assert.equal(r.status, 'success');
    const detail = await store.query(S1, { ids: [r.entry.id] });
    assert.equal(detail.entries[0].text, 'ABCD  tail  ');
    assert.equal(detail.entries[0].detail, 'ABCD  tail  ');
    assert.deepEqual(detail.entries[0].blocks, blocks);
    // 跨块拼接可命中：'BC' 不是任何单块内子串，只是空 join 的边界产物（README 已列风险）
    assert.equal((await store.query(S1, { text: 'BC' })).count, 1);
    // 没有自造 '\n'：显式换行查询不命中，也不会把块边界变成换行
    assert.equal((await store.query(S1, { text: 'AB\nCD' })).count, 0);
    assert.equal(detail.entries[0].text.includes('\n'), false);
    // 同块字面/空白保留，检索 trim/lowercase 与旧契约一致
    assert.equal((await store.query(S1, { text: 'ab' })).count, 1);
    assert.equal((await store.query(S1, { text: 'TAIL' })).count, 1);
    assert.equal((await store.query(S1, { text: 'tail  ' })).count, 1);
  });
});
