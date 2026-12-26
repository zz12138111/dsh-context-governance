/**
 * 摘要检查点记忆核心域（summary core）常量。
 *
 * 本目录只提供纯 Node ESM 的存储/保留值/锁核心；不接宿主 UI、不读进程全局状态、
 * 不写审计、不改普通 MemoryStore。上层接线负责：闭合判定、会话资格、审计与 mem_query 入口。
 */

/** 固定独立类型：不属于普通记忆七类，也不经普通 mem_write 写入。 */
export const SUMMARY_TYPE = '摘要';
/** 标题固定且不承载任何正文。 */
export const SUMMARY_TITLE = '摘要';
export const SUMMARY_STATUS = 'active';

/** 未显式设置时的有效默认值（规范十进制字符串）。 */
export const DEFAULT_RETENTION_T = '30';
export const DEFAULT_RETENTION_N = '100';

/** T 的单位是天；换算全程 BigInt，绝不经 Date/Number 时间运算。 */
export const DAY_MS = 86400000n;

export const SUMMARY_STATE_VERSION = 1;
export const SUMMARY_RETENTION_VERSION = 1;

export const STATE_FILE_NAME = 'state.json';
export const RETENTION_FILE_NAME = 'retention.json';
