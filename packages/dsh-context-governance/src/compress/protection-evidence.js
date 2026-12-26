/**
 * FR-18 / FR-19 / SC-15 / R-03：压缩保护专用的非记忆安全证据域。
 *
 * 这个模块只替代原「已物化保护条」能提供的那一部分 coverage 资格：
 *   latest-user、batch、rollback 三类。它不实现或修改 verifyProtection，
 *   不改变 snapshot / summaryEvent / postSurfaceNodes / checkpointSeq 等原谓词输入，
 *   也不把三类以外的 rules / unpaired-calls 当作覆盖凭据。
 *
 * 边界：
 *   - 独立目录、独立文件、独立随机 ID（psev_<hex>）；不读写 MemoryStore、摘要域、指针或 A2。
 *   - 只存 sessionId、compactionId、kind、不透明 ID、提交/到期/退役状态。
 *     不接收、不派生、不保存正文、摘要、片段、嵌入、摘要 hash、seq、标题、detail、路径、callId。
 *   - 资格只在「原子落盘并 fsync 的 committed 文件」上成立；不在内存里缓存授权结果。
 *     读时重新校验格式、版本、长度、CRC32、字段、身份、kind、到期与退役状态；任何失败都 fail-closed。
 *   - 每周期独立 backing，deduped:false，不做依赖正文的标题去重。同周期同 kind 重复提交幂等。
 *   - 安全生命周期从提交时刻起按实际 MemoryStore.memoryPolicy.proposedTtlDays 推导（默认 7 天，
 *     0=不自动过期）；不随摘要 T/N 延长，也不另设配置。
 *     验证结束时由调用方 retire；过期由 prune 清走。退役以空 entries 的墓碑阻止迟到提交，
 *     该墓碑也不延长原到期时刻。无 .bak，本域本身没有可恢复的正文。
 *
 * 调用方（runtime 集成）仍须保留自己的门禁：只对主会话、可写的真实压缩周期调用 commit，
 * 且必须在摘要/校验物化前 await 或交给 flush 等待该 Promise。staging、失败写、旧条目或摘要
 * 都不能代替这里已提交的清单。本模块不判断「何时能提交」。
 */

import { createHash, randomBytes } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';

export const PROTECTION_EVIDENCE_FORMAT = 'dsh-context-governance/protection-evidence';
export const PROTECTION_EVIDENCE_VERSION = 1;

/** 只有这三类原来是 runtime 会从已物化保护条转 fail→pass 的 coverage 输入。 */
export const PROTECTION_EVIDENCE_KINDS = Object.freeze([
  'latest-user',
  'batch',
  'rollback',
]);

/** 对齐 MemoryStore 的 proposed 默认 TTL（7 天）；仅供默认/兼容用途，实际期限来自 ttlDays。 */
export const PROTECTION_EVIDENCE_DEFAULT_TTL_DAYS = 7;
export const PROTECTION_EVIDENCE_MAX_TTL_DAYS = 365;
export const PROTECTION_EVIDENCE_TTL_MS = PROTECTION_EVIDENCE_DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000;
/** 早压到此 reserve 之后、真实 compactionId 才到达的短期占位；不是本模块的读授权。 */
export const PROTECTION_EVIDENCE_DRAFT_PREFIX = 'early-';

const KIND_ORDER = new Map(PROTECTION_EVIDENCE_KINDS.map((kind, index) => [kind, index]));
const ID_PATTERN = /^psev_[0-9a-f]{32}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const CRC_PATTERN = /^[0-9a-f]{8}$/;
const ENVELOPE_KEYS = Object.freeze(['format', 'version', 'byteLength', 'crc32', 'payload']);
const PAYLOAD_KEYS = Object.freeze([
  'state', 'sessionId', 'compactionId', 'committedAt', 'expiresAt', 'retiredAt', 'entries',
]);
const ENTRY_KEYS = Object.freeze(['id', 'kind']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, expected) {
  if (!isObject(value)) return false;
  const actual = Object.keys(value);
  return actual.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function validIdText(value) {
  return typeof value === 'string' && value.length > 0;
}

function nonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** 与 MemoryStore 的 clampDays 同口径（0=关闭/不自动过期，上限 365；非有限回默认）。 */
function normalizeTtlDays(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return PROTECTION_EVIDENCE_DEFAULT_TTL_DAYS;
  return Math.min(Math.max(Math.trunc(parsed), 0), PROTECTION_EVIDENCE_MAX_TTL_DAYS);
}

function failed(code, extra = {}) {
  return { ok: false, code, ...extra };
}

function emptyCoverage() {
  return { entries: [], materializedIds: [] };
}

/**
 * 仅由 sessionId + compactionId 得到稳定、无原文的文件定位符。
 * 这是身份定位 hash，不是摘要或保护正文 hash；两者都不进入本模块。
 */
export function protectionEvidenceLocator(sessionId, compactionId) {
  if (!validIdText(sessionId) || !validIdText(compactionId)) return null;
  return createHash('sha256')
    .update(JSON.stringify([sessionId, compactionId]), 'utf8')
    .digest('hex');
}

/**
 * 纯函数：镜像 buildProtectionItems 会实际发出条目的三个条件，供 runtime 在提交时判定 kinds。
 * 只读内存 snapshot 的存在性/非空布尔，不返回也不持久化其内容。rules / unpaired-calls 永不纳入。
 * 调用方仍须保留自己的门禁（主会话、可写、真实活动周期等）；这不是 verifyProtection。
 *
 * @param {{latestUser?: object|null, batch?: {statePath?: string|null, ratios?: string[]}|null, rollback?: object|null}} snapshot
 * @returns {string[]} 按固定顺序排列的可提交 kinds
 */
export function protectionEvidenceKindsFromSnapshot(snapshot) {
  if (!isObject(snapshot)) return [];
  const kinds = [];
  if (snapshot.latestUser !== null && snapshot.latestUser !== undefined) kinds.push('latest-user');
  const batch = snapshot.batch;
  if (batch !== null && batch !== undefined
    && (Boolean(batch.statePath) || (Array.isArray(batch.ratios) && batch.ratios.length > 0))) {
    kinds.push('batch');
  }
  if (snapshot.rollback !== null && snapshot.rollback !== undefined) kinds.push('rollback');
  return kinds;
}

/**
 * 早压门禁：对不透明占位 cycle 落盘（真正授权前仍须 bindDraft）。只给 runtime 用；
 * 调用方必须等它 resolve ok:true 才调用 compactNow。草稿只写这一个占位文件名；
 * pending 中的占位不阻止未来 compactionId 等值碰撞（实际 UUID 与该前缀不可能相同）。
 */
export function protectionEvidenceDraftId() {
  return `${PROTECTION_EVIDENCE_DRAFT_PREFIX}${randomBytes(16).toString('hex')}`;
}

export function protectionEvidenceIsDraftId(compactionId) {
  // 仅认本模块签发的确切形状（early- + 32 hex）。旧测试/宿主实际 cycle 名可能恰以
  // "early-" 开头，不能因此误把真实周期当作草稿。
  return typeof compactionId === 'string' && /^early-[0-9a-f]{32}$/.test(compactionId);
}

function positiveDuration(value, fallback, name) {
  const chosen = value === undefined ? fallback : value;
  if (!Number.isFinite(chosen) || chosen < 0) throw new TypeError(`${name} must be a non-negative finite number`);
  return chosen;
}

/**
 * 独立安全证据 store。rootDir 是专用的本域根，不是 MemoryStore / 摘要根；
 * 文件只写在 <rootDir>/v1/{cycles,tmp,locks} 内，不与任何记忆命名空间共用数据文件。
 */
export class ProtectionEvidenceStore {
  #rootDir;
  #cyclesDir;
  #tmpDir;
  #locksDir;
  #fs;
  #now;
  #logger;
  #pending = new Set();
  #lockTimeoutMs;
  #staleLockMs;
  #retryMs;
  #tempMaxAgeMs;
  #ttlDays;

  /**
   * @param {object} options
   * @param {string} options.rootDir 专用证据根目录（必填；与普通记忆/摘要/指针/A2 分离）。
   * @param {object} [options.fs] 可按方法覆盖的 node:fs/promises（测试故障注入）。
   * @param {() => number} [options.now] 毫秒墙钟（测到期/清理；不控制锁超时的真实等待）。
   * @param {{warn?: Function}|null} [options.logger] 只写错误码/定位符，不写正文或原始条目。
   * @param {number} [options.lockTimeoutMs] 同周期互斥等待上限，超过返回 LOCK_BUSY。
   * @param {number} [options.staleLockMs] 无 owner/坏 owner 的锁目录可回收的静默时长。
   * @param {number} [options.retryMs] 锁重试间隔。
   * @param {number} [options.tempMaxAgeMs] prune 清理老旧 tmp 的年龄门槛。
   * @param {number} [options.ttlDays] 实际生效的 memory.proposedTtlDays（默认 7；0=不自动过期）。
   */
  constructor({
    rootDir,
    fs = null,
    now = () => Date.now(),
    logger = null,
    lockTimeoutMs = 5_000,
    staleLockMs = 30_000,
    retryMs = 10,
    tempMaxAgeMs = 60_000,
    ttlDays = PROTECTION_EVIDENCE_DEFAULT_TTL_DAYS,
  } = {}) {
    if (typeof rootDir !== 'string' || rootDir.length === 0) {
      throw new TypeError('ProtectionEvidenceStore rootDir must be a non-empty dedicated directory');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.#rootDir = path.resolve(rootDir);
    this.#cyclesDir = path.join(this.#rootDir, 'v1', 'cycles');
    this.#tmpDir = path.join(this.#rootDir, 'v1', 'tmp');
    this.#locksDir = path.join(this.#rootDir, 'v1', 'locks');
    this.#fs = { ...fsPromises, ...(isObject(fs) ? fs : {}) };
    this.#now = now;
    this.#logger = logger;
    this.#lockTimeoutMs = positiveDuration(lockTimeoutMs, 5_000, 'lockTimeoutMs');
    this.#staleLockMs = positiveDuration(staleLockMs, 30_000, 'staleLockMs');
    this.#retryMs = positiveDuration(retryMs, 10, 'retryMs');
    this.#tempMaxAgeMs = positiveDuration(tempMaxAgeMs, 60_000, 'tempMaxAgeMs');
    this.#ttlDays = normalizeTtlDays(ttlDays);
  }

  /** 专用证据根（绝对路径）；不是其他域的可注入入口。 */
  get rootDir() {
    return this.#rootDir;
  }

  /** 当前生效的安全生命周期（天；0=不自动过期），与构造时传入的实际 MemoryStore 配置一致。 */
  get ttlDays() {
    return this.#ttlDays;
  }

  #expiresAtFor(committedAt) {
    return this.#ttlDays <= 0 ? null : committedAt + this.#ttlDays * 24 * 60 * 60 * 1000;
  }

  #isExpired(payload) {
    return payload.expiresAt !== null && this.#nowMs() > payload.expiresAt;
  }

  /** 当前实例尚未落定的 commit/retire/prune 操作数（flush 等待它们）。 */
  get pendingCount() {
    return this.#pending.size;
  }

  /**
   * 输入身份必须完整且原样匹配；不 trim、不改大小写。
   * 合法时返回绝对 manifest 路径（仅身份 metadata hash 作文件名），否则 null。
   */
  manifestPath(input) {
    const identity = this.#identity(input);
    if (!identity.ok) return null;
    return path.join(this.#cyclesDir, `${this.#locator(identity.sessionId, identity.compactionId)}.json`);
  }

  #identity(input) {
    if (!isObject(input)) return failed('INVALID_INPUT');
    const { sessionId, compactionId } = input;
    if (!validIdText(sessionId)) return failed('INVALID_SESSION_ID');
    if (!validIdText(compactionId)) return failed('INVALID_COMPACTION_ID');
    return { ok: true, sessionId, compactionId };
  }

  #locator(sessionId, compactionId) {
    // The caller already validated both fields; this assertion is a guard against future drift.
    const locator = protectionEvidenceLocator(sessionId, compactionId);
    if (locator === null) throw new TypeError('invalid protection evidence identity');
    return locator;
  }

  #normalizeKinds(kinds) {
    if (!Array.isArray(kinds) || kinds.length === 0) return failed('INVALID_KINDS');
    const present = new Set();
    for (const kind of kinds) {
      if (typeof kind !== 'string' || !KIND_ORDER.has(kind)) return failed('INVALID_KINDS');
      present.add(kind);
    }
    return { ok: true, kinds: PROTECTION_EVIDENCE_KINDS.filter((kind) => present.has(kind)) };
  }

  #nowMs() {
    const value = this.#now();
    if (!Number.isFinite(value)) throw new RangeError('protection evidence clock returned a non-finite value');
    return value;
  }

  #warn(code, locator = null, errno = null) {
    try {
      const place = typeof locator === 'string' && HASH_PATTERN.test(locator) ? ` ${locator.slice(0, 12)}…` : '';
      const cause = typeof errno === 'string' && /^[A-Z0-9_]+$/.test(errno) ? ` (${errno})` : '';
      this.#logger?.warn?.(`[context-governance] protection evidence ${code}${place}${cause}`);
    } catch {
      /* 日志失败不影响安全判定/主流程 */
    }
  }

  #unexpected(code, error, extra = {}) {
    const errno = typeof error?.code === 'string' ? error.code : null;
    this.#warn(code, null, errno);
    return failed(code, { ...extra, ...(errno === null ? {} : { errno }) });
  }

  #track(promise) {
    let tracked;
    tracked = promise.finally(() => {
      this.#pending.delete(tracked);
    });
    this.#pending.add(tracked);
    // 调用方可以忽略 Promise；flush 仍会等它。操作自身返回失败结果而非抛错。
    tracked.catch(() => {});
    return tracked;
  }

  /**
   * 等待本实例已发起的 commit/retire/prune 真正结束。
   * 注意：commitChecklist 的 Promise 本身也只在 fsync + rename 完成后 resolve；
   * runtime.flush 可以直接 await 该 Promise，也可以 await store.flush()。
   */
  async flush() {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
    return { ok: true, pending: 0 };
  }

  #encode(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const envelope = {
      format: PROTECTION_EVIDENCE_FORMAT,
      version: PROTECTION_EVIDENCE_VERSION,
      byteLength: bytes.length,
      crc32: crc32(bytes).toString(16).padStart(8, '0'),
      payload,
    };
    return `${JSON.stringify(envelope)}\n`;
  }

  #decode(raw) {
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return failed('INVALID_JSON');
    }
    if (!isObject(envelope)) return failed('INVALID_ENVELOPE');
    if (envelope.format !== PROTECTION_EVIDENCE_FORMAT) return failed('INVALID_FORMAT');
    if (typeof envelope.version !== 'number') return failed('INVALID_ENVELOPE');
    if (envelope.version !== PROTECTION_EVIDENCE_VERSION) return failed('UNKNOWN_VERSION');
    if (!exactKeys(envelope, ENVELOPE_KEYS)) return failed('INVALID_ENVELOPE');
    if (!Number.isSafeInteger(envelope.byteLength) || envelope.byteLength < 0
      || typeof envelope.crc32 !== 'string' || !CRC_PATTERN.test(envelope.crc32)
      || !isObject(envelope.payload)) {
      return failed('INVALID_ENVELOPE');
    }
    let canonical;
    try {
      canonical = Buffer.from(JSON.stringify(envelope.payload), 'utf8');
    } catch {
      return failed('INVALID_PAYLOAD');
    }
    if (canonical.length !== envelope.byteLength) return failed('INTEGRITY_FAILED');
    const digest = crc32(canonical).toString(16).padStart(8, '0');
    if (digest !== envelope.crc32) return failed('INTEGRITY_FAILED');
    return { ok: true, payload: envelope.payload };
  }

  /** 结构校验不含时间/调用方身份；对象必须恰好只有约定字段，未知字段 fail-closed。 */
  #validPayload(payload) {
    if (!exactKeys(payload, PAYLOAD_KEYS)) return failed('INVALID_PAYLOAD');
    if (payload.state !== 'committed' && payload.state !== 'retired') return failed('INVALID_PAYLOAD');
    if (!validIdText(payload.sessionId) || !validIdText(payload.compactionId)) return failed('INVALID_PAYLOAD');
    if (!nonNegativeSafeInteger(payload.committedAt)) return failed('INVALID_PAYLOAD');
    if (this.#ttlDays <= 0) {
      // 0=原 MemoryStore 规则下 proposed 不自动过期；必须显式 null，不能伪造成不会到的数值。
      if (payload.expiresAt !== null) return failed('INVALID_PAYLOAD');
    } else if (!nonNegativeSafeInteger(payload.expiresAt)
      || payload.expiresAt !== this.#expiresAtFor(payload.committedAt)) {
      return failed('INVALID_PAYLOAD');
    }
    if (!Array.isArray(payload.entries)) return failed('INVALID_PAYLOAD');

    if (payload.state === 'committed') {
      if (payload.retiredAt !== null || payload.entries.length === 0) return failed('INVALID_PAYLOAD');
    } else if (!nonNegativeSafeInteger(payload.retiredAt) || payload.entries.length !== 0) {
      return failed('INVALID_PAYLOAD');
    }

    let previousKind = -1;
    const seenIds = new Set();
    for (const entry of payload.entries) {
      if (!exactKeys(entry, ENTRY_KEYS)) return failed('INVALID_PAYLOAD');
      if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id)) return failed('INVALID_PAYLOAD');
      if (typeof entry.kind !== 'string' || !KIND_ORDER.has(entry.kind)) return failed('INVALID_PAYLOAD');
      const order = KIND_ORDER.get(entry.kind);
      // 固定顺序使同一提交的序列化确定，也让重复 kind/不确定排序在读取时显式失败。
      if (order <= previousKind || seenIds.has(entry.id)) return failed('INVALID_PAYLOAD');
      previousKind = order;
      seenIds.add(entry.id);
    }
    return { ok: true, payload };
  }

  /** 读原始 committed 或 retired 记录；只按调用方 locator 的精确文件读取，不扫描、不读 tmp/bak。 */
  async #readManifest(locator) {
    const file = path.join(this.#cyclesDir, `${locator}.json`);
    let raw;
    try {
      raw = await this.#fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return failed('NOT_FOUND');
      this.#warn('READ_FAILED', locator, error?.code);
      return failed('READ_FAILED', { errno: typeof error?.code === 'string' ? error.code : null });
    }
    const decoded = this.#decode(raw);
    if (!decoded.ok) {
      this.#warn(decoded.code, locator);
      return decoded;
    }
    const checked = this.#validPayload(decoded.payload);
    if (!checked.ok) {
      this.#warn(checked.code, locator);
      return checked;
    }
    const { sessionId, compactionId } = checked.payload;
    if (protectionEvidenceLocator(sessionId, compactionId) !== locator) {
      this.#warn('IDENTITY_MISMATCH', locator);
      return failed('IDENTITY_MISMATCH');
    }
    return { ok: true, payload: checked.payload };
  }

  /**
   * 崩溃/早期占用到期清理：runtime 按 sessionId+compactionId 在本周期前回收自己的旧草稿与过期的
   * 实际周期（仅本域 committed/retired，不碰损坏文件）。不读其它会话、不改普通/摘要存储。
   * 仅用于显式收尾/启动触达，不是后台重试；错误码不授权。
   */
  async pruneCycle(input) {
    const identity = this.#identity(input);
    if (!identity.ok) return failed(identity.code, { removed: false });
    const locator = this.#locator(identity.sessionId, identity.compactionId);
    const loaded = await this.#readManifest(locator);
    if (!loaded.ok) return failed(loaded.code, { removed: false, ...(loaded.errno ? { errno: loaded.errno } : {}) });
    if (!this.#isExpired(loaded.payload)) return { ok: true, removed: false, kept: true };
    try {
      await this.#fs.rm(path.join(this.#cyclesDir, `${locator}.json`), { force: true });
      return { ok: true, removed: true, kept: false };
    } catch (error) {
      return this.#unexpected('PRUNE_FAILED', error, { removed: false });
    }
  }

  /** 资格校验：结构+locator 已过后，再检查调用方完整身份、到期、退役；不实现 verifyProtection。 */
  async #authorizedManifest(locator, identity) {
    // 早压占位可存可绑定，但永远不是 coverage 的资格主体。
    if (protectionEvidenceIsDraftId(identity.compactionId)) return failed('DRAFT_NOT_AUTHORIZED');
    const loaded = await this.#readManifest(locator);
    if (!loaded.ok) return loaded;
    const payload = loaded.payload;
    if (payload.sessionId !== identity.sessionId || payload.compactionId !== identity.compactionId) {
      this.#warn('IDENTITY_MISMATCH', locator);
      return failed('IDENTITY_MISMATCH');
    }
    if (this.#isExpired(payload)) return failed('EXPIRED');
    if (payload.state !== 'committed') return failed('RETIRED');
    return { ok: true, payload };
  }

  #entryViews(entries) {
    return entries.map((entry) => ({ id: entry.id, kind: entry.kind, deduped: false }));
  }

  #successView(payload, changed = null) {
    const entries = this.#entryViews(payload.entries);
    const view = {
      ok: true,
      materialized: true,
      state: 'committed',
      entries,
      materializedIds: entries.map((entry) => entry.id),
      committedAt: payload.committedAt,
      expiresAt: payload.expiresAt,
    };
    if (changed !== null) view.changed = changed;
    return view;
  }

  /**
   * 提交/幂等补齐本周期清单。Promise 仅在文件 writeFile → filehandle.sync → rename 完成后
   * resolve 且 materialized:true；输入错误、锁忙、写失败、既有文件损坏/过期/退役都返回
   * ok:false、materialized:false，绝不覆盖坏证据来把失败变成可授权。
   *
   * 同周期同 kind 复用已签发 ID；不同 kind 在周期内合并，每周期仍是一份独立 backing。
   * 本域特意不做旧标题去重：deduped 恒 false，跨周期不借证/不合并。
   *
   * @returns {Promise<object>} 成功含 entries([{id,kind,deduped:false}])、materializedIds、changed。
   */
  commitChecklist(input) {
    const identity = this.#identity(input);
    if (!identity.ok) return Promise.resolve(failed(identity.code, { materialized: false, entries: [], materializedIds: [] }));
    if (protectionEvidenceIsDraftId(identity.compactionId)) {
      return Promise.resolve(failed('DRAFT_NOT_AUTHORIZED', { materialized: false, entries: [], materializedIds: [] }));
    }
    const kinds = this.#normalizeKinds(input.kinds);
    if (!kinds.ok) return Promise.resolve(failed(kinds.code, { materialized: false, entries: [], materializedIds: [] }));
    return this.#track(this.#commitInner(identity, kinds.kinds).catch((error) => this.#unexpected('COMMIT_FAILED', error, {
      materialized: false, entries: [], materializedIds: [],
    })));
  }

  async #commitInner(identity, kinds) {
    const locator = this.#locator(identity.sessionId, identity.compactionId);
    const outcome = await this.#withCycleLock(locator, async () => {
      const nowMs = Math.trunc(this.#nowMs());
      if (!nonNegativeSafeInteger(nowMs)) return failed('INVALID_CLOCK');
      const existing = await this.#authorizedManifest(locator, identity);
      if (!existing.ok && existing.code !== 'NOT_FOUND') {
        return failed(existing.code, {
          materialized: false, entries: [], materializedIds: [],
          ...(existing.errno === undefined ? {} : { errno: existing.errno }),
        });
      }

      let payload;
      if (existing.ok) {
        payload = existing.payload;
      } else {
        payload = {
          state: 'committed',
          sessionId: identity.sessionId,
          compactionId: identity.compactionId,
          committedAt: nowMs,
          expiresAt: this.#expiresAtFor(nowMs),
          retiredAt: null,
          entries: [],
        };
      }
      return this.#amendCommitted(locator, payload, kinds, nowMs);
    });
    if (!outcome.ok) return failed(outcome.code, {
      materialized: false, entries: [], materializedIds: [],
      ...(outcome.errno === undefined ? {} : { errno: outcome.errno }),
    });
    return outcome.value;
  }

  /** 锁内的 committed 幂等补齐；draft 的显式提升走单独的 retire(draft) 后才 commit。 */
  async #amendCommitted(locator, payload, kinds, nowMs) {
    const have = new Set(payload.entries.map((entry) => entry.kind));
    const entries = [...payload.entries];
    let changed = false;
    for (const kind of kinds) {
      if (have.has(kind)) continue;
      entries.push({ id: `psev_${randomBytes(16).toString('hex')}`, kind });
      have.add(kind);
      changed = true;
    }
    if (!changed) return this.#successView(payload, false);
    entries.sort((left, right) => KIND_ORDER.get(left.kind) - KIND_ORDER.get(right.kind));
    const next = { ...payload, state: 'committed', retiredAt: null, entries };
    const structurallyValid = this.#validPayload(next);
    if (!structurallyValid.ok) return failed('INVALID_PAYLOAD', { materialized: false, entries: [], materializedIds: [] });
    const written = await this.#writeManifest(locator, next);
    if (!written.ok) {
      return failed(written.code, {
        materialized: false, entries: [], materializedIds: [],
        ...(written.errno === undefined ? {} : { errno: written.errno }),
      });
    }
    // nowMs is passed for symmetry; TTL is fixed from the first committed moment, never extended.
    void nowMs;
    return this.#successView(next, true);
  }

  /**
   * 早压专用：先在不透明 provisional（early-<rand>）上真实落盘一套 kinds，再绑定
   * 实际 compactionId。绝不为尚未 start 的真实周期猜 ID 或写授权记录。
   * Promise 只在占位 writeFile→sync→rename 完成后 resolve（ok:true / committed:true）；
   * 失败返回 ok:false 且不得调用 compactNow。同周期再次 reserve 幂等返回同一草稿。
   *
   * 绑定成功会先退役草稿、再为实际（sessionId, compactionId）提交同一套 kinds，
   * 返回的 entries 是新实际周期记录（全新 psev_* ID）；调用方须等 bindDraft 后才拿
   * 实际 compactionId 读 coverage。崩溃在两步之间只会留下不可授权的占位或空窗，
   * 绝不为未知 compactionId 预授证据。
   */
  async reserveDraft({ sessionId, draftId, kinds } = {}) {
    if (!validIdText(sessionId)) return failed('INVALID_SESSION_ID', { committed: false, draftId: null, kinds: [] });
    if (!validIdText(draftId) || !protectionEvidenceIsDraftId(draftId)) {
      return failed('INVALID_DRAFT_ID', { committed: false, draftId: null, kinds: [] });
    }
    const normalized = this.#normalizeKinds(kinds);
    if (!normalized.ok) return failed(normalized.code, { committed: false, draftId, kinds: [] });
    return this.#track(this.#reserveDraftInner(sessionId, draftId, normalized.kinds)
      .catch((error) => this.#unexpected('DRAFT_FAILED', error, { committed: false, draftId, kinds: [] })));
  }

  async #reserveDraftInner(sessionId, draftId, kinds) {
    const identity = { sessionId, compactionId: draftId };
    const locator = this.#locator(sessionId, draftId);
    const outcome = await this.#withCycleLock(locator, async () => {
      const nowMs = Math.trunc(this.#nowMs());
      if (!nonNegativeSafeInteger(nowMs)) return failed('INVALID_CLOCK');
      const existing = await this.#readManifest(locator);
      if (existing.ok) {
        if (existing.payload.sessionId !== sessionId || existing.payload.compactionId !== draftId) {
          return failed('IDENTITY_MISMATCH');
        }
        const check = this.#validPayload(existing.payload);
        if (!check.ok) return check;
        if (existing.payload.state !== 'committed') return failed('DRAFT_RETIRED');
        const have = new Set(existing.payload.entries.map((entry) => entry.kind));
        if (this.#isExpired(existing.payload)) return failed('EXPIRED');
        if (!kinds.every((kind) => have.has(kind))) return failed('DRAFT_KINDS_MISMATCH');
        return { ok: true, entries: this.#entryViews(existing.payload.entries) };
      }
      if (existing.code !== 'NOT_FOUND') return existing;
      const payload = {
        state: 'committed',
        sessionId,
        compactionId: draftId,
        committedAt: nowMs,
        expiresAt: this.#expiresAtFor(nowMs),
        retiredAt: null,
        entries: kinds.map((kind) => ({ id: `psev_${randomBytes(16).toString('hex')}`, kind })),
      };
      const checked = this.#validPayload(payload);
      if (!checked.ok) return checked;
      const written = await this.#writeManifest(locator, payload);
      if (!written.ok) return written;
      return { ok: true, entries: this.#entryViews(payload.entries) };
    });
    if (!outcome.ok) return failed(outcome.code, {
      committed: false, draftId, kinds: [],
      ...(outcome.errno === undefined ? {} : { errno: outcome.errno }),
    });
    // #withCycleLock 用 {ok,value} 包住回调结果；回调里的 failed/成功对象在 value 内。
    const result = outcome.value;
    if (result?.ok !== true) return failed(result?.code ?? 'DRAFT_FAILED', {
      committed: false, draftId, kinds: [],
      ...(result?.errno === undefined ? {} : { errno: result.errno }),
    });
    if (!Array.isArray(result.entries)) return failed('DRAFT_FAILED', { committed: false, draftId, kinds: [] });
    return { ok: true, committed: true, draftId, kinds: [...kinds], entries: result.entries };
  }

  /**
   * 早压 accepted 后的唯一绑定：以本次实际 start 事件 sessionId/compactionId 转正。
   * 已绑定过同实际周期则仅返回其当前已持久 IDs（幂等）；草稿必须仍有效、未退役且
   * 含所需全部 kinds，否则返回失败（不授）。先 retire 草稿，再 commit 实际周期；
   * 第二次写失败时不返回既有草稿伪作实际 coverage，后续可以真实 ID 再提交新证据。
   * 隔离：不读 snapshot / summary / 正文；只用组合身份。
   */
  async bindDraft({ sessionId, draftId, compactionId, kinds } = {}) {
    if (!validIdText(sessionId) || !validIdText(compactionId)) {
      return failed('INVALID_INPUT', { bound: false, materialized: false, entries: [], materializedIds: [] });
    }
    if (!validIdText(draftId) || !protectionEvidenceIsDraftId(draftId) || compactionId === draftId) {
      return failed('INVALID_DRAFT_ID', { bound: false, materialized: false, entries: [], materializedIds: [] });
    }
    if (protectionEvidenceIsDraftId(compactionId)) {
      return failed('INVALID_COMPACTION_ID', { bound: false, materialized: false, entries: [], materializedIds: [] });
    }
    const normalized = this.#normalizeKinds(kinds);
    if (!normalized.ok) return failed(normalized.code, { bound: false, materialized: false, entries: [], materializedIds: [] });
    return this.#track(this.#bindDraftInner(sessionId, draftId, compactionId, normalized.kinds)
      .catch((error) => this.#unexpected('BIND_FAILED', error, { bound: false, materialized: false, entries: [], materializedIds: [] })));
  }

  async #bindDraftInner(sessionId, draftId, compactionId, kinds) {
    const draftLocator = this.#locator(sessionId, draftId);
    const actualLocator = this.#locator(sessionId, compactionId);
    const identity = { sessionId, compactionId };
    const outcome = await this.#withCycleLock(draftLocator, async () => {
      const loaded = await this.#readManifest(draftLocator);
      if (!loaded.ok) return failed(loaded.code === 'NOT_FOUND' ? 'DRAFT_NOT_FOUND' : loaded.code);
      const draft = loaded.payload;
      if (draft.sessionId !== sessionId || draft.compactionId !== draftId) return failed('IDENTITY_MISMATCH');
      const nowMs = Math.trunc(this.#nowMs());
      if (!nonNegativeSafeInteger(nowMs)) return failed('INVALID_CLOCK');
      if (this.#isExpired(draft)) return failed('EXPIRED');
      if (draft.state !== 'committed') return failed('DRAFT_RETIRED');
      const have = new Set(draft.entries.map((entry) => entry.kind));
      if (!kinds.every((kind) => have.has(kind))) return failed('DRAFT_KINDS_MISMATCH');

      // 同草稿锁内先写退役墓碑：一个占位只能为一次实际周期转正；并发/重试的 bind
      // 只能看见 DRAFT_RETIRED。若随后真实写失败，草稿也不得再被拿来授另一周期。
      const tombstone = {
        state: 'retired',
        sessionId,
        compactionId: draftId,
        committedAt: draft.committedAt,
        expiresAt: draft.expiresAt,
        retiredAt: nowMs,
        entries: [],
      };
      const checkedTombstone = this.#validPayload(tombstone);
      if (!checkedTombstone.ok) return checkedTombstone;
      const retiredWritten = await this.#writeManifest(draftLocator, tombstone);
      if (!retiredWritten.ok) return retiredWritten;

      const actual = await this.#withCycleLock(actualLocator, async () => {
        const existing = await this.#authorizedManifest(actualLocator, identity);
        if (existing.ok) {
          // 同身份已有记录只能是本周期完整同一 kinds 的幂等结果；部分或额外的 kind 集合
          // 不是本快照的等价资格，不能通过 amend 扩成这次授权。
          const have = new Set(existing.payload.entries.map((entry) => entry.kind));
          if (have.size !== kinds.length || !kinds.every((kind) => have.has(kind))) {
            return failed('EVIDENCE_KINDS_MISMATCH');
          }
          return this.#successView(existing.payload, false);
        }
        if (existing.code !== 'NOT_FOUND') return failed(existing.code);
        const payload = {
          state: 'committed', sessionId, compactionId,
          // 早压草稿是全链首次真实持久提交；转正沿用其提交时刻/期限，不能 start 一次就延长 TTL。
          committedAt: draft.committedAt, expiresAt: draft.expiresAt, retiredAt: null,
          entries: kinds.map((kind) => ({ id: `psev_${randomBytes(16).toString('hex')}`, kind })),
        };
        const checked = this.#validPayload(payload);
        if (!checked.ok) return checked;
        const written = await this.#writeManifest(actualLocator, payload);
        if (!written.ok) return written;
        return this.#successView(payload, true);
      });
      if (!actual.ok) return actual;
      // 只返回最终 successView，不把 #withCycleLock 的 {ok,value} 外层混进调用方结果。
      return actual.value;
    });
    if (!outcome.ok) return failed(outcome.code, { bound: false, materialized: false, entries: [], materializedIds: [] });
    // 与 reserve 一样：回调的错误/成功对象在 outcome.value 内；失败绝不能拿 undefined 当已绑定。
    if (outcome.value?.ok !== true) return failed(outcome.value?.code ?? 'BIND_FAILED', {
      bound: false, materialized: false, entries: [], materializedIds: [],
      ...(outcome.value?.errno === undefined ? {} : { errno: outcome.value.errno }),
    });
    const bound = outcome.value;
    if (bound?.ok !== true || !Array.isArray(bound.entries) || !Array.isArray(bound.materializedIds)) {
      return failed(bound?.code ?? 'BIND_FAILED', { bound: false, materialized: false, entries: [], materializedIds: [] });
    }
    return {
      ok: true,
      bound: true,
      materialized: true,
      entries: bound.entries,
      materializedIds: bound.materializedIds,
      committedAt: bound.committedAt,
      expiresAt: bound.expiresAt,
      draftRetired: true,
    };
  }

  /**
   * 读同一完整 sessionId + compactionId 的已提交清单。
   * 失败（缺文件/坏 JSON/未知版本/CRC/字段/身份/错 kind/过期/退役）不抛错，返回错误码与空 entries。
   */
  async readCommitted(input) {
    const identity = this.#identity(input);
    if (!identity.ok) return failed(identity.code, { materialized: false, ...emptyCoverage() });
    const locator = this.#locator(identity.sessionId, identity.compactionId);
    const authorized = await this.#authorizedManifest(locator, identity);
    if (!authorized.ok) return failed(authorized.code, {
      materialized: false, ...emptyCoverage(),
      ...(authorized.errno === undefined ? {} : { errno: authorized.errno }),
    });
    const view = this.#successView(authorized.payload);
    return {
      ...view,
      retiredAt: authorized.payload.retiredAt,
    };
  }

  /**
   * 授权读取供原 verifyProtection 的 protectionCoverage 使用的值。
   * 只有本周期已持久提交、身份完全一致、未过期、未退役且校验通过的条目才进入返回；
   * 失败时 coverage 必为空（不回落旧保护条、不读 MemoryStore、不查摘要、不跨周期借证）。
   * 调用方只需把 result.coverage 原样传入原 verifyProtection；本模块不改它的谓词/状态。
   */
  async coverageFor(input) {
    const read = await this.readCommitted(input);
    if (!read.ok) {
      return {
        ok: false,
        materialized: false,
        code: read.code,
        coverage: emptyCoverage(),
        ...(read.errno === undefined ? {} : { errno: read.errno }),
      };
    }
    return {
      ok: true,
      materialized: true,
      state: 'committed',
      coverage: {
        entries: read.entries.map((entry) => ({ ...entry })),
        materializedIds: [...read.materializedIds],
      },
      expiresAt: read.expiresAt,
    };
  }

  /**
   * 终态退役本周期：保留一份 entries:[] 的不可授权墓碑，阻止同周期迟到提交再次授予，
   * 不延长 expiresAt。随后 prune 在到期时把它与过期正文无关 metadata 一起清理。
   * 幂等；若现有文件损坏也覆盖成墓碑（退役从不授予证据）。I/O 失败返回 ok:false。
   */
  retire(input) {
    const identity = this.#identity(input);
    if (!identity.ok) return Promise.resolve(failed(identity.code, { retired: false, changed: false }));
    return this.#track(this.#retireInner(identity).catch((error) => this.#unexpected('RETIRE_FAILED', error, {
      retired: false, changed: false,
    })));
  }

  async #retireInner(identity) {
    const locator = this.#locator(identity.sessionId, identity.compactionId);
    const outcome = await this.#withCycleLock(locator, async () => {
      const nowMs = Math.trunc(this.#nowMs());
      if (!nonNegativeSafeInteger(nowMs)) return failed('INVALID_CLOCK', { retired: false });
      const existing = await this.#readManifest(locator);
      if (existing.code === 'READ_FAILED') {
        return failed('READ_FAILED', { retired: false, errno: existing.errno });
      }
      const usable = existing.ok
        && existing.payload.sessionId === identity.sessionId
        && existing.payload.compactionId === identity.compactionId;
      if (usable && existing.payload.state === 'retired') {
        return {
          ok: true,
          retired: true,
          changed: false,
          existed: true,
          alreadyRetired: true,
        };
      }

      const tombstone = usable
        ? {
          state: 'retired',
          sessionId: identity.sessionId,
          compactionId: identity.compactionId,
          committedAt: existing.payload.committedAt,
          expiresAt: existing.payload.expiresAt,
          retiredAt: nowMs,
          entries: [],
        }
        : {
          state: 'retired',
          sessionId: identity.sessionId,
          compactionId: identity.compactionId,
          committedAt: nowMs,
          expiresAt: this.#expiresAtFor(nowMs),
          retiredAt: nowMs,
          entries: [],
        };
      const checked = this.#validPayload(tombstone);
      if (!checked.ok) return failed('INVALID_PAYLOAD', { retired: false });
      const written = await this.#writeManifest(locator, tombstone);
      if (!written.ok) {
        return failed(written.code, {
          retired: false,
          ...(written.errno === undefined ? {} : { errno: written.errno }),
        });
      }
      return {
        ok: true,
        retired: true,
        changed: true,
        existed: existing.ok,
        alreadyRetired: false,
        ...(existing.ok ? {} : { replacedInvalid: existing.code !== 'NOT_FOUND', previousCode: existing.code ?? null }),
      };
    });
    if (!outcome.ok) return failed(outcome.code, {
      retired: false, changed: false, ...(outcome.errno === undefined ? {} : { errno: outcome.errno }),
    });
    return outcome.value;
  }

  /**
   * 仅清本域：过期（到期后含等号仍有效，故 now > expiresAt 才清）的 committed 记录、
   * 到期的 retired 墓碑、足够老的 tmp 垃圾、持有进程已死的旧锁目录。
   * 不删除损坏文件（保留 fail-closed 的可见错误；retire 可显式替换为墓碑）；
   * 不触碰本域 v1 以外的普通记忆、旧保护条、摘要或指针。
   */
  prune() {
    return this.#track(this.#pruneInner().catch((error) => this.#unexpected('PRUNE_FAILED', error, {
      ok: false, removed: 0, kept: 0, corrupt: 0, tempsRemoved: 0, locksRemoved: 0, errors: 0,
    })));
  }

  async #pruneInner() {
    const result = {
      ok: true,
      removed: 0,
      kept: 0,
      corrupt: 0,
      tempsRemoved: 0,
      locksRemoved: 0,
      errors: 0,
    };
    try {
      const nowMs = this.#nowMs();
      let entries;
      try {
        entries = await this.#fs.readdir(this.#cyclesDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') entries = [];
        else throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const locator = entry.name.slice(0, -5);
        if (!HASH_PATTERN.test(locator)) continue;
        const loaded = await this.#readManifest(locator);
        if (!loaded.ok) {
          if (loaded.code !== 'NOT_FOUND') result.corrupt += 1;
          continue;
        }
        if (this.#isExpired(loaded.payload)) {
          try {
            await this.#fs.rm(path.join(this.#cyclesDir, entry.name), { force: true });
            result.removed += 1;
          } catch {
            result.errors += 1;
          }
        } else {
          result.kept += 1;
        }
      }

      let temps;
      try {
        temps = await this.#fs.readdir(this.#tmpDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') temps = [];
        else throw error;
      }
      for (const entry of temps) {
        if (!entry.isFile()) continue;
        const file = path.join(this.#tmpDir, entry.name);
        try {
          const stats = await this.#fs.stat(file);
          if (nowMs - stats.mtimeMs <= this.#tempMaxAgeMs) continue;
          await this.#fs.rm(file, { force: true });
          result.tempsRemoved += 1;
        } catch {
          result.errors += 1;
        }
      }

      let locks;
      try {
        locks = await this.#fs.readdir(this.#locksDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') locks = [];
        else throw error;
      }
      for (const entry of locks) {
        if (!entry.isDirectory() || !entry.name.endsWith('.lock')) continue;
        if (await this.#reclaimDeadLock(path.join(this.#locksDir, entry.name))) result.locksRemoved += 1;
      }
      return result;
    } catch (error) {
      this.#warn('PRUNE_FAILED', null, error?.code);
      return failed('PRUNE_FAILED', { ...result, ok: false, errno: typeof error?.code === 'string' ? error.code : null });
    }
  }

  /** 仅在 tmp + fsync 完成后 rename；失败时清 tmp，不留下可被读取的 target/temp/备份。 */
  async #writeManifest(locator, payload) {
    const target = path.join(this.#cyclesDir, `${locator}.json`);
    const text = this.#encode(payload);
    const stamp = `${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}`;
    const temp = path.join(this.#tmpDir, `${locator}.${stamp}.tmp`);
    let handle = null;
    try {
      await this.#fs.mkdir(this.#cyclesDir, { recursive: true });
      await this.#fs.mkdir(this.#tmpDir, { recursive: true });
      handle = await this.#fs.open(temp, 'wx', 0o600);
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this.#fs.rename(temp, target);
      return { ok: true };
    } catch (error) {
      try { await handle?.close(); } catch { /* 已出错，继续清理 */ }
      try { await this.#fs.rm(temp, { force: true }); } catch { /* 下次 prune 清孤儿 tmp */ }
      this.#warn('WRITE_FAILED', locator, error?.code);
      return failed('WRITE_FAILED', { errno: typeof error?.code === 'string' ? error.code : null });
    }
  }

  async #withCycleLock(locator, fn) {
    await this.#fs.mkdir(this.#locksDir, { recursive: true });
    const lockDir = path.join(this.#locksDir, `${locator}.lock`);
    const ownerPath = path.join(lockDir, 'owner.json');
    const deadline = Date.now() + this.#lockTimeoutMs;
    for (;;) {
      let acquired = false;
      try {
        await this.#fs.mkdir(lockDir);
        acquired = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          this.#warn('LOCK_FAILED', locator, error?.code);
          return failed('LOCK_FAILED', { errno: typeof error?.code === 'string' ? error.code : null });
        }
      }
      if (acquired) {
        const token = randomBytes(16).toString('hex');
        try {
          await this.#fs.writeFile(
            ownerPath,
            `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`,
            { encoding: 'utf8', flag: 'wx', mode: 0o600 },
          );
        } catch (error) {
          try { await this.#fs.rm(lockDir, { recursive: true, force: true }); } catch { /* 留给 stale 回收 */ }
          this.#warn('LOCK_FAILED', locator, error?.code);
          return failed('LOCK_FAILED', { errno: typeof error?.code === 'string' ? error.code : null });
        }
        try {
          return { ok: true, value: await fn() };
        } finally {
          await this.#releaseLock(lockDir, ownerPath, token);
        }
      }
      if (await this.#reclaimDeadLock(lockDir)) continue;
      if (Date.now() >= deadline) return failed('LOCK_BUSY');
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, this.#retryMs)));
    }
  }

  async #releaseLock(lockDir, ownerPath, token) {
    try {
      const current = JSON.parse(await this.#fs.readFile(ownerPath, 'utf8'));
      if (current?.pid !== process.pid || current?.token !== token) return false;
      await this.#fs.rm(lockDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#warn('LOCK_RELEASE_FAILED', null, error?.code);
      return false;
    }
  }

  async #reclaimDeadLock(lockDir) {
    const ownerPath = path.join(lockDir, 'owner.json');
    let ownerRaw = null;
    let owner = null;
    try {
      ownerRaw = await this.#fs.readFile(ownerPath, 'utf8');
      owner = JSON.parse(ownerRaw);
    } catch (error) {
      // ENOENT / 坏 owner：按目录静默时长处理，不能抢刚创建的活锁；其他 I/O 错误保守不抢。
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) return false;
      owner = null;
      ownerRaw = null;
    }
    const ownerPidValid = isObject(owner) && Number.isInteger(owner.pid) && owner.pid > 0;
    if (ownerPidValid) {
      if (owner.pid === process.pid) return false;
      let alive = false;
      try {
        process.kill(owner.pid, 0);
        alive = true;
      } catch (error) {
        alive = error?.code === 'EPERM';
      }
      if (alive) return false;
    } else {
      // 无有效 owner：可能是 mkdir 后尚未写 owner 的崩溃窗口或坏文件。只能等目录静默超时，
      // 不能抢刚创建的活锁。
      try {
        const stats = await this.#fs.stat(lockDir);
        if (Date.now() - stats.mtimeMs <= this.#staleLockMs) return false;
      } catch {
        return false;
      }
    }
    let observed;
    try { observed = await this.#fs.stat(lockDir); } catch { return false; }
    // rename 是抢占：只有一个回收者能成功；回收后立即删掉已失效的锁目录副本。
    const tomb = path.join(this.#locksDir, `.reclaimed-${randomBytes(8).toString('hex')}`);
    try {
      await this.#fs.rename(lockDir, tomb);
    } catch (error) {
      return error?.code === 'ENOENT';
    }
    // rename 与上一步观察之间，别的进程可能已回收并新建一把锁。只有搬走的仍是
    // 同一份观察对象才删；否则尝试把活锁放回（若原位已被占则无法无缝回滚，本次不删）。
    try {
      const movedOwner = await this.#fs.readFile(path.join(tomb, 'owner.json'), 'utf8').catch(() => null);
      const movedStats = await this.#fs.stat(tomb);
      const sameObject = movedStats.ino === observed.ino && movedStats.dev === observed.dev;
      const sameWindow = Number.isInteger(observed.ino) && observed.ino !== 0
        ? sameObject
        : (movedOwner === ownerRaw && movedStats.mtimeMs === observed.mtimeMs);
      if (movedOwner !== ownerRaw || !sameWindow) {
        await this.#fs.rename(tomb, lockDir).catch(() => {});
        return false;
      }
    } catch {
      try { await this.#fs.rename(tomb, lockDir); } catch { /* 留给下一轮/静默超时，不删未知锁 */ }
      return false;
    }
    try { await this.#fs.rm(tomb, { recursive: true, force: true }); } catch { /* 非授权数据，留待下次 */ }
    this.#warn('STALE_LOCK_RECLAIMED');
    return true;
  }
}
