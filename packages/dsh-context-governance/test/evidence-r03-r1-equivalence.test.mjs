/**
 * R-03 / R1 正式解释的独立等价门（不读取、不改动 G2 旧文件）。
 * 只验证现行安全证据映射与原 verifyProtection 谓词等价：
 *   - 两个同标题的正常周期各自靠真实本期已提交证据覆盖，不借任何旧条/别周期。
 *   - rule-injection 原有 retainer / superseded / delegated skip 分支不动，rules 与
 *     unpaired-calls 永不授覆盖，artifact 缺仍失败。
 *   - 只有完整、合法、同身份的 committed 证据可补原 fail 三项；草稿/错误身份/部分/
 *     坏/过期/退役绝不能 mass-pass。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import {
  ProtectionEvidenceStore,
  protectionEvidenceKindsFromSnapshot,
} from '../src/compress/protection-evidence.js';
import { snapshotProtection, verifyProtection } from '../src/compress/protection.js';
import { MemoryStore } from '../src/memory/store.js';
import {
  agentInstructions, assistantToolCall, buildCompaction, healthyMessages, skillCatalog,
} from './compress-helpers.mjs';
import { draft, tempDir } from './helpers.mjs';
import { rewriteEvidenceEnvelope } from './protection-evidence-helpers.mjs';

const DAY = 24 * 60 * 60 * 1000;
const NAMES = ['latest-user-message', 'batch-list', 'rollback-point'];
const KIND = { 'latest-user-message': 'latest-user', 'batch-list': 'batch', 'rollback-point': 'rollback' };
const IDS = ['psev_00000000000000000000000000000001', 'psev_00000000000000000000000000000002', 'psev_00000000000000000000000000000003'];
const COVERAGE = {
  entries: NAMES.map((name, index) => ({ id: IDS[index], kind: KIND[name], deduped: false })),
  materializedIds: [...IDS],
};

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (report, name) => report.checks.find((item) => item.name === name);

/** 同标题、同摘要文本的两个压缩周期：不引用任何三条保护素材，规则全遮蔽。 */
function equivalentCycle(compactionId, offsets = {}) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: '同名摘要：阶段完成，待复核；不复述旧数据。',
    start: 0, end: 13, ...offsets,
  });
}

function makeSession(built, id) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  return {
    id,
    header: { id, cwd: 'D:/work/evidence-r03-equivalence' },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => bySeq.get(seq),
    appendCalls: 0,
    append() { this.appendCalls += 1; throw new Error('R-03 equivalence 不得 append'); },
  };
}

async function fixture(t, { ttlDays, fsOverride } = {}) {
  const root = await tempDir('cg-r03-equivalence-');
  const memoryRoot = path.join(root, 'memory', 'governance');
  const evidenceRoot = path.join(root, 'profile', 'context-governance', 'protection-evidence', 'r03-profile-rootA');
  const store = await MemoryStore.open({
    rootDir: memoryRoot, project: 'r03-equivalence',
    ...(ttlDays === undefined ? {} : { proposedTtlDays: ttlDays }),
  });
  const audits = [];
  const listeners = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get() { return null; },
    on(_event, handler) { listeners.push(handler); return () => {}; },
  };
  const guard = new CompressionGuard({
    ctx, store, rootAudit: { append() {} },
    audit: { append(event, details) { audits.push({ event, ...details }); return true; } },
    projectRoot: root, rootId: 'rootA', project: 'r03-equivalence',
    protectionEvidenceRoot: evidenceRoot,
    ...(fsOverride === undefined ? {} : { protectionEvidenceFs: fsOverride }),
    resolveScope: () => ({ mode: 'single-root', root, cwd: root, governed: true, skipReason: null, isSubagent: false }),
  });
  const f = {
    root, memoryRoot, evidenceRoot, store, guard, audits,
    rows() { return audits; },
    stop() { guard.stop(); },
    async teardown() {
      guard.stop();
      await guard.flush().catch(() => {});
      await store.close().catch(() => {});
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    },
  };
  t.after(() => f.teardown());
  return f;
}

function emitCycle(f, session, built) {
  f.guard.handleEvent(session, eventOf(built, 'compaction/start'));
  f.guard.handleEvent(session, eventOf(built, 'compaction/summary'));
  f.guard.handleEvent(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  f.guard.handleEvent(session, eventOf(built, 'compaction/end'));
}

async function waitForReports(guard, count) {
  for (let index = 0; index < 500; index += 1) {
    await guard.flush();
    const reports = guard.reports();
    if (reports.length >= count) return reports;
    await sleep(5);
  }
  assert.fail(`guard 未生成 ${count} 份报告`);
}

test('R-03 等价正例：两个同标题周期的本期证据分别覆盖三项，新 ID 不复用；旧普通/旧保护有效条与摘要都不授新覆盖', async (t) => {
  const f = await fixture(t);
  f.guard.start();

  // 两个真实的普通有效条（一个普通人工条，一个经旧保护路径物化的有效条）。
  const seed = await f.store.create(draft({
    type: 'fact',
    title: '同名摘要：阶段完成，待复核；不复述旧数据。',
    detail: '旧普通种子，内容与摘要候选相似但不能成为安全证据。',
    source: 'session:old-seed#1',
  }));
  if (seed.status === 'proposed') await f.store.confirm(seed.id);
  f.store.protectSync({
    cycleKey: 'legacy-cycle-equivalence', sessionId: 'legacy-session-equivalence',
    items: [{
      type: 'progress', title: '旧保护有效条目', detail: 'legacy materialized protection; not R-03 evidence',
      writer: 'system', source: 'session:legacy-session-equivalence#1', confidence: 1, evidence: '',
    }],
  });
  await f.store.materializeProtection('legacy-cycle-equivalence');
  assert.equal(f.store.protectionPending, 0);
  const oldEntries = f.store.allEntries();
  assert.ok(oldEntries.length >= 2, '普通种子与旧保护物化条都有效存在');
  assert.ok(oldEntries.some((entry) => entry.id === seed.id));
  const oldIds = oldEntries.map((entry) => entry.id);
  const oldSnapshot = JSON.stringify(oldEntries);
  const oldCycles = f.store.protectionCycles().length;

  const sessionId = 'session-r03-same-title-both';
  const firstBuilt = equivalentCycle('r03-same-title-cycle-1');
  const secondBuilt = equivalentCycle('r03-same-title-cycle-2', {
    startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203,
  });
  assert.equal(JSON.stringify(firstBuilt.summaryEvent.data.summary),
    JSON.stringify(secondBuilt.summaryEvent.data.summary), '两周期摘要标题/文本故意相同');
  const firstSession = makeSession(firstBuilt, sessionId);
  const secondSession = makeSession(secondBuilt, sessionId);
  emitCycle(f, firstSession, firstBuilt);
  let reports = await waitForReports(f.guard, 1);
  const firstReport = reports[0];
  assert.equal(firstReport.ok, true, JSON.stringify(firstReport.failures));
  emitCycle(f, secondSession, secondBuilt);
  reports = await waitForReports(f.guard, 2);
  const secondReport = reports[1];
  assert.equal(secondReport.ok, true, JSON.stringify(secondReport.failures));

  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const allIds = [];
  for (const [report, built] of [[firstReport, firstBuilt], [secondReport, secondBuilt]]) {
    assert.equal(report.protection, 'ok');
    const ownIds = [];
    for (const name of NAMES) {
      const item = check(report, name);
      assert.equal(item.status, 'pass', `${built.compactionId}: ${name}`);
      assert.match(item.coveredByProtection, /^psev_[0-9a-f]{32}$/, '只由新域随机 ID 覆盖');
      assert.equal(oldIds.includes(item.coveredByProtection), false, '不是任何旧普通/旧保护有效条 ID');
      assert.match(item.detail, /本周期专用保护证据/);
      ownIds.push(item.coveredByProtection);
    }
    assert.equal(new Set(ownIds).size, 3, '同周期三 kind 各用独立条目，不合并 kind');
    assert.equal(new Set(ownIds).size === 3 && ownIds.every((id) => oldIds.includes(id)), false);
    const read = await evidence.coverageFor({ sessionId, compactionId: built.compactionId });
    assert.equal(read.ok, true, '独立重开安全域读回本周期 committed 清单');
    assert.deepEqual(read.coverage.materializedIds, ownIds);
    assert.deepEqual(read.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    assert.equal(read.coverage.entries.every((entry) => entry.deduped === false), true);
    allIds.push(...ownIds);
  }
  assert.equal(new Set(allIds).size, 6, '两个同标题周期各自新签，不跨期复用/去重');
  assert.equal(allIds.some((id) => oldIds.includes(id)), false);
  assert.equal(f.store.get(IDS[0]), null);
  for (const id of allIds) {
    assert.equal(f.store.get(id), null, 'psev 不伪装为普通 MEM');
    assert.equal(f.store.getMaterialized(id), null);
  }
  assert.equal(firstSession.appendCalls, 0, '安全证据与 verifyProtection 不 append');
  assert.equal(JSON.stringify(f.store.allEntries()), oldSnapshot, '旧普通与旧保护有效条字节/状态原样，无新条');
  assert.equal(f.store.allEntries().length, oldEntries.length);
  assert.equal(f.store.protectionPending, 0);
  assert.equal(f.store.protectionCycles().length, oldCycles, '不为新周期写旧保护 journal/cycle');
  assert.equal(f.rows().some((row) => row.event === 'protection-write' && row.source === 'protection-evidence'
    && row.phase === 'pre-summary'), true);
  assert.equal(f.rows().some((row) => row.event === 'protection-materialized'), false, '新周期不触旧普通物化');
  assert.equal(f.rows().some((row) => row.event === 'protection-evidence-coverage-unavailable'
    || row.event === 'protection-write-failed'), false);
  f.guard.stop();
});

test('rule-injection 原分支逐支精确保持：host-self-heal skip / 新同kind副本 superseded pass / 无丢失 retained pass；rules/artifact 永不授覆盖', () => {
  const base = healthyMessages();
  const summaryEvent = (built) => built.summaryEvent;
  const raw = (built) => {
    const snapshot = snapshotProtection(built.session);
    return { snapshot, built };
  };
  const call = (built, snapshot, { delegateRuleInjection = true, coverage = COVERAGE } = {}) => verifyProtection({
    snapshot, summaryEvent: summaryEvent(built), checkpointSeq: built.checkpointSeq,
    delegateRuleInjection, protectionCoverage: coverage,
  });

  // (1) 旧 instruction 被 shadow 且无更新副本 → delegate skip(host-self-heal)；
  //     原规则不作为覆盖条目，也不因有 3 条合法证据被改成 pass/fail。
  const lostBuilt = buildCompaction({
    compactionId: 'rule-lost', before: base, summary: '阶段推进。', start: 1, end: 13,
    shadowedSeqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13],
  });
  const lost = raw(lostBuilt);
  assert.equal(lost.snapshot.rules.some((rule) => rule.seq === 1 && rule.kind === 'agent-instructions'), true);
  const lostDelegated = call(lostBuilt, lost.snapshot);
  assert.equal(check(lostDelegated, 'artifact').status, 'pass');
  assert.equal(check(lostDelegated, 'rule-injection').status, 'skip');
  assert.equal(check(lostDelegated, 'rule-injection').reason, 'host-self-heal');
  assert.equal(check(lostDelegated, 'rule-injection').coveredByProtection, undefined);
  assert.match(check(lostDelegated, 'rule-injection').detail, /delegated to host self-heal/);
  assert.equal(lostDelegated.failures.some((item) => item.name === 'rule-injection'), false);
  const lostNotDelegated = call(lostBuilt, lost.snapshot, { delegateRuleInjection: false });
  assert.equal(check(lostNotDelegated, 'rule-injection').status, 'fail', '原未委托分支仍是 fail');
  assert.equal(check(lostNotDelegated, 'rule-injection').coveredByProtection, undefined);

  // 即便调用方伪造 kind:'rules' 的覆盖条目，原映射也不认；三条真正的安全证据只救原 fail 三项。
  const forgedRules = {
    entries: [...COVERAGE.entries, { id: 'psev_ffffffffffffffffffffffffffffffff', kind: 'rules', deduped: false }],
    materializedIds: [...COVERAGE.materializedIds, 'psev_ffffffffffffffffffffffffffffffff'],
  };
  const lostForged = call(lostBuilt, lost.snapshot, { coverage: forgedRules });
  assert.equal(check(lostForged, 'rule-injection').status, 'skip');
  assert.equal(check(lostForged, 'rule-injection').coveredByProtection, undefined);
  for (const name of NAMES) {
    assert.equal(check(lostForged, name).status, 'pass');
    assert.equal(check(lostForged, name).coveredByProtection, IDS[NAMES.indexOf(name)]);
  }

  // (2) 有更新且同 kind、未被 shadow、终态仍可见的规则副本 → 原 superseded 分支 pass。
  const updatedBuilt = buildCompaction({
    compactionId: 'rule-superseded', before: [...base, agentInstructions(14, 'newer rules')],
    summary: '阶段推进。', start: 1, end: 11,
    shadowedSeqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  });
  const updated = raw(updatedBuilt);
  const updatedResult = call(updatedBuilt, updated.snapshot, { coverage: forgedRules });
  assert.equal(check(updatedResult, 'rule-injection').status, 'pass');
  assert.match(check(updatedResult, 'rule-injection').detail, /superseded rule copy/);
  assert.equal(check(updatedResult, 'rule-injection').coveredByProtection, undefined);

  // (3) 规则未被 shadow → 原 retained pass，不是证据补的，也没有 reason。
  const retainedBuilt = buildCompaction({
    compactionId: 'rule-retained', before: base, summary: '阶段推进。', start: 2, end: 11,
  });
  const retained = raw(retainedBuilt);
  const retainedResult = call(retainedBuilt, retained.snapshot, { coverage: forgedRules });
  assert.equal(check(retainedResult, 'rule-injection').status, 'pass');
  assert.match(check(retainedResult, 'rule-injection').detail, /retained/);
  assert.equal(check(retainedResult, 'rule-injection').reason, undefined);
  assert.equal(check(retainedResult, 'rule-injection').coveredByProtection, undefined);

  // artifact 不是可救资格：缺 checkpoint 时即便三条证据都齐，artifact 仍 fail、整报 false。
  const artifactBuilt = buildCompaction({
    compactionId: 'artifact-must-fail', before: base, summary: '阶段推进。', start: 2, end: 11,
  });
  const artifactSnapshot = snapshotProtection(artifactBuilt.session);
  const artifactReport = verifyProtection({
    snapshot: artifactSnapshot, summaryEvent: artifactBuilt.summaryEvent, checkpointSeq: null,
    protectionCoverage: COVERAGE, delegateRuleInjection: true,
  });
  assert.equal(check(artifactReport, 'artifact').status, 'fail');
  assert.equal(check(artifactReport, 'artifact').coveredByProtection, undefined);
  assert.equal(artifactReport.ok, false);
  for (const name of NAMES) assert.equal(check(artifactReport, name).status, 'pass');

  // unpaired tool call 使原 tool-pairing fail，也不能被三 kind 证据改成 pass；snapshot 也不产生第四 kind。
  const unpairedBuilt = buildCompaction({
    compactionId: 'unpaired-must-fail', before: [...base, assistantToolCall(14, 'orphan-call')],
    summary: '阶段推进。', start: 2, end: 14,
  });
  const unpairedSnapshot = snapshotProtection(unpairedBuilt.session);
  assert.equal(unpairedSnapshot.unpairedCalls.some((callItem) => callItem.callId === 'orphan-call'), true);
  assert.deepEqual(protectionEvidenceKindsFromSnapshot(unpairedSnapshot), ['latest-user', 'batch', 'rollback']);
  const unpairedReport = verifyProtection({
    snapshot: unpairedSnapshot, summaryEvent: unpairedBuilt.summaryEvent,
    checkpointSeq: unpairedBuilt.checkpointSeq, protectionCoverage: COVERAGE, delegateRuleInjection: true,
  });
  assert.equal(check(unpairedReport, 'tool-pairing').status, 'fail');
  assert.equal(check(unpairedReport, 'tool-pairing').coveredByProtection, undefined);
  assert.equal(unpairedReport.ok, false);
  for (const name of NAMES) {
    assert.equal(check(unpairedReport, name).status, 'pass');
    assert.equal(check(unpairedReport, name).coveredByProtection, IDS[NAMES.indexOf(name)]);
  }
});

test('R-03 独立负向等价：草稿/错误身份/非法 kinds 不授权；运行时遇到部分/损坏/过期/退役清单仍 fail-closed 且不抛、不落普通', async (t) => {
  const directRoot = await tempDir('cg-r03-negative-direct-');
  t.after(() => fs.rm(directRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {}));
  const direct = new ProtectionEvidenceStore({ rootDir: directRoot, ttlDays: 7 });
  const identity = { sessionId: 'session-r03-direct', compactionId: 'cycle-r03-direct' };
  const committed = await direct.commitChecklist({ ...identity, kinds: ['latest-user', 'batch', 'rollback'] });
  assert.equal(committed.ok, true);
  for (const other of [
    { sessionId: identity.sessionId, compactionId: 'cycle-r03-other' },
    { sessionId: 'session-r03-other', compactionId: identity.compactionId },
  ]) {
    const wrong = await direct.coverageFor(other);
    assert.equal(wrong.ok, false, '安全域按完整 session+cycle 精确定位，不扫描借用');
    assert.equal(wrong.code, 'NOT_FOUND');
    assert.deepEqual(wrong.coverage.entries, []);
    assert.deepEqual(wrong.coverage.materializedIds, []);
  }
  const draftId = `early-${'a'.repeat(32)}`;
  const reserved = await direct.reserveDraft({ sessionId: identity.sessionId, draftId, kinds: ['latest-user', 'batch', 'rollback'] });
  assert.equal(reserved.ok, true);
  const draftRead = await direct.coverageFor({ sessionId: identity.sessionId, compactionId: draftId });
  assert.equal(draftRead.ok, false);
  assert.equal(draftRead.code, 'DRAFT_NOT_AUTHORIZED');
  assert.deepEqual(draftRead.coverage.entries, []);
  const draftCommit = await direct.commitChecklist({ sessionId: identity.sessionId, compactionId: draftId, kinds: ['latest-user'] });
  assert.equal(draftCommit.ok, false);
  assert.equal(draftCommit.code, 'DRAFT_NOT_AUTHORIZED');
  for (const kind of ['rules', 'unpaired-calls', 'latest-user-message']) {
    const refused = await direct.commitChecklist({
      sessionId: 'session-r03-invalid-kind', compactionId: `cycle-r03-invalid-${kind}`, kinds: [kind],
    });
    assert.equal(refused.ok, false, `${kind} 不属于三项安全证据`);
    assert.equal(refused.code, 'INVALID_KINDS');
  }

  // 运行时四个坏清单变体：每个真实 start→summary→checkpoint→end，不得异常、不得假 pass。
  for (const mode of ['partial', 'corrupt', 'expired', 'retired']) {
    const f = await fixture(t);
    f.guard.start();
    const built = equivalentCycle(`r03-negative-${mode}`);
    const session = makeSession(built, 'session-r03-negative-runtime');
    // fixture 默认 ttlDays 未设 -> MemoryStore 默认 7，与 runtime 安全域期限一致。
    const prepared = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot, ttlDays: 7 });
    const identityForCycle = { sessionId: session.id, compactionId: built.compactionId };
    if (mode === 'partial') {
      const partial = await prepared.commitChecklist({ ...identityForCycle, kinds: ['latest-user', 'batch'] });
      assert.equal(partial.ok, true);
    } else {
      const full = await prepared.commitChecklist({ ...identityForCycle, kinds: ['latest-user', 'batch', 'rollback'] });
      assert.equal(full.ok, true);
    }
    const manifestFile = prepared.manifestPath(identityForCycle);
    if (mode === 'corrupt') {
      const raw = await fs.readFile(manifestFile, 'utf8');
      await fs.writeFile(manifestFile, raw.slice(0, Math.floor(raw.length / 2)), 'utf8');
    }
    if (mode === 'retired') {
      const retired = await prepared.retire(identityForCycle);
      assert.equal(retired.ok, true);
      assert.equal((await prepared.coverageFor(identityForCycle)).code, 'RETIRED');
    }
    if (mode === 'expired') {
      // 本周期先真实提交，在 verify 前把有效签名的 committed 清单拨到已过期时刻
      //（expiresAt=committedAt+7d），runtime 的实际 coverageFor 必须见到 EXPIRED；
      // 不是仅靠独立 store 的假时钟说它过期，也不能把该记录当 pass。
      const start = eventOf(built, 'compaction/start');
      const summary = eventOf(built, 'compaction/summary');
      const checkpoint = checkpointOf(built);
      const end = eventOf(built, 'compaction/end');
      f.guard.handleEvent(session, start);
      f.guard.handleEvent(session, summary);
      await f.guard.flush();
      const envelope = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
      envelope.payload.committedAt = Date.now() - 8 * DAY;
      envelope.payload.expiresAt = envelope.payload.committedAt + 7 * DAY;
      await rewriteEvidenceEnvelope(prepared, identityForCycle, envelope);
      assert.equal((await prepared.coverageFor(identityForCycle)).code, 'EXPIRED');
      assert.doesNotThrow(() => {
        f.guard.handleEvent(session, checkpoint);
        session.surface.nodes = [...built.postSurface];
        f.guard.handleEvent(session, end);
      }, 'EXPIRED: 坏安全证据不得拖累压缩');
    } else {
      assert.doesNotThrow(() => emitCycle(f, session, built), `${mode}: 坏安全证据不得拖累压缩`);
    }
    let reports;
    try {
      reports = await waitForReports(f.guard, 1);
    } catch (error) {
      await f.guard.flush();
      throw error;
    }
    const report = reports[0];
    assert.equal(report.ok, false, mode);
    assert.equal(report.protection, 'unavailable');
    assert.equal(report.protectionWrite, mode === 'expired' ? 'ok' : 'failed', mode);
    for (const name of NAMES) {
      assert.equal(check(report, name).status, 'fail', `${mode}: ${name} 无覆盖`);
      assert.equal(check(report, name).coveredByProtection, undefined);
    }
    assert.equal(report.checks.some((item) => typeof item.coveredByProtection === 'string'), false);
    if (mode === 'expired') {
      // 写入成功之后才到期：不能再沿用“写成功”就授权；coverage 读验必须独立失败。
      assert.equal(f.guard.status.stats.protectionWriteFailures, 0, 'expired 不是写失败，而是覆盖不可用');
      assert.equal(f.rows().some((row) => row.event === 'protection-evidence-coverage-unavailable'
        && row.compactionId === built.compactionId && row.code === 'EXPIRED'), true, '到期读失败审计可见');
      assert.equal(report.protectedEntries.length, 0, '过期证据不进入当前授权 ID');
    } else {
      assert.equal(f.guard.status.stats.protectionWriteFailures >= 1, true, mode);
      assert.equal(f.rows().some((row) => row.event === 'protection-write-failed' && row.source === 'protection-evidence'), true, mode);
    }
    assert.equal(f.rows().some((row) => row.event === 'compaction-loss' && row.compactionId === built.compactionId), true, `${mode}: loss 可见`);
    assert.equal(session.appendCalls, 0);
    assert.equal(f.store.allEntries().length, 0, `${mode}: 无普通条回落`);
    assert.equal(f.store.protectionPending, 0);
    f.guard.stop();
  }

  // 部分证据若直接进入原 verify（不经过 runtime 的完整 kinds 门），也只补它确实持有的 kind，
  // 其余仍 fail；不能因为“存在一份提交”就三项一起变 pass。
  const partialBuilt = equivalentCycle('r03-neg-direct-partial');
  const partialSnap = snapshotProtection(partialBuilt.session);
  const partialReport = verifyProtection({
    snapshot: partialSnap, summaryEvent: partialBuilt.summaryEvent, checkpointSeq: partialBuilt.checkpointSeq,
    delegateRuleInjection: true,
    protectionCoverage: {
      entries: [{ id: IDS[0], kind: 'latest-user', deduped: false }],
      materializedIds: [IDS[0]],
    },
  });
  assert.equal(check(partialReport, 'latest-user-message').status, 'pass');
  assert.equal(check(partialReport, 'batch-list').status, 'fail');
  assert.equal(check(partialReport, 'rollback-point').status, 'fail');
  assert.equal(partialReport.ok, false);
});
