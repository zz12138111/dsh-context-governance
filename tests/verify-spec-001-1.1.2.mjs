#!/usr/bin/env node
/**
 * verify-spec-001-1.1.2.mjs —— 把 specs/001-1.1.2-deferred-items/spec.md 的 Success Criteria
 * 落成"会红"的可执行断言。
 *
 * 用法：
 *   node tests/verify-spec-001-1.1.2.mjs                 # 用 dist\ 的默认产物
 *   node tests/verify-spec-001-1.1.2.mjs --zip=<path>    # 指定 zip（否证演示用）
 *   node tests/verify-spec-001-1.1.2.mjs --tgz=<path>    # 指定 tarball（否证演示用）
 *
 * 输出：每条 SC 一行 `SC-00x: PASS|FAIL|BLOCKED(<原因>)`，随后缩进给出读数；
 *       末三行 `SUMMARY: PASS=n FAIL=n BLOCKED=n`、`RESULT: PASS|FAIL`、`EXIT: <n> (<含义>)`。
 *
 * ## 退出码（三态，避免"跑了但没跑全"与"全跑通"混用同一个 0）
 *   0 = 所有 SC 均 PASS（无 FAIL、无 BLOCKED）
 *   1 = 存在 FAIL（有 FAIL 时优先返回 1，不论是否同时有 BLOCKED）
 *   2 = 无 FAIL 但有 BLOCKED（"跑了但没跑全"：网络/环境条件不具备）
 *
 * 设计原则：能本地机器验的必须真验（SC-004 / SC-002 全部、SC-001 本地半、SC-003 本地半）；
 * 需要网络或 0.3.x 宿主的半段标 BLOCKED 并保留检查形状，不伪装成 PASS。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 期望值（来自 tests\probe-1.1.2\collect\FACTS.md 的实测；改动即红）────────────
const EXPECT = Object.freeze({
  TAG_OBJECT: 'd6c0a8e2cb7490073a6ee085a7d7a054faa5bf80',
  TAG_PEELED: '266723f6c5a6398c953a57303d7a89d220ca959f',
  ZIP_BYTES: 295595,
  ZIP_SHA256: 'EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F',
  TGZ_BYTES: 262578,
  TGZ_SHA256: 'F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F',
  ENTRIES: 50,
  PKG_NAME: 'dsh-context-governance',
  PKG_VERSION: '1.1.1',
  ENGINES_DSH: '>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0',
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SPEC = path.join(ROOT, 'specs', '001-1.1.2-deferred-items', 'spec.md');
const TAG = 'v1.1.1';
const PKG_PATH = 'packages/dsh-context-governance/package.json';

const arg = (name) => {
  const hit = process.argv.find((v) => v.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(name.length + 3);
};
const ZIP = path.resolve(arg('zip') ?? path.join(ROOT, 'dist', 'dsh-context-governance-1.1.1.zip'));
const TGZ = path.resolve(arg('tgz') ?? path.join(ROOT, 'dist', 'dsh-context-governance-1.1.1.tgz'));

const results = [];
const record = (id, status, lines = []) => results.push({ id, status, lines });

const sha256 = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
const byteSize = (file) => statSync(file).size;
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
const gitOk = (...args) => {
  try {
    return { ok: true, out: git(...args) };
  } catch {
    return { ok: false, out: '' };
  }
};

/** 解包：zip 用 bsdtar（libarchive 支持 zip）；失败回退 pwsh 的 Expand-Archive；tgz 用 tar。 */
function extract(archive, dest) {
  try {
    execFileSync('tar', ['-xf', archive, '-C', dest], { stdio: 'pipe' });
  } catch (err) {
    if (archive.toLowerCase().endsWith('.zip')) {
      execFileSync(
        'pwsh',
        ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${dest}' -Force`],
        { stdio: 'pipe' },
      );
    } else {
      throw err;
    }
  }
}

/** 收集目录下所有普通文件的 相对posix路径 → SHA256。 */
function walkFiles(dir) {
  const out = new Map();
  const rec = (cur, rel) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const abs = path.join(cur, entry.name);
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) rec(abs, next);
      else if (entry.isFile()) out.set(next, sha256(abs));
    }
  };
  rec(dir, '');
  return out;
}

/** 去掉第一层目录前缀（zip 的 `dsh-context-governance/`、tgz 的 `package/`）。 */
function stripSingleTopDir(map) {
  const tops = new Set([...map.keys()].map((k) => k.split('/')[0]));
  if (tops.size !== 1) return { map, top: null };
  const [top] = [...tops];
  const stripped = new Map();
  for (const [k, v] of map) {
    if (k === top) continue;
    stripped.set(k.slice(top.length + 1), v);
  }
  return { map: stripped, top };
}

function diffMaps(a, b) {
  const onlyA = [...a.keys()].filter((k) => !b.has(k));
  const onlyB = [...b.keys()].filter((k) => !a.has(k));
  const differ = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k));
  return { onlyA, onlyB, differ };
}

// ── SC-004：1.1.1 的 tag 对象 / peeled / 产物 digest / 字节数 与收口记录逐项相等 ──
function checkSc004(zipFile, tgzFile) {
  const lines = [];
  let fail = 0;
  const tagType = gitOk('cat-file', '-t', TAG);
  lines.push(`tag ${TAG} 类型: ${tagType.ok ? tagType.out : '<不可解析>'}`);
  if (!tagType.ok || tagType.out !== 'tag') fail++;

  const obj = gitOk('rev-parse', TAG);
  lines.push(`tag 对象: ${obj.ok ? obj.out : '<不可解析>'}（期望 ${EXPECT.TAG_OBJECT}）`);
  if (!obj.ok || obj.out !== EXPECT.TAG_OBJECT) fail++;

  const peeled = gitOk('rev-parse', `${TAG}^{}`);
  lines.push(`peeled commit: ${peeled.ok ? peeled.out : '<不可解析>'}（期望 ${EXPECT.TAG_PEELED}）`);
  if (!peeled.ok || peeled.out !== EXPECT.TAG_PEELED) fail++;

  for (const [label, file, wantBytes, wantSha] of [
    ['zip', zipFile, EXPECT.ZIP_BYTES, EXPECT.ZIP_SHA256],
    ['tgz', tgzFile, EXPECT.TGZ_BYTES, EXPECT.TGZ_SHA256],
  ]) {
    if (!existsSync(file)) {
      lines.push(`${label}: 文件不存在 → ${file}`);
      fail++;
      continue;
    }
    const gotBytes = byteSize(file);
    const gotSha = sha256(file);
    const okB = gotBytes === wantBytes;
    const okS = gotSha === wantSha;
    lines.push(
      `${label}: ${gotBytes} B / ${gotSha.slice(0, 16)}… ` +
        `（期望 ${wantBytes} B / ${wantSha.slice(0, 16)}…）${okB && okS ? '✓' : '✗'}`,
    );
    if (!okB || !okS) fail++;
  }
  record('SC-004', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// ── SC-002：tarball ↔ zip 逐文件对账（本地，不访问 registry）────────────────────
function checkSc002(zipFile, tgzFile) {
  const lines = [];
  if (!existsSync(zipFile) || !existsSync(tgzFile)) {
    record('SC-002', 'FAIL', [`产物缺失: zip=${existsSync(zipFile)} tgz=${existsSync(tgzFile)}`]);
    return;
  }
  const tmp = mkdtempSync(path.join(tmpdir(), 'sc002-'));
  try {
    const zipDir = path.join(tmp, 'zip');
    const tgzDir = path.join(tmp, 'tgz');
    mkdirSync(zipDir, { recursive: true });
    mkdirSync(tgzDir, { recursive: true });
    extract(zipFile, zipDir);
    extract(tgzFile, tgzDir);
    const zipSet = stripSingleTopDir(walkFiles(zipDir));
    const tgzSet = stripSingleTopDir(walkFiles(tgzDir));
    const { onlyA, onlyB, differ } = diffMaps(zipSet.map, tgzSet.map);
    lines.push(`zip 条目 ${zipSet.map.size}（顶层前缀 ${zipSet.top ?? '无'}）/ tgz 条目 ${tgzSet.map.size}（顶层前缀 ${tgzSet.top ?? '无'}）`);
    lines.push(`onlyInZip=${onlyA.length} onlyInTgz=${onlyB.length} contentDiff=${differ.length}`);
    const okEntries = zipSet.map.size === EXPECT.ENTRIES && tgzSet.map.size === EXPECT.ENTRIES;
    lines.push(`条目数期望 ${EXPECT.ENTRIES}×2: ${okEntries ? '✓' : '✗'}`);
    if (onlyA.length) lines.push(`  onlyInZip 示例: ${onlyA.slice(0, 5).join(', ')}`);
    if (onlyB.length) lines.push(`  onlyInTgz 示例: ${onlyB.slice(0, 5).join(', ')}`);
    if (differ.length) lines.push(`  contentDiff 示例: ${differ.slice(0, 5).join(', ')}`);
    const ok = onlyA.length === 0 && onlyB.length === 0 && differ.length === 0 && okEntries;
    record('SC-002', ok ? 'PASS' : 'FAIL', lines);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── SC-001：npm 决策可查 + 包形态；registry 状态需网络 → BLOCKED(network) ────────
function checkSc001(zipFile) {
  const lines = [];
  let fail = 0;

  if (!existsSync(SPEC)) {
    record('SC-001', 'FAIL', [`spec 不存在: ${SPEC}`]);
    return;
  }
  const spec = readFileSync(SPEC, 'utf8');
  const hasDecision = /补发\s*1\.1\.1/.test(spec);
  const hasA5 = /50\s*\/\s*50/.test(spec);
  lines.push(`spec 含「补发 1.1.1」决策记录: ${hasDecision ? '✓' : '✗'}；含 50/50 对账口径: ${hasA5 ? '✓' : '✗'}`);
  if (!hasDecision || !hasA5) fail++;

  const pkgAtTag = gitOk('show', `${TAG}:${PKG_PATH}`);
  if (!pkgAtTag.ok) {
    lines.push(`tag 树内 package.json 不可读（${TAG}）`);
    fail++;
  } else {
    const pkg = JSON.parse(pkgAtTag.out);
    const okName = pkg.name === EXPECT.PKG_NAME;
    const okVer = pkg.version === EXPECT.PKG_VERSION;
    const okPriv = pkg.private === undefined;
    lines.push(`tag 树 package.json: name=${pkg.name} version=${pkg.version} private=${pkg.private === undefined ? '无' : pkg.private}`);
    lines.push(`  期望 name/version/无 private: ${okName ? '✓' : '✗'} ${okVer ? '✓' : '✗'} ${okPriv ? '✓' : '✗'}`);
    if (!okName || !okVer || !okPriv) fail++;
  }

  if (existsSync(zipFile)) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'sc001-'));
    try {
      extract(zipFile, tmp);
      const extracted = stripSingleTopDir(walkFiles(tmp));
      const packed = extracted.map;
      const top = extracted.top;
      const pkgEntry = [...packed.keys()].find((k) => k === 'package.json');
      if (!pkgEntry) {
        lines.push('发布件内无 package.json');
        fail++;
      } else {
        // 键是"剥掉顶层前缀后"的相对路径；落在磁盘上时要补回那个顶层目录。
        const pkgFile = top === null
          ? path.join(tmp, ...pkgEntry.split('/'))
          : path.join(tmp, top, ...pkgEntry.split('/'));
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
        const okName = pkg.name === EXPECT.PKG_NAME;
        const okVer = pkg.version === EXPECT.PKG_VERSION;
        const okPriv = pkg.private === undefined;
        lines.push(`发布件 package.json: name=${pkg.name} version=${pkg.version} private=${pkg.private === undefined ? '无' : pkg.private}`);
        if (!okName || !okVer || !okPriv) fail++;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (fail > 0) {
    record('SC-001', 'FAIL', lines);
    return;
  }
  lines.push('registry 状态检查（未执行，需网络）: npm view dsh-context-governance@1.1.1 dist.tarball dist.integrity');
  lines.push('→ 本地可验部分全部成立；registry 是否已发布属网络侧，标 BLOCKED 而不伪装 PASS');
  record('SC-001', 'BLOCKED(network)', lines);
}

// ── SC-003：engines.dsh 声明与 0.3.x 验证状态一致；0.3.x 行为需宿主 → BLOCKED(env) ──
function checkSc003() {
  const lines = [];
  const now = gitOk('show', `HEAD:${PKG_PATH}`);
  if (!now.ok) {
    record('SC-003', 'FAIL', ['HEAD 树内 package.json 不可读']);
    return;
  }
  const pkg = JSON.parse(now.out);
  const range = pkg?.engines?.dsh ?? '';
  lines.push(`HEAD engines.dsh = ${JSON.stringify(range)}`);
  if (range !== EXPECT.ENGINES_DSH) lines.push(`  与 1.1.1 收口记录不同（记录值 ${JSON.stringify(EXPECT.ENGINES_DSH)}）`);

  const rejects03 = /<\s*0\.3\.0(?:-0)?/.test(range);
  const spec = existsSync(SPEC) ? readFileSync(SPEC, 'utf8') : '';
  // 只认"显式记录"（约定标记 `0.3.x 验证记录：` 或 DEC 记录行），
  // 不把"待隔离验证通过后再扩"这类**条件句**误读成已验证。
  const verified03 = /0\.3\.x\s*验证记录\s*[：:]/.test(spec) || /DEC-[0-9A-Za-z-]+[^\n]{0,80}0\.3\.x[^\n]{0,80}验证/.test(spec);
  lines.push(`声明拒载 0.3.x: ${rejects03 ? '✓' : '✗'}；spec 有 0.3.x 验证记录: ${verified03 ? '✓' : '✗'}`);

  let fail = 0;
  if (!rejects03 && !verified03) {
    lines.push('✗ 声明已允许 0.3.x，但 spec 无验证记录（FR-005：未完成隔离验证前不得扩区间）');
    fail++;
  }
  if (rejects03 && verified03) {
    lines.push('⚠ 已有 0.3.x 验证记录但声明仍拒载——不判错，但需记录为何不扩');
  }

  lines.push('0.3.x 宿主行为（安装结果与声明逐字一致）: 需 0.3.x 隔离环境，当前宿主 0.2.2-rc.5');
  lines.push('→ 本地前置断言通过则标 BLOCKED(env)，不伪装 PASS');
  record('SC-003', fail === 0 ? 'BLOCKED(env)' : 'FAIL', lines);
}

// ── main ────────────────────────────────────────────────────────────────────
console.log('verify-spec-001-1.1.2 · Success Criteria 断言');
console.log(`root: ${ROOT}`);
console.log(`zip : ${ZIP}`);
console.log(`tgz : ${TGZ}`);
console.log('');

// 任一检查抛错时必须**保留已算出的结论**，并把异常降级为该条 FAIL 的文字说明；
// 否则"脚本崩了"与"断言不成立"在退出码上不可区分，脚本会变成永远红。
const safe = (id, fn) => {
  try {
    fn();
  } catch (err) {
    if (!results.some((r) => r.id === id)) {
      record(id, 'FAIL', [`检查内部异常: ${err && err.message ? err.message : String(err)}`]);
    }
  }
};

safe('SC-004', () => checkSc004(ZIP, TGZ));
safe('SC-002', () => checkSc002(ZIP, TGZ));
safe('SC-001', () => checkSc001(ZIP));
safe('SC-003', () => checkSc003());

for (const { id, status, lines } of results) {
  console.log(`${id}: ${status}`);
  for (const line of lines) console.log(`  - ${line}`);
}

const count = (s) => results.filter((r) => r.status === s).length;
const pass = count('PASS');
const fail = count('FAIL');
const blocked = results.filter((r) => r.status.startsWith('BLOCKED')).length;
console.log('');
console.log(`SUMMARY: PASS=${pass} FAIL=${fail} BLOCKED=${blocked}`);
console.log(`RESULT: ${fail === 0 ? 'PASS' : 'FAIL'}`);
const exitCode = fail > 0 ? 1 : blocked > 0 ? 2 : 0;
const exitWhy =
  exitCode === 1 ? `${fail} FAIL, ${blocked} BLOCKED`
  : exitCode === 2 ? `no FAIL, ${blocked} BLOCKED`
  : 'all SC PASS';
console.log(`EXIT: ${exitCode} (${exitWhy})`);
process.exit(exitCode);
