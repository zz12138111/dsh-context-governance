import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { ProtectionEvidenceStore } from '../src/compress/protection-evidence.js';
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

/**
 * 旧硬编码 flush() 只能让出几拍，不能覆盖 runtime end 的真实收尾链：
 * queueMicrotask → await this.flush()（证据写/fsync）→ verify → #record → #publishReportReady。
 * 用公开就绪信号等待本周期报告，不改 runtime、不缩短或删除任何安全断言。
 */
async function waitForCycleReport(guard, sessionId, previousCompactionId = null) {
  const outcome = await guard.waitForReport({ sessionId, previousCompactionId, timeoutMs: 10_000 });
  assert.equal(outcome.ok, true, `本周期报告未就绪: ${outcome.reason}`);
  return outcome.report;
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

// R-03 版本化：旧 start 的同步 protection journal 已废止。新合同是 start 发起本周期
// 安全证据提交（summary 前必须可校验），不再声称普通条同步可查或旧五类写普通记忆。
test('T4-1：compaction/start 发起安全证据提交；summary 之前本周期 3 kind 已持久可校验', async () => {
  await withStore(async (store, rootDir) => {
    const built = buildCompaction({ before: orphanMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitStart(ctx, session, built);
      await guard.flush(); // 等本周期唯一保护提交；此时 summary/checkpoint/end 尚未到达。
      const audit = await readAudit(store);
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.ok(write, 'protection-write audit missing');
      assert.equal(write.count, 3);
      assert.equal(write.source, 'protection-evidence');
      assert.equal(write.phase, 'pre-summary');
      assert.equal(write.compactionId, built.compactionId);
      assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
      const evidence = new ProtectionEvidenceStore({ rootDir: path.join(rootDir, 'protection-evidence') });
      const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
      assert.equal(committed.ok, true, 'summary 未到达前本周期证据必须已持久且可校验');
      assert.equal(committed.materialized, true);
      assert.deepEqual(committed.coverage.materializedIds, write.ids);
      assert.equal(store.protectionPending, 0, '旧 journal 不得生成');
      assert.equal(store.allEntries().length, 0, '安全证据不得落成普通记忆条');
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
      await waitForCycleReport(guard, session.id);
      // 无 tokenMeter/after usage 时成本行由 stop 冲刷，便于核对 tokensInjected=0。
      guard.stop();
      assert.equal(session.appended.length, 0, '1.1.2 不得 append 任何回注消息（任何角色）');
      assert.equal(session.appended.filter((item) => item.data?.source?.kind === 'plugin:context-governance').length, 0);

      const audit = await readAudit(store);
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.ok(write?.source === 'protection-evidence' && write.compactionId === built.compactionId);
      assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
      const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
      const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
      assert.equal(committed.ok, true);
      assert.deepEqual(committed.coverage.materializedIds, write.ids);
      assert.equal(audit.some((entry) => entry.event === 'protection-materialized'), false, '旧普通物化不得再发生');
      assert.equal(store.allEntries().length, 0, '普通记忆库无新增保护条');
      assert.equal(guard.status.lastReport?.ok, true, '原 verifyProtection 三 kind 来自安全证据而非旧 journal');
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
      await waitForCycleReport(guard, session.id);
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

test('T4-4：安全证据提交失败 → audit + degraded，不阻断压缩、不抛宿主，旧普通库不变', async () => {
  await withStore(async (store) => {
    // 同语义的故障：R-03 保护写入的唯一提交步骤（安全域 manifest 原子 rename）真实 I/O 失败。
    // 不再注入旧 MemoryStore.protectSync；它已不在压缩生产路径，打它不会产生失败。
    const failingFs = {
      ...fs,
      async rename(from, to) {
        if (String(to).includes(`${path.sep}protection-evidence${path.sep}`)) {
          const error = new Error('simulated evidence disk failure');
          error.code = 'EIO';
          throw error;
        }
        return fs.rename(from, to);
      },
    };
    const built = buildCompaction({ before: healthyMessages(), summary: FIVE_SECTION_SUMMARY, start: 2, end: 11 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2', protectionEvidenceFs: failingFs });
    guard.start();
    try {
      assert.doesNotThrow(() => emitThroughEnd(ctx, session, built));
      await waitForCycleReport(guard, session.id);
      const audit = await readAudit(store);
      assert.ok(audit.some((entry) => entry.event === 'protection-write-failed' && entry.source === 'protection-evidence'));
      assert.equal(audit.some((entry) => entry.event === 'protection-write'), false, '真实落盘失败不得报写入成功');
      assert.equal(guard.status.mode, 'degraded-protection');
      assert.equal(guard.status.stats.protectionWriteFailures, 1);
      assert.equal(session.appended.length, 0);
      assert.equal(store.allEntries().length, 0, '失败不得回落写普通保护条');
      const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
      assert.equal((await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId })).ok, false);
      const report = guard.status.lastReport;
      assert.ok(report, '压缩仍完整报告，不因保护写入失败抛宿主');
      assert.equal(report.protection, 'unavailable');
      assert.equal(report.protectionWrite, 'failed');
      assert.match(report.protectionReason, /^evidence-write-failed:/);
      const latest = report.checks.find((item) => item.name === 'latest-user-message');
      assert.equal(latest.status, 'pass', '原摘要/表面保留谓词仍独立成立');
      assert.equal(latest.coveredByProtection, undefined, '没有已提交安全证据时不得以保护覆盖假 pass');
      assert.equal(report.checks.some((item) => typeof item.coveredByProtection === 'string'), false,
        '写失败不得伪装出任何保护覆盖；原摘要覆盖仍按原摘要谓词判，不借旧条/内存 IDs');
      assert.equal(guard.status.stats.protectionWrites, 0);
    } finally {
      guard.stop();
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
      await waitForCycleReport(guard, session.id);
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
      await waitForCycleReport(guard, session2.id, built.compactionId);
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
      await waitForCycleReport(guard, session.id);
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
      await waitForCycleReport(guard, session2.id, built.compactionId);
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
      const report = await waitForCycleReport(guard, session.id);
      assert.equal(report.compactionId, built.compactionId);
      assert.equal(session.appended.length, 0);
      const journalFiles = await fs.readdir(path.join(store.rootDir, 'protection')).catch(() => []);
      const countBefore = journalFiles.filter((name) => name.endsWith('.json')).length;

      // 同一个 compactionId 再来一次（异常宿主/测试）：应被 completedCycles 拦下。
      emitStart(ctx, session, built);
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

test('1.1.2 T4-7：自动压缩的安全证据仅本周期的 3 kind 可覆盖，不写普通记忆、不可由 mem_* 查询', async () => {
  await withStore(async (store) => {
    // 故意让最新用户消息落在 shadow 内（宿主会丢），由既存 verifyProtection 判据
    // 消费本周期安全证据；不把“可恢复”偷换成上下文无损或普通记忆可查。
    // 摘要故意不复述批次数字和回滚路径；三项只准由本周期安全证据补覆盖。
    const built = buildCompaction({ before: orphanMessages(), summary: '本阶段已结束，摘要不复述旧数据。', start: 2, end: 13 });
    const session = liveSession(built);
    const ctx = makeCtx(new BasicCompactionEngine());
    const guard = new CompressionGuard({ resolveScope: () => ({ mode: 'single-root', root: 'test-root', cwd: '', governed: true, skipReason: null, unattributed: false }), ctx, store, hostVersion: '0.2.1-rc.2' });
    guard.start();
    try {
      emitThroughEnd(ctx, session, built);
      await waitForCycleReport(guard, session.id);
      const audit = await readAudit(store);
      const write = audit.find((entry) => entry.event === 'protection-write');
      assert.equal(write.source, 'protection-evidence');
      assert.deepEqual(write.kinds, ['latest-user', 'batch', 'rollback']);
      for (const id of write.ids) assert.equal(store.get(id), null, `安全证据 ${id} 不是普通条`);
      const evidence = new ProtectionEvidenceStore({ rootDir: path.join(store.rootDir, 'protection-evidence') });
      const committed = await evidence.coverageFor({ sessionId: session.id, compactionId: built.compactionId });
      assert.equal(committed.ok, true);
      assert.deepEqual(committed.coverage.materializedIds, write.ids);
      assert.deepEqual(committed.coverage.entries.map((entry) => entry.kind), write.kinds);
      assert.equal(store.allEntries().length, 0, '普通记忆不新增旧五类自动写入');
      const report = guard.status.lastReport;
      assert.equal(report.protection, 'failed', '工具配对这项与本轮安全证据无关的原谓词失败仍独立可见');
      assert.deepEqual(report.failures.map((item) => item.name), ['tool-pairing']);
      for (const name of ['latest-user-message', 'batch-list', 'rollback-point']) {
        const check = report.checks.find((item) => item.name === name);
        assert.equal(check.status, 'pass', `${name} 由本周期安全证据覆盖`);
        assert.equal(check.coveredByProtection, write.ids[write.kinds.indexOf(
          name === 'latest-user-message' ? 'latest-user' : (name === 'batch-list' ? 'batch' : 'rollback'),
        )]);
        assert.match(check.detail, /本周期专用保护证据/);
        assert.equal(check.detail.includes('mem_*'), false, '不得声称安全证据可按普通 MEM 查询');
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
      await waitForCycleReport(guard, session.id);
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
      const report = await waitForCycleReport(guard, session.id);
      assert.equal(report.compactionId, built.compactionId);
      assert.equal(session.appended.length, 0);
      assert.equal('reinjected' in report, false);
      assert.equal(report.degraded, true);
      const audit = await readAudit(store);
      assert.equal(audit.some((entry) => /^reinjection/.test(entry.event)), false);
    } finally {
      guard.stop();
    }
  });
});
