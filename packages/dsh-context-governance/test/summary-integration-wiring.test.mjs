/**
 * FR-01～FR-08 / FR-13～FR-17 / FR-24～FR-30 总整合门：
 * 用真实 apply + 临时 profile/home 装配，验证唯一 summary core 同时被捕获、工具与
 * 保留设置 service 使用。不是只调用 helper；也不冒充真机 UI/宿主。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../src/index.js';
import { createSummaryStore, summarySessionDir, STATE_FILE_NAME } from '../src/summary/index.js';
import { MEM_QUERY_NAME } from '../src/tools/mem-tools.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find((item) => item.type === 'user/message'
  && item.data?.source?.kind === 'compact-checkpoint');

async function waitFor(probe, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail('等待真实 apply 装配的摘要结果超时');
    await sleep(5);
  }
}

async function readJsonLines(file) {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function makeCtx(profile, rootDir, agents = [], { compactionEngine = null, estimatedTokens = null } = {}) {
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
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { subagent: null }, meta: {} }) };
      if (name === 'agentPresets' && compactionEngine !== null) {
        return { serviceFor: (_agent, kind) => (kind === 'compaction' ? compactionEngine : null) };
      }
      if (name === 'tokenMeter' && estimatedTokens !== null) {
        return { measure: () => ({ nodes: [{ tokens: estimatedTokens }] }) };
      }
      return undefined;
    },
    tools: { register(definition) { definitions.set(definition.name, definition); } },
  };
  // 一个 session/event 事件广播给所有订阅者（真实宿主语义；capture 与 guard 各有订阅）。
  const send = (session, event) => {
    for (const item of [...handlers]) if (item.event === 'session/event') item.handler(session, event);
  };
  return { ctx, handlers, disposers, commands, definitions, send };
}

async function setup(t, {
  agents = [], policyValues = undefined, compactionEngine = null, estimatedTokens = null,
} = {}) {
  const base = await tempDir('cg-integration-wiring-');
  const rootDir = path.join(base, 'project');
  const profileDir = path.join(base, 'profile');
  const profileHome = path.join(profileDir, 'home');
  await fs.mkdir(rootDir, { recursive: true });
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: nowhere\n', 'utf8');
  const profile = { name: 'integration-wiring', dir: profileDir, home: profileHome };
  const assembly = makeCtx(profile, rootDir, agents, { compactionEngine, estimatedTokens });
  await apply(assembly.ctx, {
    projectRoot: rootDir,
    project: 'integration-wiring',
    compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
    memoryHeader: { enabled: false },
    ...(policyValues === undefined ? {} : { policy: { values: policyValues } }),
  });
  const summaryRoot = path.join(profileHome, 'context-governance', 'summary');
  const auditFile = path.join(rootDir, 'memory', 'governance', 'audit.jsonl');
  t.after(async () => {
    for (const dispose of [...assembly.disposers].reverse()) {
      try { await dispose(); } catch { /* test cleanup */ }
    }
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  });
  return { base, rootDir, profile, profileHome, summaryRoot, auditFile, agents, ...assembly };
}

function makeSession(built, id, cwd) {
  const events = new Map(built.events.map((event) => [event.seq, event]));
  const session = {
    id,
    header: { id, cwd },
    cwd,
    inheritedEventCount: 0,
    seq: 0,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => events.get(seq),
    isOwnSeq(seq) { return seq >= this.inheritedEventCount; },
    async readEvents(from = 0, to = this.seq) {
      const out = [];
      for (let seq = from; seq < to; seq += 1) if (events.has(seq)) out.push(events.get(seq));
      return out;
    },
    put(event) { events.set(event.seq, event); if (event.seq + 1 > this.seq) this.seq = event.seq + 1; },
    appendCalls: 0,
    append() { this.appendCalls += 1; return { seq: this.seq + 1000 }; },
  };
  for (const event of built.events) session.put(event);
  return session;
}

/** 把压缩事件的摘要换成自定义 blocks；宿主事件仍为原形状。 */
function withSummary(built, blocks) {
  const summary = eventOf(built, 'compaction/summary');
  summary.data.summary = blocks;
  return built;
}

/** 真实自动压缩形状：数字 turn、新鲜时间、checkpoint 的 surfaceOp/sourceEventSeqs 与 range 一致。 */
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

/** 早压宿主回显：四个事件都携带同一个 source；checkpoint 的 source 嵌在 data.source。 */
function applyEarlySource(built, source) {
  for (const type of ['compaction/start', 'compaction/summary', 'compaction/end']) {
    eventOf(built, type).data.sourceCommandId = source;
  }
  checkpointOf(built).data.source.sourceCommandId = source;
  return built;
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

test('总整合真实 apply：唯一 core 同时服务 capture/mem_query/settings；自动捕获、重复/独立K、全文与列表、隔离、reset、dispose', async (t) => {
  const h = await setup(t);
  assert.equal(h.handlers.filter((item) => item.event === 'session/event').length, 2,
    '真实 apply：RootGuardPool 与 summary capture 各一个 session/event 订阅'
    + '；early 不另订；capture 观察 session/created 与 session/disposed');
  assert.equal(h.handlers.filter((item) => item.event === 'session/created').length, 1,
    'capture 注册了会话创建触达订阅');
  assert.equal(h.handlers.filter((item) => item.event === 'session/disposed').length, 1,
    'capture 注册了会话废弃订阅');
  assert.equal(h.commands.length, 1, '真实 apply 注册自身 /cg 命令（settings 共用 service）');
  assert.ok(h.definitions.has(MEM_QUERY_NAME), '真实 apply 注册 mem_query');

  // 真实 core 重开同一 root：能独立看到生产 capture 经真实 apply 写入的结果。
  const readCore = createSummaryStore({ rootDir: h.summaryRoot });
  const sid = 'session-integration-auto';
  const built = prepareAuto(buildCompaction({
    compactionId: 'integration-auto-1', before: healthyMessages(),
    summary: [{ type: 'text', text: 'INTEGRATION_ALPHA_独立正文_1' }, { type: 'text', text: '第二块 END_ALPHA' }],
    start: 2, end: 11,
  }));
  const session = makeSession(built, sid, h.rootDir);
  emitCycle(h.send, session, built);
  await waitFor(async () => (await readCore.query(sid, { type: '摘要' })).count === 1);
  const list = await readCore.query(sid, { type: '摘要' });
  const firstId = list.entries[0].id;
  assert.match(firstId, /^SUM-/);
  const detail = await readCore.query(sid, { ids: [firstId] });
  assert.equal(detail.entries[0].text, 'INTEGRATION_ALPHA_独立正文_1第二块 END_ALPHA',
    'capture 精确读 summarySeq 后按真实 core 原样写入 blocks');

  // 生产 mem_query：显式摘要列表只返回定位元数据，无正文/片段；ids-only 展开同会话全文，跨会话无。
  const query = h.definitions.get(MEM_QUERY_NAME);
  const exec = { agent: { session } };
  const listResult = await query.execute({ type: '摘要' }, exec);
  assert.equal(listResult.count, 1);
  for (const forbidden of ['text', 'detail', 'blocks']) assert.equal(forbidden in listResult.entries[0], false);
  assert.equal(JSON.stringify(listResult).includes('INTEGRATION_ALPHA'), false, '摘要列表不得泄漏正文');
  assert.equal(JSON.stringify(listResult).includes('END_ALPHA'), false);
  const idsOnly = await query.execute({ ids: [firstId] }, exec);
  assert.equal(idsOnly.count, 1);
  assert.equal(idsOnly.entries[0].text, detail.entries[0].text, '无 type 的仅摘要 ids 由同一 core 读回全文');
  assert.equal(idsOnly.entries[0].detail, detail.entries[0].text);
  const otherSession = makeSession(built, 'session-integration-other', h.rootDir);
  const cross = await query.execute({ type: '摘要', ids: [firstId] }, { agent: { session: otherSession } });
  assert.equal(cross.count, 0, '摘要查询按完整会话 id 隔离，不跨会话');
  assert.deepEqual(cross.entries, []);
  assert.equal((await query.execute({ type: '摘要' }, { agent: { session: otherSession } })).count, 0);

  // 同文不同 K 独立新增一条；同 K 重复完整链不覆盖/不新增；摘要改写也不覆盖已提交的 K。
  const sameTextBuilt = prepareAuto(withSummary(buildCompaction({
    compactionId: 'integration-auto-2', before: healthyMessages(),
    start: 2, end: 11, startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203,
  }), [{ type: 'text', text: detail.entries[0].text }]));
  const sameTextSession = makeSession(sameTextBuilt, sid, h.rootDir);
  emitCycle(h.send, sameTextSession, sameTextBuilt);
  await waitFor(async () => (await readCore.query(sid, { type: '摘要' })).count === 2);
  const dupBuilt = prepareAuto(withSummary(buildCompaction({
    compactionId: 'integration-auto-1', before: healthyMessages(),
    start: 2, end: 11, startSeq: 300, summarySeq: 301, checkpointSeq: 302, endSeq: 303,
  }), [{ type: 'text', text: 'DUPLICATE_SHOULD_NOT_OVERWRITE' }]));
  const dupeSession = makeSession(dupBuilt, sid, h.rootDir);
  emitCycle(h.send, dupeSession, dupBuilt);
  await sleep(30);
  const afterDupe = await readCore.query(sid, { type: '摘要' });
  assert.equal(afterDupe.count, 2, '同 K 已成功写入：重复 chain 不会新增第二条');
  assert.equal((await readCore.query(sid, { ids: [firstId] })).entries[0].text, detail.entries[0].text,
    '重复或改文不覆盖已提交摘要');

  // 用真实 apply 注册的 /cg 命令改保留（同一 service/core），T=1/N=1 立即清掉两条并留下 tombstone 审计。
  const command = h.commands[0];
  const setResult = await command.handler({ rawInput: 'set summary.ttlDays=1 summary.maxCount=1', agent: { session } });
  assert.equal(setResult.kind, 'success', setResult.text);
  const afterSet = await readCore.query(sid, { type: '摘要' });
  assert.equal(afterSet.count, 1, '设置 T/N 立即影响同一摘要 state（N=1 留最新一条）');
  const resetResult = await command.handler({ rawInput: 'set summaryReset', agent: { session } });
  assert.equal(resetResult.kind, 'success', resetResult.text);
  assert.equal((await readCore.query(sid, { type: '摘要' })).count, 1, 'reset 只恢复默认 T/N，不复活已清理条目');
  const stateFile = path.join(summarySessionDir(h.summaryRoot, sid), STATE_FILE_NAME);
  const stateOnDisk = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(stateOnDisk.tombstones.length, 1, 'T/N 清掉的条目留下 tombstone');
  assert.equal(['integration-auto-1', 'integration-auto-2'].includes(stateOnDisk.tombstones[0].cycle), true);
  assert.notEqual(stateOnDisk.tombstones[0].cycle, afterSet.entries[0].cycle,
    '同一 K 的 tombstone 与唯一 live 条目不能并存');
  const rows = await readJsonLines(h.auditFile);
  assert.ok(rows.some((row) => row.event === 'summary-write' && row.sessionId === sid), 'capture 真实写审计在同一根');
  assert.ok(rows.some((row) => row.event === 'summary-cleanup' && row.sessionId === sid), '设置/查询清理审计可见');
  assert.ok(rows.some((row) => row.event === 'summary-retention' && row.sessionId === sid), 'reset/set 真实审计可见');
  assert.equal(rows.some((row) => row.event === 'summary-write' || row.event === 'summary-cleanup'
    || row.event === 'summary-retention') && rows.some((row) =>
    JSON.stringify(row).includes('INTEGRATION_ALPHA_独立正文_1') || JSON.stringify(row).includes('END_ALPHA')),
  false, '摘要审计不含正文/片段');
  assert.equal(session.appendCalls, 0, '零自动回注/append');
  assert.equal((await h.definitions.get(MEM_QUERY_NAME).execute({}, exec)).count, 0,
    '摘要不混入普通列表；普通 memory store 没有自动新增条');

  // dispose 后：已退订的 capture 不再观察迟到事件；新 core 重开也看不到 later cycle。
  for (const dispose of [...h.disposers].reverse()) await dispose();
  const afterDisposeBuilt = prepareAuto(withSummary(buildCompaction({
    compactionId: 'integration-after-dispose', before: healthyMessages(),
    start: 2, end: 11, startSeq: 400, summarySeq: 401, checkpointSeq: 402, endSeq: 403,
  }), [{ type: 'text', text: 'AFTER_DISPOSE_MUST_NOT_WRITE' }]));
  const afterDisposeSession = makeSession(afterDisposeBuilt, sid, h.rootDir);
  h.send(afterDisposeSession, eventOf(afterDisposeBuilt, 'compaction/start'));
  h.send(afterDisposeSession, eventOf(afterDisposeBuilt, 'compaction/summary'));
  h.send(afterDisposeSession, checkpointOf(afterDisposeBuilt));
  h.send(afterDisposeSession, eventOf(afterDisposeBuilt, 'compaction/end'));
  await sleep(30);
  const finalRead = createSummaryStore({ rootDir: h.summaryRoot });
  const finalAll = await finalRead.query(sid, { type: '摘要', limit: 100 });
  assert.equal(finalAll.entries.some((entry) => entry.cycle === 'integration-after-dispose'), false,
    'dispose 后退订，迟到摘要事件不进入 core');
  assert.equal(h.handlers.filter((item) => item.event === 'session/event').length, 0, '完整 cleanup 退掉本实例订阅');
});

const EARLY_BODY = `${FIVE_SECTION_SUMMARY}\nEARLY_INTEGRATION_UNIQUE_BODY`;

/**
 * 真实 apply 的早压宿主夹具。compactNow 只由真实 turn/end → RootGuardPool →
 * early-wiring 调用；测试用 gate 把它的“尚未返回元数据”阶段显式停住。
 */
async function earlyFixture(t, mode) {
  const agents = [];
  let built = null;
  let session = null;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const seen = { calls: 0, source: null, metadataSource: null, agent: null, signalAborted: null };
  const engine = {
    async compactNow(agent, signal, sourceCommandId) {
      seen.calls += 1;
      seen.source = sourceCommandId;
      seen.agent = agent;
      seen.signalAborted = signal?.aborted === true;
      // 宿主在 compactNow 内产出事件；source 由宿主回显到 start/summary/end/checkpoint。
      applyEarlySource(built, sourceCommandId);
      seen.metadataSource = mode === 'mismatch' ? `${sourceCommandId}-wrong` : sourceCommandId;
      const checkpointEvent = checkpointOf(built);
      for (const event of built.events) {
        if (event === checkpointEvent) session.surface.nodes = [...built.postSurface];
        if (event.type === 'compaction/start' || event.type === 'compaction/summary'
          || event === checkpointEvent || event.type === 'compaction/end') {
          session.put(event);
          host.send(session, event);
        }
      }
      await gate;
      if (mode === 'null') return null;
      return {
        compactionId: built.compactionId, startSeq: built.startSeq,
        summarySeq: built.summarySeq, endSeq: built.endSeq,
        sourceCommandId: seen.metadataSource,
      };
    },
  };
  const host = await setup(t, {
    agents, compactionEngine: engine, estimatedTokens: 300_000,
    policyValues: { 'compact.early': true, 'compact.early.armed': true },
  });
  t.after(() => releaseGate());
  built = prepareAuto(buildCompaction({
    compactionId: `integration-early-${mode}`, before: healthyMessages(),
    summary: EARLY_BODY, start: 2, end: 11,
    startSeq: 500, summarySeq: 501, checkpointSeq: 502, endSeq: 503,
  }));
  eventOf(built, 'compaction/start').data.turn = null;
  session = makeSession(built, `session-integration-early-${mode}`, host.rootDir);
  agents.push({ session });
  return { host, built, session, engine, seen, releaseGate, sid: session.id };
}

/** 只发宿主普通事件；真实策略、窗口、tokenMeter 与 guard 决定是否进入早压。 */
function triggerRealEarly(h) {
  const base = { time: Date.now() };
  const putAndSend = (event) => {
    h.session.put(event);
    h.host.send(h.session, event);
  };
  const requestSeq = h.session.seq;
  putAndSend({ ...base, type: 'request/context', seq: requestSeq, data: { contextWindow: 1_000_000 } });
  putAndSend({ ...base, type: 'assistant/message', seq: requestSeq + 1,
    data: { role: 'assistant', usage: { inputTokens: 640_000, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
  putAndSend({ ...base, type: 'turn/end', seq: requestSeq + 2, data: { turn: 21, reason: { kind: 'completed' } } });
}

test('总整合真实 apply 早压成功：真实 turn/end 触发预保护与 compactNow；元数据到达前不写，匹配元数据后同一 capture/core 写入；无根会话不捕获', async (t) => {
  const h = await earlyFixture(t, 'valid');
  triggerRealEarly(h);
  await waitFor(() => h.seen.calls === 1);
  assert.equal(h.seen.agent, h.host.agents[0]);
  assert.equal(h.seen.signalAborted, false);
  assert.equal(typeof h.seen.source, 'string');
  assert.notEqual(h.seen.source, '');
  assert.equal(eventOf(h.built, 'compaction/summary').data.sourceCommandId, h.seen.source);

  // 此时真实 guard 的 preProtect 已提交草稿；compactNow 已收到由它产生的 source key。
  let rows = await readJsonLines(h.host.auditFile);
  assert.ok(rows.some((row) => row.event === 'protection-write' && row.phase === 'early-prewrite'
    && row.cycle === h.seen.source && row.sessionId === h.sid), '预保护草稿真实落盘后才调用引擎');
  assert.equal((await (async () => {
    const core = createSummaryStore({ rootDir: h.host.summaryRoot });
    return core.query(h.sid, { type: '摘要' });
  })()).count, 0, '元数据尚未返回：完整无元数据早压链不得写入');
  rows = await readJsonLines(h.host.auditFile);
  assert.equal(rows.some((row) => row.event === 'summary-write' && row.sessionId === h.sid), false);
  await sleep(20);

  h.releaseGate();
  const readCore = createSummaryStore({ rootDir: h.host.summaryRoot });
  await waitFor(async () => (await readCore.query(h.sid, { type: '摘要' })).count === 1, 1500);
  const saved = await readCore.query(h.sid, { type: '摘要' });
  assert.equal(saved.entries[0].cycle, h.built.compactionId);
  const detail = await readCore.query(h.sid, { ids: [saved.entries[0].id] });
  assert.equal(detail.entries[0].text, EARLY_BODY, '只写真实 summary 事件的原 blocks，未读 completed 的其它字段');
  await waitFor(async () => (await readJsonLines(h.host.auditFile)).some((row) =>
    row.event === 'early-forced' && row.sessionId === h.sid));
  rows = await readJsonLines(h.host.auditFile);
  const forced = rows.find((row) => row.event === 'early-forced' && row.sessionId === h.sid);
  assert.equal(forced.accepted, true);
  assert.equal(forced.cycle, h.seen.source);
  assert.equal(forced.compactionId, h.built.compactionId);
  assert.equal(forced.compaction, 'committed', '真实 guard 在新报告就绪后才写 committed，不是旧报告/null 兜底');
  const written = rows.find((row) => row.event === 'summary-write' && row.sessionId === h.sid);
  assert.equal(written.trigger, 'early');
  assert.equal(written.cycle, h.built.compactionId);
  assert.equal(rows.some((row) => Object.values(row).some((value) =>
    typeof value === 'string' && value.includes('EARLY_INTEGRATION_UNIQUE_BODY'))), false, '审计不泄漏摘要正文');

  // 无 cwd（真实 scope 无法归属根）的完整合法 auto 链不通过真实 scope 门。
  const outsideBuilt = prepareAuto(withSummary(buildCompaction({
    compactionId: 'integration-outside', before: healthyMessages(), start: 2, end: 11,
    startSeq: 600, summarySeq: 601, checkpointSeq: 602, endSeq: 603,
  }), [{ type: 'text', text: 'OUTSIDE_SCOPE_NO_WRITE' }]));
  const outside = makeSession(outsideBuilt, 'session-integration-no-root', '');
  emitCycle(h.host.send, outside, outsideBuilt);
  await sleep(40);
  assert.equal((await readCore.query('session-integration-no-root', { type: '摘要' })).count, 0,
    '无根会话即使有完整合法链也不能被捕获');
  assert.equal((await readCore.query(h.sid, { type: '摘要' })).count, 1, '无根事件不污染已纳管会话的摘要');
});

test('总整合真实 apply 早压负例：compactNow 返回 null 或完成元数据 source 错误不写入同一 capture；早压自身 accepted 不变', async (t) => {
  for (const mode of ['null', 'mismatch']) {
    const h = await earlyFixture(t, mode);
    triggerRealEarly(h);
    await waitFor(() => h.seen.calls === 1);
    assert.equal(typeof h.seen.source, 'string');
    h.releaseGate();
    await waitFor(async () => (await readJsonLines(h.host.auditFile)).some((row) =>
      row.event === 'early-forced' && row.sessionId === h.sid));
    const rows = await readJsonLines(h.host.auditFile);
    const forced = rows.find((row) => row.event === 'early-forced' && row.sessionId === h.sid);
    assert.equal(forced.accepted, true, `${mode}: early-wiring 仍按原 accepted 语义，不因 capture 拒收变失败`);
    assert.equal(forced.cycle, h.seen.source);
    assert.equal(forced.compaction, 'committed', `${mode}: guard 报告仍走真实正常收尾，拒绝仅来自 capture 的元数据校验`);
    await sleep(40);
    const readCore = createSummaryStore({ rootDir: h.host.summaryRoot });
    assert.equal((await readCore.query(h.sid, { type: '摘要' })).count, 0,
      `${mode}: 没有可匹配的早压回执，不应写摘要`);
    assert.equal(rows.some((row) => (row.event === 'summary-write' || row.event === 'summary-write-failed')
      && row.sessionId === h.sid), false, `${mode}: capture 不应把未授权链当作已写或 core 写失败`);
  }
});
