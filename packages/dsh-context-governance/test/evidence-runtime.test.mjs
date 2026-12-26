/**
 * R-03 runtime 集成（候选：每周期独立安全证据，不借其它周期或普通记忆）。
 * 覆盖 FR-18/19 的覆盖、失败关闭、早压门禁、生命周期和隔离；不把旧 G2 借证
 * 反例改绿，也不替需求裁定跨周期资格/去重。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { wireEarlyCompaction } from '../src/compress/early-wiring.js';
import {
  ProtectionEvidenceStore,
  protectionEvidenceIsDraftId,
  protectionEvidenceKindsFromSnapshot,
} from '../src/compress/protection-evidence.js';
import { snapshotProtection } from '../src/compress/protection.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, agentInstructions, assistantText, assistantToolCall, buildCompaction, checkpoint, healthyMessages, skillCatalog, systemPrompt, toolResult, userMessage } from './compress-helpers.mjs';
import { readEvidenceTree, rewriteEvidenceEnvelope } from './protection-evidence-helpers.mjs';
import { tempDir } from './helpers.mjs';

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message' && item.data?.source?.kind === 'compact-checkpoint');

function makeCtx() {
  const handlers = [];
  const warnings = [];
  return {
    handlers, warnings,
    logger: { info() {}, warn(message) { warnings.push(String(message)); }, error() {} },
    get() { return null; },
    on(_event, handler) { handlers.push(handler); return () => {}; },
  };
}

function makeSession(built) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  return {
    id: 'session-evidence-runtime',
    header: { id: 'session-evidence-runtime', cwd: 'D:/work/evidence-runtime' },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    appendCalls: 0,
    append() { this.appendCalls += 1; throw new Error('R-03 runtime 不得 append'); },
  };
}

function readAudit(root) {
  return fs.readFile(path.join(root, 'audit.jsonl'), 'utf8').then(
    (text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    (error) => { if (error?.code === 'ENOENT') return []; throw error; },
  );
}

/** 摘要不复述任何三项，且遮蔽规则以复核 delegateRuleInjection 的 skip(host-self-heal)。 */
function tightCompaction(compactionId = 'evidence-cycle-1', offsets = {}) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    // 1 是 agent-instructions，2 是 skill-catalog；从 0..13 遮蔽全部真实保护素材。
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: '本阶段决定继续推进，摘要不复述旧数据。',
    start: 0, end: 13, ...offsets,
  });
}

/** 摘要自足 batch-list，但 latest-user/rollback-point 仍需证据；独立复核探针同形夹具。 */
function batchSummaryCompaction(compactionId) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: '批次 511/958 项完成。只记进度。',
    start: 0, end: 13,
  });
}

async function fixture(t, options = {}) {
  const root = await tempDir('cg-evidence-runtime-');
  const memoryRoot = path.join(root, 'memory', 'governance');
  const evidenceRoot = path.join(root, 'profile', 'protection-evidence', 'test-profile');
  const store = await MemoryStore.open({
    rootDir: memoryRoot, project: 'evidence-runtime',
    ...(options.proposedTtlDays === undefined ? {} : { proposedTtlDays: options.proposedTtlDays }),
  });
  t.after(async () => {
    await store.close().catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  });
  const audits = [];
  const ctx = makeCtx();
  const scope = options.isSubagent === true
    ? () => ({ mode: 'single-root', root: root, cwd: root, governed: true, skipReason: null, isSubagent: true })
    : () => ({ mode: 'single-root', root: root, cwd: root, governed: true, skipReason: null, isSubagent: false });
  const guard = new CompressionGuard({
    ctx, store, audit: { append(event, details) { audits.push({ event, details }); return true; } },
    rootAudit: { append() {} }, projectRoot: root, rootId: 'test-root', project: 'evidence-runtime',
    resolveScope: scope, protectionEvidenceRoot: evidenceRoot,
    protectionEvidenceFs: options.protectionEvidenceFs, ...(options.guard ?? {}),
  });
  const runtime = {
    root, memoryRoot, evidenceRoot, store, audits, ctx, guard,
    emit(session, event) { guard.handleEvent(session, event); },
    auditRows() { return audits.map(({ event, details }) => ({ event, ...details })); },
    async settle() {
      for (let index = 0; index < 200; index += 1) {
        await guard.flush();
        if (guard.status.lastReport !== null) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
  if (options.early === true) {
    const policy = {
      early: true,
      values: { 'compact.at': 0.6, 'compact.estimateSafety': 1.35, 'compact.early.armed': true },
      window: { currentTokens: 1_048_576, native: 0.6934 },
    };
    const attempts = [];
    const sessionHolder = {};
    runtime.attempts = attempts;
    runtime.sessionHolder = sessionHolder;
    guard.pressureFor = () => ({ measuredTokens: 680_000, estimatedTokens: 400_000 });
    const engine = {
      async compactNow(agent, signal, sourceCommandId) {
        attempts.push({ agent, signal, sourceCommandId });
        if (typeof runtime.onAttempt === 'function') await runtime.onAttempt(runtime, sessionHolder.session, sourceCommandId);
      },
    };
    ctx.get = (name) => {
      if (name === 'agents') return { list: () => [{ session: sessionHolder.session }] };
      if (name === 'agentPresets') return { serviceFor: () => engine };
      return null;
    };
    runtime.wiring = wireEarlyCompaction({
      ctx, subscribe: false, getGuard: () => guard, getPolicy: () => policy,
      getAudit: () => ({ append: (event, details) => { audits.push({ event, details }); return true; } }),
      getArmed: () => true, reportWaitMs: 0,
    });
  }
  return runtime;
}

function emitCycle(f, session, built, { throughEnd = true } = {}) {
  f.emit(session, eventOf(built, 'compaction/start'));
  f.emit(session, eventOf(built, 'compaction/summary'));
  f.emit(session, checkpointOf(built));
  if (throughEnd) {
    session.surface.nodes = [...built.postSurface];
    f.emit(session, eventOf(built, 'compaction/end'));
  }
}

function checkOf(guard, name) {
  return guard.status.lastReport?.checks?.find((item) => item.name === name);
}

async function settleGuard(guard) {
  for (let index = 0; index < 200; index += 1) {
    await guard.flush();
    if (guard.status.lastReport !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('guard report did not settle');
}

test('安全证据救三项：本周期已提交的 3 kind 走原 verifyProtection；rule-injection 仍 host-self-heal skip；不写普通条目', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction();
  const session = makeSession(built);
  f.guard.start();
  t.after(() => f.guard.stop());

  emitCycle(f, session, built);
  await f.settle();
  const report = f.guard.status.lastReport;
  assert.ok(report, JSON.stringify(f.ctx.warnings));
  assert.equal(report.ok, true, `${JSON.stringify(report.failures)} ${JSON.stringify(f.ctx.warnings)}`);
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    const check = report.checks.find((item) => item.name === name);
    assert.equal(check.status, 'pass', `${name} 由本周期安全证据覆盖`);
    assert.match(check.coveredByProtection, /^psev_[0-9a-f]{32}$/);
    assert.match(check.detail, /本周期专用保护证据/);
    assert.equal(check.detail.includes('mem_*'), false, '不得声称新证据可经 mem_* 查询');
  }
  const rule = report.checks.find((item) => item.name === 'rule-injection');
  assert.equal(rule.status, 'skip');
  assert.equal(rule.reason, 'host-self-heal');
  assert.equal(rule.coveredByProtection, undefined);

  assert.deepEqual(session.surface.nodes, built.postSurface);
  assert.equal(session.appendCalls, 0, '验证与保护零 append');
  assert.equal(f.store.entries().length, 0, '主根普通 entries 不得新增');
  assert.equal(f.store.allEntries().length, 0, 'pending/物化总条目仍 0');
  assert.equal(f.store.protectionPending, 0, '旧保护 journal 不得写');
  const protectionFiles = await fs.readdir(path.join(f.memoryRoot, 'protection')).catch(() => []);
  assert.deepEqual(protectionFiles.filter((name) => name.endsWith('.json')), [],
    '不得自动写旧 protection journal/orphan');
  assert.equal(f.store.protectionCycles().length, 0);
  assert.equal(f.store.get(report.checks[0].coveredByProtection), null, 'psev id 不是普通条');
  assert.equal(f.store.getMaterialized(report.checks[0].coveredByProtection), null);
  assert.equal(f.store.query({ ids: [report.checks[0].coveredByProtection] }).count, 0);
  assert.equal(f.store.allEntries().length, 0, '摘要之外的记忆计数不受证据域影响');
  const rows = f.auditRows();
  assert.equal(rows.some((row) => row.event === 'protection-write' && row.source === 'protection-evidence' && row.phase === 'pre-summary'), true);
  assert.equal(rows.some((row) => row.event === 'protection-covered' && row.reason === 'evidence-coverage'), true);
  assert.equal(rows.some((row) => row.event === 'protection-materialized' || row.event === 'protection-write-skipped'), false);
  assert.deepEqual(report.protectedEntries, report.checks.map((item) => item.coveredByProtection).filter(Boolean));
  const committed = await fs.readdir(path.join(f.evidenceRoot, 'v1', 'cycles'));
  assert.equal(committed.length, 1);
  const manifest = JSON.parse(await fs.readFile(path.join(f.evidenceRoot, 'v1', 'cycles', committed[0]), 'utf8'));
  assert.deepEqual(manifest.payload.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
  assert.equal(JSON.stringify(manifest).includes('继续'), false, '证据域无消息正文');
  assert.equal(JSON.stringify(manifest).includes('摘要'), false);

  await f.guard.stop();
});

test('已提交证据被去掉或损坏→不得 pass（普通记忆/摘要无法借证）；loss 和写失败审计可见，压缩本身不抛', async (t) => {
  for (const mode of ['missing', 'corrupt', 'wrong-kind', 'expired']) {
    const f = await fixture(t);
    const built = tightCompaction(`evidence-fail-${mode}`);
    const session = makeSession(built);
    f.guard.start();
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    await evidence.commitChecklist({
      ...identity, kinds: mode === 'wrong-kind' ? ['latest-user', 'batch', 'rollback'] : ['latest-user'],
    });
    const manifestPath = evidence.manifestPath(identity);
    if (mode === 'missing') await fs.rm(manifestPath);
    if (mode === 'corrupt') await fs.writeFile(manifestPath, '{"format":"broken"}');
    if (mode === 'wrong-kind') {
      const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      // 重签一份仍格式有效、CRC 正确的清单，但把 latest-user 换为另一个 kind（与同清单的
      // batch 重复）：同 kind 资格校验必须拒绝，不能由“有别的 kind”冒充覆盖。
      raw.payload.entries = [
        { id: raw.payload.entries[0].id, kind: 'batch' },
        { id: raw.payload.entries[1].id, kind: 'batch' },
        { id: raw.payload.entries[2].id, kind: 'rollback' },
      ];
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    }
    if (mode === 'expired') {
      const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      raw.payload.expiresAt = 1;
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    }
    // 本周期写入冲突（尤其 missing 已存在坏/缺）：安全域检查是否相同 id 被 restore 的行为不应被误认。
    // 对 missing 让实际提交再次提供本周期 kinds：该情况可能恢复，改用只预置别人的合法周期测不借证。
    if (mode === 'missing') {
      const other = { sessionId: session.id, compactionId: `${built.compactionId}-other` };
      await evidence.commitChecklist({ ...other, kinds: ['latest-user', 'batch', 'rollback'] });
      emitCycle(f, session, built);
      await f.settle();
      assert.equal(f.guard.status.lastReport.ok, true, '本周期自身已正常重新提交安全证据后可自证');
      continue;
    }
    emitCycle(f, session, built);
    await f.settle();
    assert.equal(f.guard.status.lastReport.ok, false, mode);
    assert.equal(checkOf(f.guard, 'latest-user-message').status, 'fail', mode);
    assert.equal(f.guard.status.stats.protectionWriteFailures >= 1, true, mode);
    assert.equal(f.auditRows().some((row) => row.event === 'protection-write-failed' && row.source === 'protection-evidence'), true, mode);
    assert.equal(f.auditRows().some((row) => row.event === 'compaction-loss'), true, `${mode}: 失败可见`);
    assert.equal(session.appendCalls, 0);
    assert.equal(f.store.allEntries().length, 0);
    f.guard.stop();
  }
});

test('本周期已提交后、verify 前删掉/损坏证据：不得 pass，coverage-unavailable+loss 可见；摘要本已覆盖时仍按原谓词判', async (t) => {
  for (const mode of ['delete-after-commit', 'corrupt-after-commit']) {
    const f = await fixture(t);
    const built = tightCompaction(`evidence-late-${mode}`);
    const session = makeSession(built);
    f.guard.start();
    f.emit(session, eventOf(built, 'compaction/start'));
    f.emit(session, eventOf(built, 'compaction/summary'));
    // 此时本周期安全证据已经预写到盘；从磁盘撤销/篡改后才发 checkpoint/end 进入 verify。
    await f.guard.flush();
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    const manifest = evidence.manifestPath(identity);
    assert.equal((await evidence.coverageFor(identity)).ok, true);
    if (mode === 'delete-after-commit') await fs.rm(manifest);
    else await fs.writeFile(manifest, 'corrupted-after-commit');
    f.emit(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    f.emit(session, eventOf(built, 'compaction/end'));
    await f.settle();
    const rows = f.auditRows();
    assert.equal(f.guard.status.lastReport.ok, false, mode);
    for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
      assert.equal(checkOf(f.guard, name).status, 'fail', `${mode}: ${name}`);
      assert.equal(checkOf(f.guard, name).coveredByProtection, undefined, `${mode}: 无覆盖 ID`);
    }
    assert.equal(rows.some((row) => row.event === 'protection-evidence-coverage-unavailable'
      && row.compactionId === built.compactionId), true, `${mode}: 读/验失败可见`);
    assert.equal(rows.some((row) => row.event === 'compaction-loss' && row.compactionId === built.compactionId), true);
    assert.equal(f.guard.status.lastReport.protection, 'unavailable');
    assert.equal(f.store.allEntries().length, 0);
    assert.equal(session.appendCalls, 0);
    f.guard.stop();
  }

  // 同样的证据删除，但 FIVE_SECTION_SUMMARY 自身按原 verifyProtection 谓词已覆盖三项：
  // 结论仍由原谓词给 pass，不能把专用证据变成天然前置条件；独立覆盖证据仍为无。
  const f = await fixture(t);
  const built = buildCompaction({
    compactionId: 'evidence-summary-self-sufficient', before: healthyMessages(),
    summary: FIVE_SECTION_SUMMARY, start: 2, end: 11, manual: true,
  });
  const session = makeSession(built);
  f.guard.start();
  f.emit(session, eventOf(built, 'compaction/start'));
  f.emit(session, eventOf(built, 'compaction/summary'));
  await f.guard.flush();
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  await fs.rm(evidence.manifestPath(identity));
  f.emit(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  f.emit(session, eventOf(built, 'compaction/end'));
  await f.settle();
  assert.equal(f.guard.status.lastReport.ok, true, JSON.stringify(f.guard.status.lastReport.failures));
  for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
    assert.equal(checkOf(f.guard, name).status, 'pass', `${name} 仍按原摘要判据`);
    assert.equal(checkOf(f.guard, name).coveredByProtection, undefined, `${name} 无独立证据覆盖`);
  }
  f.guard.stop();
});

test('本周期证据缺 kind 仍 fail；同周期重复 commit 不 extend expiry/换 id；跨会话相同 compactionId 不借', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction('evidence-partial');
  const session = makeSession(built);
  f.guard.start();
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  const first = await evidence.commitChecklist({ ...identity, kinds: ['latest-user'] });
  assert.equal(first.ok, true);
  emitCycle(f, session, built);
  await f.settle();
  assert.equal(checkOf(f.guard, 'latest-user-message').status, 'fail', '同周期只剩部分 kind 是坏清单：不补齐，不授权');
  assert.equal(checkOf(f.guard, 'batch-list').status, 'fail', JSON.stringify({g:f.guard.status.lastReport?.checks, a:f.auditRows().filter(r=>r.event.includes('protection')||r.event==='compaction-loss')}));
  assert.equal(checkOf(f.guard, 'rollback-point').status, 'fail');
  assert.equal(f.guard.status.lastReport.ok, false);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write-failed' && row.code === 'EVIDENCE_KINDS_MISMATCH'), true);
  assert.equal(f.store.allEntries().length, 0, '部分证据不写普通条');
  const later = await evidence.commitChecklist({ ...identity, kinds: ['latest-user'] });
  assert.deepEqual(later.materializedIds, first.materializedIds, '已签发 ID 幂等');
  f.guard.stop();
});

test('BUG-2026-12-26-01：报告 protectedEntries 与 loss.entries 只统计当前被消费的 coverage；历史写入不改', async (t) => {
  const kindsOfNames = { 'latest-user-message': 'latest-user', 'batch-list': 'batch', 'rollback-point': 'rollback' };
  const rowOf = (rows, event, id) => rows.find((row) => row.event === event && row.compactionId === id);
  for (const mode of ['normal', 'partial-latest', 'partial-other', 'missing', 'corrupt',
    'invalid-expires-at', 'rewrite-duplicate-kind', 'retired']) {
    const f = await fixture(t);
    const built = tightCompaction(`evidence-bug01-${mode}`);
    const session = makeSession(built);
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    f.guard.start();
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    f.emit(session, eventOf(built, 'compaction/start'));
    f.emit(session, eventOf(built, 'compaction/summary'));
    await f.guard.flush();
    const file = evidence.manifestPath(identity);
    const original = await evidence.coverageFor(identity);
    assert.equal(original.ok, true, `${mode}: real pre-summary write committed three kinds`);
    const writtenIds = original.coverage.materializedIds;
    assert.equal(writtenIds.length, 3);
    const originalEntries = original.coverage.entries;
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));

    if (mode === 'partial-latest') {
      raw.payload.entries = raw.payload.entries.filter((entry) => entry.kind === 'latest-user');
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    } else if (mode === 'partial-other') {
      raw.payload.entries = raw.payload.entries.filter((entry) => entry.kind !== 'latest-user');
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    } else if (mode === 'corrupt') {
      await fs.writeFile(file, '{"format":"broken"}');
    } else if (mode === 'invalid-expires-at') {
      raw.payload.expiresAt = 1;
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    } else if (mode === 'rewrite-duplicate-kind') {
      raw.payload.entries = raw.payload.entries.map((entry) => ({ ...entry, kind: 'batch' }));
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    } else if (mode === 'missing') {
      await fs.rm(file);
    } else if (mode === 'retired') {
      raw.payload.state = 'retired';
      raw.payload.entries = [];
      raw.payload.retiredAt = raw.payload.committedAt + 1;
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    }
    const rejectedRead = { missing: 'NOT_FOUND', corrupt: 'INVALID_FORMAT', 'invalid-expires-at': 'INVALID_PAYLOAD',
      'rewrite-duplicate-kind': 'INVALID_PAYLOAD', retired: 'RETIRED' }[mode];
    if (rejectedRead !== undefined) {
      const readRejected = await evidence.coverageFor(identity);
      assert.equal(readRejected.ok, false, `${mode}: malformed manifest is rejected by the real store`);
      assert.equal(readRejected.code, rejectedRead,
        `${mode}: this fixture is a malformed-payload rejection, not a claim of real clock expiry or wrong-kind coverage`);
    }

    f.emit(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    f.emit(session, eventOf(built, 'compaction/end'));
    await f.settle();
    const report = f.guard.status.lastReport;
    const rows = f.auditRows();
    const loss = rowOf(rows, 'compaction-loss', built.compactionId);
    const covered = report.checks.filter((item) => kindsOfNames[item.name]);
    const consumedIds = covered.filter((item) => typeof item.coveredByProtection === 'string')
      .map((item) => item.coveredByProtection);
    const write = rowOf(rows, 'protection-write', built.compactionId);
    const coveredAudit = rowOf(rows, 'protection-covered', built.compactionId);

    if (mode === 'normal') {
      assert.equal(report.ok, true);
      assert.equal(report.protection, 'ok');
      assert.deepEqual(report.protectedEntries, writtenIds);
      assert.deepEqual([...consumedIds].sort(), [...writtenIds].sort());
      assert.equal(loss, undefined, 'all three kinds covered: no loss audit');
    } else if (mode === 'partial-latest' || mode === 'partial-other') {
      const expectedIds = originalEntries.filter((entry) => (mode === 'partial-latest'
        ? entry.kind === 'latest-user' : entry.kind !== 'latest-user')).map((entry) => entry.id);
      const readBack = await evidence.coverageFor(identity);
      assert.equal(readBack.ok, true, `${mode}: CRC-valid partial manifest is still readable`);
      assert.deepEqual(readBack.coverage.materializedIds, expectedIds);
      assert.equal(report.ok, false);
      assert.equal(report.protection, 'failed');
      const expectedFailures = mode === 'partial-latest' ? ['batch-list', 'rollback-point'] : ['latest-user-message'];
      assert.deepEqual(report.failures.map((item) => item.name), expectedFailures);
      assert.deepEqual(report.protectedEntries, expectedIds);
      assert.deepEqual(consumedIds, expectedIds);
      assert.equal(loss.entries, expectedIds.length,
        'loss entries are the currently consumed coverage set, not the write snapshot');
      assert.deepEqual(loss.failures, expectedFailures, 'original predicate failures remain unchanged');
      assert.deepEqual(coveredAudit.ids, expectedIds);
      assert.deepEqual(coveredAudit.names, covered.filter((item) => item.coveredByProtection !== undefined)
        .map((item) => item.name));
    } else {
      assert.equal(report.ok, false, `${mode}: must stay fail-closed`);
      assert.equal(report.protection, 'unavailable', `${mode}: no verified current coverage`);
      assert.equal(coveredAudit, undefined, `${mode}: no actual coverage reclassification audit`);
      assert.deepEqual(report.protectedEntries, [], `${mode}: no stale write IDs in report`);
      assert.equal(consumedIds.length, 0);
      assert.equal(loss.entries, 0, `${mode}: loss entries must not count the stale write snapshot`);
      assert.equal(loss.failures.length, 3, `${mode}: original predicate failures remain visible`);
    }
    assert.deepEqual(write.ids, writtenIds, `${mode}: historical protection-write keeps its original IDs`);
    assert.equal(write.count, 3);
    assert.deepEqual(report.protectedEntries, consumedIds,
      `${mode}: the report/list is the current predicate-consumed coverage set`);
    assert.deepEqual(f.guard.reports().at(-1), report, `${mode}: stored report is the same snapshot`);
    assert.equal(JSON.stringify(rows).includes('阶段决定继续推进'), false, `${mode}: no summary body in audit`);
    assert.deepEqual(f.guard.status.lastReport, report, `${mode}: lastReport is the returned report`);
    f.guard.stop();
  }
});

test('BUG-2026-12-26-01：摘要自身全通过时实际 consumed 为0；证据仍可用、写历史3、报告和审计不伪称覆盖', async (t) => {
  for (const mode of ['all-three', 'partial-latest']) {
    const f = await fixture(t);
    const built = buildCompaction({
      compactionId: `evidence-bug01-five-${mode}`, before: healthyMessages(),
      summary: FIVE_SECTION_SUMMARY, start: 2, end: 11,
    });
    const session = makeSession(built);
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    f.guard.start();
    f.emit(session, eventOf(built, 'compaction/start'));
    f.emit(session, eventOf(built, 'compaction/summary'));
    await f.guard.flush();
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const original = await evidence.coverageFor(identity);
    assert.equal(original.ok, true);
    assert.deepEqual(original.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    const writtenIds = original.coverage.materializedIds;
    if (mode === 'partial-latest') {
      const raw = JSON.parse(await fs.readFile(evidence.manifestPath(identity), 'utf8'));
      raw.payload.entries = raw.payload.entries.filter((entry) => entry.kind === 'latest-user');
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    }
    const readBack = await evidence.coverageFor(identity);
    assert.equal(readBack.ok, true);
    assert.equal(readBack.coverage.materializedIds.length, mode === 'all-three' ? 3 : 1,
      'available evidence stays real and differs from actual consumed count');
    f.emit(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    f.emit(session, eventOf(built, 'compaction/end'));
    await f.settle();
    const report = f.guard.status.lastReport;
    const rows = f.auditRows();
    assert.equal(report.ok, true, 'summary itself still passes');
    assert.equal(report.protection, 'ok');
    assert.deepEqual(report.failures, []);
    for (const name of ['latest-user-message', 'batch-list', 'rollback-point', 'rule-injection']) {
      assert.equal(report.checks.find((item) => item.name === name).status, 'pass', `${mode}: ${name} summary pass`);
      assert.equal(report.checks.find((item) => item.name === name).coveredByProtection, undefined,
        `${name}: summary pass is not mislabeled as evidence coverage`);
    }
    assert.deepEqual(report.protectedEntries, [], `${mode}: nothing was actually reclassified by coverage`);
    assert.equal(f.auditRows().some((row) => row.event === 'compaction-loss'), false);
    assert.equal(f.auditRows().some((row) => row.event === 'protection-covered'
      && row.compactionId === built.compactionId), false);
    const write = rows.find((row) => row.event === 'protection-write' && row.compactionId === built.compactionId);
    assert.equal(write.count, 3, `${mode}: historical write fact keeps all three IDs`);
    assert.deepEqual(write.ids, writtenIds);
    assert.deepEqual(f.guard.reports().at(-1), report);
    f.guard.stop();
  }
});

test('BUG-2026-12-26-01：摘要自足 batch 时只计其他项被证据改判；全三kind consumed2、partial latest+batch consumed1、batch-only consumed0', async (t) => {
  for (const mode of ['all-three', 'latest-and-batch', 'batch-only']) {
    const f = await fixture(t);
    const built = batchSummaryCompaction(`evidence-bug01-batch-${mode}`);
    const session = makeSession(built);
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    f.guard.start();
    f.emit(session, eventOf(built, 'compaction/start'));
    f.emit(session, eventOf(built, 'compaction/summary'));
    await f.guard.flush();
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const original = await evidence.coverageFor(identity);
    assert.equal(original.ok, true);
    assert.deepEqual(original.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    if (mode !== 'all-three') {
      const kinds = mode === 'latest-and-batch' ? ['latest-user', 'batch'] : ['batch'];
      const raw = JSON.parse(await fs.readFile(evidence.manifestPath(identity), 'utf8'));
      raw.payload.entries = raw.payload.entries.filter((entry) => kinds.includes(entry.kind));
      await rewriteEvidenceEnvelope(evidence, identity, raw);
    }
    const readBack = await evidence.coverageFor(identity);
    assert.equal(readBack.ok, true);
    assert.equal(readBack.coverage.materializedIds.length, mode === 'all-three' ? 3 : (mode === 'latest-and-batch' ? 2 : 1));
    f.emit(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    f.emit(session, eventOf(built, 'compaction/end'));
    await f.settle();
    const report = f.guard.status.lastReport;
    const rows = f.auditRows();
    const check = (name) => report.checks.find((item) => item.name === name);
    const covered = report.checks.filter((item) => typeof item.coveredByProtection === 'string');
    const write = rows.find((row) => row.event === 'protection-write' && row.compactionId === built.compactionId);
    const coveredAudit = rows.find((row) => row.event === 'protection-covered' && row.compactionId === built.compactionId);
    const loss = rows.find((row) => row.event === 'compaction-loss' && row.compactionId === built.compactionId);
    assert.equal(check('batch-list').status, 'pass', 'batch is covered by the summary itself');
    assert.equal(check('batch-list').coveredByProtection, undefined, 'summary pass is not evidence consumption');
    assert.deepEqual(report.protectedEntries, covered.map((item) => item.coveredByProtection));
    assert.equal(write.count, 3);
    assert.equal(write.ids.length, 3);
    if (mode === 'all-three') {
      assert.equal(report.ok, true);
      assert.equal(check('latest-user-message').status, 'pass');
      assert.equal(check('rollback-point').status, 'pass');
      assert.deepEqual(report.protectedEntries, [original.coverage.materializedIds[0], original.coverage.materializedIds[2]]);
      assert.equal(report.protectedEntries.length, 2);
      assert.equal(loss, undefined, 'all checks pass: no loss audit');
      assert.equal(coveredAudit.count, 2);
      assert.deepEqual(coveredAudit.ids, report.protectedEntries);
      assert.deepEqual(coveredAudit.names, ['latest-user-message', 'rollback-point']);
    } else if (mode === 'latest-and-batch') {
      assert.equal(report.ok, false);
      assert.deepEqual(report.failures.map((item) => item.name), ['rollback-point']);
      assert.equal(check('latest-user-message').status, 'pass');
      assert.equal(check('rollback-point').status, 'fail');
      assert.deepEqual(report.protectedEntries, [original.coverage.materializedIds[0]]);
      assert.equal(loss.entries, 1, 'only the one actually reclassified check is counted, not the two available entries');
      assert.deepEqual(loss.failures, ['rollback-point']);
      assert.deepEqual(coveredAudit.ids, report.protectedEntries);
      assert.deepEqual(coveredAudit.names, ['latest-user-message']);
    } else {
      assert.equal(report.ok, false);
      assert.deepEqual(report.failures.map((item) => item.name).sort(), ['latest-user-message', 'rollback-point']);
      assert.equal(check('latest-user-message').status, 'fail');
      assert.equal(check('rollback-point').status, 'fail');
      assert.deepEqual(report.protectedEntries, [], 'the only available batch entry went to an already-passing summary check');
      assert.equal(coveredAudit, undefined);
      assert.equal(loss.entries, 0, 'available one but actually consumed zero');
      assert.deepEqual([...loss.failures].sort(), ['latest-user-message', 'rollback-point']);
    }
    assert.deepEqual(f.guard.reports().at(-1), report);
    f.guard.stop();
  }
});

test('BUG-2026-12-26-01：真实提交写失败（未提交）时报告与损失不统计写时 ID；fail-closed 保持', async (t) => {
  let failWrite = true;
  let cyclesPrefix = '';
  const injected = {
    ...fs,
    async rename(from, to) {
      if (failWrite && String(to).startsWith(cyclesPrefix) && String(from).includes(`${path.sep}v1${path.sep}tmp${path.sep}`)) {
        const error = new Error('simulated BUG-01 uncommitted evidence write');
        error.code = 'EIO';
        throw error;
      }
      return fs.rename(from, to);
    },
  };
  const f = await fixture(t, { protectionEvidenceFs: injected });
  cyclesPrefix = `${path.join(f.evidenceRoot, 'v1', 'cycles')}${path.sep}`;
  const built = tightCompaction('evidence-bug01-uncommitted');
  const session = makeSession(built);
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  f.guard.start();
  emitCycle(f, session, built);
  await f.settle();
  const report = f.guard.status.lastReport;
  const rows = f.auditRows();
  assert.equal(report.ok, false);
  assert.equal(report.protection, 'unavailable');
  assert.equal(report.protectionWrite, 'failed');
  assert.deepEqual(report.protectedEntries, []);
  const loss = rows.find((row) => row.event === 'compaction-loss' && row.compactionId === built.compactionId);
  assert.ok(loss);
  assert.equal(loss.entries, 0);
  assert.equal(loss.failures.length, 3);
  assert.equal(rows.some((row) => row.event === 'protection-write' && row.compactionId === built.compactionId), false);
  assert.equal((await new ProtectionEvidenceStore({ rootDir: f.evidenceRoot }).coverageFor(identity)).ok, false);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-covered'
    && row.compactionId === built.compactionId), false);
  f.guard.stop();
});

test('早压门禁：preProtect 持久写失败→compactNow=0；成功时 start 前只有草稿、实际 coverage 在 source 绑定后才可读', async (t) => {
  let attempts = 0;
  const f = await fixture(t, { early: true });
  const built = tightCompaction('early-bound', { startSeq: 300, summarySeq: 301, checkpointSeq: 302, endSeq: 303 });
  const session = makeSession(built);
  f.sessionHolder.session = session;
  f.onAttempt = async (runtime, liveSession, sourceCommandId) => {
    // 真实宿主：compactSurfaceRegion 在 compactNow 返回前同步发 start/summary/checkpoint/end，
    // start/summary/end 都回显 compactNow 的第三参数为 sourceCommandId。
    for (const type of ['compaction/start', 'compaction/summary', 'compaction/end']) {
      eventOf(built, type).data.sourceCommandId = sourceCommandId;
    }
    emitCycle(runtime, liveSession, built);
  };
  f.guard.start();
  try {
    // start 从宿主 compactNow 内同步发出，sourceCommandId 回显 preProtect.cycleKey。
    await f.wiring.check(session);
    assert.equal(f.attempts.length, 1, JSON.stringify({ warnings: f.ctx.warnings, audits: f.auditRows().slice(-12) }));
    attempts = f.attempts.length;
    assert.match(f.attempts[0].sourceCommandId, /^early-[0-9a-f]{32}$/);
    assert.notEqual(f.attempts[0].sourceCommandId, 'early-auto');
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const draft = await evidence.readCommitted({ sessionId: session.id, compactionId: f.attempts[0].sourceCommandId });
    // 已转正并退役草稿，因此草稿不授权。
    assert.equal(draft.ok, false);
    await f.settle();
    const actual = await evidence.readCommitted({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(actual.ok, true, JSON.stringify(actual));
    assert.equal(f.guard.status.lastReport.ok, true);
    for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
      assert.equal(checkOf(f.guard, name).status, 'pass');
      assert.ok(actual.entries.some((entry) => entry.kind === ({ 'latest-user-message': 'latest-user', 'batch-list': 'batch', 'rollback-point': 'rollback' })[name]
        && entry.id === checkOf(f.guard, name).coveredByProtection));
    }
    const rows = f.auditRows();
    assert.equal(rows.some((row) => row.event === 'protection-write' && row.phase === 'early-prewrite'), true);
    assert.equal(rows.some((row) => row.event === 'protection-write' && row.phase === 'early-bind'), true);
    assert.equal(rows.some((row) => row.event === 'early-start-reused'), true);
  } finally { f.guard.stop(); }
  assert.equal(attempts, 1, '本次 early 只压一次');
});

test('早压预写真实写失败（目标/目录不可创建）→ preProtect 非 ok、compactNow=0；不会回落旧保护条', async (t) => {
  const f = await fixture(t, { early: true });
  const built = tightCompaction('early-write-fail');
  const session = makeSession(built);
  f.sessionHolder.session = session;
  f.guard.start();
  try {
    // 用一个阻塞普通文件占住安全域路径，真实 fs 写一定失败（不依赖 monkeypatch 权限）。
    await fs.writeFile(f.evidenceRoot, 'not a directory').catch(async (error) => {
      if (error?.code === 'ENOENT') {
        await fs.mkdir(path.dirname(f.evidenceRoot), { recursive: true });
        await fs.writeFile(f.evidenceRoot, 'not a directory');
      } else throw error;
    });
    const result = await f.guard.preProtect(session);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'protection-prewrite-failed');
    assert.equal(f.guard.earlyStatus().pending, 0);
    await f.wiring.check(session);
    assert.equal(f.attempts.length, 0, 'preProtect 未成功不得 compactNow');
    const rows = f.auditRows();
    assert.equal(rows.some((row) => row.event === 'protection-write-failed' && row.phase === 'early-prewrite'), true);
    assert.equal(rows.some((row) => row.event === 'early-forced'), false);
    assert.equal(f.store.allEntries().length, 0);
  } finally { f.guard.stop(); }
});

test('子会话不授持久安全证据（无普通条、无旧 journal）；主会话同 id 可独立自证', async (t) => {
  const f = await fixture(t, { isSubagent: true });
  const built = tightCompaction('subagent-evidence');
  const session = makeSession(built);
  session.header.origin = 'subagent';
  f.guard.start();
  try {
    emitCycle(f, session, built);
    await f.settle();
    assert.equal(f.store.allEntries().length, 0);
    assert.equal(f.store.protectionPending, 0);
    assert.equal(f.guard.status.lastReport.ok, false, '子会话不产生持久覆盖');
    assert.equal(f.auditRows().some((row) => row.event === 'protection-write-skipped' && row.reason === 'subagent-not-persisted'), true);
    const cycles = await fs.readdir(path.join(f.evidenceRoot, 'v1', 'cycles')).catch(() => []);
    assert.deepEqual(cycles, [], '不得为子会话留下 committed psev');
    // preProtect 对子会话返回 ok:true 只表示“允许既有 early 资格”的内存上下文；不是持久证据。
  const other = tightCompaction('subagent-evidence-2');
  const otherSession = makeSession(other);
  otherSession.header.origin = 'subagent';
    const early = await f.guard.preProtect(otherSession);
    assert.equal(early.ok, true);
    assert.equal(early.ephemeral, true);
    assert.equal(early.persisted, false);
    assert.deepEqual(early.entries, [], '子会话 early 不签发可授权证据条目');
    assert.deepEqual(await fs.readdir(path.join(f.evidenceRoot, 'v1', 'cycles')).catch(() => []), [],
      '子会话 early 上下文不得落任何安全域文件');
    assert.equal(f.store.allEntries().length, 0);
    await f.guard.discardEarlyProtection(early.cycleKey, 'test-cleanup');
  } finally { f.guard.stop(); }
});

test('直接构造旧夹具未显式给安全根时使用专用 store.rootDir/protection-evidence 子域；显式 null 不落盘', async (t) => {
  const root = await tempDir('cg-evidence-default-');
  t.after(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {}); });
  const store = await MemoryStore.open({ rootDir: root, project: 'default-evidence-root' });
  t.after(() => store.close().catch(() => {}));
  const ctx = makeCtx();
  const guard = new CompressionGuard({ ctx, store, resolveScope: () => ({ governed: true, root, isSubagent: false }) });
  guard.start();
  t.after(() => guard.stop());
  const built = tightCompaction('default-root-evidence');
  emitCycle({ emit: (session, event) => guard.handleEvent(session, event) }, makeSession(built), built);
  await settleGuard(guard);
  assert.equal(guard.status.lastReport.ok, true);
  const files = await fs.readdir(path.join(root, 'protection-evidence', 'v1', 'cycles'));
  assert.equal(files.length, 1);
  assert.equal(store.allEntries().length, 0);
  assert.deepEqual((await fs.readdir(path.join(root, 'protection')).catch(() => [])).filter((name) => name.endsWith('.json')), []);

  const prohibited = new CompressionGuard({ ctx, store: await MemoryStore.open({ rootDir: path.join(root, 'second'), project: 'second' }), resolveScope: () => ({ governed: true, root, isSubagent: false }), protectionEvidenceRoot: null });
  prohibited.start();
  t.after(() => prohibited.stop());
  const built2 = tightCompaction('no-root-given');
  emitCycle({ emit: (session, event) => prohibited.handleEvent(session, event) }, makeSession(built2), built2);
  await settleGuard(prohibited);
  assert.equal(prohibited.status.lastReport.ok, false);
  assert.equal(prohibited.auditLog.entries().some((row) => row.event === 'protection-write-failed'), true);
  assert.equal(prohibited.status.stats.protectionWrites, 0);
});

test('旧普通条目与旧保护条字节、TTL 状态不动；运行仍照旧可查，新证据清理不连带', async (t) => {
  const f = await fixture(t);
  const ordinary = await f.store.create({ type: 'fact', title: '旧普通条不可改', detail: '旧普通正文', writer: 'user', source: 'user:legacy' });
  const before = await f.store.allEntries();
  const beforeBytes = await Promise.all((await fs.readdir(f.memoryRoot, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map(async (entry) => {
      const full = path.join(entry.parentPath ?? entry.path, entry.name);
      return [path.relative(f.memoryRoot, full), await fs.readFile(full)];
    }));
  const built = tightCompaction('legacy-isolation');
  const session = makeSession(built);
  f.guard.start();
  try {
    emitCycle(f, session, built);
    await f.settle();
    assert.equal(f.guard.status.lastReport.ok, true);
    assert.deepEqual(f.store.allEntries(), before, '旧普通条内容不变');
    assert.equal(f.store.get(ordinary.id).detail, '旧普通正文');
    for (const [relative, bytes] of beforeBytes) assert.deepEqual(await fs.readFile(path.join(f.memoryRoot, relative)), bytes, relative);
    assert.equal((await readEvidenceTree(f.evidenceRoot)).length >= 1, true);
    await fs.writeFile(path.join(f.evidenceRoot, 'outside.txt'), 'keep');
    const store2 = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    assert.equal((await store2.prune()).ok, true);
    assert.equal(await fs.readFile(path.join(f.evidenceRoot, 'outside.txt'), 'utf8'), 'keep');
    assert.equal(f.store.get(ordinary.id).detail, '旧普通正文');
  } finally { f.guard.stop(); }
});

test('并发同周期 flush 共享一份安全 backing；落盘前不授权；异常选择不抛压缩成', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction('evidence-concurrent');
  const session = makeSession(built);
  f.guard.start();
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  const writes = await Promise.all(Array.from({ length: 8 }, () => evidence.commitChecklist({
    ...identity, kinds: ['latest-user', 'batch', 'rollback'],
  })));
  assert.equal(writes.every((w) => w.ok && w.materialized === true), true);
  assert.equal(new Set(writes.flatMap((w) => w.materializedIds)).size, 3);
  f.guard.handleEvent(session, eventOf(built, 'compaction/start'));
  f.guard.handleEvent(session, eventOf(built, 'compaction/summary'));
  f.guard.handleEvent(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  f.guard.handleEvent(session, eventOf(built, 'compaction/end'));
  await f.settle();
  assert.equal(f.guard.status.lastReport.ok, true);
  assert.equal(f.guard.status.lastReport.protectedEntries.length, 3);
  f.guard.stop();
});

test('早压草稿在缺 sourceCommandId 的 start 前不转正；该 start 退役旧草稿，不借证', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction('early-manual-wiring');
  const session = makeSession(built);
  f.guard.start();
  const reserved = await f.guard.preProtect(session);
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  assert.match(reserved.cycleKey, /^early-[0-9a-f]{32}$/);
  // preProtect 后到真实 start 前：草稿文件可证持久写入，但不是 coverage。
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  assert.equal((await evidence.coverageFor({ sessionId: session.id, compactionId: reserved.cycleKey })).ok, false);
  // 新实际周期不匹配 sourceCommandId→拿不走草稿，旧 draft 退役且新周期不获实际证据。
  f.emit(session, eventOf(built, 'compaction/start'));
  f.emit(session, eventOf(built, 'compaction/summary'));
  f.emit(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  f.emit(session, eventOf(built, 'compaction/end'));
  await f.settle();
  assert.equal(f.guard.status.stats.starts, 1);
  assert.equal(f.guard.earlyStatus().pending, 0);
  // 未匹配只表示草稿不能借给该 start；该真实周期在 start 时仍按标准路径从本周期
  // snapshot 独立新提交证据（不是复用草稿），因此可以有独立资格。
  const fresh = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.coverage.entries.some((entry) => reserved.entries.some((draftEntry) => draftEntry.id === entry.id)), false,
    '独立 start 提交不得沿用旧草稿 IDs');
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write' && row.phase === 'pre-summary'), true);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write' && row.phase === 'early-bind'), false);
  assert.equal(f.guard.status.lastReport.ok, true, '本周期自证正常');
  const oldDraft = JSON.parse(await fs.readFile(evidence.manifestPath({ sessionId: session.id, compactionId: reserved.cycleKey }), 'utf8'));
  assert.equal(oldDraft.payload.state, 'retired');
  assert.equal(f.auditRows().some((row) => row.event === 'early-start-missing' && row.reason === 'not-accepted'), true);
  assert.equal(await fs.stat(evidence.manifestPath({ sessionId: session.id, compactionId: reserved.cycleKey })).then((stats) => stats.isFile()), true,
    '旧 draft 只有退役墓碑，不删除复用');
  f.guard.stop();
});

test('早压门禁拒绝未授权 compactNow；匹配 start 先转正；错误 source 的新 start 不让旧 draft 借证 第二反例', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction('early-source-mismatch');
  const session = makeSession(built);
  f.guard.start();
  const reserved = await f.guard.preProtect(session);
  assert.equal(reserved.ok, true);
  f.guard.markEarlyAccepted(reserved.cycleKey);
  // 不匹配的 sourceCommandId 的真实 start（例如别的命令周期）不得消费预留；当前 start 不授。
  eventOf(built, 'compaction/start').data.sourceCommandId = 'another-command';
  f.emit(session, eventOf(built, 'compaction/start'));
  emitCycle(f, session, built); // 幂等重发启动事件不会补授 (completed/pending guard)。
  await f.settle();
  assert.equal(f.guard.earlyStatus().pending, 0);
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const actual = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
  assert.equal(actual.ok, true, '标准 start 提交本周期新证据，不复用不匹配的草稿');
  assert.equal(actual.coverage.entries.some((entry) => reserved.entries.some((draftEntry) => draftEntry.id === entry.id)), false);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write' && row.phase === 'early-bind'), false);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write' && row.phase === 'pre-summary'), true);
  assert.equal(f.guard.status.lastReport.ok, true);
  assert.equal(f.auditRows().some((row) => row.event === 'early-start-missing' && row.reason === 'source-mismatch'), true);
  f.guard.stop();
});

test('早压 discard（compactNow 未接受）退役草稿不留 coverage；后续真实周期仍可独立提交', async (t) => {
  const f = await fixture(t);
  const built = tightCompaction('early-discard-cycle');
  const session = makeSession(built);
  f.guard.start();
  const reserved = await f.guard.preProtect(session);
  assert.equal(reserved.ok, true);
  await f.guard.discardEarlyProtection(reserved.cycleKey, 'host-rejected');
  assert.equal(f.guard.earlyStatus().pending, 0);
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  assert.equal((await evidence.coverageFor({ sessionId: session.id, compactionId: reserved.cycleKey })).ok, false);
  assert.equal((await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId })).ok, false);
  assert.equal(f.auditRows().some((row) => row.event === 'protection-write-skipped' && row.phase === 'early-rejected'), true);
  // 另一真实正常周期仍工作，说明 discard 不破坏整个域。
  const next = tightCompaction('early-next-ok', { startSeq: 400, summarySeq: 401, checkpointSeq: 402, endSeq: 403 });
  emitCycle(f, session, next);
  await f.settle();
  assert.equal(f.guard.status.lastReport.ok, true);
  f.guard.stop();
});

test('runtime 安全 TTL 沿真实 MemoryStore.memoryPolicy.proposedTtlDays：0/1/7/30 各按配置签 expiry，重开同配置在边界仍授权、逾期失权', async (t) => {
  const DAY = 24 * 60 * 60 * 1000;
  for (const days of [0, 1, 7, 30]) {
    const f = await fixture(t, { proposedTtlDays: days });
    f.guard.start();
    const built = tightCompaction(`ttl-runtime-${days}`);
    const session = makeSession(built);
    emitCycle(f, session, built);
    await f.settle();
    const report = f.guard.status.lastReport;
    assert.equal(report.ok, true, `ttl=${days}: ${JSON.stringify(report.failures)}`);
    for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
      assert.match(checkOf(f.guard, name).coveredByProtection, /^psev_[0-9a-f]{32}$/, `ttl=${days}: ${name}`);
    }
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: days });
    const identity = { sessionId: session.id, compactionId: built.compactionId };
    const manifest = await import('./protection-evidence-helpers.mjs').then((m) => m.inspectEvidenceManifest(evidence, identity));
    const { committedAt, expiresAt } = manifest.payload;
    assert.equal(Number.isFinite(committedAt), true);
    if (days === 0) assert.equal(expiresAt, null, '0 天=不自动过期，不能伪造成数值 expiry');
    else assert.equal(expiresAt - committedAt, days * DAY, `ttl=${days} 天必须沿实际配置而不能硬编码 7 天`);
    const sameTtl = await new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: days })
      .coverageFor(identity);
    assert.equal(sameTtl.ok, true, '同配置重开可独立读回本周期安全清单');
    assert.deepEqual(sameTtl.coverage.entries, report.checks.filter((item) => item.coveredByProtection)
      .map((item) => ({ id: item.coveredByProtection, kind: { 'latest-user-message': 'latest-user', 'batch-list': 'batch', 'rollback-point': 'rollback' }[item.name], deduped: false })));
    if (expiresAt !== null) {
      assert.equal((await new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: days, now: () => expiresAt })
        .coverageFor(identity)).ok, true, '到期瞬间仍有效');
      const late = await new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: days, now: () => expiresAt + 1 })
        .coverageFor(identity);
      assert.equal(late.ok, false);
      assert.equal(late.code, 'EXPIRED');
      assert.deepEqual(late.coverage.entries, []);
      assert.equal(f.store.allEntries().length, 0, '过期/读回不写普通记忆');
    } else {
      const future = await new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: 0, now: () => Date.now() + 365 * DAY })
        .coverageFor(identity);
      assert.equal(future.ok, true, '配置 0 时跨年仍未自动过期');
    }
    f.guard.stop();
  }
});
