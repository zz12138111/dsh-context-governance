/**
 * 多根 registry（P1 / 需求「多根通用性」1–4、7、9、10）。
 *
 * 硬约束：
 * - **根发现只来自会话**：`session/event` 喂 cwd / 父会话；不 readdir、不枚举盘符/工作区、不启动扫描；
 * - 根集合 = 已出现会话的根并集；state 里的 roots 是“曾出现根”，本进程区分 active/idle；
 * - 会话根一旦 pin 不随中途 cd 切换；子会话继承父根（父根已知时）；
 * - 根标识 = `rootId`（路径 hash）；`name`/`project` 只做展示；
 * - 不设硬上限：>16 只 `root-limit-warn`，照常登记。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  ROOT_ID_HEX_LENGTHS,
  cwdWithinRoot,
  inferCwdRoot,
  inferRootFromCwd,
  normalizeRootPath,
  rootIdOf,
  samePath,
} from './identity.js';
import { MEMORY_ROOT_REL } from './paths.js';
import {
  emptyV2State,
  loadStateV2,
  makeV2Entry,
  persistPrimaryV2,
  sessionCwd,
  writeStateV2Merged,
} from '../root-state.js';

export const ROOT_WARN_THRESHOLD = 16;
export const DEFAULT_PIN_LIMIT = 1000;
const LAST_SEEN_PERSIST_MS = 60 * 60 * 1000;
const AUDIT_TAIL_BYTES = 4096;

// Official identity only. A lineage reference (parentSession) is not evidence
// that a user fork is an official subagent.

function sessionIdOf(session) {
  const header = session?.header;
  if (header !== null && typeof header === 'object' && typeof header.id === 'string' && header.id !== '') return header.id;
  if (typeof session?.id === 'string' && session.id !== '') return session.id;
  return null;
}

function parentSessionIdOf(session) {
  const header = session?.header;
  if (header !== null && typeof header === 'object' && typeof header.parentSession === 'string' && header.parentSession !== '') {
    return header.parentSession;
  }
  return null;
}

function sortedEntries(state) {
  const entries = Object.values(state.roots);
  return entries.sort((left, right) => (right.lastSeenAt ?? '').localeCompare(left.lastSeenAt ?? '')
    || left.rootId.localeCompare(right.rootId));
}

function readMemoryCount(root) {
  const file = path.join(root, MEMORY_ROOT_REL, 'MEMORY.md');
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split(/\r?\n/).filter((line) => /^- MEM-/.test(line)).length;
  } catch {
    return null;
  }
}

function readAuditLast(root) {
  const file = path.join(root, MEMORY_ROOT_REL, 'audit.jsonl');
  let fd;
  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) return null;
    const length = Math.min(stat.size, AUDIT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) return null;
    const record = JSON.parse(lines[lines.length - 1]);
    if (record === null || typeof record !== 'object') return null;
    return {
      ts: typeof record.ts === 'string' ? record.ts : null,
      event: typeof record.event === 'string' ? record.event : null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export class RootRegistry {
  #stateFile;
  #state;
  #loaded;
  #rootAudit;
  #configRoot;
  #project;
  #profile;
  #home;
  #now;
  #logger;
  #hashFn;
  #pinLimit;
  #manageAllRoots;
  #pins = new Map();
  #seen = new Set();
  #loadedIds = new Set();
  #attachRootId = null;
  #writable;
  #allowedBase = null;
  #lastPersistAt = 0;
  #warnedLimit = false;
  #driftWarned = new Set();
  #unmanagedSeen = new Map();
  /** rc.11：`no-session-id` 审计去重（cwd → 已记）——空会话反复探测不得刷审计。 */
  #noSessionSeen = new Set();
  #unmanagedAudited = new Map();
  #isOfficialSubagent = null;

  constructor({
    stateFile,
    state,
    loaded = null,
    rootAudit = null,
    configRoot = null,
    project = null,
    profile = null,
    home = null,
    now = () => new Date(),
    logger = null,
    hashFn = undefined,
    pinLimit = DEFAULT_PIN_LIMIT,
    allowedBase = null,
    manageAllRoots = false,
    isOfficialSubagent = null,
  } = {}) {
    this.#stateFile = typeof stateFile === 'string' ? path.resolve(stateFile) : null;
    this.#state = state ?? emptyV2State(null);
    this.#loaded = loaded;
    this.#rootAudit = rootAudit;
    this.#allowedBase = typeof allowedBase === 'string' && allowedBase !== ''
      ? allowedBase
      : (this.#stateFile === null ? null : path.dirname(this.#stateFile));
    this.#configRoot = normalizeRootPath(configRoot);
    this.#project = typeof project === 'string' && project.trim() !== '' ? project.trim() : null;
    this.#profile = typeof profile === 'string' && profile !== '' ? profile : null;
    this.#home = typeof home === 'string' && home.trim() !== '' ? path.resolve(home) : null;
    this.#now = now;
    this.#logger = logger;
    this.#hashFn = hashFn;
    this.#pinLimit = Math.max(Number(pinLimit) || DEFAULT_PIN_LIMIT, 1);
    // P3：production 由 index 打开，所有 active 根都纳管；默认 false 保留 P1/P2 单根契约测试。
    this.#manageAllRoots = manageAllRoots === true;
    this.#isOfficialSubagent = typeof isOfficialSubagent === 'function' ? isOfficialSubagent : null;
    this.#loadedIds = new Set(Object.keys(this.#state.roots));
    this.#attachRootId = this.#state.primaryRootId;
    this.#writable = loaded === null || loaded.writable !== false;
  }

  static load(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => new Date();
    const allowedBase = typeof options.stateFile === 'string' && options.stateFile !== ''
      ? path.dirname(path.resolve(options.stateFile))
      : null;
    const loaded = loadStateV2(options.stateFile, {
      now: now(),
      profile: options.profile ?? null,
      repair: options.repair !== false,
      hashFn: options.hashFn,
      allowedBase,
    });
    return new RootRegistry({ ...options, state: loaded.state, loaded, now, allowedBase });
  }

  get stateFile() { return this.#stateFile; }
  get state() { return this.#state; }
  get writable() { return this.#writable; }
  get loaded() { return this.#loaded; }
  get pinCount() { return this.#pins.size; }
  get primary() {
    const id = this.#state.primaryRootId;
    return id === null ? null : (this.#state.roots[id] ?? null);
  }

  /** P1 挂载根（config 覆盖或持久化主根）；不等于持久化 primaryRootId。 */
  get attach() {
    const id = this.#attachRootId ?? this.#state.primaryRootId;
    return id === null ? null : (this.#state.roots[id] ?? null);
  }

  #audit(event, details) {
    try {
      this.#rootAudit?.append?.(event, details);
    } catch {
      /* 根审计失败不影响登记 */
    }
  }

  /**
   * rc.11（需求 `:454①`）：无 session id 的会话不得静默、更不得抛错。
   * 每 cwd 只记一次（同一宿主可能反复用空会话探测），字段只有 cwd/reason，不含正文。
   */
  #noteNoSessionId(cwd) {
    const key = typeof cwd === 'string' ? cwd : '';
    if (this.#noSessionSeen.has(key)) return;
    this.#noSessionSeen.add(key);
    if (this.#noSessionSeen.size > 200) {
      const first = this.#noSessionSeen.values().next().value;
      if (first !== undefined) this.#noSessionSeen.delete(first);
    }
    this.#audit('no-session-id', { cwd: key, reason: 'no-session-id' });
  }

  #isManaged(entry) {
    if (entry === null || entry.state !== 'active') return false;
    // P3：显式开启后，所有已登记 active 根各自纳管；默认仍只有挂载根。
    if (this.#manageAllRoots) return true;
    return entry.rootId === (this.#attachRootId ?? this.#state.primaryRootId);
  }

  /**
   * 根判定（v3 冻结）：configRoot 非空 → cwd 在其下即归 configRoot（强制合并，嵌套
   * `.git` 不另立根）；configRoot 外/默认空根 → 最近 `.git` 多根。
   */
  /** C36 ①：cwd 自身作为根（realpath 归一，不要求 `.git`）；不可用返回 null。 */
  #cwdRootFor(cwd) {
    if (typeof cwd !== 'string' || cwd.trim() === '') return null;
    return inferCwdRoot(cwd, { exclude: this.#home });
  }

  #rootForCwd(cwd) {
    if (this.#configRoot !== null && cwdWithinRoot(cwd, this.#configRoot)) return this.#configRoot;
    return inferRootFromCwd(cwd, { exclude: this.#home });
  }

  /**
   * P1 折中诊断：每根最多一次 `root-unmanaged`（根状态变化时再一次）。
   * 只写 root audit；字段仅 root/rootId/reason/count；绝不写 sessionId/正文。
   */
  #noteUnmanaged(entry) {
    if (entry === null || entry === undefined) return;
    const count = (this.#unmanagedSeen.get(entry.rootId) ?? 0) + 1;
    this.#unmanagedSeen.set(entry.rootId, count);
    const state = entry.state === 'fail-closed' ? 'fail-closed' : 'active';
    if (this.#unmanagedAudited.get(entry.rootId) === state) return;
    this.#unmanagedAudited.set(entry.rootId, state);
    this.#audit('root-unmanaged', {
      root: entry.root,
      rootId: entry.rootId,
      reason: state === 'fail-closed' ? (entry.failClosedReason ?? 'fail-closed') : 'unmanaged-root',
      count,
    });
  }

  #pin(sid, entry, source, viaCwdRoot = false) {
    if (sid === null) return;
    this.#pins.delete(sid);
    this.#pins.set(sid, { entry, source, viaCwdRoot: viaCwdRoot === true });
    if (this.#pins.size > this.#pinLimit) {
      const oldest = this.#pins.keys().next().value;
      if (oldest !== undefined) this.#pins.delete(oldest);
    }
  }

  /** 根登记；返回 {entry, created, source}。不扫描磁盘。 */
  ensureRoot(candidate, { cwd = '', origin = 'inferred' } = {}) {
    const canonical = normalizeRootPath(candidate);
    if (canonical === null) return null;
    let length = ROOT_ID_HEX_LENGTHS[0];
    let rootId = rootIdOf(canonical, { length, hashFn: this.#hashFn });
    let guard = 0;
    while (rootId !== '' && this.#state.roots[rootId] !== undefined
      && !samePath(this.#state.roots[rootId].root, canonical)) {
      guard += 1;
      this.#audit('root-id-collision', { root: canonical, rootId, reason: 'path-hash-prefix-collision' });
      const index = ROOT_ID_HEX_LENGTHS.indexOf(length);
      if (index < 0 || index === ROOT_ID_HEX_LENGTHS.length - 1 || guard > ROOT_ID_HEX_LENGTHS.length) {
        this.#logger?.warn?.(`[context-governance] root id collision unresolved for ${canonical}`);
        return null;
      }
      length = ROOT_ID_HEX_LENGTHS[index + 1];
      rootId = rootIdOf(canonical, { length, hashFn: this.#hashFn });
    }
    if (rootId === '') return null;
    const isConfig = this.#configRoot !== null && samePath(canonical, this.#configRoot);
    const existing = this.#state.roots[rootId];
    const source = isConfig ? 'config' : (existing !== undefined && this.#loadedIds.has(rootId) ? 'persisted' : 'inferred');
    this.#seen.add(rootId);
    if (existing !== undefined) {
      if (typeof existing.lastSeenAt !== 'string' || existing.lastSeenAt < this.#now().toISOString()) {
        existing.lastSeenAt = this.#now().toISOString();
      }
      this.#persist(false);
      return { entry: existing, created: false, source };
    }
    const entry = makeV2Entry({
      root: canonical,
      origin: isConfig ? 'config' : (origin === 'config' ? 'config' : 'inferred'),
      inferredAt: isConfig || origin === 'config' ? null : this.#now().toISOString(),
      inferredFromCwd: isConfig || origin === 'config' ? null : cwd,
      project: isConfig ? this.#project : null,
      hashFn: this.#hashFn,
      now: this.#now(),
    });
    if (entry === null) return null;
    entry.rootId = rootId;
    this.#state.roots[rootId] = entry;
    this.#persist(true);
    this.#audit('root-registered', {
      root: entry.root,
      rootId: entry.rootId,
      source: entry.origin,
      inferredFromCwd: entry.inferredFromCwd,
      rootCount: Object.keys(this.#state.roots).length,
    });
    this.#checkLimit();
    return { entry, created: true, source };
  }

  /**
   * P1 挂载根：登记（config 根/持久化根）但**不**改持久化 primaryRootId；
   * `primaryRootId` 只由首次推断（claimPrimary）确定，作为 config 移除后的回落锚点。
   */
  setAttachRoot(candidate, { origin = 'persisted' } = {}) {
    const ensured = this.ensureRoot(candidate, { origin: origin === 'config' ? 'config' : 'inferred' });
    if (ensured === null) return null;
    this.#attachRootId = ensured.entry.rootId;
    return ensured.entry;
  }

  /** 写 configRoot 镜像（只审计/展示，不参与根选择）；null = 清掉。 */
  noteConfigRoot(candidate) {
    const normalized = normalizeRootPath(candidate);
    if (normalized === null) {
      if (this.#state.configRoot !== null) {
        this.#state.configRoot = null;
        this.#persist(true);
      }
      return;
    }
    if (!samePath(normalized, this.#state.configRoot ?? '')) {
      this.#state.configRoot = normalized;
      this.#persist(true);
    }
  }

  /** 登记并设为主根（首次推断；落盘 primaryRootId + attach）。 */
  claimPrimary(candidate, { origin = 'inferred', inferredFromCwd = null } = {}) {
    // 首次推断：状态文件不存在时用 link 独占发布（两进程只有一方建文件）。
    if (this.#stateFile !== null && this.#state.roots === undefined) return null;
    if (this.#stateFile !== null && Object.keys(this.#state.roots).length === 0
      && !fs.existsSync(this.#stateFile)) {
      const published = persistPrimaryV2(this.#stateFile, {
        root: candidate,
        profile: this.#profile,
        inferredFromCwd,
        hashFn: this.#hashFn,
        now: this.#now(),
        allowedBase: this.#allowedBase,
      });
      if (published.ok && published.state !== null) {
        if (published.existed) {
          this.#state = published.state;
          this.#loadedIds = new Set(Object.keys(this.#state.roots));
          this.#attachRootId = this.#state.primaryRootId;
          const primary = this.primary;
          if (primary !== null) this.#seen.add(primary.rootId);
          return primary;
        }
        this.#state = published.state;
        this.#loadedIds = new Set();
        this.#attachRootId = published.state.primaryRootId;
        const entry = this.#state.roots[published.state.primaryRootId];
        if (entry === undefined) return null;
        this.#seen.add(entry.rootId);
        this.#audit('root-registered', {
          root: entry.root,
          rootId: entry.rootId,
          source: entry.origin,
          inferredFromCwd: entry.inferredFromCwd,
          rootCount: 1,
        });
        this.#lastPersistAt = this.#now().getTime();
        return entry;
      }
    }
    const ensured = this.ensureRoot(candidate, { cwd: inferredFromCwd, origin });
    if (ensured === null || ensured.entry.state === 'fail-closed') return null;
    this.#attachRootId = ensured.entry.rootId;
    if (this.#state.primaryRootId !== ensured.entry.rootId) {
      this.#state.primaryRootId = ensured.entry.rootId;
      this.#state.primaryRoot = ensured.entry.root;
      this.#persist(true);
    }
    return ensured.entry;
  }

  failClosed(rootId, reason) {
    const entry = this.#state.roots[rootId];
    if (entry === undefined) return false;
    entry.state = 'fail-closed';
    entry.failClosedReason = String(reason ?? 'unknown');
    this.#persist(true);
    this.#audit('root-fail-closed', {
      root: entry.root,
      rootId: entry.rootId,
      reason: entry.failClosedReason,
      target: path.join(entry.root, MEMORY_ROOT_REL),
    });
    return true;
  }

  /**
   * P4（rc.11）：根被删/不可读时**不得假装纳管，也不得重建目录**。
   *
   * rc.10 缺陷：根目录被删后，已登记的 active 根仍判 `managed` → 后续记忆路径经
   * `<root>/memory/governance` 开 store 时把目录**静默重建**；且不写 `root-unresolved`。
   * 现在：目录不存在（或不是目录）→ 降为 `no-root` + `reason: 'root-missing'`，
   * **保留 entry** 供诊断；上层据此写 `root-unresolved{sessionId,cwd,reason}` 并拒绝开 store。
   */
  #rootPresence(resolved) {
    if (resolved === null || resolved === undefined) return resolved;
    if (resolved.status !== 'managed' || resolved.entry === null || resolved.entry === undefined) return resolved;
    let present = false;
    try {
      present = fs.statSync(resolved.entry.root).isDirectory();
    } catch {
      present = false;
    }
    if (present) return resolved;
    return { ...resolved, status: 'no-root', reason: 'root-missing' };
  }

  /**
   * 唯一会话→根入口。
   * @returns {{status:'managed'|'unmanaged'|'no-root', entry:object|null,
   *   source:'config'|'persisted'|'inferred'|'parent'|null, isSubagent:boolean,
   *   cwd:string, reason?:string, drift?:{from:string,cwd:string}|null}}
   */
  resolveSessionRoot(session) {
    return this.#rootPresence(this.#resolveSessionRootInner(session));
  }

  /**
   * Read-only membership check for a session that is already governed.
   * Unlike resolveSessionRoot this never pins, creates a root, marks it seen,
   * audits, or persists. A root that was not already registered is not ours.
   */
  inspectManagedSession(session) {
    try {
      const sid = sessionIdOf(session);
      if (sid === null) return { managed: false, status: 'no-root', reason: 'no-session-id' };
      const pinned = this.#pins.get(sid);
      if (pinned !== undefined && pinned !== null) {
        // Keep the via-cwd-root qualification captured by the original
        // resolution; a gitless non-primary cwd root remains managed after pin.
        const managed = this.#isManaged(pinned.entry)
          || (pinned.viaCwdRoot === true && pinned.entry?.state === 'active');
        if (!managed) return { managed: false, status: 'unmanaged', source: pinned.source };
        try {
          if (fs.statSync(pinned.entry.root).isDirectory() !== true) return { managed: false, status: 'no-root', reason: 'root-missing' };
        } catch { return { managed: false, status: 'no-root', reason: 'root-missing' }; }
        return { managed: true, status: 'managed', source: pinned.source };
      }
      const parentId = parentSessionIdOf(session);
      if (parentId !== null && parentId !== sid) {
        const parentPin = this.#pins.get(parentId);
        if (parentPin !== undefined && parentPin !== null) {
          const managed = this.#isManaged(parentPin.entry);
          if (managed) {
            try {
              if (fs.statSync(parentPin.entry.root).isDirectory() === true) return { managed: true, status: 'managed', source: 'parent' };
              return { managed: false, status: 'no-root', reason: 'root-missing' };
            } catch { return { managed: false, status: 'no-root', reason: 'root-missing' }; }
          }
          return { managed, status: managed ? 'managed' : 'unmanaged', source: 'parent' };
        }
      }
      const cwd = sessionCwd(session);
      if (cwd === '') return { managed: false, status: 'no-root', reason: 'cwd-missing' };
      let root = this.#rootForCwd(cwd);
      let viaCwdRoot = false;
      if (root === null) {
        root = this.#cwdRootFor(cwd);
        viaCwdRoot = root !== null;
      }
      if (root === null) return { managed: false, status: 'no-root', reason: 'no-git-ancestor' };
      const canonical = normalizeRootPath(root);
      if (canonical === null) return { managed: false, status: 'no-root', reason: 'root-invalid' };
      const entry = Object.values(this.#state.roots ?? {}).find((candidate) => samePath(candidate?.root, canonical));
      if (entry === undefined) return { managed: false, status: 'no-root', reason: 'root-not-registered' };
      let present = false;
      try { present = fs.statSync(entry.root).isDirectory(); } catch { present = false; }
      if (present !== true) return { managed: false, status: 'no-root', reason: 'root-missing' };
      const managed = viaCwdRoot || this.#isManaged(entry);
      return { managed, status: managed ? 'managed' : 'unmanaged', source: 'root' };
    } catch {
      return { managed: false, status: 'unknown', reason: 'inspect-failed' };
    }
  }

  #isSubagentSession(session) {
    if (this.#isOfficialSubagent !== null) {
      try { return this.#isOfficialSubagent(session) === true; } catch { return false; }
    }
    return session?.header?.origin === 'subagent';
  }

  #resolveSessionRootInner(session) {
    const sid = sessionIdOf(session);
    const cwd = sessionCwd(session);
    const isSubagent = this.#isSubagentSession(session);
    // rc.11 修：无 session id 时旧实现 `pinned = null` 且判 `!== undefined` 成立 → 读
    // `pinned.entry` 抛 TypeError（rc.10 真机 `root-guard-error{phase:resolve}`）。
    // 现在显式收敛：不在会话作用域 → 不猜根、不崩，写 `no-session-id` 由上层显式处理。
    if (sid === null || sid === '') {
      this.#noteNoSessionId(cwd);
      return { status: 'no-root', entry: null, source: null, isSubagent, cwd, reason: 'no-session-id' };
    }
    const pinned = this.#pins.get(sid);
    if (pinned !== undefined && pinned !== null) {
      let drift = null;
      if (cwd !== '' && !cwdWithinRoot(cwd, pinned.entry.root)) {
        drift = { from: pinned.entry.root, cwd };
        const key = `${sid}|${pinned.entry.root}|${cwd}`;
        if (!this.#driftWarned.has(key)) {
          this.#driftWarned.add(key);
          this.#logger?.warn?.(
            `[context-governance] session ${sid} cwd changed outside its pinned root; keeping root ` +
            `${pinned.entry.root} (cwd=${cwd})`,
          );
        }
      }
      const managed = this.#isManaged(pinned.entry);
      if (!managed) this.#noteUnmanaged(pinned.entry);
      return {
        status: managed ? 'managed' : 'unmanaged',
        entry: pinned.entry,
        source: pinned.source,
        isSubagent,
        cwd,
        drift,
      };
    }
    // 旧实现把“有 parentSession”同时当作继承父根的资格与子代理身份。
    // 根资格保持（已纳管分支不能因修正身份标签变成 no-root）；身份只认官方信号。
    if (parentSessionIdOf(session) !== null) {
      const parentId = parentSessionIdOf(session);
      const parentPin = parentId === null || parentId === sid ? undefined : this.#pins.get(parentId);
      if (parentPin !== undefined) {
        this.#pin(sid, parentPin.entry, 'parent');
        const managed = this.#isManaged(parentPin.entry);
        if (!managed) this.#noteUnmanaged(parentPin.entry);
        return {
          status: managed ? 'managed' : 'unmanaged',
          entry: parentPin.entry,
          source: 'parent',
          isSubagent,
          cwd,
          drift: null,
        };
      }
    }
    if (cwd === '') {
      return { status: 'no-root', entry: null, source: null, isSubagent, cwd, reason: 'cwd-missing' };
    }
    let root = this.#rootForCwd(cwd);
    // C36 ①：`.git` 不再是治理闸门——无 git 祖先时用 cwd realpath 作记忆/审计归属根。
    let viaCwdRoot = false;
    if (root === null) {
      root = this.#cwdRootFor(cwd);
      viaCwdRoot = root !== null;
    }
    if (root === null) {
      return { status: 'no-root', entry: null, source: null, isSubagent, cwd, reason: 'no-git-ancestor' };
    }
    const ensured = this.ensureRoot(root, { cwd, origin: 'inferred' });
    if (ensured === null) {
      return { status: 'no-root', entry: null, source: null, isSubagent, cwd, reason: 'root-invalid' };
    }
    this.#pin(sid, ensured.entry, ensured.source, viaCwdRoot);
    // C36 ①：cwd 归属根即便不是主根也纳管（会话作用域，`.git` 不再是闸门）。
    const managed = viaCwdRoot || this.#isManaged(ensured.entry);
    if (!managed) this.#noteUnmanaged(ensured.entry);
    return {
      status: managed ? 'managed' : 'unmanaged',
      entry: ensured.entry,
      source: ensured.source,
      isSubagent,
      cwd,
      drift: null,
    };
  }

  list() {
    return sortedEntries(this.#state).map((entry) => ({ ...entry }));
  }

  counts() {
    const entries = Object.values(this.#state.roots);
    let active = 0;
    let failClosed = 0;
    for (const entry of entries) {
      if (entry.state === 'fail-closed') failClosed += 1;
      else if (this.#seen.has(entry.rootId)) active += 1;
    }
    return {
      roots: entries.length,
      active,
      idle: entries.length - active - failClosed,
      failClosed,
      warn: entries.length > ROOT_WARN_THRESHOLD,
    };
  }

  /** 根集合视图（只读；不 mkdir/不开 store）。 */
  view() {
    const entries = sortedEntries(this.#state);
    const primaryId = this.#state.primaryRootId;
    entries.sort((left, right) => {
      if (left.rootId === primaryId) return -1;
      if (right.rootId === primaryId) return 1;
      const rank = (entry) => (entry.state === 'fail-closed' ? 2 : (this.#seen.has(entry.rootId) ? 0 : 1));
      const delta = rank(left) - rank(right);
      if (delta !== 0) return delta;
      return (right.lastSeenAt ?? '').localeCompare(left.lastSeenAt ?? '') || left.rootId.localeCompare(right.rootId);
    });
    return entries.map((entry) => ({
      rootId: entry.rootId,
      root: entry.root,
      name: entry.name,
      project: entry.project,
      state: entry.state === 'fail-closed' ? 'fail-closed' : (this.#seen.has(entry.rootId) ? 'active' : 'idle'),
      active: this.#seen.has(entry.rootId),
      memoryCount: readMemoryCount(entry.root),
      auditLast: readAuditLast(entry.root),
      failClosedReason: entry.failClosedReason,
    }));
  }

  #persist(force) {
    if (!this.#writable || this.#stateFile === null) return false;
    const stamp = this.#now().getTime();
    if (!force && this.#lastPersistAt > 0 && stamp - this.#lastPersistAt < LAST_SEEN_PERSIST_MS) return false;
    const ok = writeStateV2Merged(this.#stateFile, this.#state, {
      hashFn: this.#hashFn,
      allowedBase: this.#allowedBase,
    });
    if (ok) this.#lastPersistAt = stamp;
    return ok;
  }

  #checkLimit() {
    const count = Object.keys(this.#state.roots).length;
    if (count <= ROOT_WARN_THRESHOLD || this.#warnedLimit) return;
    this.#warnedLimit = true;
    this.#audit('root-limit-warn', { rootCount: count, threshold: ROOT_WARN_THRESHOLD });
    this.#logger?.warn?.(
      `[context-governance] root registry has ${count} roots (threshold ${ROOT_WARN_THRESHOLD}); ` +
      'continuing without a hard limit',
    );
  }
}
