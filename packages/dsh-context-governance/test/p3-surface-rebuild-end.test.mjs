/**
 * 1.1.2 end-order 回归：compaction/end 收尾先等保护物化、再做 verifyProtection；
 * 已删除 latest-user 原话副本重建，零自动回注；materialized 覆盖判据保持原义。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { CompressionGuard } from '../src/compress/runtime.js';
import { MemoryStore } from '../src/memory/store.js';
import { FIVE_SECTION_SUMMARY, buildCompaction, healthyMessages } from './compress-helpers.mjs';
import { tempDir } from './helpers.mjs';

function makeCtx() {
  const handlers = [];
  return {
    handlers,
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    on(event, handler) { handlers.push({ event, handler }); return () => {}; },
  };
}

function liveSession(built, id = 'session-p3-rebuild-end') {
  const bySeq = new Map(built.events.map((event) => [event.seq, event]));
  const appended = [];
  let nextSeq = 9000;
  return {
    id,
    appended,
    surface: { nodes: [...built.session.surface.nodes] },
    eventAt(seq) { return bySeq.get(seq); },
    append(type, data, opts) {
      const event = { seq: nextSeq, type, data, time: Date.now(), ...opts };
      nextSeq += 1;
      bySeq.set(event.seq, event);
      if (opts?.surfaceOp === 'append') this.surface.nodes.push(event.seq);
      appended.push(event);
      return event;
    },
  };
}

const eventOf = (built, type) => built.events.find((item) => item.type === type);
const checkpointOf = (built) => built.events.find(
  (item) => item.type === 'user/message' && item.data.source?.kind === 'compact-checkpoint',
);

test('1.1.2 end-order：等物化后 verify，不重建 latest/user 副本、零 append/零 surface-rebuild/零 loss', async () => {
  const base = await tempDir('cg-p3-rebuild-end-');
  const store = await MemoryStore.open({ rootDir: path.join(base, 'memory'), project: 'test-project' });
  try {
    const ctx = makeCtx();
    const audits = [];
    const guard = new CompressionGuard({
      resolveScope: () => ({
        mode: 'single-root', root: 'D:/work/p3-rebuild', cwd: '', governed: true,
        skipReason: null, unattributed: false,
      }),
      ctx,
      hostVersion: '0.2.1-rc.3',
      store,
      rootAudit: { append() {} },
      audit: { append(event, details) { audits.push({ event, details }); return true; } },
      rootId: 'root-p3-rebuild',
      projectRoot: 'D:/work/p3-rebuild',
      logger: ctx.logger,
    });
    guard.start();
    const built = buildCompaction({
      before: healthyMessages(),
      summary: FIVE_SECTION_SUMMARY,
      start: 0,
      end: 13,
      manual: true,
    });
    const session = liveSession(built);
    const handler = ctx.handlers[0].handler;
    handler(session, eventOf(built, 'compaction/start'));
    handler(session, eventOf(built, 'compaction/summary'));
    handler(session, checkpointOf(built));
    session.surface.nodes = [...built.postSurface];
    handler(session, eventOf(built, 'compaction/end'));
    const deadline = Date.now() + 2000;
    while (guard.status.lastReport === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await guard.flush().catch(() => {});
    }

    const report = guard.status.lastReport;
    assert.ok(report);
    assert.equal(report.checks.find((item) => item.name === 'latest-user-message').status, 'pass');
    const ruleCheck = report.checks.find((item) => item.name === 'rule-injection');
    assert.equal(ruleCheck?.status, 'skip', '用户 A：指令交宿主自愈，skip 而非 fail');
    assert.equal(ruleCheck.reason, 'host-self-heal');
    assert.equal(report.ok, true);

    const latestCheck = report.checks.find((item) => item.name === 'latest-user-message');
    assert.ok(latestCheck.coveredByProtection, 'latest-user-message 由既有 materialized 覆盖判据 pass');
    // 1.1.2：不重建任何原话/规则/系统副本，也不发任何 notice。
    assert.equal(session.appended.length, 0);
    assert.equal(session.appended.filter((item) => item.type === 'system/message').length, 0);
    assert.equal(session.appended.some((item) => item.data?.source?.form === 'surface-rebuild'), false);

    // 用户 A 后不再产生 pending 三态：无 skip/resolved/loss。
    assert.equal(audits.filter((item) => item.event === 'surface-rebuild-skipped').length, 0);
    assert.equal(audits.filter((item) => item.event === 'surface-rebuild-resolved').length, 0);
    assert.equal(audits.filter((item) => item.event === 'compaction-loss').length, 0);

    await guard.flush();
    guard.stop();
  } finally {
    await store.close().catch(() => {});
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
