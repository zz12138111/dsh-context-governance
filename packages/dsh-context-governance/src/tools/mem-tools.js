/**
 * 记忆读写工具（宿主工具面）。
 *
 * `mem_write` / `mem_query` 只做参数整形与错误翻译，文件语义全在 MemoryStore。
 * 描述符直接使用**宿主 JSON Schema 子集**（`parameters` 与 `output.schema` 都是标准 JSON Schema）：
 * 宿主 `ctx.tools.register` 会对 `output.schema` 调 `assertSupportedJsonSchema`，模型侧把
 * `parameters` 原样当 JSON Schema 用；属性级 `required: true` 属于旧 spec 形状，会被拒绝。
 * 这里保持零宿主依赖，便于单测。
 */

import {
  ENTRY_STATUSES,
  ENTRY_TYPES,
  MemoryContractError,
  RISKS,
  WRITERS,
  checkMachineEntryReadable,
} from '../memory/contract.js';
import { MemoryReadOnlyError, MemoryStoreError } from '../memory/store.js';
import { SUMMARY_TYPE } from '../summary/constants.js';
import {
  executeSummaryQuery,
  splitSummaryIds,
  summaryQueryKind,
  summaryUnavailableError,
  summarySessionIdOf,
} from '../summary-tools-adapter.js';

export const MEM_WRITE_NAME = 'mem_write';
export const MEM_QUERY_NAME = 'mem_query';

const WRITE_DESCRIPTION = [
  'Write one durable project-memory entry (task state: decisions, preferences, todos, progress, facts, criteria, anchors).',
  'Memory survives context compaction; details stay in memory and are never re-injected.',
  'ops: create (new entry), update (patch an existing entry), confirm (proposed→active, user confirmation),',
  'supersede (new entry replaces an old one; the old one becomes superseded), expire (mark expired, never delete).',
  'Entries written by the model default to proposed and need explicit confirmation; never store secrets.',
].join(' ');

const QUERY_DESCRIPTION = [
  'Read project memory: list index rows (id/status/type/title) or fetch full details by ids.',
  'When ids are supplied, the session pointer library is checked first; the governing root memory store is also queried read-only for ids it cannot return (protected MEM entries included).',
  'Details are returned ONLY when ids are supplied.',
  'Type "摘要" queries session summaries only. Without type, ids containing SUM-… summary ids fetch those same-session summaries by id (ordinary ids in the same call still use the ordinary path); list/text search without type never includes summaries. Summary lists return locator metadata only; full summary text is returned only by ids.',
].join(' ');

/**
 * `mem_write` 参数：**标准 JSON Schema**（宿主 `ctx.tools.register` 只接受其 JSON Schema
 * 子集；旧的 ParameterSchemaSpec 形状——属性级 `required: true`——会被 `assertSupportedJsonSchema`
 * 拒绝，且模型侧拿到的 schema 也不合法）。必填项用**顶层 `required` 数组**。
 */
const writeParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    op: {
      type: 'string',
      enum: ['create', 'update', 'confirm', 'supersede', 'expire'],
      description: 'create | update | confirm | supersede | expire',
    },
    id: {
      type: 'string',
      description: 'Existing memory id (required for update/confirm/supersede/expire).',
    },
    type: {
      type: 'string',
      enum: [...ENTRY_TYPES],
      description: 'Entry type (required for create).',
    },
    title: {
      type: 'string',
      description: 'One-line title (required for create/supersede).',
    },
    detail: {
      type: 'string',
      description: 'Necessary detail; do not paste whole conversations or credentials.',
    },
    status: {
      type: 'string',
      enum: [...ENTRY_STATUSES],
      description: 'Explicit status; omit to let the writer/risk defaults decide.',
    },
    writer: {
      type: 'string',
      enum: [...WRITERS],
      description: 'user | rule | model (required for create/supersede).',
    },
    confidence: {
      type: 'number',
      description: '0..1; required when writer=model.',
    },
    risk: {
      type: 'string',
      enum: [...RISKS],
      description: 'low | high; high-risk entries start as proposed.',
    },
    source: {
      type: 'string',
      description: 'Pointer to where this came from (session id / message seq), never the raw text.',
    },
    evidence: {
      type: 'string',
      description: 'Evidence pointer (file path, hash, log position).',
    },
    project: {
      type: 'string',
      description: 'Project namespace; defaults to the store project.',
    },
    supersedes: {
      type: 'string',
      description: 'Id of the entry this one replaces (use the supersede op instead when possible).',
    },
  },
  required: ['op'],
};

const queryParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Fetch these entries WITH details (max 20). Summary ids (SUM-…) fetch full same-session summary text by ids alone; type "摘要" can also select the summary-only domain.',
    },
    type: {
      type: 'string',
      // REQ-20261225-01 FR-11：查询可按独立固定类型「摘要」筛选；mem_write 的 type 枚举不变。
      enum: [...ENTRY_TYPES, SUMMARY_TYPE],
    },
    status: {
      type: 'string',
      enum: [...ENTRY_STATUSES],
    },
    text: {
      type: 'string',
      description: 'Case-insensitive keyword search over title and detail.',
    },
    limit: {
      type: 'integer',
      description: 'Max rows (default 20, max 100).',
    },
  },
  required: [],
};

function toolError(error) {
  if (error instanceof MemoryContractError || error instanceof MemoryStoreError) {
    return new Error(`[${error.code}] ${error.message}`);
  }
  if (error instanceof MemoryReadOnlyError) {
    return new Error(`[READ_ONLY] memory is read-only: ${error.reason}`);
  }
  return error;
}

/** 默认子会话判定：只认宿主 SessionHeader.origin。parentSession 不是官方子代理身份。 */
export function isSubagentExec(exec) {
  const header = exec?.agent?.session?.header;
  if (header === null || typeof header !== 'object') return false;
  return header.origin === 'subagent';
}

function execSessionId(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

function reject(code, message) {
  return new Error(`[${code}] ${message}`);
}

/**
 * P2 预留：根路由 resolver 形状。
 * `resolveStore(exec)` 返回 `{ok:true, store, entry}` 或 `{ok:false, code, message, root, rootId, reason}`。
 * P1 不注入（默认单 store），只保证拒绝路径可测。
 */
function defaultResolver(store) {
  return () => ({ ok: true, store, entry: null });
}


async function runWrite(store, args, exec, expectedProject = undefined) {
  if (expectedProject !== undefined && args?.project !== undefined && args.project !== expectedProject) {
    throw new Error('[BAD_ARGS] project must match the session root project');
  }
  const input = expectedProject === undefined || args?.project !== undefined
    ? args
    : { ...args, project: expectedProject };
  const op = String(input?.op ?? '');
  const source = typeof input?.source === 'string' && input.source.trim() !== ''
    ? input.source
    : exec?.agent?.session?.id !== undefined ? `session:${exec.agent.session.id}` : undefined;
  switch (op) {
    case 'create': {
      const entry = await store.create({ ...input, source });
      return { id: entry.id, status: entry.status, type: entry.type, title: entry.title };
    }
    case 'update': {
      if (input.status !== undefined) {
        throw new Error('[BAD_OP] status transitions use confirm/expire/supersede, not update');
      }
      const entry = await store.update(input.id, {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.source === undefined && source === undefined ? {} : { source: input.source ?? source }),
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
        ...(input.risk === undefined ? {} : { risk: input.risk }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.type === undefined ? {} : { type: input.type }),
      });
      return { id: entry.id, status: entry.status, type: entry.type, title: entry.title };
    }
    case 'confirm': {
      const entry = await store.confirm(input.id);
      return { id: entry.id, status: entry.status, type: entry.type, title: entry.title };
    }
    case 'expire': {
      const entry = await store.expire(input.id);
      return { id: entry.id, status: entry.status, type: entry.type, title: entry.title };
    }
    case 'supersede': {
      const result = await store.supersede(input.id, { ...input, source });
      return {
        id: result.entry.id,
        status: result.entry.status,
        type: result.entry.type,
        title: result.entry.title,
        superseded: result.superseded.id,
      };
    }
    default:
      throw new Error(`[BAD_OP] unknown mem_write op "${op}"`);
  }
}

/**
 * 构造工具描述符与处理函数。
 *
 * @param {import('../memory/store.js').MemoryStore|null} store 默认 store（P1 单根）
 * @param {object} [options]
 * @param {(exec:object)=>object} [options.resolveStore] P2 根路由（返回 {ok:true,store,entry} 或 {ok:false,code,message,...}）
 * @param {(exec:object)=>boolean|Promise<boolean>} [options.isSubagent] 子会话判定（默认看宿主 SessionHeader）
 * @param {{append?:Function}} [options.audit] 根级拒绝审计（memory-tool-rejected）
 * @param {(exec:object)=>object|null|Promise<object|null>} [options.resolveSummaryStore]
 *   REQ-20261225-01：按当前 exec 返回摘要 store（createSummaryStore(...)）；未注入/返回 null 时
 *   摘要查询（type:'摘要' 或无 type 的摘要 ids）显式失败 SUMMARY_UNAVAILABLE（不伪装空结果、
 *   不回落普通 store）。普通查询永远不触摘要 store。
 * @param {{append?:Function}} [options.summaryAudit] 摘要清理/查询失败审计落点；缺省用 options.audit。
 */
export function createMemoryTools(store, options = {}) {
  const resolveStore = typeof options.resolveStore === 'function' ? options.resolveStore : defaultResolver(store);
  const subagentOf = typeof options.isSubagent === 'function' ? options.isSubagent : isSubagentExec;
  // C38：有 session id 时会话指针库优先（空库也优先，不回落到 legacy root 记忆）。
  // C38 裁定 A：默认会话指针库模式下，无 session id 的根写入视为 legacy（只读）。
  const legacyReadOnly = options.legacyReadOnly === true;
  const sessionMemoryFor = async (exec) => {
    if (typeof options.resolveSessionMemory !== 'function') return null;
    try {
      const resolved = await options.resolveSessionMemory(exec);
      return resolved === null || resolved === undefined ? null : resolved;
    } catch {
      return null;
    }
  };
  const audit = options.audit ?? null;
  const summaryAudit = options.summaryAudit ?? audit;
  const summaryStoreFor = async (exec) => {
    if (typeof options.resolveSummaryStore !== 'function') return null;
    return options.resolveSummaryStore(exec);
  };

  const rejectWith = (tool, exec, code, message, extra = {}, targetAudit = audit) => {
    try {
      targetAudit?.append?.('memory-tool-rejected', {
        tool,
        code,
        sessionId: execSessionId(exec),
        subagent: extra.subagent === true,
        reason: extra.reason,
        root: extra.root ?? null,
        rootId: extra.rootId ?? null,
      });
    } catch {
      /* 审计失败不得掩盖工具错误 */
    }
    return reject(code, message);
  };

  const storeFor = async (tool, exec) => {
    let resolved;
    try {
      resolved = await resolveStore(exec);
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'ROOT_UNAVAILABLE';
      throw rejectWith(tool, exec, code, String(error?.message ?? error), {
        reason: error?.details?.reason ?? 'resolver-threw',
        root: error?.details?.root,
        rootId: error?.details?.rootId,
      });
    }
    if (resolved === null || typeof resolved !== 'object' || resolved.ok !== true) {
      const code = typeof resolved?.code === 'string' && resolved.code !== '' ? resolved.code : 'NO_ROOT';
      const message = typeof resolved?.message === 'string' && resolved.message !== ''
        ? resolved.message
        : 'no project root for this session';
      throw rejectWith(tool, exec, code, message, {
        reason: resolved?.reason,
        root: resolved?.root,
        rootId: resolved?.rootId,
      });
    }
    return resolved;
  };

  const releaseQuietly = (resolution) => {
    try {
      resolution?.release?.();
    } catch {
      /* release 失败不影响工具结果 */
    }
  };

  // 普通查询路径：会话指针库优先 + 根库补缺 + MemoryStore；摘要不参与此函数。
  const executeOrdinaryQuery = async (args, exec) => {
    // C38：会话指针库优先；返回短行（id/type/title/detail=summary），miss 由库标记。
    const pointerStore = await sessionMemoryFor(exec);
    if (pointerStore !== null) {
      const ids = Array.isArray(args?.ids) ? args.ids : null;
      const needle = typeof args?.text === 'string' ? args.text.trim().toLowerCase() : '';
      const type = typeof args?.type === 'string' && args.type !== '' ? args.type : null;
      const entries = pointerStore.query({ text: needle, type, ids }).map((entry) => ({
        id: entry.id,
        status: entry.miss === true ? 'miss' : entry.status,
        type: entry.type ?? 'fact',
        title: entry.title ?? '',
        detail: entry.summary ?? '',
      }));
      if (ids === null || ids.length === 0) return { count: entries.length, entries };
      // 1.1.2 G1：压缩保护条目只写根 MemoryStore（不是会话指针库）。显式按 ID 查询时，
      // 指针库先查；指针库没有的 ID 再对本会话根库做只读合并（不改 listing / mem_write 的指针优先语义）。
      const found = new Set(entries.map((entry) => entry.id));
      const missingIds = ids.filter((id) => !found.has(id));
      if (missingIds.length > 0) {
        let resolution = null;
        try {
          resolution = await resolveStore(exec);
          if (resolution?.ok === true && resolution.store !== null && typeof resolution.store?.query === 'function') {
            const merged = resolution.store.query({
              ids: missingIds,
              ...(args?.type === undefined ? {} : { type: args.type }),
              ...(args?.status === undefined ? {} : { status: args.status }),
              ...(args?.text === undefined ? {} : { text: args.text }),
              ...(args?.limit === undefined ? {} : { limit: args.limit }),
            });
            for (const entry of Array.isArray(merged?.entries) ? merged.entries : []) {
              if (found.has(entry.id)) continue;
              // MemoryStore.query({ids}) 分支目前只过滤 type/status，不过滤 text；根补缺按同一 title/detail 关键词口径补做。
              if (needle !== '' && !`${entry.title ?? ''}\n${String(entry.detail ?? '')}`.toLowerCase().includes(needle)) continue;
              found.add(entry.id);
              entries.push({
                id: entry.id,
                status: entry.status,
                type: entry.type,
                title: entry.title,
                detail: entry.detail ?? '',
              });
            }
          }
        } catch {
          // 根不可用/未纳管时保留指针库已有结果；不把无根错误变成新的查询拒绝路径。
        } finally {
          releaseQuietly(resolution);
        }
      }
      // 显式 ids 的结果（指针+根合并后）统一套 limit，避免混合 ids + limit 返回超过上限。
      const limit = Math.min(Math.max(Number(args?.limit ?? 20) || 20, 1), 100);
      const limitedEntries = entries.slice(0, limit);
      return { count: limitedEntries.length, entries: limitedEntries };
    }
    let resolution = null;
    try {
      resolution = await storeFor(MEM_QUERY_NAME, exec);
      const ids = Array.isArray(args?.ids) ? args.ids : undefined;
      return resolution.store.query({
        ...(ids === undefined ? {} : { ids }),
        ...(args?.type === undefined ? {} : { type: args.type }),
        ...(args?.status === undefined ? {} : { status: args.status }),
        ...(args?.text === undefined ? {} : { text: args.text }),
        ...(args?.limit === undefined ? {} : { limit: args.limit }),
      });
    } catch (error) {
      throw toolError(error);
    } finally {
      releaseQuietly(resolution);
    }
  };

  const clampQueryLimit = (limit) => Math.min(Math.max(Number(limit ?? 20) || 20, 1), 100);

  return {
    [MEM_WRITE_NAME]: {
      definition: {
        name: MEM_WRITE_NAME,
        description: WRITE_DESCRIPTION,
        parameters: writeParameters,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              status: { type: 'string' },
              type: { type: 'string' },
              title: { type: 'string' },
              superseded: { type: 'string' },
            },
            required: ['id', 'status', 'type', 'title'],
          },
          render: (_args, value) => [{
            type: 'text',
            text: value.superseded === undefined
              ? `${value.id} [${value.status}] ${value.type} · ${value.title}`
              : `${value.id} [${value.status}] ${value.type} · ${value.title} (supersedes ${value.superseded})`,
          }],
        },
        execute: async (args, exec) => {
          let blocked = true;
          try {
            blocked = (await subagentOf(exec)) === true;
          } catch {
            blocked = true;
          }
          if (blocked) {
            throw rejectWith(
              MEM_WRITE_NAME,
              exec,
              'SUBAGENT_NO_MEMORY_WRITE',
              'subagent sessions may read memory but must not write it',
              { reason: 'subagent', subagent: true },
            );
          }
          // C38①：正文由人工文件维护——有会话指针库时 mem_write 不再写正文，改走 /cg memory register。
          const pointerStore = await sessionMemoryFor(exec);
          if (pointerStore !== null) {
            throw rejectWith(
              MEM_WRITE_NAME,
              exec,
              'POINTER_ONLY',
              'memory is pointer-based in this session: write the body to the human file, then register a pointer via /cg memory register <type> <file>:<line> <summary>',
              { reason: 'pointer-only' },
            );
          }
          // C38 裁定 A：无 session id 的根写入在默认模式下按 legacy 只读拒绝。
          if (legacyReadOnly && (exec?.agent?.session?.id ?? null) === null) {
            throw rejectWith(
              MEM_WRITE_NAME,
              exec,
              'LEGACY_READ_ONLY',
              'root memory is legacy/read-only in session-pointer mode; use /cg memory import --from legacy --session <id>',
              { reason: 'legacy-read-only' },
            );
          }
          let resolution = null;
          try {
            // 先解析根（无根/只读/未纳管的错误优先），再做 1.0.3 写入准入。
            resolution = await storeFor(MEM_WRITE_NAME, exec);
            if (String(args?.op ?? '') === 'create') {
              // 1.0.3 条款 1：写入准入——正文非空、标题不在分隔符/反引号处被切断；
              // 拒绝时写一条 memory-tool-rejected（code=ENTRY_UNREADABLE），库内条目数不变。
              const readable = checkMachineEntryReadable({ title: args?.title, detail: args?.detail });
              if (!readable.ok) {
                throw rejectWith(
                  MEM_WRITE_NAME,
                  exec,
                  'ENTRY_UNREADABLE',
                  `entry rejected: ${readable.reason}`,
                  { reason: readable.reason, root: resolution?.root ?? null, rootId: resolution?.rootId ?? null },
                  resolution?.audit ?? audit,
                );
              }
            }
            return await runWrite(resolution.store, args, exec, resolution.project ?? resolution.entry?.project);
          } catch (error) {
            if (error instanceof MemoryReadOnlyError) {
              throw rejectWith(
                MEM_WRITE_NAME,
                exec,
                'READ_ONLY',
                `memory is read-only: ${error.reason}`,
                { reason: error.reason },
                resolution?.audit ?? audit,
              );
            }
            throw toolError(error);
          } finally {
            releaseQuietly(resolution);
          }
        },
      },
    },
    [MEM_QUERY_NAME]: {
      definition: {
        name: MEM_QUERY_NAME,
        description: QUERY_DESCRIPTION,
        parameters: queryParameters,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              count: { type: 'integer' },
              /** REQ-20261225-01：摘要查询的匹配总数（limit 前）；普通查询不返回该字段。 */
              total: { type: 'integer' },
              entries: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    id: { type: 'string' },
                    status: { type: 'string' },
                    type: { type: 'string' },
                    title: { type: 'string' },
                    detail: { type: 'string' },
                  },
                  required: ['id', 'status', 'type', 'title'],
                },
              },
            },
            required: ['count', 'entries'],
          },
          render: (_args, value) => {
            if (value.count === 0) return [{ type: 'text', text: 'No memory entries matched.' }];
            const lines = value.entries.map((entry) => (entry.detail === undefined
              ? `${entry.id} [${entry.status}] ${entry.type} · ${entry.title}`
              : `${entry.id} [${entry.status}] ${entry.type} · ${entry.title}\n    ${entry.detail.replace(/\n/g, '\n    ')}`));
            return [{ type: 'text', text: lines.join('\n') }];
          },
        },
        execute: async (args, exec) => {
          if (Array.isArray(args?.ids) && args.ids.length > 20) {
            throw new Error('[BAD_ARGS] mem_query accepts at most 20 ids per call');
          }
          // REQ-20261225-01 FR-11/14/15/16/17：
          // - 显式 type:'摘要' 走摘要域；
          // - 无 type 但 ids 含 SUM-… 摘要 id 也走摘要域（FR-15/16 的 ids 全文不要求 type）；
          // - 其余（无 type 列表/text、纯普通 ids、普通 type）完全沿用原普通路径，摘要不混入。
          const queryKind = summaryQueryKind(args);
          if (queryKind !== null) {
            const sessionId = summarySessionIdOf(exec);
            if (sessionId === null) {
              throw summaryUnavailableError({
                sessionId,
                audit: summaryAudit,
                code: 'missing-session',
                message: 'summary query requires a session id',
              });
            }
            let summaryStore = null;
            try {
              summaryStore = await summaryStoreFor(exec);
            } catch (error) {
              const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(error.code)
                ? error.code : 'resolver-error';
              throw summaryUnavailableError({ sessionId, audit: summaryAudit, code });
            }
            if (queryKind === 'type') {
              return executeSummaryQuery({
                summaryStore,
                sessionId,
                args,
                audit: summaryAudit,
              });
            }
            // 无 type、ids 含摘要 id：摘要 id 只派给摘要 core；普通 id 只走原普通路径。
            const { summaryIds, ordinaryIds } = splitSummaryIds(args.ids);
            const summaryResult = await executeSummaryQuery({
              summaryStore,
              sessionId,
              args: ordinaryIds.length === 0 ? { ...args, ids: summaryIds } : { ...args, ids: summaryIds, limit: undefined },
              audit: summaryAudit,
            });
            if (ordinaryIds.length === 0) return summaryResult;
            const ordinaryResult = await executeOrdinaryQuery({ ...args, ids: ordinaryIds, limit: undefined }, exec);
            const summaryById = new Map(summaryResult.entries.map((entry) => [entry.id, entry]));
            const ordinaryById = new Map(ordinaryResult.entries.map((entry) => [entry.id, entry]));
            const merged = [];
            const seen = new Set();
            for (const id of args.ids) {
              if (seen.has(id)) continue;
              seen.add(id);
              const entry = typeof id === 'string' && id.startsWith('SUM-')
                ? summaryById.get(id)
                : ordinaryById.get(id);
              if (entry !== undefined) merged.push(entry);
            }
            const limited = merged.slice(0, clampQueryLimit(args?.limit));
            return { count: limited.length, total: merged.length, entries: limited };
          }
          return executeOrdinaryQuery(args, exec);
        },
      },
    },
  };
}

/** 注册到宿主 `ctx.tools`；返回注册结果，不因单个工具失败中断。 */
export function registerMemoryTools(ctx, store, options = {}) {
  const tools = createMemoryTools(store, options);
  const registered = [];
  const failures = [];
  for (const { definition } of Object.values(tools)) {
    try {
      if (typeof ctx?.tools?.register !== 'function') throw new Error('ctx.tools.register is unavailable');
      ctx.tools.register(definition);
      registered.push(definition.name);
    } catch (error) {
      failures.push({ name: definition.name, message: String(error?.message ?? error).slice(0, 400) });
    }
  }
  return { registered, failures };
}
