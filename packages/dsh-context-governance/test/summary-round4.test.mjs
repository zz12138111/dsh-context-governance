/**
 * 第四轮：提交结果不明（ambiguous）后“重启/新实例重送”的反例矩阵。
 *
 * 核心结论（测试固证，不改生产状态机）：canonical state 是唯一提交记录，不依赖内存 ledger。
 * 重启后新 createSummaryStore 再 append 同一 cycle 时按磁盘实际状态判：
 *   - 新代 live 含该 cycle → already existing（不覆盖、不第二条）
 *   - 新代已把该 cycle 清成 tombstone → already deleted（不复活）
 *   - 旧代完整可读且不含该 cycle（rename 未生效的证明）→ 允许一次正常送达，仍恰一条
 *   - state 读不出/损坏 → failure（fail-closed），不写、不返回 entries
 *   - 遗留 temp → 先清理；清不掉则 fail-closed（不宣称 success）
 *
 * 子进程 worker 见 summary-round4-worker.mjs（真实进程边界：退出后父进程新建 store 重送）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { createSummaryStore, nodeIo, summarySessionDir } from '../src/summary/index.js';
import { STATE_FILE_NAME } from '../src/summary/constants.js';
import { makeTempRoot, textBlocks } from './summary-helpers.mjs';

const DAY = 86400000;
const T0 = 1_800_000_000_000;
const S1 = 'session-round4-0001';
const WORKER_PATH = fileURLToPath(new URL('./summary-round4-worker.mjs', import.meta.url));

function wrapIo(overrides) {
  return { ...nodeIo, ...overrides };
}

function statePath(root, sessionId = S1) {
  return path.join(summarySessionDir(root, sessionId), STATE_FILE_NAME);
}

async function withRoot(fn) {
  const root = await makeTempRoot('cg-summary-r4-');
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function readDisk(root, sessionId = S1) {
  return JSON.parse(await fs.readFile(statePath(root, sessionId), 'utf8'));
}

/** 读回 EIO：真实 rename 成功后把 state.json 读坏（第一笔 append 必为 ambiguous）。 */
function readbackEioIo() {
  const flags = { breakRead: false };
  const io = wrapIo({
    async readFile(file, encoding) {
      if (flags.breakRead && file.includes('state.json')) {
        throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
      }
      return nodeIo.readFile(file, encoding);
    },
    async rename(from, to) {
      const out = await nodeIo.rename(from, to);
      if (to.includes('state.json')) flags.breakRead = true;
      return out;
    },
  });
  return { io, flags };
}

function spawnWorker(args) {
  const child = spawn(process.execPath, [WORKER_PATH, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return done;
}

async function workerResult(mode, root, cycle = 'c1') {
  const done = await spawnWorker([mode, root, S1, cycle, String(T0)]);
  assert.equal(done.code, 0, done.stderr);
  const text = done.stdout.trim();
  if (text === '') return {}; // 硬退出模式没有结果行
  const lines = text.split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

// ---------- 1) 真实 rename 已成功但 readback EIO → ambiguous → 新实例重开（盘有新）→ 重送 already ----------

test('R4-1 rename 成功但回读 EIO → ambiguous → 新实例重开读盘含 c1 → 重送 already existing，不第二条不覆盖', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.ok, false);
    assert.equal(first.status, 'ambiguous');
    assert.equal(first.committed, 'unknown');
    // 真实 rename 已生效：磁盘是新代、live 含 c1
    const disk = await readDisk(root);
    assert.equal(disk.generation, 1);
    assert.equal(disk.live.length, 1);
    assert.equal(disk.live[0].cycle, 'c1');
    const winnerId = disk.live[0].id;
    // 同实例、仍读不出时重送：fail-closed（不猜未写）
    const blocked = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('while unreadable') });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'state-unreadable');
    assert.equal('entry' in blocked, false);
    // 读恢复后同实例重送：already existing
    flags.breakRead = false;
    const sameInstance = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('same instance') });
    assert.equal(sameInstance.status, 'already');
    assert.equal(sameInstance.kind, 'existing');
    assert.equal(sameInstance.entry.id, winnerId);
    // 新实例（等价重启，没有任何内存 ledger）：already existing
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('after restart') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal(again.entry.id, winnerId);
    const list = await reopened.query(S1, {});
    assert.equal(list.count, 1);
    assert.equal(list.generation, 1);
    const detail = await reopened.query(S1, { ids: [winnerId] });
    assert.equal(detail.entries[0].text, 'once only');
    assert.equal(detail.entries[0].blocks[0].text, 'once only');
  });
});

// ---------- 2) 模糊故障使 canonical 读不到 → 新实例重送也绝不双写；恢复后 already ----------

test('R4-2 ambiguous 后 canonical 仍读不出 → 新实例重送 failure/state-unreadable（不写、无 entries）；恢复可读 → already', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.status, 'ambiguous');
    const before = await fs.readFile(statePath(root), 'utf8');
    // 新实例，io 仍注入 EIO
    const reopened = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('second') });
    assert.equal(again.ok, false);
    assert.equal(again.status, 'failure');
    assert.equal(again.reason, 'state-unreadable');
    assert.equal('entries' in again, false);
    assert.equal('entry' in again, false);
    assert.equal(await fs.readFile(statePath(root), 'utf8'), before, '读不出时不得改写 canonical');
    // 查询同样不返回正文
    const q = await reopened.query(S1, {});
    assert.equal(q.ok, false);
    assert.equal(q.reason, 'state-unreadable');
    assert.equal('entries' in q, false);
    // 恢复可读：仍是新代，重送 already existing
    flags.breakRead = false;
    const after = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('third') });
    assert.equal(after.status, 'already');
    assert.equal(after.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
    assert.equal((await reopened.query(S1, { ids: [after.entry.id] })).entries[0].text, 'once only');
  });
});

// ---------- 3) 真实进程边界：worker 退出后父进程新实例重送 ----------

test('R4-3 真实进程边界：子进程 readback EIO → ambiguous 退出；父进程新实例重送 → already existing，count 1', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('readback-eio', root);
    assert.equal(w.status, 'ambiguous');
    assert.equal(w.committed, 'unknown');
    assert.equal(w.ok, false);
    const disk = await readDisk(root);
    assert.equal(disk.generation, 1);
    assert.equal(disk.live[0].cycle, 'c1');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('parent resend') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.entries[0].cycle, 'c1');
    assert.equal((await reopened.query(S1, { ids: [q.entries[0].id] })).entries[0].text, 'worker first body c1');
  });
});

test('R4-4 真实进程边界：子进程 rename 成功后抛错且回读 EIO → ambiguous；父进程新实例 → already existing', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('rename-after-eio', root);
    assert.equal(w.status, 'ambiguous');
    assert.equal(w.committed, 'unknown');
    assert.equal((await readDisk(root)).live[0].cycle, 'c1');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('parent resend') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-5 真实进程边界：子进程 rename 成功后抛错但回读正常 → committed recovered；父进程重送 → already existing', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('rename-after-ok', root);
    assert.equal(w.status, 'success');
    assert.equal(w.committed, true);
    assert.equal(w.recovered, true);
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('parent resend') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-6 真实进程边界：子进程 readback 内容不一致 → ambiguous（盘上仍是新代）→ 父进程重送 already existing', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('readback-mismatch', root);
    assert.equal(w.status, 'ambiguous');
    assert.equal(w.committed, 'unknown');
    const disk = await readDisk(root);
    assert.equal(disk.generation, 1);
    assert.equal(disk.live[0].cycle, 'c1');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('parent resend') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-7 真实进程边界：子进程 rename 未生效就抛错 → uncommitted-failed；父进程新实例重送恰一条', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('rename-before', root);
    assert.equal(w.status, 'uncommitted-failed');
    assert.equal(w.committed, false);
    await assert.rejects(fs.stat(statePath(root)), { code: 'ENOENT' });
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('normal resend') });
    assert.equal(again.status, 'success');
    assert.equal(again.committed, true);
    assert.equal((await reopened.query(S1, {})).count, 1);
    const dup = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dup') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
  });
});

// ---------- 4) 旧代可读（rename 未生效的证明）→ 重送允许恰一条 ----------

test('R4-8 rename 未生效 + 回读 EIO → ambiguous 但磁盘是完整旧代无 c1 → 新实例重送 success 恰一条；再送 already', async () => {
  await withRoot(async (root) => {
    const seed = createSummaryStore({ rootDir: root, clock: () => T0 });
    const s = await seed.append(S1, { cycle: 'seed', hostTime: T0 - 10, blocks: textBlocks('seed body') });
    assert.equal(s.status, 'success');
    let failRename = true;
    let failRead = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failRename && to.includes('state.json')) {
          failRead = true;
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
      async readFile(file, encoding) {
        if (failRead && file.includes('state.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.status, 'ambiguous');
    assert.equal(first.committed, 'unknown');
    // 磁盘仍是完整旧代（generation 1，live 仅 seed，无 c1）→ 可证明上次原子提交未生效
    const old = await readDisk(root);
    assert.equal(old.generation, 1);
    assert.deepEqual(old.live.map((e) => e.cycle), ['seed']);
    failRead = false;
    failRename = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(again.status, 'success');
    assert.equal(again.committed, true);
    assert.equal((await reopened.query(S1, {})).count, 2);
    const dup = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dup') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    const final = await readDisk(root);
    assert.equal(final.generation, 2);
    assert.deepEqual(final.live.map((e) => e.cycle).sort(), ['c1', 'seed']);
  });
});

test('R4-9 旧代可读 ambiguous 后多新实例并发重送同 cycle：恰一 success 其余 already existing，总数不重复', async () => {
  await withRoot(async (root) => {
    const seed = createSummaryStore({ rootDir: root, clock: () => T0 });
    await seed.append(S1, { cycle: 'seed', hostTime: T0 - 10, blocks: textBlocks('seed body') });
    let failRename = true;
    let failRead = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failRename && to.includes('state.json')) {
          failRead = true;
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
      async readFile(file, encoding) {
        if (failRead && file.includes('state.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.status, 'ambiguous');
    failRead = false;
    failRename = false;
    const stores = Array.from({ length: 8 }, () => createSummaryStore({ rootDir: root, clock: () => T0 }));
    const results = await Promise.all(stores.map((s) => s.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('resend') })));
    assert.equal(results.filter((r) => r.status === 'success').length, 1);
    assert.equal(results.filter((r) => r.status === 'already' && r.kind === 'existing').length, 7);
    const q = await stores[0].query(S1, {});
    assert.equal(q.count, 2);
    assert.equal(new Set(q.entries.map((e) => e.cycle)).size, 2);
    assert.equal((await readDisk(root)).live.length, 2);
  });
});

// ---------- 5) ambiguous 后的清理 / tombstone / 其它 cycle ----------

test('R4-10 ambiguous 后该 cycle 已被 TTL 清成 tombstone → 新实例重送 already deleted，不复活', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, {
      cycle: 'c1',
      hostTime: T0 - 31 * DAY,
      blocks: textBlocks('expired body'),
    });
    assert.equal(first.status, 'ambiguous');
    const disk = await readDisk(root);
    assert.equal(disk.live.length, 0);
    assert.deepEqual(disk.tombstones, [{ cycle: 'c1', status: 'deleted' }]);
    flags.breakRead = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('try revive') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'deleted');
    assert.equal((await reopened.query(S1, {})).count, 0);
    assert.deepEqual((await readDisk(root)).tombstones, [{ cycle: 'c1', status: 'deleted' }]);
  });
});

test('R4-11 ambiguous 后先 append 另一 cycle，再重送原 cycle → already existing；两 cycle 各一条', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('c1 body') });
    assert.equal(first.status, 'ambiguous');
    flags.breakRead = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const c2 = await reopened.append(S1, { cycle: 'c2', hostTime: T0 + 1, blocks: textBlocks('c2 body') });
    assert.equal(c2.status, 'success');
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('resend c1') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 2);
    assert.deepEqual(q.entries.map((e) => e.cycle).sort(), ['c1', 'c2']);
  });
});

test('R4-12 ambiguous 后 canonical 被损坏 → 新实例重送 failure/state-corrupt，不写、原字节不变', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.status, 'ambiguous');
    flags.breakRead = false;
    await fs.writeFile(statePath(root), '{not json', 'utf8');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('second') });
    assert.equal(again.ok, false);
    assert.equal(again.status, 'failure');
    assert.equal(again.reason, 'state-corrupt');
    assert.equal('entries' in again, false);
    assert.equal(await fs.readFile(statePath(root), 'utf8'), '{not json');
    assert.equal((await reopened.query(S1, {})).ok, false);
  });
});

test('R4-13 ambiguous 后 canonical 被外部删除 → 新实例无从知道旧提交，重送恰一条（非两条；core 自身从不删 canonical）', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.status, 'ambiguous');
    flags.breakRead = false;
    await fs.rm(statePath(root));
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('after external delete') });
    assert.equal(again.status, 'success');
    assert.equal((await reopened.query(S1, {})).count, 1);
    const dup = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dup') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-14 ambiguous 后残留 temp（含正文）→ 新实例先清 temp 再判 already existing；结果无正文、temp 已删', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.status, 'ambiguous');
    flags.breakRead = false;
    const temp = path.join(summarySessionDir(root, S1), '.tmp-state.json-99999-1-deadbeef');
    await fs.writeFile(temp, '{"ghost":"TEMP_SECRET_MARKER"}', 'utf8');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('second') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal(again.tempCleanup.ok, true);
    assert.equal(again.tempCleanup.removed, 1);
    assert.equal(JSON.stringify(again).includes('TEMP_SECRET_MARKER'), false);
    await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-15 uncommitted-failed 后遗留 temp → 新实例先清 temp，再重送成功恰一条（合法重送不被永久阻塞）', async () => {
  await withRoot(async (root) => {
    let fail = true;
    const io = wrapIo({
      async rename(from, to) {
        if (fail && to.includes('state.json')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        return nodeIo.rename(from, to);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.status, 'uncommitted-failed');
    assert.equal(first.committed, false);
    // 模拟崩溃留下同会话 temp（含正文）；不能当记录，也不能永久拒绝
    const temp = path.join(summarySessionDir(root, S1), '.tmp-state.json-99999-2-feedface');
    await fs.writeFile(temp, '{"ghost":"FIRST_BODY"}', 'utf8');
    fail = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('normal resend') });
    assert.equal(again.status, 'success');
    assert.equal(again.tempCleanup.ok, true);
    assert.equal(again.tempCleanup.removed, 1);
    assert.equal(JSON.stringify(again).includes('FIRST_BODY'), false);
    await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
    assert.equal((await reopened.query(S1, {})).count, 1);
  });
});

test('R4-16 ambiguous 后新实例 query/touch 只读清理，不新增条目；之后重送仍 already existing', async () => {
  await withRoot(async (root) => {
    const { io, flags } = readbackEioIo();
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('once only') });
    assert.equal(first.status, 'ambiguous');
    flags.breakRead = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.generation, 1);
    const t = await reopened.touch(S1);
    assert.equal(t.ok, true);
    assert.equal(t.removed.length, 0);
    assert.equal((await reopened.query(S1, {})).count, 1);
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('resend') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal((await readDisk(root)).generation, 1);
  });
});

test('R4-17 真实进程边界：子进程 ambiguous 退出 → 另一个子进程重送 → already existing；count 1', async () => {
  await withRoot(async (root) => {
    const w1 = await workerResult('readback-eio', root);
    assert.equal(w1.status, 'ambiguous');
    assert.equal(w1.committed, 'unknown');
    const w2 = await workerResult('none', root); // 全新进程，正常 fs，无任何内存 ledger
    assert.equal(w2.status, 'already');
    assert.equal(w2.kind, 'existing');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.entries[0].cycle, 'c1');
    assert.equal((await reopened.query(S1, { ids: [q.entries[0].id] })).entries[0].text, 'worker first body c1');
  });
});

test('R4-18 首次 append 写 temp ENOSPC → uncommitted-failed；新实例重送 success 恰一条（合法重送不被阻塞）', async () => {
  await withRoot(async (root) => {
    let fail = true;
    const io = wrapIo({
      async open(file, flags) {
        const handle = await nodeIo.open(file, flags);
        if (flags === 'wx' && file.includes('state.json') && fail) {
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
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.ok, false);
    assert.equal(first.status, 'uncommitted-failed');
    assert.equal(first.committed, false);
    assert.equal(first.tempRemoved, true);
    await assert.rejects(fs.stat(statePath(root)), { code: 'ENOENT' });
    fail = false;
    const reopened = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('normal resend') });
    assert.equal(again.status, 'success');
    assert.equal(again.committed, true);
    const dup = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dup') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
    assert.equal((await readDisk(root)).generation, 1);
  });
});

test('R4-19 真实进程硬退出（rename 前）：temp 含正文残留、canonical 缺失 → 新实例清 temp 后重送恰一条，不读 temp 当记录', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('crash-before-rename', root);
    assert.equal(w.status, undefined, 'worker 应在返回结果前退出');
    await assert.rejects(fs.stat(statePath(root)), { code: 'ENOENT' });
    const dir = summarySessionDir(root, S1);
    const names = await fs.readdir(dir);
    const temps = names.filter((n) => n.includes('.tmp-'));
    assert.equal(temps.length, 1, '崩溃窗口应留一个 temp');
    assert.equal((await fs.readFile(path.join(dir, temps[0]), 'utf8')).includes('worker first body c1'), true);
    // 新实例：temp 不是记录，先清掉；状态缺失 → 这次正常送达可写恰一条
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('after crash resend') });
    assert.equal(again.status, 'success');
    assert.equal(again.tempCleanup.ok, true);
    assert.equal(again.tempCleanup.removed, 1);
    assert.equal(JSON.stringify(again).includes('worker first body'), false);
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.entries[0].cycle, 'c1');
    assert.equal((await reopened.query(S1, { ids: [q.entries[0].id] })).entries[0].text, 'after crash resend');
    assert.equal((await readDisk(root)).generation, 1);
  });
});

test('R4-20 真实进程硬退出（rename 后、回读前）：canonical 已是新代 → 新实例重送 already existing，不第二条', async () => {
  await withRoot(async (root) => {
    const w = await workerResult('crash-after-rename', root);
    assert.equal(w.status, undefined, 'worker 应在返回结果前退出');
    const disk = await readDisk(root);
    assert.equal(disk.generation, 1);
    assert.equal(disk.live[0].cycle, 'c1');
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('resend after crash') });
    assert.equal(again.status, 'already');
    assert.equal(again.kind, 'existing');
    assert.equal(again.entry.id, disk.live[0].id);
    const q = await reopened.query(S1, {});
    assert.equal(q.count, 1);
    assert.equal(q.generation, 1);
    assert.equal((await reopened.query(S1, { ids: [disk.live[0].id] })).entries[0].text, 'worker first body c1');
  });
});

test('R4-21 首建 rename 未生效 + 回读 EIO → ambiguous（磁盘仍无 state）→ 新实例重送 success 恰一条，再送 already', async () => {
  await withRoot(async (root) => {
    let failRename = true;
    let failRead = false;
    const io = wrapIo({
      async rename(from, to) {
        if (failRename && to.includes('state.json')) {
          failRead = true;
          throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
        }
        return nodeIo.rename(from, to);
      },
      async readFile(file, encoding) {
        if (failRead && file.includes('state.json')) {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        }
        return nodeIo.readFile(file, encoding);
      },
    });
    const store = createSummaryStore({ rootDir: root, io, clock: () => T0 });
    const first = await store.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('first attempt') });
    assert.equal(first.ok, false);
    assert.equal(first.status, 'ambiguous');
    assert.equal(first.committed, 'unknown');
    await assert.rejects(fs.stat(statePath(root)), { code: 'ENOENT' });
    failRead = false;
    failRename = false;
    const reopened = createSummaryStore({ rootDir: root, clock: () => T0 });
    const again = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('normal resend') });
    assert.equal(again.status, 'success');
    assert.equal(again.committed, true);
    const dup = await reopened.append(S1, { cycle: 'c1', hostTime: T0, blocks: textBlocks('dup') });
    assert.equal(dup.status, 'already');
    assert.equal(dup.kind, 'existing');
    assert.equal((await reopened.query(S1, {})).count, 1);
    assert.equal((await readDisk(root)).generation, 1);
  });
});
