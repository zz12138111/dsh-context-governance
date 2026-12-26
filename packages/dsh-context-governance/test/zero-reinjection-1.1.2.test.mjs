/**
 * 1.1.2 验收核心（FR-001/002/004/011）：
 * 取消压缩后的 gov 自动回注（不分 user/非 user、落盘/请求时均无）；G7：既有新会话首步 memoryHeader 保留、不属压缩回注，本测试不触碰它。
 * 报告就绪不再依赖回注 finally；受保护 MEM 写入/记录与 mem_* 主动查询保留（G3：materialized pass 仅表保护记录已物化，不表上下文无损）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import { openSessionMemory } from '../src/memory/session-store.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME, createMemoryTools, registerMemoryTools } from '../src/tools/mem-tools.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages, skillCatalog } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const exec = { agent: { session: { id: 'session-zero-reinject' } } };

function makeCtx() {
  const handlers = [];
  return {
    handlers,
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    on(name, handler) { handlers.push({ event: name, handler }); return () => {}; },
  };
}

function eventOf(built, type) { return built.events.find((item) => item.type === type); }
function checkpointOf(built) {
  return built.events.find((item) => item.type === 'user/message' && item.data.source?.kind === 'compact-checkpoint');
}

function liveSession(built) {
  const bySeq = new Map(built.events.map((item) => [item.seq, item]));
  const appended = [];
  let appendCalls = 0;
  let nextSeq = 9000;
  return {
    id: 'session-zero-reinject',
    appended,
    get appendCalls() { return appendCalls; },
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    append(type, data, opts) {
      appendCalls += 1;
      const item = { seq: nextSeq++, type, data, time: Date.now(), ...opts };
      bySeq.set(item.seq, item);
      if (opts?.surfaceOp === 'append') this.surface.nodes.push(item.seq);
      appended.push(item);
      return item;
    },
  };
}

function emitThroughEnd(ctx, session, built) {
  const handler = ctx.handlers[0].handler;
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  handler(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  handler(session, eventOf(built, 'compaction/end'));
}

test('FR-001/002/004/011：完整周期零自动回注（append 调用 0/消息 0/请求注入通道不新增），报告就绪仍到达，记忆与 mem_query 保留', async () => {
  const rootDir = await tempDir('cg-zero-');
  const homeDir = await tempDir('cg-zero-home-');
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    // 种子（根 MemoryStore 的 active/proposed 条目）用裸根库工具准备；生产默认会话模式下 mem_write 会拒绝写根（POINTER_ONLY），
    // 真正被测的是下面 registerMemoryTools + resolveSessionMemory + resolveStore 的生产注册形态与非空 session exec。
    const bareTools = createMemoryTools(store);
    const bareWrite = bareTools[MEM_WRITE_NAME].definition;
    let activeSeed = await bareWrite.execute({
      op: 'create', type: 'fact', title: '零回注后仍可主动查的 active 记忆', detail: 'active seed detail', writer: 'user',
    }, exec);
    if (activeSeed.status !== 'active') {
      activeSeed = await bareWrite.execute({ op: 'confirm', id: activeSeed.id }, exec);
    }
    assert.equal(activeSeed.status, 'active');
    const proposedSeed = await bareWrite.execute({
      op: 'create', type: 'fact', title: '零回注后仍保留的 proposed 记忆', detail: 'proposed seed detail', writer: 'model', confidence: 0.8,
    }, exec);
    assert.equal(proposedSeed.status, 'proposed');
    const pointerStore = openSessionMemory({ home: homeDir, sessionId: exec.agent.session.id, audit: () => {}, legacyBase: null });
    assert.equal(pointerStore.count(), 0, '生产默认会话指针库初始为空（保护条不在其中）');
    const registered = new Map();
    const registration = registerMemoryTools({ tools: { register(definition) { registered.set(definition.name, definition); } } }, null, {
      resolveStore: () => ({ ok: true, store }),
      legacyReadOnly: true,
      resolveSessionMemory: (current) => {
        const sid = current?.agent?.session?.id ?? null;
        if (typeof sid !== 'string' || sid === '') return null;
        return openSessionMemory({ home: homeDir, sessionId: sid, audit: () => {}, legacyBase: null });
      },
    });
    assert.deepEqual(registration.registered.slice().sort(), [MEM_QUERY_NAME, MEM_WRITE_NAME].sort());
    assert.deepEqual(registration.failures, []);
    const write = registered.get(MEM_WRITE_NAME);
    const query = registered.get(MEM_QUERY_NAME);
    assert.equal(write.name, MEM_WRITE_NAME);
    assert.equal(query.name, MEM_QUERY_NAME);
    await assert.rejects(write.execute({ op: 'create', type: 'fact', title: 'x', detail: 'y' }, exec), /POINTER_ONLY/);

    const ctx = makeCtx();
    const guard = new CompressionGuard({
      resolveScope: () => ({ mode: 'single-root', root: 'D:/work/zero', cwd: '', governed: true, skipReason: null, unattributed: false }),
      ctx, store, hostVersion: '0.3.0-rc.3', rootId: 'root-zero', projectRoot: 'D:/work/zero', logger: ctx.logger,
      // 旧 profile 可能仍带这两键；应为无效果且不报错（另见 t7-p2 的 apply 旧配置回归）。
      reinjection: { maxFailures: 3 }, rebuildEnabled: false,
    });
    guard.start();
    try {
      const readyReports = [];
      const off = guard.onReportReady((report) => readyReports.push(report));
      const waiting = guard.waitForReport({ sessionId: 'session-zero-reinject', timeoutMs: 1000 });
      const messages = healthyMessages();
      const built = buildCompaction({
        compactionId: 'cmp-zero', before: [messages[0], messages[1], skillCatalog(2, 'skill catalog'), ...messages.slice(3)],
        summary: FIVE_SECTION_SUMMARY, start: 2, end: 11, manual: true,
      });
      const session = liveSession(built);
      // G4：先计数并保留原记录行为，再抛；即使 runtime 外层 catch 吞掉异常，appendAttempts/appendCalls 也会抓到调用。
      let appendAttempts = 0;
      const recordingAppend = session.append.bind(session);
      session.append = (...args) => {
        appendAttempts += 1;
        recordingAppend(...args);
        throw new Error('append must not be called: 1.1.2 zero auto-reinjection');
      };
      emitThroughEnd(ctx, session, built);
      const result = await waiting;
      off();
      assert.equal(result.ok, true, '报告就绪必须独立于回注 finally 到达 waitForReport');
      assert.equal(result.reason, 'none');
      assert.ok(result.waitedMs < 1000);
      assert.ok(result.report !== null && result.report.compactionId === 'cmp-zero');
      assert.equal('reinjected' in result.report, false);
      assert.ok(readyReports.some((report) => report.compactionId === 'cmp-zero'), 'onReportReady 收到同一份就绪报告');

      await guard.flush();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(appendAttempts, 0, 'guard 不得尝试调用 session.append（先计数再抛，防止外层吞错造成假绿）');
      assert.equal(session.appendCalls, 0);
      assert.equal(session.appended.length, 0, 'guard 压缩路径不得 append 任何回注/系统/开发者消息（既有 memoryHeader 不在该路径）');
      assert.equal(guard.status.lastReport?.ok, true);
      assert.equal('reinjected' in guard.status.lastReport, false);
      assert.equal('reinjections' in guard.status.stats, false);
      assert.equal('reinjectionFailureStreak' in guard.status.protection, false);

      const auditPath = path.join(store.rootDir, 'audit.jsonl');
      guard.stop();
      const audit = (await fs.readFile(auditPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      // R-03 版本化：保护仍在本周期写盘，但落到独立安全域；旧 protection-materialized
      // （把普通保护条从 journal 物化进 MemoryStore）已废止，不再作为可观察阶段。
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.ok(write, '本周期安全证据写入仍发生');
      assert.equal(write.source, 'protection-evidence');
      assert.equal(write.phase, 'pre-summary');
      assert.equal(write.compactionId, 'cmp-zero');
      assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
      assert.ok(write.ids.length >= 3 && write.ids.every((id) => /^psev_[0-9a-f]{32}$/.test(id)));
      const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
      const committed = await evidence.coverageFor({ sessionId: 'session-zero-reinject', compactionId: 'cmp-zero' });
      assert.equal(committed.ok, true, '本周期凭证可按完整 session/cycle 读回后校验');
      assert.deepEqual(committed.coverage.materializedIds, write.ids);
      assert.equal(committed.coverage.entries.length, 3);
      assert.equal(committed.coverage.entries.every((entry) => entry.deduped === false), true);
      assert.equal(audit.some((entry) => entry.event === 'protection-materialized'), false, '旧普通库物化不得再发生');
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false, '无任何 reinjection* 审计/事件');
      assert.equal(audit.some((entry) => /^surface-rebuild/.test(entry.event)), false, '无旧 surface-rebuild 事件');
      const cost = audit.find((entry) => entry.event === 'compaction-cost');
      assert.ok(cost, '成本仍记账');
      assert.equal(cost.tokensInjected, 0);
      assert.equal(cost.injectedEntries, 0);
      assert.equal(cost.governanceCostSource, 'unknown');
      assert.equal(cost.estimateMethod, 'none');

      // G1：生产默认指针库优先 + 根库只读按 ID 合并。带非空 session id 的真实注册工具
      // 仍能查到根 active/proposed 种子；它们不是保护凭证，安全证据也不能走 mem_query。
      assert.equal(pointerStore.count(), 0, '本周期不向会话指针库写保护条（新旧保护都不写指针库）');
      const listing = await query.execute({}, exec);
      assert.equal(listing.count, 0, '无 ids 的 listing 仍只读会话指针库（C38 指针优先语义保留）');
      const activeAfter = await query.execute({ ids: [activeSeed.id] }, exec);
      assert.equal(activeAfter.count, 1);
      assert.equal(activeAfter.entries[0].status, 'active');
      assert.equal(activeAfter.entries[0].detail, 'active seed detail');
      const proposedAfter = await query.execute({ ids: [proposedSeed.id] }, exec);
      assert.equal(proposedAfter.count, 1);
      assert.equal(proposedAfter.entries[0].status, 'proposed');
      assert.equal(proposedAfter.entries[0].detail, 'proposed seed detail');
      assert.equal(store.allEntries().length, 2, '普通根库只有预置 active/proposed，两条保护存量不增不减');
      assert.deepEqual(store.allEntries().map((entry) => entry.id).sort(), [activeSeed.id, proposedSeed.id].sort());
      for (const id of write.ids) {
        assert.equal(store.get(id), null, `安全证据 ${id} 不是普通记忆条`);
      }
      const queried = await query.execute({ ids: write.ids.slice(0, 20) }, exec);
      assert.equal(queried.count, 0, '生产默认 mem_query 不把专用安全证据伪装成可读普通 MEM（显式 none）');
      assert.equal(store.protectionPending, 0, '新流程不落旧保护 journal');
    } finally {
      guard.stop();
    }
  } finally {
    await store.close();
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }
});

test('FR-002 静态机检：src 无回注执行符号、compress 路径无 session.append、无替代通道注册', () => {
  const runtime = readFileSync(new URL('../src/compress/runtime.js', import.meta.url), 'utf8');
  const protection = readFileSync(new URL('../src/compress/protection.js', import.meta.url), 'utf8');
  const earlyWiring = readFileSync(new URL('../src/compress/early-wiring.js', import.meta.url), 'utf8');
  const status = readFileSync(new URL('../src/commands/cg-status.js', import.meta.url), 'utf8');
  for (const forbidden of ['#injectPointers', '#scheduleReinjection', '#lastInjection', 'REINJECTION_SOURCE_KIND', 'reinjectionFailureStreak', 'reinjectionSuspended', '#noteReinjectionFailure', '#noteReinjectionRecovered']) {
    assert.equal(runtime.includes(forbidden), false, `runtime.js 不应再有 ${forbidden}`);
  }
  assert.doesNotMatch(runtime, /session\.append\s*\(/, 'runtime 不再 append 任何回注/重建消息');
  assert.doesNotMatch(protection, /session\.append\s*\(/, 'protection 不再重建原话副本');
  assert.doesNotMatch(protection, /rebuildMessage|rebuildProtectionSurface|form:\s*'surface-rebuild'/);
  assert.equal(earlyWiring.includes('reinjected'), false, 'early 审计不再写 reinjected');
  assert.equal(status.includes('last-reinjection'), false, 'status 不再展示回注');
  for (const [name, source] of [['runtime', runtime], ['protection', protection]]) {
    for (const channel of ['systemPrompt.section', 'systemPrompt.context', "'llm/stream'", '"llm/stream"']) {
      assert.equal(source.includes(channel), false, `${name} 不应注册替代注入通道 ${channel}`);
    }
  }
});

test('FR-003 静态机检：源码不再用 rebuildEnabled/protection.rebuild 控制行为，旧脏配置仍接受于配置层（行为回归见 t7-p2/t4）', () => {
  const runtime = readFileSync(new URL('../src/compress/runtime.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.equal(/#rebuildEnabled|rebuildEnabled\s*:/.test(runtime), false);
  assert.equal(/rebuildEnabled\s*:\s*config/.test(index), false);
  assert.equal(/rebuildProtectionSurface/.test(runtime), false);
  // protection.rebuild.enabled 仅作为已废弃兼容键存在（文档/测试可提），不再参与运行逻辑。
  assert.ok(index.includes('已废弃（1.1.2 起无效果）') || index.includes('已废弃'));
});

test('FR-010 L547 诊断：artifact 分支失败时落盘固定 detail，可按子原因定位（不写消息正文）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-l547-'));
  const file = path.join(dir, 'governance.log');
  const ctx = makeCtx();
  const guard = new CompressionGuard({
    resolveScope: () => ({ mode: 'single-root', root: 'D:/work/l547', cwd: '', governed: true, skipReason: null, unattributed: false }),
    ctx, hostVersion: '0.3.0-rc.3', diagnosticsLogFile: file,
  });
  guard.start();
  try {
    const messages = healthyMessages();
    const built = buildCompaction({ before: messages, summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    // 模拟 L547 高置信形态：start 来迟时 surface 已被本次压缩替换，旧 shadowed 节点不在捕获的 snapshot。
    session.surface.nodes = [...built.postSurface];
    ctx.handlers[0].handler(session, eventOf(built, 'compaction/start'));
    ctx.handlers[0].handler(session, eventOf(built, 'compaction/summary'));
    ctx.handlers[0].handler(session, checkpointOf(built));
    ctx.handlers[0].handler(session, eventOf(built, 'compaction/end'));
    await guard.flush().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    const line = text.split('\n').find((item) => item.includes('compaction protection failed'));
    assert.ok(line, 'diagnostics 必须有保护失败行');
    assert.match(line, /artifact: (shadowed seqs are not on the captured surface|summary carries no shadowed|missing compaction\/summary|missing compact-checkpoint|checkpoint is absent)/);
    assert.match(line, /artifact: /, '必须落盘 artifact 子原因（定位五分支之一）');
    assert.equal(line.includes('最新一条用户消息'), false, '不得写消息正文');
    assert.equal(line.includes('继续。'), false);
  } finally {
    guard.stop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
