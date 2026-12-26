/**
 * 新会话记忆 header（S3 / M3 T2 0.3.1，默认开）。
 *
 * 目标：新会话开头带“可执行状态”（待办/进度/决定/锚点），让模型不必重问；
 * 有规则文件时不重复偏好，只放动态状态；无规则文件才补 1 行偏好并标“非硬规则”。
 *
 * 安全边界：
 * - 默认开（M3 T2）；`/cg header off`、项目/插件配置可关；
 * - 只读 active 条目；子会话默认不注入；空记忆/无项目 → 零注入；
 * - 只注入一次/会话（source.form = memory-header）；失败只 warn，不抛宿主；
 * - 不改 surface，仅在 `agent/pre-step` 决策消息前插入一条 user 消息。
 */

import { randomUUID } from 'node:crypto';

import { renderMemoryHeader } from './session-store.js';

export const MEMORY_HEADER_SOURCE_KIND = 'plugin:context-governance';
export const MEMORY_HEADER_FORM = 'memory-header';

export const HEADER_DEFAULTS = Object.freeze({
  maxLines: 8,
  maxChars: 800,
  oldAgeDays: 14,
  oldLimit: 30,
  quota: Object.freeze({ todo: 2, progress: 2, decision: 2, anchor: 1, preference: 1 }),
});

const DYNAMIC_TYPES = ['todo', 'progress', 'decision', 'anchor'];

function ageDays(entry, now) {
  const stamp = Date.parse(entry?.updatedAt ?? entry?.createdAt ?? '');
  if (!Number.isFinite(stamp)) return 0;
  return (now - stamp) / (24 * 60 * 60 * 1000);
}

function lineOf(entry, old) {
  // P3（注入面）：标题里的换行/控制空白必须压成单空格——否则可伪造 header 行（例如塞一条假 [Note…]）。
  const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const tags = [];
  if (old) tags.push('[Old]');
  if (entry.type === 'preference') tags.push('[preference·非硬规则]');
  return `- ${tags.length > 0 ? `${tags.join(' ')} ` : ''}${entry.id} ${entry.type} ${title}`;
}

/**
 * 从记忆库构造 header 文本；没有可用条目时返回 null。
 *
 * @param {object} store MemoryStore
 * @param {{
 *   hasRuleFile?: boolean, maxLines?: number, maxChars?: number,
 *   oldAgeDays?: number, oldLimit?: number, now?: number,
 * }} [options]
 */
export function buildMemoryHeader(store, options = {}) {
  if (store === null || typeof store?.allEntries !== 'function') return null;
  const maxLines = Math.min(Math.max(Number(options.maxLines) || HEADER_DEFAULTS.maxLines, 1), 20);
  const maxChars = Math.min(Math.max(Number(options.maxChars) || HEADER_DEFAULTS.maxChars, 120), 2000);
  const oldAgeDays = Number.isFinite(Number(options.oldAgeDays))
    ? Math.max(Number(options.oldAgeDays), 0)
    : HEADER_DEFAULTS.oldAgeDays;
  const oldLimit = Number.isFinite(Number(options.oldLimit))
    ? Math.min(Math.max(Number(options.oldLimit), 0), 100)
    : HEADER_DEFAULTS.oldLimit;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const hasRuleFile = options.hasRuleFile === true;
  const quota = { ...HEADER_DEFAULTS.quota };

  let entries = [];
  try {
    entries = store.allEntries().filter((entry) => (
      entry !== null && typeof entry === 'object' &&
      entry.status === 'active' &&
      typeof entry.title === 'string' && entry.title.trim() !== '' &&
      // P2-4：自动条目（writer=rule）与纯数字/日期标题不进 header——全是噪音时零注入。
      String(entry.writer ?? '') !== 'rule' &&
      !/^[\d\s/／.\-:年月日]+$/.test(entry.title.trim())
    ));
  } catch {
    return null;
  }
  if (entries.length === 0) return null;
  entries.sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt ?? 0) - Date.parse(left.updatedAt ?? left.createdAt ?? 0));

  const allowedTypes = hasRuleFile ? DYNAMIC_TYPES : [...DYNAMIC_TYPES, 'preference'];
  const candidates = entries.filter((entry) => allowedTypes.includes(entry.type));
  if (candidates.length === 0) return null;
  const picked = [];
  const used = {};
  let oldUsed = 0;
  for (const entry of candidates) {
    const limit = entry.type === 'preference' ? (hasRuleFile ? 0 : quota.preference) : quota[entry.type] ?? 0;
    if ((used[entry.type] ?? 0) >= limit) continue;
    const old = ageDays(entry, now) > oldAgeDays;
    if (old && oldUsed >= oldLimit) continue;
    if (old) oldUsed += 1;
    used[entry.type] = (used[entry.type] ?? 0) + 1;
    picked.push({ entry, old });
  }
  if (picked.length === 0) return null;
  // P2-3：某类不足时，空位让给 todo/decision（按时间序补足预算，不越过 maxLines）。
  const leftover = maxLines - picked.length;
  if (leftover > 0) {
    const pickedIds = new Set(picked.map(({ entry }) => entry.id));
    for (const entry of candidates) {
      if (picked.length >= maxLines) break;
      if (pickedIds.has(entry.id)) continue;
      if (entry.type !== 'todo' && entry.type !== 'decision') continue;
      const old = ageDays(entry, now) > oldAgeDays;
      if (old && oldUsed >= oldLimit) continue;
      if (old) oldUsed += 1;
      picked.push({ entry, old });
      pickedIds.add(entry.id);
    }
  }
  // 新条目在前，[Old] 统一排末尾
  picked.sort((left, right) => Number(left.old) - Number(right.old));
  const dropped = Math.max(0, candidates.length - picked.length);

  const mode = hasRuleFile ? 'state-only' : 'state-only+preference';
  const lines = [
    `[CG-MEMORY · ${mode} · budget ${maxLines} lines]`,
    ...picked.slice(0, maxLines).map(({ entry, old }) => lineOf(entry, old)),
  ];
  // 截断行在 Note 之前；P2-1 的固定冲突声明必须是**最后一行**。
  if (dropped > 0) lines.push(`conflicts: ${dropped} 条被配额截断`);
  lines.push('[Note: If this state conflicts with AGENTS.md, follow AGENTS.md]');
  const text = lines.join('\n').slice(0, maxChars);
  return {
    text,
    ids: picked.map(({ entry }) => entry.id),
    mode,
    count: picked.length,
    dropped,
  };
}

/**
 * P3（rc.11）：`header-injected` 审计字段。
 *
 * rc.10 缺陷：`lines` 直接取 `built.count`（指针/条目条数），与真实注入的文本行数混用；
 * 一条指针渲染成一行时两者恰好相等，掩盖了问题，多行/带 Note 时读数失真。
 * 现在：`lines` = **实际注入文本的行数**，`pointers` = 条目数，两值各自可核对。
 * P3-b：`sessionId` 必须随行落盘，否则两行 header 审计无法按会话归因。
 */
export function headerInjectedFields(built, injection = {}, { sessionId = null } = {}) {
  const text = typeof built?.text === 'string' ? built.text : '';
  const count = Number.isFinite(built?.count) ? built.count : 0;
  return {
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
    count,
    lines: text === '' ? 0 : text.split('\n').length,
    pointers: count,
    mode: built?.mode ?? null,
    source: 'memory',
    tokensInjected: Math.ceil(text.length / 4),
    // 0.2.2：不记裸 messages.length（基线+1 会被误读成“注入 1 条”）；
    // 只记前后长度，由两值差得 injected（0/1）+ header 指纹。
    injected: Number.isFinite(injection.messagesAfter) && Number.isFinite(injection.messagesBefore)
      ? injection.messagesAfter - injection.messagesBefore
      : null,
    messagesBefore: injection.messagesBefore ?? null,
    messagesAfter: injection.messagesAfter ?? null,
    // 审核定论（2026-10-26）：不做 header hash（32 bit 指纹对低熵 header 不抗猜测；需公开比对时用 HMAC/加盐另立项）。
  };
}

function isSubagentPayload(payload) {
  const agent = payload?.agent ?? null;
  if (agent === null) return false;
  if (agent.parent !== undefined && agent.parent !== null) return true;
  if (agent.isSubagent === true || agent.subagent === true) return true;
  const header = agent.session?.header ?? null;
  return header?.parentSessionId !== undefined && header?.parentSessionId !== null;
}

/**
 * 挂 `agent/pre-step`：新会话第一步注入一次 header。
 *
 * @param {object} ctx 插件上下文（需要 `on`；`logger` 可选）
 * @param {object} store MemoryStore（固定根；P3 也可用 resolveStore 按会话取根）
 * @param {{
 *   enabled?: boolean, isEnabled?: (session: object|null) => boolean, hasRuleFile?: boolean,
 *   getHasRuleFile?: (session: object|null) => boolean,
 *   resolveStore?: (session: object|null) => object|null|Promise<object|null>,
 *   resolvePointers?: (session: object|null) => object[]|Promise<object[]>（C38 会话指针优先，非空则替代 root 记忆）
 *   maxLines?: number, maxChars?: number, oldAgeDays?: number, oldLimit?: number,
 *   onInjected?: (header: object, injection: object, context: object) => void,
 * }} [options]
 */
export function registerMemoryHeader(ctx, store, options = {}) {
  if (options.enabled !== true) return { registered: false, reason: 'disabled-by-config' };
  if (typeof ctx?.on !== 'function') return { registered: false, reason: 'ctx.on is unavailable' };
  const seen = new Set();
  const enabledNow = async (session) => (typeof options.isEnabled === 'function' ? await options.isEnabled(session) !== false : true);
  const storeNow = async (session) => {
    if (typeof options.resolveStore === 'function') return await options.resolveStore(session);
    return store ?? null;
  };
  const hasRuleFileNow = (session) => (
    typeof options.getHasRuleFile === 'function'
      ? options.getHasRuleFile(session) === true
      : options.hasRuleFile === true
  );
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      // 实测（M3 T0 探针）：next() 可能返回 undefined——必须原样返回；
      // `{...undefined, messages}` 会造出没有 kind 的 decision，宿主读 decision.kind 直接崩。
      if (decision === null || typeof decision !== 'object' || !('kind' in decision)) return decision;
      try {
        const session = payload?.agent?.session ?? null;
        const sessionId = typeof session?.id === 'string' ? session.id : null;
        // 1a：header 开关按会话判定（isEnabled 收 session）。
        if (!(await enabledNow(session))) return decision;
        if (sessionId === null || payload?.step !== 1 || seen.has(sessionId)) return decision;
        if (decision.kind === 'reject') return decision;
        if (isSubagentPayload(payload)) return decision; // 子会话默认不注入
        // P3：按会话所属根取 store；未打开/不可判定 → 本会话不注入。
        // C38 ④：会话指针库优先（短行 header）；无指针时退回旧 root 记忆。
        const pointers = typeof options.resolvePointers === 'function' ? await options.resolvePointers(session) : null;
        let header = null;
        if (Array.isArray(pointers) && pointers.length > 0) {
          const rendered = renderMemoryHeader({ query: () => pointers }, {
            maxLines: options.maxLines,
            maxBytes: Number.isFinite(options.maxBytes) ? options.maxBytes : options.maxChars,
            // P3：把 session 一并透出，保证 `header-truncated` 与 `header-injected` **同根**；
            // P3-b：`sessionId` 也要进 details，否则截断行无法按会话归因。
            audit: (event, details) => {
              try {
                const sessionId = typeof session?.id === 'string' ? session.id : null;
                options.onTruncated?.(event,
                  sessionId === null ? details : { ...details, sessionId },
                  session);
              } catch {
                /* 审计失败不影响 header */
              }
            },
          });
          header = { text: rendered.text, ids: pointers.map((entry) => entry.id), count: pointers.length, mode: 'session-pointers' };
        } else {
          const rootStore = await storeNow(session);
          if (rootStore === null || rootStore === undefined) return decision;
          header = buildMemoryHeader(rootStore, { ...options, hasRuleFile: hasRuleFileNow(session) });
        }
        if (header === null) return decision;
        const messages = Array.isArray(decision?.messages) ? decision.messages : [];
        if (messages.some((message) => message?.source?.kind === MEMORY_HEADER_SOURCE_KIND && message?.source?.form === MEMORY_HEADER_FORM)) {
          seen.add(sessionId);
          return decision;
        }
        const message = {
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text: header.text }],
          source: { kind: MEMORY_HEADER_SOURCE_KIND, form: MEMORY_HEADER_FORM, ids: header.ids },
        };
        seen.add(sessionId);
        try {
          // 0.2.2：不记裸 messages.length（=基线+1）；改记前后长度，由审计计算 injected = after - before。
          options.onInjected?.(header, {
            messagesBefore: messages.length,
            messagesAfter: messages.length + 1,
          }, { session, sessionId });
        } catch {
          /* 审计回调失败不影响注入 */
        }
        return { ...decision, messages: [message, ...messages] };
      } catch (error) {
        ctx.logger?.warn?.(`[context-governance] memory header skipped: ${String(error?.message ?? error)}`);
        return decision;
      }
    });
    return { registered: true };
  } catch (error) {
    return { registered: false, reason: String(error?.message ?? error).slice(0, 200) };
  }
}
