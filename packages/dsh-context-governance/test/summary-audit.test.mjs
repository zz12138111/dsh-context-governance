/**
 * REQ-20261225-01 摘要审计适配（FR-33/FR-34，SC-20）。
 * 白名单只留元数据；合成敏感哨兵永不进审计；旧事件/白名单不回归；append 同步失败只丢审计不抛。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AUDIT_EVENTS, AUDIT_FIELD_WHITELIST, AuditLog, sanitizeAuditDetails } from '../src/audit.js';
import {
  auditToken,
  buildSummaryCleanupEvents,
  buildSummaryCleanupFailureEvent,
  buildSummaryQueryEvents,
  buildSummaryRetentionEvents,
  buildSummaryTouchEvents,
  buildSummaryWriteEvents,
  createSummaryAudit,
} from '../src/summary-audit.js';

const S1 = 'session-summary-audit-0001-aaaa';
const SECRET = 'sk-SYNTHETICONLYSENTINEL1234567890';
const BODY_SENTINEL = 'BODY_SENTINEL_ONLY_IN_SUMMARY_不进入审计';
const HASH_SENTINEL = 'a'.repeat(64);

function makeAudit() {
  const events = [];
  return {
    events,
    append(event, details) { events.push({ event, details }); return true; },
  };
}

test('新增摘要事件全部在 AUDIT_EVENTS；白名单旧字段不变且新增只元数据字段', () => {
  for (const event of [
    'summary-write', 'summary-write-failed', 'summary-write-dedup', 'summary-write-resend-deleted',
    'summary-cleanup', 'summary-cleanup-failed', 'summary-retention', 'summary-query-failed',
  ]) {
    assert.equal(AUDIT_EVENTS.includes(event), true, `${event} 应在 AUDIT_EVENTS`);
  }
  // 旧事件/旧字段保持
  for (const [key, kind] of Object.entries({
    sessionId: 'id', compactionId: 'id', cycle: 'id', id: 'id', ids: 'id-array', count: 'number',
    reason: 'text', code: 'text', status: 'text', trigger: 'text', detail: 'text',
    memoryMode: undefined,
  })) {
    if (kind === undefined) continue;
    assert.equal(AUDIT_FIELD_WHITELIST[key], kind, `旧字段 ${key} 类型不得改`);
  }
  assert.equal(AUDIT_FIELD_WHITELIST.title, undefined, '标题不得进审计白名单');
  assert.equal(AUDIT_FIELD_WHITELIST.text, undefined, '摘要正文不得有白名单字段');
  assert.equal(AUDIT_FIELD_WHITELIST.blocks, undefined);
  assert.equal(AUDIT_FIELD_WHITELIST.bodyHash, undefined);
  assert.equal(AUDIT_FIELD_WHITELIST.contentHash, undefined);
  for (const key of ['hostTime', 'generation', 'visible', 'committed', 'changed', 'retentionT', 'retentionN', 'explicitT', 'explicitN', 'retentionCommitted', 'cleanupCommitted', 'total', 'cycles', 'reasons']) {
    assert.ok(AUDIT_FIELD_WHITELIST[key], `新增字段 ${key} 应在白名单`);
  }
});

test('写入成功/失败/去重/已删重送：元数据完整且白名单丢弃正文、片段、hash、错误自由文本', () => {
  const write = buildSummaryWriteEvents({
    sessionId: S1, cycle: 'cycle-1', hostTime: 1800000000000, trigger: 'compaction',
    result: {
      ok: true, status: 'success', committed: true, visible: true, generation: 2,
      entry: { id: 'SUM-1111', type: '摘要', title: '摘要', cycle: 'cycle-1', hostTime: 1800000000000 },
      removed: [{ id: 'SUM-0000', cycle: 'old-cycle', hostTime: 1799999999000, reason: 'ttl' }],
      text: BODY_SENTINEL, blocks: [{ type: 'text', text: BODY_SENTINEL }],
      snippet: '片段', bodyHash: HASH_SENTINEL, hash: HASH_SENTINEL,
    },
  });
  const [success, cleanup] = write;
  assert.equal(success.event, 'summary-write');
  assert.deepEqual(success.details, {
    sessionId: S1, trigger: 'compaction', cycle: 'cycle-1', hostTime: 1800000000000,
    id: 'SUM-1111', count: 1, visible: true, generation: 2, status: 'success',
  });
  assert.equal(cleanup.event, 'summary-cleanup');
  assert.equal(cleanup.details.count, 1);
  assert.deepEqual(cleanup.details.ids, ['SUM-0000']);
  assert.deepEqual(cleanup.details.cycles, ['old-cycle']);
  assert.deepEqual(cleanup.details.reasons, ['ttl']);
  for (const event of write) {
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes(BODY_SENTINEL), false);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(serialized.includes(HASH_SENTINEL), false);
  }
  // 未知字段/正文样式字段即使伪造在结果里也不会进 details（旧 detail 字段白名单保留给普通审计，摘要 helper 从不填它）
  assert.equal('detail' in success.details, false);
  const injected = sanitizeAuditDetails({ ...success.details, text: BODY_SENTINEL, blocks: [], hash: HASH_SENTINEL, unknown: 'x' });
  assert.equal(JSON.stringify(injected).includes(BODY_SENTINEL), false);
  assert.equal('hash' in injected, false);
  assert.equal('unknown' in injected, false);

  const failed = buildSummaryWriteEvents({
    sessionId: S1, cycle: 'cycle-2', hostTime: 1800000001000,
    result: {
      ok: false, status: 'uncommitted-failed', reason: 'rename:EPERM', committed: false,
      error: new Error(`rename failed for ${BODY_SENTINEL} ${SECRET}`),
      message: `save failed ${SECRET}`, text: BODY_SENTINEL,
    },
  })[0];
  assert.equal(failed.event, 'summary-write-failed');
  assert.equal(failed.details.reason, 'rename:EPERM');
  assert.equal(failed.details.committed, 'false');
  assert.equal(failed.details.cycle, 'cycle-2');
  assert.equal(JSON.stringify(failed).includes(SECRET), false);
  assert.equal(JSON.stringify(failed).includes(BODY_SENTINEL), false);
  const thrown = buildSummaryWriteEvents({ sessionId: S1, cycle: 'cycle-3', error: { code: 'EIO', message: `free ${SECRET}` } })[0];
  assert.equal(thrown.event, 'summary-write-failed');
  assert.equal(thrown.details.code, 'EIO');
  assert.equal(thrown.details.reason, 'thrown');
  assert.equal(JSON.stringify(thrown).includes(SECRET), false);

  const dedup = buildSummaryWriteEvents({
    sessionId: S1, cycle: 'cycle-1',
    result: { ok: true, status: 'already', kind: 'existing', entry: { id: 'SUM-1111', cycle: 'cycle-1', hostTime: 1800000000000, text: BODY_SENTINEL }, removed: [] },
  })[0];
  assert.equal(dedup.event, 'summary-write-dedup');
  assert.equal(dedup.details.id, 'SUM-1111');
  assert.equal(dedup.details.kind, 'existing');
  assert.equal(JSON.stringify(dedup).includes(BODY_SENTINEL), false);

  const deleted = buildSummaryWriteEvents({
    sessionId: S1, cycle: 'cycle-deleted',
    result: { ok: true, status: 'already', kind: 'deleted', cycle: 'cycle-deleted', removed: [{ id: 'SUM-old', cycle: 'c0', reason: 'count' }] },
  });
  assert.equal(deleted[0].event, 'summary-write-resend-deleted');
  assert.equal(deleted[0].details.cycle, 'cycle-deleted');
  assert.equal(deleted[0].details.kind, 'deleted');
  assert.equal(deleted[1].event, 'summary-cleanup');
});

test('清理事件：ttl/count 原因、count/total/seq、30 条分块；失败无自由文本；touch/query/retention 映射', () => {
  const removed = Array.from({ length: 35 }, (_, i) => ({ id: `SUM-${i}`, cycle: `cyc-${i}`, hostTime: 1800000000000 + i, reason: i % 2 === 0 ? 'ttl' : 'count' }));
  const chunks = buildSummaryCleanupEvents({ sessionId: S1, trigger: 'query', removed });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].event, 'summary-cleanup');
  assert.equal(chunks[0].details.count, 30);
  assert.equal(chunks[0].details.total, 35);
  assert.equal(chunks[0].details.seq, 0);
  assert.equal(chunks[0].details.ids.length, 30);
  assert.equal(chunks[0].details.reasons[0], 'ttl');
  assert.equal(chunks[0].details.reasons[1], 'count');
  assert.equal(chunks[1].details.count, 5);
  assert.equal(chunks[1].details.total, 35);
  assert.equal(chunks[1].details.seq, 30);
  assert.equal(chunks[1].details.ids[0], 'SUM-30');

  const failure = buildSummaryCleanupFailureEvent({
    sessionId: S1, trigger: 'touch',
    result: { ok: false, status: 'failure', reason: 'state-corrupt', committed: 'unknown', message: `free ${SECRET} ${BODY_SENTINEL}`, error: new Error(SECRET) },
  });
  assert.equal(failure.event, 'summary-cleanup-failed');
  assert.equal(failure.details.reason, 'state-corrupt');
  assert.equal(JSON.stringify(failure).includes(SECRET), false);
  assert.equal(JSON.stringify(failure).includes(BODY_SENTINEL), false);

  const touch = buildSummaryTouchEvents({ sessionId: S1, result: { ok: true, status: 'success', removed } });
  assert.equal(touch.length, 2);
  assert.equal(touch[0].details.trigger, 'touch');

  const failedTouch = buildSummaryTouchEvents({ sessionId: S1, result: { ok: false, status: 'failure', reason: 'lock-timeout' } });
  assert.equal(failedTouch[0].event, 'summary-cleanup-failed');

  const retention = buildSummaryRetentionEvents({
    sessionId: S1, action: 'set',
    result: { ok: true, status: 'success', T: '9007199254740993', N: '100000000000000000000', explicitT: true, explicitN: true, changed: true, retentionCommitted: true, cleanupCommitted: true, removed: [{ id: 'SUM-9', cycle: 'c9', reason: 'ttl' }] },
  });
  assert.equal(retention[0].event, 'summary-retention');
  assert.equal(retention[0].details.retentionT, '9007199254740993');
  assert.equal(retention[0].details.retentionN, '100000000000000000000');
  assert.equal(retention[0].details.changed, 'true');
  assert.equal(retention[0].details.count, 1);
  assert.equal(retention[1].event, 'summary-cleanup');
  assert.equal(retention[1].details.trigger, 'set-retention');

  const reset = buildSummaryRetentionEvents({
    sessionId: S1, action: 'reset',
    result: { ok: false, status: 'cleanup-failed', reason: 'rename:EPERM', changed: true, retentionCommitted: true, cleanupCommitted: false, T: '30', N: '100', explicitT: false, explicitN: false, removed: [] },
  });
  assert.equal(reset[0].details.action, 'reset');
  assert.equal(reset[0].details.retentionCommitted, 'true');
  assert.equal(reset[0].details.cleanupCommitted, 'false');
  assert.equal(reset.some((event) => event.event === 'summary-cleanup-failed'), true);
});

test('query 事件：成功仅清理、失败 summary-query-failed；错误自由文本与泄漏 entries 不入审计', () => {
  const ok = buildSummaryQueryEvents({
    sessionId: S1, result: { ok: true, status: 'success', count: 1, total: 1, entries: [{ id: 'SUM-1', text: BODY_SENTINEL }], removed: [{ id: 'SUM-0', cycle: 'c0', reason: 'ttl' }], text: BODY_SENTINEL },
  });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].event, 'summary-cleanup');
  assert.equal(JSON.stringify(ok).includes(BODY_SENTINEL), false);

  const failed = buildSummaryQueryEvents({
    sessionId: S1, result: { ok: false, status: 'failure', reason: 'state-corrupt', committed: 'unknown', entries: [{ text: BODY_SENTINEL }], detail: BODY_SENTINEL, message: SECRET },
  });
  assert.equal(failed[0].event, 'summary-query-failed');
  assert.equal(failed[0].details.reason, 'state-corrupt');
  assert.equal(failed.some((event) => event.event === 'summary-cleanup-failed'), true);
  assert.equal(JSON.stringify(failed).includes(BODY_SENTINEL), false);
  assert.equal(JSON.stringify(failed).includes(SECRET), false);

  const invalid = buildSummaryQueryEvents({ sessionId: S1, result: { ok: false, status: 'invalid', reason: 'invalid-filter' } });
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].event, 'summary-query-failed');

  // 缺依赖/不可用（status:'unavailable'）：只发 query-failed，不误报清理失败；code/reason 仅安全 token。
  const unavailable = buildSummaryQueryEvents({
    sessionId: S1,
    result: { ok: false, status: 'unavailable', reason: 'summary-unavailable', code: 'summary-store-unavailable', detail: BODY_SENTINEL, message: SECRET },
  });
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].event, 'summary-query-failed');
  assert.equal(unavailable[0].details.status, 'unavailable');
  assert.equal(unavailable[0].details.code, 'summary-store-unavailable');
  assert.equal(JSON.stringify(unavailable).includes(BODY_SENTINEL), false);
  assert.equal(JSON.stringify(unavailable).includes(SECRET), false);
});

test('真实 AuditLog JSONL：写入/失败/清理/去重/保留可追溯，敏感哨兵与正文、hash 不在文件里', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-summary-audit-jsonl-'));
  try {
    const file = path.join(dir, 'audit.jsonl');
    const log = new AuditLog({ file });
    const helper = createSummaryAudit(log);
    assert.equal(helper.write({
      sessionId: S1, cycle: 'cycle-1', hostTime: 1800000000000,
      result: { ok: true, status: 'success', visible: true, generation: 1, entry: { id: 'SUM-1', cycle: 'cycle-1', hostTime: 1800000000000 }, removed: [], text: BODY_SENTINEL },
    }), true);
    assert.equal(helper.write({ sessionId: S1, cycle: 'cycle-2', result: { ok: false, status: 'uncommitted-failed', reason: 'rename:EPERM', committed: false, text: BODY_SENTINEL } }), true);
    assert.equal(helper.write({ sessionId: S1, cycle: 'cycle-1', result: { ok: true, status: 'already', kind: 'existing', entry: { id: 'SUM-1', cycle: 'cycle-1', hostTime: 1800000000000 }, removed: [] } }), true);
    assert.equal(helper.cleanup({ sessionId: S1, trigger: 'touch', removed: [{ id: 'SUM-2', cycle: 'cycle-2', reason: 'ttl' }] }), true);
    assert.equal(helper.retention({ sessionId: S1, action: 'set', result: { ok: true, T: '7', N: '10', explicitT: true, explicitN: true, changed: true, retentionCommitted: true, cleanupCommitted: true, removed: [] } }), true);
    const raw = await fs.readFile(file, 'utf8');
    const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => row.event), ['summary-write', 'summary-write-failed', 'summary-write-dedup', 'summary-cleanup', 'summary-retention']);
    assert.equal(rows[0].cycle, 'cycle-1');
    assert.equal(rows[0].hostTime, 1800000000000);
    assert.equal(rows[0].visible, true);
    assert.equal(rows[1].reason, 'rename:EPERM');
    assert.equal(rows[2].kind, 'existing');
    assert.equal(rows[3].reasons[0], 'ttl');
    assert.equal(rows[4].retentionT, '7');
    for (const forbidden of [BODY_SENTINEL, SECRET, HASH_SENTINEL, '摘要正文']) {
      assert.equal(raw.includes(forbidden), false, `审计文件不应包含 ${forbidden}`);
    }
    assert.equal(rows.every((row) => typeof row.ts === 'string'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('审计 append 同步抛错/返回 false 只丢审计不抛；helper 返回 false 且不影响结果', () => {
  const throwing = { append() { throw new Error('disk full'); } };
  const h1 = createSummaryAudit(throwing);
  assert.doesNotThrow(() => h1.write({ sessionId: S1, cycle: 'c1', result: { ok: true, status: 'success', entry: { id: 'SUM-1' }, removed: [] } }));
  assert.equal(h1.write({ sessionId: S1, cycle: 'c1', result: { ok: true, status: 'success', entry: { id: 'SUM-1' }, removed: [] } }), false);
  assert.equal(h1.cleanup({ sessionId: S1, removed: [{ id: 'SUM-1', cycle: 'c1', reason: 'ttl' }] }), false);
  assert.equal(h1.retention({ sessionId: S1, action: 'reset', result: { ok: true, T: '30', N: '100', removed: [] } }), false);
  assert.equal(h1.query({ sessionId: S1, result: { ok: false, status: 'failure', reason: 'state-corrupt' } }), false);
  const refusing = { append() { return false; } };
  assert.equal(createSummaryAudit(refusing).touch({ sessionId: S1, result: { ok: false, status: 'failure', reason: 'x' } }), false);
  assert.equal(createSummaryAudit(null).write({ sessionId: S1, cycle: 'c1', result: { ok: true, status: 'success', entry: { id: 'SUM-1' }, removed: [] } }), false);
});

test('敏感形态：token 化 reason/code 遇凭据形态回落 unknown；id 字段按既有 audit 脱敏；旧事件白名单不变', () => {
  assert.equal(auditToken(`password: ${SECRET}`), 'unknown');
  assert.equal(auditToken(`sk-${'A'.repeat(30)}`), 'unknown');
  assert.equal(auditToken('rename:EPERM'), 'rename:EPERM');
  const failure = buildSummaryCleanupFailureEvent({
    sessionId: S1, trigger: 'query', result: { ok: false, status: 'failure', reason: `token ${SECRET}`, code: `ghp_${'b'.repeat(30)}`, committed: 'unknown' },
  });
  assert.equal(failure.details.reason, 'unknown');
  assert.equal('code' in failure.details, false);
  assert.equal(JSON.stringify(failure).includes(SECRET), false);

  const old = sanitizeAuditDetails({
    sessionId: 's-old', cycle: 'c-old', compactionId: 'cmp-1', id: 'MEM-20260101-001',
    ids: ['MEM-20260101-001'], count: 2, reason: 'old-reason', code: 'OLD_CODE', status: 'active', detail: 'old ordinary detail allowed',
    unknownNewField: 'drop',
  });
  assert.equal(old.sessionId, 's-old');
  assert.equal(old.cycle, 'c-old');
  assert.deepEqual(old.ids, ['MEM-20260101-001']);
  assert.equal(old.count, 2);
  assert.equal(old.detail, 'old ordinary detail allowed');
  assert.equal('unknownNewField' in old, false);
});
