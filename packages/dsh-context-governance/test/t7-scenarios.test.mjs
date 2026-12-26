/**
 * T7：S1–S6 验收场景（v0.1.5）。
 *
 * 每个用例一个场景脚本 + 明确通过判据；真实数据用 `test/fixtures/replay-compaction*.json`
 * （两份：自动压缩 18:41、手动压缩 00 会话，均由 `analysis/t7/extract-replay-fixture.mjs` 脱敏），
 * 其余场景用 `test/compress-helpers.mjs` 合成（可重复）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { PLUGIN_VERSION } from '../src/diagnostics.js';
import { AUDIT_FIELD_WHITELIST } from '../src/audit.js';
import { apply, resolveConfig } from '../src/index.js';
import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
import { MemoryStore } from '../src/memory/store.js';
import { buildMemoryHeader, registerMemoryHeader } from '../src/memory/header.js';
import {
  FIVE_SECTION_SUMMARY,
  buildCompaction,
  healthyMessages,
} from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures');

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

function makeCtx({ withOn = true, onThrows = false, compaction = new BasicCompactionEngine() } = {}) {
  const handlers = [];
  const logs = [];
  const ctx = {
    handlers,
    logs,
    get(name) { return name === 'compaction' ? compaction : undefined; },
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
  };
  if (withOn) {
    ctx.on = (event, handler) => {
      if (onThrows) throw new Error('events service unavailable');
      handlers.push({ event, handler });
      return () => {};
    };
  }
  return ctx;
}

function liveSession(built, id = 'session-t7') {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  let nextSeq = 20_000;
  const appended = [];
  const session = {
    id,
    appended,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt: (seq) => bySeq.get(seq),
    append(type, data, opts) {
      const event = { seq: nextSeq++, type, data, time: Date.now(), ...opts };
      bySeq.set(event.seq, event);
      if (type === 'user/message' && opts?.surfaceOp === 'append') this.surface.nodes.push(event.seq);
      appended.push(event);
      return event;
    },
  };
  return session;
}

function replaySession(fixture) {
  const bySeq = new Map();
  for (const event of fixture.preMessages) bySeq.set(event.seq, event);
  for (const event of fixture.events) bySeq.set(event.seq, event);
  const appended = [];
  let nextSeq = 30_000;
  const session = {
    id: fixture.sessionId,
    appended,
    surface: { nodes: [...fixture.preSurface] },
    eventAt: (seq) => bySeq.get(seq),
    append(type, data, opts) {
      const event = { seq: nextSeq++, type, data, time: Date.now(), ...opts };
      bySeq.set(event.seq, event);
      if (type === 'user/message' && opts?.surfaceOp === 'append') this.surface.nodes.push(event.seq);
      appended.push(event);
      return event;
    },
  };
  return session;
}

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find(
  (item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint',
);

function runCycle(ctx, session, built) {
  const handler = ctx.handlers[0].handler;
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  handler(session, checkpointOf(built));
  session.surface.nodes = [...built.postSurface];
  handler(session, eventOf(built, 'compaction/end'));
}

async function flush() {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function readAudit(store) {
  const file = path.join(store.rootDir, 'audit.jsonl');
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function injectedOf(session) {
  return session.appended.filter((item) => item.data?.source?.kind === 'plugin:context-governance');
}

async function withStore(fn) {
  const rootDir = await tempDir();
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    await fn(store, rootDir);
  } finally {
    await store.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

/** 只含 ID/状态/指针、不含详情的回注行判据。 */
function pointerLines(text) {
  return text.split('\n').filter((line) => /^MEM-\d{8}-\d+/.test(line.trim()));
}

function queryAll(store, filter = {}) {
  return store.query(filter).entries;
}

function pointerIds(text) {
  return pointerLines(text)
    .map((line) => (line.trim().match(/^(MEM-\d{8}-\d+)/) ?? [])[1])
    .filter(Boolean);
}

test('S1 压缩后零自动回注：最新用户交由本周期安全证据覆盖（不写普通记忆），session 无新增消息', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.3', store, logger: ctx.logger });
    guard.start();
    const summary = '本阶段把 T3/T4 做完了，下一步按计划继续。'; // 故意不含最新用户消息标题
    const built = buildCompaction({ before: healthyMessages(), summary, start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();

    // R-03：旧“自动把最新用户消息（含标题/原文）写普通 MEM 并按 ID 查回”废止。
    // 等价安全不变量：本周期安全证据仅 kind/ID 覆盖，普通/会话库均无该自动写入。
    const report = guard.status.lastReport;
    const latest = report.checks.find((item) => item.name === 'latest-user-message');
    assert.equal(latest.status, 'pass', '最新用户消息仍在 post surface 上，原谓词 pass');
    assert.equal(latest.coveredByProtection, undefined, '未被 shadow 不需借覆盖；只在原 fail 才补覆盖');
    assert.equal(latest.detail.includes('继续'), false, '原 detail 只带 seq/谓词事实，不是正文/标题副本');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(committed.ok, true);
    const latestEntry = committed.coverage.entries.find((entry) => entry.kind === 'latest-user');
    assert.ok(latestEntry, '最新用户仍在本周期安全证据清单中');
    assert.equal(committed.coverage.entries.some((entry) => entry.kind === 'latest-user'
      && entry.id === latest.coveredByProtection), latest.coveredByProtection !== undefined);
    assert.equal(queryAll(store).length, 0, '普通记忆库无新增最新用户保护条');
    assert.equal(store.get(latestEntry.id), null, '安全证据 ID 不是可 mem_* 查询的普通条');
    assert.equal(queryAll(store, { ids: [latestEntry.id] }).length, 0);
    assert.equal(injectedOf(session).length, 0, 'S1：1.1.2 不得自动回注任何消息');
    assert.equal(session.appended.length, 0);
    guard.stop();
  });
});

test('S2 批次进度由本周期安全证据覆盖，不写普通记忆；1.1.2 不自动回注', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.3', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: '本阶段完成。', start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    const report = guard.status.lastReport;
    const batch = report.checks.find((item) => item.name === 'batch-list');
    assert.equal(batch.status, 'pass');
    assert.match(batch.coveredByProtection, /^psev_[0-9a-f]{32}$/);
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(committed.ok, true);
    assert.ok(committed.coverage.entries.some((entry) => entry.id === batch.coveredByProtection && entry.kind === 'batch'));
    assert.equal(queryAll(store, { text: '511/958', limit: 10 }).length, 0, '普通记忆库不自动落批次数字条目');
    assert.equal(store.get(batch.coveredByProtection), null);
    assert.equal(injectedOf(session).length, 0, 'S2：不再自动回注批次指针');
    assert.equal(session.appended.length, 0);
    guard.stop();
  });
});

test('S3 新会话 header 带偏好（opt-in，仅第一步一次）', async () => {
  await withStore(async (store) => {
    await store.create({
      type: 'preference',
      title: '命名规则：插件包统一 dsh- 前缀',
      detail: '用户 2026-10-25 定的命名规则',
      writer: 'user',
      source: 'session:test#1',
    });
    const header = buildMemoryHeader(store);
    assert.ok(header, 'S3 失败：偏好没被读成 header');
    assert.match(header.text, /dsh- 前缀/);
    assert.ok(header.ids.length >= 1);

    const ctx = makeCtx();
    const registration = registerMemoryHeader(ctx, store, { enabled: true });
    assert.equal(registration.registered, true);
    const handler = ctx.handlers.find((item) => item.event === 'agent/pre-step').handler;
    const payload = { agent: { session: { id: 'session-new' } }, step: 1 };
    const base = { kind: 'accept', messages: [{ role: 'system', content: [] }] };
    const first = await handler(payload, async () => base);
    assert.equal(first.messages.length, 2, 'S3 失败：header 没插入');
    assert.match(first.messages[0].content[0].text, /dsh- 前缀/);
    assert.equal(first.messages[0].source.form, 'memory-header');
    const second = await handler(payload, async () => base);
    assert.equal(second.messages.length, 1, 'S3 失败：同一会话重复注入');
  });
});

test('S3b 默认开（M3 T2）：显式 enabled=false 时不留行为', async () => {
  assert.equal(resolveConfig({}).memoryHeader.enabled, true);
  await withStore(async (store) => {
    const ctx = makeCtx();
    const registration = registerMemoryHeader(ctx, store, { enabled: false });
    assert.equal(registration.registered, false);
    assert.equal(ctx.handlers.filter((item) => item.event === 'agent/pre-step').length, 0);
  });
});

test('S3c next() 返回 undefined：header 必须原样返回，不得 fabricate decision（M3 T0 实测）', async () => {
  await withStore(async (store) => {
    await store.create({
      type: 'preference',
      title: '命名规则：插件包统一 dsh- 前缀',
      detail: 'M3 T0 回归',
      writer: 'user',
      source: 'session:test#2',
    });
    const ctx = makeCtx();
    const registration = registerMemoryHeader(ctx, store, { enabled: true });
    assert.equal(registration.registered, true);
    const handler = ctx.handlers.find((item) => item.event === 'agent/pre-step').handler;
    const payload = { agent: { session: { id: 'session-undefined-decision' } }, step: 1 };
    // 宿主 next() 可能没有其它监听者→undefined；把它当对象展开会让宿主读 decision.kind 崩溃。
    const none = await handler(payload, async () => undefined);
    assert.equal(none, undefined, 'next() 返回 undefined 时必须原样返回');
    // 下一次拿到合法 decision 时仍能正常注入一次。
    const base = { kind: 'accept', messages: [] };
    const injected = await handler(payload, async () => base);
    assert.equal(injected.kind, 'accept');
    assert.equal(injected.messages.length, 1);
    assert.equal(injected.messages[0].source.form, 'memory-header');
  });
});

test('S4-A 自动压缩：保护写入与记忆保留（5 类可主动查），零自动回注', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.2', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    assert.equal(guard.status.lastReport.protection, 'ok', 'S4-A 失败：自动压缩保护有失败项');
    assert.equal('reinjected' in guard.status.lastReport, false, 'S4-A：报告不再有 reinjected 正向字段');
    assert.equal(injectedOf(session).length, 0, 'S4-A 失败：不得自动回注');
    assert.equal(session.appended.length, 0);
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.coverage.entries.map((entry) => entry.kind), ['latest-user', 'batch', 'rollback']);
    assert.equal(queryAll(store).length, 0, 'S4-A：保护表不在普通 / 会话记忆库中落条');
    for (const entry of committed.coverage.entries) {
      assert.equal(store.get(entry.id), null);
      assert.equal(queryAll(store, { ids: [entry.id] }).length, 0, `S4-A：${entry.id} 不是可查询普通条`);
    }
    // FIVE_SECTION 摘要自身已让三项 pass：三 kind 证据仍可用（上列 coverage 断言），
    // 但原谓词不消费它们改判，报告的 consumed 回显应为 0，checks 不得伪称证据覆盖。
    assert.equal(committed.coverage.materializedIds.length, 3, '三 kind 证据真实可用');
    assert.deepEqual(guard.status.lastReport.protectedEntries, [], '摘要自足的三项不算实际 consumed');
    assert.equal(guard.status.lastReport.checks.some((item) => item.coveredByProtection !== undefined), false,
      '摘要 pass 不是证据改判');
    assert.equal((await readAudit(store)).some((entry) => entry.event === 'protection-covered'), false,
      '没有实际改判时不得写 protection-covered');
    assert.equal(guard.status.stats.protectionWrites, 1);
    guard.stop();
  });
});

test('S4-M 手动压缩（真实样本）：1.1.2 无原话/规则重建、零自动回注，保护写入/记忆保留且不写 loss', async () => {
  const fixture = JSON.parse(await fs.readFile(path.join(FIXTURES, 'replay-compaction-manual.json'), 'utf8'));
  assert.equal(fixture.meta.manual, true);
  assert.equal(fixture.meta.synthetic, false);
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.3', store, logger: ctx.logger });
    guard.start();
    const session = replaySession(fixture);
    const start = fixture.events.find((item) => item.type === 'compaction/start');
    const summary = fixture.events.find((item) => item.type === 'compaction/summary');
    const checkpoint = fixture.events.find((item) => item.type === 'user/message' && item.data?.source?.kind === 'compact-checkpoint');
    const end = fixture.events.find((item) => item.type === 'compaction/end');
    ctx.handlers[0].handler(session, start);
    ctx.handlers[0].handler(session, summary);
    ctx.handlers[0].handler(session, checkpoint);
    session.surface.nodes = [...fixture.preSurface, checkpoint.seq];
    ctx.handlers[0].handler(session, end);
    await flush();
    await guard.flush();
    await flush();

    const audit = await readAudit(store);
    assert.ok(guard.status.lastReport !== null, 'S4-M 失败：报告缺失');
    assert.equal(audit.some((entry) => entry.event === 'compaction-loss'), false, 'latest/rule 重建后不得再写 loss');
    assert.equal(audit.some((entry) => entry.event === 'manual-compaction-loss'), false, '旧事件名不得新写');
    assert.equal(injectedOf(session).length, 0, 'S4-M 失败：不得自动回注');
    assert.equal(session.appended.length, 0, 'S4-M：不重建任何原话/规则副本');
    const write = audit.find((entry) => entry.event === 'protection-write');
    assert.ok(write?.source === 'protection-evidence' && write.compactionId === start.data.compactionId);
    // 真实样本的 snapshot 只命中 latest-user；kinds 由本周期素材决定，不硬凑三类。
    assert.deepEqual(write.kinds, ['latest-user']);
    assert.equal(audit.some((entry) => entry.event === 'protection-materialized'), false, '旧普通保护物化不得再发生');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: start.data.compactionId });
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.coverage.materializedIds, write.ids);
    assert.deepEqual(committed.coverage.entries.map((entry) => entry.kind), write.kinds);
    assert.equal(queryAll(store).length, 0, 'S4-M：真实手动周期不自动写旧五类普通条');
    for (const id of write.ids) assert.equal(store.get(id), null);
    assert.ok(guard.status.lastReport.protectedEntries.length > 0, '报告消费真实安全证据');
    guard.stop();
  });
});

test('S4-I 幂等：重复 start/end 不重复写入；1.1.2 零自动回注', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.2', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    const handler = ctx.handlers[0].handler;
    handler(session, eventOf(built, 'compaction/start'));
    handler(session, eventOf(built, 'compaction/summary'));
    handler(session, eventOf(built, 'compaction/end'));
    await flush();
    await guard.flush();
    await flush();
    const audit = await readAudit(store);
    assert.ok(audit.some((entry) => entry.event === 'duplicate-cycle-start'), 'S4-I 失败：重复周期没有审计');
    assert.equal(injectedOf(session).length, 0, 'S4-I：不得自动回注');
    assert.equal(session.appended.length, 0);
    guard.stop();
  });
});

test('S4-F 1.1.2：旧 reinjection.maxFailures/append 失败不再回注、不再降级或暂停保护写入', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }),
      ctx, hostVersion: '0.2.1-rc.2', store, logger: ctx.logger, reinjection: { maxFailures: 1 },
    });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    let appendCalls = 0;
    session.append = () => { appendCalls += 1; throw new Error('append rejected'); };
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    const audit = await readAudit(store);
    assert.equal(appendCalls, 0, '1.1.2 不再有自动回注/重建 append');
    assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false, '不得产生任何 reinjection* 事件');
    assert.equal(guard.mode === 'degraded-protection', false, '旧回注失败不得再让 mode 降级');
    assert.equal(guard.status.stats.protectionWrites, 1, '保护写入照常，不受旧回注配置影响');
    const built2 = buildCompaction({ compactionId: 'cmp-2', startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203, before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session2 = liveSession(built2, 'session-t7-second');
    runCycle(ctx, session2, built2);
    await flush();
    await guard.flush();
    await flush();
    const audit2 = await readAudit(store);
    assert.equal(audit2.some((entry) => entry.event === 'protection-write-skipped' && entry.reason === 'reinjection-suspended'), false, '不得再暂停保护写入');
    assert.equal(session2.appended.length, 0, '不得回注');
    assert.equal(guard.status.stats.protectionWrites, 2, '第二周期仍保护写入');
    guard.stop();
  });
});

test('S4-AUD 审计只含白名单字段，不落正文/路径/数字标题', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.2', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    const raw = await fs.readFile(path.join(store.rootDir, 'audit.jsonl'), 'utf8');
    for (const needle of ['最新一条用户消息', '继续。', '511/958', 'D:\\\\backup', 'pre-t3.zip']) {
      assert.equal(raw.includes(needle), false, `S4-AUD 失败：audit 含 ${needle}`);
    }
    for (const entry of await readAudit(store)) {
      for (const key of Object.keys(entry)) {
        const allowed = key === 'ts' || key === 'event' || Object.hasOwn(AUDIT_FIELD_WHITELIST, key);
        assert.ok(allowed, `S4-AUD 失败：未知字段 ${key}`);
      }
    }
    guard.stop();
  });
});

test('S4-R 崩溃恢复：journal 残留时重开 store 自动物化', async () => {
  const rootDir = await tempDir();
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    store.protectSync({
      cycleKey: 'cycle-crash',
      sessionId: 'session-crash',
      items: [{
        type: 'progress', title: '崩溃前保护条目', detail: 'T7 S4-R', writer: 'system',
        source: 'session:session-crash#7', confidence: 1, evidence: '',
      }],
    });
    assert.equal(store.protectionPending, 1);
    await store.close();
    const reopened = await MemoryStore.open({ rootDir, project: 'test-project' });
    assert.equal(reopened.protectionPending, 0, 'S4-R 失败：journal 没有物化');
    assert.ok(queryAll(reopened, { text: '崩溃前保护条目' }).length === 1);
    await reopened.close();
  } finally {
    await store.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test('S5 摘要不可读：仍保护写入记忆、报告 degraded；1.1.2 不回注任何 ID/状态/标题', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.3', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: '', start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    assert.equal(guard.status.lastReport.degraded, true);
    assert.equal(injectedOf(session).length, 0, 'S5：1.1.2 不得自动回注');
    assert.equal(session.appended.length, 0);
    const audit = await readAudit(store);
    const write = audit.find((entry) => entry.event === 'protection-write');
    const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
    const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
    assert.equal(committed.ok, true, '摘要不可读不影响独立安全证据的持久提交');
    assert.deepEqual(committed.coverage.materializedIds, write.ids);
    assert.equal(queryAll(store).length, 0, 'S5：不自动写旧普通保护条；degraded 报告不掩盖该变化');
    guard.stop();
  });
});

test('S6 后端不可用/配置非法：回退或插件不加载，DSH 正常', async () => {
  // (a) 配置非法：apply 直接拒绝，不注册任何东西
  const badCtx = makeCtx();
  await assert.rejects(() => apply(badCtx, { compression: 'yes' }), /compression must be an object/);
  assert.equal(badCtx.handlers.length, 0);
  // (b) provider 不可见：插件仍装载，走事件级
  const rootDir = await tempDir();
  const ctx = makeCtx({ compaction: null });
  try {
    await apply(ctx, {
      projectRoot: rootDir,
      project: 'test-project',
      compression: { enabled: true, hostVersion: '0.2.1-rc.3', backendVersion: '' },
    });
    assert.equal(ctx.handlers.filter((item) => item.event === 'session/event').length, 2,
      'RootGuardPool 一份 guard/early 订阅 + 唯一 summary capture 观察订阅；不能更多');
    // 1.1.1 R3：措辞改为「provider not visible」（带原因码），"仍装载 + 有 warn"的原意不变。
    assert.ok(ctx.logs.some(([level, message]) => level === 'warn' && message.includes('compaction provider not visible')));
  } finally {
    for (const entry of ctx.handlers) entry.handler = entry.handler; // no-op to keep refs
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test('S7 版本单一来源：PLUGIN_VERSION 等于 package.json，且源码不再手写版本', async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(PLUGIN_VERSION, pkg.version);
  const source = await fs.readFile(path.resolve(import.meta.dirname, '..', 'src', 'diagnostics.js'), 'utf8');
  assert.equal(/PLUGIN_VERSION\s*=\s*['"]\d/.test(source), false, 'PLUGIN_VERSION 仍有手写字面量');
});

test('REQ-02 改判 1.1.2：连续压缩不再产生回注/回注被吞审计（无 reinjection-shadowed、无 reinjection seq）', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx();
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, hostVersion: '0.2.1-rc.3', store, logger: ctx.logger });
    guard.start();
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    runCycle(ctx, session, built);
    await flush();
    await guard.flush();
    await flush();
    assert.equal(injectedOf(session).length, 0, 'REQ-02 前置：1.1.2 本轮零回注');
    assert.equal(session.appended.length, 0);

    const built2 = buildCompaction({
      compactionId: 'cmp-shadow',
      startSeq: 300,
      summarySeq: 301,
      checkpointSeq: 302,
      endSeq: 303,
      before: healthyMessages(),
      summary: FIVE_SECTION_SUMMARY,
      start: 2,
      end: 11,
      shadowedSeqs: [102],
    });
    const session2 = liveSession(built2);
    const handler = ctx.handlers[0].handler;
    handler(session2, eventOf(built2, 'compaction/start'));
    handler(session2, eventOf(built2, 'compaction/summary'));
    await flush();
    const audit = await readAudit(store);
    assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false, '1.1.2 不得有回注/回注被吞审计');
    assert.equal('reinjectionShadowed' in guard.status.stats, false);
    guard.stop();
  });
});
