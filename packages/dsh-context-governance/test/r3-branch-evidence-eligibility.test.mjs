/**
 * R3 / FR-19·R3 / SC-15 / TS-18 / TS-04 direct integration gate.
 *
 * Real apply → real RootGuardPool → real CompressionGuard → real summary capture/core,
 * with temporary profile/home/project and synthetic public SessionHeader fixtures only.
 * Every positive branch is a governed user branch with the same literal K and same summary.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../src/index.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { createSummaryStore } from '../src/summary/index.js';
import { openSessionMemory } from '../src/memory/session-store.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME } from '../src/tools/mem-tools.js';
import {
  FIVE_SECTION_SUMMARY, agentInstructions, buildCompaction, healthyMessages, skillCatalog, systemPrompt,
} from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const STRICT = '阶段完成，摘要不复述三项旧数据。';
const K = 'R3-A-SAME-K';
const NAMES = ['latest-user-message', 'batch-list', 'rollback-point'];
const KINDS = ['latest-user', 'batch', 'rollback'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');

async function waitFor(probe, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail('R3 branch integration probe timed out');
    await sleep(8);
  }
}

function makeCtx(profile, agents) {
  const handlers = [];
  const disposers = [];
  const commands = [];
  const definitions = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(callback) { disposers.push(callback()); },
    on(name, handler) {
      const item = { event: name, handler };
      handlers.push(item);
      return () => {
        const at = handlers.indexOf(item);
        if (at >= 0) handlers.splice(at, 1);
      };
    },
    get(name) {
      if (name === 'profileContext') return profile;
      if (name === 'commands') return { register: (definition) => { commands.push(definition); return () => {}; } };
      if (name === 'agents') return { list: () => agents };
      if (name === 'sessionProjections') {
        return {
          getProjections(session) {
            if (session?._projection === 'missing') return { asOfSeq: session.seq, values: {}, meta: {} };
            return { asOfSeq: session.seq, values: { subagent: session?._projection ?? null }, meta: {} };
          },
        };
      }
      return undefined;
    },
    tools: { register(definition) { definitions.set(definition.name, definition); } },
  };
  const send = (session, event) => {
    for (const item of [...handlers]) if (item.event === 'session/event') item.handler(session, event);
  };
  return { ctx, handlers, disposers, commands, definitions, send };
}

async function setup(t, { memoryHeader = false, memoryRoot } = {}) {
  const base = await tempDir('cg-r3-branch-');
  const rootDir = path.join(base, 'project');
  const profileDir = path.join(base, 'profile');
  const profileHome = path.join(profileDir, 'home');
  await fs.mkdir(rootDir, { recursive: true });
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: nowhere\n', 'utf8');
  const profile = { name: 'r3-branch-profile', dir: profileDir, home: profileHome };
  const agents = [];
  const assembly = makeCtx(profile, agents);
  await apply(assembly.ctx, {
    projectRoot: rootDir,
    ...(memoryRoot === undefined ? {} : { memoryRoot }),
    project: 'r3-branch-eligibility',
    compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
    memoryHeader: { enabled: memoryHeader },
  });
  const summaryRoot = path.join(profileHome, 'context-governance', 'summary');
  const auditFile = path.join(rootDir, 'memory', 'governance', 'audit.jsonl');
  t.after(async () => {
    for (const dispose of [...assembly.disposers].reverse()) {
      try { await dispose(); } catch { /* test cleanup */ }
    }
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  });
  return { base, rootDir, profileDir, profileHome, summaryRoot, auditFile, agents, ...assembly };
}

async function readRows(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* an in-flight final line is retried */ }
    }
    return out;
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function prepareAuto(built, turn = 7) {
  const now = Date.now();
  for (const event of built.events) event.time = now;
  eventOf(built, 'compaction/start').data.turn = turn;
  const summary = eventOf(built, 'compaction/summary');
  const checkpointEvent = checkpointOf(built);
  checkpointEvent.surfaceOp = { op: 'replace', startSeq: summary.data.shadowedRange.start, endSeq: summary.data.shadowedRange.end };
  checkpointEvent.sourceEventSeqs = [built.startSeq, built.summarySeq, ...summary.data.shadowedSeqs];
  return built;
}

function strictBuilt(compactionId = K, baseSeq = 100, summary = STRICT) {
  const messages = healthyMessages();
  return prepareAuto(buildCompaction({
    compactionId, before: [messages[0], agentInstructions(1), skillCatalog(2), ...messages.slice(3)],
    summary, start: 0, end: 13, startSeq: baseSeq, summarySeq: baseSeq + 1,
    checkpointSeq: baseSeq + 2, endSeq: baseSeq + 3,
  }));
}

function makeBranchSession(built, id, cwd, {
  header = {}, projection = null, descriptorSeq = null, inheritedEventCount = 0, minimal = false,
} = {}) {
  const events = new Map(built.events.map((event) => [event.seq, event]));
  if (descriptorSeq !== null) {
    events.set(descriptorSeq, { seq: descriptorSeq, type: 'subagent/descriptor', time: Date.now(), data: { mode: 'one-shot' } });
  }
  const session = {
    id, cwd, header: { id, cwd, ...header }, _projection: projection,
    inheritedEventCount, seq: Math.max(...events.keys()) + 1,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => events.get(seq),
    put(event) { events.set(event.seq, event); if (event.seq + 1 > this.seq) this.seq = event.seq + 1; },
    appendCalls: 0, append() { this.appendCalls += 1; return { seq: this.seq + 1000 }; },
  };
  if (!minimal) {
    session.isOwnSeq = function (seq) { return seq >= this.inheritedEventCount; };
    session.readEvents = async function (from = 0, to = this.seq) {
      const out = [];
      for (let seq = from; seq < to; seq += 1) if (events.has(seq)) out.push(events.get(seq));
      return out;
    };
  }
  return session;
}

function emitCycle(send, session, built) {
  const start = eventOf(built, 'compaction/start');
  const summary = eventOf(built, 'compaction/summary');
  const checkpoint = checkpointOf(built);
  const end = eventOf(built, 'compaction/end');
  session.put(start);
  send(session, start);
  session.put(summary);
  send(session, summary);
  session.put(checkpoint);
  session.surface.nodes = [...built.postSurface];
  send(session, checkpoint);
  session.put(end);
  send(session, end);
}

async function evidenceStoreOf(h) {
  const parent = path.join(h.profileHome, 'context-governance', 'protection-evidence');
  let dirs = [];
  try { dirs = await fs.readdir(parent); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  assert.equal(dirs.length, 1, 'real apply has one dedicated evidence root for this profile/root');
  return new ProtectionEvidenceStore({ rootDir: path.join(parent, dirs[0]) });
}

test('R3 A：真实 apply 五类用户分支各写本会话本期同 K 同文摘要、三 kind 持久证据，原谓词消费且无损失', async (t) => {
  const h = await setup(t);
  const core = createSummaryStore({ rootDir: h.summaryRoot });
  const ordinary = 'session-r3-a-ordinary';
  const branches = [
    { id: ordinary, header: {} },
    { id: 'session-r3-a-ordinary-fork', header: { name: 'normal-fork', agentPreset: 'subagent-looking', isSeeded: true } },
    { id: 'session-r3-a-side', header: { origin: 'side', parentSession: ordinary } },
    { id: 'session-r3-a-rewind', header: { origin: 'rewind', parentSession: ordinary } },
    { id: 'session-r3-a-historical-fork', header: {
      parentSession: ordinary, isSeeded: true, delegationDepth: 2,
      name: 'historical-user-fork', agentPreset: 'subagent-looking',
    } },
  ];
  const built = strictBuilt(K);
  const sessions = new Map();
  for (const branch of branches) {
    const session = makeBranchSession(built, branch.id, h.rootDir, { header: branch.header });
    sessions.set(branch.id, session);
    emitCycle(h.send, session, built);
    await waitFor(async () => (await core.query(branch.id, { type: '摘要' })).count === 1);
    await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-covered'
      && row.sessionId === branch.id && row.compactionId === K));
  }
  const evidence = await evidenceStoreOf(h);
  const seenIds = new Set();
  for (const branch of branches) {
    const session = sessions.get(branch.id);
    const read = await core.query(branch.id, { type: '摘要' });
    assert.equal(read.count, 1, `${branch.id}: summary owned by this branch only`);
    assert.equal(read.entries[0].sessionId ?? branch.id, branch.id);
    assert.equal((await core.query(branch.id, { ids: [read.entries[0].id] })).entries[0].text, STRICT);
    assert.equal(session.appendCalls, 0, `${branch.id}: no auto-reinjection/append`);

    const coverage = await evidence.coverageFor({ sessionId: branch.id, compactionId: K });
    assert.equal(coverage.ok, true, `${branch.id}: real chain persisted same-session current-cycle evidence`);
    assert.deepEqual(coverage.coverage.entries.map((entry) => entry.kind), KINDS);
    assert.equal(new Set(coverage.coverage.materializedIds).size, 3);
    for (const id of coverage.coverage.materializedIds) {
      assert.equal(seenIds.has(id), false, 'different branches never share evidence IDs');
      seenIds.add(id);
    }
    const rows = (await readRows(h.auditFile)).filter((row) => row.sessionId === branch.id);
    const write = rows.find((row) => row.event === 'protection-write' && row.compactionId === K);
    assert.ok(write, `${branch.id}: actual pre-summary protection-write audit`);
    assert.equal(write.source, 'protection-evidence');
    assert.equal(write.phase, 'pre-summary');
    assert.deepEqual(write.kinds, KINDS);
    assert.deepEqual(write.ids, coverage.coverage.materializedIds);
    const covered = rows.find((row) => row.event === 'protection-covered' && row.compactionId === K);
    assert.ok(covered, `${branch.id}: original verifyProtection consumed the persisted coverage`);
    assert.deepEqual(covered.names, NAMES);
    assert.deepEqual(covered.ids, coverage.coverage.materializedIds);
    assert.equal(covered.reason, 'evidence-coverage');
    assert.equal(rows.some((row) => row.event === 'compaction-loss'), false, `${branch.id}: no false loss`);
    assert.equal(rows.some((row) => row.event === 'protection-write-failed'
      || row.event === 'protection-evidence-coverage-unavailable'), false);
    assert.ok(rows.some((row) => row.event === 'protection-skip' && row.names.includes('rule-injection')),
      `${branch.id}: rule-injection remains its independent delegated skip; it is not covered by evidence`);
    assert.equal(covered.names.includes('rule-injection'), false);
    const status = await h.commands[0].handler({ rawInput: 'status', agent: { session } });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /last-compaction:.*compaction=committed.*protection=ok.*failures=none/,
      `${branch.id}: real report is ok after original verifyProtection consumes this cycle's evidence`);
    assert.match(status.text, /last-loss: none/, `${branch.id}: no loss entries from this branch`);
    const manifest = await fs.readFile(evidence.manifestPath({ sessionId: branch.id, compactionId: K }), 'utf8');
    assert.equal(manifest.includes(STRICT), false, 'safety domain stores no summary body');
    assert.equal(manifest.includes('阶段完成'), false);
  }
  const listed = await core.query(ordinary, { type: '摘要' });
  for (const branch of branches.slice(1)) {
    const other = await core.query(branch.id, { type: '摘要' });
    assert.notEqual(other.entries[0].id, listed.entries[0].id);
    assert.equal((await core.query(branch.id, { ids: [listed.entries[0].id] })).count, 0,
      'ids remain isolated by session even for the same literal cycle');
  }
  assert.equal(h.definitions.get(MEM_QUERY_NAME) !== undefined, true, 'real apply still registers mem_query');
  const side = sessions.get('session-r3-a-side');
  const summaryList = await h.definitions.get(MEM_QUERY_NAME).execute({ type: '摘要' }, { agent: { session: side } });
  assert.equal(summaryList.count, 1, 'branch list is its own summary only');
  assert.equal(JSON.stringify(summaryList).includes(STRICT), false, 'list carries no body');
});

test('R3 A 负对照：官方 origin / 自有 projection / 自有 descriptor 不记摘要不写证据；继承 descriptor 的用户 fork 允许', async (t) => {
  const h = await setup(t);
  const core = createSummaryStore({ rootDir: h.summaryRoot });
  const parentId = 'session-r3-a-neg-parent';
  const built = strictBuilt(K, 200);
  const parent = makeBranchSession(built, parentId, h.rootDir);
  emitCycle(h.send, parent, built);
  await waitFor(async () => (await core.query(parentId, { type: '摘要' })).count === 1);
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-covered'
    && row.sessionId === parentId));

  const official = [
    { id: 'session-r3-a-origin-subagent', cwd: '', header: { origin: 'subagent', parentSession: parentId, delegationDepth: 1 } },
    { id: 'session-r3-a-projection-subagent', cwd: h.rootDir, projection: { mode: 'one-shot', seq: 1 }, descriptorSeq: 1 },
    { id: 'session-r3-a-descriptor-subagent', cwd: h.rootDir, projection: 'missing', descriptorSeq: 1 },
  ];
  for (const item of official) {
    const session = makeBranchSession(built, item.id, item.cwd, {
      header: item.header ?? {}, projection: item.projection ?? null, descriptorSeq: item.descriptorSeq ?? null,
    });
    emitCycle(h.send, session, built);
    await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-write-skipped'
      && row.sessionId === item.id && row.phase === 'subagent-cycle-end'));
    assert.equal((await core.query(item.id, { type: '摘要' })).count, 0, `${item.id}: official subagent not recorded`);
    const rows = (await readRows(h.auditFile)).filter((row) => row.sessionId === item.id);
    assert.equal(rows.some((row) => row.event === 'protection-write'), false, `${item.id}: no evidence write`);
    assert.equal(rows.some((row) => row.event === 'protection-covered'), false, `${item.id}: no coverage consumed`);
    const evidence = await evidenceStoreOf(h);
    assert.equal((await evidence.coverageFor({ sessionId: item.id, compactionId: K })).ok, false,
      `${item.id}: absent evidence stays fail-closed`);
  }

  const inherited = makeBranchSession(built, 'session-r3-a-inherited-descriptor-fork', h.rootDir, {
    header: { parentSession: parentId, isSeeded: true }, projection: { mode: 'one-shot', seq: 1 },
    descriptorSeq: 1, inheritedEventCount: 2,
  });
  emitCycle(h.send, inherited, built);
  await waitFor(async () => (await core.query(inherited.id, { type: '摘要' })).count === 1);
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-covered'
    && row.sessionId === inherited.id));
  const inheritedEvidence = await (await evidenceStoreOf(h)).coverageFor({ sessionId: inherited.id, compactionId: K });
  assert.equal(inheritedEvidence.ok, true, 'inherited ancestor descriptor does not exclude this user fork');
  assert.deepEqual(inheritedEvidence.coverage.entries.map((entry) => entry.kind), KINDS);
});

test('R3 A 负例：未知身份不默许；无根/未纳管不写；坏证不借证且 loss entries=0；无合格 kind 不造 pass；摘要独立仍记', async (t) => {
  const h = await setup(t);
  const core = createSummaryStore({ rootDir: h.summaryRoot });
  const built = strictBuilt('R3-A-UNKNOWN', 300);
  const unknown = makeBranchSession(built, 'session-r3-a-unknown', h.rootDir, { projection: 'missing', minimal: true });
  emitCycle(h.send, unknown, built);
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-write-skipped'
    && row.sessionId === unknown.id && row.phase === 'identity-unknown'));
  assert.equal((await core.query(unknown.id, { type: '摘要' })).count, 0, 'unknown identity is not admitted by summary capture');
  assert.equal((await readRows(h.auditFile)).some((row) => row.sessionId === unknown.id
    && (row.event === 'protection-write' || row.event === 'protection-covered')), false);

  // Real apply has one governed project root; a cwd-less, parent-less session is genuinely no-root.
  const noRootBuilt = strictBuilt('R3-A-NO-ROOT', 400);
  const noRoot = makeBranchSession(noRootBuilt, 'session-r3-a-no-root', '', { header: {} });
  emitCycle(h.send, noRoot, noRootBuilt);
  await sleep(60);
  assert.equal((await core.query(noRoot.id, { type: '摘要' })).count, 0, 'no-root session is not captured');
  assert.equal((await readRows(h.auditFile)).some((row) => row.sessionId === noRoot.id
    && (row.event === 'protection-write' || row.event === 'protection-covered')), false);

  // Tamper after the real start/summary commit and before checkpoint/end: coverage disappears and loss is visible with entries=0.
  const badBuilt = strictBuilt('R3-A-BAD', 500);
  const bad = makeBranchSession(badBuilt, 'session-r3-a-bad', h.rootDir, { header: { origin: 'side', parentSession: 'session-parent' } });
  h.send(bad, eventOf(badBuilt, 'compaction/start'));
  h.send(bad, eventOf(badBuilt, 'compaction/summary'));
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-write'
    && row.sessionId === bad.id));
  const evidence = await evidenceStoreOf(h);
  await fs.writeFile(evidence.manifestPath({ sessionId: bad.id, compactionId: 'R3-A-BAD' }), '{"format":"broken"}', 'utf8');
  h.send(bad, checkpointOf(badBuilt));
  bad.surface.nodes = [...badBuilt.postSurface];
  h.send(bad, eventOf(badBuilt, 'compaction/end'));
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-evidence-coverage-unavailable'
    && row.sessionId === bad.id));
  const badRows = (await readRows(h.auditFile)).filter((row) => row.sessionId === bad.id);
  const badLoss = badRows.find((row) => row.event === 'compaction-loss' && row.compactionId === 'R3-A-BAD');
  assert.ok(badLoss, 'tampered evidence must not silently pass');
  assert.equal(badLoss.entries, 0, 'no reusable evidence count after tamper');
  assert.deepEqual([...badLoss.failures].sort(), [...NAMES].sort());
  assert.equal(badRows.some((row) => row.event === 'protection-covered'), false);
  await waitFor(async () => (await core.query(bad.id, { type: '摘要' })).count === 1);
  assert.equal((await core.query(bad.id, { ids: [(await core.query(bad.id, { type: '摘要' })).entries[0].id] })).entries[0].text, STRICT,
    'summary capture is independent of coverage evidence');

  // A no-kind fixture: original predicate may skip; do not manufacture pass or evidence.
  const messages = [systemPrompt(0), agentInstructions(1), skillCatalog(2)];
  const noKindBuilt = prepareAuto(buildCompaction({
    compactionId: 'R3-A-NO-KIND', before: messages, summary: '阶段完成。', start: 0, end: 2,
    startSeq: 600, summarySeq: 601, checkpointSeq: 602, endSeq: 603,
  }));
  const noKind = makeBranchSession(noKindBuilt, 'session-r3-a-no-kind', h.rootDir, {
    header: { origin: 'rewind', parentSession: 'session-parent' },
  });
  emitCycle(h.send, noKind, noKindBuilt);
  await waitFor(async () => (await core.query(noKind.id, { type: '摘要' })).count === 1);
  await waitFor(async () => (await readRows(h.auditFile)).some((row) => row.event === 'protection-skip'
    && row.sessionId === noKind.id));
  const noKindRows = (await readRows(h.auditFile)).filter((row) => row.sessionId === noKind.id);
  assert.equal(noKindRows.some((row) => row.event === 'protection-write'), false, 'no eligible kind → no safety evidence committed');
  assert.equal(noKindRows.some((row) => row.event === 'protection-covered'), false, 'no eligible kind → no coverage pass');
  assert.equal(noKindRows.some((row) => row.event === 'compaction-loss'), false, 'original skip-only predicate is not turned into loss');
  assert.equal((await evidence.coverageFor({ sessionId: noKind.id, compactionId: 'R3-A-NO-KIND' })).ok, false);
});

test('R3 A 生产连动：普通 parentSession 分支可写会话指针且 header 不跳；官方子代理仍拒绝写与 header', async (t) => {
  const h = await setup(t, { memoryHeader: true });
  const envBefore = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = h.profileDir;
  process.env.HOME = h.profileDir;
  t.after(() => {
    if (envBefore.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = envBefore.USERPROFILE;
    if (envBefore.HOME === undefined) delete process.env.HOME; else process.env.HOME = envBefore.HOME;
  });
  const body = path.join(h.profileDir, 'header-body.txt');
  await fs.writeFile(body, 'header pointer body line\n', 'utf8');
  const parent = 'session-r3-a-tool-parent';
  const branchId = 'session-r3-a-tool-side';
  const officialId = 'session-r3-a-tool-official';
  const pointer = openSessionMemory({ home: h.profileHome, sessionId: branchId, legacyBase: null });
  const seeded = pointer.append({ type: 'fact', title: 'Branch pointer only', target: `${body}:1`, summary: 'branch header summary' });
  assert.equal(seeded.ok, true);
  const pointers = openSessionMemory({ home: h.profileHome, sessionId: parent, legacyBase: null });
  const normalBuilt = strictBuilt('R3-A-TOOL-NORMAL', 700);
  const normal = makeBranchSession(normalBuilt, parent, h.rootDir, { header: {} });
  const branch = makeBranchSession(normalBuilt, branchId, h.rootDir, {
    header: { origin: 'side', parentSession: parent },
  });
  const official = makeBranchSession(normalBuilt, officialId, h.rootDir, {
    header: { origin: 'subagent', parentSession: parent, delegationDepth: 1 },
  });
  // Seed the parent pin in the real registry via a public session event.
  h.send(normal, eventOf(normalBuilt, 'compaction/start'));

  const preSteps = h.handlers.filter((item) => item.event === 'agent/pre-step').map((item) => item.handler);
  assert.equal(preSteps.length >= 1, true, 'real apply registered memoryHeader pre-step');
  const accept = async () => ({ kind: 'accept', messages: [] });
  const branchDecision = await preSteps[0]({ agent: { session: branch }, step: 1 }, accept);
  assert.equal(branchDecision.messages.some((message) => message?.source?.form === 'memory-header'), true,
    'a parent-referencing user branch still receives its own memory header');
  assert.equal(branchDecision.messages[0].source.ids.includes(seeded.id), true,
    'header contains this branch pointer identity');
  const officialDecision = await preSteps[0]({ agent: { session: official }, step: 1 }, accept);
  assert.equal(officialDecision.messages.some((message) => message?.source?.form === 'memory-header'), false,
    'official subagent still skips the memory header');

  const write = h.definitions.get(MEM_WRITE_NAME);
  const writeArgs = { op: 'create', type: 'fact', title: 'branch pointer write', detail: 'branch pointer detail', writer: 'user' };
  // Default pointer mode must not report the ordinary parent branch as an official subagent.
  await assert.rejects(write.execute(writeArgs, { agent: { session: branch } }), /\[POINTER_ONLY\]/,
    'ordinary branch reaches its normal pointer-mode rule, not a subagent denial');
  await assert.rejects(write.execute(writeArgs, { agent: { session: official } }), /SUBAGENT_NO_MEMORY_WRITE/,
    'official origin subagent remains write-denied');
  assert.equal(pointers.count(), 0, 'parent pointer library is not copied into or written by the branch');
});

test('R3 A 装配边界：真实 apply 的 fail-closed 根已登记但未纳管，只留最小 status（不计作运行期资格实测）', async (t) => {
  const h = await setup(t, { memoryRoot: 'memory/other' });
  const core = createSummaryStore({ rootDir: h.summaryRoot });
  const stateFiles = (await fs.readdir(path.join(h.profileHome, 'context-governance')))
    .filter((name) => name.startsWith('root-state-') && name.endsWith('.json'));
  assert.equal(stateFiles.length, 1, 'real apply persisted its registered root');
  const state = JSON.parse(await fs.readFile(path.join(h.profileHome, 'context-governance', stateFiles[0]), 'utf8'));
  const registered = Object.values(state.roots).find((entry) => entry.root === path.resolve(h.rootDir));
  assert.equal(registered?.state, 'fail-closed', 'the root is registered but is not managed');
  assert.equal(registered?.failClosedReason, 'memory-root-not-fixed');
  const rootAuditFiles = (await fs.readdir(path.join(h.profileHome, 'context-governance')))
    .filter((name) => name.startsWith('root-audit-') && name.endsWith('.jsonl'));
  assert.equal(rootAuditFiles.length, 1);
  const rootAuditFile = path.join(h.profileHome, 'context-governance', rootAuditFiles[0]);
  const built = strictBuilt('R3-A-UNMANAGED', 800);
  const unmanaged = makeBranchSession(built, 'session-r3-a-unmanaged', h.rootDir, {
    header: { origin: 'side', parentSession: 'session-r3-a-parent' },
  });
  emitCycle(h.send, unmanaged, built);
  await sleep(80);
  const rootRows = await readRows(rootAuditFile);
  assert.ok(rootRows.some((row) => row.event === 'root-registered' && row.root === path.resolve(h.rootDir)));
  assert.ok(rootRows.some((row) => row.event === 'root-fail-closed'
    && row.reason === 'memory-root-not-fixed'));
  assert.equal(rootRows.some((row) => row.sessionId === unmanaged.id
    && (row.event === 'root-unresolved' || row.event === 'session-governed')), false,
    'fail-closed apply returned before runtime/guard subscriptions; this is not an eligibility skip');
  const status = await h.commands.at(-1).handler({ rawInput: 'status', agent: { session: unmanaged } });
  assert.equal(status.kind, 'success');
  assert.match(status.text, /fail-closed: memory-root-not-fixed/);
  await assert.rejects(fs.access(path.join(h.rootDir, 'memory', 'governance')));
  assert.equal((await core.query(unmanaged.id, { type: '摘要' })).count, 0,
    'a registered but unmanaged root is not captured as governed');
  const rows = await readRows(h.auditFile);
  assert.equal(rows.some((row) => row.sessionId === unmanaged.id
    && (row.event === 'protection-write' || row.event === 'protection-covered')), false);
  assert.equal((await core.query(unmanaged.id, {})).count, 0);
});
