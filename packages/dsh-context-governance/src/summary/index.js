/** 摘要检查点记忆核心域公开出口（供上层接线）。 */
export {
  createSummaryStore,
  summarySessionDir,
  summaryBlocksOf,
  visibleTextOf,
  SUMMARY_TYPE,
  SUMMARY_TITLE,
  DEFAULT_RETENTION_T,
  DEFAULT_RETENTION_N,
} from './store.js';
export { SUMMARY_STATUS, DAY_MS, STATE_FILE_NAME, RETENTION_FILE_NAME } from './constants.js';
export {
  isRetentionDecimal,
  retentionThresholdMs,
  effectiveRetention,
  planPrune,
} from './retention.js';
export { commitFileAtomic, nodeIo, sweepTemps } from './atomic.js';
export { acquireSummaryLock, summaryLockScope, summaryPipeName } from './lock.js';
export { canonicalRootInfo, normalizeRootKey } from './paths.js';
