/**
 * 压缩观测 + 保护固化循环（1.1.2 起压缩路径零自动回注：只写记忆，不向会话补任何消息；既有新会话首步 memoryHeader 不在本循环内）。
 *
 * 时序（宿主真实约束；R-03）：
 *   early preProtect → 专用安全证据域先落暂存清单，失败则不调用 compactNow
 *   compaction/start → 只读快照；以 sourceCommandId 核对的早压草稿转正，或从快照新提交
 *                     本周期安全证据（不写普通/旧保护记忆）
 *   compaction/summary→ 校准摘要可读性/覆盖判断素材
 *   user/message      → 记录 checkpoint seq
 *   compaction/end    → flush 等待提交完成，重新从盘读取本周期 coverage，再由原
 *                       verifyProtection 判三项；audit + 发布本周期报告就绪
 *
 * 1.1.2 起压缩后的 gov 零自动回注；R-03 起压缩也不再自动新增普通/旧保护条。专用安全证据
 * 只承载 coverage，不属于任何记忆面（G3：pass 不表上下文无损）。
 *
 * 永不：替换 provider、抛错给宿主、写消息正文到记忆/审计。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { AuditLog } from '../audit.js';
import { appendDiagnosticLine } from '../diagnostics.js';
import { SCOPE_SKIP, resolveScope } from '../scope.js';
import { classifyLegacyRuntimeSubagent } from '../subagent-identity.js';
import { calculateLatencyStats } from '../metrics.js';
import {
  DEFAULT_MATRIX,
  applySummaryObservation,
  detectAdapter,
  resolveBackendFields,
  runSelfCheck,
  withInference,
} from './adapters.js';
import { snapshotProtection, sourceKindOf, summaryTextOf, verifyProtection, shadowedSeqsOf, collectDelegatedSelfHealRules } from './protection.js';
import {
  ProtectionEvidenceStore,
  protectionEvidenceDraftId,
  protectionEvidenceKindsFromSnapshot,
} from './protection-evidence.js';
import { buildProtectionItems } from './protection-memory.js';
import { selectMode } from './selection.js';

const MAX_REPORTS = 20;
/**
 * S1.2：`waitForReport` / `early-forced` 等本 cycle 报告的上限（唯一数字定义点，
 * `early-wiring.js` 从这里引用，两处不得再各自写字面量）。
 *
 * 依据：宿主把 `compression` 事件派发给插件的延迟不是固定值，随会话体量/落盘增长，实测：
 * - 小型会话：20ms（16:05）、14ms（16:35）；
 * - 25MB 会话：约 513ms（16:44，500ms 上限只差 16ms）；
 * - 25MB 会话含大落盘：约 3013ms（17:00，3000ms 上限只差 3ms）；
 *   `compaction-cost.occurredAt=17:00:18.705Z`，插件收到是 21.72Z，派发延迟约 3s。
 * 任何固定短上限都是赌博，故取 60000ms 作安全网（不追求命中率，只保证"真到就等到"）。
 * 等待只发生在 turn/end 之后的异步 check 里，不阻塞对话、不占 turn。
 */
export const EARLY_REPORT_WAIT_MS = 60000;

function cloneJson(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

const SELF_HEAL_KINDS = Object.freeze(['agent-instructions', 'skill-catalog']);

/** 宿主自愈候选事件（仅内存判据；不保存正文，不是回注）。 */
function selfHealEventOf(event) {
  if (event?.type !== 'user/message' && event?.type !== 'system/message') return null;
  const data = event?.data ?? {};
  const message = event?.type === 'system/message' ? (data?.message ?? null) : data;
  const source = message?.source ?? data?.source ?? null;
  if (source === null || typeof source !== 'object') return null;
  if (source.plugin === 'context-governance' || source.form === 'surface-rebuild') return null;
  const kind = source.kind ?? null;
  if (kind === null || !SELF_HEAL_KINDS.includes(kind)) return null;
  return { message, source, kind };
}

function normalized(value) {
  return String(value ?? '').replace(/\s+/g, '').toLowerCase();
}

/** 归一化会话 cwd 与项目根，用于归属比较（Windows 大小写不敏感）。 */
function sameDirectory(left, right) {
  if (typeof left !== 'string' || left.trim() === '' || typeof right !== 'string' || right.trim() === '') return false;
  const a = path.resolve(left.trim()).replace(/[\\/]+$/, '');
  const b = path.resolve(right.trim()).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * C35③：把宿主 `changes[].path`（形如 `~/.dsh/AGENTS.md` 或相对 cwd）解析成可读绝对路径。
 * 无法解析（空/`~` 无 home/cwd 缺失）返回 null → 走 unverified（不判 fail）。
 */
function resolveInstructionPath(displayPath, cwd) {
  const raw = String(displayPath ?? '').trim();
  if (raw === '') return null;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    if (home === '') return null;
    return path.join(home, raw.slice(2));
  }
  if (path.isAbsolute(raw)) return raw;
  if (typeof cwd !== 'string' || cwd === '') return null;
  return path.join(cwd, raw);
}

function coveredBySummary(meta, summaryText) {
  if (summaryText.trim() === '') return false;
  const summary = normalized(summaryText);
  switch (meta.kind) {
    case 'latest-user':
      return meta.title.length > 0 && summary.includes(normalized(meta.title));
    case 'batch': {
      const ratios = (meta.ratios ?? []).map(normalized).filter(Boolean);
      const paths = (meta.paths ?? []).map(normalized).filter(Boolean);
      const ratioHit = ratios.length > 0 && ratios.every((ratio) => summary.includes(ratio));
      const pathHit = paths.some((file) => summary.includes(file));
      return ratioHit || pathHit;
    }
    case 'rollback': {
      const keywordHit = typeof meta.keyword === 'string' && summary.includes(normalized(meta.keyword));
      const paths = (meta.paths ?? []).map(normalized).filter(Boolean);
      return keywordHit && (paths.length === 0 || paths.some((file) => summary.includes(file)));
    }
    case 'rules': {
      const paths = (meta.paths ?? []).map(normalized).filter(Boolean);
      return paths.length > 0 && paths.some((file) => summary.includes(file));
    }
    case 'unpaired-calls': {
      const ids = (meta.callIds ?? []).map(normalized).filter(Boolean);
      return ids.length > 0 && ids.some((id) => summary.includes(id));
    }
    default:
      return false;
  }
}

/**
 * @typedef {object} CompressionGuardOptions
 * @property {object} ctx 宿主 plugin context（需要 `on`；可选 `get('compaction')`）。
 * @property {object} [adapter] 直接注入适配器（测试用；正常由 detectAdapter 识别）。
 * @property {string} [hostVersion]
 * @property {string} [backendVersion]
 * @property {object} [matrix]
 * @property {object} [logger]
 * @property {() => Date} [now]
 * @property {boolean} [enabled]
 * @property {object} [store] MemoryStore；缺省时只做 T3 观测，不做固化。
 * @property {object} [audit] AuditLog；缺省时按 store.rootDir 创建。
 * @property {object} [rootAudit] 用户级 root audit；只读根不可写 per-root audit 时的披露落点。
 * @property {string} [rootId] 根标识（root audit 归因）。
 */
export class CompressionGuard {
  #ctx;
  #logger;
  /** 0.2.2：`diagnostics.logFile` 的可选落点——宿主 logger 之外再留一份可复核的文件证据。 */
  #diagnosticsLogFile = '';
  #now;
  #matrix;
  #hostVersion;
  #backendVersion;
  #enabled;
  #adapter;
  /** 观察到的摘要形态（0.1.15 推断展示用；不参与行为）。 */
  #observedStyles = new Set();
  #selection;
  #store;
  #audit;
  #protectionEvidence;
  #rootAudit;
  #pending = new Map();
  /** P3：early 预写 journal（按 session），start 到达前不删；超时只标 unknown。 */
  #earlyPending = new Map();
  #earlyStopArchive = null;
  #startWaitMs = 120 * 1000;
  #schedule;
  #completedCycles = new Set();
  #completedOrder = [];
  #reports = [];
  /** 重启恢复扫描用的 per-root audit 文件。 */
  #auditFile = '';
  /** C35③：压缩后待宿主下个 pre-step 自愈的类别（agent-instructions / skill-catalog）登记。 */
  #pendingHeals = new Map();
  /** FR-010：按原始 seq 记录的宿主自愈/回合边界台账（仅内存判据，不存正文、不落盘）。 */
  #healLedger = new Map();
  /** C36 裁定 3：policy-resolved 按 compactionId 去重（每 cycle 1 条）。 */
  #policyResolvedSeen = new Set();
  #resolvePolicy = null;
  /** S1：保护/成本/记录已收尾、可供 early 审计读取的本 cycle 报告 id。 */
  #readyReports = new Set();
  /** S1.2：等待本 cycle 报告的 early 接线（最多 `EARLY_REPORT_WAIT_MS`，当前 60000ms）。 */
  #reportWaiters = new Set();
  /** S1.3：报告就绪监听（只读；迟到回填用，不在等待窗口内也通知）。 */
  #reportReadyListeners = new Set();
  #unsubscribe = null;
  #started = false;
  #eventApi = false;
  #tokenMeter = null;
  #meterFiber = null;
  #lastUsage = new Map();
  /** 0.2.0 压力观测：最近一次本项目会话事件所属的 session（只读引用，不持有消息）。 */
  #lastSession = null;
  /** 0.2.1（DEC-20261025-66）：每会话最近一次 request/context.contextWindow。 */
  #windows = new Map();
  /** 被显式移除（request/context 不带 contextWindow）的会话，用于状态里区分 unknown 与 removed。 */
  #removedWindows = new Set();
  #windowListeners = new Set();
  /** 0.2.1 backfill：首次事件时从 sessionProjections 回填历史 contextWindow（每会话一次）。 */
  #sessionProjections = null;
  #windowBackfillAttempted = new Set();
  /** 回填诊断：每会话/每原因只记一条日志（区分“服务取不到”与“state 无窗口”）。 */
  #windowBackfillLogged = new Set();
  #pendingCosts = new Map();
  #lastCost = null;
  #toolNames = new Map();
  #pendingPrune = null;
  #unassignedPrunes = new Map();
  #pruneSeen = new Set();
  #readyFired = false;
  #onFirstEvent = null;
  #projectName = '';
  #degradedReasons = [];
  #materializing = new Set();
  /** R-03：已发起但未落定的安全证据写入；flush/end 必须先等它。 */
  #evidencePrewrites = new Set();
  #writeDurations = [];
  #readOnly = false;
  #readOnlyReason = null;
  #readOnlyWarnedFor = new Set();
  #projectRoot = '';
  #rootId = '';
  #onlyProject = false;
  /** 1.0 #1：会话归域判定（由 index 注入 resolveScope；缺省用根边界兜底）。 */
  #scopeResolver = null;
  /** A：官方子代理三态判定（clear/subagent/unknown）。生产 index 必须注入。 */
  #classifySubagent = null;
  #stopped = false;
  #captureTitle = true;
  #scopeWarned = new Set();
  #stats = {
    events: 0,
    starts: 0,
    summaries: 0,
    ends: 0,
    /** rc.2：宿主自己中止的压缩（`compaction/end` 带 `error`，如 shrink 检查拒绝）。 */
    aborted: 0,
    /** 0.2.2：暂未接线（当前恒 0）；接线后由 compactNow 失败累加，勿当 bug。 */
    compactionFailures: 0,
    protectionFailures: 0,
    observerErrors: 0,
    skipped: 0,
    lateSnapshots: 0,
    protectionWrites: 0,
    protectionWriteFailures: 0,
    lastProtectionWriteMs: 0,
    materializeFailures: 0,
    auditWriteFailures: 0,
    auditSkippedReadOnly: 0,
    interruptedCycles: 0,
    abandonedCycles: 0,
    readOnlyRecoveries: 0,
    /** P1：未纳管根（unmanaged-root）与无根（no-root）事件只计数，不写审计。 */
    unmanagedEvents: 0,
    noRootEvents: 0,
    /** P3：early 预写 start 超时/终态归档计数（不冒充 protected）。 */
    earlyTimeouts: 0,
    earlyArchived: 0,
    /** 0.2.1 P3-6：收到但非法的 contextWindow 观测（不当作删除）。 */
    windowInvalidObservations: 0,
  };

  constructor(options = {}) {
    this.#ctx = options.ctx ?? {};
    this.#logger = options.logger ?? this.#ctx?.logger ?? null;
    this.#diagnosticsLogFile = typeof options.diagnosticsLogFile === 'string' ? options.diagnosticsLogFile.trim() : '';
    this.#now = options.now ?? (() => new Date());
    this.#matrix = options.matrix ?? DEFAULT_MATRIX;
    this.#hostVersion = options.hostVersion ?? 'unknown';
    this.#backendVersion = options.backendVersion ?? 'unknown';
    this.#enabled = options.enabled !== false;
    this.#store = options.store ?? null;
    this.#projectName = typeof options.project === 'string' ? options.project.trim() : '';
    // P2-1：只处理本项目会话。projectRoot 为空时无法判定，保持旧行为（不过滤）。
    this.#projectRoot = typeof options.projectRoot === 'string' ? options.projectRoot.trim() : '';
    this.#rootId = typeof options.rootId === 'string' ? options.rootId : '';
    this.#onlyProject = options.onlyProject !== false && this.#projectRoot !== '';
    this.#scopeResolver = typeof options.resolveScope === 'function' ? options.resolveScope : null;
    this.#classifySubagent = typeof options.classifySubagent === 'function' ? options.classifySubagent : null;
    this.#captureTitle = options.captureTitle !== false;
    // R-03：独立保护安全域；不写、不读普通 MemoryStore 的保护条。index 显式给自有持久根；
    // 单独构造 runtime（旧测试/嵌入）没有根就不落安全证据，coverage 保持 fail-closed。
    const evidenceRootSpecified = Object.hasOwn(options, 'protectionEvidenceRoot')
      || Object.hasOwn(options, 'protectionEvidence');
    const explicitEvidenceRoot = typeof options.protectionEvidenceRoot === 'string'
      && options.protectionEvidenceRoot.trim() !== ''
      ? options.protectionEvidenceRoot
      : null;
    // index 为每个持久身份+根显式传独立安全域。直接构造的嵌入方/旧测试若未显式传
    // （undefined，不是 null），沿用其专用 store.rootDir 派生子目录，绝不写 topics/保护条。
    // 显式 null 表示禁止写入（index 身份不可用时 fail-closed，不落回记忆根）。
    const evidenceRoot = explicitEvidenceRoot
      ?? (!evidenceRootSpecified && typeof this.#store?.rootDir === 'string' && this.#store.rootDir !== ''
        ? path.join(this.#store.rootDir, 'protection-evidence')
        : null);
    this.#protectionEvidence = options.protectionEvidence?.rootDir
      ? options.protectionEvidence
      : (evidenceRoot !== null
        ? new ProtectionEvidenceStore({
          rootDir: evidenceRoot,
          // 沿实际运行中的 MemoryStore.memoryPolicy.proposedTtlDays（即 memory.proposedTtlDays，
          // 0=不自动过期），不能把 1/30 天配置压成固定 7 天。直接构造/store 缺 getter 时取默认 7。
          ttlDays: this.#store?.memoryPolicy?.proposedTtlDays ?? 7,
          ...(typeof options.protectionEvidenceFs === 'object' && options.protectionEvidenceFs !== null
            ? { fs: options.protectionEvidenceFs }
            : {}),
          logger: this.#logger,
        })
        : null);
    // C36 裁定 3：每压缩 cycle 首事件解析策略并写 policy-resolved。
    this.#resolvePolicy = typeof options.resolvePolicy === 'function' ? options.resolvePolicy : null;
    this.#readOnly = this.#store?.status?.readOnlyReason !== null && this.#store?.status?.readOnlyReason !== undefined;
    this.#auditFile = typeof options.auditFile === 'string' ? options.auditFile : '';
    this.#readOnlyReason = this.#readOnly ? this.#store.status.readOnlyReason : null;
    this.#onFirstEvent = typeof options.onFirstEvent === 'function' ? options.onFirstEvent : null;
    this.#startWaitMs = Math.max(Number(options.startWaitMs) || 120_000, 10);
    this.#schedule = typeof options.schedule === 'function'
      ? options.schedule
      : (fn, ms) => setTimeout(fn, ms);
    // M1.2：装载时先试一次；失败不缓存 null，之后走注入回调/按需获取。
    this.#getTokenMeter();
    this.#audit = options.audit ?? (this.#store === null
      ? null
      : new AuditLog({
        file: path.join(this.#store.rootDir, 'audit.jsonl'),
        now: this.#now,
        maxBytes: options.auditMaxBytes,
        allowedBase: options.auditBase ?? this.#store.rootDir,
      }));
    this.#rootAudit = options.rootAudit ?? null;
    this.#adapter = options.adapter ?? this.#detect();
    const eventApi = typeof this.#ctx?.on === 'function';
    this.#eventApi = eventApi;
    this.#adapter = runSelfCheck({ adapter: this.#adapter, eventApi, matrix: this.#matrix });
    this.#selection = selectMode({
      adapter: this.#adapter,
      eventApi,
      enabled: this.#enabled,
    });
  }

  #detect() {
    let compaction = null;
    try {
      compaction = this.#ctx?.compaction ??
        (typeof this.#ctx?.get === 'function' ? this.#ctx.get('compaction') : null) ??
        null;
    } catch {
      compaction = null;
    }
    return detectAdapter({
      compaction,
      hostVersion: this.#hostVersion,
      backendVersion: this.#backendVersion,
      matrix: this.#matrix,
    });
  }

  get adapter() { return this.#adapter; }
  get mode() { return this.#selection.mode; }
  /**
   * 实际感知层级（v0.1.3）：只有**订阅真的挂上**才声称 `event`。
   * `adapter.perception` 是契约声明（provider 不可用时为 `none`），不能拿来表示"正在看压缩事件"。
   */
  get perception() {
    if (this.#eventApi && this.#started) return 'event';
    return this.#adapter.perception;
  }
  get eventApi() { return this.#eventApi; }
  get auditLog() { return this.#audit; }
  get readOnly() { return this.#readOnly; }
  get readOnlyReason() { return this.#readOnlyReason; }
  get startWaitMs() { return this.#startWaitMs; }

  /** P3：early 预写但尚未被 start/summary/end 关联。 */
  hasPendingEarly() { return this.#earlyPending.size > 0; }

  earlyStatus() {
    const states = [...this.#earlyPending.values()];
    return {
      pending: states.length,
      unknown: states.filter((state) => state.unknown === true).length,
      accepted: states.filter((state) => state.accepted === true).length,
      startWaitMs: this.#startWaitMs,
      cycles: states.map((state) => ({
        cycle: state.cycleKey,
        sessionId: state.sessionId,
        accepted: state.accepted === true,
        unknown: state.unknown === true,
        materialized: state.materialized === true,
      })),
    };
  }

  /** 会话的 cwd：优先 `session.header.cwd`（宿主真实字段），退回 `session.cwd`。 */
  #sessionCwd(session) {
    const header = session?.header;
    if (header !== null && typeof header === 'object' && typeof header.cwd === 'string' && header.cwd.trim() !== '') {
      return header.cwd.trim();
    }
    if (typeof session?.cwd === 'string' && session.cwd.trim() !== '') return session.cwd.trim();
    return '';
  }

  /**
   * 1.0 #1：会话归域判定（单根模型，fail-closed）。
   * - 生产 index 始终注入 resolveScope；未注入时也只用根边界判定，不留任何“全放行”兜底；
   * - `projectRoot === ''` → `resolveScope` 返回 `no-project-root`、governed=false
   *   （不观测/不保护/不写记忆）；
   * - `onlyProject` 只作 status 展示，不参与作用域判定。
   */
  #scopeOf(session) {
    if (this.#scopeResolver !== null) {
      try {
        const scope = this.#scopeResolver(session);
        if (scope !== null && typeof scope === 'object' && typeof scope.governed === 'boolean') return scope;
      } catch {
        /* 注入的判定抛错 → 落到根边界 fail-closed */
      }
    }
    return resolveScope({
      root: this.#projectRoot === '' ? null : this.#projectRoot,
      cwd: this.#sessionCwd(session),
      earlyEnabled: true,
    });
  }

  /** 记录只读原因；同一原因只 warn 一次，避免每周期刷屏。 */
  #setReadOnly(reason, details = '') {
    const next = String(reason ?? 'unknown');
    this.#readOnly = true;
    this.#readOnlyReason = next;
    if (this.#readOnlyWarnedFor.has(next)) return;
    this.#readOnlyWarnedFor.add(next);
    this.#logger?.warn?.(
      `[context-governance] memory read-only (${next})${details === '' ? '' : `: ${details}`}; ` +
      'protection writes and audit appends are suspended, compaction continues',
    );
  }

  /** 每周期开始时尝试恢复：根目录写探测 / 外部改动重载。失败保持只读，不抛错。 */
  async #refreshReadOnly() {
    if (this.#store === null || !this.#readOnly) return;
    const reason = this.#readOnlyReason ?? '';
    try {
      if (reason === 'external-change' && typeof this.#store.reload === 'function') {
        await this.#store.reload();
        if (this.#store.status.writable === true) {
          this.#readOnly = false;
          this.#readOnlyReason = null;
          this.#stats.readOnlyRecoveries += 1;
          this.#logger?.info?.('[context-governance] memory reloaded after external change; read-only cleared');
        }
      } else if (typeof this.#store.probeWritable === 'function') {
        const result = await this.#store.probeWritable();
        if (result.ok === true) {
          this.#readOnly = false;
          this.#readOnlyReason = null;
          this.#stats.readOnlyRecoveries += 1;
          this.#logger?.info?.('[context-governance] memory root is writable again; read-only cleared');
        } else if (result.reason !== this.#readOnlyReason) {
          this.#setReadOnly(result.reason ?? 'root-not-writable');
        }
      }
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] read-only recovery probe failed: ${String(error?.message ?? error)}`);
    }
  }

  /**
   * 开始观测；重复调用安全。
   * P3：RootGuardPool 自己持有唯一 `session/event` 订阅，此时传 `{subscribe:false}`，
   * 只初始化 tokenMeter/感知状态，不再各自订阅。
   */
  start(options = {}) {
    if (this.#started) return this;
    this.#stopped = false;
    this.#tryInjectTokenMeter();
    if (options?.subscribe === false) {
      this.#started = typeof this.#ctx?.on === 'function';
      return this;
    }
    if (typeof this.#ctx?.on !== 'function') {
      this.#logger?.warn?.('[context-governance] ctx.on is unavailable; compaction observation disabled');
      return this;
    }
    try {
      this.#unsubscribe = this.#ctx.on('session/event', (session, event) => this.#handle(session, event));
      this.#started = true;
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] compaction observer registration failed: ${String(error?.message ?? error)}`);
    }
    // D-MGMT-021 v3b：重启后 pending 一律转 unacceptable（不猜）；扫描盲区显式披露。
    this.#recoverPendingOnStartup();
    return this;
  }

  /** P3：由 RootGuardPool 路由的单事件入口；不改变 #handle 的既有语义。 */
  handleEvent(session, event) {
    return this.#handle(session, event);
  }

  /**
   * A：证据资格只看官方身份。显式注入或宿主官方服务上的三态分类；
   * 无法确认时返回 unknown（不得当作 clear）。只有直接构造、无宿主服务的旧
   * 嵌入夹具按同一官方信号（header/projection/自有事件）做兼容分类。
   */
  async #identityOf(session) {
    if (this.#classifySubagent !== null) {
      try {
        const result = await this.#classifySubagent(session);
        return result === 'clear' || result === 'subagent' || result === 'unknown' ? result : 'unknown';
      } catch {
        return 'unknown';
      }
    }
    try {
      return await classifyLegacyRuntimeSubagent(session, this.#ctx);
    } catch {
      return 'unknown';
    }
  }

  /** 停止订阅（插件卸载时调用）。 */
  stop() {
    this.#stopped = true;
    try {
      this.#unsubscribe?.();
    } catch {
      /* dispose 失败不能阻断卸载 */
    }
    this.#unsubscribe = null;
    this.#started = false;
    this.#lastSession = null;
    this.#windowListeners.clear();
    try {
      // ctx.inject 返回 cordis Fiber（不是 dispose 函数）；调用 fiber.dispose()，
      // 不是把返回值当函数调用。父 fiber 仍兜底。
      const fiber = this.#meterFiber;
      if (fiber !== null && typeof fiber?.dispose === 'function') {
        const result = fiber.dispose();
        if (result !== null && typeof result?.catch === 'function') void result.catch(() => {});
      }
    } catch {
      /* meter 注入清理失败不阻断卸载 */
    }
    this.#meterFiber = null;
    // stop 后不再有本 guard 的报告可等。让仅等待报告的 waiter 以既有 timeout 形状结束，
    // 不留下 60s 定时器；报告保持 null，迟到的成功报告不得由已停止的调用改写结论。
    for (const waiter of [...this.#reportWaiters]) {
      try {
        waiter.cancel?.();
      } catch { /* 单个停止失败不能阻断 stop */ }
    }
    // M1.2：还没等到 after usage 的成本行，用 null + none 显式落盘，不静默丢。
    this.#flushPendingCosts();
    // T2′：未等到替换/未归属周期的 prune，按 unknown + outside 落盘。
    if (this.#pendingPrune !== null) this.#completePrune(null);
    this.#flushAllUnassignedOutside();
    // T6：卸载时还没 end 的周期显式留痕（不静默丢弃）。
    for (const [pendingId, pendingState] of this.#pending) {
      this.#stats.abandonedCycles += 1;
      this.#auditEvent('cycle-abandoned', {
        sessionId: pendingState.sessionId,
        compactionId: pendingState.compactionId ?? pendingId,
        reason: 'observer-disposed-without-end',
      });
    }
    this.#pending.clear();
    // C35③：无下一轮时到 stop 仍未自愈 → session-ended fail+loss，不静默。
    this.#settleAllPendingHeals('session-ended');
    // FR-010：台账只服务运行期观测；卸载时清掉，避免 session key/元数据长期滞留进程内存。
    this.#healLedger.clear();
    // P3：early 预写未关联 start 的 journal 只归档，不 discard；异步清理，dispose() 可 await。
    if (this.#earlyStopArchive === null) {
      this.#earlyStopArchive = this.#archiveAllEarly('observer-disposed');
    }
  }

  /** P3：卸载/关闭时等 early 归档完成（RootGuardPool 使用）。 */
  async dispose(reason = 'dispose') {
    this.stop();
    await this.#earlyStopArchive;
    if (reason !== 'observer-disposed') {
      this.#logger?.info?.(`[context-governance] compression guard disposed (${String(reason)})`);
    }
  }

  /**
   * P3 门禁 7：early 预写保护 journal（必须在 compactNow 之前调用）。
   * 返回 ok=false 时调用方必须不触发 compactNow。
   */
  async preProtect(session) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return { ok: false, reason: 'no-session' };
    if (this.#store === null) return { ok: false, reason: 'no-store' };
    if (this.#earlyPending.has(sessionId)) return { ok: false, reason: 'pending-cycle' };
    if (this.#readOnly) await this.#refreshReadOnly();
    if (this.#readOnly) return { ok: false, reason: 'read-only' };
    if (this.#store.status?.writable !== true) return { ok: false, reason: 'read-only' };
    const scope = this.#scopeOf(session);
    if (scope.governed !== true) return { ok: false, reason: 'scope-unmanaged' };
    const identity = await this.#identityOf(session);
    if (identity === 'unknown') return { ok: false, reason: 'subagent-identity-unknown' };
    const subagent = identity === 'subagent';
    let snapshot;
    try {
      snapshot = snapshotProtection(session);
    } catch (error) {
      return { ok: false, reason: 'snapshot-failed', errorCode: error?.code ?? null };
    }
    // 不透明 provisional 键；正常主会话先持久化安全草稿，实际 compactionId 到 start 才转正。
    const cycleKey = protectionEvidenceDraftId();
    const kinds = protectionEvidenceKindsFromSnapshot(snapshot);
    if (subagent) {
      // 既有治理资格：纳管子会话原本就能提前压缩。子会话不落持久证据，故这里的门禁是
      // 非持久的内存早压上下文（旧资格只看本次 snapshot 是否会产生保护项，不要求落盘）。
      const built = buildProtectionItems(snapshot, {
        sessionId, compactionId: null, cycleKey: null, manual: false, captureTitle: this.#captureTitle,
      });
      if (built.items.length === 0) return { ok: false, reason: 'empty-snapshot' };
      const ephemeral = {
        cycleKey, sessionId, snapshot, entries: [], kinds, evidence: false, ephemeral: true, subagent: true,
        accepted: false, unknown: false, materialized: false, timer: null,
      };
      this.#earlyPending.set(sessionId, ephemeral);
      this.#auditEvent('protection-write-skipped', {
        sessionId, cycle: cycleKey, phase: 'early-prewrite', reason: 'subagent-not-persisted',
        source: 'protection-evidence',
      });
      return {
        ok: true, cycleKey, entries: [], snapshot, kinds, meta: kinds.map((kind) => ({ kind })),
        ephemeral: true, persisted: false,
      };
    }
    if (kinds.length === 0) return { ok: false, reason: 'empty-snapshot' };
    if (this.#protectionEvidence === null) return { ok: false, reason: 'evidence-unavailable' };
    this.#pruneEvidence();

    const writeStartedAt = Date.now();
    let reserved;
    try {
      reserved = await this.#protectionEvidence.reserveDraft({ sessionId, draftId: cycleKey, kinds });
    } catch (error) {
      reserved = { ok: false, code: 'EVIDENCE_WRITE_FAILED' };
    }
    if (reserved.ok !== true || reserved.committed !== true) {
      const code = reserved.errno ?? reserved.code ?? 'EVIDENCE_WRITE_FAILED';
      this.#stats.protectionWriteFailures += 1;
      this.#auditEvent('protection-write-failed', {
        sessionId,
        cycle: cycleKey,
        phase: 'early-prewrite',
        source: 'protection-evidence',
        code,
        reason: String(reserved.code ?? 'evidence-write-failed').slice(0, 300),
      });
      this.#logger?.warn?.(`[context-governance] protection evidence early write failed: ${String(reserved.code ?? 'unknown')}`);
      return { ok: false, reason: 'protection-prewrite-failed', errorCode: code };
    }
    const entries = reserved.entries;
    const durationMs = Date.now() - writeStartedAt;
    const auditOk = this.#auditEvent('protection-write', {
      sessionId,
      cycle: cycleKey,
      phase: 'early-prewrite',
      source: 'protection-evidence',
      manual: false,
      count: entries.length,
      durationMs,
      ids: entries.map((entry) => entry.id),
      kinds: entries.map((entry) => entry.kind),
    });
    if (!auditOk) {
      let retired = false;
      try {
        const result = await this.#protectionEvidence.retire({ sessionId, compactionId: cycleKey });
        retired = result?.ok === true && result?.retired === true;
        if (!retired) this.#auditEvent('protection-evidence-retire-failed', {
          sessionId, cycle: cycleKey, phase: 'early-audit-unwritable', source: 'protection-evidence',
          code: String(result?.code ?? 'RETIRE_FAILED').slice(0, 80),
        });
      } catch {
        this.#auditEvent('protection-evidence-retire-failed', {
          sessionId, cycle: cycleKey, phase: 'early-audit-unwritable', source: 'protection-evidence', code: 'RETIRE_FAILED',
        });
      }
      return { ok: false, reason: 'audit-unwritable' };
    }
    this.#stats.protectionWrites += 1;
    this.#stats.lastProtectionWriteMs = durationMs;
    this.#writeDurations.push(durationMs);
    if (this.#writeDurations.length > 200) this.#writeDurations.shift();
    const state = {
      cycleKey,
      sessionId,
      snapshot,
      entries,
      kinds,
      evidence: true,
      subagent,
      accepted: false,
      unknown: false,
      materialized: false,
      timer: null,
    };
    this.#earlyPending.set(sessionId, state);
    return { ok: true, cycleKey, entries, snapshot, kinds, meta: kinds.map((kind) => ({ kind })) };
  }

  /** compactNow accepted 后启动 startWaitMs；超时只标 unknown，journal 保留。 */
  markEarlyAccepted(cycleKey) {
    const state = this.#earlyStateByCycle(cycleKey);
    if (state === undefined) return false;
    state.accepted = true;
    if (state.timer !== null || state.unknown) return true;
    const timer = this.#schedule(() => {
      state.timer = null;
      if (state.unknown || state.materialized) return;
      state.unknown = true;
      this.#stats.earlyTimeouts += 1;
      this.#auditEvent('early-start-timeout', {
        sessionId: state.sessionId,
        cycle: state.cycleKey,
        phase: 'start-wait',
        protection: 'unknown',
        materialized: false,
        reason: 'start-not-observed-before-timeout',
      });
      this.#logger?.warn?.(
        `[context-governance] early protection journal retained but start not observed after ${this.#startWaitMs}ms ` +
        `(session=${state.sessionId}, cycle=${state.cycleKey}); state=unknown`,
      );
    }, this.#startWaitMs);
    timer.unref?.();
    state.timer = timer;
    return true;
  }

  /** 明确 compactNow 未被接受时删除预写 journal（唯一安全的 discard 路径之一）。 */
  async discardEarlyProtection(cycleKey, reason = 'early-not-accepted') {
    const state = this.#earlyStateByCycle(cycleKey);
    if (state === undefined) return false;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    this.#earlyPending.delete(state.sessionId);
    let retired = null;
    try {
      if (state.ephemeral === true) { /* 非持久早压上下文：无磁盘记录可退役 */ } else if (state.evidence === true) retired = await this.#protectionEvidence?.retire({ sessionId: state.sessionId, compactionId: cycleKey });
      else await this.#store?.discardProtection?.(cycleKey);
    } catch (error) {
      this.#logger?.warn?.(`[context-governance] early evidence discard failed: ${String(error?.code ?? error?.message ?? error)}`);
    }
    const auditOk = this.#auditEvent('protection-write-skipped', {
      sessionId: state.sessionId,
      cycle: cycleKey,
      phase: 'early-rejected',
      ...(state.evidence === true ? { source: 'protection-evidence' } : {}),
      reason: String(reason ?? 'early-not-accepted').slice(0, 120),
    });
    if (state.evidence === true && retired?.ok !== true) {
      this.#auditEvent('protection-evidence-retire-failed', {
        sessionId: state.sessionId, cycle: cycleKey, phase: 'early-rejected', source: 'protection-evidence',
        code: String(retired?.code ?? 'RETIRE_FAILED').slice(0, 80),
      });
    }
    if (!auditOk) {
      this.#auditEvent('protection-evidence-retire-failed', {
        sessionId: state.sessionId, cycle: cycleKey, phase: 'early-rejected-audit-unwritable',
        source: 'protection-evidence', code: 'AUDIT_UNWRITABLE',
      });
    }
    return true;
  }

  #earlyStateByCycle(cycleKey) {
    for (const state of this.#earlyPending.values()) {
      if (state.cycleKey === cycleKey) return state;
    }
    return undefined;
  }

  #clearEarlyTimer(state) {
    if (state?.timer !== null && state?.timer !== undefined) clearTimeout(state.timer);
    if (state !== null && state !== undefined) state.timer = null;
  }

  /** 关联 start/summary/end：取走该会话的预写 journal 并留审计；只归档/物化，不重写。 */
  #takeEarlyForSession(session, phase, sourceCommandId = null) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return null;
    const state = this.#earlyPending.get(sessionId);
    if (state === undefined) return null;
    if (state.ephemeral === true) {
      if (phase !== 'start' || typeof sourceCommandId !== 'string' || sourceCommandId !== state.cycleKey) {
        return this.#retireUnboundEarly(state, phase, state.accepted === true ? 'source-mismatch' : 'not-accepted');
      }
      this.#earlyPending.delete(sessionId);
      this.#clearEarlyTimer(state);
      this.#auditEvent('early-start-reused', {
        sessionId, cycle: state.cycleKey, phase, protection: 'non-persistent', late: state.unknown === true,
        accepted: state.accepted === true,
      });
      return state;
    }
    if (phase !== 'start' || state.evidence !== true) return this.#retireUnboundEarly(state, phase, 'no-bound-start');
    // 早压预写只有在真实 start 明确回显本次草稿键时可绑定。唯一键只是关联 nonce，
    // 不是授权凭据；授权仍须绑定后重新落盘的实际 identity 被 verify 读回。
    if (typeof sourceCommandId !== 'string' || sourceCommandId !== state.cycleKey) {
      // accepted 由 early-wiring 在 compactNow 返回后才标记，而真实 host 的 start 在
      // compactNow 内同步触发。不能用 accepted 拦截已回显本次草稿键的真实 start。
      return this.#retireUnboundEarly(state, phase, state.accepted === true ? 'source-mismatch' : 'not-accepted');
    }
    this.#earlyPending.delete(sessionId);
    this.#clearEarlyTimer(state);
    state.materialized = false;
    this.#auditEvent('early-start-reused', {
      sessionId,
      cycle: state.cycleKey,
      phase,
      protection: 'prewritten',
      late: state.unknown === true,
      accepted: state.accepted === true,
    });
    return state;
  }

  #retireUnboundEarly(state, phase, why) {
    this.#earlyPending.delete(state.sessionId);
    this.#clearEarlyTimer(state);
    this.#stats.earlyArchived += 1;
    if (state.ephemeral === true) {
      // 非持久早压上下文只有内存态，不退役/创建安全域墓碑，也不能授 coverage。
      this.#auditEvent('early-start-missing', {
        sessionId: state.sessionId, cycle: state.cycleKey, phase, protection: 'unknown',
        materialized: false, accepted: state.accepted === true, reason: why,
        source: 'protection-evidence', persisted: false,
      });
      return null;
    }
    const retiring = Promise.resolve(this.#protectionEvidence?.retire({
      sessionId: state.sessionId, compactionId: state.cycleKey,
    })).then((retired) => {
      if (retired?.ok !== true) this.#auditEvent('protection-evidence-retire-failed', {
        sessionId: state.sessionId, cycle: state.cycleKey, phase: 'early-start-unbound',
        source: 'protection-evidence', code: String(retired?.code ?? 'RETIRE_FAILED').slice(0, 80),
      });
    }).catch(() => this.#auditEvent('protection-evidence-retire-failed', {
      sessionId: state.sessionId, cycle: state.cycleKey, phase: 'early-start-unbound',
      source: 'protection-evidence', code: 'RETIRE_FAILED',
    })).finally(() => this.#evidencePrewrites.delete(retiring));
    this.#evidencePrewrites.add(retiring);
    this.#auditEvent('early-start-missing', {
      sessionId: state.sessionId, cycle: state.cycleKey, phase, protection: 'unknown',
      materialized: false, accepted: state.accepted === true, reason: why,
      source: 'protection-evidence',
    });
    return null;
  }

  async #archiveAllEarly(reason) {
    const states = [...this.#earlyPending.values()];
    this.#earlyPending.clear();
    await Promise.all(states.map(async (state) => {
      this.#clearEarlyTimer(state);
      if (state.ephemeral !== true) {
        try {
          const retired = await this.#protectionEvidence?.retire({ sessionId: state.sessionId, compactionId: state.cycleKey });
          if (retired?.ok !== true) {
            this.#auditEvent('protection-evidence-retire-failed', {
              sessionId: state.sessionId, cycle: state.cycleKey, phase: 'terminal',
              source: 'protection-evidence', code: String(retired?.code ?? 'RETIRE_FAILED').slice(0, 80),
            });
          }
        } catch (error) {
          this.#logger?.warn?.(`[context-governance] early evidence archive failed: ${String(error?.code ?? error?.message ?? error)}`);
        }
      }
      this.#stats.earlyArchived += 1;
      this.#auditEvent('early-start-missing', {
        sessionId: state.sessionId,
        cycle: state.cycleKey,
        phase: 'terminal',
        protection: 'unknown',
        materialized: false,
        accepted: state.accepted === true,
        reason: String(reason),
        source: 'protection-evidence',
      });
    }));
  }

  /** 供 `/cg status`（T5）读取；不含消息正文。 */
  get status() {
    const last = this.#reports[this.#reports.length - 1] ?? null;
    return {
      started: this.#started,
      mode: this.#selection.mode,
      perception: this.perception,
      eventApi: this.#eventApi,
      readOnly: this.#readOnly,
      readOnlyReason: this.#readOnlyReason,
      reasons: [...this.#selection.reasons],
      degradedReasons: [...this.#degradedReasons],
      conflicts: this.#selection.conflicts.map((conflict) => ({ ...conflict })),
      fallback: this.#selection.fallback === null ? null : { ...this.#selection.fallback },
      adapter: {
        kind: this.#adapter.kind,
        label: this.#adapter.label,
        versions: { ...this.#adapter.versions },
        perception: this.#adapter.perception,
        control: this.#adapter.control,
        hooks: { ...this.#adapter.hooks },
        protectionRole: this.#adapter.protectionRole,
        summary: { ...this.#adapter.summary },
        inference: { ...(this.#adapter.inference ?? { kind: 'unknown', label: 'unknown', inferred: false, styles: [] }) },
        matrix: { ...this.#adapter.matrix },
        selfCheck: {
          state: this.#adapter.selfCheck.state,
          checks: this.#adapter.selfCheck.checks.map((check) => ({ ...check })),
        },
        notes: [...(this.#adapter.notes ?? [])],
      },
      protection: {
        enabled: this.#store !== null,
        storeRoot: this.#store?.rootDir ?? null,
        auditFile: this.#audit?.file ?? null,
        auditMaxBytes: this.#audit?.maxBytes ?? null,
        auditSizeBytes: this.#audit?.sizeBytes ?? 0,
        auditRotations: this.#audit?.rotations ?? 0,
        pendingJournals: this.#store?.protectionPending ?? 0,
        readOnly: this.#readOnly,
        readOnlyReason: this.#readOnlyReason,
      },
      scope: {
        mode: this.#projectRoot === '' ? 'unresolved' : 'single-root',
        projectRoot: this.#projectRoot,
        onlyProject: this.#onlyProject,
        captureTitle: this.#captureTitle,
        managedEvents: this.#stats.events,
        unmanagedEvents: this.#stats.unmanagedEvents,
        noRootEvents: this.#stats.noRootEvents,
      },
      early: this.earlyStatus(),
      writeLatency: calculateLatencyStats(this.#writeDurations),
      pressure: this.pressure(),
      stats: { ...this.#stats, pending: this.#pending.size, reports: this.#reports.length },
      lastCost: this.#lastCost === null ? null : { ...this.#lastCost },
      lastReport: last === null ? null : cloneJson(last),
    };
  }

  /** 已完成的保护报告（最多 20 条，供 T5 审计）。 */
  reports() {
    return this.#reports.map((report) => cloneJson(report));
  }

  /**
 * S1/S1.1：等待本 cycle 的完整报告（保护校验/成本结果已写回；1.1.2 起无回注结果），供 early 审计使用。
   *
   * 只在 `compaction/end` 的收尾 microtask 完成后才 resolve；最多等 `EARLY_REPORT_WAIT_MS`。
   * 返回 `{ ok, reason, report, waitedMs }`，`reason ∈ 'timeout' | 'mismatch' | 'none'`：
   * - `none`：拿到本 cycle 的新报告（`ok=true`）；
   * - `timeout`：等待窗口内没有出现任何新候选报告；
   * - `mismatch`：**等待期间**收到过新候选报告，但会话/周期/ready 过滤不匹配（被别的会话抢先等）；
   *   进入等待前已存在的旧报告不算候选（否则纯 timeout 会被误报）。
   * 失败只返回 `ok=false`，不抛错、不阻塞 turn；由调用方写 `unknown` + 诊断审计。
   *
   * @param {{previousCompactionId?: string|null, sessionId?: string|null, cycleKey?: string|null, timeoutMs?: number}} [input]
   * @returns {Promise<{ok: boolean, reason: 'timeout'|'mismatch'|'none', report: object|null, waitedMs: number}>}
   */
  waitForReport({ previousCompactionId = null, sessionId = null, cycleKey = null, timeoutMs = EARLY_REPORT_WAIT_MS } = {}) {
    const rawTimeout = Number(timeoutMs);
    const limit = Number.isFinite(rawTimeout)
      ? Math.min(EARLY_REPORT_WAIT_MS, Math.max(0, rawTimeout))
      : EARLY_REPORT_WAIT_MS;
    const startedAt = Date.now();
    const waited = () => Math.max(0, Math.round(Date.now() - startedAt));
    const newId = (report) => {
      if (report === null || typeof report !== 'object') return null;
      const id = report.compactionId;
      if (id === null || id === undefined || String(id) === '') return null;
      if (previousCompactionId !== null && previousCompactionId !== undefined
        && (sessionId === null || sessionId === undefined || report.sessionId === sessionId)
        && String(id) === String(previousCompactionId)) return null;
      return String(id);
    };
    // 候选 = 本轮新 id；ready 之外的候选只用于区分 timeout / mismatch，不能替代本 cycle 报告。
    const isCandidate = (report) => newId(report) !== null;
    const isFresh = (report) => {
      const id = newId(report);
      if (id === null) return false;
      if (sessionId !== null && sessionId !== undefined && report.sessionId !== sessionId) return false;
      if (cycleKey !== null && cycleKey !== undefined && report.cycle !== cycleKey) return false;
      return this.#readyReports.has(this.#cycleKeyOf(report.sessionId ?? null, id));
    };
    let sawCandidate = false;
    for (let index = this.#reports.length - 1; index >= 0; index -= 1) {
      const report = this.#reports[index];
      if (isFresh(report)) {
        return Promise.resolve({ ok: true, reason: 'none', report: cloneJson(report), waitedMs: waited() });
      }
      // 审核 S1.1-①：进入等待前已有的旧报告不得标成候选，否则纯 timeout 会被误报成 mismatch。
    }
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const finish = (report, reason) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        this.#reportWaiters.delete(waiter);
        resolve({
          ok: report !== null && report !== undefined,
          reason,
          report: report === null || report === undefined ? null : cloneJson(report),
          waitedMs: waited(),
        });
      };
      const waiter = (report) => {
        if (isFresh(report)) {
          finish(report, 'none');
          return;
        }
        if (isCandidate(report)) sawCandidate = true;
      };
      waiter.cancel = () => finish(null, 'timeout');
      this.#reportWaiters.add(waiter);
      timer = setTimeout(() => finish(null, sawCandidate ? 'mismatch' : 'timeout'), limit);
    });
  }

  /** S1：报告收尾完成后通知等待者（1.1.2 起不再依赖任何回注 microtask）。 */
  #notifyReportWaiters(report) {
    for (const waiter of [...this.#reportWaiters]) {
      try {
        waiter(report);
      } catch {
        /* 单个等待者失败不影响其它等待者/主流程 */
      }
    }
  }

  /**
 * S1.3：订阅"报告已就绪"（保护校验/成本结果已写回；1.1.2 起无回注结果）。只读、不排队、不阻塞；
   * 返回退订函数。用于 `early-forced` 超窗后由 early 接线做迟到回填。
   */
  onReportReady(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#reportReadyListeners.add(listener);
    return () => {
      this.#reportReadyListeners.delete(listener);
    };
  }

  #notifyReportReady(report) {
    for (const listener of [...this.#reportReadyListeners]) {
      try {
        listener(report);
      } catch {
        /* 单个监听失败不影响主流程 */
      }
    }
  }

  /** FR-010：只内存、只判据元数据的原始事件台账；对每个受管会话事件先记，不依赖当前有无 pending。 */
  #observeHealLedger(session, event) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return;
    const seq = event?.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return;
    let ledger = this.#healLedger.get(sessionId);
    if (ledger === undefined) {
      ledger = { heals: [], turns: [] };
      this.#healLedger.set(sessionId, ledger);
    }
    if (event?.type === 'turn/start') {
      ledger.turns.push({ turn: event?.data?.turn ?? null, startSeq: seq, endSeq: null, ended: false });
      if (ledger.turns.length > 64) ledger.turns.splice(0, ledger.turns.length - 64);
      return;
    }
    if (event?.type === 'turn/end') {
      for (let index = ledger.turns.length - 1; index >= 0; index -= 1) {
        const turn = ledger.turns[index];
        if (!turn.ended && turn.turn === (event?.data?.turn ?? null)) {
          turn.endSeq = seq;
          turn.ended = true;
          break;
        }
      }
      return;
    }
    const heal = selfHealEventOf(event);
    if (heal === null) return;
    // selfHealEventOf 返回的是 {message, source, kind} 包装；真实来源字段在 heal.source。
    // 只白名单保存最小判据元数据（kind/form/plugin/changes[].path/digest），不保存事件、消息 content 或原 source 引用。
    const rawSource = heal.source;
    const rawChanges = Array.isArray(rawSource.changes) ? rawSource.changes : null;
    const shortText = (value, max) => (typeof value === 'string' && value.length <= max ? value : null);
    const changes = rawChanges === null || rawChanges.length > 64
      ? null
      : rawChanges.map((change) => ({
        path: shortText(change?.path, 1024),
        digest: shortText(change?.digest, 128),
      }));
    const form = shortText(rawSource.form, 64);
    const plugin = shortText(rawSource.plugin, 128);
    const safeSource = {
      kind: heal.kind,
      ...(form === null ? {} : { form }),
      ...(plugin === null ? {} : { plugin }),
      ...(changes === null ? {} : { changes }),
    };
    ledger.heals.push({ seq, kind: heal.kind, source: safeSource });
    if (ledger.heals.length > 256) ledger.heals.splice(0, ledger.heals.length - 256);
  }

  #firstTurnAfter(sessionId, endSeq) {
    if (typeof endSeq !== 'number' || !Number.isFinite(endSeq)) return undefined;
    const turns = this.#healLedger.get(sessionId)?.turns ?? [];
    return turns
      .filter((turn) => Number.isFinite(turn.startSeq) && turn.startSeq > endSeq)
      .sort((left, right) => left.startSeq - right.startSeq)[0];
  }

  /** 迟到登记时回查：首个后续完整 turn 已发生自愈则 verified；已结束仍无则 missing；未结束则等。 */
  #reconcilePendingHeal(session, item) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return;
    const ledger = this.#healLedger.get(sessionId);
    if (ledger === undefined) return;
    // G5：边界未知（compaction/end 缺 seq）存 null——绝不当成 -1/最早历史 turn 立即结算；
    // 保守等后续 turn/start 绑定窗口（无后续则到 stop/abort 显式结算）。
    if (typeof item?.endSeq !== 'number' || !Number.isFinite(item.endSeq)) return;
    const turn = this.#firstTurnAfter(sessionId, item.endSeq);
    if (turn === undefined) return;
    if (item.windowTurnId === null) {
      item.windowTurnId = turn.turn;
      item.windowStartSeq = turn.startSeq;
      item.windowEndSeq = turn.endSeq;
    }
    const candidate = ledger.heals
      .filter((heal) => heal.kind === item.kind
        && heal.seq > item.endSeq
        && heal.seq > turn.startSeq
        && (turn.endSeq === null || heal.seq < turn.endSeq))
      .sort((left, right) => left.seq - right.seq)[0];
    if (candidate !== undefined) {
      this.#matchPendingHeal(session, { type: 'user/message', seq: candidate.seq, data: { role: 'user', source: candidate.source } });
      return;
    }
    if (turn.ended) this.#settlePendingHealItem(sessionId, item, 'host-self-heal-missing');
  }

  /**
   * C35③：登记“待宿主自愈”的类别（agent-instructions / skill-catalog）。
   * FR-010：endSeq 是本次 compaction/end 的原始 seq；窗口=第一个 startSeq>endSeq 的完整 turn。
   * 登记后立刻回查内存台账（处理迟到报告/连续压缩）；不设墙钟阈值，recordedAt 仅诊断。
   */
  #registerPendingHeal(session, entry) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return;
    let list = this.#pendingHeals.get(sessionId);
    if (list === undefined) {
      list = [];
      this.#pendingHeals.set(sessionId, list);
    }
    if (list.some((item) => item.compactionId === entry.compactionId && item.kind === entry.kind)) return;
    const item = {
      ...entry,
      windowTurnId: null,
      windowStartSeq: null,
      windowEndSeq: null,
      recordedAt: Date.now(),
    };
    list.push(item);
    this.#auditEvent('self-heal-pending', {
      sessionId,
      cycle: item.cycle,
      compactionId: item.compactionId,
      kind: item.kind,
      disposition: 'pending',
      dispositionRule: 'v1',
      reason: 'awaiting-next-turn',
    });
    this.#reconcilePendingHeal(session, item);
  }

  /** C35③：窗口内出现“该 kind 的非治理新节点”（user 主路径，system 兼容）→ 进 digest 分档。 */
  #matchPendingHeal(session, event) {
    const sessionId = this.#sessionKey(session);
    if (sessionId === null) return;
    const list = this.#pendingHeals.get(sessionId);
    if (list === undefined || list.length === 0) return;
    const data = event?.data ?? {};
    const message = event?.type === 'system/message' ? (data?.message ?? null) : data;
    const source = message?.source ?? data?.source ?? null;
    if (source === null || typeof source !== 'object') return;
    if (source.plugin === 'context-governance' || source.form === 'surface-rebuild') return;
    const kind = source.kind ?? null;
    if (kind === null) return;
    const seq = event?.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return;
    const matches = [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index];
      if (item.kind !== kind) continue;
      const boundaryKnown = typeof item.endSeq === 'number' && Number.isFinite(item.endSeq);
      if (boundaryKnown) {
        if (!(seq > item.endSeq)) continue;
        const turn = this.#firstTurnAfter(sessionId, item.endSeq);
        if (turn !== undefined) {
          if (!(seq > turn.startSeq && (turn.endSeq === null || seq < turn.endSeq))) continue;
          if (item.windowTurnId === null) {
            item.windowTurnId = turn.turn;
            item.windowStartSeq = turn.startSeq;
            item.windowEndSeq = turn.endSeq;
          }
        }
      } else {
        // G5：endSeq 未知时只接受已在后续 turn/start 绑定的窗口内事件；不拿任意 seq 错配。
        if (item.windowTurnId === null) continue;
        if (!(seq > item.windowStartSeq)) continue;
      }
      matches.push(item);
    }
    if (matches.length === 0) return;
    matches.sort((left, right) => ((right.endSeq ?? -1) - (left.endSeq ?? -1)) || ((right.recordedAt ?? 0) - (left.recordedAt ?? 0)));
    for (const item of matches) {
      const at = list.indexOf(item);
      if (at >= 0) list.splice(at, 1);
    }
    const newest = matches[0];
    for (const superseded of matches.slice(1)) {
      this.#auditEvent('self-heal-verified', {
        sessionId,
        cycle: superseded.cycle,
        compactionId: superseded.compactionId,
        kind,
        seq,
        form: source.form ?? null,
        plugin: source.plugin ?? null,
        digest: null,
        mode: 'event-level',
        reason: 'superseded-by-newer-compaction',
        disposition: 'accepted',
        dispositionRule: 'v1',
      });
    }
    {
      const item = newest;
      const base = {
        sessionId,
        cycle: item.cycle,
        compactionId: item.compactionId,
        kind,
        seq,
        form: source.form ?? null,
        plugin: source.plugin ?? null,
      };
      if (kind === 'agent-instructions') {
        // 审核签发 v4：baseline 走事件级主判——窗口内出现非治理新节点即 pass。
        // digest 只做观察（raw 复算，不 trim），match/mismatch/unreadable 一律 pass；不产 baseline-stale。
        const observed = this.#observeBaselineDigests(session, source);
        if (observed.hashMatch === 'mismatch') {
          this.#auditEvent('self-heal-suspect', {
            ...base,
            path: observed.path ?? null,
            expected: observed.expected ?? null,
            actual: observed.actual ?? null,
            hashMatch: 'mismatch',
            mode: 'event-level',
            reason: 'baseline-digest-mismatch',
            disposition: 'warn',
            dispositionRule: 'v1',
          });
        } else if (observed.hashMatch === 'unreadable') {
          this.#auditEvent('self-heal-unverified', {
            ...base,
            path: observed.path ?? null,
            expected: observed.expected ?? null,
            actual: null,
            hashMatch: 'unreadable',
            mode: 'event-level',
            reason: observed.reason ?? 'digest-unreadable',
            disposition: 'warn',
            dispositionRule: 'v1',
          });
        }
        this.#auditEvent('self-heal-verified', {
          ...base,
          path: observed.path ?? null,
          expected: observed.expected ?? null,
          actual: observed.actual ?? null,
          hashMatch: observed.hashMatch,
          mode: 'event-level',
          reason: 'baseline-event-level',
          disposition: 'accepted',
          dispositionRule: 'v1',
        });
      } else {
        this.#auditEvent('self-heal-verified', {
          ...base,
          digest: null,
          mode: 'event-level',
          reason: 'skill-catalog-event-level',
          disposition: 'accepted',
          dispositionRule: 'v1',
        });
      }
    }
    if (list.length === 0) this.#pendingHeals.delete(sessionId);
  }

  /**
   * 审核签发 v4：baseline digest **观察器**——只复算、不判定。
   *
   * 复算口径必须与宿主一致：`sha1(raw content)`，**不 trim**（宿主 `instructionContentSha1(content)`
   * = `createHash('sha1').update(content)`，`changes[].digest` 取 `instructionContentSha1(file.content)`）。
   * 返回 `hashMatch ∈ {match, mismatch, unreadable}` + `expected`/`actual`，三种结果都不影响 pass。
   */
  #observeBaselineDigests(session, source) {
    const changes = Array.isArray(source.changes) ? source.changes : null;
    if (changes === null || changes.length === 0) {
      return { hashMatch: 'unreadable', reason: 'no-changes-field', path: null, expected: null, actual: null };
    }
    const cwd = this.#sessionCwd(session);
    const matched = [];
    const mismatched = [];
    let lastPath = null;
    let lastExpected = null;
    for (const change of changes) {
      const displayPath = change?.path;
      const expected = change?.digest;
      if (typeof displayPath !== 'string' || displayPath === ''
        || typeof expected !== 'string' || expected === '') {
        return { hashMatch: 'unreadable', reason: 'change-path-or-digest-missing', path: lastPath, expected: lastExpected, actual: null };
      }
      lastPath = displayPath;
      lastExpected = expected;
      const resolved = resolveInstructionPath(displayPath, cwd);
      if (resolved === null) {
        return { hashMatch: 'unreadable', reason: 'path-unresolvable', path: displayPath, expected, actual: null };
      }
      let content;
      try {
        content = fs.readFileSync(resolved, 'utf8');
      } catch {
        return { hashMatch: 'unreadable', reason: 'read-failed', path: displayPath, expected, actual: null };
      }
      const actual = createHash('sha1').update(content).digest('hex');
      if (actual === expected) matched.push({ path: displayPath, expected, actual });
      else mismatched.push({ path: displayPath, expected, actual });
    }
    if (mismatched.length > 0) {
      const first = mismatched[0];
      return { hashMatch: 'mismatch', path: first.path, expected: first.expected, actual: first.actual };
    }
    const first = matched[0] ?? { path: null, expected: null, actual: null };
    return { hashMatch: 'match', path: first.path, expected: first.expected, actual: first.actual };
  }

  /** 单个 pending 真未自愈：写 missing + loss 并从列表移除（不吞真实损失）。 */
  #settlePendingHealItem(sessionId, item, reason) {
    const list = this.#pendingHeals.get(sessionId);
    if (list === undefined) return;
    const at = list.indexOf(item);
    if (at < 0) return;
    list.splice(at, 1);
    if (list.length === 0) this.#pendingHeals.delete(sessionId);
    this.#auditEvent('self-heal-missing', {
      sessionId,
      cycle: item.cycle,
      compactionId: item.compactionId,
      kind: item.kind,
      reason,
      disposition: 'unacceptable',
      dispositionRule: 'v1',
    });
    this.#auditEvent('compaction-loss', {
      sessionId,
      compactionId: item.compactionId,
      manual: item.manual === true,
      trigger: item.manual === true ? 'manual' : 'auto',
      failures: ['rule-injection'],
      entries: 0,
      lossClass: 'b-class-loss',
      disposition: 'unacceptable',
      dispositionRule: 'v1',
      // 审核复核 a：四条结算路径的 loss 也必须带 reason，才能与 missing 对账出原因。
      reason,
      auditVersion: 'loss-v1.0',
    });
  }

  /** C35③：窗口到期/会话结束/重启 → 未自愈类别各自 fail + compaction-loss。 */
  #settlePendingHeals(sessionId, reason, { onlyBound = false } = {}) {
    const list = this.#pendingHeals.get(sessionId);
    if (list === undefined || list.length === 0) {
      this.#pendingHeals.delete(sessionId);
      return;
    }
    const targets = onlyBound ? list.filter((item) => item.windowTurnId !== null) : [...list];
    if (targets.length === 0) return;
    for (const item of targets) this.#settlePendingHealItem(sessionId, item, reason);
  }

  #settleAllPendingHeals(reason) {
    for (const sessionId of [...this.#pendingHeals.keys()]) this.#settlePendingHeals(sessionId, reason);
  }

  /**
   * 重启恢复（审核第 4 条 + 盲区）：扫 audit 尾部，找 `surface-rebuild-skipped(pending)`
   * 且同 `compactionId+ruleSeq` 无 `surface-rebuild-resolved` 的行 → 补终态 `unacceptable/restart`。
   * 轮转或窗口未覆盖 → `surface-rebuild-recovery-incomplete`（可能存在未结算 pending）。
   */
  #recoverPendingOnStartup() {
    if (this.#auditFile === '' || this.#readOnly) return;
    try {
      if (!fs.existsSync(this.#auditFile)) return;
      const lines = fs.readFileSync(this.#auditFile, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '');
      const tail = lines.slice(-500);
      const truncated = lines.length > tail.length;
      const rotated = fs.existsSync(`${this.#auditFile}.1`) || fs.existsSync(`${this.#auditFile}.gz`);
      let firstTs = null;
      try {
        firstTs = tail.length > 0 ? (JSON.parse(tail[0])?.ts ?? null) : null;
      } catch {
        firstTs = null;
      }
      // 只有“审计已轮转”或“窗口外仍存在未结算 pending”才披露；小文件/仅截断但无待判行
      // 不报，避免 1670 行 audit 每次启动都写 recovery-incomplete（披露变常驻噪声）。
      const resolvedKeys = new Set();
      const pendingRows = [];
      for (let index = 0; index < lines.length; index += 1) {
        let row = null;
        try {
          row = JSON.parse(lines[index]);
        } catch {
          continue;
        }
        const key = `${row?.compactionId ?? ''}|${row?.ruleSeq ?? ''}`;
        if (row?.event === 'surface-rebuild-resolved') resolvedKeys.add(key);
        if (row?.event === 'surface-rebuild-skipped') pendingRows.push({ key, row, index });
      }
      const tailStart = Math.max(0, lines.length - 500);
      const outsidePending = pendingRows.some((item) => item.index < tailStart && !resolvedKeys.has(item.key));
      if (rotated || outsidePending) {
        this.#auditEvent('surface-rebuild-recovery-incomplete', {
          sessionId: null,
          scanFrom: typeof firstTs === 'string' ? firstTs : null,
          scanTo: new Date().toISOString(),
          lines: lines.length,
          rotated,
          reason: '可能存在未结算 pending（扫描窗口未覆盖或审计已轮转）',
        });
      }
      const seen = new Set();
      for (const { key, row, index } of pendingRows) {
        // 窗口外的待判行已由 recovery-incomplete 披露，不在本轮结算（避免用不完整数据猜）。
        if (index < tailStart) continue;
        if (resolvedKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        this.#auditEvent('surface-rebuild-resolved', {
          sessionId: row?.sessionId ?? null,
          cycle: row?.cycle ?? null,
          compactionId: row?.compactionId ?? null,
          ruleSeq: row?.ruleSeq ?? null,
          kind: row?.kind ?? null,
          reason: 'restart',
          disposition: 'unacceptable',
          dispositionRule: 'v1',
          status: 'unacceptable',
          lossClass: 'b-class-loss',
        });
        this.#auditEvent('compaction-loss', {
          sessionId: row?.sessionId ?? null,
          compactionId: row?.compactionId ?? null,
          manual: false,
          trigger: 'auto',
          failures: ['rule-injection'],
          entries: 0,
          lossClass: 'b-class-loss',
          disposition: 'unacceptable',
          dispositionRule: 'v1',
          auditVersion: 'loss-v1.0',
        });
      }
      // C35③：重启后仍未结算的 self-heal-pending 一律 fail+loss(restart)，不猜、不静默。
      const healDoneKeys = new Set();
      const healPendingRows = [];
      for (const line of lines) {
        let row = null;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        const key = `${row?.compactionId ?? ''}|${row?.kind ?? ''}`;
        if (row?.event === 'self-heal-verified' || row?.event === 'self-heal-missing') healDoneKeys.add(key);
        if (row?.event === 'self-heal-pending') healPendingRows.push({ key, row });
      }
      const seenHeals = new Set();
      for (const { key, row } of healPendingRows) {
        if (healDoneKeys.has(key) || seenHeals.has(key)) continue;
        seenHeals.add(key);
        this.#auditEvent('self-heal-missing', {
          sessionId: row?.sessionId ?? null,
          cycle: row?.cycle ?? null,
          compactionId: row?.compactionId ?? null,
          kind: row?.kind ?? null,
          reason: 'restart',
          disposition: 'unacceptable',
          dispositionRule: 'v1',
        });
        this.#auditEvent('compaction-loss', {
          sessionId: row?.sessionId ?? null,
          compactionId: row?.compactionId ?? null,
          manual: false,
          trigger: 'auto',
          failures: ['rule-injection'],
          entries: 0,
          lossClass: 'b-class-loss',
          disposition: 'unacceptable',
          dispositionRule: 'v1',
          // 审核复核 a：restart 结算的 loss 也带 reason。
          reason: 'restart',
          auditVersion: 'loss-v1.0',
        });
      }
    } catch {
      /* 恢复扫描失败不阻断启动 */
    }
  }

  #auditEvent(event, details) {
    // 只读模式：不写审计（根目录不可写时写也写不进去），失败信息走 logger。
    if (this.#readOnly) {
      this.#stats.auditSkippedReadOnly += 1;
      return false;
    }
    const ok = this.#audit?.append(event, details) ?? true;
    if (!ok) {
      this.#stats.auditWriteFailures += 1;
      const suffix = this.#audit?.lastError ? ` (${this.#audit.lastError})` : '';
      this.#logger?.warn?.(`[context-governance] audit write failed for ${event}${suffix}`);
    }
    return ok;
  }

  /** P3：根不可写时 per-root audit 也写不进去；B-1 披露走用户级 root audit。 */
  #auditRoot(event, details) {
    try {
      return this.#rootAudit?.append(event, {
        root: this.#projectRoot === '' ? null : this.#projectRoot,
        ...(this.#rootId === '' ? {} : { rootId: this.#rootId }),
        ...details,
      }) ?? false;
    } catch {
      return false;
    }
  }

  #degradeProtection(reason) {
    if (!this.#degradedReasons.includes(reason)) this.#degradedReasons.push(reason);
    if (this.#selection.mode === 'full' || this.#selection.mode === 'degraded-summary-unreadable') {
      this.#selection = {
        ...this.#selection,
        mode: 'degraded-protection',
        reasons: [...new Set([...this.#selection.reasons, reason])],
      };
    }
  }

  /**
   * M1.2：按需取 tokenMeter；成功才缓存，失败不缓存 null（服务可能晚注册）。
   * 同 P2-5：真机 `ctx.tokenMeter` 可能是抛错 getter，两种取法各自 try，`ctx.get` 优先可回退。
   */
  #getTokenMeter() {
    if (this.#tokenMeter !== null) return this.#tokenMeter;
    try {
      const direct = this.#ctx?.tokenMeter;
      if (direct !== null && direct !== undefined && typeof direct.measure === 'function') {
        this.#tokenMeter = direct;
        return direct;
      }
    } catch {
      /* 属性 getter 抛错：继续走 ctx.get */
    }
    try {
      const viaGet = typeof this.#ctx?.get === 'function' ? this.#ctx.get('tokenMeter') : null;
      if (viaGet !== null && viaGet !== undefined && typeof viaGet.measure === 'function') {
        this.#tokenMeter = viaGet;
        return viaGet;
      }
    } catch {
      /* 服务未就绪/代理抛错：下次再试 */
    }
    return null;
  }

  /** M1.2：可选注入回调；服务就绪时直接拿到 meter，作为按需获取之外的第二条路。 */
  #tryInjectTokenMeter() {
    if (typeof this.#ctx?.inject !== 'function') return;
    try {
      this.#meterFiber = this.#ctx.inject(['tokenMeter'], (scope) => {
        try {
          const meter = scope?.tokenMeter
            ?? (typeof scope?.get === 'function' ? scope.get('tokenMeter') : null)
            ?? null;
          if (meter !== null && typeof meter?.measure === 'function') this.#tokenMeter = meter;
        } catch {
          /* 注入回调失败不阻断；按需获取仍会重试 */
        }
      });
    } catch {
      this.#meterFiber = null;
    }
  }

  /** T8-2：优先用宿主 tokenMeter 测整会话 token；取不到返回 null（记 unknown）。 */
  #measureTokens(session) {
    const meter = this.#getTokenMeter();
    if (meter === null || typeof meter?.measure !== 'function') return null;
    try {
      const measurement = meter.measure(session);
      const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : null;
      if (nodes === null) return null;
      let total = 0;
      for (const node of nodes) {
        const value = Number.isFinite(node?.tokens) ? node.tokens : (Number.isFinite(node?.heuristicTokens) ? node.heuristicTokens : null);
        if (value === null) continue;
        total += value;
      }
      return Number.isFinite(total) ? total : null;
    } catch {
      return null;
    }
  }

  /**
   * 运行时压力观测（0.2.0）：返回最近会话的实测/估算 token 原始值。
   * 只读，不触发压缩、不改任何状态；比例换算与 safety 系数在命令侧（policy.computePressure）。
   */
  pressure() {
    return this.pressureFor(this.#lastSession);
  }

  /**
   * 1a/#9：按指定会话取压力（未观察到该会话时各值为 null，不回落“最近会话”）。
   * 供 early-wiring 在 turn/end 时按发起会话判定，避免用别的会话的压力。
   */
  pressureFor(session) {
    if (session === null || session === undefined) {
      return { sessionId: null, seq: null, measuredTokens: null, estimatedTokens: null };
    }
    const key = this.#sessionKey(session);
    const usage = key === null ? undefined : this.#lastUsage.get(key);
    return {
      sessionId: key,
      seq: usage?.seq ?? null,
      measuredTokens: Number.isFinite(usage?.tokens) ? usage.tokens : null,
      estimatedTokens: this.#measureTokens(session),
    };
  }

  /**
   * 窗口观察状态（0.2.1，DEC-20261025-66）：
   *   current      = `#lastSession` 最近观察到的 contextWindow（展示/压力分母用）
   *   conservative = min(已观察窗口)（校验用）
   *   observed     = 每会话一条 {sessionId, tokens, observedAt}
   * 无观察 → current/conservative 均为 null（显示 unknown，不沿用旧值）。
   */
  get windowState() {
    const sessionId = this.#sessionKey(this.#lastSession);
    const entry = sessionId === null ? null : this.#windows.get(sessionId) ?? null;
    const sourceOf = (window) => (window?.source === 'backfilled' ? 'projection(backfilled)' : 'projection');
    const observed = [...this.#windows.entries()]
      .map(([id, window]) => ({ sessionId: id, tokens: window.tokens, observedAt: window.observedAt, source: window.source ?? 'live' }))
      .sort((left, right) => left.tokens - right.tokens);
    const conservative = observed.length === 0 ? null : { ...observed[0] };
    return {
      current: entry === null || sessionId === null
        ? null
        : { sessionId, tokens: entry.tokens, observedAt: entry.observedAt, source: entry.source ?? 'live' },
      conservative,
      observed,
      source: entry === null ? 'unknown' : sourceOf(entry),
      removed: entry === null && sessionId !== null && this.#removedWindows.has(sessionId),
    };
  }

  /** 订阅窗口变化（apply 用来在窗口变化时立刻重算 native/校验；DEC-66 ②）。 */
  onWindowChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#windowListeners.add(listener);
    return () => this.#windowListeners.delete(listener);
  }

  #notifyWindowChange() {
    const snapshot = this.windowState;
    for (const listener of this.#windowListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.#logger?.warn?.(`[context-governance] window observer failed: ${String(error?.message ?? error)}`);
      }
    }
  }

  /**
   * 按需取 sessionProjections（晚挂载；成功才缓存，失败下次再试）。
   * 真机形态：`ctx.sessionProjections` 是**抛错的 getter**（属性访问直接 throw），
   * 而 `ctx.get('sessionProjections')` 是 obj——所以两种取法必须各自 try，不能共用一条 `??`。
   */
  #getSessionProjections() {
    if (this.#sessionProjections !== null) return this.#sessionProjections;
    try {
      const direct = this.#ctx?.sessionProjections;
      if (direct !== null && direct !== undefined && typeof direct.stateOf === 'function') {
        this.#sessionProjections = direct;
        return direct;
      }
    } catch {
      /* 属性 getter 抛错：继续尝试 ctx.get（这才是真机的可用路径） */
    }
    try {
      const viaGet = typeof this.#ctx?.get === 'function' ? this.#ctx.get('sessionProjections') : null;
      if (viaGet !== null && viaGet !== undefined && typeof viaGet.stateOf === 'function') {
        this.#sessionProjections = viaGet;
        return viaGet;
      }
    } catch {
      /* 未就绪/代理抛错：下次事件再试 */
    }
    return null;
  }

  /**
   * 0.2.1 backfill（ART-20261025-101）：宿主只在路由变化时发 request/context，
   * 既有会话重启后可能永远收不到新窗口——首次会话事件时从 contextPressure 投影回填一次。
   * 只回填“还活着且合法”的 contextWindow；拿不到保持 unknown（不造值）；每会话只尝试一次。
   */
  #backfillWindow(session) {
    const key = this.#sessionKey(session);
    if (key === null || this.#windowBackfillAttempted.has(key)) return;
    const logOnce = (reason, detail) => {
      const logKey = `${key}|${reason}`;
      if (this.#windowBackfillLogged.has(logKey)) return;
      this.#windowBackfillLogged.add(logKey);
      this.#logger?.info?.(
        `[context-governance] window backfill: ${reason} (session=${key}${detail === undefined ? '' : ` ${detail}`})`,
      );
    };
    const projections = this.#getSessionProjections();
    if (projections === null) {
      // “服务取不到”与“state 无窗口”分开记，真机诊断不用再猜。
      logOnce('sessionProjections-unavailable');
      return; // 服务未就绪：保持未尝试，下条事件再试
    }
    this.#windowBackfillAttempted.add(key);
    if (this.#windows.has(key)) return; // 已有实时观察，不覆盖
    let state = null;
    try {
      state = projections.stateOf(session, 'contextPressure');
    } catch {
      logOnce('stateOf-threw');
      return;
    }
    const tokens = state?.contextWindow;
    if (!Number.isInteger(tokens) || tokens <= 0) {
      // 投影里“有字段但非法”也算一次非法观测（保持 unknown，不造值）。
      if (tokens !== undefined) this.#stats.windowInvalidObservations += 1;
      logOnce(tokens === undefined ? 'contextWindow-absent' : 'contextWindow-invalid', `value=${String(tokens).slice(0, 20)}`);
      return;
    }
    // observedAt 必须取历史 request/context 事件的时间戳（不是回填时刻）。
    this.#windows.set(key, { tokens, observedAt: this.#historicalWindowObservedAt(session), source: 'backfilled' });
    this.#removedWindows.delete(key);
    this.#notifyWindowChange();
  }

  /** request/context：有有效 contextWindow 就更新；**缺失**才删除该会话旧值（P3-6：非法值不当删除）。 */
  #observeWindow(session, event) {
    const key = this.#sessionKey(session);
    if (key === null) return;
    const data = event?.data ?? {};
    const hasField = Object.prototype.hasOwnProperty.call(data, 'contextWindow');
    const observed = data.contextWindow;
    const previous = this.#windows.get(key) ?? null;
    let changed = false;
    if (Number.isInteger(observed) && observed > 0) {
      if (previous === null || previous.tokens !== observed) changed = true;
      this.#windows.set(key, { tokens: observed, observedAt: this.#now().toISOString(), source: 'live' });
      this.#removedWindows.delete(key);
    } else if (!hasField || observed === undefined || observed === null) {
      // 真正的“不带 contextWindow”才删除（DEC-66 ②）。
      if (previous !== null) {
        this.#windows.delete(key);
        this.#removedWindows.add(key);
        changed = true;
      }
    } else {
      // 非法值（字符串/0/负数/小数）：不当作删除，保留旧值，计数并告警。
      this.#stats.windowInvalidObservations += 1;
      this.#logger?.warn?.(
        `[context-governance] ignoring invalid contextWindow observation: ${String(observed).slice(0, 40)}`,
      );
      return;
    }
    if (!changed) return;
    this.#notifyWindowChange();
  }

  /** 历史 request/context 的事件时间（回填 observedAt 用；不是回填时刻）。 */
  #historicalWindowObservedAt(session) {
    try {
      const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : null;
      if (!Array.isArray(events)) return null;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type !== 'request/context') continue;
        const window = event.data?.contextWindow;
        if (!Number.isInteger(window) || window <= 0) continue;
        return Number.isFinite(event.time) ? new Date(event.time).toISOString() : null;
      }
    } catch {
      /* 会话日志不可读 → observedAt 记 null（不造时间） */
    }
    return null;
  }

  #sessionKey(session) {
    const id = session?.id ?? session?.header?.id;
    return typeof id === 'string' && id !== '' ? id : null;
  }

  /** 周期唯一键必须含完整会话身份：不同分支可合法复用同一字面 compactionId。 */
  #cycleKeyOf(sessionId, compactionId) {
    return `${sessionId ?? ''}\u0000${String(compactionId)}`;
  }

  #cycleKey(session, compactionId) {
    return this.#cycleKeyOf(this.#sessionKey(session), compactionId);
  }

  #pruneSessionKey(session) {
    return this.#sessionKey(session) ?? 'unknown';
  }

  /** 宿主 pruner 的替换事件是否引用了当前等待中的 prune 原事件。 */
  #isPruneReplacement(event, pending) {
    if (pending === null || event?.type !== 'tool/result') return false;
    const source = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
    if (source.length === 0) return false;
    const { shadowedStart, shadowedEnd } = pending.obs;
    return (shadowedStart !== null && source.includes(shadowedStart))
      || (shadowedEnd !== null && source.includes(shadowedEnd));
  }

  #findActiveCycle(sessionId) {
    let found = null;
    for (const state of this.#pending.values()) {
      if (state.sessionId === sessionId) found = state;
    }
    return found;
  }

  #auditPrune(observation, cycle) {
    this.#auditEvent('prune-observed', {
      sessionId: observation.sessionId,
      seq: observation.seq,
      shadowedStart: observation.shadowedStart,
      shadowedEnd: observation.shadowedEnd,
      shadowedTokenCount: observation.shadowedTokenCount,
      tool: observation.tool,
      replacementSeq: observation.replacementSeq,
      cycle,
    });
  }

  /** 上一条 prune 的替换事件到了/没来：补齐元数据并按周期归属落审计。 */
  #completePrune(replacementEvent) {
    const pending = this.#pendingPrune;
    if (pending === null) return;
    this.#pendingPrune = null;
    const { obs, session } = pending;
    if (replacementEvent !== null) {
      obs.replacementSeq = replacementEvent.seq ?? null;
      // 只读元数据 callId，不读工具结果正文。
      const callId = replacementEvent?.data?.message?.source?.callId
        ?? replacementEvent?.data?.message?.toolCallId
        ?? null;
      if (typeof callId === 'string' && callId !== '') {
        obs.tool = this.#toolNames.get(callId) ?? 'unknown';
      }
    }
    const active = this.#findActiveCycle(obs.sessionId);
    if (active !== null && active.summaryEvent === null) {
      obs.cycle = 'current';
      if (!Array.isArray(active.prunes)) active.prunes = [];
      active.prunes.push(obs);
      this.#auditPrune(obs, 'current');
    } else if (active !== null) {
      // 已经过 summary，属于“本次 summary 之后”，只进会话累计。
      obs.cycle = 'outside';
      this.#auditPrune(obs, 'outside');
    } else {
      // prune 发生在 compaction/start 之前（宿主常态）：先挂起，start/summary 时归 current。
      const key = obs.sessionId ?? 'unknown';
      if (!this.#unassignedPrunes.has(key)) this.#unassignedPrunes.set(key, []);
      this.#unassignedPrunes.get(key).push(obs);
    }
  }

  #attachPrunesToState(state, session) {
    const key = this.#pruneSessionKey(session);
    const list = this.#unassignedPrunes.get(key);
    if (list === undefined) return;
    this.#unassignedPrunes.delete(key);
    if (!Array.isArray(state.prunes)) state.prunes = [];
    for (const obs of list) {
      obs.cycle = 'current';
      state.prunes.push(obs);
      this.#auditPrune(obs, 'current');
    }
  }

  #flushUnassignedOutside(session) {
    const key = this.#pruneSessionKey(session);
    const list = this.#unassignedPrunes.get(key);
    if (list === undefined) return;
    this.#unassignedPrunes.delete(key);
    for (const obs of list) {
      obs.cycle = 'outside';
      this.#auditPrune(obs, 'outside');
    }
  }

  #flushAllUnassignedOutside() {
    for (const [key, list] of [...this.#unassignedPrunes.entries()]) {
      this.#unassignedPrunes.delete(key);
      for (const obs of list) {
        obs.cycle = 'outside';
        this.#auditPrune(obs, 'outside');
      }
    }
  }

  #observePrune(session, event) {
    // 上一条 prune 还没等到替换事件：先按 unknown 落盘，再开始新的一条。
    if (this.#pendingPrune !== null) this.#completePrune(null);
    const data = event?.data ?? {};
    const range = data.shadowedRange;
    let shadowedStart = Number.isFinite(range?.start) ? range.start : null;
    let shadowedEnd = Number.isFinite(range?.end) ? range.end : null;
    if (shadowedStart === null && Array.isArray(data.shadowedSeqs)) {
      const seqs = data.shadowedSeqs.filter((seq) => Number.isFinite(seq));
      if (seqs.length > 0) {
        shadowedStart = Math.min(...seqs);
        shadowedEnd = Math.max(...seqs);
      }
    }
    const sessionId = this.#sessionKey(session);
    const dedupeKey = `${sessionId ?? 'unknown'}:${shadowedStart ?? 'n'}:${shadowedEnd ?? 'n'}:${shadowedStart === null ? event?.seq ?? 'n' : ''}`;
    if (this.#pruneSeen.has(dedupeKey)) return;
    this.#pruneSeen.add(dedupeKey);
    this.#pendingPrune = {
      obs: {
        sessionId,
        seq: event?.seq ?? null,
        shadowedStart,
        shadowedEnd,
        shadowedTokenCount: Number.isFinite(data.shadowedTokenCount) ? data.shadowedTokenCount : null,
        tool: 'unknown',
        replacementSeq: null,
        cycle: null,
      },
      session,
    };
  }

  /** 从 assistant/message 的 usage 取上下文侧用量：input + cacheRead + cacheWrite。 */
  #usageOf(event) {
    const usage = event?.data?.usage ?? event?.data?.message?.usage;
    if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
    const parts = {};
    let seen = false;
    for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
      if (Number.isFinite(usage[key]) && usage[key] >= 0) {
        parts[key] = usage[key];
        seen = true;
      }
    }
    if (!seen) return null;
    const tokens = (parts.inputTokens ?? 0) + (parts.cacheReadTokens ?? 0) + (parts.cacheWriteTokens ?? 0);
    return { tokens, parts };
  }

  #recordUsage(session, event) {
    const usage = this.#usageOf(event);
    const key = this.#sessionKey(session);
    if (usage === null || key === null) return;
    this.#lastUsage.set(key, { ...usage, seq: event?.seq ?? null });
  }

  /** compaction/end 后第一条 assistant/message 到达：补齐 tokensAfter 并落成本行。 */
  #captureCostAfter(session, event) {
    const key = this.#sessionKey(session);
    if (key === null) return;
    const pending = this.#pendingCosts.get(key);
    if (pending === undefined) return;
    this.#pendingCosts.delete(key);
    const usage = this.#usageOf(event);
    if (usage !== null) {
      pending.state.cost.tokensAfter = usage.tokens;
      pending.state.cost.tokensAfterSource = 'usage';
      pending.state.cost.tokensAfterParts = usage.parts;
    } else {
      pending.state.cost.tokensAfter = null;
      pending.state.cost.tokensAfterSource = 'none';
      pending.state.cost.tokensAfterParts = null;
    }
    queueMicrotask(() => {
      try {
        this.#writeCost(pending.state, pending.session);
      } catch (error) {
        this.#logger?.warn?.(`[context-governance] cost audit failed: ${String(error?.message ?? error)}`);
      }
    });
  }

  /** 插件卸载/新周期前冲刷未等到 after usage 的成本行：null + none，不伪造。 */
  #flushPendingCosts() {
    for (const pending of this.#pendingCosts.values()) {
      pending.state.cost.tokensAfter = null;
      pending.state.cost.tokensAfterSource = 'none';
      pending.state.cost.tokensAfterParts = null;
      try {
        this.#writeCost(pending.state, pending.session);
      } catch (error) {
        this.#logger?.warn?.(`[context-governance] cost audit failed: ${String(error?.message ?? error)}`);
      }
    }
    this.#pendingCosts.clear();
  }

  #newCost(trigger, session) {
    const meterTokens = this.#measureTokens(session);
    const usage = this.#lastUsage.get(this.#sessionKey(session));
    let tokensBefore = null;
    let tokensBeforeSource = 'none';
    let tokensBeforeParts = null;
    if (meterTokens !== null) {
      tokensBefore = meterTokens;
      tokensBeforeSource = 'tokenMeter';
    } else if (usage !== undefined) {
      tokensBefore = usage.tokens;
      tokensBeforeSource = 'usage';
      tokensBeforeParts = usage.parts;
    }
    return {
      trigger,
      tokensBefore,
      tokensBeforeSource,
      tokensBeforeParts,
      tokensAfter: null,
      tokensAfterSource: 'none',
      tokensAfterParts: null,
      tokensShadowed: null,
      tokensSummary: null,
      tokensInjected: 0,
      injectedEntries: 0,
      tokensDropped: 0,
      backendUsage: null,
      model: null,
      occurredAt: null,
    };
  }

  /** 一个周期一条成本记录：end 收尾 microtask 写；1.1.2 零自动回注，注入 token 恒为 0。 */
  #writeCost(state, session) {
    if (state === undefined || state.cost === undefined) return;
    const cost = state.cost;
    cost.tokensInjected = 0;
    cost.injectedEntries = 0;
    const backendMeasured = cost.backendUsage !== null
      && typeof cost.backendUsage === 'object'
      && Object.keys(cost.backendUsage).length > 0;
    const governanceEstimated = false;
    const prunes = Array.isArray(state.prunes) ? state.prunes : [];
    let prunedSum = 0;
    let prunedMeasured = 0;
    const pruneToolCounts = new Map();
    for (const observation of prunes) {
      if (Number.isFinite(observation.shadowedTokenCount)) {
        prunedSum += observation.shadowedTokenCount;
        prunedMeasured += 1;
      }
      const tool = typeof observation.tool === 'string' && observation.tool !== '' ? observation.tool : 'unknown';
      pruneToolCounts.set(tool, (pruneToolCounts.get(tool) ?? 0) + 1);
    }
    const tokensPruned = prunedMeasured > 0 ? prunedSum : null;
    const pruneTools = [...pruneToolCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([name, count]) => `${name}:${count}`);
    const occurredAt = cost.occurredAt ?? this.#now().toISOString();
    // 0.1.18（cost-v1.4）：backend 字段解析统一走 resolveBackendFields（与 /cg status 同一来源）。
    const backendFields = resolveBackendFields(this.#adapter);
    // P1：不再有“外部会话只记账”分支；所有进入这里的会话都是本根被纳管的会话。
    this.#auditEvent('compaction-cost', {
      sessionId: state.sessionId,
      compactionId: state.compactionId,
      ...(state.protectionUnavailable === true ? { protection: 'unavailable' } : {}),
      project: this.#projectName,
      ...backendFields,
      model: cost.model,
      trigger: cost.trigger,
      occurredAt,
      tokensBefore: cost.tokensBefore,
      tokensAfter: cost.tokensAfter,
      tokensBeforeSource: cost.tokensBeforeSource,
      tokensAfterSource: cost.tokensAfterSource,
      tokensBeforeParts: cost.tokensBeforeParts,
      tokensAfterParts: cost.tokensAfterParts,
      tokensShadowed: cost.tokensShadowed,
      tokensSummary: cost.tokensSummary,
      backendUsage: cost.backendUsage,
      backendCostSource: backendMeasured ? 'measured' : 'unknown',
      tokensInjected: cost.tokensInjected,
      injectedEntries: cost.injectedEntries,
      tokensDropped: cost.tokensDropped,
      tokensPruned,
      pruneCount: prunes.length,
      pruneTools,
      governanceCostSource: governanceEstimated ? 'estimated' : 'unknown',
      estimateMethod: governanceEstimated ? 'chars/4' : 'none',
      auditVersion: 'cost-v1.4',
    });
    this.#lastCost = {
      sessionId: state.sessionId,
      compactionId: state.compactionId,
      trigger: cost.trigger,
      tokensBefore: cost.tokensBefore,
      tokensAfter: cost.tokensAfter,
      tokensBeforeSource: cost.tokensBeforeSource,
      tokensAfterSource: cost.tokensAfterSource,
      occurredAt,
      tokensPruned,
      pruneCount: prunes.length,
      pruneTools,
    };
  }

  #record(report, state, protectedEntries = []) {
    const enriched = {
      ...report,
      // S1：让 early 等待者能按 session/cycle 过滤，避免拿到别的会话/别的周期的 lastReport。
      sessionId: state?.sessionId ?? report.sessionId ?? null,
      cycle: state?.protectionCycleKey ?? null,
      // 0.2.2（DEC-20261025-86）：ok 三处混用拆分——compaction 与 protection 两个正交字段。
      // compactNow/事务到达 end 才 record：有 start 就是 committed；start 未观测（插件中途挂载）为 skipped。
      compaction: state === null ? 'skipped' : 'committed',
      protection: state?.protectionUnavailable === true
        ? 'unavailable'
        : (report.ok === false ? 'failed' : 'ok'),
      protectionReason: state?.protectionUnavailableReason ?? null,
      startedAt: state?.snapshot?.capturedAt ?? null,
      lateSnapshot: state?.lateSnapshot === true,
      protectionWrite: state?.protectionWrite ?? 'not-attempted',
      // 兼容旧报告字段名：protectedEntries 是本周期被保护证据实际改判（原谓词 fail→pass）的
      // checks.coveredByProtection ID 列表，不是可用证据数或历史写入数；自然 pass 不计，[] 不等于无可用证据/未保护。
      // 可用 coverage 见 coverageFor()/证据明细；写时快照（state.evidenceIds）只留作历史 protection-write 事实。
      // 审核核定 A：本字段与压缩结束、有本周期报告的 compaction-loss.entries 同义（后者只取本列表长度）；
      // 自愈/重启结算的 rule-injection loss 另有 3 处固定 entries:0，沿用既有行为，不属本报告口径。沿用现键名，不新增 schema。
      protectedEntries: [...protectedEntries],
    };
    this.#reports.push(enriched);
    if (this.#reports.length > MAX_REPORTS) {
      const dropped = this.#reports.shift();
      if (dropped?.compactionId !== null && dropped?.compactionId !== undefined) {
        this.#readyReports.delete(this.#cycleKeyOf(dropped.sessionId ?? null, dropped.compactionId));
      }
    }
    if (enriched.protection === 'failed') {
      this.#stats.protectionFailures += 1;
      this.#logger?.warn?.(
        `[context-governance] compaction protection failed (${enriched.failures.length}): ` +
        enriched.failures.map((failure) => `${failure.name}: ${failure.detail}`).join('; '),
      );
      // G2 复核：`#logger` 是宿主 ctx.logger，默认不进 diagnostics 文件；
      // 保护失败必须在可复核的文件里留一行，带固定子原因 detail（verifyProtection 产生的不含正文），
      // 供 artifact 五分支等定位；仍严禁写入消息正文/记忆内容。
      if (this.#diagnosticsLogFile !== '') {
        const failureDetails = enriched.failures.map((failure) => {
          const detail = String(failure.detail ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
          return `${failure.name}: ${detail}`;
        }).join('; ');
        appendDiagnosticLine(
          this.#diagnosticsLogFile,
          `compaction protection failed (${enriched.failures.length}): ` +
          `${failureDetails} compactionId=${String(enriched.compactionId ?? '')}`,
        );
      }
    }
    return enriched;
  }

  #markHostNativeUnprotected(state, id) {
    const reason = state.protectionUnavailableReason ?? this.#readOnlyReason ?? 'read-only';
    const details = {
      sessionId: state.sessionId ?? null,
      compactionId: id,
      compaction: 'unknown',
      reason: `read-only-root:${reason}`,
      protection: 'unavailable',
      count: 0,
    };
    // per-root audit 此时也不可写；用户级 root audit 是唯一可留的持久证据。
    this.#auditRoot('b1-host-native-unprotected', details);
    this.#auditEvent('protection-skip', details);
    this.#logger?.warn?.(
      `[context-governance] b1-host-native-unprotected protection=unavailable ` +
      `session=${state.sessionId ?? 'unknown'} compactionId=${id} reason=${reason}`,
    );
  }

  /** R-03：安全证据写入失败的统一可见路径。摘要已完成后写失败不抛错；仅牺牲 coverage。 */
  #evidenceWriteFailed(state, id, result, phase) {
    if (state.reported === true) return;
    state.evidence = null;
    state.evidenceIds = [];
    state.evidenceKinds = [];
    state.protectionWrite = 'failed';
    state.evidenceWriteFailed = true;
    state.protectionUnavailable = true;
    state.protectionUnavailableReason = `evidence-write-failed:${String(result?.code ?? result?.errno ?? 'unknown').slice(0, 80)}`;
    this.#stats.protectionWriteFailures += 1;
    this.#auditEvent('protection-write-failed', {
      sessionId: state.sessionId ?? null,
      compactionId: id,
      phase,
      source: 'protection-evidence',
      code: String(result?.errno ?? result?.code ?? 'EVIDENCE_WRITE_FAILED').slice(0, 80),
      reason: String(result?.code ?? 'evidence-write-failed').slice(0, 300),
    });
    this.#degradeProtection('protection-evidence-write-failed');
    this.#logger?.warn?.(
      `[context-governance] protection evidence write failed (compactionId=${id}, phase=${phase}): ` +
      `${String(result?.code ?? result?.errno ?? 'unknown').slice(0, 160)}; coverage unavailable`,
    );
  }

  /** 仅清过期/自身临时垃圾，best effort；失败不授权，也不改变已有结论。 */
  #pruneEvidence() {
    if (this.#protectionEvidence === null) return;
    const pending = Promise.resolve(this.#protectionEvidence.prune()).then((result) => {
      if (result?.ok === false) {
        this.#auditEvent('protection-evidence-prune-failed', {
          source: 'protection-evidence', code: String(result.code ?? 'PRUNE_FAILED').slice(0, 80),
        });
      }
    }).catch(() => {
      this.#auditEvent('protection-evidence-prune-failed', { source: 'protection-evidence', code: 'PRUNE_FAILED' });
    }).finally(() => this.#evidencePrewrites.delete(pending));
    this.#evidencePrewrites.add(pending);
  }

  #protectBeforeSummary(session, state, id) {
    const gate = this.#identityOf(session).then((identity) => {
      if (state.reported === true || this.#stopped) return;
      // 周期已 abort/被新 start 替换而未正常 end 时，异步身份结果不得再授予旧周期。
      if (state.finalized !== true && this.#pending.get(this.#cycleKey(session, id)) !== state) return;
      state.subagent = identity === 'subagent';
      state.protectionIdentity = identity;
      if (identity === 'unknown') {
        state.protectionWrite = 'identity-unknown';
        state.entries = [];
        state.evidenceIds = [];
        state.evidenceKinds = [];
        state.protectionMeta = protectionEvidenceKindsFromSnapshot(state.snapshot).map((kind) => ({ kind }));
        this.#auditEvent('protection-write-skipped', {
          sessionId: state.sessionId ?? null, compactionId: id, phase: 'identity-unknown',
          reason: 'subagent-identity-unknown', source: 'protection-evidence',
        });
        return;
      }
      this.#protectBeforeSummaryResolved(session, state, id);
    }).catch(() => {
      state.protectionWrite = 'identity-unknown';
    }).finally(() => {
      this.#evidencePrewrites.delete(gate);
    });
    this.#evidencePrewrites.add(gate);
  }

  #protectBeforeSummaryResolved(session, state, id) {
    if (this.#store === null) {
      state.protectionWrite = 'disabled';
      return;
    }
    const storeReason = this.#store?.status?.readOnlyReason ?? null;
    if (storeReason !== null && !this.#readOnly) this.#setReadOnly(storeReason);
    if (this.#readOnly) {
      // T6 只读降级：不写安全证据、不写 per-root 审计；压缩照常走完，coverage fail-closed。
      state.protectionWrite = 'read-only';
      state.evidence = null;
      state.evidenceIds = [];
      state.evidenceKinds = [];
      state.entries = [];
      state.protectionUnavailable = true;
      state.protectionUnavailableReason = this.#readOnlyReason ?? 'read-only';
      this.#setReadOnly(this.#readOnlyReason ?? 'unknown');
      this.#markHostNativeUnprotected(state, id);
      return;
    }
    // 子会话不落持久安全证据（也不落旧 journal/普通条）；仍按原时点 snapshot/summary 做完整
    // verifyProtection，不能用“无新证”强行改掉摘要自身原本的 pass/fail，也不发写失败告警。
    if (state.subagent === true) {
      state.protectionWrite = 'subagent-not-persisted';
      state.entries = [];
      state.evidenceIds = [];
      state.evidenceKinds = [];
      state.protectionMeta = protectionEvidenceKindsFromSnapshot(state.snapshot).map((kind) => ({ kind }));
      this.#auditEvent('protection-write-skipped', {
        sessionId: state.sessionId ?? null, compactionId: id, phase: 'subagent-cycle', reason: 'subagent-not-persisted',
        source: 'protection-evidence',
      });
      return;
    }
    if (this.#protectionEvidence === null) {
      state.protectionWrite = 'evidence-unavailable';
      state.protectionUnavailable = true;
      state.protectionUnavailableReason = 'evidence-root-unavailable';
      this.#auditEvent('protection-write-failed', {
        sessionId: state.sessionId ?? null,
        compactionId: id,
        phase: 'pre-summary',
        source: 'protection-evidence',
        code: 'EVIDENCE_ROOT_UNAVAILABLE',
        reason: 'no dedicated protection evidence root configured; coverage unavailable',
      });
      this.#degradeProtection('protection-evidence-unavailable');
      this.#logger?.warn?.(`[context-governance] protection evidence root unavailable (compactionId=${id}); coverage withheld`);
      return;
    }
    state.entries = [];
    state.evidenceIds = [];
    state.evidenceKinds = [];
    const kinds = protectionEvidenceKindsFromSnapshot(state.snapshot);
    state.protectionMeta = kinds.map((kind) => ({ kind }));
    if (kinds.length === 0) {
      state.protectionWrite = 'empty';
      return;
    }
    const sessionId = state.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      state.protectionWrite = 'failed';
      state.protectionUnavailable = true;
      state.protectionUnavailableReason = 'evidence-no-session';
      this.#auditEvent('protection-write-failed', {
        compactionId: id, phase: 'pre-summary', source: 'protection-evidence', code: 'EVIDENCE_NO_SESSION',
      });
      this.#degradeProtection('protection-evidence-no-session');
      return;
    }
    this.#pruneEvidence();
    const writeStartedAt = Date.now();
    // 本周期提交的是同一份 kinds 清单；若文件只留旧的部分 kinds（损坏/半写/人为删），
    // 不能用“已 OK 的清单”补齐成授权。先资格读，缺任何 kind 就写失败关闭；同一身份
    // 已有完整清单则 commit 幂等返回，不更换 ID。
    const pending = (async () => {
      const prior = await this.#protectionEvidence.coverageFor({ sessionId, compactionId: id });
      if (prior.ok === true) {
        const have = new Set(prior.coverage.entries.map((entry) => entry.kind));
        if (have.size !== kinds.length || !kinds.every((kind) => have.has(kind))) {
          return { ok: false, code: 'EVIDENCE_KINDS_MISMATCH' };
        }
      } else if (prior.code !== 'NOT_FOUND') {
        return { ok: false, code: prior.code };
      }
      return this.#protectionEvidence.commitChecklist({ sessionId, compactionId: id, kinds });
    })().then((result) => {
      if (state.reported === true) return;
      if (result.ok !== true || result.materialized !== true) {
        this.#evidenceWriteFailed(state, id, result, 'pre-summary');
        return;
      }
      const durationMs = Math.max(0, Date.now() - writeStartedAt);
      state.protectionWriteMs = durationMs;
      this.#writeDurations.push(durationMs);
      if (this.#writeDurations.length > 200) this.#writeDurations.shift();
      state.evidence = result;
      state.evidenceIds = [...result.materializedIds];
      state.evidenceKinds = result.entries.map((entry) => entry.kind);
      state.protectionWrite = 'ok';
      state.protectionCycleKey = id;
      this.#stats.protectionWrites += 1;
      this.#stats.lastProtectionWriteMs = durationMs;
      this.#auditEvent('protection-write', {
        sessionId,
        compactionId: id,
        manual: state.manual === true,
        count: result.entries.length,
        durationMs,
        ids: result.materializedIds,
        kinds: state.evidenceKinds,
        phase: 'pre-summary',
        source: 'protection-evidence',
      });
    }).catch((error) => {
      this.#evidenceWriteFailed(state, id, { errno: error?.code, code: 'EVIDENCE_COMMIT_FAILED' }, 'pre-summary');
    }).finally(() => {
      this.#evidencePrewrites.delete(pending);
    });
    this.#evidencePrewrites.add(pending);
  }

  /** 等待所有异步物化结束（测试/卸载用）。 */
  async flush() {
    while (this.#evidencePrewrites.size > 0) {
      await Promise.allSettled([...this.#evidencePrewrites]);
    }
    if (this.#protectionEvidence !== null) await this.#protectionEvidence.flush();
    while (this.#materializing.size > 0) {
      await Promise.allSettled([...this.#materializing]);
    }
  }

  #applySelection(next) {
    if (this.#selection.mode === 'degraded-protection' && this.#degradedReasons.length > 0) {
      this.#selection = {
        ...next,
        mode: 'degraded-protection',
        reasons: [...new Set([...next.reasons, ...this.#degradedReasons])],
      };
      return;
    }
    this.#selection = next;
  }

  /** 1.1.2：本周期报告完整后发布就绪；不再依赖任何回注 microtask。 */
  #publishReportReady(state) {
    if (state?.report === null || state?.report === undefined || state.report.compactionId == null) return;
    this.#readyReports.add(this.#cycleKeyOf(state.report.sessionId ?? null, state.report.compactionId));
    this.#notifyReportWaiters(state.report);
    // S1.3：同一个就绪点再通知迟到回填监听（等窗已超时的 early 靠这里补账）。
    this.#notifyReportReady(state.report);
  }

  #handle(session, event) {
    try {
      // M1.2：首个会话事件后再探测一次能力面（服务可能晚注册）。
      if (!this.#readyFired) {
        this.#readyFired = true;
        try {
          this.#onFirstEvent?.();
        } catch (error) {
          this.#logger?.warn?.(`[context-governance] ready capability hook failed: ${String(error?.message ?? error)}`);
        }
      }
    // P1（B）:只有主根 managed；unmanaged-root / no-root 一律不观测、不保护、不产生压缩回注、不写审计。
      // （不再有“外部会话只记 cost 行”的 R-SCOPE-2 分支；P2 起其他根改为各自纳管。）
      const scope = this.#scopeOf(session);
      if (!scope.governed) {
        if (scope.skipReason === SCOPE_SKIP.NO_ROOT) this.#stats.noRootEvents += 1;
        else this.#stats.unmanagedEvents += 1;
        const sessionId = session?.header?.id ?? session?.id ?? 'unknown';
        const key = `${scope.root ?? 'none'}|${scope.isSubagent === true ? 'sub' : 'main'}`;
        if (!this.#scopeWarned.has(key)) {
          this.#scopeWarned.add(key);
          this.#logger?.warn?.(
            `[context-governance] not governing session ${sessionId}: ` +
            `root=${scope.root ?? 'unknown'} reason=${scope.skipReason ?? 'unknown'} ` +
            `(cwd=${this.#sessionCwd(session) || 'unknown'}; P1 only the primary root is managed)`,
          );
        }
        return;
      }
      this.#stats.events += 1;
      this.#lastSession = session;
      // 0.2.1 backfill：既有会话可能拿不到新的 request/context，首次事件时回填一次历史窗口。
      this.#backfillWindow(session);
      // FR-010：先按原始事件 seq 记内存台账（无论当前有无 pending），供迟到登记回查。
      this.#observeHealLedger(session, event);
      // T2′：替换事件必须紧跟在 compaction/prune 之后；若下一条不是它，
      // 先把尚未完成的那条按 unknown 落盘，再处理当前事件。
      const eventSessionId = this.#sessionKey(session);
      if (this.#pendingPrune !== null && this.#pendingPrune.obs.sessionId === eventSessionId) {
        if (this.#isPruneReplacement(event, this.#pendingPrune)) this.#completePrune(event);
        else this.#completePrune(null);
      }
      const id = event?.data?.compactionId ?? null;
      switch (event?.type) {
        // C35③：自愈窗口绑定（旧 v3b pending 对账通道已随 C34 死代码删除）。
        case 'turn/start': {
          const key = this.#sessionKey(session);
          if (key === null) return;
          const heals = this.#pendingHeals.get(key);
          if (heals !== undefined) {
            for (const item of [...heals]) {
              if (item.windowTurnId === null && typeof event?.seq === 'number'
                && (item.endSeq === null || event.seq > item.endSeq)) {
                item.windowTurnId = event?.data?.turn ?? null;
                item.windowStartSeq = event.seq;
                item.windowEndSeq = null;
              }
              this.#reconcilePendingHeal(session, item);
            }
          }
          return;
        }
        case 'turn/end': {
          const key = this.#sessionKey(session);
          if (key !== null) {
            // C35③：窗口（下一轮完整 turn）到期，未自愈类别 fail + loss。
            this.#settlePendingHeals(key, 'host-self-heal-missing', { onlyBound: true });
          }
          return;
        }
        case 'turn/abort': {
          const key = this.#sessionKey(session);
          if (key !== null) this.#settlePendingHeals(key, 'turn-aborted');
          return;
        }
        case 'system/message': {
          // C35③ 兼容：system 形态的自愈节点也认（主路径是 user/message）。
          this.#matchPendingHeal(session, event);
          return;
        }
        case 'request/context': {
          // 0.2.1：路由窗口来源（DEC-20261025-66）。不带 contextWindow = 显式移除。
          this.#observeWindow(session, event);
          return;
        }
        case 'tool/call': {
          const callId = event?.data?.callId;
          const toolName = event?.data?.name;
          if (typeof callId === 'string' && callId !== '' && typeof toolName === 'string' && toolName !== '') {
            this.#toolNames.set(callId, toolName);
          }
          return;
        }
        case 'compaction/prune': {
          this.#observePrune(session, event);
          return;
        }
        case 'assistant/message': {
          this.#recordUsage(session, event);
          this.#captureCostAfter(session, event);
          return;
        }
        case 'compaction/start': {
          if (id === null) return;
          // M1.2：上一周期还没等到 after usage 就开了新周期 → 用 null + none 先落盘。
          const sessionKey = this.#sessionKey(session);
          const pendingCost = sessionKey === null ? undefined : this.#pendingCosts.get(sessionKey);
          if (pendingCost !== undefined) {
            this.#pendingCosts.delete(sessionKey);
            pendingCost.state.cost.tokensAfter = null;
            pendingCost.state.cost.tokensAfterSource = 'none';
            pendingCost.state.cost.tokensAfterParts = null;
            this.#writeCost(pendingCost.state, pendingCost.session);
          }
          this.#stats.starts += 1;
          if (this.#readOnly) void this.#refreshReadOnly();
          if (this.#adapter.kind === 'none' || this.#adapter.kind === 'unknown') {
            // 加载顺序可能在 compaction 行之前：事务真正发生时再探测一次。
            const detected = this.#detect();
            if (detected.kind !== 'none') {
              this.#adapter = runSelfCheck({
                adapter: detected,
                eventApi: typeof this.#ctx?.on === 'function',
                matrix: this.#matrix,
              });
              this.#applySelection(selectMode({
                adapter: this.#adapter,
                eventApi: typeof this.#ctx?.on === 'function',
                enabled: this.#enabled,
              }));
            }
          }
          const cycleKey = this.#cycleKey(session, id);
          if (this.#completedCycles.has(cycleKey)) {
            this.#auditEvent('duplicate-cycle-start', {
              sessionId: session?.id ?? null,
              compactionId: id,
            });
            return;
          }
          if (this.#pending.has(cycleKey)) {
            this.#auditEvent('duplicate-cycle-start', {
              sessionId: session?.id ?? null,
              compactionId: id,
            });
            return;
          }
          // T6：同一会话上一周期还没 end 就来了新 start → 事件流中断；显式留痕后继续新周期。
          const sessionId = session?.id ?? null;
          if (sessionId !== null) {
            for (const [pendingId, pendingState] of [...this.#pending]) {
              if (pendingId === cycleKey || pendingState.sessionId !== sessionId) continue;
              this.#pending.delete(pendingId);
              this.#stats.interruptedCycles += 1;
              this.#auditEvent('cycle-interrupted', {
                sessionId,
                compactionId: pendingState.compactionId ?? pendingId,
                reason: 'new-cycle-start-without-end',
              });
              this.#logger?.warn?.(
                `[context-governance] compaction cycle ${pendingState.compactionId ?? pendingId} interrupted by ${id} ` +
                '(no compaction/end observed); its protection journal was already written',
              );
            }
          }
          const early = this.#takeEarlyForSession(session, 'start', event.data?.sourceCommandId ?? null);
          const state = {
            compactionId: id,
            sessionId: session?.id ?? null,
            subagent: early === null ? null : (early.ephemeral === true || early.subagent === true),
            snapshot: early === null ? snapshotProtection(session) : early.snapshot,
            startSeq: event.seq ?? null,
            manual: event.data?.sourceCommandId != null,
            summaryEvent: null,
            summaryText: '',
            summaryReadable: null,
            checkpointSeq: null,
            lateSnapshot: false,
            entries: [],
            protectionMeta: [],
            evidenceIds: [],
            evidenceKinds: [],
            protectionWrite: 'not-attempted',
            protectionCycleKey: null,
            report: null,
            prunes: [],
            cost: this.#newCost(event.data?.sourceCommandId != null ? 'manual' : 'auto', session),
          };
          this.#pending.set(cycleKey, state);
          // C36③ + 裁定 3：每个压缩 cycle 首次解析写一条 policy-resolved（带 source/at）。
          if (this.#resolvePolicy !== null && !this.#policyResolvedSeen.has(cycleKey)) {
            this.#policyResolvedSeen.add(cycleKey);
            if (this.#policyResolvedSeen.size > 500) {
              const first = this.#policyResolvedSeen.values().next().value;
              if (first !== undefined) this.#policyResolvedSeen.delete(first);
            }
            try {
              const resolved = this.#resolvePolicy(session);
              if (resolved !== null && resolved !== undefined) {
                this.#auditEvent('policy-resolved', {
                  sessionId: state.sessionId ?? null,
                  compactionId: id,
                  at: resolved.values?.['compact.at'] ?? null,
                  source: resolved.sources?.['compact.at'] ?? 'builtin',
                });
              }
            } catch {
              /* 策略解析失败不影响压缩 */
            }
          }
          this.#attachPrunesToState(state, session);
          if (early === null) {
            this.#protectBeforeSummary(session, state, id);
          } else if (early.ephemeral === true) {
            // 纳管子会话的早压：复用同一时点快照走原 verifyProtection，但不落任何持久证据。
            state.protectionWrite = 'subagent-not-persisted';
            state.evidenceKinds = [...early.kinds];
            // 仅用于 early-wiring 对上本次报告（关联 nonce）；不是持久证据，也不授 coverage。
            state.protectionCycleKey = early.cycleKey;
            early.bound = true;
          } else {
            // 本次 start 已按 sourceCommandId 核对过早压草稿；转正前不授 coverage。
            state.protectionWrite = 'pending';
            state.evidenceKinds = [...early.kinds];
            state.protectionCycleKey = early.cycleKey;
            state.subagent = false;
            early.bound = true;
            const pending = this.#protectionEvidence.bindDraft({
                sessionId: state.sessionId ?? '',
                draftId: early.cycleKey,
                compactionId: id,
                kinds: early.kinds,
              }).then((result) => {
                if (state.reported === true) return;
                if (result.ok !== true || result.bound !== true) {
                  this.#evidenceWriteFailed(state, id, result, 'bind');
                  return;
                }
                state.protectionWrite = 'ok';
                state.evidenceIds = result.materializedIds;
                state.evidenceKinds = result.entries.map((entry) => entry.kind);
                state.evidenceWrittenAt = Date.now();
                state.protectionCycleKey = early.cycleKey;
                this.#auditEvent('protection-write', {
                  sessionId: state.sessionId,
                  compactionId: id,
                  cycle: early.cycleKey,
                  manual: state.manual === true,
                  count: result.entries.length,
                  ids: result.materializedIds,
                  kinds: state.evidenceKinds,
                  phase: 'early-bind',
                  source: 'protection-evidence',
                });
              }).catch((error) => {
                this.#evidenceWriteFailed(state, id, { errno: error?.code, code: 'EVIDENCE_BIND_FAILED' }, 'bind');
              }).finally(() => {
                this.#evidencePrewrites.delete(pending);
              });
            this.#evidencePrewrites.add(pending);
          }
          return;
        }
        case 'compaction/summary': {
          if (id === null) return;
          this.#stats.summaries += 1;
          let state = this.#pending.get(this.#cycleKey(session, id));
          let early = null;
          if (state === undefined) {
            early = this.#takeEarlyForSession(session, 'summary');
            // start 事件缺口即真绑定窗口已过。#takeEarlyForSession 已退役未关联草稿；
            // 不能凭 summary 的随机 cycle 号或旧预写授予，只保留迟到观测/报告。
            state = {
                compactionId: id,
                sessionId: session?.id ?? null,
                subagent: null,
                snapshot: snapshotProtection(session),
                startSeq: null,
                manual: null,
                summaryEvent: null,
                summaryText: '',
                summaryReadable: null,
                checkpointSeq: null,
                lateSnapshot: true,
                entries: [],
                protectionMeta: [],
                protectionWrite: 'late-start',
                protectionCycleKey: null,
                evidenceIds: [],
                evidenceKinds: [],
                report: null,
                prunes: [],
                cost: this.#newCost(event.data?.sourceCommandId != null ? 'manual' : 'auto', session),
              };
            this.#pending.set(this.#cycleKey(session, id), state);
            this.#attachPrunesToState(state, session);
            this.#stats.lateSnapshots += 1;
            this.#auditEvent('protection-write-skipped', {
              sessionId: state.sessionId,
              compactionId: id,
              reason: 'compaction-start-not-observed',
              source: 'protection-evidence',
            });
          }
          state.summaryEvent = event;
          const text = summaryTextOf(event);
          state.summaryText = text;
          state.summaryReadable = text.trim() !== '';
          // T8-2：成本字段取自压缩事件（usage/shadowedTokenCount/provider/model）。
          const usage = event?.data?.usage;
          const usageKeys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'];
          const hasUsage = usage !== null && typeof usage === 'object' && !Array.isArray(usage)
            && usageKeys.some((key) => Number.isFinite(usage[key]));
          if (hasUsage) state.cost.backendUsage = usage; // 空对象/无有效数值 → 保持 null + unknown
          state.cost.tokensSummary = Number.isFinite(usage?.outputTokens) ? usage.outputTokens : null;
          state.cost.tokensShadowed = Number.isFinite(event?.data?.shadowedTokenCount)
            ? event.data.shadowedTokenCount
            : state.cost.tokensShadowed;
          const modelParts = [event?.data?.provider, event?.data?.model].filter((part) => typeof part === 'string' && part !== '');
          state.cost.model = modelParts.length > 0 ? modelParts.join('/') : null;
          this.#adapter = applySummaryObservation(this.#adapter, text);
          // 0.1.15：事件形态推断只用于展示/归因（inferred），不参与任何行为分支。
          const observedStyle = this.#adapter.summary.style;
          if (observedStyle === 'five-section' || observedStyle === 'free-form') this.#observedStyles.add(observedStyle);
          const previousInference = this.#adapter.inference?.label ?? null;
          this.#adapter = withInference(this.#adapter, [...this.#observedStyles]);
          if (this.#adapter.inference.label !== previousInference) {
            this.#auditEvent('adapter-inferred', {
              sessionId: this.#sessionKey(session),
              adapter: this.#adapter.inference.label,
              inferred: this.#adapter.inference.inferred,
              kinds: this.#adapter.inference.styles,
              reason: 'summary-shape',
            });
          }
          this.#adapter = runSelfCheck({
            adapter: this.#adapter,
            eventApi: typeof this.#ctx?.on === 'function',
            matrix: this.#matrix,
          });
          this.#applySelection(selectMode({
            adapter: this.#adapter,
            eventApi: typeof this.#ctx?.on === 'function',
            enabled: this.#enabled,
            summaryReadability: this.#adapter.summary.readability,
          }));
          return;
        }
        case 'user/message': {
          // C35③ 主路径：宿主下个 pre-step 重发 baseline/目录（user/message + kind）。
          // 与 compact-checkpoint 归属同一事件类型：必须先做自愈匹配，再走 checkpoint 记账，不得提前 return。
          this.#matchPendingHeal(session, event);
          if (sourceKindOf(event) !== 'compact-checkpoint') return;
          const compactionId = event?.data?.source?.compactionId ?? null;
          const state = compactionId === null ? undefined : this.#pending.get(this.#cycleKey(session, compactionId));
          if (state !== undefined) state.checkpointSeq = event.seq ?? null;
          return;
        }
        case 'compaction/end': {
          if (id === null) return;
          // rc.2：宿主自己中止（如 compaction-basic 的 shrink 检查抛错）时，
          // `compaction/end` 带 `error`（宿主声明 `error?: string`）。这不是治理的压缩，
          // 不核对、不写 loss、不写 failed warn/诊断行；只记 skipped 报告，pending 直接丢弃。
          const hostError = typeof event?.data?.error === 'string' ? event.data.error.trim() : '';
          if (hostError !== '') {
            this.#stats.aborted += 1;
            const abortedState = this.#pending.get(this.#cycleKey(session, id));
            this.#pending.delete(this.#cycleKey(session, id));
            const abortedEarly = this.#takeEarlyForSession(session, 'aborted');
            if (abortedState?.protectionWrite === 'ok' || abortedState?.protectionWrite === 'pending') {
              const retiring = Promise.resolve(this.#protectionEvidence?.retire({
                sessionId: abortedState.sessionId, compactionId: id,
              })).then((retired) => {
                if (retired?.ok !== true) this.#auditEvent('protection-evidence-retire-failed', {
                  sessionId: abortedState.sessionId, compactionId: id, phase: 'host-compaction-error',
                  source: 'protection-evidence', code: String(retired?.code ?? 'RETIRE_FAILED').slice(0, 80),
                });
              }).catch(() => this.#auditEvent('protection-evidence-retire-failed', {
                sessionId: abortedState.sessionId, compactionId: id, phase: 'host-compaction-error',
                source: 'protection-evidence', code: 'RETIRE_FAILED',
              })).finally(() => this.#evidencePrewrites.delete(retiring));
              this.#evidencePrewrites.add(retiring);
            }
            this.#record({
              compactionId: id,
              adapterKind: this.#adapter.kind,
              finishedAt: this.#now().toISOString(),
              ok: true,
              degraded: false,
              skipped: true,
              reason: 'host-compaction-error',
              checks: [],
              failures: [],
            }, null);
            this.#logger?.info?.(
              `[context-governance] compaction aborted by host (compactionId=${id}): ` +
              `${hostError.slice(0, 160)}; protection checks skipped`,
            );
            return;
          }
          this.#stats.ends += 1;
          let state = this.#pending.get(this.#cycleKey(session, id));
          let early = null;
          if (state === undefined) {
            early = this.#takeEarlyForSession(session, 'end');
            if (early !== null) {
              // 预写已退役（不能补授）；仍按迟到挂载做一次无覆盖的安全校验与披露。
              state = {
                compactionId: id,
                sessionId: session?.id ?? null,
                subagent: null,
                snapshot: snapshotProtection(session),
                startSeq: null,
                manual: event.data?.sourceCommandId != null,
                summaryEvent: null,
                summaryText: '',
                summaryReadable: null,
                checkpointSeq: null,
                lateSnapshot: true,
                entries: [],
                protectionMeta: [],
                evidenceIds: [],
                evidenceKinds: [],
                protectionWrite: 'late-start',
                protectionCycleKey: null,
                report: null,
                prunes: [],
                cost: this.#newCost(event.data?.sourceCommandId != null ? 'manual' : 'auto', session),
              };
              this.#pending.set(this.#cycleKey(session, id), state);
              this.#attachPrunesToState(state, session);
            }
          }
          if (state === undefined) {
            this.#stats.skipped += 1;
            this.#record({
              compactionId: id,
              adapterKind: this.#adapter.kind,
              finishedAt: this.#now().toISOString(),
              ok: true,
              degraded: false,
              skipped: true,
              reason: 'compaction/start was not observed (plugin mounted mid-transaction)',
              checks: [],
              failures: [],
            }, null);
            return;
          }
          if (state.finalized === true) return;
          state.finalized = true;
          this.#pending.delete(this.#cycleKey(session, id));
          // 宿主在 compaction/end 发布期仍会拒绝同步 session.append；1.1.2 已无任何自动回注/重建 append，
          // 校验与报告就绪仍在 end 发布后的首个 microtask 收尾（不阻塞宿主发布）。
          queueMicrotask(async () => {
            try {
          const postSurfaceBeforeClassify = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : null;
          // 1.1.2：只做纯分类委托，不重建原话、不 append 任何消息。
          const { delegated: delegatedRules } = collectDelegatedSelfHealRules(state.snapshot, {
            shadowedSeqs: shadowedSeqsOf(state.summaryEvent, state.snapshot),
            postSurfaceNodes: postSurfaceBeforeClassify,
          });
          // FR-010：pending 在 end 收尾 microtask 立即登记（不等物化/校验完成），边界用原始 end seq。
          for (const item of delegatedRules) {
            if (item.kind !== 'agent-instructions' && item.kind !== 'skill-catalog') continue;
            this.#registerPendingHeal(session, {
              compactionId: id,
              kind: item.kind,
              cycle: state.protectionCycleKey ?? null,
              manual: state.manual === true,
              // G5：缺 seq 表示边界未知（null），不能用 -1 命中历史 turn。
              endSeq: typeof event?.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null,
            });
          }
          // 1.1.2 不再重建 latest-user 后，latest-user-message 的既有 materialized 覆盖判据
          // 依赖本周期保护物化已完成；等异步物化落定再 verify（不改 verifyProtection/protectionCoverage 判据）。
          await this.flush();
          const postSurfaceNodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : null;
          // R-03：coverage 只从本周期实际 identity 的持久已提交证据读取。不认内存 IDs、
          // 不回落旧保护条/普通记忆/摘要、不借其它周期，也不自行重判三项谓词。
          let coverageRead = null;
          if (state.protectionWrite === 'ok' && this.#protectionEvidence !== null
            && typeof state.sessionId === 'string' && state.sessionId !== '' && state.subagent !== true) {
            try {
              coverageRead = await this.#protectionEvidence.coverageFor({
                sessionId: state.sessionId, compactionId: id,
              });
            } catch {
              coverageRead = { ok: false, code: 'COVERAGE_READ_FAILED' };
            }
            if (coverageRead.ok !== true) {
              // 写成功不等于读验时仍获授权：过期/退役/损坏/读失败后，report 的当前保护
              // 回显不得继续留着先前的三枚 ID（历史写入事实仍由 protection-write 审计保留）。
              state.evidenceIds = [];
              state.evidenceKinds = [];
              state.protectionUnavailable = true;
              state.protectionUnavailableReason = `evidence-coverage-unavailable:${String(coverageRead.code ?? 'READ_FAILED').slice(0, 60)}`;
              this.#degradeProtection('protection-evidence-coverage-unavailable');
              this.#auditEvent('protection-evidence-coverage-unavailable', {
                sessionId: state.sessionId, compactionId: id, source: 'protection-evidence',
                code: String(coverageRead.code ?? 'READ_FAILED').slice(0, 80),
                reason: 'committed evidence could not be read or validated; coverage withheld',
              });
              this.#logger?.warn?.(
                `[context-governance] protection evidence coverage unavailable (compactionId=${id}): ` +
                `${String(coverageRead.code ?? 'READ_FAILED').slice(0, 80)}; failing closed`,
              );
            }
          }
          const coverageEntriesForReport = coverageRead?.ok === true && Array.isArray(coverageRead.coverage?.entries)
            ? coverageRead.coverage.entries.map((entry) => ({
              id: entry.id, kind: entry.kind, deduped: entry.deduped === true, source: 'protection-evidence',
            }))
            : [];
          const materializedIdsForReport = coverageRead?.ok === true && Array.isArray(coverageRead.coverage?.materializedIds)
            ? [...coverageRead.coverage.materializedIds]
            : [];
          const report = verifyProtection({
            snapshot: state.snapshot,
            summaryEvent: state.summaryEvent,
            checkpointSeq: state.checkpointSeq,
            postSurfaceNodes,
            // R-03：同一原谓词消费已校验的专用安全证据，不叫 materialized 记忆。
            protectionCoverage: {
              entries: coverageEntriesForReport,
              materializedIds: materializedIdsForReport,
            },
            adapterKind: this.#adapter.kind,
            manual: state.manual ?? null,
            // 用户 A：指令/目录由宿主 pre-step 自愈，插件不重建、不计 rule-injection 失败。
            delegateRuleInjection: true,
          });
          // BUG-2026-12-26-01: 只把原谓词本次实际由 coverage 改判的 checks 算作 consumed；
          // 摘要自身已 pass 的项不会进入 coveredByProtection，也不得列入报告/loss 统计。
          const coveredChecks = Array.isArray(report.checks)
            ? report.checks.filter((item) => typeof item.coveredByProtection === 'string')
            : [];
          const coveredIdsForReport = coveredChecks.map((item) => String(item.coveredByProtection));
          state.reported = true;
          state.report = this.#record(report, state, coveredIdsForReport);
          // C34 作废后的口径：摘要未覆盖但已由保护条目覆盖的类别 → 不判 unacceptable，
          // 但**保留一行可见审计**（不静默），便于回溯"哪类按现判据由 materialized 保护记录覆盖"（G3：不表上下文无损）。
          if (coveredChecks.length > 0) {
            this.#auditEvent('protection-covered', {
              sessionId: state.sessionId,
              compactionId: id,
              manual: state.manual === true,
              count: coveredChecks.length,
              names: coveredChecks.map((item) => String(item.name)),
              ids: coveredIdsForReport,
              reason: coverageEntriesForReport.some((entry) => entry.source === 'protection-evidence')
                ? 'evidence-coverage'
                : 'summary-paraphrase',
            });
          }
          // 保护校验中有“明确原因”的 skip（如 batch 只有关键字、没有数字比例）要留痕，便于回溯改判。
          const explainedSkips = report.checks.filter(
            (item) => item.status === 'skip' && typeof item.reason === 'string' && item.reason !== '',
          );
          if (explainedSkips.length > 0) {
            this.#auditEvent('protection-skip', {
              sessionId: state.sessionId,
              compactionId: id,
              manual: state.manual,
              count: explainedSkips.length,
              reason: explainedSkips[0].reason,
              names: explainedSkips.map((item) => item.name),
            });
          }
          // C34 死代码已删：system 规则不再重建；未承接的保护失败即时 unacceptable。
          const immediateFailures = [];
          for (const failure of report.failures) {
            if (!['latest-user-message', 'batch-list', 'rollback-point', 'rule-injection'].includes(failure.name)) continue;
            if (failure.name === 'rule-injection' && Array.isArray(failure.seqs)) {
              if (failure.seqs.length > 0) immediateFailures.push({ name: failure.name, lossClass: 'user-rule-loss' });
            } else if (failure.name !== 'rule-injection') {
              immediateFailures.push({ name: failure.name, lossClass: 'b-class-loss' });
            }
          }
          if (immediateFailures.length > 0) {
            const manual = state.manual === true;
            this.#auditEvent('compaction-loss', {
              sessionId: state.sessionId,
              compactionId: id,
              ...(state.protectionUnavailable === true ? { protection: 'unavailable' } : {}),
              manual,
              trigger: manual ? 'manual' : 'auto',
              ...(state.manual === null ? { reason: 'late-mount' } : {}),
              failures: [...new Set(immediateFailures.map((item) => item.name))],
              // compaction-loss.entries（压缩结束且有本周期报告的 loss）：与 report.protectedEntries 同义的
              // “本周期被证据实际改判保护数量”，非可用 coverage 数或历史写入数；自然 pass 时为 0，不等于无可用证据/未保护。
              entries: state.report?.protectedEntries?.length ?? 0,
              lossClass: immediateFailures.some((item) => item.lossClass === 'b-class-loss') ? 'b-class-loss' : 'user-rule-loss',
              disposition: 'unacceptable',
              dispositionRule: 'v1',
              auditVersion: 'loss-v1.0',
            });
          }
          // pending 期间不计入“已保护/已通过”：报告显式标 pending，acceptedSeqs 为空。
          const completedKey = this.#cycleKeyOf(state.sessionId ?? null, id);
          this.#completedCycles.add(completedKey);
          this.#completedOrder.push(completedKey);
          while (this.#completedOrder.length > 200) {
            this.#completedCycles.delete(this.#completedOrder.shift());
          }
          if (state.cost !== undefined) {
            state.cost.occurredAt = Number.isFinite(event?.time)
              ? new Date(event.time).toISOString()
              : this.#now().toISOString();
          }
          if (state.subagent === true) {
            // P3 G8：子会话从不落持久保护证据，无需物化或清理旧 journal。
            this.#auditEvent('protection-write-skipped', {
              sessionId: state.sessionId,
              compactionId: id,
              phase: 'subagent-cycle-end',
              reason: 'subagent-not-persisted',
              source: 'protection-evidence',
            });
          }
          // T8-2/M1.2：收尾 microtask 写成本记录（同一周期一条）。
          // tokenMeter 可用 → 立即写；不可用 → 等 compaction/end 后第一条
          // assistant/message 的 usage 补齐 tokensAfter；等不到则由 stop/新周期冲刷为 null + none。
          const sessionKey = this.#sessionKey(session);
          queueMicrotask(() => {
            try {
              const afterTokens = this.#measureTokens(session);
              if (afterTokens !== null) {
                state.cost.tokensAfter = afterTokens;
                state.cost.tokensAfterSource = 'tokenMeter';
                state.cost.tokensAfterParts = null;
                this.#writeCost(state, session);
              } else if (sessionKey === null) {
                state.cost.tokensAfterSource = 'none';
                this.#writeCost(state, session);
              } else {
                this.#pendingCosts.set(sessionKey, { state, session });
              }
            } catch (error) {
              this.#logger?.warn?.(`[context-governance] cost audit failed: ${String(error?.message ?? error)}`);
            }
          });
          // S1：报告已在 #record 完整生成；不再等任何回注 microtask，直接就绪通知 early 等待者。
          this.#publishReportReady(state);
            } catch (error) {
              this.#stats.observerErrors += 1;
              this.#logger?.warn?.(`[context-governance] compaction finalize error: ${String(error?.message ?? error)}`);
            }
          });
          return;
        }
        case 'turn/end': {
          // 到回合边界仍没有对应 compaction → 这些 prune 只进会话累计。
          this.#flushUnassignedOutside(session);
          return;
        }
        default:
      }
    } catch (error) {
      this.#stats.observerErrors += 1;
      this.#logger?.warn?.(`[context-governance] compaction observer error: ${String(error?.message ?? error)}`);
    }
  }
}
