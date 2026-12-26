import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { apply, resolveConfig } from '../src/index.js';
import { PLUGIN_VERSION } from '../src/diagnostics.js';
import { FIVE_SECTION_SUMMARY, FREE_FORM_SUMMARY, assistantText, buildCompaction, healthyMessages, systemPrompt, userMessage } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const versionText = PLUGIN_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

function makeCtx(compaction, { withOn = true, laxCompaction = undefined, laxThrows = false } = {}) {
  const handlers = [];
  const disposers = [];
  const registered = [];
  const warnings = [];
  const ctx = {
    tools: { register: (definition) => registered.push(definition.name) },
    logger: {
      info: () => {},
      warn: (...args) => warnings.push(args.join(' ')),
      error: () => {},
    },
    effect: (callback, _label) => { disposers.push(callback()); },
    handlers,
    registered,
    disposers,
    warnings,
  };
  if (withOn) {
    ctx.on = (event, handler) => {
      handlers.push({ event, handler });
      return () => {};
    };
  }
  // 1.1.1 R3：支持“strict 不可见 / lax 可见”的两段探测，用于覆盖 provider-scope-invisible。
  ctx.get = (name, strict) => {
    if (name !== 'compaction') return undefined;
    if (strict === false) {
      if (laxThrows) throw new Error('strict=false unsupported');
      return laxCompaction === undefined ? compaction : laxCompaction;
    }
    return compaction;
  };
  return ctx;
}

/** 宿主一个 session/event 会广播给每个订阅者；capture 与 RootGuardPool 各一份订阅。 */
function emitSessionEvent(ctx, session, event) {
  for (const item of [...ctx.handlers]) {
    if (item.event === 'session/event') item.handler(session, event);
  }
}

/** Poll audit to completion event instead of relying on a fixed wall-clock sleep. */
async function waitForAuditEvent(auditFile, eventName, { timeoutMs = 5000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let events = [];
  for (;;) {
    try {
      const text = await fs.readFile(auditFile, 'utf8');
      events = text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      if (events.some((entry) => entry.event === eventName)) return events;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for audit event ${eventName}; saw=${events.map((entry) => entry.event).join(',') || '(none)'}`);
}

test('apply：注册工具 + 挂上压缩观察器 + dispose 释放记忆锁', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
    });
    assert.deepEqual(ctx.registered, ['mem_write', 'mem_query']);
    assert.equal(ctx.handlers.filter((item) => item.event === 'session/event').length, 2,
      'RootGuardPool 一份 guard/early 订阅 + summary capture 自有一份；不能更多');

    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/start'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/summary'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    built.session.surface.nodes = built.postSurface;
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/end'));
    assert.equal(ctx.warnings.some((warning) => warning.includes('protection failed')), false);

    for (const dispose of ctx.disposers) await dispose();
    assert.equal(
      await fs.stat(path.join(rootDir, 'memory', 'governance', '.writer.json')).then(() => true, () => false),
      false,
    );
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('0.1.13：batch 只有关键字、没有数字比例 → skip 且写 protection-skip 审计', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
    });
    const before = [
      systemPrompt(0),
      userMessage(1, '继续。'),
      userMessage(2, '批次进度：等用户确认。'),
      assistantText(3, '好。'),
      userMessage(4, '最后一条用户消息：继续。'),
    ];
    const built = buildCompaction({ before, summary: FREE_FORM_SUMMARY, start: 1, end: 3 });
    built.session.header = { id: 'session-t3-fixture', cwd: rootDir };
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/start'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/summary'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    built.session.surface.nodes = built.postSurface;
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/end'));

    const auditFile = path.join(rootDir, 'memory', 'governance', 'audit.jsonl');
    const lines = await waitForAuditEvent(auditFile, 'protection-skip');
    const skip = lines.find((entry) => entry.event === 'protection-skip');
    assert.ok(skip, 'protection-skip 审计缺失');
    assert.equal(skip.reason, 'no-ratio-in-user-messages');
    assert.ok(skip.names.includes('batch-list'));
    assert.equal(ctx.warnings.some((warning) => warning.includes('protection failed')), false);
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    // 收尾 microtask 可能仍在写审计，重试删除以免 ENOTEMPTY 干扰断言。
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('0.1.14：无批次语义的比例 → protection-skip(no-batch-semantics)，不写 manual-compaction-loss', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
    });
    const before = [
      systemPrompt(0),
      userMessage(1, '继续。'),
      assistantText(2, '已收口：0 阻断 / 0 P2 / 6 P3，未 push。'),
      assistantText(3, '好。'),
      userMessage(4, '最后一条用户消息：继续。'),
    ];
    const built = buildCompaction({ before, summary: FREE_FORM_SUMMARY, start: 1, end: 3, manual: true });
    built.session.header = { id: 'session-t3-fixture', cwd: rootDir };
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/start'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/summary'));
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint'));
    built.session.surface.nodes = built.postSurface;
    emitSessionEvent(ctx, built.session, built.events.find((item) => item.type === 'compaction/end'));

    const auditFile = path.join(rootDir, 'memory', 'governance', 'audit.jsonl');
    const lines = await waitForAuditEvent(auditFile, 'protection-skip');
    assert.equal(lines.some((entry) => entry.event === 'manual-compaction-loss'), false, 'skip 不得升级为旧 loss 事件');
    assert.equal(lines.some((entry) => entry.event === 'compaction-loss'), false, 'skip 不得升级为 compaction-loss');
    const skip = lines.find((entry) => entry.event === 'protection-skip');
    assert.ok(skip, 'protection-skip 审计缺失');
    assert.equal(skip.reason, 'no-batch-semantics');
    assert.equal(skip.manual, true);
    assert.ok(skip.names.includes('batch-list'));
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('apply：compression.enabled=false 时不挂观察器', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: false, hostVersion: '', backendVersion: '' },
    });
    assert.equal(ctx.handlers.filter((item) => item.event === 'session/event').length, 1,
      'compression disabled 不挂 guard/early；只留 summary capture 的摘要观察（压缩关闭也能由宿主摘要事件生成摘要）');
    assert.deepEqual(ctx.registered, ['mem_write', 'mem_query']);
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('apply：没有 ctx.on 时只告警，不影响工具与记忆库', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(null, { withOn: false });
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
    });
    assert.deepEqual(ctx.registered, ['mem_write', 'mem_query']);
    assert.ok(ctx.warnings.some((warning) => warning.includes('ctx.on is unavailable')));
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('配置：compression 字段非法直接拒绝', () => {
  assert.throws(() => resolveConfig({ compression: 'yes' }), /compression must be an object/);
  assert.throws(() => resolveConfig({ compression: { enabled: 'yes' } }), /compression.enabled/);
  assert.throws(() => resolveConfig({ compression: { hostVersion: 1 } }), /hostVersion/);
  assert.throws(() => resolveConfig({ diagnostics: { logFile: 1 } }), /diagnostics.logFile/);
  const config = resolveConfig({ compression: { enabled: true, hostVersion: ' 0.2.1-rc.2 ', backendVersion: '' } });
  assert.equal(config.compression.hostVersion, '0.2.1-rc.2');
  assert.equal(config.compression.backendVersion, '');
});

test('配置：bundle patch 的本机 config 能解析到工作区路径', () => {
  const config = resolveConfig({
    projectRoot: 'D:/DS-PROJECT/DSH插件开发',
    memoryRoot: 'memory/governance',
    project: 'DSH插件开发',
    compression: { enabled: true, hostVersion: '', backendVersion: '' },
    diagnostics: { logFile: 'D:/DS-PROJECT/DSH插件开发/logs/governance.log' },
  });
  assert.equal(config.project, 'DSH插件开发');
  assert.equal(config.memoryRoot, path.resolve('D:/DS-PROJECT/DSH插件开发', 'memory', 'governance'));
  assert.equal(config.diagnostics.logFile, 'D:/DS-PROJECT/DSH插件开发/logs/governance.log');
});

test('apply：provider 不可见也一定执行，并写 warn + 诊断行（不静默）', async () => {
  const rootDir = await tempDir();
  const logFile = path.join(rootDir, 'memory', 'governance', 'governance.log');
  const ctx = makeCtx(null);
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
      diagnostics: { logFile },
    });
    assert.deepEqual(ctx.registered, ['mem_write', 'mem_query']);
    assert.equal(ctx.handlers.filter((item) => item.event === 'session/event').length, 2,
      'RootGuardPool 一份 guard/early 订阅 + summary capture 自有一份；不能更多');
    // 1.1.1 R3：措辞改为「provider 不可见 + 原因码」，不再用 `compaction service`/`token="compaction"` 字样，
    // 但"不静默"的原意不变——warn 必须出现且带原因码。
    assert.ok(ctx.warnings.some((warning) => warning.includes('compaction provider not visible') && warning.includes('cause=provider-not-mounted')));
    const text = await fs.readFile(logFile, 'utf8');
    assert.match(text, new RegExp(`governance capability@apply version=${versionText}`));
    assert.match(text, /probe=on=fn/);
    assert.match(text, new RegExp(`governance apply version=${versionText}`));
    assert.match(text, /adapter=none/);
    assert.match(text, /mode=event-level/);
    assert.match(text, /perception=event/);
    assert.match(text, /event-api=on/);
    assert.match(text, /audit=.*audit\.jsonl/);
    assert.match(text, /compaction-service=absent\(token=compaction\)/);
    assert.match(text, /warning=provider-not-mounted/);
    assert.equal(text.includes('mem_write'), false);
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// 1.1.1 R3 条件项：lax 探测可见（`obj…`）但 strict 不可见 → 必须判 provider-scope-invisible。
// 若派生退化成“永远 not-mounted”，这条会红——这正是 R3 的核心区分点。
test('1.1.1/R3 apply：strict 不可见但 lax=obj → provider-scope-invisible（两码可分辨）', async () => {
  const rootDir = await tempDir();
  const logFile = path.join(rootDir, 'memory', 'governance', 'governance.log');
  const ctx = makeCtx(undefined, { laxCompaction: { dispatch() {} } });
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
      diagnostics: { logFile },
    });
    assert.ok(
      ctx.warnings.some((warning) => warning.includes('cause=provider-scope-invisible') && warning.includes('lax=obj')),
      `warn 必须带 cause=provider-scope-invisible 与 lax=obj，实际 warnings=${JSON.stringify(ctx.warnings)}`,
    );
    const text = await fs.readFile(logFile, 'utf8');
    assert.match(text, /compaction-service=absent\(token=compaction\)/);
    assert.match(text, /warning=provider-scope-invisible/);
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// 1.1.1 R3：lax 探测抛错（宿主不支持 strict=false）→ unknown 归 provider-not-mounted，日志带 lax=unknown。
test('1.1.1/R3 apply：lax 探测抛错 → provider-not-mounted（日志留 lax=unknown）', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(undefined, { laxThrows: true });
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
    });
    assert.ok(
      ctx.warnings.some((warning) => warning.includes('cause=provider-not-mounted') && warning.includes('lax=unknown')),
      `warn 必须带 cause=provider-not-mounted 与 lax=unknown，实际 warnings=${JSON.stringify(ctx.warnings)}`,
    );
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('diagnostics.logFile：写一行启动记录，含版本/adapter/mode，不含消息正文', async () => {
  const rootDir = await tempDir();
  const logFile = path.join(rootDir, 'memory', 'governance', 'governance.log');
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
      diagnostics: { logFile },
    });
    const text = await fs.readFile(logFile, 'utf8');
    assert.match(text, new RegExp(`governance apply version=${versionText}`));
    assert.match(text, /adapter=host-basic/);
    assert.match(text, /mode=full/);
    assert.match(text, /perception=event/);
    assert.match(text, /compaction-service=present\(token=compaction\)/);
    assert.equal(text.includes('mem_write'), false);
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('diagnostics.logFile 不可写：只告警，不阻断装载', async () => {
  const rootDir = await tempDir();
  const ctx = makeCtx(new BasicCompactionEngine());
  try {
    const memoryDir = path.join(rootDir, 'memory', 'governance');
    await fs.mkdir(memoryDir, { recursive: true });
    const blocker = path.join(memoryDir, 'not-a-dir');
    await fs.writeFile(blocker, 'x', 'utf8');
    const logFile = path.join(blocker, 'governance.log');
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.2', backendVersion: '' },
      diagnostics: { logFile },
    });
    assert.deepEqual(ctx.registered, ['mem_write', 'mem_query']);
    assert.ok(ctx.warnings.some((warning) => warning.includes('diagnostics log is not writable')));
  } finally {
    for (const dispose of ctx.disposers) await dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
