/**
 * 0.2.2 提前压执行骨架（DEC-20261025-79）——**只做判断/封装/失败处理，默认不执行**。
 *
 * 安全约束（G2 已确认）：
 * - `compactNow` 在非 idle 时抛 `ManualCompactionError('busy')`；
 * - 因此只在“turn 已结束 + agent idle”时调用，**turn 中不试探**；
 * - 执行开关默认关（`armed=false`），等真机窗口验过 safe timing 再打开。
 *
 * 本模块不订阅事件、不改 surface、不写记忆；调用方（未来 0.2.2 接线）负责提供
 * “turn 是否结束 / agent 是否 idle”这两个事实，本模块不猜。
 */

export const EARLY_SKIP_REASONS = Object.freeze({
  DISABLED: 'disabled',
  NOT_IDLE: 'not-idle',
  NO_ENGINE: 'no-engine',
  BUSY: 'busy',
  FAILED: 'failed',
});

/** G2：CompactNow 抛错形态识别（不依赖具体错误类，宿主可能跨包实例化）。
 *
 * 宿主有两条 busy 路径，文案不同（审核 2026-10-26 指出）：
 * - idle 检查（G2-B 真机实测）：`ManualCompactionError: manual compaction requires an idle agent with no waking queued work`，
 *   `code` 可能为小写 `busy`；
 * - 同步 busy 拒绝（源码审计，无真机）：`runMaintenance` 抛 `Error('agent "<id>" already has active work')`，**无 idle/busy/code**。
 * 旧三条件（busy 文案 / `code==='BUSY'` / `not idle|busy`+compaction）两句都不命中 → 都映射成 `failed`。
 */
export function isBusyCompactionError(error) {
  if (error === null || typeof error !== 'object') return false;
  const name = String(error.name ?? '');
  const code = String(error.code ?? '');
  const message = String(error.message ?? '');
  return (name === 'ManualCompactionError' && /busy/i.test(message))
    || /(already has active work|requires an idle agent|no waking queued work)/i.test(message)
    || code.toLowerCase() === 'busy'
    || (/not\s+idle|busy/i.test(message) && /compaction/i.test(message));
}

/**
 * 提前压执行器（骨架）。默认 armed=false → 任何调用都只返回 disabled，不触碰引擎。
 */
export class EarlyCompactor {
  #getEngine;
  #logger;
  #armed;

  constructor({ getEngine, logger = null, armed = false } = {}) {
    this.#getEngine = typeof getEngine === 'function' ? getEngine : () => null;
    this.#logger = logger;
    this.#armed = armed === true;
  }

  get armed() { return this.#armed; }

  /** 只有真机窗口验证过 safe timing 后才允许打开。 */
  arm() { this.#armed = true; }
  disarm() { this.#armed = false; }

  /**
   * 尝试一次提前压（**异步**：宿主 compactNow 返回 Promise，异步阶段的 busy/失败必须进 catch）。
   * @param {object} input
   * @param {object} [input.agent] 宿主 compactNow 第一参是 agent（不是 session）
   * @param {AbortSignal|null} [input.signal] 宿主第二参；由调用方持有/传入
   * @param {string|null} [input.sourceCommandId] 第三参（来源命令 id）
   * @param {boolean} input.turnEnded turn 是否已结束（事实，不是猜测）
   * @param {boolean} input.agentIdle agent 是否 idle（事实）
   * @param {(metadata: object) => void} [input.onResult] 成功返回后仅收身份/序号元数据（不含摘要正文）
   * @returns {Promise<{accepted:boolean, reason?:string, error?:Error}>}
   */
  async attempt({ agent = null, signal = null, sourceCommandId = null, turnEnded = false, agentIdle = false, onResult = null } = {}) {
    if (!this.#armed) return { accepted: false, reason: EARLY_SKIP_REASONS.DISABLED };
    if (turnEnded !== true || agentIdle !== true) return { accepted: false, reason: EARLY_SKIP_REASONS.NOT_IDLE };
    const engine = this.#getEngine();
    if (engine === null || engine === undefined || typeof engine.compactNow !== 'function') {
      return { accepted: false, reason: EARLY_SKIP_REASONS.NO_ENGINE };
    }
    try {
      // G2：宿主 compactNow(agent, signal, sourceCommandId) → runMaintenance(...) 返回 Promise；
      // 必须 await，否则异步 rejected 逃出 catch（假 accepted + unhandled rejection）。
      const completed = await engine.compactNow(agent, signal, sourceCommandId);
      if (typeof onResult === 'function' && completed !== null && typeof completed === 'object') {
        try {
          // 摘要捕获只收身份/序号元数据；绝不读取 completed.summary，也不保存 completed。
          const { compactionId, startSeq, summarySeq, endSeq } = completed;
          const validSeq = (value) => Number.isSafeInteger(value) && value >= 0;
          if (typeof compactionId === 'string' && compactionId !== ''
            && validSeq(startSeq) && validSeq(summarySeq) && validSeq(endSeq)) {
            const metadata = { compactionId, startSeq, summarySeq, endSeq };
            if (Object.prototype.hasOwnProperty.call(completed, 'sourceCommandId')
              && typeof completed.sourceCommandId === 'string' && completed.sourceCommandId !== '') {
              metadata.sourceCommandId = completed.sourceCommandId;
            }
            onResult(metadata);
          }
        } catch {
          /* 元数据观察失败不得影响已完成的提前压结果 */
        }
      }
      return { accepted: true };
    } catch (error) {
      if (isBusyCompactionError(error)) return { accepted: false, reason: EARLY_SKIP_REASONS.BUSY };
      this.#logger?.warn?.(`[context-governance] early compaction failed: ${String(error?.message ?? error)}`);
      return { accepted: false, reason: EARLY_SKIP_REASONS.FAILED, error };
    }
  }
}

/**
 * 0.2.2 升级判据（纯函数，供接线使用）：
 * 1.1.2 零自动回注：没有回注可失败，只有 `compaction === 'failed'` 才允许退避/关开关；
 * `protection === 'failed'` 仍不升级。
 *
 * @param {{compaction?: 'committed'|'skipped'|'failed', protection?: 'ok'|'failed'}} [input]
 * @returns {boolean}
 */
export function shouldEscalateEarly({ compaction = 'committed' } = {}) {
  return compaction === 'failed';
}

/**
 * `tools/pre-execute` 的 ask/deny 语义（供未来动作校验/权限交互复用；本版不接线）。
 * 宿主约定：需要等待用户确认时返回 `{kind:'ask'}`；硬拒绝返回 `{kind:'deny'}`。
 */
export function preExecuteAsk(reason) {
  return { kind: 'ask', reason: String(reason ?? 'context-governance requires confirmation') };
}

export function preExecuteDeny(reason) {
  return { kind: 'deny', reason: String(reason ?? 'context-governance denied this call') };
}
