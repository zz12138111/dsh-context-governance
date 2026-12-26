/**
 * 摘要域会话锁：进程内每会话 FIFO 队列 + Windows 命名管道跨进程互斥。
 *
 * 为什么用命名管道而不是 PID 锁文件：
 * - 锁归完整会话私有域（rootDir 绝对路径 + 完整 sessionId 的 SHA-256 派生管道名）。
 * - 命名管道由操作系统持有：进程崩溃/被杀时内核回收，不存在“旧 PID 留下的锁文件”
 *   被误判陈旧、也不存在心跳过期就抢锁导致双写者的问题。
 * - 同名管道只允许一个 listener（Node/Windows 实测 EADDRINUSE），后到者退避重试。
 * 本模块仅支持 win32（本机 DSH 平台）；其他平台明确返回 unsupported-platform，不假装加锁。
 *
 * 注意：公共 store 方法不可重入（持锁后再次调用会排队直到超时）。
 */

import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalRootInfo } from './paths.js';

const queues = new Map();

function normalizeRoot(rootDir) {
  const resolved = path.resolve(rootDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 进程内队列键。 */
export function summaryLockScope(rootDir, sessionId) {
  return `${normalizeRoot(rootDir)}\u0000${sessionId}`;
}

/** 命名管道名（完整会话私有；包含 rootDir 绝对路径，防止不同根串锁）。 */
export function summaryPipeName(rootDir, sessionId) {
  const digest = createHash('sha256')
    .update(`${normalizeRoot(rootDir)}\u0000${sessionId}`, 'utf8')
    .digest('hex');
  return `\\\\.\\pipe\\dsh-cg-summary-${digest}`;
}

/**
 * 同一进程内（同模块实例）的每会话 FIFO 队列。
 * 任务抛错不会阻断队列；返回的 promise 与 task 结果/异常一致。
 */
export function withInProcessQueue(scope, task) {
  const previous = queues.get(scope) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(scope, tail);
  tail.then(() => {
    if (queues.get(scope) === tail) queues.delete(scope);
  });
  return run;
}

function listenOnce(pipeName, netModule) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = netModule.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.destroy();
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      resolve(result);
    };
    const onError = (error) => {
      try {
        server.close();
      } catch {
        /* listen 失败时 close 可能抛 ERR_SERVER_NOT_RUNNING，忽略 */
      }
      finish({ ok: false, code: error?.code ?? 'UNKNOWN' });
    };
    const onListening = () => {
      server.on('error', () => {});
      finish({ ok: true, server, sockets });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(pipeName);
  });
}

function closeServer(server, sockets) {
  return new Promise((resolve) => {
    try {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 取得某会话的跨进程锁（同时是进程内队列之后的最终互斥）。
 * 不推断 PID 存活；持有进程死亡由 OS 释放管道。
 *
 * @returns {Promise<{ok:true, release:()=>Promise<void>} | {ok:false, reason:string, code?:string}>}
 */
export async function acquireSummaryLock({
  rootDir,
  sessionId,
  timeoutMs = 20000,
  netModule = net,
  sleep = defaultSleep,
  now = Date.now,
  io,
} = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported-platform' };
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, reason: 'invalid-session' };
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return { ok: false, reason: 'invalid-timeout' };
  // 同一真实目录的 junction 别名必须落到同一管道名；解析失败 fail-closed，不退回别名 key。
  const canon = await canonicalRootInfo(rootDir, io);
  if (!canon.ok) return { ok: false, reason: 'lock-error', code: canon.code ?? canon.reason };
  const pipeName = summaryPipeName(canon.key, sessionId);
  const deadline = now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    const result = await listenOnce(pipeName, netModule);
    if (result.ok) {
      const { server, sockets } = result;
      let released = false;
      return {
        ok: true,
        release: async () => {
          if (released) return;
          released = true;
          await closeServer(server, sockets);
        },
      };
    }
    if (result.code !== 'EADDRINUSE') {
      return { ok: false, reason: 'lock-error', code: result.code };
    }
    if (now() >= deadline) return { ok: false, reason: 'lock-timeout' };
    attempt += 1;
    const delay = Math.min(30, 2 + attempt * 2) + Math.floor(Math.random() * 3);
    await sleep(delay);
  }
}
