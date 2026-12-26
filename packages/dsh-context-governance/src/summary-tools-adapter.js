/**
 * mem_query 摘要检查点适配（REQ-20261225-01 FR-11/14/15/16/17/23/25，SC-10/13/14/19）。
 *
 * 与普通 MemoryStore / 会话指针库完全分开：
 * - 显式 `type:'摘要'` 走本适配（可只筛摘要）；
 * - 无 type 但 `ids` 含摘要 id（SUM-…）也走本适配（FR-15/16 的 ids 全文展开不要求同时带 type）；
 * - 其他查询（无 type 且无摘要 ids、普通 type、无摘要依赖）原样走原工具逻辑，摘要不会混入普通列表/计数。
 *
 * 上层接线：createMemoryTools(store, { resolveSummaryStore: (exec) => summaryStore | null })
 * 或 createSummaryTools(summaryStore) 取得独立查询入口（不注册新工具）。
 * 不读进程全局状态；store 由调用方按会话/根注入。
 */

import { SUMMARY_TYPE } from './summary/constants.js';
import { buildSummaryQueryEvents, createSummaryAudit } from './summary-audit.js';

const MAX_IDS = 20;

/** 摘要 core 生成的条目 id 前缀（SUM-<uuid>）；普通 MemoryStore/指针库的 id 为 MEM-…。 */
export const SUMMARY_ID_PREFIX = 'SUM-';

/** 是否摘要条目 id。 */
export function isSummaryId(id) {
  return typeof id === 'string' && id.startsWith(SUMMARY_ID_PREFIX);
}

/** 把一次 ids 查询拆成摘要 id 与普通 id（顺序保持；非字符串归普通，交原路径原样处理）。 */
export function splitSummaryIds(ids) {
  const list = Array.isArray(ids) ? ids : [];
  return {
    summaryIds: list.filter(isSummaryId),
    ordinaryIds: list.filter((id) => !isSummaryId(id)),
  };
}

/**
 * 摘要查询路由：
 * - 'type'：显式 type:'摘要'（列表/按类型筛摘要；带 ids 也展开摘要）；
 * - 'ids'：无 type 且 ids 含至少一个摘要 id（可能混合普通 id，由 mem-tools 拆分合并）；
 * - null：其余完全走原普通查询（无 type 的非摘要 ids、普通 type、列表）。
 */
export function summaryQueryKind(args) {
  if (args === null || typeof args !== 'object') return null;
  if (args.type === SUMMARY_TYPE) return 'type';
  if (args.type === undefined && Array.isArray(args.ids) && args.ids.some(isSummaryId)) return 'ids';
  return null;
}

/** 是否需要进入摘要查询域（type:'摘要' 或无 type 的摘要 ids）。普通 type 值返回 false。 */
export function isSummaryQuery(args) {
  return summaryQueryKind(args) !== null;
}

/** 当前 exec 的完整会话 id；没有非空字符串则 null（fail-closed）。 */
export function summarySessionIdOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

function clampLimit(limit) {
  return Math.min(Math.max(Number(limit ?? 20) || 20, 1), 100);
}

/** 列表项只含定位元数据；绝不带 text/detail/blocks。 */
function publicListMeta(entry) {
  return {
    id: entry.id,
    type: entry.type,
    title: entry.title,
    status: entry.status,
    cycle: entry.cycle,
    hostTime: entry.hostTime,
  };
}

/**
 * 仅 ids 详情的对外映射：沿用普通工具已有的 `detail` 渲染槽（原 render 遇 detail 会打印全文）。
 * 同时带上 core 的 `text`/`blocks` 供程序化取全文；原 render 只看 `detail`。
 * 列表绝不映射 detail/text/blocks。
 */
function publicDetail(entry) {
  return {
    ...publicListMeta(entry),
    detail: typeof entry.text === 'string' ? entry.text : '',
    text: typeof entry.text === 'string' ? entry.text : '',
    ...(Array.isArray(entry.blocks) ? { blocks: entry.blocks } : {}),
  };
}

function failureError(result) {
  const status = typeof result?.status === 'string' && result.status !== '' ? result.status : 'failure';
  const reason = typeof result?.reason === 'string' && result.reason !== '' ? result.reason : 'unknown';
  return new Error(`[SUMMARY_QUERY_FAILED] ${status}: ${reason}`);
}

/**
 * 摘要查询缺依赖/不可用：显式失败（不伪装“无摘要”的空成功），并先写脱敏的
 * summary-query-failed 审计（status:'unavailable' 只发 query-failed，不误报 cleanup-failed）。
 */
export function summaryUnavailableError({
  sessionId,
  audit,
  code = 'summary-store-unavailable',
  reason = 'summary-unavailable',
  message = 'summary store is unavailable',
} = {}) {
  const safeCode = typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(code)
    ? code : 'summary-store-unavailable';
  try {
    createSummaryAudit(audit).query({
      sessionId,
      trigger: 'query',
      result: { ok: false, status: 'unavailable', reason, code: safeCode },
    });
  } catch { /* 审计失败不影响显式拒绝 */ }
  const error = new Error(`[SUMMARY_UNAVAILABLE] ${message} (${safeCode})`);
  error.code = 'SUMMARY_UNAVAILABLE';
  return error;
}

/**
 * 执行一次摘要查询：
 * - 调用方保证只有摘要路由（type:'摘要' 或无 type 的摘要 ids）才走这里；普通查询不走这里。
 * - 无 sessionId / 无 summaryStore：显式 SUMMARY_UNAVAILABLE 并写脱敏失败审计；
 *   绝不返回伪装“无摘要”的空成功，也不回落普通 store。
 * - 先调用 core query（内部同锁先清理再返回），失败 fail-closed 抛出且不返回 entries；
 *   清理/查询失败仅尝试无正文审计，不包含错误自由文本。
 * - 列表（无 ids 或空数组）只元数据；非空 ids（<=20）才返回同会话详情。
 * - count=本次返回条数（limit 后）；total=匹配总数（来自 core；非摘要无关）。
 * - status 与 text 原样交给 core；limit 1..100（默认20）；ids 空数组按列表处理。
 * - 每次成功查询的 removed 元数据写 summary-cleanup 审计（若有清理）。
 */
export async function executeSummaryQuery({ summaryStore, sessionId, args, audit } = {}) {
  const ids = Array.isArray(args?.ids) ? args.ids : undefined;
  if (ids !== undefined && ids.length > MAX_IDS) {
    throw new Error('[BAD_ARGS] mem_query accepts at most 20 ids per call');
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw summaryUnavailableError({
      sessionId,
      audit,
      code: 'missing-session',
      message: 'summary query requires a session id',
    });
  }
  if (summaryStore === null || summaryStore === undefined || typeof summaryStore.query !== 'function') {
    throw summaryUnavailableError({ sessionId, audit });
  }

  const filter = {};
  if (ids !== undefined) filter.ids = ids;
  if (args?.type !== undefined) filter.type = args.type;
  if (args?.status !== undefined) filter.status = args.status;
  if (args?.text !== undefined) filter.text = args.text;
  const detailMode = ids !== undefined && ids.length > 0;
  // 详情模式先拿齐（最多 20 个 ids），再做与原工具一致的 text 过滤和 limit，避免过滤前被 core 的 limit 截断。
  if (!detailMode && args?.limit !== undefined) filter.limit = args.limit;

  let result;
  try {
    result = await summaryStore.query(sessionId, filter);
  } catch (error) {
    // 仅取结构化 code，不把 error.message 自由文本送进审计或返回。
    result = { ok: false, status: 'failure', reason: 'query-threw', code: error?.code };
  }
  const summaryAudit = createSummaryAudit(audit);
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    try { summaryAudit.query({ sessionId, trigger: 'query', result }); } catch { /* 审计失败不影响拒绝 */ }
    throw failureError(result);
  }
  try { summaryAudit.query({ sessionId, trigger: 'query', result }); } catch { /* 审计失败不影响查询结果 */ }

  let list = Array.isArray(result.entries) ? result.entries : [];
  let total = typeof result.total === 'number' && Number.isFinite(result.total) ? result.total : list.length;
  if (detailMode) {
    const needle = typeof args?.text === 'string' ? args.text.trim().toLowerCase() : '';
    if (needle !== '') {
      list = list.filter((entry) => `${entry.title ?? ''}\n${String(entry.text ?? '')}`.toLowerCase().includes(needle));
    }
    total = list.length;
  }
  const entries = list.map((entry) => (detailMode ? publicDetail(entry) : publicListMeta(entry)));
  const limited = entries.slice(0, clampLimit(args?.limit));
  return {
    count: limited.length,
    total,
    entries: limited,
  };
}

/** 记录一次摘要查询失败（不含自由文本）；返回是否全部审计 append 成功。 */
export function auditSummaryQueryFailure({ sessionId, audit, result } = {}) {
  try {
    return createSummaryAudit(audit).query({ sessionId, trigger: 'query', result });
  } catch {
    return false;
  }
}

/**
 * 仅摘要查询入口（不注册工具）；供上层组合/单测。普通查询请继续用 createMemoryTools。
 * @param {object|null} summaryStore createSummaryStore(...) 的实例
 * @param {{audit?:{append?:Function}}} [options]
 */
export function createSummaryTools(summaryStore, options = {}) {
  const audit = options?.audit ?? null;
  return {
    query: async (args = {}, exec = {}) => executeSummaryQuery({
      summaryStore,
      sessionId: summarySessionIdOf(exec),
      args,
      audit,
    }),
  };
}

export { buildSummaryQueryEvents };
