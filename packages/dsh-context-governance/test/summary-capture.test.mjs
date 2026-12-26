/**
 * 摘要检查点捕获接线测试（REQ-20261225-01 FR-01～FR-08 / FR-24 / FR-33 / FR-34）。
 * 使用真实摘要 core（临时 rootDir）与假 ctx/session；不触真宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attachSummaryCapture } from '../src/summary-capture.js';
import { createSummaryStore } from '../src/summary/index.js';
import { EarlyCompactor } from '../src/compress/early.js';
import { wireEarlyCompaction } from '../src/compress/early-wiring.js';

async function tempRoot(prefix = 'cg-capture-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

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

function makeSession({ id = 'S1', header = {}, projection = null } = {}) {
  const events = new Map();
  const reads = [];
  const session = {
    id,
    header: { id, ...header },
    inheritedEventCount: 0,
    seq: 0,
    surface: { nodes: [] },
    _events: events,
    _reads: reads,
    _projection: projection,
    _failRead: null,
    isOwnSeq(seq) { return seq >= this.inheritedEventCount; },
    async readEvents(from = 0, to = this.seq) {
      reads.push([from, to]);
      if (this._failRead !== null && this._failRead(from, to)) {
        const error = new Error('injected read failure');
        error.code = 'EIO';
        throw error;
      }
      const out = [];
      for (let seq = from; seq < to; seq += 1) {
        const event = events.get(seq);
        if (event !== undefined) out.push(event);
      }
      return out;
    },
    _put(event) {
      events.set(event.seq, event);
      if (event.seq + 1 > this.seq) this.seq = event.seq + 1;
    },
  };
  return session;
}

function makeCtx(sessions = [], { projectionService = undefined } = {}) {
  const handlers = new Map();
  let service = projectionService;
  if (service === undefined) {
    service = {
      getProjections(session, keys) {
        const value = session._projection ?? null;
        return { asOfSeq: session.seq, values: { subagent: value }, meta: {} };
      },
    };
  }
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
    get(name) {
      if (name === 'sessionProjections') return service;
      return null;
    },
    sessions: { list: () => sessions },
    emit(name, ...args) {
      for (const handler of [...(handlers.get(name) ?? [])]) handler(...args);
    },
    handlerCount(name) {
      return (handlers.get(name) ?? []).length;
    },
    setProjectionService(next) { service = next; },
  };
}

function makeCycle({
  K = 'K1',
  base = 1,
  turn: turnOption,
  source,
  blocks = [{ type: 'text', text: 'summary body' }],
  time = 1000,
} = {}) {
  const src = source === undefined ? {} : { sourceCommandId: source };
  const turn = turnOption === undefined ? (source === undefined ? 7 : null) : turnOption;
  return {
    start: {
      type: 'compaction/start',
      seq: base,
      time: time - 2,
      data: { compactionId: K, turn, ...src },
    },
    summary: {
      type: 'compaction/summary',
      seq: base + 1,
      time,
      data: {
        compactionId: K,
        ...src,
        summary: blocks,
        shadowedRange: { start: 100, end: 102 },
        shadowedSeqs: [100, 101, 102],
        shadowedTokenCount: 3,
      },
    },
    checkpoint: {
      type: 'user/message',
      seq: base + 2,
      time: time + 1,
      data: { role: 'user', content: [], source: { kind: 'compact-checkpoint', compactionId: K, ...src } },
      surfaceOp: { op: 'replace', startSeq: 100, endSeq: 102 },
      sourceEventSeqs: [base, base + 1, 100, 101, 102],
    },
    end: {
      type: 'compaction/end',
      seq: base + 3,
      time: time + 2,
      data: { compactionId: K, ...src, turn },
    },
  };
}

function spySummary(cycle) {
  let count = 0;
  const blocks = cycle.summary.data.summary;
  Object.defineProperty(cycle.summary.data, 'summary', {
    configurable: true,
    enumerable: true,
    get() { count += 1; return blocks; },
  });
  return { get count() { return count; } };
}

function emit(ctx, session, event) {
  session._put(event);
  ctx.emit('session/event', session, event);
}

/** 发送一个完整链；end 前把 surface 换成只含 checkpoint（去掉被遮蔽 seq）。 */
function emitCycle(ctx, session, cycle, { end = true, nodes = null } = {}) {
  emit(ctx, session, cycle.start);
  emit(ctx, session, cycle.summary);
  emit(ctx, session, cycle.checkpoint);
  if (nodes === null) session.surface.nodes = [0, cycle.checkpoint.seq];
  else session.surface.nodes = nodes;
  if (end) emit(ctx, session, cycle.end);
}

async function waitFor(fn, timeout = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeout) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settle() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function setup(options = {}) {
  const root = await tempRoot();
  const clock = options.clock ?? (() => 5000);
  const store = createSummaryStore({ rootDir: root, clock });
  const audit = options.audit ?? makeAudit();
  const sessions = options.sessions ?? [];
  const ctx = makeCtx(sessions);
  const gate = options.scopeGate ?? (() => ({ governed: true }));
  const capture = attachSummaryCapture(ctx, {
    summaryStore: store,
    audit,
    scopeGate: gate,
    ...(options.auditFor ? { auditFor: options.auditFor } : {}),
  });
  return { root, store, audit, ctx, capture };
}

async function allEntries(store, id = 'S1') {
  const result = await store.query(id, { type: '摘要', limit: 100 });
  if (result.ok !== true) return result.entries ?? [];
  return result.entries;
}

test('auto：end 后才精确读 summarySeq 原文并原样写入（多块/首尾空白/>8000）', async () => {
  const h = await setup();
  const session = makeSession();
  h.ctx.sessions.list = () => [];
  const text = `  开头空白 ${'长'.repeat(9000)} 末尾空白  `;
  const blocks = [{ type: 'text', text }, { type: 'text', text: '第二块\n原样' }];
  const cycle = makeCycle({ blocks, time: 1717171717 });
  const spy = spySummary(cycle);
  emitCycle(h.ctx, session, cycle);
  assert.equal(spy.count, 0, 'summary 回调阶段不得读取 data.summary');
  assert.equal(await waitFor(async () => (await allEntries(h.store)).length === 1), true);
  assert.equal(spy.count, 1, '仅精确认读一次原文');
  const list = await allEntries(h.store);
  assert.equal(list[0].hostTime, 1717171717, 'hostTime 取 summary 事件 time');
  const detail = await h.store.query('S1', { ids: [list[0].id] });
  assert.equal(detail.entries[0].text, text + '第二块\n原样');
  assert.deepEqual(detail.entries[0].blocks, blocks);
  assert.deepEqual(session._reads, [[cycle.summary.seq, cycle.summary.seq + 1]]);
  assert.ok(h.audit.events.some((e) => e.event === 'summary-write'));
  assert.equal(JSON.stringify(h.audit.events).includes('开头空白'), false, '审计不得含摘要正文');
  h.capture.dispose();
});

test('auto：未闭合（仅 summary/缺 end）不读不写；无 start 不写；end error（含空串）不读不写', async () => {
  const h = await setup();
  const s1 = makeSession({ id: 'S1' });
  const c1 = makeCycle({ K: 'K1' });
  const spy1 = spySummary(c1);
  emit(h.ctx, s1, c1.start);
  emit(h.ctx, s1, c1.summary);
  await settle();
  assert.equal(spy1.count, 0);
  assert.equal((await allEntries(h.store, 'S1')).length, 0);

  const s2 = makeSession({ id: 'S2' });
  const c2 = makeCycle({ K: 'K2' });
  emit(h.ctx, s2, c2.summary);
  emit(h.ctx, s2, c2.checkpoint);
  emit(h.ctx, s2, c2.end);
  await settle();
  assert.equal(s2._reads.length, 0);
  assert.equal((await allEntries(h.store, 'S2')).length, 0);

  const s3 = makeSession({ id: 'S3' });
  const c3 = makeCycle({ K: 'K3' });
  c3.end.data.error = '';
  emitCycle(h.ctx, s3, c3);
  await settle();
  assert.equal(s3._reads.length, 0, 'error 字段存在即失败，即使空串');
  assert.equal((await allEntries(h.store, 'S3')).length, 0);

  // 缺 start：只发 summary/checkpoint/end
  const s4 = makeSession({ id: 'S4' });
  const c4 = makeCycle({ K: 'K4' });
  for (const e of [c4.summary, c4.checkpoint, c4.end]) emit(h.ctx, s4, e);
  await settle();
  assert.equal(s4._reads.length, 0);
  assert.equal((await allEntries(h.store, 'S4')).length, 0);
  h.capture.dispose();
});

test('auto：坏链全部拒绝（错 K / 坏 range / sourceEventSeqs 缺项 / surface 残留 shadowed / 顺序乱）', async () => {
  const h = await setup();
  const cases = [
    (c) => { c.checkpoint.data.source.compactionId = 'OTHER'; },
    (c) => { c.checkpoint.surfaceOp.endSeq = 999; },
    (c) => { c.checkpoint.sourceEventSeqs = c.checkpoint.sourceEventSeqs.filter((s) => s !== c.summary.seq); },
    (c) => { c.summary.data.shadowedSeqs = [100, 101, 102, 103]; },
    (c) => { c.summary.data.shadowedSeqs.push('x'); },
    (c) => { c.end.data.error = 'boom'; },
    (c) => { c.end.data.sourceCommandId = 'mismatch'; },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const id = `BAD${i}`;
    const s = makeSession({ id });
    const c = makeCycle({ K: `BK${i}`, base: 1 });
    cases[i](c);
    emitCycle(h.ctx, s, c);
    await settle();
    assert.equal(s._reads.length, 0, `case ${i} 不应精确认读`);
    assert.equal((await allEntries(h.store, id)).length, 0, `case ${i} 不应写入`);
  }
  // surface 不含 checkpoint
  const s1 = makeSession({ id: 'SURF1' });
  emitCycle(h.ctx, s1, makeCycle({ K: 'SK1' }), { nodes: [0] });
  await settle();
  assert.equal(s1._reads.length, 0);
  assert.equal((await allEntries(h.store, 'SURF1')).length, 0);
  // surface 仍含 shadowed
  const s2 = makeSession({ id: 'SURF2' });
  emitCycle(h.ctx, s2, makeCycle({ K: 'SK2' }), { nodes: [0, 3, 100] });
  await settle();
  assert.equal(s2._reads.length, 0);
  assert.equal((await allEntries(h.store, 'SURF2')).length, 0);
  // 顺序乱：end seq 小于 checkpoint
  const s3 = makeSession({ id: 'ORDER' });
  const c3 = makeCycle({ K: 'OK1' });
  c3.end.seq = c3.checkpoint.seq - 1;
  emitCycle(h.ctx, s3, c3);
  await settle();
  assert.equal(s3._reads.length, 0);
  h.capture.dispose();
});

test('auto：不同 K 同文各一条；同 K 重复 end / 重送只一条且不覆盖', async () => {
  const h = await setup();
  const session = makeSession();
  const blocks = [{ type: 'text', text: '逐字相同' }];
  emitCycle(h.ctx, session, makeCycle({ K: 'A', base: 1, blocks }));
  assert.equal(await waitFor(async () => (await allEntries(h.store)).length === 1), true);
  emitCycle(h.ctx, session, makeCycle({ K: 'B', base: 10, blocks }));
  assert.equal(await waitFor(async () => (await allEntries(h.store)).length === 2), true);
  // 同 K 重复 end
  const end = session._events.get(4);
  h.ctx.emit('session/event', session, end);
  await settle();
  assert.equal((await allEntries(h.store)).length, 2);
  // 同 K 全新重复链（模拟重启重送）
  const s2 = makeSession({ id: 'S1' });
  emitCycle(h.ctx, s2, makeCycle({ K: 'A', base: 20, blocks }));
  assert.equal(await waitFor(async () => (await allEntries(h.store)).length === 2), true);
  const before = (await allEntries(h.store)).map((e) => e.id).sort();
  await settle();
  assert.deepEqual((await allEntries(h.store)).map((e) => e.id).sort(), before);
  h.capture.dispose();
});

test('manual：end 未 done 不写；run+成功 done 且 sourceEventSeq===summarySeq 才写；失败/错 seq 不写', async () => {
  const h = await setup();
  const s1 = makeSession({ id: 'M1' });
  const c1 = makeCycle({ K: 'MK1', source: 'cmd-1' });
  emitCycle(h.ctx, s1, c1);
  await settle();
  assert.equal(s1._reads.length, 0, '没有命令回执不得读');
  assert.equal((await allEntries(h.store, 'M1')).length, 0);

  emit(h.ctx, s1, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-1', name: 'compact', args: '' } });
  await settle();
  assert.equal((await allEntries(h.store, 'M1')).length, 0, 'run 不够，还要 done');

  emit(h.ctx, s1, {
    type: 'command/done', seq: 11, time: 2,
    data: { commandId: 'cmd-1', kind: 'success', sourceEventSeq: c1.summary.seq },
  });
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'M1')).length === 1), true);
  assert.deepEqual(s1._reads, [[c1.summary.seq, c1.summary.seq + 1]]);

  const s2 = makeSession({ id: 'M2' });
  const c2 = makeCycle({ K: 'MK2', source: 'cmd-2' });
  emitCycle(h.ctx, s2, c2);
  emit(h.ctx, s2, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-2' } });
  emit(h.ctx, s2, {
    type: 'command/done', seq: 11, time: 2,
    data: { commandId: 'cmd-2', kind: 'success', sourceEventSeq: c2.summary.seq + 99 },
  });
  await settle();
  assert.equal((await allEntries(h.store, 'M2')).length, 0);

  const s3 = makeSession({ id: 'M3' });
  const c3 = makeCycle({ K: 'MK3', source: 'cmd-3' });
  emitCycle(h.ctx, s3, c3);
  emit(h.ctx, s3, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-3' } });
  emit(h.ctx, s3, { type: 'command/done', seq: 11, time: 2, data: { commandId: 'cmd-3', kind: 'error' } });
  await settle();
  assert.equal((await allEntries(h.store, 'M3')).length, 0);

  // done 先到、run 后到 → 仍可写（两回执都观察到）
  const s4 = makeSession({ id: 'M4' });
  const c4 = makeCycle({ K: 'MK4', source: 'cmd-4' });
  emitCycle(h.ctx, s4, c4);
  emit(h.ctx, s4, { type: 'command/done', seq: 11, time: 2, data: { commandId: 'cmd-4', kind: 'success', sourceEventSeq: c4.summary.seq } });
  await settle();
  assert.equal((await allEntries(h.store, 'M4')).length, 0);
  emit(h.ctx, s4, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-4' } });
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'M4')).length === 1), true);
  h.capture.dispose();
});

test('manual：缺 run 即使 done 成功不写；dispose 后到达 done 不写', async () => {
  const h = await setup();
  const s1 = makeSession({ id: 'N1' });
  const c1 = makeCycle({ K: 'NK1', source: 'cmd-n1' });
  emitCycle(h.ctx, s1, c1);
  emit(h.ctx, s1, { type: 'command/done', seq: 11, time: 2, data: { commandId: 'cmd-n1', kind: 'success', sourceEventSeq: c1.summary.seq } });
  await settle();
  assert.equal((await allEntries(h.store, 'N1')).length, 0);

  const s2 = makeSession({ id: 'N2' });
  const c2 = makeCycle({ K: 'NK2', source: 'cmd-n2' });
  emitCycle(h.ctx, s2, c2);
  emit(h.ctx, s2, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-n2' } });
  h.capture.dispose();
  emit(h.ctx, s2, { type: 'command/done', seq: 11, time: 2, data: { commandId: 'cmd-n2', kind: 'success', sourceEventSeq: c2.summary.seq } });
  await settle();
  assert.equal((await allEntries(h.store, 'N2')).length, 0);
  assert.equal(h.ctx.handlerCount('session/event'), 0);
});

test('early：仅 compactNow 元数据到达才写；null/无元数据/不匹配不写；turn:null', async () => {
  const h = await setup();
  const s1 = makeSession({ id: 'E1' });
  const c1 = makeCycle({ K: 'EK1', turn: null, source: 'early-auto' });
  emitCycle(h.ctx, s1, c1);
  await settle();
  assert.equal(s1._reads.length, 0, '没有早压结果元数据不读不写');
  assert.equal((await allEntries(h.store, 'E1')).length, 0);

  h.capture.recordEarlyResult(s1, null);
  h.capture.recordEarlyResult(s1, { compactionId: 'EK1', startSeq: 1 });
  h.capture.recordEarlyResult(s1, {
    compactionId: 'EK1', startSeq: 1, summarySeq: 2, endSeq: 4, sourceCommandId: 'wrong',
  });
  await settle();
  assert.equal(s1._reads.length, 0);

  h.capture.recordEarlyResult(s1, {
    compactionId: 'EK1', startSeq: 1, summarySeq: 2, endSeq: 4, sourceCommandId: 'early-auto',
  });
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'E1')).length === 1), true);
  assert.ok(h.audit.events.some((e) => e.event === 'summary-write' && e.details.trigger === 'early'));
  h.capture.dispose();
});

test('early：EarlyCompactor.attempt 正常返回才回调元数据，不读取 summary；返回值/拒绝不变', async () => {
  const blocks = [{ type: 'text', text: 'SECRET-SUMMARY-BODY' }];
  let summaryReads = 0;
  const completed = {
    compactionId: 'CK1', startSeq: 11, summarySeq: 12, endSeq: 14,
    sourceCommandId: 'early-auto',
    get summary() { summaryReads += 1; return blocks; },
  };
  const seen = [];
  const engine = { async compactNow() { return completed; } };
  const compactor = new EarlyCompactor({ getEngine: () => engine, armed: true });
  const result = await compactor.attempt({ turnEnded: true, agentIdle: true, onResult: (m) => seen.push(m) });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(seen, [{ compactionId: 'CK1', startSeq: 11, summarySeq: 12, endSeq: 14, sourceCommandId: 'early-auto' }]);
  assert.equal(summaryReads, 0, 'onResult 不得读取 completed.summary');

  // 返回 null / undefined → 不回调，accepted 形状不变
  const seenNull = [];
  const nullCompactor = new EarlyCompactor({ getEngine: () => ({ async compactNow() { return null; } }), armed: true });
  assert.deepEqual(await nullCompactor.attempt({ turnEnded: true, agentIdle: true, onResult: (m) => seenNull.push(m) }), { accepted: true });
  assert.equal(seenNull.length, 0);

  // 回调抛错不影响 accepted
  const throwCompactor = new EarlyCompactor({ getEngine: () => engine, armed: true });
  assert.deepEqual(await throwCompactor.attempt({ turnEnded: true, agentIdle: true, onResult: () => { throw new Error('cb'); } }), { accepted: true });
});

test('early：wireEarlyCompaction onEarlyResult 只收元数据、不改 accepted/冷却/审计', async () => {
  const seen = [];
  const auditEvents = [];
  const session = { id: 'W1', header: { id: 'W1' }, seq: 20 };
  const agent = { session };
  const guard = { status: { pressure: { measuredTokens: 680000, estimatedTokens: 400000 }, stats: { pending: 0 }, lastReport: null } };
  const resultObject = {
    compactionId: 'WK1', startSeq: 11, summarySeq: 12, endSeq: 14,
    sourceCommandId: 'early-auto',
    get summary() { throw new Error('must not read'); },
  };
  let calls = 0;
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [agent] };
      if (name === 'agentPresets') return { serviceFor: () => ({ async compactNow() { calls += 1; return resultObject; } }) };
      return null;
    },
  };
  const wired = wireEarlyCompaction({
    ctx, subscribe: false,
    getGuard: () => guard,
    getPolicy: () => ({ early: true, values: { 'compact.at': 0.6, 'compact.estimateSafety': 1.35, 'compact.cooldownMin': 10, 'compact.minDeltaTokens': 0 }, window: { currentTokens: 1048576, native: 0.6934 } }),
    getArmed: () => true,
    getScope: () => ({ governed: true }),
    audit: { append: (e, d) => { auditEvents.push({ e, d }); return true; } },
    logger: { warn() {}, info() {} },
    onEarlyResult: (s, m) => seen.push({ id: s.id, ...m }),
  });
  await wired.check(session);
  assert.equal(calls, 1);
  assert.deepEqual(seen, [{ id: 'W1', compactionId: 'WK1', startSeq: 11, summarySeq: 12, endSeq: 14, sourceCommandId: 'early-auto' }]);
  assert.ok(auditEvents.some((x) => x.e === 'early-forced'));
  wired.stop();
});

test('scope：governed ordinary/side/rewind/fork 都记；unmanaged、origin subagent、自有 descriptor 不记', async () => {
  const h = await setup();
  const allowed = [
    { id: 'G-ordinary', header: {} },
    { id: 'G-side', header: { origin: 'side', parentSession: 'P' } },
    { id: 'G-rewind', header: { origin: 'rewind', parentSession: 'P' } },
    { id: 'G-fork', header: { parentSession: 'P', isSeeded: true, delegationDepth: 2, agentPreset: 'x', name: 'subagent-looking' } },
  ];
  for (let i = 0; i < allowed.length; i += 1) {
    const s = makeSession(allowed[i]);
    emitCycle(h.ctx, s, makeCycle({ K: `GK${i}`, base: 1 }));
  }
  assert.equal(await waitFor(async () => {
    let total = 0;
    for (const a of allowed) total += (await allEntries(h.store, a.id)).length;
    return total === allowed.length;
  }), true);

  const sub = makeSession({ id: 'G-sub', header: { origin: 'subagent', parentSession: 'P' } });
  emitCycle(h.ctx, sub, makeCycle({ K: 'SUBK' }));
  await settle();
  assert.equal((await allEntries(h.store, 'G-sub')).length, 0);

  const desc = makeSession({ id: 'G-desc', projection: { mode: 'one-shot', seq: 0 } });
  emitCycle(h.ctx, desc, makeCycle({ K: 'DESCK' }));
  await settle();
  assert.equal((await allEntries(h.store, 'G-desc')).length, 0);

  // 仅继承祖先 descriptor：seq 不属于本会话 → 不排除
  const inherited = makeSession({ id: 'G-inherited', projection: { mode: 'one-shot', seq: 0 } });
  inherited.inheritedEventCount = 3;
  emitCycle(h.ctx, inherited, makeCycle({ K: 'INHK' }));
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'G-inherited')).length === 1), true);

  // unmanaged 不记
  const unmanaged = makeSession({ id: 'G-unmanaged' });
  const h2 = await setup({ scopeGate: () => ({ governed: false, skipReason: 'unmanaged' }) });
  emitCycle(h2.ctx, unmanaged, makeCycle({ K: 'UNK' }));
  await settle();
  assert.equal((await allEntries(h2.store, 'G-unmanaged')).length, 0);
  h.capture.dispose();
  h2.capture.dispose();
});

test('scope：无 projection 服务时按自有 descriptor 事件排除；分类抛错 fail-closed', async () => {
  const h = await setup();
  const ctx = h.ctx;
  ctx.setProjectionService(null);
  const sub = makeSession({ id: 'DSUB' });
  emit(h.ctx, sub, { type: 'subagent/descriptor', seq: 0, time: 0, data: { mode: 'one-shot' } });
  emitCycle(h.ctx, sub, makeCycle({ K: 'DSK', base: 1 }));
  await settle();
  assert.equal((await allEntries(h.store, 'DSUB')).length, 0);

  const ordinary = makeSession({ id: 'DORD' });
  emitCycle(h.ctx, ordinary, makeCycle({ K: 'DOK', base: 1 }));
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'DORD')).length === 1), true);
  h.capture.dispose();

  const h2 = await setup({ scopeGate: () => { throw new Error('gate exploded'); } });
  const s = makeSession({ id: 'FAIL' });
  emitCycle(h2.ctx, s, makeCycle({ K: 'FK' }));
  await settle();
  assert.equal(s._reads.length, 0);
  assert.equal((await allEntries(h2.store, 'FAIL')).length, 0);
  h2.capture.dispose();
});

test('失败：readEvents 抛错/校验失败不写且只留无正文失败审计；audit 抛错不影响写入', async () => {
  const h = await setup();
  const s1 = makeSession({ id: 'RFAIL' });
  s1._failRead = (from, to) => to === from + 1 && from === 2;
  emitCycle(h.ctx, s1, makeCycle({ K: 'RFK', base: 1 }));
  await settle();
  assert.equal((await allEntries(h.store, 'RFAIL')).length, 0);
  const failed = h.audit.events.find((e) => e.event === 'summary-write-failed' && e.details.sessionId === 'RFAIL');
  assert.ok(failed);
  assert.equal(failed.details.reason, 'summary-read-failed');
  assert.equal(JSON.stringify(failed.details).includes('summary body'), false);

  // 读回事件被篡改（同 seq 但 type 不符）→ 不写
  const s2 = makeSession({ id: 'TAMPER' });
  const c2 = makeCycle({ K: 'TK', base: 1 });
  emit(h.ctx, s2, c2.start);
  emit(h.ctx, s2, c2.summary);
  emit(h.ctx, s2, c2.checkpoint);
  s2.surface.nodes = [0, c2.checkpoint.seq];
  s2._events.get(c2.summary.seq).type = 'compaction/other';
  emit(h.ctx, s2, c2.end);
  await settle();
  assert.equal((await allEntries(h.store, 'TAMPER')).length, 0);
  assert.ok(h.audit.events.some((e) => e.event === 'summary-write-failed' && e.details.reason === 'summary-event-invalid'));
  h.capture.dispose();

  // audit append 抛错，仍写入且不抛宿主
  const root = await tempRoot();
  const store = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const throwingAudit = { append() { throw new Error('audit exploded'); } };
  const ctx = makeCtx();
  const capture = attachSummaryCapture(ctx, { summaryStore: store, audit: throwingAudit, scopeGate: () => ({ governed: true }) });
  const s3 = makeSession({ id: 'AUD' });
  emitCycle(ctx, s3, makeCycle({ K: 'AK', base: 1 }));
  assert.equal(await waitFor(async () => (await allEntries(store, 'AUD')).length === 1), true);
  capture.dispose();
});

test('失败：append ambiguous 后重送不再写；uncommitted-failed 后新正常同 K 链可写一条；append 抛错不抛出', async () => {
  const root = await tempRoot();
  const real = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const audit = makeAudit();
  const ctx = makeCtx();
  const calls = [];
  let mode = 'ambiguous';
  const store = {
    async append(id, input) {
      calls.push(input.cycle);
      if (mode === 'ambiguous') return { ok: false, status: 'ambiguous', committed: 'unknown', reason: 'rename:EIO' };
      if (mode === 'uncommitted') return { ok: false, status: 'uncommitted-failed', committed: false, reason: 'write:EIO' };
      if (mode === 'throw') throw Object.assign(new Error('boom'), { code: 'EIO' });
      return real.append(id, input);
    },
    touch: real.touch,
  };
  const capture = attachSummaryCapture(ctx, { summaryStore: store, audit, scopeGate: () => ({ governed: true }) });
  const s = makeSession({ id: 'F1' });
  emitCycle(ctx, s, makeCycle({ K: 'FK1', base: 1 }));
  assert.equal(await waitFor(() => calls.length === 1), true);
  await settle();
  assert.ok(audit.events.some((e) => e.event === 'summary-write-failed'));
  assert.equal((await allEntries(real, 'F1')).length, 0);

  // 同 K 重送：ledger 终态 → 不再调用 append
  emitCycle(ctx, s, makeCycle({ K: 'FK1', base: 20 }));
  await settle();
  assert.equal(calls.length, 1, 'ambiguous 后重送不得再写');
  assert.equal((await allEntries(real, 'F1')).length, 0);

  // uncommitted：第一次失败，新链同 K 可以写
  mode = 'uncommitted';
  const s2 = makeSession({ id: 'F2' });
  emitCycle(ctx, s2, makeCycle({ K: 'FK2', base: 1 }));
  assert.equal(await waitFor(() => calls.length === 2), true);
  await settle();
  assert.equal((await allEntries(real, 'F2')).length, 0);
  mode = 'ok';
  emitCycle(ctx, s2, makeCycle({ K: 'FK2', base: 20 }));
  assert.equal(await waitFor(() => calls.length === 3), true);
  assert.equal(await waitFor(async () => (await allEntries(real, 'F2')).length === 1), true);
  // 再送同 K 不写
  emitCycle(ctx, s2, makeCycle({ K: 'FK2', base: 40 }));
  await settle();
  assert.equal(calls.length, 3);

  // append throw：不抛宿主，终态不再写
  mode = 'throw';
  const s3 = makeSession({ id: 'F3' });
  emitCycle(ctx, s3, makeCycle({ K: 'FK3', base: 1 }));
  assert.equal(await waitFor(() => calls.length === 4), true);
  await settle();
  assert.equal((await allEntries(real, 'F3')).length, 0);
  assert.ok(audit.events.some((e) => e.event === 'summary-write-failed' && e.details.reason === 'append-thrown'));
  emitCycle(ctx, s3, makeCycle({ K: 'FK3', base: 20 }));
  await settle();
  assert.equal(calls.length, 4);
  capture.dispose();
});

test('dispose：清监听与 pending；之后事件不再写', async () => {
  const h = await setup();
  const s = makeSession({ id: 'D1' });
  const c = makeCycle({ K: 'DK', base: 1 });
  emit(h.ctx, s, c.start);
  emit(h.ctx, s, c.summary);
  emit(h.ctx, s, c.checkpoint);
  h.capture.dispose();
  s.surface.nodes = [0, c.checkpoint.seq];
  emit(h.ctx, s, c.end);
  await settle();
  assert.equal(s._reads.length, 0);
  assert.equal((await allEntries(h.store, 'D1')).length, 0);
  assert.equal(h.ctx.handlerCount('session/event'), 0);
  assert.equal(h.ctx.handlerCount('session/created'), 0);
  assert.equal(h.ctx.handlerCount('session/disposed'), 0);
  h.capture.dispose(); // 幂等
});

test('touch：startup/list 与 created 异步触达，unmanaged 不触达，真实 core 可重复调用', async () => {
  const root = await tempRoot();
  const real = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const touched = [];
  const store = {
    append: real.append,
    async touch(id) { touched.push(id); return real.touch(id); },
  };
  const startupSession = makeSession({ id: 'T-start' });
  const ctx = makeCtx([startupSession]);
  let gateCalls = 0;
  const capture = attachSummaryCapture(ctx, {
    summaryStore: store,
    audit: makeAudit(),
    scopeGate: () => { gateCalls += 1; return { governed: true }; },
  });
  assert.equal(await waitFor(() => touched.includes('T-start')), true);
  assert.ok(gateCalls >= 1);

  const created = makeSession({ id: 'T-created' });
  ctx.emit('session/created', created);
  assert.equal(await waitFor(() => touched.includes('T-created')), true);
  ctx.emit('session/created', created);
  await settle();
  assert.equal(touched.filter((id) => id === 'T-created').length, 2, 'created 每次触达；core touch 幂等');
  assert.equal((await allEntries(real, 'T-created')).length, 0);
  capture.dispose();
});

test('touch：未纳管会话 startup/created 不触达', async () => {
  const root = await tempRoot();
  const real = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const touched = [];
  const store = { append: real.append, async touch(id) { touched.push(id); return real.touch(id); } };
  const s = makeSession({ id: 'T-unmanaged' });
  const ctx = makeCtx([s]);
  const capture = attachSummaryCapture(ctx, { summaryStore: store, audit: makeAudit(), scopeGate: () => ({ governed: false }) });
  await settle();
  ctx.emit('session/created', makeSession({ id: 'T-unmanaged2' }));
  await settle();
  assert.deepEqual(touched, []);
  capture.dispose();
});

test('不同会话同 K 同文各自独立；session/disposed 清 pending，迟到 done 不写', async () => {
  const h = await setup();
  const blocks = [{ type: 'text', text: '同一文本' }];
  for (const id of ['DS1', 'DS2']) {
    emitCycle(h.ctx, makeSession({ id }), makeCycle({ K: 'SHARED-K', base: 1, blocks }));
  }
  assert.equal(await waitFor(async () => {
    return (await allEntries(h.store, 'DS1')).length === 1 && (await allEntries(h.store, 'DS2')).length === 1;
  }), true);

  const s = makeSession({ id: 'DISP' });
  const c = makeCycle({ K: 'DISPK', source: 'cmd-disp' });
  emitCycle(h.ctx, s, c);
  emit(h.ctx, s, { type: 'command/run', seq: 10, time: 1, data: { commandId: 'cmd-disp' } });
  h.ctx.emit('session/disposed', s);
  emit(h.ctx, s, { type: 'command/done', seq: 11, time: 2, data: { commandId: 'cmd-disp', kind: 'success', sourceEventSeq: c.summary.seq } });
  await settle();
  assert.equal((await allEntries(h.store, 'DISP')).length, 0);
  h.capture.dispose();
});

test('已删除周期重送不复活（core tombstone + 捕获不绕过）', async () => {
  const root = await tempRoot();
  const store = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const seeded = await store.append('DEL', { cycle: 'OLD', hostTime: 4000, blocks: [{ type: 'text', text: '旧摘要' }] });
  assert.equal(seeded.ok, true);
  await store.setRetention('DEL', { N: '1' });
  const second = await store.append('DEL', { cycle: 'NEW', hostTime: 5000, blocks: [{ type: 'text', text: '新摘要' }] });
  assert.equal(second.ok, true);
  const afterPrune = await allEntries(store, 'DEL');
  assert.equal(afterPrune.length, 1);
  assert.equal(afterPrune[0].cycle, 'NEW');

  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = attachSummaryCapture(ctx, { summaryStore: store, audit, scopeGate: () => ({ governed: true }) });
  const s = makeSession({ id: 'DEL' });
  emitCycle(ctx, s, makeCycle({ K: 'OLD', base: 1 }));
  await settle();
  const entries = await allEntries(store, 'DEL');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].cycle, 'NEW');
  assert.ok(audit.events.some((e) => e.event === 'summary-write-resend-deleted'));
  capture.dispose();
});

test('重启（新 capture 实例、同一 core root）重送已存在周期：core 去重不增第二条', async () => {
  const root = await tempRoot();
  const store = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const blocks = [{ type: 'text', text: '重送正文' }];
  const ctx1 = makeCtx();
  const audit1 = makeAudit();
  const cap1 = attachSummaryCapture(ctx1, { summaryStore: store, audit: audit1, scopeGate: () => ({ governed: true }) });
  const s1 = makeSession({ id: 'RESTART' });
  emitCycle(ctx1, s1, makeCycle({ K: 'RK', base: 1, blocks }));
  assert.equal(await waitFor(async () => (await allEntries(store, 'RESTART')).length === 1), true);
  cap1.dispose();

  const ctx2 = makeCtx();
  const audit2 = makeAudit();
  const cap2 = attachSummaryCapture(ctx2, { summaryStore: store, audit: audit2, scopeGate: () => ({ governed: true }) });
  const s2 = makeSession({ id: 'RESTART' });
  emitCycle(ctx2, s2, makeCycle({ K: 'RK', base: 20, blocks }));
  assert.equal(await waitFor(() => audit2.events.some((e) => e.event === 'summary-write-dedup')), true);
  assert.equal((await allEntries(store, 'RESTART')).length, 1);
  assert.equal(s2._reads.length, 1, '重送仍精确认读原文，由 core 去重');
  cap2.dispose();
});

test('写入后外层再失败/再试不删不改已写摘要', async () => {
  const h = await setup();
  const s = makeSession({ id: 'AFTER' });
  const c = makeCycle({ K: 'AFK', base: 1 });
  emitCycle(h.ctx, s, c);
  assert.equal(await waitFor(async () => (await allEntries(h.store, 'AFTER')).length === 1), true);
  const before = (await allEntries(h.store, 'AFTER'))[0];
  // 同会话后续失败的外层命令/错误 end 不影响已写条目
  emit(h.ctx, s, { type: 'command/done', seq: 20, time: 5, data: { commandId: 'other', kind: 'error' } });
  emit(h.ctx, s, { type: 'compaction/end', seq: 21, time: 6, data: { compactionId: 'AFK', error: 'late-error' } });
  await settle();
  const after = await allEntries(h.store, 'AFTER');
  assert.equal(after.length, 1);
  assert.equal(after[0].id, before.id);
  assert.equal(after[0].hostTime, before.hostTime);
  h.capture.dispose();
});
