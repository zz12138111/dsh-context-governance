/**
 * 摘要保留设置（T 天 / N 条）的共享受理层（REQ-20261225-01，FR-24～FR-32）。
 *
 * 唯一数据源是摘要核心 `createSummaryStore()` 的 per-session retention.json：
 * - 本层不复制、不缓存 T/N；每次读写都调同一个 core store；
 * - 不在 A1/A2/plugin-policy 或任何“全局默认”里写第二份；
 * - 命令 `/cg set summary.ttlDays=… summary.maxCount=…` / `summaryReset` 与设置页路由
 *   都调本服务的 get/set/reset，所以校验、持久化、重估清理和分层结果完全同一口径。
 *
 * 结果对象直接透传 core 的 setRetention/resetRetention/getRetention（含
 * retentionCommitted / cleanupCommitted / committed / changed 分层字段），
 * 调用方不可把 `retentionCommitted:true` 的半提交误报成“未写”或“全成功”。
 */

import {
  createSummaryStore,
  DEFAULT_RETENTION_T,
  DEFAULT_RETENTION_N,
} from './summary/index.js';
import { createSummaryAudit } from './summary-audit.js';

/** `/cg set` 中本会话摘要保留的两个键（沿用现有 key=value 的 dotted 命名）。 */
export const SUMMARY_RETENTION_TTL_KEY = 'summary.ttlDays';
export const SUMMARY_RETENTION_MAX_KEY = 'summary.maxCount';
/** 显式恢复本会话摘要默认值的动作：`/cg set summaryReset`（与 reset/clear 分开）。 */
export const SUMMARY_RETENTION_RESET_ACTION = 'summaryReset';
/** 审计来源字面；与 policy 的 session/plugin/project 层区分。 */
export const SUMMARY_RETENTION_SOURCE = 'summary-retention';

export const SUMMARY_RETENTION_KEYS = Object.freeze([
  SUMMARY_RETENTION_TTL_KEY,
  SUMMARY_RETENTION_MAX_KEY,
]);

/** 未单独设置时的有效默认（原值，不写入磁盘）。 */
export const SUMMARY_RETENTION_DEFAULTS = Object.freeze({
  T: DEFAULT_RETENTION_T,
  N: DEFAULT_RETENTION_N,
});

export function isSummaryRetentionKey(key) {
  return key === SUMMARY_RETENTION_TTL_KEY || key === SUMMARY_RETENTION_MAX_KEY;
}

/**
 * 构造共享受理服务。
 *
 * 接线方二选一（都只指向同一份摘要存储）：
 * - `{ store }`：传入已创建好的摘要 core store（推荐：摘要写入与保留设置同一实例/同一 rootDir）；
 * - `{ rootDir, clock?, io?, lockTimeoutMs?, acquireLock? }`：由本层创建 core store。
 *
 * `auditFor` 可选：`(sessionId) => ({ append(event, details) }) | null`。
 * 复用摘要审计适配（summary-audit.js）写 `summary-retention` / `summary-cleanup` 等白名单事件：
 * 含 action、分层提交字段、有效 T/N 原值及清理条数，不含正文或路径；审计失败不影响写入。
 */
export function createSummaryRetentionService({
  store = null,
  rootDir = null,
  clock = undefined,
  io = undefined,
  lockTimeoutMs = undefined,
  acquireLock = undefined,
  auditFor = null,
} = {}) {
  let core = store;
  if (core === null || core === undefined) {
    if (typeof rootDir !== 'string' || rootDir === '') {
      throw new TypeError('createSummaryRetentionService: store or rootDir required');
    }
    const options = { rootDir };
    if (clock !== undefined) options.clock = clock;
    if (io !== undefined) options.io = io;
    if (lockTimeoutMs !== undefined) options.lockTimeoutMs = lockTimeoutMs;
    if (acquireLock !== undefined) options.acquireLock = acquireLock;
    core = createSummaryStore(options);
  }
  if (typeof core.getRetention !== 'function' || typeof core.setRetention !== 'function'
    || typeof core.resetRetention !== 'function') {
    throw new TypeError('createSummaryRetentionService: summary core store API is incomplete');
  }

  /**
   * 失败结果的分层字段补全：core 的锁/规范化/未预期异常路径可能不带分层字段，
   * 此时结果只能按 unknown 呈现（不得让上层缺字段猜成“未写”）。成功/明确分层结果原样透传。
   */
  const normalizeResult = (result) => {
    if (result === null || typeof result !== 'object' || result.ok === true) return result;
    const next = { ...result };
    // 明确未开始写（非法输入 / 清理旧 temp 即失败且 writesAttempted:false）才是 false；
    // 其余缺字段（锁/规范化/任务内异常等可能已写后失败）只能按 unknown。
    const definitelyNotWritten = next.status === 'invalid'
      || (next.committed === false && next.writesAttempted === false);
    if (next.retentionCommitted === undefined) next.retentionCommitted = definitelyNotWritten ? false : 'unknown';
    if (next.cleanupCommitted === undefined) next.cleanupCommitted = definitelyNotWritten ? null : 'unknown';
    if (next.changed === undefined) next.changed = definitelyNotWritten ? false : 'unknown';
    if (next.committed === undefined) next.committed = definitelyNotWritten ? false : 'unknown';
    return next;
  };

  const auditRetentionResult = (sessionId, kind, result, { via = null } = {}) => {
    if (typeof auditFor !== 'function') return;
    try {
      const sink = auditFor(sessionId);
      const writer = createSummaryAudit({
        append: (event, details) => sink?.append?.(event, {
          ...details,
          ...(typeof via === 'string' && via !== '' ? { via } : {}),
        }),
      });
      writer.retention({ sessionId, action: kind === 'reset' ? 'reset-retention' : 'set-retention', result });
    } catch {
      /* 审计失败不影响设置写入结果 */
    }
  };

  return {
    rootDir: core.rootDir,
    /** 同一个 core store，供摘要写入/查询与接线共享（不要另建第二个库）。 */
    store: core,
    get: (sessionId) => core.getRetention(sessionId),
    async set(sessionId, values, { via = null } = {}) {
      const result = normalizeResult(await core.setRetention(sessionId, values));
      auditRetentionResult(sessionId, 'set', result, { via });
      return result;
    },
    async reset(sessionId, { via = null } = {}) {
      const result = normalizeResult(await core.resetRetention(sessionId));
      auditRetentionResult(sessionId, 'reset', result, { via });
      return result;
    },
  };
}
