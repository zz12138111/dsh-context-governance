/**
 * 摘要域的原子文件提交原语（与普通 MemoryStore 的 atomic.js 完全独立）。
 *
 * 单次提交只写一个 canonical 文件：
 *   同目录 temp（wx 独占创建）→ 完整 writeFile → temp handle.sync() → close
 *   → rename(temp, canonical) → 回读逐字节核对 → 尝试目录 fsync。
 *
 * 不写 .bak、不留旧代副本；temp 从不被读侧当记录。
 * temp 清理失败不得静默：sweepTemps 返回结构化 {ok, removed, failed, readdirError}；
 * commitFileAtomic 失败结果携带 tempRemoved / tempErrorCode / tempName（名字无正文）。
 * 本模块不判断“提交结果”，只回报阶段/错误码，由 store.js 做旧代/新代对账。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

let tempCounter = 0;

/** 可注入 I/O 面（默认真实 Node fs）。 */
export const nodeIo = Object.freeze({
  mkdir: (dir, options) => fs.mkdir(dir, options),
  open: (file, flags) => fs.open(file, flags),
  rename: (from, to) => fs.rename(from, to),
  readFile: (file, encoding) => fs.readFile(file, encoding),
  readdir: (dir) => fs.readdir(dir),
  rm: (file, options) => fs.rm(file, options),
  realpath: (file) => fs.realpath(file),
  stat: (file, options) => fs.stat(file, options),
});

const UNSUPPORTED_DIRECTORY_SYNC = new Set(['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
const TEMP_NAME = /^\.tmp-(?:state|retention)\.json-\d+-\d+-[0-9a-f]{8}$/;

function nextTempPath(file) {
  tempCounter += 1;
  return path.join(
    path.dirname(file),
    `.tmp-${path.basename(file)}-${process.pid}-${tempCounter}-${randomBytes(4).toString('hex')}`,
  );
}

/**
 * 清掉本会话目录内此前崩溃遗留的 temp（从不读取其内容）。
 * 调用方必须已持有该会话锁。不抛异常；所有失败都结构化返回，调用方不得忽略。
 *
 * @returns {Promise<{ok:boolean, removed:number,
 *   residual:Array<{name:string, code:string, phase:'rm'|'verify'}>, readdirError:string|null}>}
 *   - 目录不存在（ENOENT）：视为无残留，ok:true。
 *   - readdir 其它失败：ok:false, readdirError, removed:0（无法确认清掉）。
 *   - 不论某个 rm 是否抛错，全部 rm 尝试后都对整目录再 readdir 复核；removed 只数
 *     「复核时确实不在」的；复核时仍存在的全部进 residual：
 *       · 该名字 rm 抛过错 → {phase:'rm', code:<rm 错误码>}（即使它是 no-op，也不再重复列 verify）
 *       · 该名字 rm 返回成功但仍在 → {phase:'verify', code:'TEMP_REMAINS'}
 *       · 复核时新出现的 temp 也进 residual（verify）。
 *   - 复核 readdir 本身失败：无法确认任何清理，ok:false、removed:0、residual 列出未确认的名字。
 */
export async function sweepTemps(dir, io = nodeIo) {
  let names;
  try {
    names = await io.readdir(dir);
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    if (code === 'ENOENT') return { ok: true, removed: 0, residual: [], readdirError: null };
    return { ok: false, removed: 0, residual: [], readdirError: code };
  }
  const matched = names.filter((name) => TEMP_NAME.test(name));
  if (matched.length === 0) return { ok: true, removed: 0, residual: [], readdirError: null };
  const rmErrors = new Map();
  for (const name of matched) {
    try {
      await io.rm(path.join(dir, name), { force: true });
    } catch (error) {
      rmErrors.set(name, error?.code ?? 'UNKNOWN');
    }
  }
  // 复核：rm 返回成功不代表文件一定不在（注入或异常 FS）；且必须对整目录复核，
  // 不能因另一个名字 rm 抛错就跳过 —— 否则 no-op 的 rm 会被误计为已清。
  let after;
  try {
    after = await io.readdir(dir);
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    const residual = matched.map((name) => (rmErrors.has(name)
      ? { name, code: rmErrors.get(name), phase: 'rm' }
      : { name, code, phase: 'verify' }));
    return { ok: false, removed: 0, residual, readdirError: code };
  }
  const present = new Set(after.filter((name) => TEMP_NAME.test(name)));
  const residual = [];
  for (const name of present) {
    if (rmErrors.has(name)) residual.push({ name, code: rmErrors.get(name), phase: 'rm' });
    else residual.push({ name, code: 'TEMP_REMAINS', phase: 'verify' });
  }
  const removed = matched.filter((name) => !present.has(name)).length;
  return { ok: residual.length === 0, removed, residual, readdirError: null };
}

async function syncDirectory(dir, io) {
  let handle = null;
  try {
    handle = await io.open(dir, 'r');
    await handle.sync();
    return { status: 'synced' };
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    if (UNSUPPORTED_DIRECTORY_SYNC.has(code)) return { status: 'unsupported', code };
    return { status: 'failed', code };
  } finally {
    try {
      await handle?.close();
    } catch {
      /* 目录句柄关闭失败不影响已完成的 rename 判定 */
    }
  }
}

/**
 * 原子写一个 canonical 文件并做写后核对。
 *
 * @returns {Promise<
 *   | {ok:true, directorySync:'synced'|'unsupported', directorySyncCode?:string}
 *   | {ok:false, renamed:false, phase:string, code:string, tempRemoved:boolean}
 *   | {ok:false, renamed:true, phase:string, reason:string, code?:string}
 * >}
 * `renamed:false` 只说明 rename 调用没有成功返回；rename 是否其实生效由调用方回读对账。
 */
export async function commitFileAtomic(file, data, io = nodeIo) {
  const dir = path.dirname(file);
  const temp = nextTempPath(file);
  let handle = null;
  let tempCreated = false;
  let phase = 'mkdir';
  try {
    await io.mkdir(dir, { recursive: true });
    phase = 'open-temp';
    handle = await io.open(temp, 'wx');
    tempCreated = true;
    phase = 'write-temp';
    await handle.writeFile(data, 'utf8');
    phase = 'sync-temp';
    await handle.sync();
    phase = 'close-temp';
    const closing = handle;
    handle = null;
    await closing.close();
    phase = 'rename';
    await io.rename(temp, file);
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
    }
    let tempRemoved = true;
    let tempErrorCode;
    let tempReaddirError = null;
    const tempResidual = [];
    if (tempCreated) {
      try {
        await io.rm(temp, { force: true });
      } catch (error) {
        tempRemoved = false;
        tempErrorCode = error?.code ?? 'UNKNOWN';
        tempResidual.push({ name: path.basename(temp), code: tempErrorCode, phase: 'rm' });
      }
      if (tempRemoved) {
        // rm 声称成功后再核实一遍：文件仍在（或被替换回同名）则不得声称已清。
        try {
          const after = await io.readdir(dir);
          if (after.includes(path.basename(temp))) {
            tempRemoved = false;
            tempErrorCode = 'TEMP_REMAINS';
            tempResidual.push({ name: path.basename(temp), code: 'TEMP_REMAINS', phase: 'verify' });
          }
        } catch (error) {
          tempRemoved = false;
          tempErrorCode = error?.code ?? 'UNKNOWN';
          tempReaddirError = tempErrorCode;
        }
      }
    }
    const tempCleanup = {
      ok: tempRemoved && tempReaddirError === null,
      complete: tempRemoved && tempReaddirError === null,
      removed: tempCreated && tempRemoved ? 1 : 0,
      residual: tempResidual,
      readdirError: tempReaddirError,
    };
    return {
      ok: false,
      renamed: false,
      phase,
      code: error?.code ?? 'UNKNOWN',
      tempRemoved,
      tempCreated,
      ...(tempErrorCode === undefined ? {} : { tempErrorCode }),
      ...(tempCreated ? { tempName: path.basename(temp) } : {}),
      tempCleanup,
    };
  }

  // rename 已返回成功。先回读逐字节核对，再做目录持久化尝试。
  const noTemp = { ok: true, complete: true, removed: 0, residual: [], readdirError: null };
  let readback;
  try {
    readback = await io.readFile(file, 'utf8');
  } catch (error) {
    return { ok: false, renamed: true, phase: 'readback', reason: 'readback-unreadable', code: error?.code ?? 'UNKNOWN', tempRemoved: true, tempCleanup: noTemp };
  }
  if (readback !== data) {
    return { ok: false, renamed: true, phase: 'readback', reason: 'readback-mismatch', tempRemoved: true, tempCleanup: noTemp };
  }
  const dirSync = await syncDirectory(dir, io);
  if (dirSync.status === 'failed') {
    return { ok: false, renamed: true, phase: 'dir-sync', reason: 'directory-sync-failed', code: dirSync.code, tempRemoved: true, tempCleanup: noTemp };
  }
  return {
    ok: true,
    directorySync: dirSync.status,
    ...(dirSync.code === undefined ? {} : { directorySyncCode: dirSync.code }),
    tempCleanup: noTemp,
  };
}
