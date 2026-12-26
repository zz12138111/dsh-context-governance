/**
 * 摘要检查点审计适配（REQ-20261225-01 FR-33/FR-34，SC-20）。
 *
 * 边界：
 * - 只把 summary core 的定位/结果元数据映射为 audit.js 已白名单事件；
 * - 不传摘要正文、正文片段、标题、blocks、正文 hash，也不传 error.message 自由文本；
 * - 字符串原因/状态/触发点只接受短 token（字母数字与 `_ . : / + -`），其余落为 `unknown`；
 * - 沿用现有 AuditLog（同步 JSONL、白名单、脱敏、失败降级），不另建审计体系。
 *
 * 上层可直接用纯事件构造器，或用 createSummaryAudit(audit) 的便捷方法：
 *   audit.write({sessionId, cycle, hostTime, trigger, result})   // append 结果
 *   audit.cleanup({sessionId, trigger, removed})                 // 清理成功结果
 *   audit.cleanupFailure({sessionId, trigger, result})           // 清理失败结果
 *   audit.retention({sessionId, action, result})                 // setRetention/resetRetention 结果
 *   audit.touch({sessionId, trigger, result})                    // touch 结果
 *   audit.query({sessionId, result})                             // query 结果
 * 每个方法返回 boolean（所有 append 均成功才 true）；audit.append 抛错或返回 false 都只表示审计丢失，绝不抛出。
 */

import { detectSensitive } from './memory/contract.js';

const MAX_CHUNK = 30;
const TOKEN_RE = /^[A-Za-z0-9_.:/+-]{1,120}$/;

/** 审计可接受的安全 token；不安全的自由文本一律落为 fallback。 */
export function auditToken(value, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (detectSensitive(text) !== null) return fallback;
  return TOKEN_RE.test(text) ? text : fallback;
}

function optionalToken(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (detectSensitive(text) !== null) return undefined;
  return TOKEN_RE.test(text) ? text : undefined;
}

function scalarText(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return optionalToken(value);
  if (value === null) return 'null';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value) {
  return typeof value === 'boolean' ? value : undefined;
}

function stringValue(value) {
  return typeof value === 'string' ? value : undefined;
}

/** 定位身份（会话/条目/周期）沿用既有 id 口径；若意外含凭据形态，按既有审计口径替换。 */
function identifier(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '') return undefined;
  const hit = detectSensitive(text);
  if (hit !== null) return `[redacted:${hit}]`;
  return text.slice(0, 120);
}

function compact(details) {
  const out = {};
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function failureFields(result) {
  return compact({
    status: optionalToken(result?.status) ?? 'failure',
    reason: optionalToken(result?.reason) ?? 'unknown',
    code: optionalToken(result?.code ?? result?.detail ?? result?.errorCode),
    committed: scalarText(result?.committed),
  });
}

/** 清理成功结果 → `summary-cleanup` 事件（每 30 条一事件，seq 为 0 基偏移，total 为完整条数）。 */
export function buildSummaryCleanupEvents({ sessionId, trigger = 'touch', removed } = {}) {
  const list = Array.isArray(removed) ? removed : [];
  const rows = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    rows.push({
      id: identifier(item.id),
      cycle: identifier(item.cycle),
      reason: auditToken(item.reason, 'unknown'),
    });
  }
  const events = [];
  for (let offset = 0; offset < rows.length; offset += MAX_CHUNK) {
    const chunk = rows.slice(offset, offset + MAX_CHUNK);
    events.push({
      event: 'summary-cleanup',
      details: compact({
        sessionId: identifier(sessionId),
        trigger: auditToken(trigger, 'unknown'),
        count: chunk.length,
        total: rows.length,
        seq: offset,
        ids: chunk.map((row) => row.id),
        cycles: chunk.map((row) => row.cycle),
        reasons: chunk.map((row) => row.reason),
      }),
    });
  }
  return events;
}

/** 清理失败结果 → `summary-cleanup-failed`（不含任何正文/自由错误文本）。 */
export function buildSummaryCleanupFailureEvent({ sessionId, trigger = 'touch', result } = {}) {
  return {
    event: 'summary-cleanup-failed',
    details: compact({
      sessionId: identifier(sessionId),
      trigger: auditToken(trigger, 'unknown'),
      ...failureFields(result),
    }),
  };
}

/**
 * append 结果 → 写入/失败/去重/已删重送事件；成功或 already 结果携带的 removed 另发清理事件。
 * 入参 result 为 core append 的返回；若上层捕获到异常，可传 {error}，只取其 code，不读 message。
 */
export function buildSummaryWriteEvents({ sessionId, cycle, hostTime, trigger = 'compaction', result, error } = {}) {
  let outcome = result;
  if (outcome === undefined && error !== undefined) {
    const code = optionalToken(error?.code);
    outcome = { ok: false, status: 'failure', reason: 'thrown', ...(code === undefined ? {} : { code }) };
  }
  const baseCycle = identifier(cycle) ?? identifier(outcome?.entry?.cycle) ?? identifier(outcome?.cycle);
  const baseHostTime = finiteNumber(hostTime) ?? finiteNumber(outcome?.entry?.hostTime);
  if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
    return [{
      event: 'summary-write-failed',
      details: compact({
        sessionId: identifier(sessionId),
        trigger: auditToken(trigger, 'compaction'),
        cycle: baseCycle,
        hostTime: baseHostTime,
        ...failureFields(outcome),
      }),
    }];
  }
  if (outcome.status === 'already') {
    const common = compact({
      sessionId: identifier(sessionId),
      trigger: auditToken(trigger, 'compaction'),
      cycle: baseCycle,
      kind: optionalToken(outcome.kind) ?? 'existing',
    });
    const events = [];
    if (outcome.kind === 'deleted') {
      events.push({ event: 'summary-write-resend-deleted', details: common });
    } else {
      events.push({
        event: 'summary-write-dedup',
        details: compact({
          ...common,
          id: identifier(outcome.entry?.id),
          hostTime: finiteNumber(outcome.entry?.hostTime) ?? baseHostTime,
        }),
      });
    }
    events.push(...buildSummaryCleanupEvents({ sessionId, trigger, removed: outcome.removed }));
    return events;
  }
  const events = [{
    event: 'summary-write',
    details: compact({
      sessionId: identifier(sessionId),
      trigger: auditToken(trigger, 'compaction'),
      cycle: baseCycle,
      hostTime: finiteNumber(outcome.entry?.hostTime) ?? baseHostTime,
      id: identifier(outcome.entry?.id),
      count: 1,
      visible: booleanValue(outcome.visible),
      generation: finiteNumber(outcome.generation),
      status: optionalToken(outcome.status) ?? 'success',
    }),
  }];
  events.push(...buildSummaryCleanupEvents({ sessionId, trigger, removed: outcome.removed }));
  return events;
}

/** setRetention/resetRetention 结果 → `summary-retention` + 清理/清理失败事件。 */
export function buildSummaryRetentionEvents({ sessionId, action, result } = {}) {
  const normalizedAction = action === 'reset' || action === 'reset-retention' ? 'reset' : 'set';
  const trigger = normalizedAction === 'reset' ? 'reset-retention' : 'set-retention';
  const removedCount = Array.isArray(result?.removed) ? result.removed.length : undefined;
  const ok = result?.ok === true;
  const events = [{
    event: 'summary-retention',
    details: compact({
      sessionId: identifier(sessionId),
      action: normalizedAction,
      trigger,
      status: optionalToken(result?.status) ?? (ok ? 'success' : 'failure'),
      ...(ok ? {} : failureFields(result)),
      changed: scalarText(result?.changed),
      retentionCommitted: scalarText(result?.retentionCommitted),
      cleanupCommitted: scalarText(result?.cleanupCommitted),
      retentionT: optionalToken(result?.T),
      retentionN: optionalToken(result?.N),
      explicitT: booleanValue(result?.explicitT),
      explicitN: booleanValue(result?.explicitN),
      count: removedCount,
    }),
  }];
  if (result?.ok === true) {
    events.push(...buildSummaryCleanupEvents({ sessionId, trigger, removed: result.removed }));
  } else if (result?.cleanupCommitted === false || result?.cleanupCommitted === 'unknown') {
    events.push(buildSummaryCleanupFailureEvent({ sessionId, trigger, result }));
  }
  return events;
}

/** touch 结果 → 清理/清理失败事件。 */
export function buildSummaryTouchEvents({ sessionId, trigger = 'touch', result } = {}) {
  if (result?.ok === true) {
    return buildSummaryCleanupEvents({ sessionId, trigger, removed: result.removed });
  }
  return [buildSummaryCleanupFailureEvent({ sessionId, trigger, result })];
}

/**
 * query 结果 → 成功时仅清理事件；失败时 `summary-query-failed`（非 invalid 还记清理失败）。
 * 失败结果若夹带 entries/text 等字段一律不读。
 */
export function buildSummaryQueryEvents({ sessionId, trigger = 'query', result } = {}) {
  if (result?.ok === true) {
    return buildSummaryCleanupEvents({ sessionId, trigger, removed: result.removed });
  }
  const events = [{
    event: 'summary-query-failed',
    details: compact({
      sessionId: identifier(sessionId),
      trigger: auditToken(trigger, 'query'),
      ...failureFields(result),
    }),
  }];
  if (result?.status !== 'invalid' && result?.status !== 'unavailable') {
    events.push(buildSummaryCleanupFailureEvent({ sessionId, trigger, result }));
  }
  return events;
}

/**
 * 包装现有 audit 对象（AuditLog 或仅 {append} 的桩）。
 * 审计 append 抛错/返回 false 都只是 false，不影响摘要写入/清理/查询结果。
 */
export function createSummaryAudit(audit) {
  const emit = (events) => {
    let allOk = true;
    for (const item of events) {
      try {
        if (audit?.append?.(item.event, item.details) !== true) allOk = false;
      } catch {
        allOk = false;
      }
    }
    return allOk;
  };
  return {
    write: (input) => emit(buildSummaryWriteEvents(input)),
    cleanup: (input) => emit(buildSummaryCleanupEvents(input)),
    cleanupFailure: (input) => emit([buildSummaryCleanupFailureEvent(input)]),
    retention: (input) => emit(buildSummaryRetentionEvents(input)),
    touch: (input) => emit(buildSummaryTouchEvents(input)),
    query: (input) => emit(buildSummaryQueryEvents(input)),
  };
}
