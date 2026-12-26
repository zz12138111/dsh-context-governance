/**
 * 摘要保留设置（T 天 / N 条）的 HTTP 读写路由（REQ-20261225-01 FR-24～FR-32）。
 *
 * - 唯一数据源：共享受理服务 → 摘要 core 的 per-session retention.json（绝不写 A1/A2/plugin）。
 * - 安全边界与既有 session-policy 写路由一致：只接受 loopback + JSON + 同源或合法 CSRF 凭据；
 *   显式跨源一律拒绝。GET 只读同会话的两个设置值；不返回正文、路径或摘要。
 * - T/N 只收规范十进制正整数字符串，原样透传与回显（不 Number/parseInt/trim）。
 * - 半提交如实返回：`ok:false` + 独立 `retentionCommitted` / `cleanupCommitted` / `changed` / `committed`。
 */

import {
  SESSION_ID_PATTERN,
  isLoopbackRequest,
  hasExplicitCrossOrigin,
  successVia,
} from './session-policy-route.js';

export const SUMMARY_RETENTION_PATH = '/context-governance/summary-retention';

/**
 * 传输层防 DoS 上限（不是 T/N 的业务上限）：1 MiB JSON 足以容纳约百万位的单个 T 或 N，
 * 远高于旧 4 KiB；仅保护进程内存/锁持有时间，规范十进制原串本身不做任何数值/长度截断。
 * 极大值（超过此请求体大小）会被 413 拒绝，这是协议上限而非业务校验，需求如需更大值须调整本上限。
 */
export const SUMMARY_RETENTION_MAX_BODY_BYTES = 1024 * 1024;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/;

function writeJson(res, status, payload) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  } catch {
    /* 连接已关：不影响其它请求 */
  }
}

async function readJsonBody(req, maxBytes) {
  if (req?.body !== undefined && req.body !== null && typeof req.body === 'object') return req.body;
  if (typeof req?.[Symbol.asyncIterator] !== 'function') return {};
  // 有 content-length 且已超限：立即拒绝，不读取/缓冲。其余按流累计到上限（超限即停，不无限收集）。
  const declared = Number(req?.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) {
      chunks.length = 0;
      return null;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function retentionView(result) {
  const view = {
    ok: result?.ok === true,
    status: typeof result?.status === 'string' ? result.status : (result?.ok === true ? 'success' : 'failure'),
    T: typeof result?.T === 'string' ? result.T : null,
    N: typeof result?.N === 'string' ? result.N : null,
    explicitT: result?.explicitT === true,
    explicitN: result?.explicitN === true,
  };
  if (result?.ok !== true) {
    if (typeof result?.reason === 'string') view.error = result.reason;
    if (typeof result?.detail === 'string') view.detail = result.detail;
    if (result?.retentionCommitted !== undefined) view.retentionCommitted = result.retentionCommitted;
    if (result?.cleanupCommitted !== undefined) view.cleanupCommitted = result.cleanupCommitted;
    if (result?.committed !== undefined) view.committed = result.committed;
    if (result?.changed !== undefined) view.changed = result.changed;
    if (Array.isArray(result?.removed)) view.removed = result.removed.length;
  } else {
    view.retentionCommitted = result.retentionCommitted;
    view.cleanupCommitted = result.cleanupCommitted;
    view.committed = result.committed;
    view.changed = result.changed;
    view.removed = Array.isArray(result.removed) ? result.removed.length : 0;
  }
  return view;
}

/**
 * @param {{getRetention: Function, setRetention: Function, resetRetention: Function,
 *   onError?: Function, maxBytes?: number, csrfToken?: string|null}} deps
 * @returns {(req:any,res:any)=>Promise<void>}
 */
export function createSummaryRetentionHandler({
  getRetention,
  setRetention,
  resetRetention,
  restoreDefaults = null,
  onError = null,
  maxBytes = SUMMARY_RETENTION_MAX_BODY_BYTES,
  csrfToken = null,
} = {}) {
  const bodyLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : SUMMARY_RETENTION_MAX_BODY_BYTES;
  return async (req, res) => {
    const fail = (error) => { try { onError?.(error); } catch { /* ignore */ } };
    if (req?.method === 'GET') {
      if (isLoopbackRequest(req) !== true) { writeJson(res, 403, { ok: false, error: 'not-loopback' }); return; }
      let sessionId = null;
      try {
        const url = new URL(String(req?.url ?? ''), 'http://127.0.0.1');
        sessionId = url.searchParams.get('session');
      } catch {
        sessionId = null;
      }
      if (typeof sessionId !== 'string' || SESSION_ID_PATTERN.test(sessionId) !== true) {
        writeJson(res, 400, { ok: false, error: 'invalid-session' });
        return;
      }
      if (typeof getRetention !== 'function') { writeJson(res, 503, { ok: false, error: 'read-unavailable' }); return; }
      try {
        const result = await getRetention(sessionId);
        if (result?.ok !== true) {
          writeJson(res, 503, { ...retentionView(result), ok: false, error: 'read-failed' });
          return;
        }
        writeJson(res, 200, {
          ok: true, T: result.T, N: result.N,
          explicitT: result.explicitT === true, explicitN: result.explicitN === true,
          scope: 'session',
        });
      } catch (error) {
        fail(error);
        writeJson(res, 500, { ok: false, error: 'internal' });
      }
      return;
    }
    if (req?.method !== 'POST') {
      try { res.writeHead(405, { allow: 'GET, POST' }); res.end(); } catch { /* ignore */ }
      return;
    }
    if (isLoopbackRequest(req) !== true) { writeJson(res, 403, { ok: false, error: 'not-loopback' }); return; }
    if (hasExplicitCrossOrigin(req)) { writeJson(res, 403, { ok: false, error: 'cross-origin' }); return; }
    const via = successVia(req, csrfToken);
    if (via === null) { writeJson(res, 403, { ok: false, error: 'missing-proof' }); return; }
    if (String(req?.headers?.['content-type'] ?? '').toLowerCase().includes('application/json') !== true) {
      writeJson(res, 415, { ok: false, error: 'json-required' }); return;
    }
    if (typeof setRetention !== 'function' || typeof resetRetention !== 'function') {
      writeJson(res, 503, { ok: false, error: 'write-unavailable' }); return;
    }
    const body = await readJsonBody(req, bodyLimit);
    if (body === null) { writeJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
    if (body === undefined) { writeJson(res, 400, { ok: false, error: 'invalid-json' }); return; }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { ok: false, error: 'invalid-body' }); return;
    }
    if (Object.hasOwn(body, 'action')) {
      const actionKeys = Object.keys(body);
      if (body.action !== 'reset-explicit-defaults'
        || actionKeys.some((key) => key !== 'action' && key !== 'retry')
        || (body.retry !== undefined && (!Array.isArray(body.retry) || body.retry.length > 10000))) {
        writeJson(res, 400, { ok: false, error: 'invalid-fields' }); return;
      }
      if (typeof restoreDefaults !== 'function') {
        writeJson(res, 503, { ok: false, error: 'recovery-unavailable' }); return;
      }
      try {
        const result = await restoreDefaults(body.retry === undefined ? {} : { retry: body.retry });
        writeJson(res, 200, result ?? { ok: false, status: 'unknown' });
      } catch (error) {
        fail(error);
        writeJson(res, 500, { ok: false, status: 'unknown', error: 'internal' });
      }
      return;
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (SESSION_ID_PATTERN.test(sessionId) !== true) { writeJson(res, 400, { ok: false, error: 'invalid-session' }); return; }
    const keys = Object.keys(body);
    const allowed = new Set(['sessionId', 'T', 'N', 'reset']);
    if (keys.some((key) => allowed.has(key) !== true)) { writeJson(res, 400, { ok: false, error: 'invalid-fields' }); return; }
    const wantsReset = body.reset === true;
    if (body.reset !== undefined && typeof body.reset !== 'boolean') { writeJson(res, 400, { ok: false, error: 'invalid-reset' }); return; }
    if (wantsReset) {
      if (body.T !== undefined || body.N !== undefined) { writeJson(res, 400, { ok: false, error: 'invalid-fields' }); return; }
      try {
        const result = await resetRetention(sessionId, { via });
        if (result?.ok === true) { writeJson(res, 200, { ...retentionView(result), via }); return; }
        writeJson(res, 409, { ...retentionView(result), via });
      } catch (error) {
        fail(error);
        writeJson(res, 500, { ok: false, error: 'internal' });
      }
      return;
    }
    const values = {};
    if (body.T !== undefined) {
      if (typeof body.T !== 'string' || POSITIVE_DECIMAL.test(body.T) !== true) {
        writeJson(res, 400, { ok: false, error: 'invalid-T', detail: 'positive decimal string required' }); return;
      }
      values.T = body.T;
    }
    if (body.N !== undefined) {
      if (typeof body.N !== 'string' || POSITIVE_DECIMAL.test(body.N) !== true) {
        writeJson(res, 400, { ok: false, error: 'invalid-N', detail: 'positive decimal string required' }); return;
      }
      values.N = body.N;
    }
    if (Object.keys(values).length === 0) { writeJson(res, 400, { ok: false, error: 'invalid-values' }); return; }
    try {
      const result = await setRetention(sessionId, values, { via });
      if (result?.ok === true) { writeJson(res, 200, { ...retentionView(result), via }); return; }
      writeJson(res, 409, { ...retentionView(result), via });
    } catch (error) {
      fail(error);
      writeJson(res, 500, { ok: false, error: 'internal' });
    }
  };
}

/** 与会话写路由同写法：`ctx.inject(['webServer'], ...)`，dispose 随 effect 回收。 */
export function mountSummaryRetentionRoute(ctx, {
  getRetention,
  setRetention,
  resetRetention,
  restoreDefaults = null,
  onError = null,
  path = SUMMARY_RETENTION_PATH,
  csrfToken = null,
} = {}) {
  const handler = createSummaryRetentionHandler({ getRetention, setRetention, resetRetention, restoreDefaults, onError, csrfToken });
  const mount = (host) => {
    if (host === null || host === undefined || typeof host.webServer?.register !== 'function') return false;
    try {
      const dispose = host.webServer.register({ kind: 'exact', path, handler });
      if (typeof dispose === 'function' && typeof host.effect === 'function') {
        host.effect(() => () => { try { dispose(); } catch { /* ignore */ } }, 'context-governance: summary-retention route');
      }
      return true;
    } catch {
      return false;
    }
  };
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => { mount(scoped); });
    return true;
  }
  return mount(ctx);
}
