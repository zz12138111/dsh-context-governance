#!/usr/bin/env node
/**
 * verify-spec-template.mjs — 断言 `.specify/templates/spec-template.md` 仍带我们的三处本地扩展
 *
 * 为什么需要这条断言：
 *   Spec Kit 升级会整文件覆盖 `.specify/templates/`，而 lineage 头、`## Clarifications`、
 *   SC 判定方法三样**不在上游 1.5.0 模板里**（安装时 manifest 记 spec-template.md = 3945437f…）。
 *   一旦被覆盖，方法就退回"靠人记得加"，且没有任何东西会提醒。
 *
 * 什么时候跑：升级 Spec Kit 之后必跑；平时可每周巡检。
 * 用法：
 *   node tests\verify-spec-template.mjs
 *   否证（验断言本身有牙）：--template=<副本路径>  [--constitution=<副本路径>]
 *   → 只读副本，**永不修改** `.specify/` 原件。
 *
 * 三态退出码（与 verify-spec-NNN-*.mjs 同一套）：
 *   0 = 全部 PASS
 *   1 = 存在 FAIL（优先）→ 模板已丢定制，重打后再放行
 *   2 = 无 FAIL 但有 BLOCKED（如 manifest 读不到，只影响 drift 提示，不参与判决）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const pick = (flag) => {
  const hit = process.argv.find((a) => a.startsWith(`--${flag}=`));
  return hit ? path.resolve(hit.slice(flag.length + 3)) : null;
};
const TEMPLATE = pick('template') ?? path.join(ROOT, '.specify', 'templates', 'spec-template.md');
const CONSTITUTION = pick('constitution') ?? path.join(ROOT, '.specify', 'memory', 'constitution.md');
const MANIFEST = path.join(ROOT, '.specify', 'integrations', 'speckit.manifest.json');

let pass = 0, fail = 0, blocked = 0, na = 0;
const rows = [];
const ok = (n, d = '') => { pass++; rows.push(`PASS     ${n}${d ? `  — ${d}` : ''}`); };
const bad = (n, d = '') => { fail++; rows.push(`FAIL     ${n}${d ? `  — ${d}` : ''}`); };
const blk = (n, d = '') => { blocked++; rows.push(`BLOCKED  ${n}${d ? `  — ${d}` : ''}`); };
const skip = (n, d = '') => { na++; rows.push(`NA       ${n}${d ? `  — ${d}` : ''}`); };
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

console.log(`# verify-spec-template  template=${TEMPLATE}`);
console.log(`#                       constitution=${CONSTITUTION}\n`);

// ---------- CHECK 1 模板存在 ----------
let text = null;
if (!fs.existsSync(TEMPLATE)) {
  bad('CHECK 1 template exists', `不存在：${TEMPLATE}`);
} else {
  text = fs.readFileSync(TEMPLATE, 'utf8');
  ok('CHECK 1 template exists', `${Buffer.byteLength(text)} B / ${text.split('\n').length} 行`);
}

// ---------- CHECK 2 lineage 头 ----------
if (text === null) skip('CHECK 2 lineage 头', '模板缺失，跳过');
else if (text.includes('**Lineage（flow-forward，必填）**')) ok('CHECK 2 lineage 头');
else bad('CHECK 2 lineage 头', '缺锚点「**Lineage（flow-forward，必填）**」→ 新目录不会写 lineage');

// ---------- CHECK 3 Clarifications 节 ----------
if (text === null) skip('CHECK 3 Clarifications 节', '模板缺失，跳过');
else if (/^## Clarifications\s*$/m.test(text)) ok('CHECK 3 Clarifications 节');
else bad('CHECK 3 Clarifications 节', '缺「## Clarifications」→ 歧义不会被关闭');

// ---------- CHECK 4 SC 判定方法字段 ----------
if (text === null) skip('CHECK 4 SC 判定方法字段', '模板缺失，跳过');
else {
  const hits = (text.match(/判定方法：/g) ?? []).length;
  if (hits >= 4) ok('CHECK 4 SC 判定方法字段', `出现 ${hits} 次（≥4）`);
  else bad('CHECK 4 SC 判定方法字段', `只出现 ${hits} 次（需 ≥4，对应 4 条 SC 示例）`);
}

// ---------- CHECK 5 四档取值齐全 ----------
if (text === null) skip('CHECK 5 四档取值齐全', '模板缺失，跳过');
else {
  const tiers = ['`可执行`', '`可执行(部分)`', '`阻断(<原因>)`', '`不适用(已排除)`'];
  const missing = tiers.filter((t) => !text.includes(t));
  if (missing.length === 0) ok('CHECK 5 四档取值齐全');
  else bad('CHECK 5 四档取值齐全', `缺 ${missing.join(' / ')}`);
}

// ---------- CHECK 6 constitution 已去占位符 ----------
if (!fs.existsSync(CONSTITUTION)) {
  bad('CHECK 6 constitution 去占位符', `不存在：${CONSTITUTION}`);
} else {
  const ctext = fs.readFileSync(CONSTITUTION, 'utf8');
  const placeholders = ['[PROJECT_NAME]', '[PRINCIPLE_1_NAME]', '[PRINCIPLE_1_DESCRIPTION]', '[GOVERNANCE_RULES]']
    .filter((p) => ctext.includes(p));
  if (placeholders.length === 0) ok('CHECK 6 constitution 去占位符', `${Buffer.byteLength(ctext)} B`);
  else bad('CHECK 6 constitution 去占位符', `占位符回来了：${placeholders.join(' / ')}`);
}

// ---------- INFO drift：与安装时 manifest 记的 hash 是否一致（不参与判决） ----------
let driftLine = '';
try {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const rec = manifest?.files?.['.specify/templates/spec-template.md'];
  if (!rec) {
    blk('INFO drift', 'manifest 未登记 spec-template.md');
  } else if (!fs.existsSync(TEMPLATE)) {
    blk('INFO drift', '模板缺失，无法比对');
  } else {
    const cur = sha256(TEMPLATE);
    const same = cur === rec;
    driftLine = same
      ? `INFO     drift  一致（与 speckit ${manifest.version} 安装时同版）`
      : `INFO     drift  已偏离安装版（manifest ${rec.slice(0, 12)}… / 当前 ${cur.slice(0, 12)}…）—— 本地扩展在，属预期`;
    na++;
    rows.push(driftLine);
  }
} catch (e) {
  blk('INFO drift', `manifest 读不到（${e.code ?? e.message}）—— 只影响提示，不影响判决`);
}

// ---------- 输出 ----------
console.log(rows.join('\n'));
console.log(`\nSUMMARY: PASS=${pass} FAIL=${fail} BLOCKED=${blocked} NA=${na}`);

if (fail > 0) { console.log('EXIT 1 — 模板已丢定制（或 constitution 退回占位符），重打后再放行'); process.exit(1); }
if (blocked > 0) { console.log('EXIT 2 — 无 FAIL，有 BLOCKED（逐条看上面原因）'); process.exit(2); }
console.log('EXIT 0 — 三处本地扩展齐全');
process.exit(0);
