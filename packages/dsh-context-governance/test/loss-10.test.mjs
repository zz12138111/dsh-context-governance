/**
 * 1.0 #10：统一 compaction-loss（auto/manual 都写、旧名只读）+ /cg status last-loss。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { createStatusCommand } from '../src/commands/cg-status.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

function makeCtx() {
  const handlers = [];
  return {
    handlers,
    get(name) { return name === 'compaction' ? new BasicCompactionEngine() : undefined; },
    on(event, handler) { handlers.push({ event, handler }); return () => {}; },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

function scopeResolver() {
  return { mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false };
}

function liveSession(built, { appendFails = false } = {}) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  let nextSeq = 1000;
  return {
    id: built.session.id,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    append(type, data, opts) {
      if (appendFails) throw new Error('append rejected by host');
      const event = { seq: nextSeq++, type, data, time: Date.now(), ...opts };
      bySeq.set(event.seq, event);
      if (type === 'user/message' && opts?.surfaceOp === 'append') this.surface.nodes.push(event.seq);
      return event;
    },
  };
}

function eventOf(built, type) {
  return built.events.find((event) => event.type === type);
}

function emitThroughEnd(ctx, session, built) {
  const handler = ctx.handlers[0].handler;
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  const checkpoint = built.events.find((event) =>
    event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint');
  handler(session, checkpoint);
  session.surface.nodes = [...built.postSurface];
  handler(session, eventOf(built, 'compaction/end'));
}

function emitWithoutStart(ctx, session, built) {
  const handler = ctx.handlers[0].handler;
  handler(session, eventOf(built, 'compaction/summary'));
  const checkpoint = built.events.find((event) =>
    event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint');
  handler(session, checkpoint);
  session.surface.nodes = [...built.postSurface];
  handler(session, eventOf(built, 'compaction/end'));
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, message, timeoutMs = 10_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

async function waitForReport(guard, compactionId) {
  await waitFor(
    () => Promise.resolve(guard.status.lastReport?.compactionId === compactionId),
    `compaction report was not ready for ${compactionId}`,
  );
}

async function waitForCost(guard, compactionId) {
  await waitFor(
    () => Promise.resolve(guard.status.lastCost?.compactionId === compactionId),
    `compaction-cost was not written for ${compactionId}`,
  );
}

async function readAudit(store) {
  const file = path.join(store.rootDir, 'audit.jsonl');
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function withStore(fn) {
  const rootDir = await tempDir();
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    await fn(store);
  } finally {
    await store.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

function lossBuilt(compactionId, { manual = false, startSeq = 100 } = {}) {
  // start=end=13：latest-user 等保护项不在 shadow 内 → 保护失败（沿用 T4-3 fixture）。
  const built = buildCompaction({
    compactionId,
    startSeq,
    summarySeq: startSeq + 1,
    checkpointSeq: startSeq + 2,
    endSeq: startSeq + 3,
    before: healthyMessages(),
    summary: FIVE_SECTION_SUMMARY,
    start: 13,
    end: 13,
  });
  if (manual) eventOf(built, 'compaction/start').data.sourceCommandId = 'cmd-manual';
  return built;
}

test('1.1.2 auto（G3）：取消重建后经既有 materialized 覆盖判据 pass（仅表保护记录已物化，不表上下文无损）；按现判据不写 loss', async () => {
  await withStore(async (store) => {
    const built = lossBuilt('loss-auto-1');
    const session = liveSession(built, { appendFails: true });
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: scopeResolver, ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      // 先等本周期报告就绪：end 收尾的 microtask 已把周期挂到 pendingCosts，再来首条
      // assistant/message 才能补齐 tokensAfter，而不是和固定短等待抢时序。
      await waitForReport(guard, built.compactionId);
      await flush();
      await guard.flush();
      await flush();
      ctx.handlers[0].handler(session, {
        seq: 9999,
        type: 'assistant/message',
        data: { usage: { inputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      });
      await flush();
      await guard.flush();
      await flush();
      await guard.flush();
      await waitForCost(guard, built.compactionId);
      const audit = await readAudit(store);
      const losses = audit.filter((entry) => entry.event === 'compaction-loss');
      assert.equal(losses.length, 0, '按现行 protectionCoverage 判据：保护记录已物化→pass/不写 loss；仅表记录已物化，不表上下文无损、不背书原话仍在');
      const report = guard.status.lastReport;
      const latest = report?.checks?.find((item) => item.name === 'latest-user-message');
      assert.equal(latest?.status, 'pass');
      assert.ok(latest?.coveredByProtection, '通过既有 protectionCoverage 判据覆盖');
      assert.equal(report.ok, true);
      assert.equal(audit.some((entry) => entry.event === 'manual-compaction-loss'), false, '旧名不得新写');
      const cost = audit.find((entry) => entry.event === 'compaction-cost');
      assert.equal(cost.auditVersion, 'cost-v1.4', 'cost 版本不随 loss 变');
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 manual（G3）：已 materialized 保护条目按原覆盖判据 pass（仅表保护记录已物化，不表上下文无损），按现判据不写 loss/旧名', async () => {
  await withStore(async (store) => {
    const built = lossBuilt('loss-manual-1', { manual: true, startSeq: 200 });
    const session = liveSession(built, { appendFails: true });
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: scopeResolver, ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await waitForReport(guard, built.compactionId);
      await flush();
      await guard.flush();
      await flush();
      await guard.flush();
      // 该周期无 after usage 可补，成本行按原契约由 finally 的 stop() 冲刷。
      const audit = await readAudit(store);
      const losses = audit.filter((entry) => entry.event === 'compaction-loss');
      assert.equal(losses.length, 0);
      assert.equal(guard.status.lastReport?.manual, true);
      assert.equal(guard.status.lastReport?.ok, true);
      assert.equal(audit.some((entry) => entry.event === 'manual-compaction-loss'), false);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 两个周期（auto+manual + G2 deduped）：按现覆盖判据零 loss（不表上下文无损），报告 manual/trigger 不串', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: scopeResolver, ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      const auto = lossBuilt('loss-pair-auto', { startSeq: 300 });
      const session = liveSession(auto, { appendFails: true });
      emitThroughEnd(ctx, session, auto);
      await waitForReport(guard, auto.compactionId);
      await flush();
      await guard.flush();
      await flush();
      const manual = lossBuilt('loss-pair-manual', { manual: true, startSeq: 500 });
      const manualSession = liveSession(manual, { appendFails: true });
      emitThroughEnd(ctx, manualSession, manual);
      await waitForReport(guard, manual.compactionId);
      await flush();
      await guard.flush();
      await flush();
      await guard.flush();
      // 新周期 start 已先冲刷 auto 的待补成本行；此时末条应为 auto，stop 前先等到它。
      await waitForCost(guard, auto.compactionId);
      // 无 tokenMeter/after usage 的成本行由 stop 冲刷（两周期都在等 after）。
      guard.stop();
      await waitForCost(guard, manual.compactionId);
      const audit = await readAudit(store);
      const lossEntries = audit.filter((entry) => entry.event === 'compaction-loss');
      assert.equal(lossEntries.length, 0, JSON.stringify(lossEntries));
      const costs = audit.filter((entry) => entry.event === 'compaction-cost');
      assert.equal(costs.length, 2);
      assert.deepEqual(costs.map((entry) => entry.trigger), ['auto', 'manual']);
      assert.notEqual(costs[0].compactionId, costs[1].compactionId);
    } finally {
      guard.stop();
    }
  });
});

test('#10 保护通过（无 failures）→ 不写 loss', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({
      compactionId: 'loss-none',
      before: healthyMessages(),
      summary: FIVE_SECTION_SUMMARY,
      start: 2,
      end: 11,
    });
    const session = liveSession(built);
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: scopeResolver, ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await waitForReport(guard, built.compactionId);
      await flush();
      await guard.flush();
      await flush();
      await guard.flush();
      const audit = await readAudit(store);
      assert.equal(audit.some((entry) => entry.event === 'compaction-loss' || entry.event === 'manual-compaction-loss'), false);
    } finally {
      guard.stop();
    }
  });
});

test('#10 晚挂载（未观测 start）→ manual:false/trigger:auto', async () => {
  await withStore(async (store) => {
    const built = lossBuilt('loss-late-1', { startSeq: 600 });
    const session = liveSession(built, { appendFails: true });
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: scopeResolver, ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitWithoutStart(ctx, session, built);
      await waitForReport(guard, built.compactionId);
      await flush();
      await guard.flush();
      await flush();
      await guard.flush();
      const loss = (await readAudit(store)).find((entry) => entry.event === 'compaction-loss');
      assert.ok(loss);
      assert.equal(loss.manual, false);
      assert.equal(loss.trigger, 'auto');
      assert.equal(loss.reason, 'late-mount', '未观测 start 必须显式标 late-mount，不能把“不知道”写成确认自动');
    } finally {
      guard.stop();
    }
  });
});

function fakeAudit(entries) {
  return {
    file: 'fake-audit.jsonl',
    maxBytes: 1024,
    sizeBytes: 0,
    entries: () => entries.map((entry) => ({ ...entry })),
  };
}

async function statusOf(audit) {
  const command = createStatusCommand({ audit });
  return command.handler({ rawInput: 'status' });
}

test('#10 status last-loss：旧 manual-compaction-loss 只读兼容', async () => {
  const status = await statusOf(fakeAudit([{
    event: 'manual-compaction-loss',
    compactionId: 'oldloss0001',
    failures: ['latest-user-message'],
    entries: 4,
  }]));
  assert.match(status.text, /last-loss: id=oldloss0 manual=true trigger=manual failures=latest-user-message reason=-/);
});

test('#10 status last-loss：新事件优先显示 manual/trigger', async () => {
  const status = await statusOf(fakeAudit([
    { event: 'manual-compaction-loss', compactionId: 'oldloss0001', failures: ['latest-user-message'] },
    {
      event: 'compaction-loss',
      compactionId: 'newloss0002',
      manual: false,
      trigger: 'auto',
      failures: ['rule-injection'],
      entries: 4,
      auditVersion: 'loss-v1.0',
    },
  ]));
  assert.match(status.text, /last-loss: id=newloss0 manual=false trigger=auto failures=rule-injection reason=-/);
});
