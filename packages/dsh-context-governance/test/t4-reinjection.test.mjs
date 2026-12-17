import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, assistantToolCall, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

class BasicCompactionEngine {
  compactNow() {}
  compactRegion() {}
}

function makeCtx(compaction) {
  const handlers = [];
  const logs = [];
  return {
    handlers,
    logs,
    get(name) { return name === 'compaction' ? compaction : undefined; },
    on(event, handler) {
      handlers.push({ event, handler });
      return () => {};
    },
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
  };
}

function liveSession(built) {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  let nextSeq = 1000;
  const appended = [];
  const session = {
    id: 'session-t4',
    appended,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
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

function eventOf(built, type) {
  return built.events.find((event) => event.type === type);
}

function checkpointEventOf(built) {
  return built.events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint');
}

function endEventOf(built) {
  return built.events.find((event) => event.type === 'compaction/end');
}

function emitStart(ctx, session, built) {
  ctx.handlers[0].handler(session, eventOf(built, 'compaction/start'));
}

function emitThroughEnd(ctx, session, built) {
  const handler = ctx.handlers[0].handler;
  handler(session, eventOf(built, 'compaction/start'));
  handler(session, eventOf(built, 'compaction/summary'));
  handler(session, checkpointEventOf(built));
  session.surface.nodes = [...built.postSurface];
  handler(session, endEventOf(built));
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setImmediate(resolve));
}

async function readAudit(store) {
  const file = path.join(store.rootDir, 'audit.jsonl');
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function withStore(fn) {
  const rootDir = await tempDir();
  const store = await MemoryStore.open({ rootDir, project: 'test-project' });
  try {
    await fn(store, rootDir);
  } finally {
    await store.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

function orphanMessages() {
  return [...healthyMessages(), assistantToolCall(14, 'call-orphan')];
}

test('T4-1：compaction/start 同步落盘；5 类保护项在 summary 之前可查', async () => {
  await withStore(async (store, rootDir) => {
    const built = buildCompaction({ before: orphanMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitStart(ctx, session, built);
      // 同步窗口：start 返回时 journal 必须在（异步 readAudit 前立即断言）。
      assert.equal(store.protectionPending, 1);
      const audit = await readAudit(store);
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.ok(write, 'protection-write audit missing');
      assert.equal(write.count, 5);
      assert.deepEqual(write.kinds, ['latest-user', 'rules', 'batch', 'rollback', 'unpaired-calls']);
      for (const id of write.ids) assert.notEqual(store.get(id), null);
      await guard.flush();
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-2：自动压缩完整周期零自动回注；无 gov 消息/事件/审计，保护写入与记忆仍在', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      await flush();
      // 无 tokenMeter/after usage 时成本行由 stop 冲刷，便于核对 tokensInjected=0。
      guard.stop();
      assert.equal(session.appended.length, 0, '1.1.2 不得 append 任何回注消息（任何角色）');
      assert.equal(session.appended.filter((item) => item.data?.source?.kind === 'plugin:context-governance').length, 0);

      const audit = await readAudit(store);
      assert.ok(audit.some((entry) => entry.event === 'protection-write'));
      assert.ok(audit.some((entry) => entry.event === 'protection-materialized'));
      assert.equal(audit.some((entry) => entry.event === 'reinjection'), false);
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);
      assert.equal('reinjections' in guard.status.stats, false);
      assert.equal('reinjectionFailureStreak' in guard.status.protection, false);
      assert.equal('reinjected' in guard.status.lastReport, false);
      const cost = audit.find((entry) => entry.event === 'compaction-cost');
      assert.equal(cost.tokensInjected, 0);
      assert.equal(cost.injectedEntries, 0);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-3：手动压缩 latest-user 被 shadow → 不重建原话副本、零自动回注；materialized 覆盖仍按原判据 pass', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 13, end: 13 });
    eventOf(built, 'compaction/start').data.sourceCommandId = 'cmd-manual';
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      const audit = await readAudit(store);
      assert.equal(audit.some((entry) => entry.event === 'compaction-loss'), false);
      assert.equal(audit.some((entry) => entry.event === 'manual-compaction-loss'), false, '旧事件名不得新写');
      assert.equal(session.appended.length, 0, '不重建 latest user 原话，也不回注任何 notice/指针');
      assert.equal(guard.status.lastReport.manual, true);
      const latestCheck = guard.status.lastReport.checks.find((check) => check.name === 'latest-user-message');
      assert.equal(latestCheck.status, 'pass');
      assert.ok(latestCheck.coveredByProtection, '既有 materialized 覆盖判据不变');
      assert.doesNotMatch(latestCheck.detail, /reinjected/);
    } finally {
      guard.stop();
    }
  });
});

test('T4-4：写记忆失败 → audit + degraded，不阻断压缩、不抛宿主', async () => {
  await withStore(async (store) => {
    const original = store.protectSync;
    store.protectSync = () => { throw new Error('disk full'); };
    try {
      const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
      const session = liveSession(built);
      const ctx = makeCtx(new BasicCompactionEngine());
      const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
      guard.start();
      try {
        assert.doesNotThrow(() => emitThroughEnd(ctx, session, built));
        await flush();
      await guard.flush();
        const audit = await readAudit(store);
        assert.ok(audit.some((entry) => entry.event === 'protection-write-failed'));
        assert.equal(guard.status.mode, 'degraded-protection');
        assert.equal(guard.status.stats.protectionWriteFailures, 1);
        assert.equal(session.appended.length, 0);
      } finally {
        guard.stop();
      }
    } finally {
      store.protectSync = original;
    }
  });
});

test('1.1.2 T4-5：旧 reinjection.maxFailures/append 失败不再降级或停写；两周期保护写入照常、零回注、无 reinjection* 审计', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    let appendCalls = 0;
    session.append = () => { appendCalls += 1; throw new Error('append rejected'); };
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }),
      ctx, store, hostVersion: '0.2.1-rc.2', reinjection: { maxFailures: 1 },
    });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      await flush();
      assert.equal(appendCalls, 0, '附录中不得再有自动回注/重建 append');
      assert.equal(guard.status.mode === 'degraded-protection', false);
      assert.equal(guard.status.stats.protectionWrites, 1);
      assert.equal('reinjectionFailureStreak' in guard.status.protection, false);
      const audit = await readAudit(store);
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);

      const second = buildCompaction({
        compactionId: 'cmp-2', startSeq: 200, summarySeq: 201, checkpointSeq: 202, endSeq: 203,
        before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11,
      });
      const session2 = liveSession(second);
      emitThroughEnd(ctx, session2, second);
      await flush();
      await guard.flush();
      await flush();
      const audit2 = await readAudit(store);
      assert.equal(audit2.some((entry) => entry.event === 'protection-write-skipped' && entry.reason === 'reinjection-suspended'), false);
      assert.equal(guard.status.stats.protectionWrites, 2, '下一周期照常保护写入，不暂停');
      assert.equal(session2.appended.length, 0, '不得回注');
      assert.equal(guard.status.mode === 'degraded-protection', false);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T8-1 改判：旧回注失败计数/降级机制已删除，下一周期保护写入照常、零 append/零 reinjection* 审计', async () => {
  await withStore(async (store) => {
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
      const session = liveSession(built);
      let appendCalls = 0;
      session.append = () => { appendCalls += 1; throw new Error('append rejected once'); };
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      await flush();
      assert.equal('reinjectionFailureStreak' in guard.status.protection, false);
      assert.equal('reinjectionSuspended' in guard.status.protection, false);
      assert.equal(appendCalls, 0);
      assert.equal((await readAudit(store)).some((entry) => /^reinjection/.test(entry.event)), false);

      const writesBefore = guard.status.stats.protectionWrites;
      const second = buildCompaction({
        compactionId: 'cmp-recovered', startSeq: 400, summarySeq: 401, checkpointSeq: 402, endSeq: 403,
        before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11,
      });
      const session2 = liveSession(second);
      emitThroughEnd(ctx, session2, second);
      await flush();
      await guard.flush();
      await flush();
      assert.equal(guard.status.mode === 'degraded-protection', false);
      assert.ok(guard.status.stats.protectionWrites > writesBefore, '下一周期照常保护写入');
      assert.equal(session2.appended.length, 0, '下一周期仍零自动回注');
      assert.equal((await readAudit(store)).some((entry) => /^reinjection/.test(entry.event)), false);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-6：同一 cycle 不重复写、零自动回注（重复 start/end 被识别）', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      assert.equal(session.appended.length, 0);
      const journalFiles = await fs.readdir(path.join(store.rootDir, 'protection')).catch(() => []);
      const countBefore = journalFiles.filter((name) => name.endsWith('.json')).length;

      // 同一个 compactionId 再来一次（异常宿主/测试）：应被 completedCycles 拦下。
      emitStart(ctx, session, built);
      await flush();
      await guard.flush();
      const audit = await readAudit(store);
      assert.ok(audit.some((entry) => entry.event === 'duplicate-cycle-start'));
      const after = (await fs.readdir(path.join(store.rootDir, 'protection')).catch(() => []))
        .filter((name) => name.endsWith('.json')).length;
      assert.equal(after, countBefore);
      assert.equal(session.appended.length, 0);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-7：自动压缩 5 类受保护内容仍写入记忆可按 ID 主动查（不再以自动回注为恢复口径）', async () => {
  await withStore(async (store) => {
    // 故意让最新用户消息落在 shadow 内（宿主会丢），验证记忆侧仍可恢复。
    const built = buildCompaction({ before: orphanMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 13 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      const audit = await readAudit(store);
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.equal(write.kinds.length, 5);
      for (const id of write.ids) {
        const entry = store.get(id);
        assert.notEqual(entry, null);
        assert.match(entry.source, /^session:session-t4#\d+$/);
      }
      for (const id of write.ids) {
        assert.notEqual(store.get(id), null, `missing ${id} in memory store`);
      }
      assert.equal(session.appended.length, 0, '不得自动回注保护指针');
      const audit2 = await readAudit(store);
      assert.equal(audit2.some((entry) => /^reinjection/.test(entry.event)), false);
    } finally {
      guard.stop();
    }
  });
});

test('T4-8：audit 不写消息正文/路径内容', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      const text = await fs.readFile(path.join(store.rootDir, 'audit.jsonl'), 'utf8');
      assert.equal(text.includes('最新一条用户消息'), false);
      assert.equal(text.includes('D:\\\\backup'), false);
      assert.equal(text.includes('511/958'), false);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-10：provider 不可见时走事件级感知，仍能固化记忆但零自动回注', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(null);
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.3' });
    guard.start();
    try {
      assert.equal(guard.mode, 'event-level');
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      assert.equal(session.appended.length, 0);
      const audit = await readAudit(store);
      assert.ok(audit.some((entry) => entry.event === 'protection-write'));
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);
    } finally {
      guard.stop();
    }
  });
});

test('1.1.2 T4-9：摘要不可读时仍保护写入记忆、报告 degraded；零自动回注（不输出 ID/状态/标题）', async () => {
  await withStore(async (store) => {
    const built = buildCompaction({ before: healthyMessages(), summary: '', start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await flush();
      await guard.flush();
      assert.equal(session.appended.length, 0);
      assert.equal('reinjected' in guard.status.lastReport, false);
      assert.equal(guard.status.lastReport.degraded, true);
      const audit = await readAudit(store);
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);
    } finally {
      guard.stop();
    }
  });
});
