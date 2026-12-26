/**
 * 摘要检查点记忆核心存储（REQ-20261225-01 / FR-05, FR-09～FR-17, FR-24～FR-32, R-04/R-05）。
 *
 * 设计要点（详见本目录 README 式注释与回执）：
 * - 每会话一个 canonical state 文件：`<rootDir>/sessions/<sha256(完整sessionId)>/state.json`
 *   `{ version, sessionId, generation, live[], tombstones[] }`
 * - 每条 live：`{ id, type:'摘要', title:'摘要', status:'active', cycle, hostTime, blocks, text }`
 *   - `blocks`：调用者传入的有序 ContentBlock[] 的无损 JSON 原样载体（权威原文）。
 *   - `text`：只取 type==='text' 的块按原顺序、默认空分隔、保留空白拼接的可见文本投影
 *     （与安装版 dsh-llm extractTextContent(content) 默认语义一致）；用于 mem_query 文字搜索与 ids 展示。
 *   - 未知非 text 块原样留在 `blocks`，不丢失。
 *   - `title` 固定 `'摘要'`，不承载正文。
 *   - `id` 为随机 UUID（非正文派生）。
 *   - `hostTime` 为调用者传入的宿主 compaction/summary 事件 time（ms），本域不用本机时间替代。
 * - tombstone 仅 `{ cycle, status:'deleted' }`，无正文/片段/hash/长度/时间；不计 N、不可查询。
 * - 每会话独立保留设置：`retention.json` `{ version, sessionId, T?, N? }`（缺失字段=未显式设置，
 *   有效默认 T='30' 天 / N='100' 条）。全部为规范十进制正整数字符串，全程 BigInt 比较。
 * - 提交：同目录 temp → write → fsync(temp) → close → rename → 回读逐字节核对 → 尝试目录 fsync；
 *   无 .bak、无旧代副本；temp 从不被读取为记录，成功/失败后清理。
 * - 失败分类：success / already(existing|deleted) / uncommitted-failed / ambiguous / failure / invalid。
 *   写后错误先回读 canonical 对账：旧代无该 cycle=明确未提交；新代有=已提交；否则 ambiguous 且不再写。
 * - 读侧损坏/unreadable 一律 fail-closed，不默认为空覆盖；不返回可能过期/已删的正文。
 * - 并发：同进程每会话 FIFO 队列 + Windows 命名管道跨进程锁（OS 在进程死亡时释放）。
 * - 本域不写审计、不接 UI、不改普通 MemoryStore；审计与入口接线由上层负责。
 */

import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { commitFileAtomic, nodeIo, sweepTemps } from './atomic.js';
import { acquireSummaryLock, summaryLockScope, withInProcessQueue } from './lock.js';
import { canonicalRootInfo } from './paths.js';
import {
  DEFAULT_RETENTION_N,
  DEFAULT_RETENTION_T,
  RETENTION_FILE_NAME,
  STATE_FILE_NAME,
  SUMMARY_RETENTION_VERSION,
  SUMMARY_STATE_VERSION,
  SUMMARY_STATUS,
  SUMMARY_TITLE,
  SUMMARY_TYPE,
} from './constants.js';
import { effectiveRetention, isRetentionDecimal, planPrune } from './retention.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 由完整 sessionId 派生会话私有目录名（不可逆，不暴露会话 ID 文本）。 */
export function summarySessionDir(rootDir, sessionId) {
  const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex');
  return path.join(path.resolve(rootDir), 'sessions', digest);
}

/**
 * 可见文本投影（与安装版 dsh-llm extractTextContent(content) 默认参数一致）：
 * 只取 type==='text' 且 text 为字符串的块，按原顺序用空分隔拼接，不 trim、不过滤。
 */
export function visibleTextOf(blocks) {
  let out = '';
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') out += block.text;
  }
  return out;
}

/**
 * 上层接线辅助：把官方 `data.summary` 归一成 blocks。
 * - 数组 → 原样（不 clone、不改写）；
 * - 字符串 → `[{ type:'text', text }]`（只适用于调用方确认来源本就是字符串的兼容路径）；
 * - 其他 → null（调用方不得落记录）。
 */
export function summaryBlocksOf(summary) {
  if (Array.isArray(summary)) return summary;
  if (typeof summary === 'string') return [{ type: 'text', text: summary }];
  return null;
}

function normalizeBlocks(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  for (const block of input) {
    if (!isPlainObject(block) || typeof block.type !== 'string') return null;
    if (block.type === 'text' && typeof block.text !== 'string') return null;
  }
  if (!isJsonExact(input)) return null;
  let serialized;
  try {
    serialized = JSON.stringify(input);
  } catch {
    return null;
  }
  if (typeof serialized !== 'string') return null;
  let roundTrip;
  try {
    roundTrip = JSON.parse(serialized);
  } catch {
    return null;
  }
  // 只接受 JSON 无损承载的结构：undefined/函数/symbol/NaN/Infinity 等会被 JSON 丢改的输入拒绝。
  if (JSON.stringify(roundTrip) !== serialized) return null;
  return roundTrip;
}

/**
 * 仅接受可被 JSON 无损承载的值：null/boolean/有限 number（拒绝 -0、NaN、Infinity）/
 * string/数组/普通对象。undefined、函数、symbol、bigint、Date 等非普通对象一律拒绝，
 * 防止 JSON.stringify 静默丢字段或调用 toJSON。
 */
function isJsonExact(value, seen = new Set()) {
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return true;
  if (kind === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (kind !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let ok = true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value) || !isJsonExact(value[i], seen)) { ok = false; break; }
    }
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      ok = false;
    } else {
      for (const key of Object.keys(value)) {
        if (!isJsonExact(value[key], seen)) { ok = false; break; }
      }
    }
  }
  seen.delete(value);
  return ok;
}

function entryMeta(entry) {
  return {
    id: entry.id,
    type: entry.type,
    title: entry.title,
    status: entry.status,
    cycle: entry.cycle,
    hostTime: entry.hostTime,
  };
}

function removedMeta(removed) {
  return removed.map(({ entry, reason }) => ({
    id: entry.id,
    cycle: entry.cycle,
    hostTime: entry.hostTime,
    reason,
  }));
}

function validateState(raw, sessionId) {
  if (!isPlainObject(raw)) return 'state-not-object';
  if (raw.version !== SUMMARY_STATE_VERSION) return 'state-version';
  if (raw.sessionId !== sessionId) return 'state-session-mismatch';
  if (!Number.isSafeInteger(raw.generation) || raw.generation < 0) return 'state-generation';
  if (!Array.isArray(raw.live) || !Array.isArray(raw.tombstones)) return 'state-shape';
  const ids = new Set();
  const cycles = new Set();
  for (const entry of raw.live) {
    if (!isPlainObject(entry)) return 'live-entry-shape';
    if (typeof entry.id !== 'string' || entry.id.length === 0 || ids.has(entry.id)) return 'live-entry-id';
    if (typeof entry.cycle !== 'string' || entry.cycle.length === 0 || cycles.has(entry.cycle)) return 'live-entry-cycle';
    if (!Number.isSafeInteger(entry.hostTime)) return 'live-entry-hostTime';
    if (entry.type !== SUMMARY_TYPE || entry.title !== SUMMARY_TITLE || entry.status !== SUMMARY_STATUS) return 'live-entry-fixed-fields';
    if (!Array.isArray(entry.blocks) || entry.blocks.length === 0) return 'live-entry-blocks';
    for (const block of entry.blocks) {
      if (!isPlainObject(block) || typeof block.type !== 'string') return 'live-entry-blocks';
      if (block.type === 'text' && typeof block.text !== 'string') return 'live-entry-blocks';
    }
    if (typeof entry.text !== 'string') return 'live-entry-text';
    if (entry.text !== visibleTextOf(entry.blocks)) return 'live-entry-projection';
    ids.add(entry.id);
    cycles.add(entry.cycle);
  }
  const deadCycles = new Set();
  for (const tomb of raw.tombstones) {
    if (!isPlainObject(tomb)) return 'tombstone-shape';
    if (Object.keys(tomb).some((key) => key !== 'cycle' && key !== 'status')) return 'tombstone-extra-field';
    if (typeof tomb.cycle !== 'string' || tomb.cycle.length === 0 || deadCycles.has(tomb.cycle)) return 'tombstone-cycle';
    if (tomb.status !== 'deleted') return 'tombstone-status';
    if (cycles.has(tomb.cycle)) return 'live-tombstone-overlap';
    deadCycles.add(tomb.cycle);
  }
  return null;
}

function validateRetentionRecord(raw, sessionId) {
  if (!isPlainObject(raw)) return 'retention-not-object';
  if (raw.version !== SUMMARY_RETENTION_VERSION) return 'retention-version';
  if (raw.sessionId !== sessionId) return 'retention-session-mismatch';
  for (const key of Object.keys(raw)) {
    if (key !== 'version' && key !== 'sessionId' && key !== 'T' && key !== 'N') return 'retention-extra-field';
  }
  if ('T' in raw && !isRetentionDecimal(raw.T)) return 'retention-invalid-T';
  if ('N' in raw && !isRetentionDecimal(raw.N)) return 'retention-invalid-N';
  return null;
}

function normalizeRetentionRecord(raw, sessionId) {
  const record = { version: SUMMARY_RETENTION_VERSION, sessionId };
  if (raw !== null && raw !== undefined) {
    if ('T' in raw) record.T = raw.T;
    if ('N' in raw) record.N = raw.N;
  }
  return record;
}

/**
 * 创建摘要核心存储实例。
 *
 * @param {{
 *   rootDir: string,
 *   clock?: () => number,          // 仅用于“当前时间”判到期；hostTime 永远由调用者传入
 *   io?: object,                    // 与 nodeIo 同形，可注入 fs 故障
 *   lockTimeoutMs?: number,
 *   acquireLock?: typeof acquireSummaryLock,
 * }} options
 */
export function createSummaryStore({
  rootDir,
  clock = Date.now,
  io = nodeIo,
  lockTimeoutMs = 20000,
  acquireLock = acquireSummaryLock,
} = {}) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) throw new TypeError('createSummaryStore: rootDir required');
  if (typeof clock !== 'function') throw new TypeError('createSummaryStore: clock must be function');
  // 构造时把相对 rootDir 固定成绝对路径（当时 cwd 解析一次）；之后每次操作只对这个
  // 稳定输入重新 realpath（仍跟踪 junction 等别名），不再按调用时的 cwd 重新解析。
  const root = path.resolve(rootDir);

  /**
   * 真实根（junction 别名归一到同一身份）。每次操作重新解析：root 可能刚被创建、
   * 被换成 junction 或指向别处，不缓存过期身份。
   */
  async function canonical() {
    try {
      return await canonicalRootInfo(root, io);
    } catch (error) {
      return { ok: false, reason: 'root-canonicalize-failed', code: error?.code ?? 'UNKNOWN' };
    }
  }

  async function readState(sessionId, dir) {
    let text;
    try {
      text = await io.readFile(path.join(dir, STATE_FILE_NAME), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'unreadable', code: error?.code ?? 'UNKNOWN' };
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: 'corrupt', reason: 'invalid-json' };
    }
    const problem = validateState(raw, sessionId);
    if (problem !== null) return { kind: 'corrupt', reason: problem };
    return { kind: 'ok', state: raw };
  }

  async function readRetention(sessionId, dir) {
    let text;
    try {
      text = await io.readFile(path.join(dir, RETENTION_FILE_NAME), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ok: true, record: null, effective: effectiveRetention(null) };
      }
      return { ok: false, reason: 'retention-unreadable', code: error?.code ?? 'UNKNOWN' };
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'retention-corrupt', detail: 'invalid-json' };
    }
    const problem = validateRetentionRecord(raw, sessionId);
    if (problem !== null) return { ok: false, reason: 'retention-corrupt', detail: problem };
    const record = normalizeRetentionRecord(raw, sessionId);
    return { ok: true, record, effective: effectiveRetention(record) };
  }

  function classifyObserved(observed, prev, next) {
    const nextText = JSON.stringify(next);
    if (observed.kind === 'ok' && JSON.stringify(observed.state) === nextText) return 'committed';
    if (observed.kind === 'ok') {
      if (prev !== null && JSON.stringify(observed.state) === JSON.stringify(prev)) return 'uncommitted';
      return 'ambiguous';
    }
    if (observed.kind === 'missing' && prev === null) return 'uncommitted';
    return 'ambiguous';
  }

  async function commitState(sessionId, dir, prev, next) {
    const data = JSON.stringify(next);
    const outcome = await commitFileAtomic(path.join(dir, STATE_FILE_NAME), data, io);
    if (outcome.ok === true) {
      return {
        outcome: 'committed',
        directorySync: outcome.directorySync,
        ...(outcome.directorySyncCode === undefined ? {} : { directorySyncCode: outcome.directorySyncCode }),
        ...atomicTempFields(outcome),
      };
    }
    const observed = await readState(sessionId, dir);
    // 无论错误来自 rename 还是写后核对，都以“重读 canonical 的实际代”为唯一判据：
    // 新代 == next → 已提交；旧代（或首建时仍缺失）== prev → 明确未提交；其他 → ambiguous。
    const verdict = classifyObserved(observed, prev, next);
    if (verdict === 'committed') {
      return { outcome: 'committed', recovered: true, errorPhase: outcome.phase, directorySync: 'unknown', ...atomicTempFields(outcome) };
    }
    return {
      outcome: verdict,
      errorPhase: outcome.phase,
      ...(outcome.code === undefined ? {} : { errorCode: outcome.code }),
      ...(outcome.reason === undefined ? {} : { errorReason: outcome.reason }),
      observed: observed.kind,
      ...atomicTempFields(outcome),
    };
  }

  async function commitRetention(sessionId, dir, prevRecord, nextRecord) {
    const data = JSON.stringify(nextRecord);
    const outcome = await commitFileAtomic(path.join(dir, RETENTION_FILE_NAME), data, io);
    if (outcome.ok === true) return { outcome: 'committed', ...atomicTempFields(outcome) };
    const observed = await readRetention(sessionId, dir);
    if (observed.ok) {
      const currentText = observed.record === null ? null : JSON.stringify(observed.record);
      if (currentText === data) return { outcome: 'committed', recovered: true, ...atomicTempFields(outcome) };
      if (prevRecord === null ? observed.record === null : currentText === JSON.stringify(prevRecord)) {
        return { outcome: 'uncommitted', errorPhase: outcome.phase, errorCode: outcome.code, ...atomicTempFields(outcome) };
      }
      return { outcome: 'ambiguous', errorPhase: outcome.phase, errorCode: outcome.code, ...atomicTempFields(outcome) };
    }
    if (observed.reason === 'retention-unreadable' && observed.code === 'ENOENT' && prevRecord === null) {
      return { outcome: 'uncommitted', errorPhase: outcome.phase, errorCode: outcome.code, ...atomicTempFields(outcome) };
    }
    return { outcome: 'ambiguous', errorPhase: outcome.phase, errorCode: outcome.code, ...atomicTempFields(outcome) };
  }

  /**
   * 结果里的 temp 报告只含文件名/错误码，绝不含 temp 正文。
   * 合并“操作开始时清理既有遗留 temp”与“本次原子提交失败时清理自己的 temp”。
   */
  function combineTempCleanup(...parts) {
    const out = { ok: true, complete: true, removed: 0, residual: [], readdirError: null };
    for (const part of parts) {
      if (part === null || typeof part !== 'object') continue;
      if (Number.isFinite(part.removed)) out.removed += part.removed;
      if (Array.isArray(part.residual)) out.residual.push(...part.residual);
      if (part.readdirError !== undefined && part.readdirError !== null) out.readdirError = part.readdirError;
      if (part.ok === false) out.ok = false;
    }
    out.complete = out.ok;
    return out;
  }

  function atomicTempFields(outcome) {
    const fields = {};
    if (outcome?.tempRemoved !== undefined) fields.tempRemoved = outcome.tempRemoved;
    if (outcome?.tempName !== undefined) fields.tempName = outcome.tempName;
    if (outcome?.tempErrorCode !== undefined) fields.tempErrorCode = outcome.tempErrorCode;
    if (outcome?.tempCleanup !== undefined) fields.tempCleanup = outcome.tempCleanup;
    return fields;
  }

  function tempSweepFailure(sessionId, cycle, sweep) {
    return {
      ok: false,
      status: 'failure',
      reason: 'temp-cleanup-failed',
      committed: false,
      writesAttempted: false,
      tempCleanup: combineTempCleanup(sweep),
      owner: cycle === undefined ? { sessionId } : { sessionId, cycle },
    };
  }

  function commitFailureResult(verdict, sweep, owner) {
    const tempFields = atomicTempFields(verdict);
    if (verdict.outcome === 'uncommitted') {
      return {
        ok: false,
        status: 'uncommitted-failed',
        reason: `${verdict.errorPhase}:${verdict.errorCode ?? 'UNKNOWN'}`,
        committed: false,
        ...tempFields,
        ...(sweep === undefined ? {} : { tempCleanup: combineTempCleanup(sweep, verdict.tempCleanup) }),
        ...(owner === undefined ? {} : { owner }),
      };
    }
    return {
      ok: false,
      status: 'ambiguous',
      reason: `${verdict.errorPhase}:${verdict.errorCode ?? verdict.errorReason ?? 'UNKNOWN'}`,
      committed: 'unknown',
      ...tempFields,
      ...(sweep === undefined ? {} : { tempCleanup: combineTempCleanup(sweep, verdict.tempCleanup) }),
      ...(owner === undefined ? {} : { owner }),
    };
  }

  function cleanupStateResult(stateRead, retentionRead, tempCleanup) {
    if (stateRead.kind === 'corrupt') {
      return { ok: false, status: 'failure', reason: 'state-corrupt', detail: stateRead.reason, ...(tempCleanup === undefined ? {} : { tempCleanup }) };
    }
    if (stateRead.kind === 'unreadable') {
      return { ok: false, status: 'failure', reason: 'state-unreadable', detail: stateRead.code, ...(tempCleanup === undefined ? {} : { tempCleanup }) };
    }
    if (!retentionRead.ok) {
      return { ok: false, status: 'failure', reason: retentionRead.reason, detail: retentionRead.detail ?? retentionRead.code, ...(tempCleanup === undefined ? {} : { tempCleanup }) };
    }
    return null;
  }

  async function withLock(sessionId, task, { retention = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    // 保留设置的结果分层：锁/规范化/未预期异常都可能发生在 retention 已写之后，
    // 因而只能报 unknown，不能缺字段让上层猜“未写、原值保留”。
    const unknownRetention = () => (retention
      ? { committed: 'unknown', changed: 'unknown', retentionCommitted: 'unknown', cleanupCommitted: 'unknown' }
      : { committed: 'unknown' });
    const canon = await canonical();
    if (!canon.ok) {
      return {
        ok: false,
        status: 'failure',
        reason: canon.reason,
        ...(canon.code === undefined ? {} : { detail: canon.code }),
        ...unknownRetention(),
      };
    }
    const scope = summaryLockScope(canon.key, sessionId);
    return withInProcessQueue(scope, async () => {
      let held;
      try {
        held = await acquireLock({ rootDir: canon.root, sessionId, timeoutMs: lockTimeoutMs });
      } catch {
        return { ok: false, status: 'failure', reason: 'lock-error', ...unknownRetention() };
      }
      if (!held?.ok) {
        return {
          ok: false,
          status: 'failure',
          reason: held?.reason === 'lock-timeout' ? 'lock-timeout' : (held?.reason ?? 'lock-unavailable'),
          ...unknownRetention(),
          ...(held?.code === undefined ? {} : { detail: held.code }),
        };
      }
      try {
        const result = await task(summarySessionDir(canon.root, sessionId));
        if (result !== null && typeof result === 'object' && result.ok === false
          && result.status !== 'invalid' && result.committed === undefined
          && result.retentionCommitted === undefined && result.cleanupCommitted === undefined) {
          return { ...result, ...unknownRetention() };
        }
        return result;
      } catch (error) {
        // 任务可能已提交 retention 后抛错（例如时钟/后置步骤异常）；结果不明。
        return { ok: false, status: 'failure', reason: 'internal-error', detail: error?.code ?? 'UNKNOWN', ...unknownRetention() };
      } finally {
        try {
          await held.release();
        } catch {
          /* 释放失败不把已确定的提交结果改写成失败 */
        }
      }
    });
  }

  /**
   * 追加一条摘要（只追加；同会话同 cycle 幂等；不覆盖）。
   *
   * @param {string} sessionId 完整会话 ID
   * @param {{cycle: string, hostTime: number, blocks: Array<object>}} input
   *   - cycle：引擎压缩周期（compactionId），非空字符串
   *   - hostTime：宿主 compaction/summary 事件 time（ms），安全整数
   *   - blocks：官方 data.summary 的有序 ContentBlock[]（JSON 无损）
   * @returns {Promise<
   *   | {ok:true,status:'success',committed:true,entry:object,visible:boolean,removed:object[],
   *      generation:number,directorySync:string}
   *   | {ok:true,status:'already',kind:'existing',entry:object}
   *   | {ok:true,status:'already',kind:'deleted',cycle:string}
   *   | {ok:false,status:'invalid'|'failure'|'uncommitted-failed'|'ambiguous',reason:string,committed?:boolean}
   * >}
   */
  async function append(sessionId, input) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    if (!isPlainObject(input)) return { ok: false, status: 'invalid', reason: 'invalid-input' };
    const { cycle, hostTime } = input;
    if (typeof cycle !== 'string' || cycle.length === 0) return { ok: false, status: 'invalid', reason: 'invalid-cycle' };
    if (!Number.isSafeInteger(hostTime)) return { ok: false, status: 'invalid', reason: 'invalid-hostTime' };
    const blocks = normalizeBlocks(input.blocks);
    if (blocks === null) return { ok: false, status: 'invalid', reason: 'invalid-blocks' };

    return withLock(sessionId, async (dir) => {
      const sweep = await sweepTemps(dir, io);
      if (!sweep.ok) return tempSweepFailure(sessionId, cycle, sweep);
      let tempCleanup = combineTempCleanup(sweep);
      const owner = { sessionId, cycle };
      const stateRead = await readState(sessionId, dir);
      const retentionRead = await readRetention(sessionId, dir);
      const bad = cleanupStateResult(stateRead, retentionRead, tempCleanup);
      if (bad !== null) return bad;
      const prev = stateRead.kind === 'ok' ? stateRead.state : null;
      const nowMs = clock();
      if (!Number.isSafeInteger(nowMs)) {
        return { ok: false, status: 'failure', reason: 'invalid-clock', committed: false, tempCleanup, owner };
      }
      // 触达即清理（内存中先算出清理结果），并与本次追加合并为同一个 canonical 状态、单次原子提交。
      const base = prev ?? {
        version: SUMMARY_STATE_VERSION,
        sessionId,
        generation: 0,
        live: [],
        tombstones: [],
      };
      const touchPlan = planPrune(base.live, {
        T: retentionRead.effective.T,
        N: retentionRead.effective.N,
        nowMs,
      });
      const touched = {
        ...base,
        live: touchPlan.keep,
        tombstones: [
          ...base.tombstones,
          ...touchPlan.remove.map(({ entry }) => ({ cycle: entry.cycle, status: 'deleted' })),
        ],
      };
      const existing = touched.live.find((entry) => entry.cycle === cycle);
      if (existing !== undefined || touched.tombstones.some((tomb) => tomb.cycle === cycle)) {
        if (touchPlan.remove.length === 0) {
          return existing !== undefined
            ? { ok: true, status: 'already', kind: 'existing', entry: entryMeta(existing), removed: [], generation: base.generation, tempCleanup }
            : { ok: true, status: 'already', kind: 'deleted', cycle, removed: [], generation: base.generation, tempCleanup };
        }
        // 重送也属触达：先按当前保留值清理既有 live（必要 tombstone 与本次无新正文的清理同一提交）。
        const nextTouched = {
          version: SUMMARY_STATE_VERSION,
          sessionId,
          generation: base.generation + 1,
          live: touched.live,
          tombstones: touched.tombstones,
        };
        const touchedVerdict = await commitState(sessionId, dir, prev, nextTouched);
        if (touchedVerdict.outcome !== 'committed') return commitFailureResult(touchedVerdict, sweep, owner);
        return existing !== undefined
          ? {
            ok: true, status: 'already', kind: 'existing', entry: entryMeta(existing),
            removed: removedMeta(touchPlan.remove), generation: nextTouched.generation,
            tempCleanup: combineTempCleanup(sweep, touchedVerdict.tempCleanup),
          }
          : {
            ok: true, status: 'already', kind: 'deleted', cycle,
            removed: removedMeta(touchPlan.remove), generation: nextTouched.generation,
            tempCleanup: combineTempCleanup(sweep, touchedVerdict.tempCleanup),
          };
      }
      const newEntry = {
        id: `SUM-${randomUUID()}`,
        type: SUMMARY_TYPE,
        title: SUMMARY_TITLE,
        status: SUMMARY_STATUS,
        cycle,
        hostTime,
        blocks,
        text: visibleTextOf(blocks),
      };
      const plan = planPrune([...touched.live, newEntry], {
        T: retentionRead.effective.T,
        N: retentionRead.effective.N,
        nowMs,
      });
      const next = {
        version: SUMMARY_STATE_VERSION,
        sessionId,
        generation: base.generation + 1,
        live: plan.keep,
        tombstones: [...touched.tombstones, ...plan.remove.map(({ entry }) => ({ cycle: entry.cycle, status: 'deleted' }))],
      };
      const verdict = await commitState(sessionId, dir, prev, next);
      if (verdict.outcome !== 'committed') return commitFailureResult(verdict, sweep, owner);
      const visible = plan.keep.some((entry) => entry.id === newEntry.id);
      const allRemoved = [...removedMeta(touchPlan.remove), ...removedMeta(plan.remove)];
      return {
        ok: true,
        status: 'success',
        committed: true,
        entry: entryMeta(newEntry),
        visible,
        removed: allRemoved,
        generation: next.generation,
        directorySync: verdict.directorySync ?? 'unknown',
        ...(verdict.directorySyncCode === undefined ? {} : { directorySyncCode: verdict.directorySyncCode }),
        ...(verdict.recovered === true ? { recovered: true } : {}),
        tempCleanup: combineTempCleanup(sweep, verdict.tempCleanup),
      };
    });
  }

  /**
   * 查询摘要：同锁内先按保留规则清理并持久提交，再返回。
   * - 不带 ids：列表，只返回定位元数据 {id,type,title,status,cycle,hostTime}，永不含正文/片段。
   * - 带非空 ids：详情，返回同会话条目的完整原文（blocks 权威 + text 投影）。
   * - text 过滤：`text.trim().toLowerCase()` 对 title 与完整 text 投影做字面 includes。
   * - 只返回本会话 live；不返回 tombstone、不跨会话。
   *
   * @returns {Promise<
   *   | {ok:true,status:'success',count:number,entries:object[],removed:object[],generation:number}
   *   | {ok:false,status:'invalid'|'failure'|'uncommitted-failed'|'ambiguous',reason:string}
   * >}
   */
  async function query(sessionId, filter = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      return { ok: false, status: 'invalid', reason: 'invalid-filter' };
    }
    const { ids, type, status, text, limit } = filter;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))) {
      return { ok: false, status: 'invalid', reason: 'invalid-ids' };
    }
    if (text !== undefined && typeof text !== 'string') return { ok: false, status: 'invalid', reason: 'invalid-text' };
    if (type !== undefined && typeof type !== 'string') return { ok: false, status: 'invalid', reason: 'invalid-type' };
    if (status !== undefined
      && typeof status !== 'string'
      && !(Array.isArray(status) && status.every((item) => typeof item === 'string'))) {
      return { ok: false, status: 'invalid', reason: 'invalid-status' };
    }

    return withLock(sessionId, async (dir) => {
      const sweep = await sweepTemps(dir, io);
      if (!sweep.ok) return tempSweepFailure(sessionId, undefined, sweep);
      let tempCleanup = combineTempCleanup(sweep);
      const stateRead = await readState(sessionId, dir);
      const retentionRead = await readRetention(sessionId, dir);
      const bad = cleanupStateResult(stateRead, retentionRead, tempCleanup);
      if (bad !== null) return bad;
      if (stateRead.kind === 'missing') {
        return { ok: true, status: 'success', count: 0, total: 0, entries: [], removed: [], generation: 0, tempCleanup };
      }
      let state = stateRead.state;
      let removed = [];
      const nowMs = clock();
      if (!Number.isSafeInteger(nowMs)) {
        return { ok: false, status: 'failure', reason: 'invalid-clock', committed: false, tempCleanup };
      }
      const plan = planPrune(state.live, {
        T: retentionRead.effective.T,
        N: retentionRead.effective.N,
        nowMs,
      });
      if (plan.remove.length > 0) {
        const next = {
          version: SUMMARY_STATE_VERSION,
          sessionId,
          generation: state.generation + 1,
          live: plan.keep,
          tombstones: [
            ...state.tombstones,
            ...plan.remove.map(({ entry }) => ({ cycle: entry.cycle, status: 'deleted' })),
          ],
        };
        const verdict = await commitState(sessionId, dir, state, next);
        if (verdict.outcome !== 'committed') return commitFailureResult(verdict, sweep, { sessionId });
        removed = removedMeta(plan.remove);
        state = next;
        tempCleanup = combineTempCleanup(sweep, verdict.tempCleanup);
      }
      const statusSet = status === undefined
        ? null
        : new Set(Array.isArray(status) ? status : [status]);
      const detailMode = Array.isArray(ids) && ids.length > 0;
      const limitValue = Math.min(Math.max(Number(limit ?? 20) || 20, 1), 100);
      let entries = [];
      let total = 0;
      if (detailMode) {
        const byId = new Map(state.live.map((entry) => [entry.id, entry]));
        for (const id of ids) {
          const entry = byId.get(id);
          if (entry === undefined) continue;
          if (type !== undefined && entry.type !== type) continue;
          if (statusSet !== null && !statusSet.has(entry.status)) continue;
          entries.push({
            ...entryMeta(entry),
            text: entry.text,
            detail: entry.text,
            blocks: entry.blocks,
          });
        }
        total = entries.length;
        entries = entries.slice(0, limitValue);
      } else {
        const needle = text === undefined ? '' : text.trim().toLowerCase();
        let rows = state.live
          .map((entry, index) => ({ entry, index }))
          .filter(({ entry }) => {
            if (type !== undefined && entry.type !== type) return false;
            if (statusSet !== null && !statusSet.has(entry.status)) return false;
            if (needle !== '') {
              const haystack = `${entry.title}\n${entry.text}`.toLowerCase();
              if (!haystack.includes(needle)) return false;
            }
            return true;
          });
        rows = rows.sort((a, b) => (b.entry.hostTime - a.entry.hostTime) || (b.index - a.index));
        total = rows.length;
        entries = rows.slice(0, limitValue).map(({ entry }) => entryMeta(entry));
      }
      return {
        ok: true,
        status: 'success',
        count: entries.length,
        total,
        entries,
        removed,
        generation: state.generation,
        tempCleanup,
      };
    });
  }

  /**
   * 显式触达清理（会话恢复/启动等上层入口用）：同锁内按当前 T/N 清理 live 并原子提交；
   * 不返回任何正文，只返回被清条目的定位元数据（供上层写无正文审计）。
   */
  async function touch(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    return withLock(sessionId, async (dir) => {
      const sweep = await sweepTemps(dir, io);
      if (!sweep.ok) return tempSweepFailure(sessionId, undefined, sweep);
      let tempCleanup = combineTempCleanup(sweep);
      const stateRead = await readState(sessionId, dir);
      const retentionRead = await readRetention(sessionId, dir);
      const bad = cleanupStateResult(stateRead, retentionRead, tempCleanup);
      if (bad !== null) return bad;
      if (stateRead.kind === 'missing') {
        return { ok: true, status: 'success', removed: [], generation: 0, tempCleanup };
      }
      const nowMs = clock();
      if (!Number.isSafeInteger(nowMs)) {
        return { ok: false, status: 'failure', reason: 'invalid-clock', committed: false, tempCleanup };
      }
      const state = stateRead.state;
      const plan = planPrune(state.live, {
        T: retentionRead.effective.T,
        N: retentionRead.effective.N,
        nowMs,
      });
      if (plan.remove.length === 0) {
        return { ok: true, status: 'success', removed: [], generation: state.generation, tempCleanup };
      }
      const next = {
        version: SUMMARY_STATE_VERSION,
        sessionId,
        generation: state.generation + 1,
        live: plan.keep,
        tombstones: [
          ...state.tombstones,
          ...plan.remove.map(({ entry }) => ({ cycle: entry.cycle, status: 'deleted' })),
        ],
      };
      const verdict = await commitState(sessionId, dir, state, next);
      if (verdict.outcome !== 'committed') return commitFailureResult(verdict, sweep, { sessionId });
      return {
        ok: true,
        status: 'success',
        removed: removedMeta(plan.remove),
        generation: next.generation,
        directorySync: verdict.directorySync ?? 'unknown',
        tempCleanup: combineTempCleanup(sweep, verdict.tempCleanup),
      };
    });
  }

  /**
   * 读取该会话当前有效保留设置（纯读，不触发清理、不写默认值）。
   * 未显式设置：T='30'、N='100'，explicitT/explicitN=false。
   */
  async function getRetention(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    const canon = await canonical();
    if (!canon.ok) {
      return { ok: false, status: 'failure', reason: canon.reason, ...(canon.code === undefined ? {} : { detail: canon.code }) };
    }
    const dir = summarySessionDir(canon.root, sessionId);
    const read = await readRetention(sessionId, dir);
    if (!read.ok) return { ok: false, status: 'failure', reason: read.reason, detail: read.detail ?? read.code };
    return {
      ok: true,
      status: 'success',
      T: read.effective.T,
      N: read.effective.N,
      explicitT: read.effective.explicitT,
      explicitN: read.effective.explicitN,
    };
  }

  /**
   * 修改当前会话摘要保留设置（T 和/或 N，规范十进制正整数字符串），持久后立即按新值全量重估清理。
   * 非法输入不改原值、不触发清理。
   */
  async function setRetention(sessionId, values) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    if (!isPlainObject(values)) return { ok: false, status: 'invalid', reason: 'invalid-values' };
    const keys = Object.keys(values);
    if (keys.length === 0 || keys.some((key) => key !== 'T' && key !== 'N')) {
      return { ok: false, status: 'invalid', reason: 'invalid-values' };
    }
    if ('T' in values && !isRetentionDecimal(values.T)) {
      return { ok: false, status: 'invalid', reason: 'invalid-T' };
    }
    if ('N' in values && !isRetentionDecimal(values.N)) {
      return { ok: false, status: 'invalid', reason: 'invalid-N' };
    }
    return applyRetention(sessionId, (previous) => {
      const next = normalizeRetentionRecord(previous, sessionId);
      if ('T' in values) next.T = values.T;
      if ('N' in values) next.N = values.N;
      return next;
    });
  }

  /**
   * 显式恢复当前会话摘要保留设置默认：清除本会话显式 T/N（有效值回 '30'/'100'）并立即全量重估。
   * 只动当前会话 retention 记录；不触其它会话、其它设置、A2、普通记忆。
   */
  async function resetRetention(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 'invalid', reason: 'invalid-session' };
    }
    return applyRetention(sessionId, () => normalizeRetentionRecord(null, sessionId));
  }

  async function applyRetention(sessionId, buildNextRecord) {
    return withLock(sessionId, async (dir) => {
      const sweep = await sweepTemps(dir, io);
      if (!sweep.ok) return tempSweepFailure(sessionId, undefined, sweep);
      let tempCleanup = combineTempCleanup(sweep);
      const stateRead = await readState(sessionId, dir);
      const retentionRead = await readRetention(sessionId, dir);
      const bad = cleanupStateResult(stateRead, retentionRead, tempCleanup);
      if (bad !== null) return bad;
      const previousRecord = retentionRead.record;
      const nextRecord = buildNextRecord(previousRecord === null ? null : { ...previousRecord });
      let changed = false;
      let retentionCommitted = true;
      const explicitKey = (record) => JSON.stringify({
        T: typeof record?.T === 'string' ? record.T : null,
        N: typeof record?.N === 'string' ? record.N : null,
      });
      if (explicitKey(nextRecord) !== explicitKey(previousRecord)) {
        const verdict = await commitRetention(sessionId, dir, previousRecord, nextRecord);
        if (verdict.outcome !== 'committed') {
          const failed = commitFailureResult(verdict, sweep, { sessionId });
          return {
            ...failed,
            changed: verdict.outcome === 'uncommitted' ? false : 'unknown',
            retentionCommitted: verdict.outcome === 'uncommitted' ? false : 'unknown',
            cleanupCommitted: null,
          };
        }
        changed = true;
        tempCleanup = combineTempCleanup(sweep, verdict.tempCleanup);
      }
      const effective = effectiveRetention(nextRecord);
      const prevState = stateRead.kind === 'ok' ? stateRead.state : null;
      let removed = [];
      let generation = prevState?.generation ?? 0;
      const baseResult = {
        T: effective.T,
        N: effective.N,
        explicitT: effective.explicitT,
        explicitN: effective.explicitN,
        changed,
        retentionCommitted,
      };
      if (prevState !== null) {
        const nowMs = clock();
        if (!Number.isSafeInteger(nowMs)) {
          return {
            ok: false, status: 'failure', reason: 'invalid-clock',
            ...baseResult, committed: changed ? 'partial' : false, cleanupCommitted: false, tempCleanup,
          };
        }
        const plan = planPrune(prevState.live, { T: effective.T, N: effective.N, nowMs });
        if (plan.remove.length > 0) {
          const next = {
            version: SUMMARY_STATE_VERSION,
            sessionId,
            generation: prevState.generation + 1,
            live: plan.keep,
            tombstones: [
              ...prevState.tombstones,
              ...plan.remove.map(({ entry }) => ({ cycle: entry.cycle, status: 'deleted' })),
            ],
          };
          const verdict = await commitState(sessionId, dir, prevState, next);
          if (verdict.outcome !== 'committed') {
            const failed = commitFailureResult(verdict, sweep, { sessionId });
            // 保留值已经落盘（或值本就未变）：绝不能把“值未写”作为结论。
            // committed 只描述本次 state 清理提交；retentionCommitted/cleanupCommitted 分开给上层。
            return {
              ...failed,
              status: verdict.outcome === 'uncommitted' ? 'cleanup-failed' : 'ambiguous',
              committed: verdict.outcome === 'uncommitted' ? (changed ? 'partial' : false) : 'unknown',
              ...baseResult,
              cleanupCommitted: verdict.outcome === 'uncommitted' ? false : 'unknown',
              ...(changed ? {} : { changed: false }),
            };
          }
          removed = removedMeta(plan.remove);
          generation = next.generation;
          tempCleanup = combineTempCleanup(sweep, verdict.tempCleanup);
        }
      }
      return {
        ok: true,
        status: 'success',
        ...baseResult,
        committed: true,
        cleanupCommitted: true,
        removed,
        generation,
        tempCleanup,
      };
    }, { retention: true });
  }

  return Object.freeze({
    rootDir: root,
    append,
    query,
    touch,
    getRetention,
    setRetention,
    resetRetention,
  });
}

export {
  DEFAULT_RETENTION_T,
  DEFAULT_RETENTION_N,
  SUMMARY_TYPE,
  SUMMARY_TITLE,
};
