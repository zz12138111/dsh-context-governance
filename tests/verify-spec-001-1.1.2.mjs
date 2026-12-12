#!/usr/bin/env node
/**
 * verify-spec-001-1.1.2.mjs —— 把 specs/001-1.1.2-deferred-items/spec.md 的 Success Criteria
 * 落成"会红"的可执行断言（1.1.2 口径：npm=C 非分发；engines=B 已声明未验证）。
 *
 * 用法：
 *   node tests/verify-spec-001-1.1.2.mjs
 *
 * 输出：每条 SC 一行 `SC-00x: PASS|FAIL|BLOCKED(原因)|NOT_APPLICABLE(原因)`，随后缩进给读数；
 *       末三行 `SUMMARY: PASS=n FAIL=n BLOCKED=n NA=n`、`RESULT: PASS|FAIL`、`EXIT: <n> (<含义>)`。
 *
 * ## 退出码（三态，避免"跑了但没跑全"与"全跑通"混用同一个 0）
 *   0 = 所有可判 SC 均 PASS（无 FAIL、无 BLOCKED；NA 不参与）
 *   1 = 存在 FAIL（优先于 BLOCKED）
 *   2 = 无 FAIL 但有 BLOCKED（网络/环境条件不具备）
 *
 * 1.1.2 判定语义：
 *   SC-001 = npm 决策 C 的记录可查（三处文本）；registry 状态需网络 → BLOCKED(network)。
 *   SC-002 = NOT_APPLICABLE（C 决策排除了 A「补发 1.1.1」分支，无对账执行项）。
 *   SC-003 = `engines.dsh` 含 0.3.x 第三段 **且** 三处逐字「0.3.x 未在本机验证」**且** 无「已适配 0.3.x」——本地全机器验。
 *   SC-004 = 1.1.1 的 tag 对象 / peeled / 产物 digest / 字节数与收口记录逐项相等（不可变）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 期望值（1.1.1 收口读数；改动即红）────────────────────────────────────────
const EXPECT = Object.freeze({
  TAG_OBJECT: 'd6c0a8e2cb7490073a6ee085a7d7a054faa5bf80',
  TAG_PEELED: '266723f6c5a6398c953a57303d7a89d220ca959f',
  ZIP_BYTES: 295595,
  ZIP_SHA256: 'EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F',
  TGZ_BYTES: 262578,
  TGZ_SHA256: 'F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F',
});

// 1.1.2 的 engines 形态：前两段=实测证据集，第三段=已声明未验证。
const ENGINE_1 = '>=0.2.1-rc.2 <0.2.2-0';
const ENGINE_2 = '>=0.2.2-rc.3 <0.3.0-0';
const DECLARED_UNVERIFIED = '>=0.3.0-0 <0.4.0-0';
const UNVERIFIED_PHRASE = '0.3.x 未在本机验证';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SPEC = path.join(ROOT, 'specs', '001-1.1.2-deferred-items', 'spec.md');
const RELEASE_NOTES = path.join(ROOT, 'docs', '1.1.2-发布说明-草稿.md');
const ACCEPTANCE = path.join(ROOT, 'TASKS', 'REQ-20261212-01-1.1.2-验收单.md');
const TAG = 'v1.1.1';
const PKG_PATH = 'packages/dsh-context-governance/package.json';

const ZIP = path.resolve(ROOT, 'dist', 'dsh-context-governance-1.1.1.zip');
const TGZ = path.resolve(ROOT, 'dist', 'dsh-context-governance-1.1.1.tgz');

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
const readIfExists = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

// ── SC-004：1.1.1 的 tag 对象 / peeled / 产物 digest / 字节数 与收口记录逐项相等 ──
function checkSc004() {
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
    ['zip', ZIP, EXPECT.ZIP_BYTES, EXPECT.ZIP_SHA256],
    ['tgz', TGZ, EXPECT.TGZ_BYTES, EXPECT.TGZ_SHA256],
  ]) {
    if (!existsSync(file)) {
      lines.push(`${label}: 文件不存在 → ${file}`);
      fail++;
      continue;
    }
    const gotBytes = byteSize(file);
    const gotSha = sha256(file);
    const ok = gotBytes === wantBytes && gotSha === wantSha;
    lines.push(
      `${label}: ${gotBytes} B / ${gotSha.slice(0, 16)}… ` +
        `（期望 ${wantBytes} B / ${wantSha.slice(0, 16)}…）${ok ? '✓' : '✗'}`,
    );
    if (!ok) fail++;
  }
  record('SC-004', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// ── SC-001：npm 决策 C 的记录可查（三处文本）；registry 需网络 → BLOCKED ────────
function checkSc001() {
  const lines = [];
  const spec = readIfExists(SPEC);
  if (spec === null) {
    record('SC-001', 'FAIL', [`spec 不存在: ${SPEC}`]);
    return;
  }
  const docs = [
    ['spec', SPEC, spec],
    ['发布说明', RELEASE_NOTES, readIfExists(RELEASE_NOTES)],
    ['验收单', ACCEPTANCE, readIfExists(ACCEPTANCE)],
  ];
  let fail = 0;
  for (const [label, file, text] of docs) {
    if (text === null) {
      lines.push(`${label}: 文件不存在 → ${file}`);
      fail++;
      continue;
    }
    const hasC = text.includes('非分发渠道');
    lines.push(`${label}: 含「非分发渠道」${hasC ? '✓' : '✗'}`);
    if (!hasC) fail++;
  }
  if (fail > 0) {
    record('SC-001', 'FAIL', lines);
    return;
  }
  lines.push('registry 状态（未执行，需网络）: npm view dsh-context-governance dist-tags');
  lines.push('→ 本地可验部分成立；registry 未占用属网络侧，标 BLOCKED 而不伪装 PASS');
  record('SC-001', 'BLOCKED(network)', lines);
}

// ── SC-002：A「补发 1.1.1」分支已被 C 排除 → NOT_APPLICABLE ─────────────────────
function checkSc002() {
  record('SC-002', 'NOT_APPLICABLE', [
    'C 决策（npm 永久非分发）已排除 A「补发 1.1.1」分支；无 tarball↔zip 对账执行项。',
    '原判据留档于 spec 的 FR-002 / SC-002（仅作未来改主意的参考，不进入本版验收）。',
  ]);
}

// ── SC-003：engines 含 0.3.x **且** 三处逐字标注 **且** 无「已适配 0.3.x」──────
function checkSc003() {
  const lines = [];
  let fail = 0;

  const pkgFile = path.join(ROOT, PKG_PATH);
  const pkgRaw = readIfExists(pkgFile);
  if (pkgRaw === null) {
    record('SC-003', 'FAIL', [`package.json 不可读: ${pkgFile}`]);
    return;
  }
  const range = JSON.parse(pkgRaw)?.engines?.dsh ?? '';
  lines.push(`工作树 package.json engines.dsh = ${JSON.stringify(range)}（${PKG_PATH}）`);
  const expected = `${ENGINE_1} || ${ENGINE_2} || ${DECLARED_UNVERIFIED}`;
  const okRange = range === expected;
  lines.push(`  恒等式（前两段实测 + 第三段已声明未验证）: ${okRange ? '✓' : '✗'}（期望 ${JSON.stringify(expected)}）`);
  if (!okRange) fail++;

  for (const [label, file] of [
    ['spec', SPEC],
    ['发布说明', RELEASE_NOTES],
    ['验收单', ACCEPTANCE],
  ]) {
    const text = readIfExists(file);
    if (text === null) {
      lines.push(`${label}: 文件不存在 → ${file}`);
      fail++;
      continue;
    }
    const hasPhrase = text.includes(UNVERIFIED_PHRASE);
    const badClaim = text.includes('已适配 0.3.x');
    lines.push(`${label}: 逐字「${UNVERIFIED_PHRASE}」${hasPhrase ? '✓' : '✗'}；含「已适配 0.3.x」${badClaim ? '✗' : '✓（无）'}`);
    if (!hasPhrase || badClaim) fail++;
  }

  lines.push('0.3.x 运行行为（observe-only）由单测钉住：test/compress-adapters.test.mjs 的「0.3.x … observe-only」用例');
  record('SC-003', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// ── main ────────────────────────────────────────────────────────────────────
console.log('verify-spec-001-1.1.2 · Success Criteria 断言（1.1.2 口径）');
console.log(`root: ${ROOT}`);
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

safe('SC-004', checkSc004);
safe('SC-001', checkSc001);
safe('SC-002', checkSc002);
safe('SC-003', checkSc003);

for (const { id, status, lines } of results) {
  console.log(`${id}: ${status}`);
  for (const line of lines) console.log(`  - ${line}`);
}

const count = (predicate) => results.filter(predicate).length;
const pass = count((r) => r.status === 'PASS');
const fail = count((r) => r.status === 'FAIL');
const blocked = count((r) => r.status.startsWith('BLOCKED'));
const na = count((r) => r.status === 'NOT_APPLICABLE');
console.log('');
console.log(`SUMMARY: PASS=${pass} FAIL=${fail} BLOCKED=${blocked} NA=${na}`);
console.log(`RESULT: ${fail === 0 ? 'PASS' : 'FAIL'}`);
const exitCode = fail > 0 ? 1 : blocked > 0 ? 2 : 0;
const exitWhy =
  exitCode === 1 ? `${fail} FAIL, ${blocked} BLOCKED`
  : exitCode === 2 ? `no FAIL, ${blocked} BLOCKED`
  : 'all applicable SC PASS';
console.log(`EXIT: ${exitCode} (${exitWhy})`);
process.exit(exitCode);
