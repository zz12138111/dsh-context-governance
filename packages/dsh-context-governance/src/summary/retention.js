/**
 * 摘要保留设置（T 天 / N 条）的纯值语义。
 *
 * 输入表示（冻结）：T、N 只收“规范十进制正整数字符串” `/^[1-9][0-9]*$/`。
 * - 不收 number / bigint / 带符号 / 带空白 / 前导零 / 小数点 / 指数 / 空串。
 * - 字符串本身即原值；不 Number()、不 parseInt、不 Date；BigInt 只用于比较。
 * - 无固定业务上限。
 */

import {
  DAY_MS,
  DEFAULT_RETENTION_T,
  DEFAULT_RETENTION_N,
} from './constants.js';

const POSITIVE_DECIMAL = /^[1-9][0-9]*$/;

/** 是否为规范十进制正整数字符串。 */
export function isRetentionDecimal(value) {
  return typeof value === 'string' && POSITIVE_DECIMAL.test(value);
}

/**
 * T 天 → 毫秒阈值（BigInt）。
 * 非法值返回 null；合法值永不溢出、不饱和、不改变原值。
 */
export function retentionThresholdMs(T) {
  if (!isRetentionDecimal(T)) return null;
  return BigInt(T) * DAY_MS;
}

/**
 * 把显式覆盖（可为 null/undefined）解析为有效值。
 * 不写回、不把默认值当成显式值。
 */
export function effectiveRetention(record) {
  const explicitT = typeof record?.T === 'string';
  const explicitN = typeof record?.N === 'string';
  return {
    T: explicitT ? record.T : DEFAULT_RETENTION_T,
    N: explicitN ? record.N : DEFAULT_RETENTION_N,
    explicitT,
    explicitN,
  };
}

/**
 * 从该会话 live 里按 hostTime 最旧整条删除，直到 T、N 两条件同时满足。
 *
 * - 排序：hostTime 升序；同刻以 live 数组原有次序稳定破同（不承诺业务上的同刻先后）。
 * - 到期边界：`nowMs - hostTime >= T * 86400000n` 即到期（保留期严格小于 T 天）。
 * - N：`剩余条数 > N` 即超量；N 为任意大整数字符串，比较用 BigInt。
 * - 只用 BigInt 比较，不做 Date 运算、不把 T 转 Number。
 *
 * @param {Array<{id:string,hostTime:number}>} live
 * @param {{T:string,N:string,nowMs:number}} options
 * @returns {{keep: Array, remove: Array<{entry:object, reason:'ttl'|'count'}>}}
 *   remove 为最旧优先顺序；reason 只用于上层审计，不落盘。
 */
export function planPrune(live, { T, N, nowMs }) {
  const threshold = retentionThresholdMs(T);
  if (threshold === null) throw new TypeError('planPrune: invalid T');
  if (!isRetentionDecimal(N)) throw new TypeError('planPrune: invalid N');
  if (!Number.isSafeInteger(nowMs)) throw new TypeError('planPrune: invalid nowMs');
  const nMax = BigInt(N);
  const nowBig = BigInt(nowMs);
  const ordered = live
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.hostTime - b.entry.hostTime) || (a.index - b.index));
  const removed = [];
  let remaining = ordered.length;
  for (const { entry } of ordered) {
    if (remaining === 0) break;
    const expired = (nowBig - BigInt(entry.hostTime)) >= threshold;
    const overCount = BigInt(remaining) > nMax;
    if (!expired && !overCount) break;
    removed.push({ entry, reason: expired ? 'ttl' : 'count' });
    remaining -= 1;
  }
  if (removed.length === 0) return { keep: live, remove: [] };
  const removedIds = new Set(removed.map(({ entry }) => entry.id));
  return {
    keep: live.filter((entry) => !removedIds.has(entry.id)),
    remove: removed,
  };
}
