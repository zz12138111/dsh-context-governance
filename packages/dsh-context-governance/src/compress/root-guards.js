/**
 * P3：每根 guard 池（单订阅、按根路由、生命周期）。
 *
 * 边界：
 * - 只做路由/生命周期；guard 构造、policy、early 由 `createGuard` 注入（index 生产、测试可替身）；
 * - 全局只持有一个 `session/event` 订阅；每个根的事件串行处理，A 抛错不阻断 B；
 * - 无根/unmanaged 不建 guard、不写 per-root 审计（3A）；fail-closed 根关闭已有 guard；
 * - `closeAll` 先停订阅，再逐根 dispose；idle 只关空 guard，pending 周期不关。
 */

export const DEFAULT_GUARD_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_GUARD_SWEEP_MS = 60 * 1000;
export const DEFAULT_GUARD_WARN = 16;
export const DEFAULT_START_WAIT_MS = 120 * 1000;

export class RootGuardPoolError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RootGuardPoolError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function sessionIdOf(session) {
  const id = session?.header?.id ?? session?.id ?? null;
  return typeof id === 'string' && id !== '' ? id : null;
}

export class RootGuardPool {
  #ctx;
  #registry;
  #storePool;
  #createGuard;
  #rootAudit;
  #logger;
  #now;
  #idleMs;
  #sweepMs;
  #warnThreshold;
  #startWaitMs;
  #onFirstEvent;
  #readyFired = false;
  #guards = new Map();
  #opening = new Map();
  #queues = new Map();
  #earlyQueues = new Map();
  #subscription = null;
  #started = false;
  #closed = false;
  #timer = null;
  #warnedLimit = false;
  /** C36 ⑤：root-unresolved 审计去重（sessionId → 最近一次 cycle 键）。 */
  #unresolvedSeen = new Map();
  /** C36：每会话首个事件写一条 session-governed 根审计（dedupe by sessionId）。 */
  #governedSeen = new Set();

  constructor({
    ctx,
    registry,
    storePool,
    createGuard,
    rootAudit = null,
    logger = null,
    now = () => new Date(),
    idleMs = DEFAULT_GUARD_IDLE_MS,
    sweepMs = DEFAULT_GUARD_SWEEP_MS,
    warnThreshold = DEFAULT_GUARD_WARN,
    startWaitMs = DEFAULT_START_WAIT_MS,
    onFirstEvent = null,
  } = {}) {
    if (registry === null || registry === undefined) {
      throw new RootGuardPoolError('NO_REGISTRY', 'RootGuardPool requires a root registry');
    }
    if (storePool === null || storePool === undefined) {
      throw new RootGuardPoolError('NO_STORE_POOL', 'RootGuardPool requires a root store pool');
    }
    if (typeof createGuard !== 'function') {
      throw new RootGuardPoolError('NO_GUARD_FACTORY', 'RootGuardPool requires createGuard(entry, resources)');
    }
    this.#ctx = ctx ?? {};
    this.#registry = registry;
    this.#storePool = storePool;
    this.#createGuard = createGuard;
    this.#rootAudit = rootAudit;
    this.#logger = logger ?? this.#ctx?.logger ?? null;
    this.#now = now;
    this.#idleMs = Math.max(Number(idleMs) || DEFAULT_GUARD_IDLE_MS, 1000);
    this.#sweepMs = Math.max(Number(sweepMs) || DEFAULT_GUARD_SWEEP_MS, 1000);
    this.#warnThreshold = Math.max(Number(warnThreshold) || DEFAULT_GUARD_WARN, 1);
    this.#startWaitMs = Math.max(Number(startWaitMs) || DEFAULT_START_WAIT_MS, 10);
    this.#onFirstEvent = typeof onFirstEvent === 'function' ? onFirstEvent : null;
    this.#timer = setInterval(() => { void this.closeIdle(); }, this.#sweepMs);
    this.#timer.unref?.();
  }

  get started() { return this.#started; }
  get closed() { return this.#closed; }
  get startWaitMs() { return this.#startWaitMs; }
  get idleMs() { return this.#idleMs; }
  get size() { return this.#guards.size; }

  /**
   * C36 ⑤：无根/不可用 cwd 的会话不静默——写 `root-unresolved` 根审计，
   * 每会话每 cycle 至少 1 条（同 cycle 去重），不参与 `compaction-loss` 分型。
   */
  /**
   * C36：会话首次进入治理时写一条 `session-governed`（证明“有 session id 即受治”；
   * 与 `root-unresolved` 互补：一个证明纳管，一个证明无根但不静默）。
   */
  #noteGoverned(session, resolved) {
    const sessionId = sessionIdOf(session);
    if (sessionId === null || sessionId === undefined || sessionId === '') return;
    if (this.#governedSeen.has(sessionId)) return;
    this.#governedSeen.add(sessionId);
    if (this.#governedSeen.size > 2000) {
      const first = this.#governedSeen.values().next().value;
      if (first !== undefined) this.#governedSeen.delete(first);
    }
    this.#auditRoot('session-governed', {
      sessionId,
      cwd: resolved.cwd ?? '',
      root: resolved.entry?.root ?? null,
      rootId: resolved.entry?.rootId ?? null,
      source: resolved.source ?? null,
      subagent: resolved.isSubagent === true,
      ...(resolved.entry === null ? { reason: resolved.reason ?? 'no-root' } : {}),
    });
  }

  #noteUnresolved(session, resolved, event) {
    const sessionId = sessionIdOf(session);
    if (sessionId === null || sessionId === undefined || sessionId === '') return;
    const derived = event?.data?.compactionId
      ?? (event?.data?.turn !== undefined ? `turn:${event.data.turn}` : null);
    const previous = this.#unresolvedSeen.get(sessionId) ?? null;
    const cycle = derived ?? previous ?? 'session';
    if (previous === cycle) return;
    this.#unresolvedSeen.set(sessionId, cycle);
    if (this.#unresolvedSeen.size > 500) {
      const first = this.#unresolvedSeen.keys().next().value;
      if (first !== undefined) this.#unresolvedSeen.delete(first);
    }
    this.#auditRoot('root-unresolved', {
      sessionId,
      cwd: resolved.cwd ?? '',
      reason: resolved.reason ?? (resolved.entry === null ? 'no-root' : 'unmanaged-root'),
      cycle,
    });
  }

  #auditRoot(event, details) {
    try {
      this.#rootAudit?.append?.(event, details);
    } catch {
      /* 根审计失败不影响路由 */
    }
  }

  /** @returns {boolean} 该根审计是否真的写成功（P4-b：失败让调用方回落根审计）。 */
  #auditRecord(record, event, details) {
    try {
      return record?.audit?.append?.(event, details) === true;
    } catch {
      /* per-root 审计失败不影响路由，但必须让调用方知道 */
      return false;
    }
  }

  #checkLimit() {
    const count = this.#guards.size;
    if (count <= this.#warnThreshold || this.#warnedLimit) return;
    this.#warnedLimit = true;
    this.#auditRoot('root-guard-limit-warn', { count, threshold: this.#warnThreshold });
    this.#logger?.warn?.(
      `[context-governance] open root guards=${count} (threshold ${this.#warnThreshold}); ` +
      'continuing without a hard limit',
    );
  }

  #resolve(session) {
    try {
      const resolved = this.#registry.resolveSessionRoot(session);
      if (resolved === null || resolved === undefined) return null;
      return resolved;
    } catch (error) {
      this.#auditRoot('root-guard-error', {
        phase: 'resolve',
        sessionId: sessionIdOf(session),
        reason: String(error?.message ?? error).slice(0, 300),
      });
      return null;
    }
  }

  /** 只挂一个全局订阅；重复调用安全。 */
  start() {
    if (this.#closed || this.#started) return this;
    if (typeof this.#ctx?.on !== 'function') {
      this.#logger?.warn?.('[context-governance] ctx.on is unavailable; multi-root guard routing disabled');
      return this;
    }
    try {
      this.#subscription = this.#ctx.on('session/event', (session, event) => {
        this.route(session, event);
      });
      this.#started = true;
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] root guard routing registration failed: ${String(error?.message ?? error)}`);
    }
    return this;
  }

  /** 路由入口：同步判定根，异步按根串行；宿主不等 Promise。 */
  route(session, event) {
    if (this.#closed || !this.#started) return;
    if (!this.#readyFired) {
      this.#readyFired = true;
      try {
        this.#onFirstEvent?.();
      } catch (error) {
        this.#logger?.warn?.(`[context-governance] root guard ready hook failed: ${String(error?.message ?? error)}`);
      }
    }
    const resolved = this.#resolve(session);
    if (resolved === null) return;
    // fail-closed 后 registry 返回 unmanaged，但仍带 entry；必须先关已有 guard。
    if (resolved.entry !== null && resolved.entry?.state !== 'active' && this.#guards.has(resolved.entry.rootId)) {
      this.#enqueue(resolved.entry.rootId, () => this.dispose(resolved.entry.rootId, 'fail-closed'));
      return;
    }
    if (resolved.status !== 'managed' || resolved.entry === null) {
      // C36⑭：无根会话同样写 session-governed（首个可观测事件、同 session 去重）。
      this.#noteGoverned(session, resolved);
      this.#noteUnresolved(session, resolved, event);
      return;
    }
    this.#noteGoverned(session, resolved);
    const entry = resolved.entry;
    if (entry.state !== 'active') {
      this.#enqueue(entry.rootId, () => this.dispose(entry.rootId, 'fail-closed'));
      return;
    }
    // 主根已建时保持 P1/P2 的同步观测语义。早压单独排队：check 会等本轮报告，
    // 若把等待挂在事件队列上，同根的 summary/checkpoint/end 就永远轮不到 guard 处理。
    const existing = this.#guards.get(entry.rootId);
    if (existing !== undefined && !this.#queues.has(entry.rootId) && !this.#opening.has(entry.rootId)) {
      existing.lastUsed = this.#now();
      if (this.#handleGuard(existing, session, event) && event?.type === 'turn/end' && existing.early !== null) {
        this.#enqueueEarly(entry.rootId, () => this.#runEarly(existing, session));
      }
      return;
    }
    this.#enqueue(entry.rootId, async () => {
      if (this.#closed) return;
      let record;
      try {
        record = await this.#ensure(entry);
      } catch (error) {
        this.#auditRoot('root-guard-error', {
          phase: 'ensure',
          root: entry.root,
          rootId: entry.rootId,
          reason: String(error?.message ?? error).slice(0, 300),
        });
        throw error;
      }
      if (record === null) return;
      record.lastUsed = this.#now();
      if (!this.#handleGuard(record, session, event)) return;
      if (event?.type === 'turn/end' && record.early !== null) {
        this.#enqueueEarly(entry.rootId, () => this.#runEarly(record, session));
      }
    });
  }

  async #runEarly(record, session) {
    try {
      await record.early.check?.(session);
    } catch (error) {
      record.lastError = String(error?.message ?? error).slice(0, 300);
      this.#auditRecord(record, 'root-guard-error', {
        phase: 'early-check',
        root: record.entry.root,
        rootId: record.entry.rootId,
        sessionId: sessionIdOf(session),
        reason: record.lastError,
      });
      this.#logger?.warn?.(
        `[context-governance] root early check failed (${record.entry.root}): ${String(error?.message ?? error)}`,
      );
    }
  }

  /** 已建 guard 的事件同步处理，避免主根每条事件都排微任务（P1/P2 行为保持）。 */
  #handleGuard(record, session, event) {
    try {
      record.guard?.handleEvent?.(session, event);
      return true;
    } catch (error) {
      record.lastError = String(error?.message ?? error).slice(0, 300);
      this.#auditRecord(record, 'root-guard-error', {
        phase: 'handle-event',
        root: record.entry.root,
        rootId: record.entry.rootId,
        sessionId: sessionIdOf(session),
        reason: record.lastError,
      });
      this.#logger?.warn?.(
        `[context-governance] root guard error (${record.entry.root}): ${String(error?.message ?? error)}`,
      );
      return false;
    }
  }

  #enqueue(rootId, task) {
    const previous = this.#queues.get(rootId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task).catch((error) => {
      this.#logger?.warn?.(
        `[context-governance] root guard task failed (${rootId}): ${String(error?.message ?? error)}`,
      );
    });
    this.#queues.set(rootId, next);
    void next.finally(() => {
      if (this.#queues.get(rootId) === next) this.#queues.delete(rootId);
    });
  }

  #enqueueEarly(rootId, task) {
    const previous = this.#earlyQueues.get(rootId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task).catch((error) => {
      this.#logger?.warn?.(
        `[context-governance] root early task failed (${rootId}): ${String(error?.message ?? error)}`,
      );
    });
    this.#earlyQueues.set(rootId, next);
    void next.finally(() => {
      if (this.#earlyQueues.get(rootId) === next) this.#earlyQueues.delete(rootId);
    });
  }

  async #ensure(entry) {
    if (this.#closed) throw new RootGuardPoolError('POOL_CLOSED', 'root guard pool is closed');
    const existing = this.#guards.get(entry.rootId);
    if (existing !== undefined) return existing;
    const opening = this.#opening.get(entry.rootId);
    if (opening !== undefined) return opening;
    const task = (async () => {
      const handle = await this.#storePool.pin(entry);
      let built;
      try {
        built = await this.#createGuard(entry, {
          store: handle.store,
          audit: handle.audit,
          handle,
          pool: this,
          startWaitMs: this.#startWaitMs,
        });
      } catch (error) {
        try { handle.release?.(); } catch { /* ignore */ }
        throw error;
      }
      if (built === null || typeof built !== 'object' || built.guard === null || built.guard === undefined) {
        try { handle.release?.(); } catch { /* ignore */ }
        throw new RootGuardPoolError('NO_GUARD', `createGuard returned no guard for ${entry.root}`, {
          root: entry.root,
          rootId: entry.rootId,
        });
      }
      const record = {
        entry,
        guard: built.guard,
        policy: built.policy ?? null,
        early: built.early ?? null,
        dispose: typeof built.dispose === 'function' ? built.dispose : null,
        handle,
        audit: handle.audit,
        lastUsed: this.#now(),
        lastError: null,
      };
      this.#guards.set(entry.rootId, record);
      this.#checkLimit();
      return record;
    })();
    this.#opening.set(entry.rootId, task);
    try {
      return await task;
    } finally {
      if (this.#opening.get(entry.rootId) === task) this.#opening.delete(entry.rootId);
    }
  }

  /** 显式懒创建（index 主根/测试）；route 内部也走同一入口。 */
  async ensure(entry) {
    return this.#ensure(entry);
  }

  /** 按会话懒创建并返回记录；header/命令需要 store 时用。 */
  async ensureForSession(session) {
    const resolved = this.#resolve(session);
    if (resolved === null || resolved.status !== 'managed' || resolved.entry === null) return null;
    if (resolved.entry.state !== 'active') return null;
    return this.#ensure(resolved.entry);
  }

  #recordForResolved(resolved) {
    if (resolved === null || resolved.status !== 'managed' || resolved.entry === null) return null;
    return this.#guards.get(resolved.entry.rootId) ?? null;
  }

  /** early/header/status 用：只读已存在 guard，不触发懒创建。 */
  recordForSession(session) {
    if (this.#closed) return null;
    return this.#recordForResolved(this.#resolve(session));
  }

  recordForSessionId(sessionId) {
    if (this.#closed || typeof sessionId !== 'string' || sessionId === '') return null;
    return this.recordForSession({ id: sessionId, header: { id: sessionId } });
  }

  guardForSession(session) {
    return this.recordForSession(session)?.guard ?? null;
  }

  policyForSession(session) {
    return this.recordForSession(session)?.policy ?? null;
  }

  /**
   * 1.1.0 D2：配置热更新时按 **root 级** 替换生效策略（只改该 root 的 record.policy）。
   * 只换策略本身：不重建 guard、不动 `policyForSession` 的返回语义（调用方零改动）。
   * @param {string} rootId root 登记 id
   * @param {object} policy 新的 `policy.resolve()` 结果（`buildPolicyState().policy`）
   * @returns {boolean} 该 root 是否有已建 guard 并被更新
   */
  updatePolicy(rootId, policy) {
    if (this.#closed || typeof rootId !== 'string' || rootId === '') return false;
    const record = this.#guards.get(rootId);
    if (record === undefined || record === null) return false;
    record.policy = policy;
    return true;
  }

  policyForSessionId(sessionId) {
    return this.recordForSessionId(sessionId)?.policy ?? null;
  }

  auditForSession(session) {
    return this.recordForSession(session)?.audit ?? null;
  }

  auditForSessionId(sessionId) {
    return this.recordForSessionId(sessionId)?.audit ?? null;
  }

  /** 供 header 等按根读 store；只取已打开 guard，不在这里开新 store。 */
  storeForSession(session) {
    return this.recordForSession(session)?.handle?.store ?? null;
  }

  storeForSessionId(sessionId) {
    return this.recordForSessionId(sessionId)?.handle?.store ?? null;
  }

  recordForEntry(entry) {
    if (entry === null || entry === undefined) return null;
    return this.#guards.get(entry.rootId) ?? null;
  }

  async dispose(rootId, reason = 'dispose') {
    const record = this.#guards.get(rootId) ?? null;
    if (record === null) return false;
    this.#guards.delete(rootId);
    try {
      record.early?.stop?.();
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] early stop failed (${rootId}): ${String(error?.message ?? error)}`);
    }
    try {
      if (record.dispose !== null) await record.dispose(reason);
      else if (typeof record.guard?.dispose === 'function') await record.guard.dispose(reason);
      else if (typeof record.guard?.stop === 'function') record.guard.stop();
    } catch (error) {
      this.#auditRecord(record, 'root-guard-error', {
        phase: 'dispose',
        root: record.entry.root,
        rootId,
        reason: String(error?.message ?? error).slice(0, 300),
      });
      this.#logger?.warn?.(`[context-governance] root guard dispose failed (${rootId}): ${String(error?.message ?? error)}`);
    }
    try {
      await record.handle?.release?.();
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] root guard store release failed (${rootId}): ${String(error?.message ?? error)}`);
    }
    // P4-b（rc.12a）：dispose 的审计**不得重建已删的根目录**。
    // `AuditLog.append` 现在不建目录；写不进去（根被删/被移走）→ 回落根审计并显式标
    // `root-unresolved{reason:'root-gone'}`，做到"不造根 + 不静默"。
    if (this.#auditRecord(record, 'root-guard-disposed', {
      root: record.entry.root,
      rootId,
      reason,
    }) !== true) {
      this.#auditRoot('root-unresolved', {
        root: record.entry.root,
        rootId,
        reason: 'root-gone',
      });
    }
    return true;
  }

  async closeIdle() {
    if (this.#closed) return 0;
    const now = this.#now().getTime();
    let closed = 0;
    for (const [rootId, record] of [...this.#guards.entries()]) {
      // 刚处理 turn/end 的根可能正有早压排队。早压只延长保活，不因 idle 回收它
      // 仍在使用的 guard；早压真正结束后 lastUsed 未刷新，仍可在下次清扫回收。
      const earlyBusy = this.#earlyQueues.has(rootId);
      if (now - record.lastUsed.getTime() <= this.#idleMs || earlyBusy) continue;
      const pending = Number(record.guard?.status?.stats?.pending) || 0;
      const earlyPending = record.early?.hasPending?.() === true;
      if (pending > 0 || earlyPending) continue;
      if (await this.dispose(rootId, 'idle')) closed += 1;
    }
    return closed;
  }

  /** 先停全局订阅，再逐根 dispose；单根失败不阻断其他根。 */
  async closeAll(reason = 'dispose') {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#subscription?.(); } catch { /* ignore */ }
    this.#subscription = null;
    this.#started = false;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const openings = [...this.#opening.values()];
    if (openings.length > 0) await Promise.allSettled(openings);
    for (const rootId of [...this.#guards.keys()]) {
      await this.dispose(rootId, reason);
    }
    this.#queues.clear();
    this.#earlyQueues.clear();
    this.#opening.clear();
  }

  /** 供 `/cg status`；不含消息正文。 */
  stats() {
    const guards = [...this.#guards.values()].map((record) => ({
      root: record.entry.root,
      rootId: record.entry.rootId,
      project: record.entry.project ?? null,
      lastUsed: record.lastUsed.toISOString(),
      pending: Number(record.guard?.status?.stats?.pending) || 0,
      earlyPending: record.early?.hasPending?.() === true,
      lastError: record.lastError,
    }));
    return {
      started: this.#started,
      closed: this.#closed,
      count: guards.length,
      idleMs: this.#idleMs,
      startWaitMs: this.#startWaitMs,
      warned: this.#warnedLimit,
      guards,
    };
  }
}
