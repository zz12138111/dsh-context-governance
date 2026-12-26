/**
 * `/cg status`（T5）。
 *
 * 只读展示：后端/能力、治理模式与降级项、记忆计数、上次压缩/成本、写盘 p50/p95、审计文件。
 * 命令注册与输出都走宿主公开接口；本文件不 import 任何 `@deepseek-ai/*` 包，便于单测。
 */

import os from 'node:os';
import path from 'node:path';

import { resolveBackendFields } from '../compress/adapters.js';
import { rootIdOf } from '../roots/identity.js';
import { openSessionMemory, renderMemoryHeader } from '../memory/session-store.js';
import { importFromRole, importLegacy, openSharedMemory, promotePointers } from '../memory/import.js';
import { identityDiagnostic } from '../root-state.js';
import { SUMMARY_RETENTION_TTL_KEY, SUMMARY_RETENTION_MAX_KEY, SUMMARY_RETENTION_RESET_ACTION } from '../summary-retention-service.js';
import {
  CONFIG_ONLY_KEYS,
  PROFILE_NAMES,
  SESSION_KEYS,
  collectInvalid,
  computePressure,
  formatInvalid,
  layerChain,
  policyTable,
  summarizePolicy,
  summarizePressure,
  summarizeWindow,
  validateLayer,
  shortSessionId,
} from '../policy.js';

export const CG_COMMAND_NAME = 'cg';
export const CG_COMMAND_DEFINITION_ID = 'dsh-context-governance/cg';

/**
 * 1a/B-4：生产只读宿主真实字段 `agent.session.id`，不做形状兜底。
 * 单测可在 `createStatusCommand({ sessionIdOf })` 注入 resolver，业务代码只有一条路径。
 */
function defaultSessionIdOf(invocation) {
  const id = invocation?.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

const NO_SESSION_TEXT = '[context-governance] 会话级不可用：宿主未提供会话标识（agent.session.id），已拒绝；' +
  '不会退化为进程级覆盖';

/**
 * 会话级写入的唯一审计出口（C38 真机归因）：`sessionId` 只在这里注入，
 * 新增会话键只要走这里就不会漏；调用方只传业务字段。
 */
function appendPolicySet(sink, sessionId, details) {
  try {
    sink?.append?.('policy-set', { ...details, sessionId });
  } catch {
    /* 审计失败不影响写入结果 */
  }
}

function costLine(status) {
  const cost = status?.lastCost ?? null;
  if (cost === null) return 'last-cost: none';
  const pruned = cost.tokensPruned === null || cost.tokensPruned === undefined
    ? (cost.pruneCount > 0 ? 'unknown' : '0')
    : cost.tokensPruned;
  const tools = Array.isArray(cost.pruneTools) && cost.pruneTools.length > 0
    ? cost.pruneTools.join(',')
    : '-';
  return `last-cost: before=${cost.tokensBefore ?? '-'}(${cost.tokensBeforeSource ?? 'none'}) ` +
    `after=${cost.tokensAfter ?? '-'}(${cost.tokensAfterSource ?? 'none'}) ` +
    `trigger=${cost.trigger ?? '-'} pruned=${pruned} tools=${tools}`;
}

function formatSession(overrides, rejectedKeys = null) {
  const keys = Object.keys(overrides ?? {});
  if (keys.length === 0) return 'none';
  const render = (value) => (value === null ? 'null' : value === true ? 'on' : value === false ? 'off' : value);
  return keys.map((key) => {
    const label = `${key}=${render(overrides[key])}`;
    return rejectedKeys !== null && rejectedKeys.has(key) ? `${label}(rejected)` : label;
  }).join(', ');
}

/** 会话层里被运行时拒绝的键（P3-2：display 要标 rejected，恢复后自然消失）。 */
function rejectedSessionKeys(resolved) {
  const keys = new Set();
  const reasonSet = new Set([
    'window-shrunk',
    'above-effective-window',
    'native-uncomputable',
    'fallback-over-native',
    // 0.2.x 历史 reason：只读展示旧状态，不再新写（保留一个 release 周期）。
    'over-native',
    'over-native-runtime',
  ]);
  for (const item of resolved?.invalid ?? []) {
    // C36：A1 层 source 现为 session:A1（兼容历史 session）。
    if (!String(item?.source).startsWith('session') || item?.key !== 'compact.at') continue;
    if (reasonSet.has(item.reason)) keys.add('compact.at');
  }
  return keys;
}

function formatEarlyStatus(earlyStatus) {
  if (earlyStatus === null || earlyStatus === undefined) return 'last-early: none';
  const event = String(earlyStatus.event ?? '').replace(/^early-/, '');
  const reason = typeof earlyStatus.reason === 'string' && earlyStatus.reason !== '' ? ` (${earlyStatus.reason})` : '';
  const effective = Number.isFinite(earlyStatus.effective) ? ` effective=${Number(earlyStatus.effective).toFixed(3)}` : '';
  const at = typeof earlyStatus.time === 'string' ? ` at=${earlyStatus.time}` : '';
  return `last-early: ${event}${reason}${effective}${at}`;
}

function statusText({ store, guard, audit, rootAudit = null, rootsView = null, rootCounts = null, poolStats = null, diagnosticsLogFile = null, diagnosticsError = null, now, policy = null, earlyStatus = null, providerStatus = null, sessionId = null, rootInfo = null, identity = null, userStore = null }) {
  const lines = [];
  const status = guard?.status ?? null;
  lines.push('context-governance status');
  lines.push(`time: ${now().toISOString()}`);
  // 2a 单根模型：根来源与持久化身份必须可见（未知根时明示 no-project-root）。
  if (rootInfo !== null) {
    if (rootInfo.root === null) {
      // §11.1-10：根未知必须明示 no-project-root（不是空值或猜一个根）。
      lines.push(rootInfo.failClosedReason
        ? `project-root: ${rootInfo.attemptedRoot ?? 'unknown'} (fail-closed: ${rootInfo.failClosedReason})`
        : 'project-root: unknown (no-project-root)');
    } else {
      const fresh = rootInfo.source === 'inferred' ? ', inferred-fresh' : '';
      const persistFailed = rootInfo.source === 'inferred' && rootInfo.statePersisted === false ? ', state-write-failed' : '';
      const changed = rootInfo.changedFrom ? `, changed-from=${rootInfo.changedFrom}` : '';
      lines.push(`project-root: ${rootInfo.root} (source=${rootInfo.source}${fresh}${persistFailed}${changed})`);
    }
  }
  if (identity !== null) lines.push(identityDiagnostic(identity));
  if (diagnosticsError) lines.push(`diagnostics: fail-closed reason=${diagnosticsError}`);
  else if (typeof diagnosticsLogFile === 'string' && diagnosticsLogFile !== '') {
    lines.push(`diagnostics: file=${diagnosticsLogFile}`);
  }
  // 策略链与观察器无关：观察器没挂时也要能看到生效阈值与被拒的层。
  let resolvedPolicy = null;
  if (policy !== null && typeof policy.resolve === 'function') {
    resolvedPolicy = policy.resolve(sessionId);
    lines.push(`policy: ${summarizePolicy(resolvedPolicy)}`);
    // C38 ⑯：记忆模式可见（默认会话指针库；=0 显式回退 legacy）。
    lines.push(`memory-mode: ${process.env.DSH_CG_SESSION_MEMORY === '0' ? 'legacy (opt-out)' : 'session'}`);
    // D：项目模板可见性（默认没有；仅显式存在时显示）。
    if (policy.projectTemplate !== null && policy.projectTemplate !== undefined) {
      try {
        const template = policy.projectTemplate;
        lines.push(template.exists()
          ? `project-template: ${JSON.stringify(template.values())} (source=.cg-policy.json)`
          : 'project-template: none');
      } catch {
        lines.push('project-template: unavailable');
      }
    }
    // 1b：本会话生效 profile 与来源（不持久化；重启回配置/默认）。
    if (typeof policy.profileInfo === 'function') {
      const info = policy.profileInfo(sessionId);
      lines.push(
        `profile: ${info.profile === '' ? '(none)' : info.profile} (source=${info.source}` +
        `${sessionId === null ? '; session-level: unavailable (no session id)' : ''})`,
      );
    }
    // 0.2.1（DEC-20261025-66）：current / conservative / 来源 / 时间；不一致时明示校验口径。
    if (resolvedPolicy.window !== undefined) lines.push(summarizeWindow(resolvedPolicy.window));
    const rejected = collectInvalid(policy, resolvedPolicy);
    if (rejected.length > 0) lines.push(`policy-invalid: ${rejected.length} (${formatInvalid(rejected)})`);
    if (sessionId === null) {
      lines.push('policy-session: unavailable (no session id)');
    } else {
      const values = typeof policy.sessionValues === 'function' ? policy.sessionValues(sessionId) : {};
      const overrides = formatSession(values, rejectedSessionKeys(resolvedPolicy));
      if (overrides !== 'none') lines.push(`policy-session: ${overrides}`);
    }
  }
  lines.push(formatEarlyStatus(earlyStatus));
  // 1.1.1 R3：provider 可见性口径（唯一主判据行）。只描述「是否可见」，不暗示前向保护缺失。
  //   格式由需求冻结：present 不带方括号；absent 方括号内只允许两个原因码。
  if (providerStatus !== null && providerStatus !== undefined) {
    const cause = providerStatus.state === 'absent' && typeof providerStatus.cause === 'string'
      ? `[${providerStatus.cause}]`
      : '';
    lines.push(`provider: ${providerStatus.state}${cause} (early=agentPresets, guard=event)`);
  }
  if (status === null) {
    lines.push('compression: disabled (observer not mounted)');
  } else {
    const adapter = status.adapter;
    const backendFields = resolveBackendFields(adapter);
    const backendSuffix = backendFields.backendLabel === backendFields.backendKind
      ? ''
      : ` backend-label=${backendFields.backendLabel}`;
    lines.push(
      `compression: mode=${status.mode} adapter=${adapter.kind} backend-kind=${backendFields.backendKind}${backendSuffix} ` +
      `perception=${status.perception} event-api=${status.eventApi ? 'on' : 'off'} ` +
      `events=${status.stats.events}${status.stats.events === 0 ? '(no session/event observed yet)' : ''} ` +
      `summary=${adapter.summary.readability}/${adapter.summary.style} ` +
      `host=${adapter.versions.host} backend=${adapter.versions.backend}`,
    );
    lines.push(
      `capabilities: control=${adapter.control} hooks=${adapter.hooks.before}/${adapter.hooks.after} ` +
      `protectionRole=${adapter.protectionRole ?? 'validator'}`,
    );
    // 0.2.0 压力四段：只展示（不据此压缩）；safety 系数只从配置文件读。
    // 1a/#9：按当前会话取压力，避免 A 会话显示 B（#lastSession）的压力。
    const pressureBySession = sessionId !== null && typeof guard.pressureFor === 'function';
    const shownPressure = pressureBySession ? guard.pressureFor({ id: sessionId }) : status.pressure;
    lines.push(summarizePressure(
      computePressure({
        measuredTokens: shownPressure?.measuredTokens ?? null,
        estimatedTokens: shownPressure?.estimatedTokens ?? null,
        windowTokens: resolvedPolicy?.window?.currentTokens ?? policy?.windowTokens,
        estimateSafety: resolvedPolicy?.values?.['compact.estimateSafety'],
      }),
      {
        at: resolvedPolicy?.values?.['compact.at'] ?? null,
        sessionId: pressureBySession ? sessionId : (resolvedPolicy?.window?.currentSessionId ?? null),
        windowSource: resolvedPolicy?.window?.currentSource ?? null,
      },
    ));
    if (status.degradedReasons.length > 0) lines.push(`degraded: ${status.degradedReasons.join(', ')}`);
    else lines.push('degraded: none');
    if (status.conflicts.length > 0) {
      lines.push(`conflicts: ${status.conflicts.map((conflict) => `${conflict.code}(${conflict.severity})`).join(', ')}`);
    } else lines.push('conflicts: none');
    const latency = status.writeLatency ?? { count: 0, p50Ms: null, p95Ms: null, maxMs: null, minMs: null };
    lines.push(
      `write-latency: n=${latency.count} p50=${latency.p50Ms === null ? '-' : `${latency.p50Ms}ms`} ` +
      `p95=${latency.p95Ms === null ? '-' : `${latency.p95Ms}ms`} max=${latency.maxMs === null ? '-' : `${latency.maxMs}ms`}`,
    );
    const last = status.lastReport;
    if (last === null) lines.push('last-compaction: none');
    else {
      lines.push(
        `last-compaction: id=${String(last.compactionId ?? '?').slice(0, 8)} manual=${last.manual === true} ` +
        `compaction=${last.compaction ?? (last.skipped === true ? 'skipped' : 'committed')} ` +
        `protection=${last.protection ?? (last.ok === false ? 'failed' : 'ok')} ` +
        `shadowed=${last.shadowedSeqs?.length ?? 0} ` +
        `checkpoint=${last.checkpointSeq ?? '-'} failures=${last.failures?.map((failure) => failure.name).join(',') || 'none'}`,
      );
      if (last.protection === 'unavailable') {
        lines.push(
          `b1-host-native-unprotected: true compaction=${last.compaction ?? 'unknown'} ` +
          `reason=${last.protectionReason ?? 'read-only-root'}`,
        );
      }
    }
    const cost = status.lastCost ?? null;
    lines.push(cost === null ? 'last-cost: none' : costLine(status));
    lines.push(
      `protection: writes=${status.stats.protectionWrites} writeFailures=${status.stats.protectionWriteFailures} ` +
      `pendingJournals=${status.protection.pendingJournals}` +
      `${status.protection.readOnly ? ` read-only=${status.protection.readOnlyReason ?? 'unknown'}` : ''}`,
    );
    if (status.stats.auditWriteFailures > 0 || status.stats.auditSkippedReadOnly > 0) {
      lines.push(
        `audit-health: writeFailures=${status.stats.auditWriteFailures} ` +
        `skippedReadOnly=${status.stats.auditSkippedReadOnly}`,
      );
    }
    if (status.scope !== undefined) {
      lines.push(
        `scope: project=${status.scope.projectRoot || '-'} only-project=${status.scope.onlyProject ? 'on' : 'off'} ` +
        `capture-title=${status.scope.captureTitle === false ? 'off' : 'on'} ` +
        `ignored-foreign=${status.scope.ignoredForeignEvents}/${status.scope.ignoredForeignSessions} ` +
        `unattributed=${status.scope.unattributedEvents}`,
      );
    }
  }
  // 1.0 #10：最近一条 protection loss（新 compaction-loss 优先；旧 manual-compaction-loss 只读兼容）。
  const lossEntries = audit !== null && typeof audit.entries === 'function'
    ? audit.entries().filter((entry) => entry.event === 'compaction-loss' || entry.event === 'manual-compaction-loss')
    : [];
  const lastLoss = lossEntries.length === 0 ? null : lossEntries[lossEntries.length - 1];
  if (lastLoss === null) {
    lines.push('last-loss: none');
  } else {
    const legacy = lastLoss.event === 'manual-compaction-loss';
    const manual = legacy ? true : lastLoss.manual === true;
    const trigger = legacy
      ? 'manual'
      : (lastLoss.trigger === 'manual' || lastLoss.trigger === 'auto'
        ? lastLoss.trigger
        : (manual ? 'manual' : 'auto'));
    const failures = Array.isArray(lastLoss.failures) && lastLoss.failures.length > 0
      ? lastLoss.failures.join(',')
      : 'none';
    lines.push(
      `last-loss: id=${String(lastLoss.compactionId ?? '?').slice(0, 8)} manual=${manual} ` +
      `trigger=${trigger} failures=${failures} reason=${lastLoss.reason ?? '-'}`,
    );
  }
  if (store !== null) {
    const counts = store.status.counts;
    lines.push(
      `memory: project=${store.status.project} root=${store.status.rootDir} ` +
      `active=${counts.active} proposed=${counts.proposed} total=${store.allEntries().length} ` +
      `pendingJournals=${store.protectionPending}`,
    );
    // 1.0.3：过期/去重窗口可见（键组 memory.proposedTtlDays / memory.dedupWindowDays）。
    const windowDays = store.memoryPolicy;
    if (windowDays !== undefined && windowDays !== null) {
      lines.push(`memory-policy: proposedTtl=${windowDays.proposedTtlDays}d dedupWindow=${windowDays.dedupWindowDays}d`);
    }
    if (store.status.readOnlyReason !== null) lines.push(`memory-readonly: ${store.status.readOnlyReason}`);
    if (store.status.warnings.length > 0) lines.push(`memory-warnings: ${store.status.warnings.length}`);
  } else {
    lines.push('memory: unavailable');
  }
  if (audit !== null) {
    const failures = audit.entries()
      .filter((entry) => /failed|loss|drift|interrupted|abandoned/.test(entry.event))
      .slice(-5)
      .map((entry) => entry.event);
    lines.push(
      `audit: file=${audit.file ?? '-'} max=${audit.maxBytes ?? '-'} size=${audit.sizeBytes ?? '-'} ` +
      `rotations=${audit.rotations ?? 0} recentFailures=${failures.join(',') || 'none'} (this-process)`,
    );
  } else {
    lines.push('audit: unavailable');
  }
  // P1：用户级 root audit（根生命周期事件）与 per-root audit 分开显示。
  if (rootAudit !== null) {
    const rootFailures = rootAudit.entries()
      .filter((entry) => /failed|corrupt|collision|violation/.test(entry.event))
      .slice(-5)
      .map((entry) => entry.event);
    lines.push(
      `root-audit: file=${rootAudit.file ?? '-'} max=${rootAudit.maxBytes ?? '-'} size=${rootAudit.sizeBytes ?? '-'} ` +
      `rotations=${rootAudit.rotations ?? 0} failures=${rootFailures.join(',') || 'none'} (this-process)`,
    );
  }
  // C39：用户级基座必须可见（不可得时显式 unavailable，绝不静默降到 cwd）。
  lines.push(`user-store: ${userStore === null || userStore === '' ? 'unavailable (profileContext)' : userStore}`);
  // P1：全部纳管根视图（只读；不打开 store、不建目录）。
  lines.push(...rootsStatusLines({ rootsView, rootCounts }));
  if (poolStats !== null) {
    lines.push(
      `stores: open=${poolStats.open ?? 0} refs=${poolStats.refs ?? 0} idle=${poolStats.idle ?? 0} ` +
      `pinned=${poolStats.pinned ?? 0}${poolStats.warned ? ', warn=over-threshold' : ''}`,
    );
  }
  return lines.join('\n');
}

/** `/cg status` 与 `/cg roots` 共用的根集合行（只读）。 */
function rootsStatusLines({ rootsView = null, rootCounts = null }) {
  const lines = [];
  if (rootCounts !== null) {
    lines.push(
      `roots: ${rootCounts.roots ?? 0} (active=${rootCounts.active ?? 0}, idle=${rootCounts.idle ?? 0}, ` +
      `fail-closed=${rootCounts.failClosed ?? 0}${rootCounts.warn === true ? ', warn=over-threshold' : ''})`,
    );
  }
  if (Array.isArray(rootsView)) {
    for (const item of rootsView) {
      const auditText = item.auditLast === null || item.auditLast === undefined
        ? '-'
        : `${item.auditLast.ts ?? '?'}(${item.auditLast.event ?? '?'})`;
      const memoryText = item.memoryCount === null || item.memoryCount === undefined ? '-' : String(item.memoryCount);
      const reason = item.state === 'fail-closed' && item.failClosedReason ? ` reason=${item.failClosedReason}` : '';
      lines.push(
        `  root: id=${item.rootId ?? '-'} name=${item.name ?? '-'} project=${item.project ?? '-'} ` +
        `state=${item.state ?? '-'}${reason} memory=${memoryText} audit=${auditText}`,
      );
    }
  }
  return lines;
}

/**
 * 构造命令定义（宿主 `ctx.commands.register` 形状）。
 *
 * @param {{store?:object|null, guard?:object|null, getGuard?:() => object|null, audit?:object|null, now?:() => Date}} options
 */
export function createStatusCommand({ store = null, guard = null, getGuard = null, audit = null, rootAudit = null, policy = null, now = () => new Date(), logger = null, getEarlyStatus = null, getEarlyStatusForSession = null, getPolicyForSession = null, getStoreForSession = null, getAuditForSession = null, sessionIdOf = defaultSessionIdOf, getRootInfo = null, getPersistenceIdentity = null, getRootsView = null, getRootCounts = null, getPoolStats = null, getDiagnosticsLogFile = null, getDiagnosticsError = null,
  // 1.1.1 R3：provider 可见性口径（返回 `{state:'present'|'absent', cause:null|'provider-not-mounted'|'provider-scope-invisible'}`）。
  getProviderStatus = null,
  // rc.10：会话记忆审计共享去重器 + 会话根解析（`/cg memory` 的 root/rootId 与 miss 去重）+ home 可注入。
  auditMemoryEvent = null, resolveSessionRoot = null, home = null, getUserStoreDir = null,
  // REQ-20261225-01：摘要保留设置共用服务（与摘要 core 同 root）；缺失时 summary 键明确报错。
  summaryRetention = null } = {}) {
  const policyFor = (sessionId) => {
    if (typeof getPolicyForSession !== 'function') return policy;
    try {
      return getPolicyForSession(sessionId) ?? policy;
    } catch {
      return policy;
    }
  };
  const currentGuard = (sessionId = null) => (typeof getGuard === 'function'
    ? getGuard({ id: sessionId, header: { id: sessionId } })
    : guard);
  const storeFor = (sessionId) => {
    if (typeof getStoreForSession !== 'function') return store;
    try {
      return getStoreForSession(sessionId) ?? store;
    } catch {
      return store;
    }
  };
  const auditFor = (sessionId) => {
    if (typeof getAuditForSession !== 'function') return audit;
    try {
      return getAuditForSession(sessionId) ?? audit;
    } catch {
      return audit;
    }
  };
  const earlyStatusFor = (sessionId) => {
    if (typeof getEarlyStatusForSession === 'function') {
      try {
        return getEarlyStatusForSession(sessionId);
      } catch {
        /* fallback */
      }
    }
    return typeof getEarlyStatus === 'function' ? getEarlyStatus() : null;
  };

  /** REQ-20261225-01：摘要保留设置服务（按完整会话；没有服务即明确报错，绝不全局兜底）。 */
  const summaryRetentionFor = (sessionId) => summaryRetention ?? null;
  const summaryLine = (result) => (result.ok === true
    ? `summary-retention: T=${result.T} (days) N=${result.N} (count) explicitT=${result.explicitT} explicitN=${result.explicitN}`
    : `summary-retention: unavailable (${String(result.reason ?? result.status ?? 'failure')})`);
  /**
   * 摘要保留写入/重置：core 已提交 retention 但清理失败或结果不明时，必须明确给失败/不明，
   * 不能报成“值未写”，也不能假装全部成功。`ok:true` 仅当 retention 与清理都确认成功。
   */
  const summaryWriteText = (verb, result) => {
    const lines = [`context-governance set`, `${verb}: ${result.ok === true ? 'success' : String(result.status ?? 'failure')}`];
    if (result.ok === true) {
      lines.push(`summary-retention: T=${result.T} (days) N=${result.N} (count) explicitT=${result.explicitT} explicitN=${result.explicitN}`);
      lines.push(`changed: ${String(result.changed)} removed: ${Array.isArray(result.removed) ? result.removed.length : 0}`);
      return { kind: 'success', text: lines.join('\n') };
    }
    // 缺字段/committed:'unknown' 一律按“结果不明”，绝不猜成“未写、原值仍在”。
    // 仅有明确分层证据（retentionCommitted:false，或 committed:false/invalid 且无保留层）才可称未写。
    const shown = (value) => (value === undefined || value === null ? 'unknown' : String(value));
    const certainNotWritten = result.retentionCommitted === false
      || (result.retentionCommitted === undefined && (result.committed === false || result.status === 'invalid'));
    lines.push(`summary-retention: T=${shown(result.T)} (days) N=${shown(result.N)} (count) explicitT=${shown(result.explicitT)} explicitN=${shown(result.explicitN)}`);
    lines.push(`retentionCommitted: ${shown(result.retentionCommitted)} cleanupCommitted: ${shown(result.cleanupCommitted)} changed: ${shown(result.changed)}`);
    if (result.retentionCommitted === true) {
      if (result.cleanupCommitted === false) {
        lines.push('note: retention value was saved, but cleanup did not complete; it will be re-evaluated on next touch (NOT rolled back)');
      } else if (result.cleanupCommitted === true && result.ok === false) {
        lines.push('note: retention value was saved and cleanup reported success, but the overall result was not success; re-read before assuming');
      } else {
        lines.push('note: retention value was saved, but cleanup outcome is unknown; it will be re-evaluated on next touch (NOT rolled back)');
      }
    } else if (certainNotWritten) {
      lines.push('note: retention value was not written; previous value remains');
    } else {
      lines.push('note: retention commit outcome is unknown; do not assume the previous value is still in effect');
    }
    if (typeof result.reason === 'string' && result.reason !== '') lines.push(`reason: ${result.reason}`);
    return { kind: 'error', text: lines.join('\n') };
  };
  /**
   * `/cg set summary.ttlDays=<T> [summary.maxCount=<N>]` / `/cg set summaryReset`：
   * 只处理当前会话摘要保留（core per-session retention.json）。普通 /cg set 的 A1/A2
   * 路径与这里完全分开：`/cg set reset|clear` 绝不清本会话 T/N。
   */
  const handleSummaryRetentionSet = async (pairs, sessionId, via = null) => {
    const service = summaryRetentionFor(sessionId);
    if (service === null || typeof service.get !== 'function' || typeof service.set !== 'function'
      || typeof service.reset !== 'function') {
      return {
        kind: 'error',
        text: '[context-governance] summary retention is unavailable (summary service not wired); value not changed',
      };
    }
    if (pairs === null) {
      const result = await service.reset(sessionId, { via });
      return summaryWriteText('reset summary retention to default (T=30 days, N=100 entries)', result);
    }
    if (pairs.length === 0) {
      return {
        kind: 'error',
        text: 'context-governance set: summaryReset 不接受其他键/值（只重置当前会话摘要保留设置）',
      };
    }
    // 严格校验：不 Number/parseInt，不 trim，保留原字符串；键名之外的值原样传给 core。
    const values = {};
    for (const [key, value] of pairs) {
      if (key === SUMMARY_RETENTION_TTL_KEY) values.T = value;
      else if (key === SUMMARY_RETENTION_MAX_KEY) values.N = value;
      else return { kind: 'error', text: `context-governance set: ${key} 不能和摘要保留键混用（保留设置与普通会话覆盖分开写）` };
      if (/^[1-9][0-9]*$/.test(value) !== true) {
        return {
          kind: 'error',
          text: `context-governance set: ${key}=${value} 无效：需要规范十进制正整数字符串（不接受 0/负数/小数/指数/加号/空白/前导零）；未修改摘要保留设置`,
        };
      }
    }
    const result = await service.set(sessionId, values, { via });
    return summaryWriteText('summary retention set', result);
  };

  const parseBoolean = (text) => {
    const lowered = String(text).trim().toLowerCase();
    if (['on', 'true', '1', 'yes'].includes(lowered)) return { value: true };
    if (['off', 'false', '0', 'no'].includes(lowered)) return { value: false };
    return { error: `需要 on/off（收到 ${text}）` };
  };
  const parseValue = (key, text) => {
    if (key === 'compact.early') return parseBoolean(text);
    if (key === 'cost.remainingTurns') {
      if (String(text).trim().toLowerCase() === 'null') return { value: null };
      const number = Number(text);
      if (!Number.isInteger(number) || number < 0) return { error: `需要 ≥0 整数或 null（收到 ${text}）` };
      return { value: number };
    }
    if (String(text).trim() === '') return { error: '缺少值' };
    const number = Number(text);
    if (!Number.isFinite(number)) return { error: `需要数字（收到 ${text}）` };
    return { value: number };
  };
  const sessionText = (sessionValues) => formatSession(sessionValues);
  /**
   * rc.10 必闭②：`/cg memory ...` 的根必须用**已解析的 root/rootId**。
   * 旧实现读 `policy?.projectRoot`（policy 上根本没这个字段）→ rootId 恒 null，
   * 于是 `memory show` 显示 `(root-unresolved)`，`shared` / `import --from legacy` 全部不可用。
   */
  const memoryContext = (sessionId) => {
    // C39：命令面必须与事件面用同一个用户级基座（注入 getter），os.homedir() 只作测试兜底。
    const homeDir = typeof home === 'function' ? (home() ?? os.homedir()) : (typeof home === 'string' && home !== '' ? home : os.homedir());
    let projectRoot = '';
    let rootId = null;
    // P4：根被删（`root-missing`）时不得回落到附加根——那会显示伪根。
    let rootMissing = false;
    // ① 权威：该会话解析出的根（registry 的 entry）——**仅当纳管**。
    try {
      const resolved = typeof resolveSessionRoot === 'function' ? resolveSessionRoot(sessionId) : null;
      rootMissing = resolved?.reason === 'root-missing';
      // rc.10 修回的 entry 在根真正可用时才显示；根目录已删（root-missing）时它是"伪根"。
      const entry = rootMissing === true ? null : (resolved?.entry ?? null);
      const candidate = typeof entry?.root === 'string' && entry.root !== ''
        ? { root: entry.root, rootId: entry.rootId }
        : (typeof resolved?.root === 'string' && resolved.root !== '' ? { root: resolved.root, rootId: resolved.rootId } : null);
      if (candidate !== null) {
        projectRoot = candidate.root;
        rootId = typeof candidate.rootId === 'string' && candidate.rootId !== '' ? candidate.rootId : rootIdOf(candidate.root);
      }
    } catch { /* 回落 getRootInfo */ }
    // ② 回落：当前附加根（单根/无法归根时）。根已被删 → 不回落，保持 root-unresolved。
    if (projectRoot === '' && rootMissing !== true) {
      try {
        const info = typeof getRootInfo === 'function' ? getRootInfo() : null;
        if (typeof info?.root === 'string' && info.root !== '') {
          projectRoot = info.root;
          rootId = typeof info.rootId === 'string' && info.rootId !== '' ? info.rootId : rootIdOf(info.root);
        }
      } catch { /* 保持 root-unresolved */ }
    }
    return { home: homeDir, projectRoot, rootId, policy: policyFor(sessionId) };
  };
  /**
   * rc.10 必闭①：会话记忆审计走**共享去重器**（`mem_*`/header/`/cg memory show` 同一份），
   * 否则同一条指针同一原因会在 `memory show` 再写一行。
   */
  const memoryAuditFor = (sink) => (event, details) => {
    if (typeof auditMemoryEvent === 'function') {
      auditMemoryEvent(event, details);
      return;
    }
    try { sink?.append?.(event, details); } catch { /* 审计失败不影响记忆 */ }
  };
  /** C38：`/cg memory ...`（register/promote/import/show）。 */
  const handleMemoryCommand = (argText, sessionId = null) => {
    if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
    const { home, projectRoot, rootId } = memoryContext(sessionId);
    // C39 P3：用户级基座不可得 → 显式报错，不建不写（`/cg set` 仍以 A1 临时生效）。
    if (typeof home !== 'string' || home === '') {
      return { kind: 'error', text: '[context-governance] user-store unavailable (profileContext)；会话/共享记忆不可用（不写盘）' };
    }
    const audit = auditFor(sessionId);
    const store = openSessionMemory({ home, sessionId, audit: memoryAuditFor(audit) });
    const tokens = String(argText ?? '').trim().split(/\s+/).filter(Boolean);
    const action = tokens[0] ?? 'show';
    if (action === 'show') {
      // P3-b：`memory show` 的截断审计同样带 sessionId，与 header 注入行同口径归因。
      const header = renderMemoryHeader(store, {
        audit: (event, details) => memoryAuditFor(audit)(event,
          sessionId === null ? details : { ...details, sessionId }),
      });
      const meta = store.meta();
      const lines = [
        'context-governance memory',
        `session: ${sessionId}`,
        `role: ${meta.role ?? '(unset)'}`,
        `root: ${rootId ?? '(root-unresolved)'}`,
        header.text,
        `count: ${store.count()}`,
      ];
      if (meta.originRole !== undefined || meta.originSessionId !== undefined) {
        lines.push(`last-import: role=${meta.originRole ?? '-'} from=${meta.originSessionId ?? '-'}`);
      }
      return { kind: 'success', text: lines.join('\n') };
    }
    if (action === 'register') {
      const [, type, target, ...rest] = tokens;
      if (target === undefined) return { kind: 'error', text: 'Usage: /cg memory register <type> <file>:<line> [summary]' };
      const result = store.append({ type: type ?? 'fact', title: rest.join(' ') || '指针', target, summary: rest.join(' ') });
      if (result.ok !== true) return { kind: 'error', text: `[context-governance] register failed: ${result.reason ?? 'unknown'}` };
      return {
        kind: 'success',
        text: [`context-governance memory`, `registered: ${result.id}`, `target: ${target}`].join('\n'),
      };
    }
    if (action === 'promote') {
      if (rootId === null) return { kind: 'error', text: '[context-governance] promote 需要可解析 root（当前 root-unresolved）' };
      const ids = tokens.slice(1);
      if (ids.length === 0) return { kind: 'error', text: 'Usage: /cg memory promote <id…>' };
      const result = promotePointers({
        home, rootId, sessionId, fromStore: store, ids,
        audit: memoryAuditFor(audit),
      });
      if (result.ok !== true) {
        return { kind: 'error', text: `[context-governance] promote failed: ${result.reason ?? 'unknown'}` };
      }
      return {
        kind: 'success',
        text: [`context-governance memory`, `promoted: ${result.promoted.length}`, `shared: ${result.shared.dir}`].join('\n'),
      };
    }
    if (action === 'import') {
      const fromIndex = tokens.indexOf('--from');
      const fromRoleIndex = tokens.indexOf('--from-role');
      const emit = memoryAuditFor(audit);
      if (fromIndex >= 0 && tokens[fromIndex + 1] === 'legacy') {
        const result = importLegacy({
          legacyDir: projectRoot === '' ? '' : path.join(projectRoot, 'memory', 'governance'),
          toStore: store, sessionId, audit: emit,
        });
        if (result.ok !== true) return { kind: 'error', text: `[context-governance] import legacy failed: ${result.reason ?? 'unknown'}` };
        return { kind: 'success', text: `context-governance memory\nimported: ${result.imported.length}` };
      }
      if (fromRoleIndex >= 0) {
        const role = tokens[fromRoleIndex + 1];
        if (role === undefined) return { kind: 'error', text: 'Usage: /cg memory import --from-role <role>' };
        const result = importFromRole({ home, role, rootId, sessionId, toStore: store, audit: emit });
        if (result.ok !== true) return { kind: 'error', text: `[context-governance] import role failed: ${result.reason ?? 'unknown'}` };
        return { kind: 'success', text: `context-governance memory\nimported: ${result.imported.length} (from ${result.from})` };
      }
      return { kind: 'error', text: 'Usage: /cg memory import --from legacy | --from-role <role>' };
    }
    if (action === 'shared') {
      if (rootId === null) return { kind: 'error', text: '[context-governance] root-unresolved，无 shared 库' };
      const shared = openSharedMemory({ home, rootId });
      return { kind: 'success', text: `context-governance memory\nshared: ${shared.count()} pointer(s)` };
    }
    return { kind: 'error', text: 'Usage: /cg memory [show|register <type> <file>:<line> [summary]|promote <id…>|import --from legacy|--from-role <role>|shared]' };
  };
  /** C38 ⑬：`/cg role [set <role>]`（role id 校验后写会话元数据）。 */
  const handleRoleCommand = (argText, sessionId = null) => {
    if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
    const { home } = memoryContext(sessionId);
    if (typeof home !== 'string' || home === '') {
      return { kind: 'error', text: '[context-governance] user-store unavailable (profileContext)；角色元数据不可写（不写盘）' };
    }
    const audit = auditFor(sessionId);
    const store = openSessionMemory({ home, sessionId, audit: memoryAuditFor(audit) });
    const tokens = String(argText ?? '').trim().split(/\s+/).filter(Boolean);
    if (tokens[0] === 'set') {
      const role = tokens[1];
      if (role === undefined || !/^[A-Za-z0-9._-]{1,32}$/.test(role)) {
        return { kind: 'error', text: 'Usage: /cg role set <role>（^[A-Za-z0-9._-]{1,32}$）' };
      }
      const result = store.setRole(role);
      if (result.ok !== true) return { kind: 'error', text: `[context-governance] role set failed: ${result.reason ?? 'unknown'}` };
      return { kind: 'success', text: `context-governance role\nrole: ${role} (source=session)` };
    }
    const meta = store.meta();
    return { kind: 'success', text: `context-governance role\nrole: ${meta.role ?? '(unset)'}\nupdatedAt: ${meta.updatedAt ?? '-'}` };
  };
  /** D：项目模板显式入口 `/cg project-template [show|create key=value…|clear]`。 */
  const handleProjectTemplate = (argText, sessionId = null) => {
    const policy = policyFor(sessionId);
    const audit = auditFor(sessionId);
    if (policy === null || policy.projectTemplate === null || policy.projectTemplate === undefined) {
      return { kind: 'error', text: '[context-governance] project template is unavailable' };
    }
    const template = policy.projectTemplate;
    const tokens = String(argText ?? '').trim().split(/\s+/).filter(Boolean);
    const action = tokens[0] === undefined ? 'show' : tokens[0];
    if (action === 'show') {
      return {
        kind: 'success',
        text: [
          'context-governance project-template',
          template.exists()
            ? `项目模板 ${JSON.stringify(template.values())}（来源 .cg-policy.json）`
            : '无项目模板',
        ].join('\n'),
      };
    }
    if (action === 'clear') {
      const cleared = template.clear();
      if (cleared.ok !== true) {
        return { kind: 'error', text: `[context-governance] clear failed: ${cleared.reason ?? 'unknown'}` };
      }
      audit?.append?.('project-template-cleared', { path: cleared.path });
      return { kind: 'success', text: `context-governance project-template\ncleared: ${cleared.path}` };
    }
    if (action !== 'create') {
      return { kind: 'error', text: 'Usage: /cg project-template [show|create compact.at=0.5|clear]' };
    }
    const next = { ...template.values() };
    const pairs = tokens.slice(1);
    for (const token of pairs) {
      const index = token.indexOf('=');
      if (index <= 0) return { kind: 'error', text: `[context-governance] 需要 key=value（收到 ${token}）` };
      const key = token.slice(0, index).trim();
      const parsed = parseValue(key, token.slice(index + 1).trim());
      if (parsed.error !== undefined) return { kind: 'error', text: parsed.error };
      const checked = validateLayer(
        { [key]: parsed.value },
        { source: 'project', native: typeof policy.validationNative === 'function' ? policy.validationNative() : undefined, projectLayer: true },
      );
      if (checked.invalid.length > 0) {
        const item = checked.invalid[0];
        return { kind: 'error', text: `context-governance project-template: ${key} 被拒绝: ${item.reason}` };
      }
      next[key] = parsed.value;
    }
    const written = template.write(next);
    if (written.ok !== true) {
      return { kind: 'error', text: `[context-governance] write failed: ${written.reason ?? 'unknown'}` };
    }
    audit?.append?.('project-template-set', { path: written.path, keys: Object.keys(next) });
    return {
      kind: 'success',
      text: [
        'context-governance project-template',
        `written: ${written.path}` ,
        `values: ${JSON.stringify(next)}` ,
      ].join('\n'),
    };
  };
  /** `/cg set key=value [key=value…] | /cg set reset | /cg set summaryReset`：会话层覆盖（最高优先级）+ 摘要保留。 */
  const handleSet = async (argText, sessionId = null, { via = null } = {}) => {
    const policy = policyFor(sessionId);
    const audit = auditFor(sessionId);
    /**
     * 本作用域的审计出口：sessionId 由 appendPolicySet 统一注入。
     * P5：UI 写入口（chip/气泡/设置页）走命令链时必须带 `via`（origin|sec-fetch|token），
     * 否则真机无法回溯"哪一证放行"；token 值本身永不进审计。
     */
    const emitPolicySet = (sink, details) => appendPolicySet(sink, sessionId,
      typeof via === 'string' && via !== '' ? { ...details, via } : details);
    if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
    // REQ-20261225-01：摘要保留动作与键只走 per-session summary core；不写 A1/A2，不依赖 policy。
    if (argText.trim() === SUMMARY_RETENTION_RESET_ACTION) {
      return handleSummaryRetentionSet(null, sessionId, via);
    }
    if (policy === null || typeof policy.resolve !== 'function' || typeof policy.sessionValues !== 'function') {
      return { kind: 'error', text: '[context-governance] session layer is unavailable (policy not wired)' };
    }
    // 读不建桶：非法键/被拒的 set 不得留下空会话桶。
    const sessionValues = policy.sessionValues(sessionId, { create: false });
    if (argText === '' || argText === 'show' || argText === 'list') {
      const service = summaryRetentionFor(sessionId);
      let retentionLine = 'summary-retention: unavailable (summary service not wired)';
      if (service !== null && typeof service.get === 'function') {
        try {
          const read = await service.get(sessionId);
          retentionLine = summaryLine(read);
        } catch {
          retentionLine = 'summary-retention: unavailable (read failed)';
        }
      }
      return {
        kind: 'success',
        text: [
          'context-governance set',
          `session: ${sessionText(sessionValues)}`,
          retentionLine,
          'usage: /cg set compact.at=0.55 | /cg set compact.early=off | /cg set reset',
          'summary: /cg set summary.ttlDays=<days> summary.maxCount=<count> | /cg set summaryReset',
          '（摘要 T/N 是本会话摘要保留；reset/clear 只清普通会话覆盖，不改摘要 T/N；estimateSafety / lowThresholdAck 只能改配置文件；会话覆盖在重启后失效）',
        ].join('\n'),
      };
    }
    if (argText === 'reset' || argText === 'clear') {
      // C27/C29：重启后 A1 桶不存在时也必须是"真清"——直接清 A2 落盘，不依赖 Proxy delete 钩子。
      const hadA2 = typeof policy.a2For === 'function' ? policy.a2For(sessionId) !== null : false;
      const count = Object.keys(sessionValues).length + (hadA2 ? 1 : 0);
      for (const key of Object.keys(sessionValues)) delete sessionValues[key];
      let a2Cleared = false;
      if (typeof policy.a2Clear === 'function') {
        try { a2Cleared = policy.a2Clear(sessionId) === true; } catch { a2Cleared = false; }
      }
      // 清空覆盖 = 该会话的 transient 拒绝也应消失（不跨会话、不留残影）。
      policy.clearSessionRejections?.(sessionId);
      emitPolicySet(audit, { source: 'session', key: '*', value: 'reset' });
      return {
        kind: 'success',
        text: `context-governance set\ncleared: ${count} session override(s)` +
          (hadA2 === true && a2Cleared !== true ? '\nwarning: A2 clear failed; value may persist after restart' : ''),
      };
    }
    // 解析 `key=value` 或 `key value` 两种写法。
    const tokens = argText.split(/\s+/).filter((token) => token !== '');
    const pairs = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.includes('=')) {
        const at = token.indexOf('=');
        pairs.push([token.slice(0, at), token.slice(at + 1)]);
      } else {
        const next = tokens[index + 1];
        if (next === undefined || next.includes('=')) return { kind: 'error', text: `context-governance set: ${token} 缺少值` };
        pairs.push([token, next]);
        index += 1;
      }
    }
    if (pairs.length === 0) {
      return { kind: 'error', text: 'context-governance set: 缺少参数（示例 /cg set compact.at=0.55）' };
    }
    // P3-6：一条命令里同一键出现两次时后写会静默胜出，直接拒绝，避免“报两条、实际一条”。
    const duplicated = pairs.map(([key]) => key).find((key, index, keys) => keys.indexOf(key) !== index);
    if (duplicated !== undefined) {
      return { kind: 'error', text: `context-governance set: 重复键 ${duplicated}（一条命令里每个键只能设一次）` };
    }
    // REQ-20261225-01：summary.* 键走摘要保留 core，绝不进 A1/A2/policy；混写其它键直接拒绝。
    if (pairs.some(([key]) => key === SUMMARY_RETENTION_TTL_KEY || key === SUMMARY_RETENTION_MAX_KEY || key.startsWith('summary.'))) {
      return handleSummaryRetentionSet(pairs, sessionId, via);
    }
    const next = { ...sessionValues };
    for (const [key, rawValue] of pairs) {
      if (key === 'compact.early.armed') {
        return {
          kind: 'error',
          text: 'context-governance set: armed 不能经 /cg set 修改；会话内用 /cg compact arm|disarm，全局用配置 compact.early.armed',
        };
      }
      if (CONFIG_ONLY_KEYS.includes(key)) {
        return {
          kind: 'error',
          text: `context-governance set: ${key} 只能在配置文件改（安全参数不随会话覆盖；改完需重启）`,
        };
      }
      if (!SESSION_KEYS.includes(key)) {
        return { kind: 'error', text: `context-governance set: 未知键 ${key}（可设：${SESSION_KEYS.join(', ')}）` };
      }
      const parsed = parseValue(key, rawValue);
      if (parsed.error !== undefined) return { kind: 'error', text: `context-governance set: ${key} ${parsed.error}` };
      // 0.2.1（DEC-66 ③ / DEC-68 A）：校验用保守窗口算出的 native；退化/不可计算 → 拒绝设置。
      const validationNative = typeof policy.validationNative === 'function' ? policy.validationNative() : policy.native;
      if (key === 'compact.at' && validationNative === null) {
        // P3-11（口径 A）：设置被拒也是“配置被拒”事件——审计 + warn + 状态可见三处一致。
        // P2-3：只记 transient（每 episode 去重；窗口恢复时由 policy.resolve 清空），不写进 policyState.invalid。
        const entry = {
          source: 'session',
          key: 'compact.at',
          reason: 'native-uncomputable',
          detail: '退化窗口下拒绝 /cg set compact.at',
          sessionId,
          at: parsed.value,
          native: null,
        };
        const added = typeof policy.rejectSessionSet === 'function'
          ? policy.rejectSessionSet(entry)
          : !(policy.sessionRejections?.(sessionId) ?? []).some((item) =>
            (item.sessionId ?? null) === sessionId &&
            item.source === 'session' && item.key === 'compact.at' && item.reason === 'native-uncomputable');
        if (added === true) {
          audit?.append?.('policy-invalid', { source: 'session', reason: 'native-uncomputable', code: 'compact.at' });
          logger?.warn?.(
            '[context-governance] rejected /cg set compact.at: native-uncomputable（窗口退化，native 不可计算）',
          );
        }
        return {
          kind: 'error',
          text: 'context-governance set: compact.at 无法校验：窗口退化（native 不可计算，reason=native-uncomputable）；' +
            '等窗口恢复正常后再设',
        };
      }
      const checked = validateLayer({ [key]: parsed.value }, { source: 'session', native: validationNative, sessionLayer: true });
      if (checked.invalid.length > 0) {
        const item = checked.invalid[0];
        const detail = item.detail === undefined ? '' : `（${item.detail}）`;
        // 1.0 #4：窗上界拒绝与配置层同口径——审计 + status 可见（不建会话桶）。
        if (item.reason === 'above-effective-window' || item.reason === 'window-shrunk' || item.reason === 'over-native') {
          const entry = {
            source: 'session',
            key,
            reason: item.reason,
            detail: item.detail,
            sessionId,
            at: parsed.value,
            native: validationNative,
          };
          const added = typeof policy.rejectSessionSet === 'function'
            ? policy.rejectSessionSet(entry)
            : !(policy.sessionRejections?.(sessionId) ?? []).some((existing) =>
              (existing.sessionId ?? null) === sessionId &&
              existing.source === 'session' && existing.key === key && existing.reason === item.reason);
          if (added === true) {
            audit?.append?.('policy-invalid', { source: 'session', reason: item.reason, code: key });
            logger?.warn?.(
              `[context-governance] rejected /cg set ${key}: ${item.reason}${detail}`,
            );
          }
        }
        return { kind: 'error', text: `context-governance set: ${key}=${rawValue} 被拒绝: ${item.reason}${detail}` };
      }
      next[key] = parsed.value;
    }
    // 先写会话层再整体求解：<0.30 未确认会被 resolve 回退，此时撤销并明确报错。
    // 只有校验全部通过后才建桶，避免非法键留下空桶。
    const bucket = policy.sessionValues(sessionId, { create: true });
    const previous = { ...bucket };
    for (const key of Object.keys(bucket)) delete bucket[key];
    Object.assign(bucket, next);
    const resolved = policy.resolve(sessionId);
    // P3-2：只判本次会话层引入的未确认（配置层本来就 0.25 时，不该连 /cg set compact.early 都挡住）。
    const blocking = resolved.invalid.find(
      // C36：A1 层 source 现为 session:A1（历史值 session 兼容）。
      (item) => item.reason === 'low-threshold-unacked' && String(item.source).startsWith('session'),
    );
    if (blocking !== undefined) {
      for (const key of Object.keys(bucket)) delete bucket[key];
      Object.assign(bucket, previous);
      const atValue = next['compact.at'] ?? previous['compact.at'];
      return {
        kind: 'error',
        text: `context-governance set: compact.at=${atValue} 低于 0.30，` +
          '需在配置文件设 compact.lowThresholdAck=true 后重启（该确认不随会话覆盖）',
      };
    }
    for (const [key] of pairs) policy.clearSessionRejections?.(sessionId, key);
    for (const [key, rawValue] of pairs) {
      emitPolicySet(audit, { source: 'session', key, value: String(rawValue) });
    }
    return {
      kind: 'success',
      text: [
        'context-governance set',
        `applied: ${pairs.map(([key, value]) => `${key}=${value}`).join(', ')}`,
        `session: ${sessionText(bucket)}`,
        `policy: ${summarizePolicy(resolved)}`,
      ].join('\n'),
    };
  };

  return {
    definitionId: CG_COMMAND_DEFINITION_ID,
    name: CG_COMMAND_NAME,
        description: '上下文治理状态：后端/能力、策略链、记忆、上次压缩与成本、prune 成本、写盘 p50/p95、审计、纳管根清单',
    // C37⑥：`project-template` 必须在本命令的可见帮助里出现（不强制 client UI）；与 :945 的 fallback usage 同字面。
    input: { hint: 'status | status last-cost | policy show | set <key>=<value> | set reset | header on|off | profile <batch|coding|review|research>|reset | project-template [show|create compact.at=0.5|clear]（项目模板：显式创建/清除）' },
    handler: async (invocation = {}) => {
      const raw = String(invocation.rawInput ?? '').trim();
      const resolvedSessionId = typeof sessionIdOf === 'function' ? sessionIdOf(invocation) : null;
      const sessionId = typeof resolvedSessionId === 'string' && resolvedSessionId !== '' ? resolvedSessionId : null;
      const rootInfo = typeof getRootInfo === 'function' ? getRootInfo() : null;
      const identity = typeof getPersistenceIdentity === 'function' ? getPersistenceIdentity() : null;
      /**
       * 会话级写入的**唯一**审计出口（C38 真机归因）：sessionId 在这里统一注入，
       * 新增会话键只要走这里就不会漏；调用方只给业务字段。
       */
      const emitPolicySet = (sink, details) => appendPolicySet(sink, sessionId, details);
      // 1b：profile 按会话（入口为本命令；不持久化，重启回配置/默认）。
      if (raw === 'profile' || raw.startsWith('profile ')) {
        const policy = policyFor(sessionId);
        const audit = auditFor(sessionId);
        if (policy === null || typeof policy.resolve !== 'function' || typeof policy.profileInfo !== 'function') {
          return { kind: 'error', text: '[context-governance] profile layer is unavailable (policy not wired)' };
        }
        const arg = raw.slice('profile'.length).trim();
        if (arg === '' || arg === 'status') {
          const info = policy.profileInfo(sessionId);
          const suffix = sessionId === null ? '; session-level: unavailable (no session id)' : '';
          return {
            kind: 'success',
            text: `context-governance profile\nprofile: ${info.profile === '' ? '(none)' : info.profile} (source=${info.source}${suffix})`,
          };
        }
        if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
        if (arg === 'reset' || arg === 'none') {
          policy.setSessionProfile(sessionId, null);
          emitPolicySet(audit, { source: 'session', key: 'profile', value: 'reset' });
          // 不硬编码 none：清除后生效值可能是配置 profile（如 research），必须重新取。
          const info = policy.profileInfo(sessionId);
          return {
            kind: 'success',
            text: `context-governance profile\nprofile: ${info.profile === '' ? '(none)' : info.profile} (source=${info.source})`,
          };
        }
        if (!PROFILE_NAMES.includes(arg)) {
          return {
            kind: 'error',
            text: `context-governance profile: 未知档位 ${arg}（可用：${PROFILE_NAMES.join(', ')}；reset 清空）`,
          };
        }
        policy.setSessionProfile(sessionId, arg);
        emitPolicySet(audit, { source: 'session', key: 'profile', value: arg });
        return { kind: 'success', text: `context-governance profile\nprofile: ${arg} (source=session)` };
      }
      if (raw === 'header' || raw.startsWith('header ')) {
        const policy = policyFor(sessionId);
        const audit = auditFor(sessionId);
        if (policy === null || typeof policy.resolve !== 'function' || typeof policy.sessionValues !== 'function') {
          return { kind: 'error', text: '[context-governance] session layer is unavailable (policy not wired)' };
        }
        const arg = raw.slice('header'.length).trim();
        if (arg === '' || arg === 'status') {
          const resolved = policy.resolve(sessionId);
          const values = sessionId === null ? {} : policy.sessionValues(sessionId, { create: false });
          const enabled = values['header.enabled'] === undefined
            ? resolved.values['header.enabled'] !== false
            : values['header.enabled'] !== false;
          const source = sessionId === null
            ? 'config/default'
            : (values['header.enabled'] === undefined ? 'config' : 'session');
          const suffix = sessionId === null ? '; session-level: unavailable (no session id)' : '';
          return {
            kind: 'success',
            text: `context-governance header\nheader: ${enabled ? 'on' : 'off'} (source=${source}${suffix})`,
          };
        }
        if (arg === 'on' || arg === 'off') {
          if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
          const sessionValues = policy.sessionValues(sessionId, { create: true });
          sessionValues['header.enabled'] = arg === 'on';
          emitPolicySet(audit, { source: 'session', key: 'header.enabled', value: arg });
          return { kind: 'success', text: `context-governance header\nheader: ${arg} (source=session)` };
        }
        return { kind: 'error', text: 'Usage: /cg header [status|on|off]' };
      }
      if (raw === 'compact' || raw.startsWith('compact ')) {
        const policy = policyFor(sessionId);
        const audit = auditFor(sessionId);
        if (policy === null || typeof policy.resolve !== 'function' || typeof policy.sessionValues !== 'function') {
          return { kind: 'error', text: '[context-governance] session layer is unavailable (policy not wired)' };
        }
        const arg = raw.slice('compact'.length).trim();
        if (arg === '' || arg === 'status') {
          const resolved = policy.resolve(sessionId);
          const values = sessionId === null ? {} : policy.sessionValues(sessionId, { create: false });
          const on = values['compact.early.armed'] ?? (resolved?.values?.['compact.early.armed'] === true);
          const source = values['compact.early.armed'] === undefined ? 'config/default' : 'session';
          const suffix = sessionId === null ? '; session-level: unavailable (no session id)' : '';
          return { kind: 'success', text: `context-governance compact\narmed: ${on ? 'on' : 'off'} (source=${source}${suffix})` };
        }
        if (arg === 'arm' || arg === 'disarm') {
          if (sessionId === null) return { kind: 'error', text: NO_SESSION_TEXT };
          const sessionValues = policy.sessionValues(sessionId, { create: true });
          sessionValues['compact.early.armed'] = arg === 'arm';
          // 1a/B-4：审计同时写全 id（与 early-forced 等一致）+ 8 位短 id（复用 policy.shortSessionId）。
          audit?.append?.(arg === 'arm' ? 'early-armed' : 'early-disarmed', {
            source: 'session',
            sessionId,
            sessionShortId: shortSessionId(sessionId),
          });
          return { kind: 'success', text: `context-governance compact\narmed: ${arg === 'arm' ? 'on' : 'off'} (source=session)` };
        }
        return { kind: 'error', text: 'Usage: /cg compact [status|arm|disarm]' };
      }
      if (raw === 'memory' || raw.startsWith('memory ')) {
        return handleMemoryCommand(raw.slice('memory'.length).trim(), sessionId);
      }
      if (raw === 'role' || raw.startsWith('role ')) {
        return handleRoleCommand(raw.slice('role'.length).trim(), sessionId);
      }
      if (raw === 'project-template' || raw.startsWith('project-template ')) {
        return handleProjectTemplate(raw.slice('project-template'.length).trim(), sessionId);
      }
      if (raw === 'set' || raw.startsWith('set ') || raw === 'reset') {
        try {
          // P5：UI 写入口经 sessionWriteRef 调用本命令时带 `via`（来源类型），透传到 policy-set 审计。
        return await handleSet(raw === 'reset' ? 'reset' : raw.slice(3).trim(), sessionId, {
          via: typeof invocation?.via === 'string' && invocation.via !== '' ? invocation.via : null,
        });
        } catch (error) {
          return {
            kind: 'error',
            text: `[context-governance] set failed: ${String(error?.message ?? error).slice(0, 300)}`,
          };
        }
      }
      if (raw === 'policy show' || raw === 'policy') {
        const policy = policyFor(sessionId);
        if (policy === null || typeof policy.resolve !== 'function') {
          return { kind: 'error', text: '[context-governance] policy is unavailable' };
        }
        const resolved = policy.resolve(sessionId);
        const rejected = collectInvalid(policy, resolved);
        const sessionLine = sessionId === null
          ? 'session: unavailable (no session id)'
          : `session: ${formatSession(
            typeof policy.sessionValues === 'function' ? policy.sessionValues(sessionId, { create: false }) : {},
            rejectedSessionKeys(resolved),
          )}`;
        const profileLine = typeof policy.profileInfo === 'function'
          ? (() => {
            const info = policy.profileInfo(sessionId);
            return `profile: ${info.profile === '' ? '(none)' : info.profile} (source=${info.source}` +
              `${sessionId === null ? '; session-level: unavailable (no session id)' : ''})`;
          })()
          : null;
        const lines = [
          'context-governance policy',
          summarizePolicy(resolved),
          ...(profileLine === null ? [] : [profileLine]),
          `layers: ${layerChain(policy, sessionId === null ? null : (
            typeof policy.sessionValues === 'function' ? policy.sessionValues(sessionId) : {}
          ))}`,
          sessionLine,
          ...policyTable(resolved),
          ...(rejected.length > 0
            ? ['invalid:', ...rejected.map((item) =>
              `${item.key} (source=${item.source}): ${item.reason}${item.detail === undefined ? '' : ` — ${item.detail}`}`)]
            : ['invalid: none']),
        ];
        return { kind: 'success', text: lines.join('\n') };
      }
      if (raw === 'roots') {
        const rootsView = typeof getRootsView === 'function' ? getRootsView() : null;
        const rootCounts = typeof getRootCounts === 'function' ? getRootCounts() : null;
        if (rootCounts === null) return { kind: 'success', text: 'roots: unavailable' };
        return { kind: 'success', text: rootsStatusLines({ rootsView, rootCounts }).join('\n') };
      }
      if (raw === 'last-cost') {        try {
          return {
            kind: 'success',
            text: ['context-governance last-cost', costLine(currentGuard(sessionId)?.status ?? null)].join('\n'),
          };
        } catch (error) {
          return {
            kind: 'error',
            text: `[context-governance] status failed: ${String(error?.message ?? error).slice(0, 300)}`,
          };
        }
      }
      if (raw !== '' && raw !== 'status') {
        return {
          kind: 'error',
          text: 'Usage: /cg status [last-cost] | /cg roots | /cg policy show | /cg set <key>=<value> | /cg set reset | /cg set summaryReset' +
            ' | /cg header [status|on|off] | /cg compact [status|arm|disarm] | /cg profile [status|reset|<name>]' +
            ' | /cg project-template [show|create compact.at=0.5|clear]（项目模板：显式创建/清除）' +
            '   (未指定参数时等价于 /cg status)',
        };
      }
      try {
        const rootsView = typeof getRootsView === 'function' ? getRootsView() : null;
        const rootCounts = typeof getRootCounts === 'function' ? getRootCounts() : null;
        const poolStats = typeof getPoolStats === 'function' ? getPoolStats() : null;
        const diagnosticsLogFile = typeof getDiagnosticsLogFile === 'function' ? getDiagnosticsLogFile() : null;
        const diagnosticsError = typeof getDiagnosticsError === 'function' ? getDiagnosticsError() : null;
        return {
          kind: 'success',
          text: statusText({
            store: storeFor(sessionId),
            guard: currentGuard(sessionId),
            audit: auditFor(sessionId),
            rootAudit,
            rootsView,
            rootCounts,
            poolStats,
            diagnosticsLogFile,
            diagnosticsError,
            now,
            policy: policyFor(sessionId),
            earlyStatus: earlyStatusFor(sessionId),
            providerStatus: typeof getProviderStatus === 'function' ? getProviderStatus() : null,
            sessionId,
            rootInfo,
            identity,
            userStore: typeof getUserStoreDir === 'function' ? getUserStoreDir() : null,
          }),
        };
      } catch (error) {
        return {
          kind: 'error',
          text: `[context-governance] status failed: ${String(error?.message ?? error).slice(0, 300)}`,
        };
      }
    },
  };
}

/**
 * 注册到宿主命令面；失败只返回结果，不抛错。
 * @param {object} ctx
 * @param {object} options
 */
export function registerStatusCommand(ctx, options = {}) {
  const definition = createStatusCommand(options);
  try {
    const commands = typeof ctx?.get === 'function' ? ctx.get('commands') : ctx?.commands;
    if (typeof commands?.register !== 'function') {
      return { registered: false, reason: 'ctx.commands.register is unavailable' };
    }
    const dispose = commands.register(definition);
    return { registered: true, definition, dispose: typeof dispose === 'function' ? dispose : null };
  } catch (error) {
    return {
      registered: false,
      reason: String(error?.message ?? error).slice(0, 300),
      definition,
    };
  }
}
