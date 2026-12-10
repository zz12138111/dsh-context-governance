/**
 * 根标识与路径归一（P1 / 需求「多根通用性」第 1、7、9 条）。
 *
 * 三层身份：
 * - `canonicalRoot`：realpath（存在时）+ Windows 盘符大写 + UNC/`\\?\` 前缀归一；
 * - `platformFold`：Windows 小写、POSIX 原样（比较/hash 用）；
 * - `rootId`：`sha256(platformFold(canonicalRoot)).slice(0, 16)`，**根的唯一标识**；
 *   `name`/`project` 只做展示，不用于区分（防两个 `tools` 目录撞账本/记忆）。
 *
 * 本模块只读文件系统（existsSync/realpathSync），**不写、不扫描目录**。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';


/** rootId 默认十六进制长度（64 bit）；碰撞时按 ROOT_ID_HEX_LENGTHS 递增。 */
export const ROOT_ID_HEX = 16;
export const ROOT_ID_HEX_LENGTHS = Object.freeze([16, 20, 24, 32, 64]);

/** 去掉 Windows 长路径/UNC 前缀：`\\?\C:\x` → `C:\x`，`\\?\UNC\srv\share` → `\\srv\share`。 */
export function stripLongPathPrefix(value) {
  if (typeof value !== 'string' || value === '') return value;
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\/i.test(value)) return value.slice(4);
  return value;
}

/**
 * 绝对路径归一：resolve → realpath（存在时）→ 盘符大写。
 * 非法/空返回 null（不抛错）。
 */
export function normalizeRootPath(candidate) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (trimmed === '') return null;
  let resolved;
  try {
    resolved = path.resolve(stripLongPathPrefix(trimmed));
  } catch {
    return null;
  }
  if (!path.isAbsolute(resolved)) return null;
  try {
    if (fs.existsSync(resolved)) resolved = stripLongPathPrefix(fs.realpathSync.native(resolved));
  } catch {
    /* 保留 resolve 结果 */
  }
  if (!path.isAbsolute(resolved)) return null;
  if (process.platform === 'win32' && /^[a-z]:/.test(resolved)) {
    resolved = `${resolved[0].toUpperCase()}${resolved.slice(1)}`;
  }
  return resolved;
}

/** 平台折叠：Windows 小写；POSIX 原样。 */
export function platformFold(value) {
  if (typeof value !== 'string') return '';
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 默认 hash：SHA-256 十六进制。测试可注入短 hash 模拟碰撞。 */
export function defaultRootHash(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** rootId = path hash；不以路径串做键（需求 :472）。 */
export function rootIdOf(canonicalRoot, { length = ROOT_ID_HEX, hashFn = defaultRootHash } = {}) {
  if (typeof canonicalRoot !== 'string' || canonicalRoot.trim() === '') return '';
  const digest = hashFn(platformFold(canonicalRoot));
  if (typeof digest !== 'string' || digest.length === 0) return '';
  const size = Math.min(Math.max(Number(length) || ROOT_ID_HEX, 4), digest.length);
  return digest.slice(0, size);
}

/** 展示名：basename；盘符根 `C:\` → `C:`，UNC 根取 share 名。 */
export function rootNameOf(canonicalRoot) {
  if (typeof canonicalRoot !== 'string' || canonicalRoot === '') return '';
  const base = path.basename(canonicalRoot);
  if (base !== '') return base;
  if (/^[A-Za-z]:[\\/]?$/.test(canonicalRoot)) return canonicalRoot.slice(0, 2).toUpperCase();
  const parts = canonicalRoot.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : canonicalRoot;
}

/** 路径相等（Windows 大小写不敏感）。 */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  let a;
  let b;
  try {
    a = platformFold(path.resolve(left));
    b = platformFold(path.resolve(right));
  } catch {
    return false;
  }
  return a === b;
}

/** child 是否等于 parent 或位于 parent 之下（大小写按平台归一）。 */
export function isWithin(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false;
  let a;
  let b;
  try {
    a = platformFold(path.resolve(parent));
    b = platformFold(path.resolve(child));
  } catch {
    return false;
  }
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : `${a}${path.sep}`);
}

/** cwd 是否等于根或位于根之下。 */
export function cwdWithinRoot(cwd, root) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return false;
  return isWithin(root, cwd);
}

/**
 * 按会话 cwd 上溯最近的含 `.git` 祖先（`.git` 文件或目录都算，worktree 兼容）。
 * cwd 先 realpath（符号链接/junction 按真实路径判根）；结果再过 normalizeRootPath。
 * 找不到/结果落在 exclude（DSH home）内返回 null。
 *
 * 注：v3 冻结口径下，显式 `configRoot` 的强制合并由 registry 先判定（configRoot 非空且
 * cwd 在其下 → 直接用 configRoot，嵌套 .git 不另立根）；本函数只做纯 `.git` 上溯。
 *
 * @param {string} cwd
 * @param {{exclude?: string|null}} [options]
 */
export function inferRootFromCwd(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null;
  const exclude = typeof options?.exclude === 'string' && options.exclude.trim() !== ''
    ? options.exclude.trim()
    : null;
  let current;
  try {
    current = path.resolve(stripLongPathPrefix(cwd.trim()));
  } catch {
    return null;
  }
  try {
    if (fs.existsSync(current)) current = stripLongPathPrefix(fs.realpathSync.native(current));
  } catch {
    /* 用 resolve 结果继续上溯 */
  }
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        const root = normalizeRootPath(current);
        if (root === null) return null;
        if (exclude !== null && isWithin(exclude, root)) return null;
        return root;
      }
    } catch {
      /* 不是 git 根，继续上溯 */
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/**
 * C36 ①：无 .git 会话的根归属——cwd realpath 归一即为根（不要求 .git）。
 *
 * cwd 存在且可读 → realpath(cwd) 归一后作为记忆/审计归属与项目默认值分组；
 * 不存在/不可读 → null（调用方标 root-unresolved，压缩与审计仍按会话管）。
 *
 * @param {string} cwd
 * @param {{exclude?: string|null}} [options]
 * @returns {string|null}
 */
export function inferCwdRoot(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null;
  const exclude = typeof options?.exclude === 'string' && options.exclude.trim() !== ''
    ? options.exclude.trim()
    : null;
  let resolved;
  try {
    resolved = stripLongPathPrefix(path.resolve(stripLongPathPrefix(cwd.trim())));
  } catch {
    return null;
  }
  let real;
  try {
    if (!fs.existsSync(resolved)) return null;
    real = stripLongPathPrefix(fs.realpathSync.native(resolved));
  } catch {
    return null;
  }
  try {
    fs.accessSync(real, fs.constants.R_OK);
  } catch {
    return null;
  }
  const root = normalizeRootPath(real);
  if (root === null) return null;
  if (exclude !== null && isWithin(exclude, root)) return null;
  return root;
}

/**
 * 1.1.1 R1：attach 阶段的根推断口径 = **`.git` 优先，无 `.git` 时 cwd realpath 即根**。
 *
 * 为什么需要它：1.1.0 的首次挂载只调 `inferRootFromCwd`（纯 `.git` 上溯），
 * 全新空目录（无 `.git`）会返回 null → 根永远未知，`docs/适用范围与已知限制.md`
 * 承诺的「无 `.git` 不影响受治」未兑现。本函数补上 C36 ① 的回退分支。
 *
 * 语义保证：
 * - 有 `.git` 祖先 → 与旧行为完全一致（回落到该仓根，不会退化成 cwd）；
 * - 无 `.git` → 用 cwd realpath 归一（与 `inferCwdRoot` 同口径，含 home 排除）；
 * - cwd 为空/不存在/不可读/落在 exclude 内 → null（调用方继续 `no-project-root`）。
 *
 * @param {string} cwd
 * @param {{exclude?: string|null}} [options]
 * @returns {string|null}
 */
export function inferAttachRoot(cwd, options = {}) {
  const gitRoot = inferRootFromCwd(cwd, options);
  if (gitRoot !== null) return gitRoot;
  return inferCwdRoot(cwd, options);
}

/**
 * 1.1.1 R5①：UI 保存（`POST /context-governance/session-policy`）时，会话根的**审计原因码**。
 *
 * 背景：UI 写入口只带 `sessionId`、不带 cwd，`resolveSessionRoot` 无法归类到受管根时会回落主根审计；
 * 旧实现对此**不静默**——值照写，但审计上看不出"这笔为什么落主根"。本函数把判定抽成纯函数：
 * - 受管根（`status === 'managed'` 且有 entry） → 返回 `null`（无需补发）
 * - 无法归根（resolved 为 null 或 entry 为 null） → `'no-pin-or-cwd'`
 * - 有 entry 但未受管（如 fail-closed / 域外） → `'unmanaged-root'`
 *
 * @param {{status?: string, entry?: object|null}|null} resolved
 * @returns {string|null}
 */
export function uiSaveRootAuditReason(resolved) {
  if (resolved === null || resolved === undefined) return 'no-pin-or-cwd';
  if (resolved.entry === null || resolved.entry === undefined) return 'no-pin-or-cwd';
  if (resolved.status !== 'managed') return 'unmanaged-root';
  return null;
}

/**
 * 1.1.1 R5①：把"UI 保存补发 root-unresolved"的**接线**抽成可测函数（index.js 调用它）。
 *
 * 为什么单独导出：只测纯函数 reason 不够——若 index.js 里那 6 行接线被删、或条件写反，
 * 纯函数用例仍全绿。本函数承载"判定 + 落审计"两步，配合 `src/index.js` 的调用点守卫，
 * 让"删掉调用"也会变红。
 *
 * @param {{sessionId: string, resolved: object|null, rootAudit: {append?: Function}|null}} input
 * @returns {string|null} 实际写入的 reason（未写为 null）
 */
export function applyUiSaveRootAudit({ sessionId, resolved, rootAudit } = {}) {
  const reason = uiSaveRootAuditReason(resolved);
  if (reason === null) return null;
  try {
    rootAudit?.append?.('root-unresolved', { sessionId, cwd: '', reason });
  } catch {
    /* 审计失败不影响写入结果 */
  }
  return reason;
}
