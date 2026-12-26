/**
 * P3 块B：B2c/B2d 时间窗（start 延迟仍保护；start 永不出现显式 unknown）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { AuditLog } from '../src/audit.js';
import { CompressionGuard } from '../src/compress/runtime.js';
import { wireEarlyCompaction } from '../src/compress/early-wiring.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { inspectEvidenceManifest, rewriteEvidenceEnvelope, readEvidenceTree } from './protection-evidence-helpers.mjs';
import { tempDir } from './helpers.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到条件 + 硬超时（C7 定性修复：异步清理/microtask 不能靠墙钟）。 */
const waitFor = async (probe, { timeoutMs = 2000, intervalMs = 10 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe()) return true;
    if (Date.now() >= deadline) return false;
    await wait(intervalMs);
  }
};

function makePolicy() {
  return {
    early: true,
    values: {
      'compact.at': 0.6,
      'compact.estimateSafety': 1.35,
      'compact.early.armed': true,
    },
    window: { currentTokens: 1_048_576, native: 0.6934 },
  };
}

async function makeFixture(startWaitMs = 30, { isSubagent = false, readOnly = false } = {}) {
  const root = await tempDir('cg-p3-window-');
  const memoryRoot = path.join(root, 'memory', 'governance');
  const store = await MemoryStore.open({ rootDir: memoryRoot, project: 'p3-window', readOnly });
  const audit = new AuditLog({ file: path.join(memoryRoot, 'audit.jsonl'), allowedBase: memoryRoot });
  const evidenceRoot = path.join(memoryRoot, 'protection-evidence');
  const evidence = new ProtectionEvidenceStore({ rootDir: evidenceRoot });
  const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY });
  built.session.id = 'session-p3-window';
  built.session.header = { id: 'session-p3-window', cwd: root, ...(isSubagent ? { origin: 'subagent' } : {}) };
  built.session.append = () => ({ seq: 9900 });
  const engine = {
    calls: 0,
    pendingAtCall: null,
    sourceCommandIdAtCall: null,
    draftAtCall: null,
    async compactNow(agent, signal, sourceCommandId) {
      this.calls += 1;
      this.sourceCommandIdAtCall = sourceCommandId;
      this.pendingAtCall = guard.earlyStatus().pending; // 新域：guard 的持久草稿已存在
      try {
        this.draftAtCall = (await inspectEvidenceManifest(
          evidence, { sessionId: built.session.id, compactionId: sourceCommandId },
        )).payload;
      } catch {
        this.draftAtCall = null;
      }
    },
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [{ session: built.session }] };
      if (name === 'agentPresets') return { serviceFor: () => engine };
      return null;
    },
  };
  const timers = [];
  let clock = 0;
  const guard = new CompressionGuard({
    ctx,
    store,
    audit,
    projectRoot: root,
    project: 'p3-window',
    startWaitMs,
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timers.push(timer);
      return timer;
    },
    resolveScope: () => ({
      mode: 'multi-root',
      root,
      cwd: root,
      governed: true,
      skipReason: null,
      unattributed: false,
      isSubagent,
    }),
  });
  guard.pressureFor = () => ({ measuredTokens: 680_000, estimatedTokens: 400_000 });
  const policy = makePolicy();
  const wiring = wireEarlyCompaction({
    ctx,
    subscribe: false,
    getGuard: () => guard,
    getPolicy: () => policy,
    getAudit: () => audit,
    getArmed: () => true,
    // S1.2：本文件测的是保护 journal/startWaitMs 计时，不测报告等待；显式把等待压到 0，
    // 否则默认 60s 安全网会让这些"压缩不完成"的用例真的等 60s（B2e 还会撞上 startWaitMs 超时）。
    reportWaitMs: 0,
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timers.push(timer);
      return timer;
    },
    now: () => clock,
  });
  return {
    root,
    memoryRoot,
    evidenceRoot,
    evidence,
    store,
    audit,
    built,
    engine,
    guard,
    wiring,
    timers,
    advance: (ms) => { clock += ms; },
    cleanup: async () => {
      await guard.dispose('test').catch(() => {});
      await store.close().catch(() => {});
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    },
  };
}

async function readRows(audit) {
  try {
    return (await fs.readFile(audit.file, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('P3 G8：子会话无持久安全证据/旧 journal，不写普通 topics，不回注；skip 原因显式可见', async () => {
  const f = await makeFixture(20, { isSubagent: true });
  try {
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'compaction/start'));
    f.guard.handleEvent(f.built.session, f.built.summaryEvent);
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    f.built.session.surface.nodes = f.built.postSurface;
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'compaction/end'));
    await f.guard.flush();
    // C7 定性修复：结束周期的 discard 是 microtask，靠墙钟 20ms 会读到尚未清理的 pending 条目。
    const drained = await waitFor(() => f.store.allEntries().length === 0 && f.store.protectionPending === 0);
    assert.equal(drained, true, '2s 内应清理完子会话保护 journal');
    assert.equal(f.store.allEntries().length, 0, '子会话不得写持久记忆条目');
    assert.equal(f.store.entries().length, 0, 'topics 恒 0（子会话不写持久记忆）');
    assert.equal(f.store.protectionPending, 0, '周期结束应清理临时 journal');
    const rows = await readRows(f.audit);
    const skipped = rows.find((row) => row.event === 'protection-write-skipped' && row.phase === 'subagent-cycle');
    assert.ok(skipped, '子会话 start/summary 时显式跳过安全证据写入');
    assert.equal(skipped.reason, 'subagent-not-persisted');
    assert.equal(skipped.source, 'protection-evidence');
    assert.equal(rows.some((row) => row.event === 'reinjection'), false, '1.1.2 零自动回注');
    assert.ok(rows.some((row) => row.event === 'protection-write-skipped'
      && row.phase === 'subagent-cycle-end' && row.reason === 'subagent-not-persisted'));
    assert.equal(rows.some((row) => row.event === 'protection-materialize-skipped'), false, '旧物化跳过阶段已废止');
    assert.equal(rows.some((row) => row.event === 'protection-write-failed'
      || row.event === 'protection-evidence-coverage-unavailable'), false, '子会话按策略不落，不伪装写/读失败');
    assert.equal(f.guard.status.lastReport?.protectionWrite, 'subagent-not-persisted');
    assert.equal(f.guard.status.lastReport?.protectionUnavailableReason, undefined, '仅跳过持久写，不是新证据写/读失败');
    assert.equal(f.guard.status.lastReport?.protectedEntries.length, 0);
    for (const check of f.guard.status.lastReport?.checks ?? []) {
      assert.equal(Object.hasOwn(check, 'coveredByProtection'), false, '子会话无持久证，不得由安全域/旧 journal 覆盖');
    }
    const evidenceFiles = (await readEvidenceTree(f.evidenceRoot)).filter((item) => item.file.includes('/cycles/'));
    assert.equal(evidenceFiles.length, 0, '子会话不得落本周期持久安全证据');
    const topic = await fs.readFile(path.join(f.memoryRoot, 'topics', 'fact.md'), 'utf8').catch(() => '');
    assert.equal(topic.includes('session-p3-window'), false);
  } finally {
    await f.cleanup();
  }
});

test('P3 G8b：纳管子会话原早压资格恢复（compactNow 正常、不落草稿/普通条、cooldown 保持）', async () => {
  const f = await makeFixture(20, { isSubagent: true });
  try {
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 1, '纳管子会话原有提前压缩资格必须恢复');
    const key = f.engine.sourceCommandIdAtCall;
    assert.match(key, /^early-[0-9a-f]{32}$/, '本次早压有唯一内存关联键，但不是持久凭证');
    assert.equal(f.guard.earlyStatus().pending, 1, '仅有内存早压上下文，等待实际 start 回显');
    assert.equal(f.store.protectionPending, 0, '没有旧保护 journal');
    assert.equal(f.store.allEntries().length, 0, '没有普通保护条');
    assert.equal((await readEvidenceTree(f.evidenceRoot)).length, 0, '子会话不落任何安全域文件/草稿');
    assert.equal(f.engine.draftAtCall, null, '不存在可转正的持久草稿');
    const rows = await readRows(f.audit);
    assert.ok(rows.some((row) => row.event === 'protection-write-skipped'
      && row.phase === 'early-prewrite' && row.reason === 'subagent-not-persisted'));
    assert.equal(rows.some((row) => row.event === 'early-skipped'), false, '不得以“无持久证据”为由阻止早压');
    const forced = rows.find((row) => row.event === 'early-forced');
    assert.ok(forced, '真实照常记录 early-forced');
    assert.equal(forced.accepted, true);
    assert.equal(forced.phase, 'early-prewrite');
    assert.equal(forced.cycle, key, 'early-forced 记录本次内存关联键（不是持久凭证）');
    assert.equal(rows.some((row) => row.event === 'protection-write-failed'
      || row.event === 'protection-evidence-coverage-unavailable'), false);
    // 真实 start 回显本次内存 key 后消费该上下文，走原 verifyProtection；不写任何持久文件。
    const startEvent = f.built.events.find((item) => item.type === 'compaction/start');
    startEvent.data.sourceCommandId = key;
    f.guard.handleEvent(f.built.session, startEvent);
    assert.equal(f.guard.earlyStatus().pending, 0);
    f.guard.handleEvent(f.built.session, f.built.summaryEvent);
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    f.built.session.surface.nodes = f.built.postSurface;
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'compaction/end'));
    await f.guard.flush();
    await wait(20);
    await f.guard.flush();
    assert.equal(f.guard.status.lastReport?.compactionId, f.built.compactionId);
    assert.equal(f.guard.status.lastReport?.protectionWrite, 'subagent-not-persisted');
    assert.equal(f.store.allEntries().length, 0, '完整子会话早压周期仍不写普通条');
    assert.equal((await readEvidenceTree(f.evidenceRoot)).length, 0, '完整子会话早压周期仍不写安全域');
    // 既有 cooldown：同时间再 check 不再调用 compactNow。
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 1, 'cooldown 仍阻止紧邻重复早压');
    assert.equal((await readRows(f.audit)).filter((row) => row.event === 'early-forced').length, 1);
  } finally {
    await f.cleanup();
  }
});

test('P3 G5：early 按根 armed 隔离（A 触发不读 B 策略）', async () => {
  const sessions = {
    a: { id: 'session-early-a' },
    b: { id: 'session-early-b' },
  };
  const engines = {
    a: { calls: 0, async compactNow() { this.calls += 1; } },
    b: { calls: 0, async compactNow() { this.calls += 1; } },
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [{ session: sessions.a }, { session: sessions.b }] };
      if (name === 'agentPresets') {
        return {
          serviceFor: (agent) => (agent.session.id === sessions.a.id ? engines.a : engines.b),
        };
      }
      return null;
    },
  };
  const policy = {
    early: true,
    values: { 'compact.at': 0.6, 'compact.estimateSafety': 1.35, 'compact.early.armed': true },
    window: { currentTokens: 1_048_576, native: 0.6934 },
  };
  const guard = {
    status: { pressure: { measuredTokens: 680_000, estimatedTokens: 400_000 }, stats: { pending: 0 }, readOnly: false },
  };
  const auditA = { rows: [], append(event, details) { this.rows.push({ event, ...details }); } };
  const auditB = { rows: [], append(event, details) { this.rows.push({ event, ...details }); } };
  const makeWiring = (audit, armed) => wireEarlyCompaction({
    ctx,
    subscribe: false,
    getGuard: () => guard,
    getPolicy: () => policy,
    getAudit: () => audit,
    audit,
    getArmed: () => armed,
    now: () => 0,
  });
  const wiringA = makeWiring(auditA, true);
  const wiringB = makeWiring(auditB, false);
  await wiringA.check(sessions.a);
  await wiringB.check(sessions.b);
  assert.equal(engines.a.calls, 1);
  assert.equal(engines.b.calls, 0, 'B 未 armed，不得读/触发 A 的 early');
  assert.ok(auditA.rows.some((row) => row.event === 'early-forced'));
  assert.equal(auditB.rows.length, 0, 'B 未 armed 时完全静默');
});

test('B1：只读根 early-skipped(read-only)，compactNow=0', async () => {
  const f = await makeFixture(10_000, { readOnly: true });
  try {
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 0, '只读根不得触发 early');
    assert.equal(f.store.protectionPending, 0);
    const rows = await readRows(f.audit);
    assert.ok(rows.some((row) => row.event === 'early-skipped' && row.reason === 'read-only'));
    assert.equal(rows.some((row) => row.event === 'early-forced'), false);
  } finally {
    await f.cleanup();
  }
});

test('B2f：预写失败不调用 compactNow（B-1 门禁）', async () => {
  const f = await makeFixture(10_000);
  try {
    f.built.session.surface.nodes = [];
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 0, 'preProtect 失败必须 compactNow=0');
    assert.equal(f.store.protectionPending, 0);
    const rows = await readRows(f.audit);
    assert.ok(rows.some((row) => row.event === 'early-skipped' && row.reason === 'protection-prewrite-failed'));
    assert.equal(rows.some((row) => row.event === 'early-forced'), false);
  } finally {
    await f.cleanup();
  }
});

test('B2c：早压草稿已持久且 compactNow 先于 start；超时 unknown 仍可绑定，迟到 start 回显后只转正一次', async () => {
  const f = await makeFixture(30);
  try {
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 1);
    assert.equal(f.engine.pendingAtCall, 1, 'preProtect 必须先于 compactNow 在 guard 登记草稿');
    assert.equal(f.guard.earlyStatus().pending, 1);
    assert.equal(f.store.protectionPending, 0, '旧 protection journal 已废止');
    const draftKey = f.engine.sourceCommandIdAtCall;
    assert.match(draftKey, /^early-[0-9a-f]{32}$/, 'compactNow 第三参是本次唯一草稿关联');
    assert.equal(f.engine.draftAtCall?.state, 'committed');
    assert.equal(f.engine.draftAtCall?.compactionId, draftKey);
    assert.deepEqual(f.engine.draftAtCall?.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    assert.ok(f.engine.draftAtCall.entries.every((entry) => /^psev_[0-9a-f]{32}$/.test(entry.id)));
    assert.equal((await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: draftKey })).ok, false,
      '草稿只作预写门禁/关联，不授予 coverage');
    assert.equal((await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: f.built.compactionId })).ok, false,
      '真实周期尚未 start/bind，不得先有覆盖');
    assert.equal(f.store.allEntries().length, 0, '安全域不落普通保护条');
    assert.equal(f.timers.length, 1);
    assert.equal(f.timers[0].hasRef(), false, 'startWaitMs 定时器必须 unref');

    await wait(60);
    assert.equal(f.guard.earlyStatus().unknown, 1, '超时只转 unknown，不删草稿');
    assert.equal(f.guard.earlyStatus().pending, 1, '草稿仍在等待真实 start 绑定');
    assert.equal(f.store.protectionPending, 0);
    const afterTimeoutDraft = await inspectEvidenceManifest(f.evidence, { sessionId: f.built.session.id, compactionId: draftKey });
    assert.equal(afterTimeoutDraft.payload.state, 'committed', '超时后草稿仍有效可绑定（不是授权）');
    assert.equal(afterTimeoutDraft.payload.entries.length, 3);
    const afterTimeout = await readRows(f.audit);
    assert.ok(afterTimeout.some((row) => row.event === 'early-start-timeout'));

    // 迟到 start：真实宿主回显本次 compactNow 第三参（草稿关联键）；不重新快照/不重写草稿。
    const startEvent = f.built.events.find((item) => item.type === 'compaction/start');
    startEvent.data.sourceCommandId = draftKey;
    f.guard.handleEvent(f.built.session, startEvent);
    assert.equal(f.guard.earlyStatus().pending, 0);
    await f.guard.flush();
    const draftAfter = await f.evidence.readCommitted({ sessionId: f.built.session.id, compactionId: draftKey });
    assert.equal(draftAfter.ok, false, '绑定先退役草稿，不能一稿两授');
    assert.equal(draftAfter.code, 'DRAFT_NOT_AUTHORIZED', '草稿无论状态都不是 coverage 授权主体');
    const draftTombstone = await inspectEvidenceManifest(f.evidence, { sessionId: f.built.session.id, compactionId: draftKey });
    assert.equal(draftTombstone.payload.state, 'retired');
    assert.deepEqual(draftTombstone.payload.entries, []);
    const bound = await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: f.built.compactionId });
    assert.equal(bound.ok, true, '实际 start 的 sessionId/compactionId 已持久转正');
    assert.equal(bound.coverage.entries.length, 3);
    assert.notDeepEqual(bound.coverage.materializedIds,
      f.engine.draftAtCall.entries.map((entry) => entry.id), '转正签发实际周期新 IDs，不复用草稿凭证');

    f.guard.handleEvent(f.built.session, f.built.summaryEvent);
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    f.built.session.surface.nodes = f.built.postSurface;
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'compaction/end'));
    // end 收尾等安全证据绑定/读回完成；再送 after usage 才能补到 pendingCosts。
    await wait(30);
    await f.guard.flush();
    await wait(5);
    // 没有 tokenMeter 时，end 后的首条 assistant usage 补齐 tokensAfter 并落 compaction-cost。
    f.guard.handleEvent(f.built.session, {
      type: 'assistant/message',
      seq: 9001,
      data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    });
    await f.guard.flush();
    await wait(20);

    assert.equal(f.engine.calls, 1, 'compactNow 只能调用一次');
    assert.equal(f.store.protectionPending, 0, '全程不写旧 journal');
    assert.equal(f.store.allEntries().length, 0, '全程不写普通保护条');
    assert.equal(f.guard.status.lastReport?.protection, 'ok');
    const rows = await readRows(f.audit);
    assert.ok(rows.some((row) => row.event === 'early-start-reused' && row.late === true));
    const writes = rows.filter((row) => row.event === 'protection-write');
    assert.equal(writes.length, 2, '早压草稿审计一条 + start 转正审计一条；不再重写第二个草稿');
    assert.equal(writes[0].phase, 'early-prewrite');
    assert.equal(writes[1].phase, 'early-bind');
    assert.equal(writes[1].compactionId, f.built.compactionId);
    assert.deepEqual(writes[1].ids, bound.coverage.materializedIds);
    assert.equal(rows.some((row) => row.event === 'protection-materialized'), false, '旧 journal 物化阶段不得再写');
    assert.equal(rows.some((row) => row.event === 'protection-write-failed'
      || row.event === 'protection-evidence-coverage-unavailable'), false);
    assert.equal(f.guard.status.lastReport?.protectionWrite, 'ok');
    // FIVE_SECTION 摘要已让三项自行 pass，原谓词不会用 coverage 改判它们；
    // 三 kind 转正/可用仍是事实（bound/write 断言保留），但 consumed 回显必须为 0。
    assert.equal(bound.ok, true);
    assert.equal(bound.coverage.materializedIds.length, 3, '转正后三 kind 仍实际可用');
    assert.deepEqual(f.guard.status.lastReport?.protectedEntries, [],
      '摘要已自足的三项没有 coveredByProtection，不计为实际消费');
    assert.equal(f.guard.status.lastReport?.checks.some((item) => item.coveredByProtection !== undefined), false,
      '摘要 pass 不是证据改判');
    assert.equal(rows.some((row) => row.event === 'protection-covered' && row.compactionId === f.built.compactionId), false,
      '没有实际改判时不得写 protection-covered');
    assert.equal(rows.some((row) => row.event === 'compaction-loss'), false, '摘要自身 pass，不得假报 loss');
    assert.ok(rows.some((row) => row.event === 'compaction-cost'));
    assert.equal(rows.some((row) => row.event === 'early-start-missing'), false);
  } finally {
    await f.cleanup();
  }
});

test('B2e：dispose 清 startWaitMs 定时器，超时不得触发', async () => {
  const f = await makeFixture(10_000);
  try {
    await f.wiring.check(f.built.session);
    assert.equal(f.timers.length, 1);
    assert.equal(f.timers[0].hasRef(), false);
    await f.guard.dispose('test');
    await wait(30);
    assert.equal(f.guard.status.stats.earlyTimeouts, 0, 'dispose 后定时器必须已清');
    const rows = await readRows(f.audit);
    assert.equal(rows.some((row) => row.event === 'early-start-timeout'), false);
    assert.ok(rows.some((row) => row.event === 'early-start-missing'));
  } finally {
    await f.cleanup();
  }
});

test('B2d：start 永不出现，草稿超时后 dispose 退役为不可授权墓碑，status=unknown，不得写 protected', async () => {
  const f = await makeFixture(20);
  try {
    await f.wiring.check(f.built.session);
    assert.equal(f.engine.calls, 1);
    assert.equal(f.engine.pendingAtCall, 1, 'preProtect 必须先于 compactNow 登记持久草稿');
    assert.equal(f.guard.earlyStatus().pending, 1);
    const draftKey = f.engine.sourceCommandIdAtCall;
    await wait(50);
    assert.equal(f.guard.earlyStatus().unknown, 1);
    assert.equal(f.store.protectionPending, 0, '旧 journal 不得生成');
    assert.equal((await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: draftKey })).ok, false);
    assert.equal((await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: f.built.compactionId })).ok, false);

    await f.guard.dispose('test');
    assert.equal(f.store.protectionPending, 0);
    assert.equal(f.guard.earlyStatus().pending, 0);
    assert.equal(f.guard.status.lastReport, null, '未确认的 early 不得产生 protected report');
    assert.equal(f.guard.status.early.unknown, 0);
    await f.evidence.flush(); // dispose 等待了退役落定
    const retired = await f.evidence.readCommitted({ sessionId: f.built.session.id, compactionId: draftKey });
    assert.equal(retired.ok, false, '退役草稿永不得作覆盖');
    assert.equal(retired.code, 'DRAFT_NOT_AUTHORIZED');
    const tomb = await inspectEvidenceManifest(f.evidence, { sessionId: f.built.session.id, compactionId: draftKey });
    assert.equal(tomb.payload.state, 'retired', '终态保留不可授权墓碑，不删成可重新 reserve');
    assert.deepEqual(tomb.payload.entries, []);
    assert.deepEqual(await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: draftKey }).then((r) => r.coverage.entries), []);
    assert.equal((await f.evidence.coverageFor({ sessionId: f.built.session.id, compactionId: f.built.compactionId })).ok, false);
    const orphanDir = path.join(f.memoryRoot, 'protection', 'orphaned');
    const orphanFiles = await fs.readdir(orphanDir).catch(() => []);
    assert.deepEqual(orphanFiles.filter((name) => name.endsWith('.json')), [], '旧 orphan journal 不得新写');
    assert.equal(f.store.allEntries().length, 0);
    const rows = await readRows(f.audit);
    assert.ok(rows.some((row) => row.event === 'early-start-missing' && row.protection === 'unknown'));
    assert.equal(rows.some((row) => row.event === 'protection-materialized'), false);
    assert.equal(rows.some((row) => row.event === 'protection-write-failed'
      || row.event === 'protection-evidence-coverage-unavailable'), false);
    assert.equal(rows.some((row) => row.event === 'compaction-cost'), false);
    assert.equal(rows.some((row) => row.event === 'early-start-timeout'), true);
  } finally {
    await f.cleanup();
  }
});

test('D-MGMT-023 ②：early 草稿→实际周期对账——人为丢 1 kind 的真实签名草稿，bind 拒绝、coverage 空、失败可见', async () => {
  const f = await makeFixture(10_000);
  try {
    // 摘要不复述 batch/rollback，且连最新用户也进入压缩范围：这样丢失证据时
    // 原摘要谓词本身不能满足，fail/loss 才由缺失覆盖真实触发（不是被摘要自证掩盖）。
    f.built.summaryEvent.data.summary = [{ type: 'text', text: '本阶段已结束，摘要不复述旧数据。' }];
    if (!f.built.summaryEvent.data.shadowedSeqs.includes(13)) {
      f.built.summaryEvent.data.shadowedSeqs.push(13);
    }
    f.built.postSurface = f.built.postSurface.filter((seq) => seq !== 13);
    await f.wiring.check(f.built.session);
    assert.equal(f.guard.earlyStatus().pending, 1, '持久草稿必须存在');
    const draftKey = f.engine.sourceCommandIdAtCall;
    assert.match(draftKey, /^early-[0-9a-f]{32}$/);
    const identity = { sessionId: f.built.session.id, compactionId: draftKey };
    const before = await inspectEvidenceManifest(f.evidence, identity);
    assert.equal(before.payload.entries.length, 3);
    // 人为丢 1 个 kind，然后按本域真实格式重签 CRC/长度：验证的不是坏 CRC，而是缺 kind
    // 的草稿不得转成实际周期授权（真实读回/bind 的语义校验）。
    before.envelope.payload.entries = before.envelope.payload.entries.slice(1);
    await rewriteEvidenceEnvelope(f.evidence, identity, before.envelope);
    const distorted = await inspectEvidenceManifest(f.evidence, identity);
    assert.equal(distorted.payload.state, 'committed', '修改后仍是一份格式/CRC/身份自洽的草稿');
    assert.deepEqual(distorted.payload.entries.map((entry) => entry.kind), ['batch', 'rollback']);
    const distortionRead = await f.evidence.readCommitted(identity);
    assert.equal(distortionRead.ok, false);
    assert.equal(distortionRead.code, 'DRAFT_NOT_AUTHORIZED');

    const startEvent = f.built.events.find((item) => item.type === 'compaction/start');
    startEvent.data.sourceCommandId = draftKey;
    f.guard.handleEvent(f.built.session, startEvent);
    f.guard.handleEvent(f.built.session, f.built.summaryEvent);
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    f.built.session.surface.nodes = f.built.postSurface;
    f.guard.handleEvent(f.built.session, f.built.events.find((item) => item.type === 'compaction/end'));
    await f.guard.flush().catch(() => {});
    const actual = { sessionId: f.built.session.id, compactionId: f.built.compactionId };
    const bound = await f.evidence.coverageFor(actual);
    assert.equal(bound.ok, false, '缺一 kind 的草稿不能授权实际周期');
    assert.equal(bound.coverage.entries.length, 0);
    assert.equal((await f.evidence.readCommitted(identity)).code, 'DRAFT_NOT_AUTHORIZED');
    // 被篡改的草稿在 kind 资格检查就被拒绝，连退役覆盖都不写（不覆盖坏证据、不扩权）；
    // 它仍是同一份未扩权的无效草稿，重复 bind 仍必须失败，不能通过重试“补齐”授权。
    const unchanged = await inspectEvidenceManifest(f.evidence, identity);
    assert.equal(unchanged.payload.state, 'committed');
    assert.deepEqual(unchanged.payload.entries.map((entry) => entry.kind), ['batch', 'rollback']);
    const retry = await f.evidence.bindDraft({
      sessionId: identity.sessionId, draftId: identity.compactionId, compactionId: f.built.compactionId,
      kinds: ['latest-user', 'batch', 'rollback'],
    });
    assert.equal(retry.ok, false);
    assert.equal(retry.code, 'DRAFT_KINDS_MISMATCH');
    assert.equal(retry.bound, false);
    assert.deepEqual(retry.materializedIds, []);
    assert.equal((await f.evidence.coverageFor(actual)).ok, false, '重试也不能补成授权');
    const rows = await readRows(f.audit);
    const failed = rows.find((row) => row.event === 'protection-write-failed');
    assert.ok(failed, '真实 bind 缺 kind 必须显式失败审计');
    assert.equal(failed.phase, 'bind');
    assert.equal(failed.compactionId, f.built.compactionId);
    assert.equal(failed.source, 'protection-evidence');
    assert.equal(failed.code, 'DRAFT_KINDS_MISMATCH', '失败点在实际 bind 的草稿 kind 资格核验');
    assert.equal(rows.some((row) => row.event === 'protection-write' && row.compactionId === f.built.compactionId), false);
    assert.equal(rows.some((row) => row.event === 'protection-materialized' || row.event === 'protection-entry-missing'), false,
      '旧 materialize/缺条对账阶段不得再写');
    assert.equal(f.store.allEntries().length, 0);
    assert.equal(f.guard.status.lastReport?.protection, 'unavailable');
    assert.equal(f.guard.status.lastReport?.protectionWrite, 'failed');
    assert.equal(f.guard.status.lastReport?.protectedEntries.length, 0);
    assert.equal(rows.some((row) => row.event === 'compaction-loss'), true, '没有真实证据覆盖必须落 loss 可见');
    for (const check of f.guard.status.lastReport.checks) {
      assert.equal(typeof check.coveredByProtection, 'undefined',
        `${check.name} 不得把 draft key / 过期草稿当覆盖凭证`);
    }
  } finally {
    await f.cleanup();
  }
});
