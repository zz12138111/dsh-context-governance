/**
 * 摘要检查点捕获接线（REQ-20261225-01 FR-01～FR-08 / FR-25 / FR-33 / FR-34）。
 *
 * 只做三件事：
 * 1. 同步观察宿主会话事件，仅留存身份/序号等元数据，不读取摘要正文；
 * 2. 在压缩周期闭合（compaction/end 无 error）且链完整后，按来源（自动 / 手动命令回执 /
 *    插件主动早压的 compactNow 结果元数据）精确 readEvents(summarySeq, summarySeq+1)
 *    取官方 data.summary 原样交给摘要 core 的 append；
 * 3. 启动/创建会话时异步 touch 摘要 core（触达清理）。
 *
 * 不保存宿主事件对象、不保存摘要正文到内存账本、不主动重试/回读补写、不抛到宿主。
 * 无正文幂等由 core 的持久 cycle/tombstone 保证；本模块只在进程内记住"已尝试且结果不明"
 * 的周期，避免同进程再次 append（不重复优先）。
 */

import path from 'node:path';
import { createSummaryAudit } from './summary-audit.js';

const OWN = Object.prototype.hasOwnProperty;

function own(obj, key) {
  return obj !== null && typeof obj === 'object' && OWN.call(obj, key);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * core.append 的结果中，哪些能证明“本次没有持久提交”，允许后续新的完整链同 K 再送。
 *
 * 只认 core 明确承诺的字段组合（不能只看 status/reason 字串）：
 * - `uncommitted-failed`：原子提交对账读到仍是旧代/无旧新代，core 明确 committed:false；
 * - `failure` + `committed:false` + `writesAttempted:false`：前置 temp sweep 失败，未进入写入；
 * - `failure` + `committed:false` + `reason:'invalid-clock'`：状态读取与时钟校验在规划/写入前，
 *   core 明确 committed:false（这条分支不带 writesAttempted）。
 * 其余一律不放行：success / already / invalid、committed 缺失或为 'unknown'、ambiguous、
 * 甚至 status 为 failure 但 committed 不是 false（含锁失败被 core 标成 unknown）都保持终态。
 * 结果来自宿主 store 的返回值；抛错时上层构造的 append-thrown 也没有 committed:false，保持终态。
 */
function isKnownUncommitted(result) {
  if (!isRecord(result) || result.ok !== false || result.committed !== false) return false;
  if (result.status === 'uncommitted-failed') return true;
  if (result.status !== 'failure') return false;
  if (result.writesAttempted === true) return false;
  if (result.writesAttempted === false) return true;
  return result.reason === 'invalid-clock' && result.writesAttempted === undefined;
}

function isSeq(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function captureRange(value) {
  if (!isRecord(value)) return null;
  if (!isSeq(value.start) || !isSeq(value.end)) return null;
  return { start: value.start, end: value.end };
}

function captureSeqArray(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (!isSeq(item)) return null;
    out.push(item);
  }
  return out;
}

function captureSurfaceOp(value) {
  if (!isRecord(value)) return null;
  if (value.op !== 'replace' || !isSeq(value.startSeq) || !isSeq(value.endSeq)) return null;
  return { op: 'replace', startSeq: value.startSeq, endSeq: value.endSeq };
}

function captureSource(obj) {
  return { hasSource: own(obj, 'sourceCommandId'), source: own(obj, 'sourceCommandId') ? obj.sourceCommandId : undefined };
}

/**
 * @param {object} ctx 插件上下文（ctx.on / ctx.get / ctx.sessions）
 * @param {object} options
 * @param {object} options.summaryStore createSummaryStore(...) 的返回值（至少 append/touch）
 * @param {object|null} [options.audit] 根审计（auditFor 缺省时用）
 * @param {(session: object) => object|null} [options.auditFor] 按会话取审计落点
 * @param {(session: object) => boolean|{governed?:boolean}} [options.scopeGate] 已纳管判定（取 governed，忽略其 isSubagent）
 * @param {object|null} [options.logger]
 * @returns {{dispose: () => void, recordEarlyResult: (session: object, metadata: object) => void, touchSession: (session: object) => void}}
 */
export function attachSummaryCapture(ctx, options = {}) {
  const {
    summaryStore = null,
    audit = null,
    auditFor = null,
    scopeGate = null,
    logger = null,
  } = options;

  const inert = {
    dispose() {},
    recordEarlyResult() {},
    touchSession() {},
  };
  if (summaryStore === null || typeof summaryStore !== 'object'
    || typeof summaryStore.append !== 'function' || typeof summaryStore.touch !== 'function') {
    return inert;
  }

  let disposed = false;
  /**
   * ledger：store 域身份 → (cycle → 'uncommitted'|'inflight'|'terminal')。
   * 同一会话 ID 换到新的 summary 根时，旧根的终态不得压住新根（core 根可见 rootDir）。
   * @type {Map<string, {id:string, session:object, records:Map, commands:Map, ledger:Map, disposed:boolean}>}
   */
  const states = new Map();
  const unsubscribers = [];
  const disposedSessions = new WeakSet();
  const storeTokens = new WeakMap();
  let nextStoreToken = 0;

  /** 当前 summaryStore 的域身份：优先真实 core 暴露的 rootDir，退化为该 store 对象本身。 */
  function storeDomain() {
    let rootDir = null;
    try {
      rootDir = summaryStore.rootDir;
    } catch {
      rootDir = null;
    }
    if (typeof rootDir === 'string' && rootDir.length > 0) {
      const resolved = path.resolve(rootDir);
      return `root:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`;
    }
    let token = storeTokens.get(summaryStore);
    if (token === undefined) {
      nextStoreToken += 1;
      token = nextStoreToken;
      storeTokens.set(summaryStore, token);
    }
    return `store:${token}`;
  }

  function ledgerFor(state, domain = storeDomain()) {
    let ledger = state.ledger.get(domain);
    if (ledger === undefined) {
      ledger = new Map();
      state.ledger.set(domain, ledger);
    }
    return ledger;
  }

  function stateFor(session) {
    const id = session.id;
    let state = states.get(id);
    if (state === undefined) {
      state = { id, session, records: new Map(), commands: new Map(), ledger: new Map(), disposed: false };
      states.set(id, state);
    } else if (state.session !== session) {
      // 同一完整会话 ID 的新 Session 对象：旧内存观察作废（持久去重仍由 core 承担）。
      state.session = session;
      state.records.clear();
      state.commands.clear();
      state.disposed = false;
    }
    return state;
  }

  function emitAudit(session, details) {
    if (disposed) return;
    try {
      const target = typeof auditFor === 'function' ? auditFor(session) : audit;
      if (target === null || target === undefined) return;
      createSummaryAudit(target).write(details);
    } catch {
      /* 审计失败不得影响压缩/捕获 */
    }
  }

  function emitTouchAudit(session, details) {
    if (disposed) return;
    try {
      const target = typeof auditFor === 'function' ? auditFor(session) : audit;
      if (target === null || target === undefined) return;
      createSummaryAudit(target).touch(details);
    } catch {
      /* 审计失败不得影响会话 */
    }
  }

  // ---- 官方子代理分类（只认 header.origin 与自有 subagent/descriptor；不猜 parentSession 等） ----

  function readSubagentProjection(session) {
    let service = null;
    try {
      service = typeof ctx?.get === 'function' ? ctx.get('sessionProjections') : null;
    } catch {
      return 'unavailable';
    }
    if (service === null || service === undefined || typeof service.getProjections !== 'function') return 'unavailable';
    let snapshot;
    try {
      snapshot = service.getProjections(session, ['subagent']);
    } catch {
      return 'unknown';
    }
    if (!isRecord(snapshot)) return 'unknown';
    if (snapshot.error !== undefined) return 'unknown';
    if (isRecord(snapshot.meta) && isRecord(snapshot.meta.subagent) && snapshot.meta.subagent.error === true) return 'unknown';
    const values = snapshot.values;
    if (!isRecord(values) || !own(values, 'subagent')) return 'unavailable';
    const value = values.subagent;
    if (value === null) return 'clear';
    if (!isRecord(value) || !isSeq(value.seq)) return 'unknown';
    let ownSeq;
    try {
      ownSeq = typeof session.isOwnSeq === 'function' ? session.isOwnSeq(value.seq) : null;
    } catch {
      return 'unknown';
    }
    if (ownSeq === true) return 'subagent';
    if (ownSeq === false) return 'clear';
    return 'unknown';
  }

  async function scanOwnDescriptor(session) {
    if (typeof session?.readEvents !== 'function' || typeof session?.isOwnSeq !== 'function') return 'unknown';
    const from = session.inheritedEventCount;
    const to = session.seq;
    if (!isSeq(from) || !isSeq(to) || from > to) return 'unknown';
    let events;
    try {
      events = await session.readEvents(from, to);
    } catch {
      return 'unknown';
    }
    if (!Array.isArray(events)) return 'unknown';
    for (const event of events) {
      if (event?.type !== 'subagent/descriptor') continue;
      let ownSeq;
      try {
        ownSeq = session.isOwnSeq(event.seq);
      } catch {
        return 'unknown';
      }
      if (ownSeq === true) return 'subagent';
      if (ownSeq !== false) return 'unknown';
    }
    return 'clear';
  }

  async function isEligible(session) {
    let gate = null;
    try {
      gate = typeof scopeGate === 'function' ? scopeGate(session) : null;
    } catch {
      return false;
    }
    const governed = gate === true || (isRecord(gate) && gate.governed === true);
    if (!governed) return false;
    // 只认官方明确标识；不因为 scope gate 的 isSubagent（可能把带 parentSession 的用户分支误判）而排除。
    if (session?.header?.origin === 'subagent') return false;
    const projection = readSubagentProjection(session);
    if (projection === 'subagent') return false;
    if (projection === 'clear') return true;
    if (projection === 'unknown') return false;
    return (await scanOwnDescriptor(session)) === 'clear';
  }

  // ---- 链验证（只用同步观察到的元数据 + end 当刻的 surface.nodes 快照） ----

  function validateChain(record, nodes) {
    if (record.summary === null || record.checkpoint === null || record.end === null) return { ok: false };
    const startSeq = record.start.seq;
    const summarySeq = record.summary.seq;
    const checkpointSeq = record.checkpoint.seq;
    const endSeq = record.end.seq;
    if (![startSeq, summarySeq, checkpointSeq, endSeq].every(isSeq)) return { ok: false };
    if (!(startSeq < summarySeq && summarySeq < checkpointSeq && checkpointSeq < endSeq)) return { ok: false };
    if (record.end.errorAbsent !== true) return { ok: false };

    const hasSource = record.start.hasSource;
    if (record.summary.hasSource !== hasSource || record.checkpoint.hasSource !== hasSource || record.end.hasSource !== hasSource) {
      return { ok: false };
    }
    let mode;
    if (hasSource) {
      const source = record.start.source;
      if (typeof source !== 'string' || source === '') return { ok: false };
      if (record.summary.source !== source || record.checkpoint.source !== source || record.end.source !== source) {
        return { ok: false };
      }
      // 手动 compactNow 的 owner 为 null（turn:null）；带 turn 的自动压缩不会带 sourceCommandId。
      if (record.start.turn !== null) return { ok: false };
      mode = 'source';
    } else if (typeof record.start.turn === 'number' && Number.isFinite(record.start.turn)) {
      mode = 'auto';
    } else if (record.start.turn === null) {
      // 无 sourceCommandId 的 compactNow 调用（turn 为 null）只在早压结果元数据到达后才可写。
      mode = 'early-candidate';
    } else {
      return { ok: false };
    }

    const range = record.summary.range;
    if (range === null) return { ok: false };
    const op = record.checkpoint.surfaceOp;
    if (op === null || op.startSeq !== range.start || op.endSeq !== range.end) return { ok: false };
    const seqs = record.summary.seqs;
    const sourceEventSeqs = record.checkpoint.sourceEventSeqs;
    if (seqs === null || sourceEventSeqs === null) return { ok: false };
    const sourceSet = new Set(sourceEventSeqs);
    if (!sourceSet.has(startSeq) || !sourceSet.has(summarySeq)) return { ok: false };
    for (const seq of seqs) {
      if (!sourceSet.has(seq)) return { ok: false };
    }
    if (nodes === null) return { ok: false };
    if (!nodes.includes(checkpointSeq)) return { ok: false };
    for (const seq of seqs) {
      if (nodes.includes(seq)) return { ok: false };
    }
    return { ok: true, mode };
  }

  // ---- 异步精确读取 + append ----

  async function runProcess(record, trigger) {
    if (disposed) return;
    const state = record.state;
    if (state.disposed === true || state.session !== record.session || record.invalid === true) return;
    const id = state.id;
    const cycle = record.K;
    const current = ledgerFor(state).get(cycle);
    if (current !== undefined && current !== 'uncommitted') return;

    let eligible = false;
    try {
      eligible = await isEligible(record.session);
    } catch {
      eligible = false;
    }
    if (disposed || state.disposed === true || eligible !== true) return;

    const summarySeq = record.summary.seq;
    let events;
    try {
      events = await record.session.readEvents(summarySeq, summarySeq + 1);
    } catch {
      emitAudit(record.session, {
        sessionId: id,
        cycle,
        trigger,
        result: { ok: false, status: 'failure', reason: 'summary-read-failed' },
      });
      return;
    }
    if (disposed || state.disposed === true) return;

    const event = Array.isArray(events) && events.length === 1 ? events[0] : null;
    if (event === null || event.seq !== summarySeq || event.type !== 'compaction/summary'
      || !isRecord(event.data) || event.data.compactionId !== cycle) {
      emitAudit(record.session, {
        sessionId: id,
        cycle,
        trigger,
        result: { ok: false, status: 'failure', reason: 'summary-event-invalid' },
      });
      return;
    }
    const readHasSource = own(event.data, 'sourceCommandId');
    if (readHasSource !== record.start.hasSource
      || (readHasSource && event.data.sourceCommandId !== record.start.source)) {
      emitAudit(record.session, {
        sessionId: id,
        cycle,
        trigger,
        result: { ok: false, status: 'failure', reason: 'summary-source-mismatch' },
      });
      return;
    }

    // 到这里才读取官方摘要原文；原样数组，不 trim/过滤/clone。
    const hostTime = event.time;
    const blocks = event.data.summary;
    if (!Number.isSafeInteger(hostTime) || !Array.isArray(blocks)) {
      emitAudit(record.session, {
        sessionId: id,
        cycle,
        trigger,
        result: { ok: false, status: 'failure', reason: 'summary-event-invalid' },
      });
      return;
    }

    // append 前重新取域：之前 await 期间宿主可能已重配 summaryStore 根。
    const domain = storeDomain();
    const ledger = ledgerFor(state, domain);
    const beforeAppend = ledger.get(cycle);
    if (beforeAppend !== undefined && beforeAppend !== 'uncommitted') return;
    ledger.set(cycle, 'inflight');

    let result;
    try {
      result = await summaryStore.append(id, { cycle, hostTime, blocks });
    } catch {
      result = { ok: false, status: 'failure', reason: 'append-thrown' };
    }
    // 结果不明/已提交/已删/真 invalid 一律终态；只有 core 明确未持久提交（见 isKnownUncommitted）
    // 允许未来新的完整送达再试；不自动重试当前记录，旧失败审计照常保留。
    ledger.set(cycle, isKnownUncommitted(result) ? 'uncommitted' : 'terminal');

    if (!disposed) {
      emitAudit(record.session, { sessionId: id, cycle, hostTime, trigger, result });
    }
  }

  function scheduleProcess(record, trigger) {
    if (disposed || record.scheduled === true) return;
    record.scheduled = true;
    void Promise.resolve().then(() => runProcess(record, trigger)).catch((error) => {
      try {
        logger?.warn?.(`[context-governance] summary capture failed: ${String(error?.code ?? 'capture-error')}`);
      } catch { /* ignore */ }
    });
  }

  // ---- 手动命令回执配对 ----

  function maybeManual(record) {
    if (disposed || record.mode !== 'source' || record.invalid === true || record.scheduled === true) return;
    const command = record.state.commands.get(record.start.source);
    if (command === undefined || command.runSeen !== true || command.done === null) return;
    if (command.done.kind === 'success' && command.done.sourceEventSeq === record.summary.seq) {
      scheduleProcess(record, 'manual');
    } else {
      // 命令失败 / 回执指向别的摘要：本链不记，也不降级成 auto。
      record.invalid = true;
    }
  }

  function evaluateCommandRecords(state, commandId) {
    for (const record of state.records.values()) {
      if (record.mode !== 'source' || record.start.source !== commandId) continue;
      if (record.ended !== true || record.invalid === true || record.scheduled === true) continue;
      maybeManual(record);
    }
  }

  // ---- 同步事件观察（只抽元数据，不 await、不读正文、不抛） ----

  function onSessionEvent(session, event) {
    if (disposed) return;
    try {
      if (!isRecord(session) || typeof session.id !== 'string' || session.id === '') return;
      // 已 disposed 的同一 Session 对象不得借由后续事件被重新挂回 states（新对象同 ID 才开启新代）。
      if (disposedSessions.has(session)) return;
      if (!isRecord(event)) return;
      const type = event.type;
      if (type !== 'compaction/start' && type !== 'compaction/summary' && type !== 'compaction/end'
        && type !== 'user/message' && type !== 'command/run' && type !== 'command/done') return;
      const data = event.data;
      if (!isRecord(data)) return;
      const state = stateFor(session);
      if (state.disposed === true) return;

      if (type === 'command/run' || type === 'command/done') {
        const commandId = data.commandId;
        if (typeof commandId !== 'string' || commandId === '') return;
        let command = state.commands.get(commandId);
        if (command === undefined) {
          command = { runSeen: false, done: null };
          state.commands.set(commandId, command);
        }
        if (type === 'command/run') {
          command.runSeen = true;
        } else {
          command.done = {
            kind: typeof data.kind === 'string' ? data.kind : null,
            sourceEventSeq: isSeq(data.sourceEventSeq) ? data.sourceEventSeq : null,
          };
        }
        evaluateCommandRecords(state, commandId);
        return;
      }

      if (type === 'compaction/start') {
        const cycle = data.compactionId;
        if (typeof cycle !== 'string' || cycle === '') return;
        if (!isSeq(event.seq)) return;
        const previous = state.records.get(cycle);
        if (previous !== undefined) {
          if (previous.start.seq === event.seq) return;
          if (previous.ended !== true) return;
        }
        state.records.set(cycle, {
          K: cycle,
          session,
          state,
          start: { seq: event.seq, turn: data.turn, ...captureSource(data) },
          summary: null,
          checkpoint: null,
          end: null,
          ended: false,
          invalid: false,
          scheduled: false,
          mode: null,
        });
        return;
      }

      if (type === 'compaction/summary') {
        const cycle = data.compactionId;
        if (typeof cycle !== 'string' || cycle === '') return;
        const record = state.records.get(cycle);
        if (record === undefined || record.ended === true || record.summary !== null) return;
        if (!isSeq(event.seq) || event.seq <= record.start.seq) return;
        record.summary = {
          seq: event.seq,
          // 只抽结构/身份元数据；绝不读取 data.summary。
          range: captureRange(data.shadowedRange),
          seqs: captureSeqArray(data.shadowedSeqs),
          ...captureSource(data),
        };
        return;
      }

      if (type === 'user/message') {
        const source = data.source;
        if (!isRecord(source) || source.kind !== 'compact-checkpoint') return;
        const cycle = source.compactionId;
        if (typeof cycle !== 'string' || cycle === '') return;
        const record = state.records.get(cycle);
        if (record === undefined || record.ended === true || record.checkpoint !== null) return;
        if (!isSeq(event.seq) || event.seq <= record.start.seq) return;
        record.checkpoint = {
          seq: event.seq,
          surfaceOp: captureSurfaceOp(event.surfaceOp),
          sourceEventSeqs: captureSeqArray(event.sourceEventSeqs),
          ...captureSource(source),
        };
        return;
      }

      if (type === 'compaction/end') {
        const cycle = data.compactionId;
        if (typeof cycle !== 'string' || cycle === '') return;
        const record = state.records.get(cycle);
        if (record === undefined || record.ended === true) return;
        record.ended = true;
        record.end = {
          seq: event.seq,
          errorAbsent: !own(data, 'error'),
          ...captureSource(data),
        };
        let nodes = null;
        try {
          const surfaceNodes = session.surface?.nodes;
          if (Array.isArray(surfaceNodes)) nodes = surfaceNodes;
        } catch {
          nodes = null;
        }
        const verdict = validateChain(record, nodes);
        if (verdict.ok !== true) {
          record.invalid = true;
          return;
        }
        record.mode = verdict.mode;
        if (verdict.mode === 'auto') {
          scheduleProcess(record, 'auto');
        } else {
          maybeManual(record);
        }
      }
    } catch {
      /* 观察失败不得影响宿主压缩/事件分发 */
    }
  }

  function onCreated(session) {
    if (disposed) return;
    try {
      if (!isRecord(session) || typeof session.id !== 'string' || session.id === '') return;
      if (disposedSessions.has(session)) return;
      const state = stateFor(session);
      if (state.disposed === true) return;
      touchSession(session);
    } catch { /* ignore */ }
  }

  function onDisposed(session) {
    if (disposed) return;
    try {
      if (!isRecord(session) || typeof session.id !== 'string') return;
      const state = states.get(session.id);
      if (state === undefined || state.session !== session) return;
      state.disposed = true;
      state.records.clear();
      state.commands.clear();
      disposedSessions.add(session);
      // 释放对已废弃 Session 对象的强引用（仅留原始 ID 的 ledger），否则每个 disposed 会话
      // 都会被 states 永久持有。同一会话 ID 若在本进程重新进入，stateFor 会挂新对象并保留 ledger。
      state.session = null;
    } catch { /* ignore */ }
  }

  // ---- 触达清理（异步、不阻塞） ----

  function touchSession(session) {
    if (disposed) return;
    try {
      if (!isRecord(session) || typeof session.id !== 'string' || session.id === '') return;
      const target = session;
      const id = session.id;
      void Promise.resolve().then(async () => {
        if (disposed) return;
        let eligible = false;
        try {
          eligible = await isEligible(target);
        } catch {
          eligible = false;
        }
        if (disposed || eligible !== true) return;
        let result;
        try {
          result = await summaryStore.touch(id);
        } catch {
          result = { ok: false, status: 'failure', reason: 'touch-thrown' };
        }
        if (disposed) return;
        emitTouchAudit(target, { sessionId: id, trigger: 'touch', result });
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  if (typeof ctx?.on === 'function') {
    for (const [name, handler] of [
      ['session/event', onSessionEvent],
      ['session/created', onCreated],
      ['session/disposed', onDisposed],
    ]) {
      try {
        const off = ctx.on(name, handler);
        if (typeof off === 'function') unsubscribers.push(off);
      } catch { /* 缺少某类事件不影响其它观察 */ }
    }
  }

  // 启动触达：对当前 live 会话逐个异步 touch（不新造 timer，不阻塞装载）。
  try {
    let sessions = null;
    try {
      sessions = typeof ctx?.sessions?.list === 'function' ? ctx.sessions.list() : null;
    } catch {
      sessions = null;
    }
    if (sessions === null) {
      try {
        const viaGet = typeof ctx?.get === 'function' ? ctx.get('sessions') : null;
        sessions = typeof viaGet?.list === 'function' ? viaGet.list() : null;
      } catch {
        sessions = null;
      }
    }
    if (Array.isArray(sessions)) {
      for (const session of sessions) touchSession(session);
    }
  } catch { /* ignore */ }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const off of unsubscribers) {
        try {
          off();
        } catch { /* ignore */ }
      }
      unsubscribers.length = 0;
      states.clear();
    },
    recordEarlyResult(session, metadata) {
      if (disposed) return;
      try {
        if (!isRecord(session) || typeof session.id !== 'string' || session.id === '') return;
        if (!isRecord(metadata)) return;
        const cycle = metadata.compactionId;
        if (typeof cycle !== 'string' || cycle === '') return;
        const { startSeq, summarySeq, endSeq } = metadata;
        if (!isSeq(startSeq) || !isSeq(summarySeq) || !isSeq(endSeq)) return;
        const state = states.get(session.id);
        if (state === undefined || state.session !== session || state.disposed === true) return;
        const record = state.records.get(cycle);
        if (record === undefined || record.ended !== true || record.invalid === true || record.scheduled === true) return;
        if (record.mode !== 'source' && record.mode !== 'early-candidate') return;
        if (record.start.seq !== startSeq || record.summary.seq !== summarySeq || record.end.seq !== endSeq) return;
        const hasSource = own(metadata, 'sourceCommandId');
        if (hasSource !== record.start.hasSource) return;
        if (hasSource) {
          const source = metadata.sourceCommandId;
          if (typeof source !== 'string' || source === '' || source !== record.start.source) return;
        }
        // 早压只认 compactNow 返回元数据；手工压缩（有 command/run 回执）只认命令回执。
        if (record.start.turn !== null) return;
        if (record.mode === 'source' && state.commands.get(record.start.source)?.runSeen === true) return;
        scheduleProcess(record, 'early');
      } catch { /* ignore */ }
    },
    touchSession,
  };
}
