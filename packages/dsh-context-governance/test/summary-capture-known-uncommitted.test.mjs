/**
 * R4：捕获账本只在 core 明确回报“未持久提交”时，允许宿主后续新的完整链同 K 再送。
 * 使用真实 summary core 与可注入的临时目录 I/O；不触真宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { attachSummaryCapture } from '../src/summary-capture.js';
import {
  createSummaryStore,
  nodeIo,
  summarySessionDir,
  STATE_FILE_NAME,
} from '../src/summary/index.js';
import { makeTempRoot, textBlocks } from './summary-helpers.mjs';

const T0 = 1_800_000_000_000;

function makeAudit() {
  const events = [];
  return {
    events,
    append(event, details) {
      events.push({ event, details });
      return true;
    },
  };
}

function makeCtx() {
  const handlers = new Map();
  const projections = {
    getProjections(session) {
      return { asOfSeq: session.seq, values: { subagent: null }, meta: {} };
    },
  };
  return {
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
      return () => {
        const list = handlers.get(name);
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    emit(name, ...args) {
      for (const handler of [...(handlers.get(name) ?? [])]) handler(...args);
    },
    get(name) {
      return name === 'sessionProjections' ? projections : null;
    },
    sessions: { list: () => [] },
  };
}

function makeSession(id) {
  const events = new Map();
  return {
    id,
    header: { id },
    inheritedEventCount: 0,
    seq: 0,
    surface: { nodes: [] },
    _events: events,
    isOwnSeq(seq) { return seq >= this.inheritedEventCount; },
    async readEvents(from, to) {
      const out = [];
      for (let seq = from; seq < to; seq += 1) {
        const event = events.get(seq);
        if (event !== undefined) out.push(event);
      }
      return out;
    },
  };
}

function emitCycle(ctx, session, K, base, time, blocks) {
  const events = [
    {
      type: 'compaction/start', seq: base, time: time - 2,
      data: { compactionId: K, turn: 1 },
    },
    {
      type: 'compaction/summary', seq: base + 1, time,
      data: {
        compactionId: K,
        summary: blocks,
        shadowedRange: { start: 100, end: 102 },
        shadowedSeqs: [100, 101, 102],
      },
    },
    {
      type: 'user/message', seq: base + 2, time: time + 1,
      data: { role: 'user', content: [], source: { kind: 'compact-checkpoint', compactionId: K } },
      surfaceOp: { op: 'replace', startSeq: 100, endSeq: 102 },
      sourceEventSeqs: [base, base + 1, 100, 101, 102],
    },
    {
      type: 'compaction/end', seq: base + 3, time: time + 2,
      data: { compactionId: K, turn: 1 },
    },
  ];
  for (let i = 0; i < events.length; i += 1) {
    if (i === events.length - 1) session.surface.nodes = [0, events[i - 1].seq];
    session._events.set(events[i].seq, events[i]);
    if (events[i].seq + 1 > session.seq) session.seq = events[i].seq + 1;
    ctx.emit('session/event', session, events[i]);
  }
}

async function waitFor(fn, timeout = 4000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeout) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settle() {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function detailText(store, id) {
  const list = await store.query(id, {});
  if (list.ok !== true || list.count !== 1) return null;
  const detail = await store.query(id, { ids: [list.entries[0].id] });
  return detail.ok === true ? detail.entries[0].text : null;
}

async function freshRoot(t, label) {
  const root = await makeTempRoot(`cg-capture-r4-${label}-`);
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return root;
}

function harness({ store, audit, ctx }) {
  const capture = attachSummaryCapture(ctx, {
    summaryStore: store,
    audit,
    scopeGate: () => ({ governed: true }),
  });
  return capture;
}

test('R4 真实 core：遗留 temp 清理失败（无写入尝试）→ 修复后宿主新链同 K success 恰一条；旧失败审计仍在，再送不重复', async (t) => {
  const root = await freshRoot(t, 'temp');
  const id = 'CAP-TEMP-UNCOMMITTED';
  const K = 'K-TEMP-UNCOMMITTED';
  const dir = summarySessionDir(root, id);
  await fs.mkdir(dir, { recursive: true });
  const staleName = '.tmp-state.json-99999-1-deadbeef';
  const staleFile = path.join(dir, staleName);
  await fs.writeFile(staleFile, '{"ghost":"stale-temp-secret"}', 'utf8');

  let failRm = true;
  const io = {
    ...nodeIo,
    async rm(file, options) {
      if (failRm && path.basename(file) === staleName) {
        throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
      }
      return nodeIo.rm(file, options);
    },
  };
  const core = createSummaryStore({ rootDir: root, io, clock: () => T0 });
  let calls = 0;
  let firstOutcome = null;
  const store = {
    get rootDir() { return core.rootDir; },
    async append(sessionId, input) {
      calls += 1;
      const result = await core.append(sessionId, input);
      if (firstOutcome === null) firstOutcome = result;
      return result;
    },
    async touch(sessionId) { return core.touch(sessionId); },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = harness({ store, audit, ctx });
  const session = makeSession(id);

  emitCycle(ctx, session, K, 1, T0, textBlocks('FIRST NOT COMMITTED BODY'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(calls, 1);
  assert.equal(firstOutcome.ok, false);
  assert.equal(firstOutcome.status, 'failure');
  assert.equal(firstOutcome.reason, 'temp-cleanup-failed');
  assert.equal(firstOutcome.committed, false);
  assert.equal(firstOutcome.writesAttempted, false);
  assert.deepEqual(firstOutcome.owner, { sessionId: id, cycle: K });
  await assert.rejects(fs.stat(path.join(dir, STATE_FILE_NAME)), { code: 'ENOENT' });
  assert.equal((await core.query(id, {})).ok, false, '故障未修时 core 也仍拒绝');
  const failed = audit.events.find((e) => e.event === 'summary-write-failed');
  assert.equal(failed.details.status, 'failure');
  assert.equal(failed.details.reason, 'temp-cleanup-failed');
  assert.equal(failed.details.committed, 'false');
  const auditsBefore = audit.events.length;

  failRm = false; // 环境修复；不主动重试，只由宿主新的完整链触发
  emitCycle(ctx, session, K, 20, T0 + 100, textBlocks('HOST NORMAL RESEND BODY'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write')), true);
  assert.equal(calls, 2);
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'HOST NORMAL RESEND BODY');
  assert.equal(audit.events.some((e) => e.event === 'summary-write-failed'
    && e.details.reason === 'temp-cleanup-failed'), true, '旧失败审计保留');
  assert.ok(audit.events.length > auditsBefore);
  await assert.rejects(fs.stat(staleFile), { code: 'ENOENT' });

  emitCycle(ctx, session, K, 40, T0 + 200, textBlocks('MUST NOT OVERWRITE'));
  await settle();
  assert.equal(calls, 2, '同根成功后 ledger 终态，新链不再写');
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'HOST NORMAL RESEND BODY');
  capture.dispose();
});

test('R4 真实 core：clock 暂时 NaN → invalid-clock committed:false → 修复后宿主新链同 K success 恰一条，再送不重复', async (t) => {
  const root = await freshRoot(t, 'clock');
  const id = 'CAP-CLOCK-UNCOMMITTED';
  const K = 'K-CLOCK-UNCOMMITTED';
  let now = NaN;
  const core = createSummaryStore({ rootDir: root, clock: () => now });
  let calls = 0;
  let firstOutcome = null;
  const store = {
    get rootDir() { return core.rootDir; },
    async append(sessionId, input) {
      calls += 1;
      const result = await core.append(sessionId, input);
      if (firstOutcome === null) firstOutcome = result;
      return result;
    },
    async touch(sessionId) { return core.touch(sessionId); },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = harness({ store, audit, ctx });
  const session = makeSession(id);
  const stateFile = path.join(summarySessionDir(root, id), STATE_FILE_NAME);

  emitCycle(ctx, session, K, 1, T0, textBlocks('CLOCK FIRST NOT COMMITTED'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(calls, 1);
  assert.equal(firstOutcome.ok, false);
  assert.equal(firstOutcome.status, 'failure');
  assert.equal(firstOutcome.reason, 'invalid-clock');
  assert.equal(firstOutcome.committed, false);
  assert.equal(Object.hasOwn(firstOutcome, 'writesAttempted'), false, '该 core 分支仅由 committed:false 明确承诺');
  assert.equal(firstOutcome.writesAttempted, undefined);
  await assert.rejects(fs.stat(stateFile), { code: 'ENOENT' });

  now = T0; // 时钟恢复；同进程同 capture 同 K 新链
  emitCycle(ctx, session, K, 20, T0 + 100, textBlocks('CLOCK REPAIRED RESEND BODY'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write')), true);
  assert.equal(calls, 2);
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'CLOCK REPAIRED RESEND BODY');
  assert.equal(audit.events.some((e) => e.event === 'summary-write-failed' && e.details.reason === 'invalid-clock'), true);

  emitCycle(ctx, session, K, 40, T0 + 200, textBlocks('CLOCK MUST NOT OVERWRITE'));
  await settle();
  assert.equal(calls, 2);
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'CLOCK REPAIRED RESEND BODY');
  capture.dispose();
});

test('R4 真实 core：rename 前失败 uncommitted-failed → 新链同 K success 恰一条；已有 ledger 的 uncommitted 分支仍可用', async (t) => {
  const root = await freshRoot(t, 'uncommitted');
  const id = 'CAP-RENAME-UNCOMMITTED';
  const K = 'K-RENAME-UNCOMMITTED';
  let failRename = true;
  const io = {
    ...nodeIo,
    async rename(from, to) {
      if (failRename && path.basename(to) === STATE_FILE_NAME) {
        throw Object.assign(new Error('injected pre-rename EACCES'), { code: 'EACCES' });
      }
      return nodeIo.rename(from, to);
    },
  };
  const core = createSummaryStore({ rootDir: root, io, clock: () => T0 });
  let calls = 0;
  let firstOutcome = null;
  const store = {
    rootDir: core.rootDir,
    async append(sessionId, input) {
      calls += 1;
      const result = await core.append(sessionId, input);
      if (firstOutcome === null) firstOutcome = result;
      return result;
    },
    async touch(sessionId) { return core.touch(sessionId); },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = harness({ store, audit, ctx });
  const session = makeSession(id);

  emitCycle(ctx, session, K, 1, T0, textBlocks('RENAME FIRST NOT COMMITTED'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(firstOutcome.ok, false);
  assert.equal(firstOutcome.status, 'uncommitted-failed');
  assert.equal(firstOutcome.committed, false);
  assert.match(firstOutcome.reason, /^rename:/);
  await assert.rejects(fs.stat(path.join(summarySessionDir(root, id), STATE_FILE_NAME)), { code: 'ENOENT' });

  failRename = false;
  emitCycle(ctx, session, K, 20, T0 + 100, textBlocks('RENAME NORMAL RESEND BODY'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write')), true);
  assert.equal(calls, 2);
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'RENAME NORMAL RESEND BODY');

  emitCycle(ctx, session, K, 40, T0 + 200, textBlocks('RENAME MUST NOT OVERWRITE'));
  await settle();
  assert.equal(calls, 2);
  assert.equal((await core.query(id, {})).count, 1);
  assert.equal(await detailText(core, id), 'RENAME NORMAL RESEND BODY');
  capture.dispose();
});

function readbackEioIo() {
  const flags = { breakRead: false };
  const io = {
    ...nodeIo,
    async rename(from, to) {
      const out = await nodeIo.rename(from, to);
      if (path.basename(to) === STATE_FILE_NAME) flags.breakRead = true;
      return out;
    },
    async readFile(file, encoding) {
      if (flags.breakRead && path.basename(file) === STATE_FILE_NAME) {
        throw Object.assign(new Error('injected readback EIO'), { code: 'EIO' });
      }
      return nodeIo.readFile(file, encoding);
    },
  };
  return io;
}

test('R4 真实 core 终态不放松：ambiguous、lock-timeout(unknown)、真 invalid-blocks 均不允许同 K 新链再写', async (t) => {
  // ambiguous：rename 已成功但回读 EIO，盘上已经有一条；ledger 必须挡住第二次 append。
  const rootA = await freshRoot(t, 'amb');
  const coreAmb = createSummaryStore({ rootDir: rootA, io: readbackEioIo(), clock: () => T0 });
  let ambCalls = 0;
  let ambOutcome = null;
  const ambStore = {
    rootDir: coreAmb.rootDir,
    async append(sessionId, input) {
      ambCalls += 1;
      const result = await coreAmb.append(sessionId, input);
      if (ambOutcome === null) ambOutcome = result;
      return result;
    },
    async touch(sessionId) { return coreAmb.touch(sessionId); },
  };
  const ambAudit = makeAudit();
  const ambCtx = makeCtx();
  const ambCapture = harness({ store: ambStore, audit: ambAudit, ctx: ambCtx });
  const ambSession = makeSession('CAP-AMBIGUOUS');
  emitCycle(ambCtx, ambSession, 'K-AMBIGUOUS', 1, T0, textBlocks('AMBIGUOUS FIRST BODY'));
  assert.equal(await waitFor(() => ambAudit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(ambOutcome.status, 'ambiguous');
  assert.equal(ambOutcome.committed, 'unknown');
  assert.equal(ambCalls, 1);
  const probeAmb = createSummaryStore({ rootDir: rootA, clock: () => T0 });
  assert.equal((await probeAmb.query('CAP-AMBIGUOUS', {})).count, 1);
  emitCycle(ambCtx, ambSession, 'K-AMBIGUOUS', 20, T0 + 100, textBlocks('AMBIGUOUS RESEND MUST NOT CALL'));
  await settle();
  assert.equal(ambCalls, 1, '结果不明必须保持终态，不猜成未写');
  assert.equal((await probeAmb.query('CAP-AMBIGUOUS', {})).count, 1);
  assert.equal(await detailText(probeAmb, 'CAP-AMBIGUOUS'), 'AMBIGUOUS FIRST BODY');
  ambCapture.dispose();

  // failure 但 committed:'unknown'（真实 lock-timeout 包装）：不能因 status/字串像临时清理而放行。
  const rootB = await freshRoot(t, 'lock');
  const coreLock = createSummaryStore({
    rootDir: rootB,
    clock: () => T0,
    acquireLock: async () => ({ ok: false, reason: 'lock-timeout' }),
  });
  let lockCalls = 0;
  let lockOutcome = null;
  const lockStore = {
    rootDir: coreLock.rootDir,
    async append(sessionId, input) {
      lockCalls += 1;
      const result = await coreLock.append(sessionId, input);
      if (lockOutcome === null) lockOutcome = result;
      return result;
    },
    async touch(sessionId) { return coreLock.touch(sessionId); },
  };
  const lockAudit = makeAudit();
  const lockCtx = makeCtx();
  const lockCapture = harness({ store: lockStore, audit: lockAudit, ctx: lockCtx });
  const lockSession = makeSession('CAP-LOCK');
  emitCycle(lockCtx, lockSession, 'K-LOCK', 1, T0, textBlocks('LOCKED BODY'));
  assert.equal(await waitFor(() => lockAudit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(lockOutcome.ok, false);
  assert.equal(lockOutcome.status, 'failure');
  assert.equal(lockOutcome.reason, 'lock-timeout');
  assert.equal(lockOutcome.committed, 'unknown');
  assert.equal(lockOutcome.writesAttempted, undefined);
  emitCycle(lockCtx, lockSession, 'K-LOCK', 20, T0 + 100, textBlocks('LOCKED RESEND MUST NOT CALL'));
  await settle();
  assert.equal(lockCalls, 1);
  assert.equal((await coreLock.query('CAP-LOCK', {})).ok, false);
  lockCapture.dispose();

  // 真 invalid：summary 原块不合格，core 在加锁/写入前返回 invalid-blocks（没有 committed:false 承诺）。
  const rootC = await freshRoot(t, 'invalid');
  const coreInvalid = createSummaryStore({ rootDir: rootC, clock: () => T0 });
  let invalidCalls = 0;
  let invalidOutcome = null;
  const invalidStore = {
    rootDir: coreInvalid.rootDir,
    async append(sessionId, input) {
      invalidCalls += 1;
      const result = await coreInvalid.append(sessionId, input);
      if (invalidOutcome === null) invalidOutcome = result;
      return result;
    },
    async touch(sessionId) { return coreInvalid.touch(sessionId); },
  };
  const invalidAudit = makeAudit();
  const invalidCtx = makeCtx();
  const invalidCapture = harness({ store: invalidStore, audit: invalidAudit, ctx: invalidCtx });
  const invalidSession = makeSession('CAP-INVALID-BLOCKS');
  emitCycle(invalidCtx, invalidSession, 'K-INVALID', 1, T0, [{ type: 'text', text: 42 }]);
  assert.equal(await waitFor(() => invalidAudit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(invalidOutcome.ok, false);
  assert.equal(invalidOutcome.status, 'invalid');
  assert.equal(invalidOutcome.reason, 'invalid-blocks');
  assert.equal(Object.hasOwn(invalidOutcome, 'committed'), false);
  emitCycle(invalidCtx, invalidSession, 'K-INVALID', 20, T0 + 100, textBlocks('VALID RESEND MUST STILL BE REJECTED'));
  await settle();
  assert.equal(invalidCalls, 1, 'key 保持终态；不把真 invalid 当明确未提交');
  assert.equal((await coreInvalid.query('CAP-INVALID-BLOCKS', {})).count, 0);
  invalidCapture.dispose();
});

test('R4 账本按实际 store 根域隔离：同根换 core 对象仍防重；换新根同 session/K 新链可记恰一条', async (t) => {
  const rootA = await freshRoot(t, 'domain-a');
  const rootB = await freshRoot(t, 'domain-b');
  const id = 'CAP-SAME-ID-ROOT-SWITCH';
  const K = 'K-ROOT-SWITCH';
  let current = createSummaryStore({ rootDir: rootA, io: readbackEioIo(), clock: () => T0 });
  const calls = [];
  let firstOutcome = null;
  const facade = {
    get rootDir() { return current.rootDir; },
    async append(sessionId, input) {
      const result = await current.append(sessionId, input);
      calls.push({ root: current.rootDir, cycle: input.cycle, status: result.status });
      if (firstOutcome === null) firstOutcome = result;
      return result;
    },
    async touch(sessionId) { return current.touch(sessionId); },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = harness({ store: facade, audit, ctx });
  const session = makeSession(id);

  emitCycle(ctx, session, K, 1, T0, textBlocks('OLD ROOT AMBIGUOUS BODY'));
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write-failed')), true);
  assert.equal(firstOutcome.status, 'ambiguous');
  assert.equal(firstOutcome.committed, 'unknown');
  assert.equal(calls.length, 1);
  assert.equal(path.resolve(calls[0].root), path.resolve(rootA));
  const probeA = createSummaryStore({ rootDir: rootA, clock: () => T0 });
  assert.equal((await probeA.query(id, {})).count, 1);

  // 同根域换一个全新 core 对象：旧账本终态仍应生效，不再调用 append。
  current = createSummaryStore({ rootDir: rootA, clock: () => T0 });
  emitCycle(ctx, session, K, 20, T0 + 100, textBlocks('SAME ROOT NEW CORE MUST BE HELD'));
  await settle();
  assert.equal(calls.length, 1, '同根域不因 core 对象更换而丢失防重');
  assert.equal((await probeA.query(id, {})).count, 1);
  assert.equal(await detailText(probeA, id), 'OLD ROOT AMBIGUOUS BODY');

  // 同一 capture、同一 Session id，宿主重配到另一个根：旧根 ledger 不压住新根。
  current = createSummaryStore({ rootDir: rootB, clock: () => T0 });
  emitCycle(ctx, session, K, 40, T0 + 200, textBlocks('NEW ROOT NORMAL BODY'));
  assert.equal(await waitFor(() => calls.length === 2), true);
  assert.equal(await waitFor(() => audit.events.some((e) => e.event === 'summary-write'
    && e.details.cycle === K)), true);
  assert.equal(path.resolve(calls[1].root), path.resolve(rootB));
  assert.equal(calls[1].status, 'success');
  const probeB = createSummaryStore({ rootDir: rootB, clock: () => T0 });
  assert.equal((await probeB.query(id, {})).count, 1);
  assert.equal(await detailText(probeB, id), 'NEW ROOT NORMAL BODY');
  assert.equal((await probeA.query(id, {})).count, 1, '旧根原记录不被改动');
  assert.equal(await detailText(probeA, id), 'OLD ROOT AMBIGUOUS BODY');

  emitCycle(ctx, session, K, 60, T0 + 300, textBlocks('NEW ROOT MUST NOT OVERWRITE'));
  await settle();
  assert.equal(calls.length, 2, '新根成功后 ledger 终态仍然防重');
  assert.equal((await probeB.query(id, {})).count, 1);
  assert.equal(await detailText(probeB, id), 'NEW ROOT NORMAL BODY');
  capture.dispose();
});

test('R4 只认可靠字段：新 reason 的明确未提交失败可重送；同字面但 unknown/已写入尝试/成功/already/invalid/抛出均终态', async (t) => {
  const root = await freshRoot(t, 'shape');
  const cases = [
    ['generic-uncommitted-shape', { ok: false, status: 'failure', reason: 'future-precommit-failed', committed: false, writesAttempted: false }, 2],
    ['uncommitted-status-generic-reason', { ok: false, status: 'uncommitted-failed', reason: 'future-phase:EBUSY', committed: false }, 2],
    ['uncommitted-status-after-attempted-write', { ok: false, status: 'uncommitted-failed', reason: 'rename:EIO', committed: false, writesAttempted: true }, 2],
    ['same-reason-but-unknown', { ok: false, status: 'failure', reason: 'temp-cleanup-failed', committed: 'unknown', writesAttempted: false }, 1],
    ['same-shape-but-write-attempted', { ok: false, status: 'failure', reason: 'temp-cleanup-failed', committed: false, writesAttempted: true }, 1],
    ['same-reason-no-committed', { ok: false, status: 'failure', reason: 'invalid-clock', writesAttempted: false }, 1],
    ['invalid-clock-but-committed-true', { ok: false, status: 'failure', reason: 'invalid-clock', committed: true }, 1],
    ['success', { ok: true, status: 'success', committed: true }, 1],
    ['already-existing', { ok: true, status: 'already', kind: 'existing' }, 1],
    ['invalid', { ok: false, status: 'invalid', reason: 'invalid-blocks' }, 1],
    ['ambiguous', { ok: false, status: 'ambiguous', reason: 'rename:EIO', committed: 'unknown' }, 1],
    ['failure-no-committed', { ok: false, status: 'failure', reason: 'state-corrupt' }, 1],
    ['thrown', null, 1],
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const [label, firstResult, expectedCalls] = cases[index];
    let calls = 0;
    const store = {
      rootDir: path.join(root, label),
      async append() {
        calls += 1;
        if (calls === 1) {
          if (firstResult === null) throw new Error('injected append throw');
          return firstResult;
        }
        return { ok: false, status: 'ambiguous', committed: 'unknown', reason: 'second-attempt-marker' };
      },
      async touch() { return { ok: true, status: 'success' }; },
    };
    const audit = makeAudit();
    const ctx = makeCtx();
    const capture = attachSummaryCapture(ctx, {
      summaryStore: store,
      audit,
      scopeGate: () => ({ governed: true }),
    });
    const session = makeSession(`SHAPE-${index}`);
    emitCycle(ctx, session, `K-${index}`, 1, T0, textBlocks(`shape ${label}`));
    assert.equal(await waitFor(() => calls === 1), true, label);
    await settle();
    emitCycle(ctx, session, `K-${index}`, 20, T0 + 100, textBlocks(`shape resend ${label}`));
    assert.equal(await waitFor(() => calls >= expectedCalls), true, `${label} calls`);
    await settle();
    assert.equal(calls, expectedCalls, `${label}: calls`);
    capture.dispose();
  }
});

test('dispose：释放旧 Session 强引用，但同 ID 的终态 ledger 仍防重；已 disposed 对象的事件不得把它重新挂回', async (t) => {
  const root = await freshRoot(t, 'disposed');
  let calls = 0;
  const store = {
    rootDir: root,
    async append() {
      calls += 1;
      return { ok: false, status: 'ambiguous', committed: 'unknown', reason: 'rename:EIO' };
    },
    async touch() { return { ok: true, status: 'success' }; },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = harness({ store, audit, ctx });
  const s = makeSession('DISPOSED-ID');
  emitCycle(ctx, s, 'K-DISPOSED', 1, T0, textBlocks('FIRST'));
  assert.equal(await waitFor(() => calls === 1), true);
  await settle();
  ctx.emit('session/disposed', s);
  assert.equal(audit.events.filter((e) => e.event === 'summary-write-failed').length, 1);

  // 已 disposed 的同一对象再来事件：不再观察、不读取、不 append。
  const readsBefore = s.seq;
  emitCycle(ctx, s, 'K-DISPOSED', 20, T0 + 100, textBlocks('SAME OBJECT AFTER DISPOSE'));
  await settle();
  assert.equal(calls, 1);
  assert.notEqual(s.seq, readsBefore);

  // 同 ID 新 Session 对象的新 epoch：同 store/同 K 的旧 terminal 必须继续压住。
  const s2 = makeSession('DISPOSED-ID');
  emitCycle(ctx, s2, 'K-DISPOSED', 40, T0 + 200, textBlocks('NEW OBJECT SAME ID SAME ROOT'));
  await settle();
  assert.equal(calls, 1, 'dispose 不得清掉同根域的防重账本');

  // 换根域后，同 ID 新对象的新链可写；说明旧 ledger 不是仅按 sessionId 永久拒绝。
  const other = createSummaryStore({ rootDir: await freshRoot(t, 'disposed-other'), clock: () => T0 });
  const switched = {
    get rootDir() { return other.rootDir; },
    append(sessionId, input) { calls += 1; return other.append(sessionId, input); },
    touch(sessionId) { return other.touch(sessionId); },
  };
  capture.dispose();
  const ctx2 = makeCtx();
  const capture2 = harness({ store: switched, audit: makeAudit(), ctx: ctx2 });
  const s3 = makeSession('DISPOSED-ID');
  emitCycle(ctx2, s3, 'K-DISPOSED', 1, T0, textBlocks('NEW ROOT NEW CAPTURE'));
  assert.equal(await waitFor(() => calls === 2), true);
  assert.equal(await waitFor(async () => (await other.query('DISPOSED-ID', {})).count === 1), true);
  capture2.dispose();
});
