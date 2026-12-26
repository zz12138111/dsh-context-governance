/**
 * R-01／SC-02 自动压缩闭合边界的开发补充回归（FR-02／FR-08，需求解释已核）。
 *
 * 合成范围：只在临时目录用真实 attachSummaryCapture、真实摘要 core、真实
 * EarlyCompactor 与 wireEarlyCompaction，配可控假宿主事件、可控 flush stub。
 * 不调用真实 DSH、不注入真实宿主、不触碰真实会话/用户数据/凭据。
 * manual 的“flush 拒绝”以公开事件形状模拟：end 无 error 后持久化失败，命令不发
 * success done 而发 error done；early 以 compactNow reject（含持久化 flush 失败）
 * 模拟。只证明合成闭合/失败关闭，不是宿主 durable/flush ack，也不是真机验证。
 *
 * 既有覆盖不重复：summary-capture.test.mjs 已验 auto 正常闭合、缺 end、error
 * end（含空串）、坏 checkpoint 范围/surface、重复送达、读/写失败、外层后续失败
 * 不撤销已闭合记录，manual 缺 run/失败 done/错 sourceEventSeq，early null/无元数据
 * 和 source 错配。本文件只补真正缺失的合同负例，并保留一条正确元数据正对照。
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

function makeSession(id) {
  const events = new Map();
  const reads = [];
  return {
    id,
    header: { id },
    inheritedEventCount: 0,
    seq: 0,
    surface: { nodes: [] },
    _events: events,
    _reads: reads,
    isOwnSeq(seq) { return seq >= this.inheritedEventCount; },
    async readEvents(from = 0, to = this.seq) {
      reads.push([from, to]);
      const out = [];
      for (let seq = from; seq < to; seq += 1) {
        const event = events.get(seq);
        if (event !== undefined) out.push(event);
      }
      return out;
    },
    put(event) {
      events.set(event.seq, event);
      if (event.seq + 1 > this.seq) this.seq = event.seq + 1;
    },
  };
}

function makeCtx() {
  const handlers = new Map();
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
      if (name === 'sessionProjections') {
        return { getProjections: (session) => ({ asOfSeq: session.seq, values: { subagent: null }, meta: {} }) };
      }
      return null;
    },
    emit(name, ...args) {
      for (const handler of [...(handlers.get(name) ?? [])]) handler(...args);
    },
  };
}

function emit(ctx, session, event) {
  session.put(event);
  ctx.emit('session/event', session, event);
}

function emitCycle(ctx, session, cycle) {
  emit(ctx, session, cycle.start);
  emit(ctx, session, cycle.summary);
  emit(ctx, session, cycle.checkpoint);
  session.surface.nodes = [0, cycle.checkpoint.seq];
  emit(ctx, session, cycle.end);
}

function makeCycle({ K, base = 1, source }) {
  const src = source === undefined ? {} : { sourceCommandId: source };
  return {
    start: {
      type: 'compaction/start',
      seq: base,
      time: 998,
      data: { compactionId: K, turn: null, ...src },
    },
    summary: {
      type: 'compaction/summary',
      seq: base + 1,
      time: 1000,
      data: {
        compactionId: K,
        ...src,
        summary: [{ type: 'text', text: `R-01 synthetic body ${K}` }],
        shadowedRange: { start: 100, end: 102 },
        shadowedSeqs: [100, 101, 102],
        shadowedTokenCount: 3,
      },
    },
    checkpoint: {
      type: 'user/message',
      seq: base + 2,
      time: 1001,
      data: { role: 'user', content: [], source: { kind: 'compact-checkpoint', compactionId: K, ...src } },
      surfaceOp: { op: 'replace', startSeq: 100, endSeq: 102 },
      sourceEventSeqs: [base, base + 1, 100, 101, 102],
    },
    end: {
      type: 'compaction/end',
      seq: base + 3,
      time: 1002,
      data: { compactionId: K, ...src, turn: null },
    },
  };
}

async function settle() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function waitFor(fn, timeout = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeout) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function makeHarness(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-r01-'));
  const real = createSummaryStore({ rootDir: root, clock: () => 5000 });
  const appendCalls = [];
  const store = {
    rootDir: root,
    async append(id, input) {
      appendCalls.push({ id, cycle: input.cycle });
      return real.append(id, input);
    },
    async touch(id) { return real.touch(id); },
  };
  const audit = makeAudit();
  const ctx = makeCtx();
  const capture = attachSummaryCapture(ctx, {
    summaryStore: store,
    audit,
    scopeGate: () => ({ governed: true }),
  });
  t.after(async () => {
    capture.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, real, appendCalls, audit, ctx, capture };
}

async function allEntries(real, id) {
  const result = await real.query(id, { type: '摘要', limit: 100 });
  assert.equal(result.ok, true);
  return result.entries ?? [];
}

const EARLY_POLICY = {
  early: true,
  values: { 'compact.at': 0.6, 'compact.estimateSafety': 1.35 },
  window: { currentTokens: 1048576, native: 0.6934 },
};

test('R-01/SC-02 manual（合成）：无 error end 后持久化 flush 拒绝/缺成功回执 → 不读、不 append、不写；旧摘要原样', async (t) => {
  const h = await makeHarness(t);
  const id = 'R01-MANUAL-FLUSH';
  const seeded = await h.real.append(id, {
    cycle: 'R01-OLD-CLOSED', hostTime: 4000, blocks: [{ type: 'text', text: 'R01 旧已闭合摘要' }],
  });
  assert.equal(seeded.ok, true);
  const oldEntries = await allEntries(h.real, id);
  assert.equal(oldEntries.length, 1);
  const oldDetail = (await h.real.query(id, { ids: [oldEntries[0].id] })).entries[0];
  h.appendCalls.length = 0; // 旧条目是已闭合前史，不计入本周期 append 观测

  const CMD = 'cmd-r01-flush-rejected';
  const K = 'R01-MANUAL-NEW';
  const cycle = makeCycle({ K, base: 2, source: CMD });
  const session = makeSession(id);
  emit(h.ctx, session, { type: 'command/run', seq: 1, time: 1, data: { commandId: CMD, name: 'compact', args: '' } });
  emitCycle(h.ctx, session, cycle);
  assert.equal(Object.hasOwn(cycle.end.data, 'error'), false, '已观测的 end 自身无 error');
  await settle();
  assert.equal(session._reads.length, 0, '仅 run、缺成功 done：不得精确读原文');
  assert.equal(h.appendCalls.length, 0, '缺成功回执：不得 append');

  // 合成 manual 宿主的持久化步骤：end 已先行，await flush 被拒 → 不发 success，只发 error done。
  let successReceiptSent = false;
  try {
    await Promise.reject(Object.assign(new Error('synthetic manual persistence flush rejected'), { code: 'EIO' }));
    successReceiptSent = true;
  } catch {
    emit(h.ctx, session, {
      type: 'command/done', seq: cycle.end.seq + 1, time: cycle.end.time + 1,
      data: { commandId: CMD, kind: 'error' },
    });
  }
  await settle();
  assert.equal(successReceiptSent, false);
  assert.equal(session._reads.length, 0, 'flush 拒绝后的 error done：不得读取摘要原文');
  assert.deepEqual(h.appendCalls, [], 'flush 拒绝：不得调用摘要 append');
  const afterEntries = await allEntries(h.real, id);
  assert.deepEqual(afterEntries, oldEntries, '旧已闭合摘要列表原样保留（不删、不改、不增）');
  const afterDetail = (await h.real.query(id, { ids: [oldEntries[0].id] })).entries[0];
  assert.deepEqual(afterDetail.blocks, oldDetail.blocks, '旧摘要原文/原块未变');
  assert.equal(h.audit.events.some((entry) => entry.event === 'summary-write' || entry.event === 'summary-write-failed'), false,
    '未写也不把被命令拒绝的本链报成摘要保存失败');
});

test('R-01/SC-02 early（合成）：完整无 error end 已观测、但 compactNow reject/持久化 flush 失败 → 不回调元数据、不读不写', async (t) => {
  for (const mode of ['reject', 'flush-failed']) {
    const h = await makeHarness(t);
    const id = `R01-EARLY-${mode}`;
    const K = `R01-EARLY-K-${mode}`;
    const source = `early-r01-${mode}`;
    const session = makeSession(id);
    const state = { sourceCommandId: null, endObserved: false, cycle: null };
    const engine = {
      async compactNow(agent, signal, sourceCommandId) {
        state.sourceCommandId = sourceCommandId;
        const cycle = makeCycle({ K, base: 1, source: sourceCommandId });
        state.cycle = cycle;
        emitCycle(h.ctx, session, cycle);
        state.endObserved = true;
        await Promise.resolve();
        if (mode === 'flush-failed') {
          throw Object.assign(new Error('synthetic early persistence flush rejected'), { code: 'EIO' });
        }
        throw new Error('synthetic early compactNow rejected');
      },
    };
    const earlyAudit = makeAudit();
    const metadataSeen = [];
    const discarded = [];
    const guard = {
      status: { pressure: { measuredTokens: 680000, estimatedTokens: 400000 }, stats: { pending: 0 }, lastReport: null },
      async preProtect() { return { ok: true, cycleKey: source }; },
      async discardEarlyProtection(cycleKey, reason) { discarded.push([cycleKey, reason]); },
    };
    const wiringCtx = {
      get(name) {
        if (name === 'agents') return { list: () => [{ session }] };
        if (name === 'agentPresets') return { serviceFor: () => engine };
        return null;
      },
    };
    const wiring = wireEarlyCompaction({
      ctx: wiringCtx,
      subscribe: false,
      getGuard: () => guard,
      getPolicy: () => EARLY_POLICY,
      getArmed: () => true,
      getScope: () => null,
      audit: earlyAudit,
      logger: { warn() {}, info() {} },
      now: () => 0,
      onEarlyResult: (session2, metadata) => {
        metadataSeen.push(metadata);
        h.capture.recordEarlyResult(session2, metadata);
      },
    });
    t.after(() => wiring.stop());

    await wiring.check(session);
    assert.equal(state.sourceCommandId, source, '真实 early-wiring 把同一来源键交给 compactNow');
    assert.equal(state.endObserved, true, 'reject 前完整无 error end 已经过真实 capture 同步观察');
    assert.equal(Object.hasOwn(state.cycle.end.data, 'error'), false);
    assert.equal(metadataSeen.length, 0, `${mode}：没有成功返回元数据，不得把失败当完成`);
    assert.equal(wiring.getLast().event, 'early-failed');
    assert.equal(wiring.getLast().accepted, false);
    assert.equal(wiring.getLast().reason, 'failed');
    const failed = earlyAudit.events.find((entry) => entry.event === 'early-failed');
    assert.ok(failed);
    assert.equal(failed.details.accepted, false);
    assert.equal(earlyAudit.events.some((entry) => entry.event === 'early-forced'), false);
    assert.deepEqual(discarded, [[source, 'failed']], '真实 early-wiring 拒绝后丢弃草稿，未进入成功分支');

    await settle();
    assert.equal(session._reads.length, 0, `${mode}：已有完整无 error end 也不得精确读原文`);
    assert.equal(h.appendCalls.length, 0, `${mode}：不得调用摘要 append`);
    assert.equal((await allEntries(h.real, id)).length, 0, `${mode}：不得留下摘要记录`);
    assert.equal(h.audit.events.some((entry) => entry.event === 'summary-write' || entry.event === 'summary-write-failed'), false);
  }
});

test('R-01/SC-02 early（合成）：startSeq/summarySeq/endSeq/compactionId/sourceCommandId 逐项失配即使 accepted:true 也不读不写；正确元数据正对照', async (t) => {
  const h = await makeHarness(t);
  const mutations = [
    { field: 'startSeq', value: (cycle) => cycle.start.seq + 10 },
    { field: 'summarySeq', value: (cycle) => cycle.summary.seq + 10 },
    { field: 'endSeq', value: (cycle) => cycle.end.seq + 10 },
    { field: 'compactionId', value: () => 'R01-OTHER-COMPACTION' },
    { field: 'sourceCommandId', value: () => 'R01-OTHER-SOURCE' },
  ];
  for (let i = 0; i < mutations.length; i += 1) {
    const { field, value } = mutations[i];
    const id = `R01-EARLY-META-${i}`;
    const K = `R01-EARLY-META-K-${i}`;
    const source = 'early-auto';
    const session = makeSession(id);
    const cycle = makeCycle({ K, base: 1, source });
    emitCycle(h.ctx, session, cycle);
    await settle();
    assert.equal(session._reads.length, 0, `${field}：缺早压元数据时不得读`);

    const valid = {
      compactionId: K, startSeq: cycle.start.seq, summarySeq: cycle.summary.seq,
      endSeq: cycle.end.seq, sourceCommandId: source,
    };
    const wrongValue = value(cycle);
    const completed = { ...valid, [field]: wrongValue };
    const deliver = async (returned, seen) => {
      const compactor = new EarlyCompactor({
        getEngine: () => ({ async compactNow() { return returned; } }),
        armed: true,
      });
      return compactor.attempt({
        turnEnded: true, agentIdle: true,
        onResult: (metadata) => {
          seen.push(metadata);
          h.capture.recordEarlyResult(session, metadata);
        },
      });
    };

    const seen = [];
    const result = await deliver(completed, seen);
    assert.deepEqual(result, { accepted: true }, `${field}：EarlyCompactor 对非 null 返回仍 accepted:true`);
    assert.deepEqual(seen, [completed], `${field}：onResult 只收到这一处被改动的元数据`);
    await settle();
    assert.equal(session._reads.length, 0, `${field} 失配：不得精确读原文`);
    assert.equal((await allEntries(h.real, id)).length, 0, `${field} 失配：不得写摘要记录`);

    if (i === 0) {
      const seenGood = [];
      const goodResult = await deliver(valid, seenGood);
      assert.deepEqual(goodResult, { accepted: true });
      assert.deepEqual(seenGood, [valid]);
      assert.equal(await waitFor(async () => (await allEntries(h.real, id)).length === 1), true,
        '正对照：该合成链与 capture 在元数据正确时确实可写，前面未写不是夹具坏死');
      assert.deepEqual(session._reads, [[cycle.summary.seq, cycle.summary.seq + 1]]);
    }
  }
  assert.deepEqual(h.appendCalls, [{ id: 'R01-EARLY-META-0', cycle: 'R01-EARLY-META-K-0' }],
    '只有正对照一次写入尝试，所有失配均未调用 append');
});
