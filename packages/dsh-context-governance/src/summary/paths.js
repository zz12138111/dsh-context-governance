/**
 * 摘要域根目录的真实身份归一。
 *
 * 反例（独立复核 P1-2）：同一真实目录经 junction 路径别名访问时，仅 path.resolve
 * 会得到两个不同字符串 → 进程内队列和命名管道锁的 key 不同 → 双写者、generation 相同、
 * 丢更新。这里统一以 fs.realpath 归一，队列/锁/文件读写都使用同一个 canonical 根。
 *
 * - 已存在根：realpath 直接得到真实路径（Windows junction/symlink 会解析）。
 * - 根尚不存在：向上找最近存在祖先 realpath，拼回缺失尾段（父目录是 junction 也能解析）。
 *   这里不创建目录；真正写文件时 mkdir 走的是已归一的 canonical 路径。
 * - 大小写：Windows 下用于 key 的路径再 toLowerCase（文件系统大小写不敏感）。
 * - 任何 realpath/stat 失败 → 结构化失败，调用方 fail-closed，不回退到别名路径。
 */

import path from 'node:path';
import { nodeIo } from './atomic.js';

/** Windows 路径大小写归一（仅用于比较/key，不改真实读写路径）。 */
export function normalizeRootKey(rootDir) {
  const resolved = path.resolve(rootDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 从尚不存在的路径向上找最近存在祖先：realpath(祖先) + 缺失尾段。
 * @returns {Promise<{ok:true,path:string} | {ok:false, reason:string, code?:string}>}
 */
async function resolveMissingPath(input, io) {
  let cursor = input;
  const tail = [];
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return { ok: false, reason: 'root-canonicalize-failed', code: 'ENOENT' };
    tail.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const ancestorReal = await io.realpath(cursor);
      const stat = await io.stat(ancestorReal, { bigint: true });
      if (typeof stat?.isDirectory !== 'function' || !stat.isDirectory()) {
        return { ok: false, reason: 'root-not-directory' };
      }
      return { ok: true, path: path.join(ancestorReal, ...tail) };
    } catch (error) {
      const code = error?.code ?? 'UNKNOWN';
      if (code === 'ENOENT') continue;
      return { ok: false, reason: 'root-canonicalize-failed', code };
    }
  }
}

/**
 * @returns {Promise<{ok:true, root:string, key:string, exists:boolean}
 *   | {ok:false, reason:string, code?:string}>}
 *   root：真实 canonical 目录路径（用于文件读写与锁 key）；key：大小写归一的 key。
 *   exists=false 表示根还没创建，root 是「已归一祖先 + 未创建尾段」。
 */
export async function canonicalRootInfo(rootDir, io = nodeIo) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) return { ok: false, reason: 'invalid-root' };
  const input = path.resolve(rootDir);
  let real;
  let exists = true;
  try {
    real = await io.realpath(input);
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    if (code !== 'ENOENT') return { ok: false, reason: 'root-canonicalize-failed', code };
    exists = false;
    const resolved = await resolveMissingPath(input, io);
    if (!resolved.ok) return resolved;
    real = resolved.path;
  }
  if (exists) {
    try {
      const stat = await io.stat(real, { bigint: true });
      if (typeof stat?.isDirectory !== 'function' || !stat.isDirectory()) {
        return { ok: false, reason: 'root-not-directory' };
      }
    } catch (error) {
      return { ok: false, reason: 'root-stat-failed', code: error?.code ?? 'UNKNOWN' };
    }
  }
  return { ok: true, root: real, key: normalizeRootKey(real), exists };
}
