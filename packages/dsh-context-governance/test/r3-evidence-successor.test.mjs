/**
 * REQ-20261225-01 R3 / FR-19·R3 / SC-15 / TS-18 / R-03 旧 G2 的新域接续负例。
 *
 * 旧 G2 的借证读数（第二周期借第一周期 MEM-ID）不再是 R3 的外部契约；本文件在真实
 * CompressionGuard + ProtectionEvidenceStore + MemoryStore 上重落同一安全内核：
 *   N1 旧同标题普通条、旧合法保护条都在场且有效，本周期没有有效自身证据时绝不借证：
 *      写失败 / 真实提交后当期 manifest 被删 / 被退役 → 原三项 fail、loss entries=0、
 *      failures=3、无 covered；旧普通/旧保护条状态、文件字节、kind 全不变。
 *      本周期有有效已提交 psev 时原三项才 pass，covered 仅为本期 psev，无 loss。
 *   N2 同 session 错 cycle、错 session 同 K 两份合法 committed 证据都在场，当前
 *      session+K 缺证据 → NOT_FOUND、空 coverage、三项 fail、无 covered、loss entries=0；
 *      当前 identity 有证据时只用当期 psev，邻证保留原样且不被消费。
 * 固定断言 rule-injection 原委派分支仍为 skip(host-self-heal)，不因三 kind 覆盖转 pass。
 * 不修改旧 MemoryStore 护栏（见 g2-legacy-store-guards.test.mjs）；全部夹具为合成临时数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { snapshotProtection } from '../src/compress/protection.js';
import { buildProtectionItems } from '../src/compress/protection-memory.js';
import { MemoryStore } from '../src/memory/store.js';
import {
  agentInstructions, buildCompaction, healthyMessages, skillCatalog,
} from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const NAMES = ['latest-user-message', 'batch-list', 'rollback-point'];
const KINDS = ['latest-user', 'batch', 'rollback'];
const NAME_KIND = { 'latest-user-message': 'latest-user', 'batch-list': 'batch', 'rollback-point': 'rollback' };
const STRICT = '阶段完成，摘要不复述三项旧数据。';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');
const checkOf = (report, name) => report.checks.find((item) => item.name === name);

/** 同标题、同文摘要；不引用三项保护素材，规则全遮蔽 → 原摘要谓词不足以自足。 */
function strictCycle(compactionId, offsets = {}) {
  const messages = healthyMessages();
  return buildCompaction({
    compactionId,
    before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary: STRICT,
    start: 0, end: 13, ...offsets,
  });
}

function makeSession(built, id) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  return {
    id,
    header: { id, cwd: 'D:/work/r3-evidence-successor' },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => bySeq.get(seq),
    appendCalls: 0,
    append() { this.appendCalls += 1; throw new Error('R3 successor：不得 append/回注'); },
  };
}

async function fixture(t, { fsOverride } = {}) {
  const root = await tempDir('cg-r3-successor-');
  const memoryRoot = path.join(root, 'memory', 'governance');
  const evidenceRoot = path.join(root, 'profile', 'context-governance', 'protection-evidence', 'r3-successor-root');
  const store = await MemoryStore.open({ rootDir: memoryRoot, project: 'r3-successor' });
  const audits = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get() { return null; },
    on() { return () => {}; },
  };
  const guard = new CompressionGuard({
    ctx, store, rootAudit: { append() {} },
    audit: { append(event, details) { audits.push({ event, ...details }); return true; } },
    projectRoot: root, rootId: 'root-r3-successor', project: 'r3-successor',
    protectionEvidenceRoot: evidenceRoot,
    ...(fsOverride === undefined ? {} : { protectionEvidenceFs: fsOverride }),
    resolveScope: () => ({ mode: 'single-root', root, cwd: root, governed: true, skipReason: null, isSubagent: false }),
  });
  const f = {
    root, memoryRoot, evidenceRoot, store, guard, audits,
    rowsFor(id) { return audits.filter((row) => row.compactionId === id); },
  };
  guard.start();
  t.after(async () => {
    guard.stop();
    await guard.flush().catch(() => {});
    await store.close().catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  });
  return f;
}

async function waitReports(f, count) {
  for (let index = 0; index < 500; index += 1) {
    await f.guard.flush();
    const reports = f.guard.reports();
    if (reports.length >= count) return reports;
    await sleep(5);
  }
  assert.fail(`guard 未生成 ${count} 份报告`);
}

function emitCycle(f, session, built, { throughEnd = true } = {}) {
  f.guard.handleEvent(session, eventOf(built, 'compaction/start'));
  f.guard.handleEvent(session, eventOf(built, 'compaction/summary'));
  f.guard.handleEvent(session, checkpointOf(built));
  if (throughEnd) {
    session.surface.nodes = [...built.postSurface];
    f.guard.handleEvent(session, eventOf(built, 'compaction/end'));
  }
}

async function treeBytes(root) {
  const out = {};
  const listing = await fs.readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of listing.filter((item) => item.isFile()).sort((left, right) => left.name.localeCompare(right.name))) {
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    out[path.relative(root, full)] = await fs.readFile(full);
  }
  return out;
}

/**
 * 用旧 MemoryStore 公开 API 直接造 G2 同形内存：旧合法保护条（latest/batch/rollback）
 * 经 protectSync + materializeProtection 落盘；另有一条 active、writer:user、与旧 latest-user
 * 保护条同标题的普通条（先占位再改名，避免与保护条同标题去重）。
 */
async function seedLegacyMemory(store) {
  const seedBuilt = buildCompaction({
    compactionId: 'r3-successor-legacy-seed',
    before: healthyMessages(),
    summary: STRICT,
    start: 2, end: 11, manual: true,
  });
  const cycleKey = 'r3-successor-legacy-seed';
  const snapshot = snapshotProtection(seedBuilt.session);
  const { items, meta } = buildProtectionItems(snapshot, {
    sessionId: 'session-r3-successor-legacy', compactionId: cycleKey, cycleKey, manual: true, captureTitle: true,
  });
  const seeds = store.protectSync({
    cycleKey, compactionId: cycleKey, sessionId: 'session-r3-successor-legacy',
    items: items.map((item, index) => ({ ...item, protectionKind: meta[index].kind })),
  });
  const materialized = await store.materializeProtection(cycleKey);
  assert.equal(materialized.moved, seeds.length, '旧保护条全部真实物化');
  assert.deepEqual(materialized.conflicts, []);
  assert.equal(store.protectionPending, 0);
  for (const kind of KINDS) {
    assert.equal(seeds.some((entry) => entry.protectionKind === kind), true, `旧保护条含 ${kind}`);
  }
  const latest = seeds.find((entry) => entry.protectionKind === 'latest-user');
  assert.ok(latest?.title, '旧 latest-user 保护条有真实标题');
  const placeholder = await store.create({
    type: 'fact', title: 'R3 普通对照占位（随后改名到旧保护同标题）',
    detail: '旧 active 普通条，仅同标题；不是保护记录，也不是本周期安全证据',
    writer: 'user', source: 'session:r3-successor-ordinary#1',
  });
  const ordinary = await store.update(placeholder.id, { title: latest.title });
  assert.equal(ordinary.status, 'active');
  assert.equal(ordinary.writer, 'user');
  assert.equal(ordinary.protectionKind, undefined);
  assert.equal(ordinary.title, latest.title);
  for (const seed of seeds) {
    const current = store.getMaterialized(seed.id);
    assert.equal(current?.writer, 'rule');
    assert.equal(current?.status, 'proposed');
    assert.equal(current?.protectionKind, seed.protectionKind);
  }
  const oldIds = [...seeds.map((entry) => entry.id), ordinary.id];
  return { ordinaryId: ordinary.id, title: latest.title, protectionIds: seeds.map((entry) => entry.id), oldIds };
}

function assertStrictFailClosed(report, rows, label) {
  assert.equal(report.ok, false, `${label}: 不得假 pass`);
  for (const name of NAMES) {
    const item = checkOf(report, name);
    assert.equal(item.status, 'fail', `${label}: ${name} 原谓词 fail`);
    assert.equal(item.coveredByProtection, undefined, `${label}: ${name} 无 covered ID`);
  }
  assert.equal(report.checks.some((item) => typeof item.coveredByProtection === 'string'), false,
    `${label}: 没有任何 check 被标成已覆盖`);
  assert.deepEqual(report.protectedEntries, [], `${label}: 当前实际消费为 0`);
  assert.equal(rows.some((row) => row.event === 'protection-covered'), false, `${label}: 无覆盖审计`);
  const losses = rows.filter((row) => row.event === 'compaction-loss');
  assert.equal(losses.length, 1, `${label}: loss 可见且仅一笔`);
  assert.equal(losses[0].entries, 0, `${label}: loss.entries=0，不把历史写成功 ID 算成当前覆盖`);
  assert.deepEqual([...losses[0].failures].sort(), [...NAMES].sort(), `${label}: loss.failures 完整三项`);
  assert.equal(losses[0].disposition, 'unacceptable');
  const rule = checkOf(report, 'rule-injection');
  assert.equal(rule.status, 'skip', `${label}: 规则检查仍委派 skip`);
  assert.equal(rule.reason, 'host-self-heal');
  assert.equal(rule.coveredByProtection, undefined, `${label}: rule-injection 不凭 coverage 转 pass`);
}

function assertCurrentEvidenceConsumed(report, rows, read, oldIds, label) {
  assert.equal(report.ok, true, `${label}: 本周期有效 psev 才让原三项 pass`);
  assert.equal(report.protection, 'ok');
  assert.equal(report.protectionWrite, 'ok');
  assert.equal(read.ok, true, `${label}: 本周期 committed 清单真实可读`);
  assert.deepEqual(read.coverage.entries.map((entry) => entry.kind), KINDS);
  assert.deepEqual(read.coverage.materializedIds.map((id) => (id.startsWith('psev_') && /^psev_[0-9a-f]{32}$/.test(id)) ? 'psev' : id),
    ['psev', 'psev', 'psev'], `${label}: 三枚均为新域 psev ID`);
  for (const id of read.coverage.materializedIds) {
    assert.equal(oldIds.includes(id), false, `${label}: 不覆盖任何旧普通/旧保护 MEM-ID`);
  }
  const byKind = new Map(read.coverage.entries.map((entry) => [entry.kind, entry.id]));
  const expectedIds = [];
  for (const name of NAMES) {
    const item = checkOf(report, name);
    assert.equal(item.status, 'pass', `${label}: ${name} pass`);
    assert.equal(item.coveredByProtection, byKind.get(NAME_KIND[name]), `${label}: ${name} 仅由当期同 kind psev 覆盖`);
    assert.equal(oldIds.includes(item.coveredByProtection), false);
    expectedIds.push(item.coveredByProtection);
  }
  assert.deepEqual(report.protectedEntries, expectedIds, `${label}: protectedEntries 是当前实际消费的 3 枚 psev`);
  const covered = rows.filter((row) => row.event === 'protection-covered');
  assert.equal(covered.length, 1);
  assert.equal(covered[0].reason, 'evidence-coverage');
  assert.deepEqual(covered[0].names, NAMES);
  assert.deepEqual(covered[0].ids, expectedIds);
  assert.equal(covered[0].names.includes('rule-injection'), false, `${label}: rule-injection 不在 coverage 名单`);
  assert.equal(rows.some((row) => row.event === 'compaction-loss'), false, `${label}: 有效覆盖无 loss`);
  assert.equal(rows.some((row) => row.event === 'protection-write-failed'
    || row.event === 'protection-evidence-coverage-unavailable'), false, `${label}: 无写/读失败审计`);
  const write = rows.find((row) => row.event === 'protection-write' && row.phase === 'pre-summary');
  assert.ok(write);
  assert.equal(write.source, 'protection-evidence');
  assert.deepEqual(write.kinds, KINDS);
  assert.deepEqual(write.ids, read.coverage.materializedIds);
  const rule = checkOf(report, 'rule-injection');
  assert.equal(rule.status, 'skip', `${label}: 即使三 kind 覆盖齐，规则检查仍委派 skip`);
  assert.equal(rule.reason, 'host-self-heal');
  assert.equal(rule.coveredByProtection, undefined);
}

test('R3 N1 负例：旧 active 普通同标题条与旧合法保护条在场，本周期证据写失败 → 三项 fail/无 covered/loss entries 0，旧条字节与 kind 不变', async (t) => {
  let failureArmed = false;
  let cyclesPrefix = '';
  const injected = {
    ...fs,
    async rename(from, to) {
      if (failureArmed && String(to).startsWith(cyclesPrefix)
        && String(from).includes(`${path.sep}v1${path.sep}tmp${path.sep}`)) {
        const error = new Error('simulated R3 current-cycle evidence write failure');
        error.code = 'EIO';
        throw error;
      }
      return fs.rename(from, to);
    },
  };
  const f = await fixture(t, { fsOverride: injected });
  cyclesPrefix = `${path.join(f.evidenceRoot, 'v1', 'cycles')}${path.sep}`;
  const legacy = await seedLegacyMemory(f.store);
  const entriesBefore = JSON.stringify(f.store.allEntries());
  const filesBefore = await treeBytes(f.memoryRoot);
  assert.ok(f.store.getMaterialized(legacy.ordinaryId)?.status === 'active');
  assert.ok(f.store.getMaterialized(legacy.protectionIds.find((id) => f.store.getMaterialized(id)?.protectionKind === 'latest-user')) !== null);
  failureArmed = true;

  const built = strictCycle('r3-successor-n1-write-failed');
  const session = makeSession(built, 'session-r3-successor-n1-write');
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  emitCycle(f, session, built);
  const report = (await waitReports(f, 1))[0];
  const rows = f.rowsFor(built.compactionId);
  assertStrictFailClosed(report, rows, 'N1/write-failed');
  assert.equal(report.protection, 'unavailable');
  assert.equal(report.protectionWrite, 'failed');
  assert.match(report.protectionReason, /^evidence-write-failed:/);
  assert.equal(rows.some((row) => row.event === 'protection-write' && row.compactionId === built.compactionId), false,
    '写失败不得审计成成功写入');
  assert.equal(rows.some((row) => row.event === 'protection-write-failed' && row.source === 'protection-evidence'
    && row.phase === 'pre-summary' && row.code === 'EIO' && row.reason === 'WRITE_FAILED'), true,
  '本周期写失败可见，原因为真实 EIO + WRITE_FAILED');
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const own = await evidence.coverageFor(identity);
  assert.equal(own.ok, false);
  assert.equal(own.code, 'NOT_FOUND');
  assert.deepEqual(own.coverage.entries, []);
  assert.deepEqual(own.coverage.materializedIds, []);
  assert.equal(session.appendCalls, 0);
  assert.equal(f.store.protectionPending, 0, 'runtime 不为新周期写旧保护 journal');
  assert.equal(f.store.protectionCycles().length, 0);
  assert.equal(JSON.stringify(f.store.allEntries()), entriesBefore, '旧普通/旧保护条原样（含 kind/status/writer/bytes 字段）');
  assert.deepEqual(await treeBytes(f.memoryRoot), filesBefore, '旧 MemoryStore 根文件字节未被改写或增删');
});

test('R3 N1 负例：正常提交后删掉/退役当期 manifest → NOT_FOUND/RETIRED、空 coverage、三项 fail/无 covered/loss entries 0，旧条原样', async (t) => {
  for (const mode of ['delete-after-commit', 'retire-after-commit']) {
    const f = await fixture(t);
    const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
    const legacy = await seedLegacyMemory(f.store);
    const entriesBefore = JSON.stringify(f.store.allEntries());
    const filesBefore = await treeBytes(f.memoryRoot);
    const built = strictCycle(`r3-successor-n1-${mode}`);
    const session = makeSession(built, 'session-r3-successor-n1-fail');
    const identity = { sessionId: session.id, compactionId: built.compactionId };

    emitCycle(f, session, built, { throughEnd: false });
    await f.guard.flush();
    const committed = await evidence.coverageFor(identity);
    assert.equal(committed.ok, true, `${mode}: 先有真实本周期 pre-summary 持久提交`);
    assert.deepEqual(committed.coverage.entries.map((entry) => entry.kind), KINDS);
    const currentIds = committed.coverage.materializedIds;
    assert.equal(currentIds.length, 3);
    assert.equal(currentIds.some((id) => legacy.oldIds.includes(id)), false);
    const manifestPath = evidence.manifestPath(identity);

    let expectedCode;
    if (mode === 'delete-after-commit') {
      expectedCode = 'NOT_FOUND';
      await fs.rm(manifestPath);
      await assert.rejects(fs.access(manifestPath), /ENOENT/);
    } else {
      expectedCode = 'RETIRED';
      const retired = await evidence.retire(identity);
      assert.equal(retired.ok, true, `${mode}: 真实退役墓碑已落盘`);
      assert.equal(retired.retired, true);
    }
    const afterRevoke = await evidence.coverageFor(identity);
    assert.equal(afterRevoke.ok, false, `${mode}: 写成功不等于验时仍授权`);
    assert.equal(afterRevoke.code, expectedCode);
    assert.deepEqual(afterRevoke.coverage.entries, [], `${mode}: coverage 为空`);
    assert.deepEqual(afterRevoke.coverage.materializedIds, [], `${mode}: 无可用 materializedIds`);

    f.guard.handleEvent(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    f.guard.handleEvent(session, eventOf(built, 'compaction/end'));
    const report = (await waitReports(f, 1))[0];
    const rows = f.rowsFor(built.compactionId);
    assertStrictFailClosed(report, rows, `N1/${mode}`);
    assert.equal(report.protection, 'unavailable');
    assert.equal(report.protectionWrite, 'ok', `${mode}: 历史写成功事实保留，但当前 coverage 不作数`);
    assert.equal(report.protectionReason, `evidence-coverage-unavailable:${expectedCode}`);
    assert.equal(f.guard.status.stats.protectionWriteFailures, 0, `${mode}: 是读验失权，不是写失败`);
    const unavailable = rows.filter((row) => row.event === 'protection-evidence-coverage-unavailable');
    assert.equal(unavailable.length, 1);
    assert.equal(unavailable[0].compactionId, built.compactionId);
    assert.equal(unavailable[0].source, 'protection-evidence');
    assert.equal(unavailable[0].code, expectedCode);
    const write = rows.find((row) => row.event === 'protection-write' && row.phase === 'pre-summary');
    assert.ok(write, `${mode}: 写时历史审计保留`);
    assert.deepEqual(write.ids, currentIds, `${mode}: 历史写过的 ID 也不能被当作当前 consumed`);
    assert.equal(write.count, 3);
    assert.equal(session.appendCalls, 0);
    assert.equal(f.store.protectionPending, 0, `${mode}: 无旧 journal 回落`);
    assert.equal(JSON.stringify(f.store.allEntries()), entriesBefore, `${mode}: 旧普通/旧保护条原样`);
    assert.deepEqual(await treeBytes(f.memoryRoot), filesBefore, `${mode}: 旧 MemoryStore 根文件字节未变`);
    if (mode === 'retire-after-commit') {
      const tombstone = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      assert.equal(tombstone.payload.state, 'retired');
      assert.deepEqual(tombstone.payload.entries, []);
    }
  }
});

test('R3 N1 正例：旧普通同标题条与旧合法保护条在场时，本周期真实有效 psev 只覆盖本期三项，无 loss、旧条原样', async (t) => {
  const f = await fixture(t);
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const legacy = await seedLegacyMemory(f.store);
  const entriesBefore = JSON.stringify(f.store.allEntries());
  const filesBefore = await treeBytes(f.memoryRoot);
  const oldEntries = f.store.allEntries().filter((entry) => legacy.oldIds.includes(entry.id));
  const oldProtectionLatest = oldEntries.find((entry) => entry.id !== legacy.ordinaryId
    && entry.protectionKind === 'latest-user');
  assert.ok(oldProtectionLatest);
  assert.equal(oldEntries.find((entry) => entry.id === legacy.ordinaryId)?.status, 'active');
  const built = strictCycle('r3-successor-n1-positive');
  const session = makeSession(built, 'session-r3-successor-n1-positive');
  const identity = { sessionId: session.id, compactionId: built.compactionId };
  emitCycle(f, session, built);
  const report = (await waitReports(f, 1))[0];
  const rows = f.rowsFor(built.compactionId);
  const read = await evidence.coverageFor(identity);
  assertCurrentEvidenceConsumed(report, rows, read, legacy.oldIds, 'N1/positive');
  assert.deepEqual(f.guard.status.lastReport, report);
  assert.equal(f.guard.reports().at(-1).compactionId, built.compactionId);
  assert.equal(session.appendCalls, 0);
  assert.equal(f.store.protectionPending, 0);
  assert.equal(f.store.protectionCycles().length, 0);
  assert.equal(JSON.stringify(f.store.allEntries()), entriesBefore, '旧 active 普通条与旧合法保护条状态/字段原样');
  assert.equal(f.store.getMaterialized(legacy.ordinaryId)?.status, 'active');
  assert.equal(f.store.getMaterialized(legacy.ordinaryId)?.writer, 'user');
  assert.equal(f.store.getMaterialized(legacy.ordinaryId)?.protectionKind, undefined);
  assert.equal(f.store.getMaterialized(oldProtectionLatest.id)?.protectionKind, 'latest-user');
  assert.equal(f.store.getMaterialized(oldProtectionLatest.id)?.status, 'proposed');
  assert.equal(f.store.allEntries().length, oldEntries.length, '新周期不为旧普通库新增任何条目');
  assert.deepEqual(await treeBytes(f.memoryRoot), filesBefore, '旧 MemoryStore 根文件字节不被新周期改写');
  const manifestText = await fs.readFile(evidence.manifestPath(identity), 'utf8');
  assert.equal(manifestText.includes(STRICT), false, '安全域不含摘要正文');
  assert.equal(manifestText.includes('阶段完成'), false);
  assert.equal(rows.some((row) => row.event === 'protection-materialized'), false);
});

async function commitNeighbors(evidence, currentSessionId, K) {
  const identities = [
    { sessionId: currentSessionId, compactionId: `${K}-previous-cycle` },
    { sessionId: 'session-r3-successor-other', compactionId: K },
  ];
  const committed = [];
  for (const identity of identities) {
    const result = await evidence.commitChecklist({ ...identity, kinds: [...KINDS] });
    assert.equal(result.ok, true, '邻证须是合法 committed 证据');
    assert.equal(result.materialized, true);
    assert.deepEqual(result.entries.map((entry) => entry.kind), KINDS);
    assert.equal(result.materializedIds.length, 3);
    const baseline = await evidence.coverageFor(identity);
    assert.equal(baseline.ok, true);
    assert.deepEqual(baseline.coverage.materializedIds, result.materializedIds);
    const raw = await fs.readFile(evidence.manifestPath(identity), 'utf8');
    committed.push({ identity, baseline, raw });
  }
  assert.equal(new Set(committed.flatMap((item) => item.baseline.coverage.materializedIds)).size, 6,
    '错 cycle / 错 session 是两份不同的合法证据');
  return committed;
}

async function assertNeighborsUnchanged(evidence, committed, label) {
  for (const neighbor of committed) {
    const after = await evidence.coverageFor(neighbor.identity);
    assert.equal(after.ok, true, `${label}: 邻证仍合法可读`);
    assert.deepEqual(after, neighbor.baseline, `${label}: 邻证内容/身份/ID/期限原样`);
    assert.equal(await fs.readFile(evidence.manifestPath(neighbor.identity), 'utf8'), neighbor.raw,
      `${label}: 邻证 manifest 字节未被改写`);
  }
}

test('R3 N2 负例：同 session 错 cycle + 错 session 同 K 两份合法 committed 证据在场，当前 identity 缺证 → NOT_FOUND/空 coverage/三项 fail/无 covered/loss entries 0', async (t) => {
  const f = await fixture(t);
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const sessionId = 'session-r3-successor-n2-current';
  const K = 'r3-successor-n2-shared-K';
  const neighbors = await commitNeighbors(evidence, sessionId, K);
  const neighborIds = neighbors.flatMap((item) => item.baseline.coverage.materializedIds);

  const built = strictCycle(K);
  const session = makeSession(built, sessionId);
  const identity = { sessionId, compactionId: K };
  emitCycle(f, session, built, { throughEnd: false });
  await f.guard.flush();
  const own = await evidence.coverageFor(identity);
  assert.equal(own.ok, true, '当前 identity 先真实写入本周期自己的一份清单');
  assert.deepEqual(own.coverage.entries.map((entry) => entry.kind), KINDS);
  const ownIds = own.coverage.materializedIds;
  assert.equal(ownIds.length, 3);
  assert.equal(ownIds.some((id) => neighborIds.includes(id)), false, '当期证据与错 cycle/错 session 邻证不同 ID');

  // 仅撤掉当前 identity 的当期清单；两份邻证完全合法且在场，绝不能被扫来顶替。
  await fs.rm(evidence.manifestPath(identity));
  const missing = await evidence.coverageFor(identity);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'NOT_FOUND');
  assert.deepEqual(missing.coverage.entries, [], 'NOT_FOUND ⇒ coverage.entries 空');
  assert.deepEqual(missing.coverage.materializedIds, [], 'NOT_FOUND ⇒ materializedIds 空');
  await assertNeighborsUnchanged(evidence, neighbors, 'N2/negative/pre-verify');
  for (const neighbor of neighbors) assert.equal((await evidence.coverageFor(neighbor.identity)).ok, true);

  f.guard.handleEvent(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  f.guard.handleEvent(session, eventOf(built, 'compaction/end'));
  const report = (await waitReports(f, 1))[0];
  const rows = f.rowsFor(K);
  assertStrictFailClosed(report, rows, 'N2/negative');
  assert.equal(report.protection, 'unavailable');
  assert.equal(report.protectionWrite, 'ok');
  assert.equal(report.protectionReason, 'evidence-coverage-unavailable:NOT_FOUND');
  const unavailable = rows.filter((row) => row.event === 'protection-evidence-coverage-unavailable');
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].code, 'NOT_FOUND');
  assert.equal(unavailable[0].source, 'protection-evidence');
  const write = rows.find((row) => row.event === 'protection-write' && row.phase === 'pre-summary');
  assert.ok(write);
  assert.deepEqual(write.ids, ownIds, '历史写时快照只留写事实，不当当前覆盖');
  for (const neighborId of neighborIds) {
    assert.equal(ownIds.includes(neighborId), false);
    assert.equal(write.ids.includes(neighborId), false, '邻证 ID 不在当前 cycle 的写历史');
  }
  assert.equal(f.store.allEntries().length, 0, '不向普通记忆回落/写条');
  assert.equal(f.store.protectionPending, 0);
  assert.equal(session.appendCalls, 0);
  await assertNeighborsUnchanged(evidence, neighbors, 'N2/negative/post-verify');
});

test('R3 N2 正例：错 cycle/错 session 两份合法 committed 邻证仍在，当前 identity 有自身证据时只消费当期 psev 三项，邻证原样', async (t) => {
  const f = await fixture(t);
  const evidence = new ProtectionEvidenceStore({ rootDir: f.evidenceRoot });
  const sessionId = 'session-r3-successor-n2-positive';
  const K = 'r3-successor-n2-positive-shared-K';
  const neighbors = await commitNeighbors(evidence, sessionId, K);
  const neighborIds = neighbors.flatMap((item) => item.baseline.coverage.materializedIds);
  const built = strictCycle(K);
  const session = makeSession(built, sessionId);
  const identity = { sessionId, compactionId: K };

  emitCycle(f, session, built);
  const report = (await waitReports(f, 1))[0];
  const rows = f.rowsFor(K);
  const read = await evidence.coverageFor(identity);
  assertCurrentEvidenceConsumed(report, rows, read, neighborIds, 'N2/positive');
  const ownIds = read.coverage.materializedIds;
  for (const id of ownIds) {
    assert.equal(neighborIds.includes(id), false, '不借用错 cycle/错 session 邻证的 ID');
  }
  assert.equal(rows.filter((row) => row.event === 'protection-covered').length, 1);
  assert.equal(report.protectedEntries.length, 3);
  assert.equal(f.store.allEntries().length, 0, '主根普通记忆仍 0 条');
  assert.equal(f.store.protectionPending, 0);
  assert.equal(f.store.protectionCycles().length, 0);
  assert.equal(session.appendCalls, 0);
  await assertNeighborsUnchanged(evidence, neighbors, 'N2/positive');
  const currentRaw = await fs.readFile(evidence.manifestPath(identity), 'utf8');
  assert.equal(currentRaw.includes(STRICT), false);
  assert.equal(currentRaw.includes('阶段完成'), false);
  assert.equal(currentRaw.includes('session-r3-successor-other'), false, '安全域不存他 session 原文');
});
