/**
 * P2 回归：项目归属过滤 + captureTitle 隐私开关。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { buildProtectionItems } from '../src/compress/protection-memory.js';
import { apply, inject, resolveConfig } from '../src/index.js';
import { MemoryStore } from '../src/memory/store.js';
import { resolveScope } from '../src/scope.js';
import { MEM_QUERY_NAME, MEM_WRITE_NAME } from '../src/tools/mem-tools.js';
import { buildProtectionSnapshotFixture } from './p2-helpers.mjs';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

function makeCtx() {
  const handlers = [];
  const logs = [];
  return {
    handlers,
    logs,
    get: (name) => (name === 'compaction' ? new BasicCompactionEngine() : undefined),
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    on(event, handler) { handlers.push({ event, handler }); return () => {}; },
  };
}

async function withStore(fn) {
  const rootDir = await tempDir();
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    await fn(store, rootDir);
  } finally {
    await store.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

const projectRoot = path.resolve('D:\\work\\demo');

/** 1.0 #1：与生产同一份归域判定（index 注入 resolveScope）。 */
const scopeResolver = (session) => resolveScope({
  root: projectRoot,
  cwd: session?.header?.cwd ?? session?.cwd ?? '',
});

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function readAudit(rootDir) {
  try {
    const text = await fs.readFile(path.join(rootDir, 'audit.jsonl'), 'utf8');
    return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function sessionWithCwd(cwd, id = 'session-p2') {
  return { id, header: { id, cwd }, surface: { nodes: [1, 2] }, eventAt: () => undefined, append: () => ({ seq: 99 }) };
}

test('P1：别的 cwd 的会话 = unmanaged-root，零审计、零记忆、零 cost', async () => {
  await withStore(async (store, rootDir) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({
      ctx,
      hostVersion: '0.2.1-rc.3',
      store,
      logger: ctx.logger,
      projectRoot,
      onlyProject: true,
      resolveScope: scopeResolver,
    });
    guard.start();
    const foreign = sessionWithCwd('D:\\work\\other-project');
    ctx.handlers[0].handler(foreign, { type: 'compaction/start', seq: 1, data: { compactionId: 'cmp-unmanaged' } });
    ctx.handlers[0].handler(foreign, { type: 'compaction/end', seq: 2, data: { compactionId: 'cmp-unmanaged' } });
    await flushMicrotasks();
    const status = guard.status;
    assert.equal(status.stats.starts, 0);
    assert.equal(status.stats.protectionWrites, 0);
    assert.equal(status.scope.unmanagedEvents, 2);
    assert.equal(store.protectionPending, 0);
    assert.equal(store.allEntries().length, 0, 'unmanaged 会话不得写本地记忆条目');
    const rows = await readAudit(rootDir);
    assert.equal(rows.length, 0, 'P1：unmanaged 不写任何 per-root 审计（含 cost）');
    assert.ok(ctx.logs.some(([level, message]) => level === 'warn' && message.includes('not governing session')));
    guard.stop();
  });
});

test('P1：同根会话照常处理；cwd 未知 = no-project-root（不计数进入主路径）', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({
      ctx,
      hostVersion: '0.2.1-rc.3',
      store,
      logger: ctx.logger,
      projectRoot,
      onlyProject: true,
      resolveScope: scopeResolver,
    });
    guard.start();
    const own = sessionWithCwd(projectRoot.toUpperCase(), 'session-own');
    ctx.handlers[0].handler(own, { type: 'compaction/start', seq: 1, data: { compactionId: 'cmp-own' } });
    assert.equal(guard.status.stats.starts, 1);

    const unknown = { id: 'session-unknown', surface: { nodes: [] }, eventAt: () => undefined, append: () => ({ seq: 1 }) };
    ctx.handlers[0].handler(unknown, { type: 'compaction/start', seq: 2, data: { compactionId: 'cmp-unknown' } });
    assert.equal(guard.status.stats.starts, 1, '空 cwd fail-closed，不得进入观测主路径');
    assert.equal(guard.status.scope.noRootEvents, 1);
    guard.stop();
  });
});

test('P1：onlyProject 已弃用——true/false 下 unmanaged 都不记账', async () => {
  await withStore(async (store, rootDir) => {
    for (const onlyProject of [true, false]) {
      const ctx = makeCtx();
      const guard = new CompressionGuard({
        ctx,
        hostVersion: '0.2.1-rc.3',
        store,
        logger: ctx.logger,
        projectRoot,
        onlyProject,
        resolveScope: scopeResolver,
      });
      guard.start();
      const foreign = sessionWithCwd('D:\\work\\other', `session-op-${onlyProject}`);
      ctx.handlers[0].handler(foreign, {
        type: 'compaction/start', seq: 1, data: { compactionId: `cmp-op-${onlyProject}` },
      });
      ctx.handlers[0].handler(foreign, {
        type: 'compaction/end', seq: 2, data: { compactionId: `cmp-op-${onlyProject}` },
      });
      await flushMicrotasks();
      assert.equal(guard.status.stats.starts, 0, `onlyProject=${onlyProject}：unmanaged 不得进入保护/观测`);
      assert.equal(guard.status.scope.unmanagedEvents, 2);
      guard.stop();
    }
    assert.equal(store.protectionPending, 0);
    assert.equal(store.allEntries().length, 0);
    assert.equal((await readAudit(rootDir)).length, 0);
  });
});

test('P2-2：captureTitle=false 只存通用标签与指针，不存首行', () => {
  const snapshot = buildProtectionSnapshotFixture();
  const captured = buildProtectionItems(snapshot, { sessionId: 'session-p2', cycleKey: 'c1' });
  assert.ok(captured.items.some((item) => item.title.includes('敏感首行')), '默认应保留首行');
  const off = buildProtectionItems(snapshot, { sessionId: 'session-p2', cycleKey: 'c1', captureTitle: false });
  for (const item of off.items) {
    assert.equal(item.title.includes('敏感首行'), false, `captureTitle=false 仍泄漏标题：${item.title}`);
  }
  assert.ok(off.items.some((item) => item.title === '最新用户消息'));
  assert.ok(off.items.every((item) => typeof item.source === 'string' && item.source.startsWith('session:session-p2#')));
  assert.equal(off.items.length, captured.items.length, '条目数量不应因隐私开关变化');
});

test('P2-2：默认 captureTitle 开启；配置非法布尔直接拒绝', () => {
  assert.equal(resolveConfig({}).captureTitle, true);
  assert.equal(resolveConfig({}).onlyProject, true);
  assert.equal(resolveConfig({ captureTitle: false }).captureTitle, false);
  assert.throws(() => resolveConfig({ captureTitle: 'yes' }), /captureTitle must be a boolean/);
  assert.throws(() => resolveConfig({ onlyProject: 1 }), /onlyProject must be a boolean/);
});

test('SPEC-05：commands 不再是硬 inject；缺命令服务仍 apply，只跳过 /cg status', async () => {
  assert.deepEqual(inject, ['tools']);
  const rootDir = await tempDir();
  const registered = [];
  const warnings = [];
  const disposers = [];
  const ctx = {
    tools: { register: (definition) => registered.push(definition.name) },
    logger: { info: () => {}, warn: (...args) => warnings.push(args.join(' ')) },
    get: () => undefined, // 没有 commands 服务
    effect: (callback) => { disposers.push(callback()); },
  };
  try {
    await apply(ctx, { projectRoot: rootDir, project: 'test-project', compression: { enabled: false } });
    assert.deepEqual(registered, [MEM_WRITE_NAME, MEM_QUERY_NAME]);
    assert.ok(warnings.some((warning) => warning.includes('/cg status was not registered')));
  } finally {
    for (const dispose of disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test('P3-1：commands 晚挂载时 /cg status 重试一次后注册成功', async () => {
  const rootDir = await tempDir();
  const warnings = [];
  const disposers = [];
  const registeredCommands = [];
  let injectCallback = null;
  let commandsService = null;
  const ctx = {
    tools: { register: () => {} },
    logger: { info: () => {}, warn: (...args) => warnings.push(args.join(' ')) },
    get(name) { return name === 'commands' ? commandsService : undefined; },
    effect: (callback) => { disposers.push(callback()); },
    inject(deps, callback) {
      injectCallback = { deps, callback };
      return () => {};
    },
  };
  try {
    await apply(ctx, { projectRoot: rootDir, project: 'test-project', compression: { enabled: false } });
    assert.ok(warnings.some((warning) => warning.includes('/cg status was not registered')));
    assert.deepEqual(injectCallback.deps, ['commands']);
    assert.equal(registeredCommands.length, 0, 'commands 未挂载前不应注册');

    commandsService = { register: (definition) => { registeredCommands.push(definition.name); } };
    injectCallback.callback();
    assert.deepEqual(registeredCommands, ['cg'], '晚挂载后应注册 cg 命令');
  } finally {
    for (const dispose of disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test('1.1.2 废弃配置兼容：旧键仍接受且无行为效果，真实 profile 下新安全证据照常提交、零自动回注', async () => {
  // schema/归一化仍接受这两个旧键（不破坏既有 profile）；它们不再传给 guard、不影响行为。
  assert.equal(resolveConfig({}).reinjection.maxFailures, 3);
  assert.equal(resolveConfig({ reinjection: { maxFailures: 2 } }).reinjection.maxFailures, 2);
  assert.equal(resolveConfig({ protection: { rebuild: { enabled: false } } }).protection.rebuild.enabled, false);
  assert.doesNotThrow(() => resolveConfig({ reinjection: { maxFailures: 0 }, protection: { rebuild: { enabled: false } } }));
  assert.throws(() => resolveConfig({ reinjection: { maxFailures: 'x' } }), /maxFailures/);

  const rootDir = await tempDir();
  const profileDir = await tempDir();
  const handlers = [];
  const disposers = [];
  const ctx = {
    tools: { register: () => {} },
    logger: { info: () => {}, warn: () => {} },
    get: (name) => name === 'profileContext'
      ? { name: 't7-p2-profile', dir: profileDir, home: path.join(profileDir, 'home') }
      : (name === 'sessionProjections'
        ? { getProjections: () => ({ values: { subagent: null }, meta: {} }) }
        : undefined),
    on: (event, handler) => { handlers.push({ event, handler }); return () => {}; },
    effect: (callback) => { disposers.push(callback()); },
  };
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
      // 形如现网旧 profile：两键都在，必须可加载但不产生任何回注/rebuild/停写效果。
      reinjection: { maxFailures: 2 },
      protection: { rebuild: { enabled: false } },
    });
    // 真实宿主把 session/event 广播给所有订阅者；root guard 与摘要捕获各自订阅。
    const sessionHandlers = handlers.filter((item) => item.event === 'session/event');
    assert.equal(sessionHandlers.length, 2);
    const handler = (session, event) => {
      for (const item of [...sessionHandlers]) item.handler(session, event);
    };
    const built = buildCompaction({ compactionId: 'cmp-cfg', before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const bySeq = new Map(built.events.map((event) => [event.seq, event]));
    let appendCalls = 0;
    const session = {
      id: 'session-cfg',
      cwd: rootDir,
      header: { id: 'session-cfg', cwd: rootDir },
      surface: { nodes: [...built.session.surface.nodes] },
      eventAt: (seq) => bySeq.get(seq),
      append: () => { appendCalls += 1; throw new Error('append must not be called by auto-reinjection'); },
    };
    handler(session, built.events.find((event) => event.type === 'compaction/start'));
    handler(session, built.events.find((event) => event.type === 'compaction/summary'));
    handler(session, built.events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint'));
    session.surface.nodes = [...built.postSurface];
    handler(session, built.events.find((event) => event.type === 'compaction/end'));
    const auditPath = path.join(rootDir, 'memory', 'governance', 'audit.jsonl');
    const deadline = Date.now() + 2000;
    let audit = [];
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      audit = (await fs.readFile(auditPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      if (audit.some((entry) => entry.event === 'compaction-cost')) break;
    }
    assert.equal(appendCalls, 0, '废弃配置不得恢复回注/重建 append');
    const write = audit.find((entry) => entry.event === 'protection-write');
    assert.ok(write?.source === 'protection-evidence' && write.phase === 'pre-summary',
      '新安全证据写入照常（废弃键无停写效果）');
    assert.ok(write.ids.length >= 1, '真实周期提交非空证据清单');
    assert.equal(audit.some((entry) => entry.event === 'protection-materialized'), false, '旧普通库物化不再发生');
    const stateDir = path.join(profileDir, 'home', 'context-governance');
    const roots = (await fs.readdir(path.join(stateDir, 'protection-evidence'))).filter((name) => name.startsWith('t7-p2-profile-'));
    assert.equal(roots.length, 1, '按 profile + rootId 落独立安全域，不在普通记忆根内');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(stateDir, 'protection-evidence', roots[0]) });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.coverage.materializedIds, write.ids);
    assert.equal(audit.some((entry) => entry.event === 'protection-write-failed'
      || entry.event === 'protection-evidence-coverage-unavailable'), false, '配置兼容不得让新证据写/读失败');
    assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);
    assert.equal(audit.some((entry) => /^surface-rebuild/.test(entry.event)), false);
    assert.equal(audit.some((entry) => entry.event === 'protection-write-skipped'), false);
  } finally {
    for (const dispose of disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});
