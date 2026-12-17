#!/usr/bin/env node
/**
 * verify-spec-002-1.1.2.mjs —— specs/002-1.1.2-zero-three-reinjection 的 SC-001..SC-006 本地机检。
 * 口径：零自动回注（gov 回注=0，记忆写入/主动查询保留）、0.3.x 转正、npm 退出、1.1.1 不可变。
 *
 * 边界：本脚本只做本地源码/文档/不可变产物机检，不联网、不跑 npm、不触发真实压缩、不改文件。
 * 真机装机/rc.3 一次压缩/weave 摘要复核与四方签属需求验收单的实测回填范围，脚本不冒充已做。
 *
 * 用法：node tests/verify-spec-002-1.1.2.mjs
 * 输出每条 SC 一行 PASS/FAIL + 读数；末三行 SUMMARY/RESULT/EXIT；退出码 0=全 PASS，1=有 FAIL。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECT_111 = Object.freeze({
  TAG_OBJECT: 'd6c0a8e2cb7490073a6ee085a7d7a054faa5bf80',
  TAG_PEELED: '266723f6c5a6398c953a57303d7a89d220ca959f',
  ZIP_BYTES: 295595,
  ZIP_SHA256: 'EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F',
  TGZ_BYTES: 262578,
  TGZ_SHA256: 'F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F',
});

const ENGINE_1 = '>=0.2.1-rc.2 <0.2.2-0';
const ENGINE_2 = '>=0.2.2-rc.3 <0.3.0-0';
const ENGINE_3 = '>=0.3.0-0 <0.4.0-0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PKG = path.join(ROOT, 'packages', 'dsh-context-governance');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const readIf = (rel) => (existsSync(path.join(ROOT, rel)) ? read(rel) : null);
const results = [];
const record = (id, status, lines) => results.push({ id, status, lines });
const behaviorRuns = new Map();
/** 真实行为证据：运行包内专项测试（不把静态机检冒充行为/真机）。 */
function runBehaviorTest(rel) {
  if (behaviorRuns.has(rel)) return behaviorRuns.get(rel);
  let run;
  try {
    const out = execFileSync(process.execPath, ['--test', rel], { cwd: PKG, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run = { ok: true, out };
  } catch (error) {
    run = { ok: false, out: `${error?.stdout ?? ''}\n${error?.stderr ?? ''}` };
  }
  behaviorRuns.set(rel, run);
  return run;
}
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
const byteSize = (file) => statSync(file).size;
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
const gitOk = (...args) => {
  try { return { ok: true, out: git(...args) }; } catch { return { ok: false, out: '' }; }
};

const TARGET_DOCS = [
  'README.md',
  'packages/dsh-context-governance/README.md',
  'docs/兼容矩阵-1.0.md',
  'docs/插件安装升级-Runbook.md',
  'docs/guides/quickstart.md',
  'docs/适用范围与已知限制.md',
  'docs/提前压-early-能力说明.md',
  'docs/记忆契约-v1.md',
  'docs/1.1.2-发布说明-002-草稿.md',
];

// SC-001：零自动回注（源码静态机检；运行时由 zero-reinjection-1.1.2.test.mjs 钉住）
function checkSc001() {
  const lines = [];
  let fail = 0;
  const runtime = read('packages/dsh-context-governance/src/compress/runtime.js');
  const protection = read('packages/dsh-context-governance/src/compress/protection.js');
  const earlyWiring = read('packages/dsh-context-governance/src/compress/early-wiring.js');
  const status = read('packages/dsh-context-governance/src/commands/cg-status.js');
  const forbidden = [
    '#injectPointers', '#scheduleReinjection', '#lastInjection', 'REINJECTION_SOURCE_KIND',
    'reinjectionFailureStreak', 'reinjectionSuspended', '#noteReinjectionFailure', '#noteReinjectionRecovered',
  ];
  for (const token of forbidden) {
    const ok = !runtime.includes(token);
    lines.push(`runtime.js 无 ${token}: ${ok ? '✓' : '✗'}`);
    if (!ok) fail++;
  }
  const noRuntimeAppend = !/session\.append\s*\(/.test(runtime);
  const noProtectionAppend = !/session\.append\s*\(/.test(protection);
  lines.push(`runtime.js 无 session.append: ${noRuntimeAppend ? '✓' : '✗'}`);
  lines.push(`protection.js 无 session.append: ${noProtectionAppend ? '✓' : '✗'}`);
  if (!noRuntimeAppend || !noProtectionAppend) fail++;
  const noRebuild = !/rebuildMessage|rebuildProtectionSurface|form:\s*'surface-rebuild'/.test(protection);
  lines.push(`protection.js 无 rebuildMessage/rebuildProtectionSurface/surface-rebuild 生成: ${noRebuild ? '✓' : '✗'}`);
  if (!noRebuild) fail++;
  const noReinjectFields = !/reinjected\s*:/.test(runtime) && !earlyWiring.includes('reinjected') && !status.includes('last-reinjection');
  lines.push(`新报告/early/status 不再写或显回注字段: ${noReinjectFields ? '✓' : '✗'}`);
  if (!noReinjectFields) fail++;
  const noReplacement = !['systemPrompt.section', 'systemPrompt.context', "'llm/stream'", '"llm/stream"'].some((token) => runtime.includes(token) || protection.includes(token));
  lines.push(`runtime/protection 未注册替代注入通道(systemPrompt.section/context/llm-stream): ${noReplacement ? '✓' : '✗'}`);
  if (!noReplacement) fail++;
  const zeroRun = runBehaviorTest('test/zero-reinjection-1.1.2.test.mjs');
  lines.push(`行为回归 node --test test/zero-reinjection-1.1.2.test.mjs: ${zeroRun.ok ? 'PASS' : 'FAIL'}（零回注/报告就绪/成本/审计/生产式 mem_query）`);
  if (!zeroRun.ok) fail++;
  record('SC-001', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// SC-002：weave 隔离（本地结构证明；真机摘要复核待验收单实测）
function checkSc002() {
  const lines = [];
  let fail = 0;
  const runtime = read('packages/dsh-context-governance/src/compress/runtime.js');
  const protection = read('packages/dsh-context-governance/src/compress/protection.js');
  const oldNotice = runtime.includes('plugin:context-governance') || protection.includes("plugin: 'context-governance'");
  lines.push(`旧 gov 回注 source.kind 生成点已删除: ${oldNotice ? '✗' : '✓'}`);
  if (oldNotice) fail++;
  const noGovAppend = !/session\.append\s*\(/.test(runtime) && !/session\.append\s*\(/.test(protection);
  lines.push(`压缩路径零 gov 消息 append（无可被 weave 选为 verified_user_message 的新事件）: ${noGovAppend ? '✓' : '✗'}`);
  if (!noGovAppend) fail++;
  const notes = readIf('docs/1.1.2-发布说明-002-草稿.md') ?? '';
  const notesOk = notes.includes('weave') && notes.includes('取消压缩后的 gov 自动回注') && notes.includes('不宣称');
  lines.push(`002 发布说明草稿口径（零回注/weave/full 不宣称）: ${notesOk ? '✓' : '✗'}`);
  if (!notesOk) fail++;
  lines.push('真机 weave checkpoint/摘要「用户原话/要求」段的实测 0 命中由验收单回填；本脚本不冒充真机实测。');
  record('SC-002', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// SC-003：0.3.x 转正 + 本地口径/测试证据（真机装机压缩一次待验收单）
function checkSc003() {
  const lines = [];
  let fail = 0;
  let manifest = null;
  try { manifest = JSON.parse(read('packages/dsh-context-governance/package.json')); } catch { /* fail below */ }
  const expected = `${ENGINE_1} || ${ENGINE_2} || ${ENGINE_3}`;
  const rangeOk = manifest?.engines?.dsh === expected;
  lines.push(`package.json engines.dsh 三段恒等式: ${rangeOk ? '✓' : '✗'}（${expected}）`);
  if (!rangeOk) fail++;
  const adapters = read('packages/dsh-context-governance/src/compress/adapters.js');
  for (const segment of [ENGINE_1, ENGINE_2, ENGINE_3]) {
    const ok = adapters.includes(`'${segment}'`);
    lines.push(`DEFAULT_MATRIX.host 含本段 ${segment}: ${ok ? '✓' : '✗'}`);
    if (!ok) fail++;
  }
  const noDeclared = !adapters.includes('DECLARED_UNVERIFIED_HOST');
  lines.push(`DECLARED_UNVERIFIED_HOST 已删除: ${noDeclared ? '✓' : '✗'}`);
  if (!noDeclared) fail++;
  const tests = read('packages/dsh-context-governance/test/compress-adapters.test.mjs');
  const testsOk = tests.includes('0.3.x 转正') && !tests.includes('DECLARED_UNVERIFIED_HOST');
  lines.push(`adapters 测试含 0.3.x 转正断言且无 DECLARED: ${testsOk ? '✓' : '✗'}`);
  if (!testsOk) fail++;
  const notes = readIf('docs/1.1.2-发布说明-002-草稿.md') ?? '';
  const notesOk = notes.includes('event-level') && notes.includes('0.3.0-rc.3') && notes.includes('full 未在 0.3.x 实测');
  lines.push(`002 发布说明：event-level 实跑基线 rc.3、full 0.3.x 未实测不宣称: ${notesOk ? '✓' : '✗'}`);
  if (!notesOk) fail++;
  const ver = manifest?.version;
  lines.push(`版本现状 version=${JSON.stringify(ver)}（本轮 plan→实现不 bump；T010 另批，不放行发布）`);
  lines.push('真机安装/启动/压缩一次与验收签署由验收单回填；本脚本不冒充真机实测。');
  record('SC-003', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// SC-004：v1.1.1 tag 对象/peeled/产物 digest/字节数不可变
function checkSc004() {
  const lines = [];
  let fail = 0;
  const tagType = gitOk('cat-file', '-t', 'v1.1.1');
  lines.push(`tag v1.1.1 类型: ${tagType.ok ? tagType.out : '<不可解析>'}`);
  if (!tagType.ok || tagType.out !== 'tag') fail++;
  const obj = gitOk('rev-parse', 'v1.1.1');
  lines.push(`tag 对象: ${obj.ok ? obj.out : '<不可解析>'}（期望 ${EXPECT_111.TAG_OBJECT}）`);
  if (!obj.ok || obj.out !== EXPECT_111.TAG_OBJECT) fail++;
  const peeled = gitOk('rev-parse', 'v1.1.1^{}');
  lines.push(`peeled commit: ${peeled.ok ? peeled.out : '<不可解析>'}（期望 ${EXPECT_111.TAG_PEELED}）`);
  if (!peeled.ok || peeled.out !== EXPECT_111.TAG_PEELED) fail++;
  for (const [label, file, wantBytes, wantSha] of [
    ['zip', path.join(ROOT, 'dist', 'dsh-context-governance-1.1.1.zip'), EXPECT_111.ZIP_BYTES, EXPECT_111.ZIP_SHA256],
    ['tgz', path.join(ROOT, 'dist', 'dsh-context-governance-1.1.1.tgz'), EXPECT_111.TGZ_BYTES, EXPECT_111.TGZ_SHA256],
  ]) {
    if (!existsSync(file)) { lines.push(`${label}: 文件不存在 → ${file}`); fail++; continue; }
    const gotBytes = byteSize(file);
    const gotSha = sha256(file);
    const ok = gotBytes === wantBytes && gotSha === wantSha;
    lines.push(`${label}: ${gotBytes} B / ${gotSha.slice(0, 16)}…（期望 ${wantBytes} B）${ok ? '✓' : '✗'}`);
    if (!ok) fail++;
  }
  record('SC-004', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// SC-005：当前对外件无旧 npm/0.3.x 未验证/自动回注现行承诺残留（历史留档不在清单）
function checkSc005() {
  const lines = [];
  let fail = 0;
  const banned = [
    /可按\s*npm\s*分发/, /可发布\s*npm/, /以\s*npm\s*registry\s*为准/, /以\s*registry\s*为准/,
    /0\.3\.x\s*未在本机验证/, /0\.3\.x\s*已声明[、，]?\s*未在本机验证/, /npm\s*tarball\s*=\s*发布包/,
    /Release\s*zip\s*\/\s*npm\s*tarball/, /连续失败降级阈值/, /回注遵守一条硬规则[：:]\s*\*\*详情永不回注/,
    /回注只放\s*`?ID/, /只回注核心索引/, /只回注\s*ID\s*\/\s*状态\s*\/\s*指针/, /只把核心索引回注/,
    /未在本机验证[^，。；\n]*0\.3\.x\s*运行时按|0\.3\.x[^。\n]*运行时按\s*`observe-only`\s*降级/,
    /例如发布到\s*npm\s*后/, /pass 705\s*\/\s*fail 0/, /the detail behind a re-injected pointer/,
  ];
  for (const rel of TARGET_DOCS) {
    const text = readIf(rel);
    if (text === null) { lines.push(`文档缺失: ${rel}`); fail++; continue; }
    const hits = [];
    for (const pattern of banned) {
      const match = text.match(pattern);
      if (match) hits.push(`${pattern} => ${match[0]}`);
    }
    lines.push(`${rel}: 旧现行承诺命中 ${hits.length}${hits.length ? `（${hits.join(' | ')}）` : ''}`);
    if (hits.length > 0) fail++;
  }
  const notes = readIf('docs/1.1.2-发布说明-002-草稿.md');
  const oldNotesUntouched = readIf('docs/1.1.2-发布说明-草稿.md')?.includes('决策 C') === true;
  lines.push(`002 新发布说明草稿存在: ${notes !== null ? '✓' : '✗'}；旧 001 发布说明仍 Paused 原稿未混改: ${oldNotesUntouched ? '✓' : '✗'}`);
  if (notes === null) fail++;
  const modelVisible = read('packages/dsh-context-governance/src/tools/mem-tools.js');
  const oldModelPhrase = modelVisible.includes('re-injected pointer');
  lines.push(`mem-tools.js 模型可见描述无旧 re-injected pointer 文案: ${oldModelPhrase ? '✗' : '✓'}`);
  if (oldModelPhrase) fail++;
  const g3g7Visible = notes?.includes('G3') && notes?.includes('G7') && notes?.includes('memoryHeader') && notes?.includes('不表上下文无损');
  lines.push(`002 发布说明已写 G3（物化 pass 不表上下文无损）/G7（memoryHeader 保留边界）: ${g3g7Visible ? '✓' : '✗'}`);
  if (!g3g7Visible) fail++;
  record('SC-005', fail === 0 ? 'PASS' : 'FAIL', lines);
}

// SC-006：受保护 MEM 写入/记录与 mem_* 主动查询保留（源码结构 + 回归测试存在）
function checkSc006() {
  const lines = [];
  let fail = 0;
  const runtime = read('packages/dsh-context-governance/src/compress/runtime.js');
  const index = read('packages/dsh-context-governance/src/index.js');
  const tools = read('packages/dsh-context-governance/src/tools/mem-tools.js');
  const g1Run = runBehaviorTest('test/g1-production-memquery-1.1.2.test.mjs');
  const zeroRun = runBehaviorTest('test/zero-reinjection-1.1.2.test.mjs');
  const g2Run = runBehaviorTest('test/g2-deduped-coverage-1.1.2.test.mjs');
  const rollbackRun = runBehaviorTest('test/rollback-compat-1.1.2.test.mjs');
  const g1Test = readIf('packages/dsh-context-governance/test/g1-production-memquery-1.1.2.test.mjs') ?? '';
  const g2Test = readIf('packages/dsh-context-governance/test/g2-deduped-coverage-1.1.2.test.mjs') ?? '';
  const entryFormat = read('packages/dsh-context-governance/src/memory/entry-format.js');
  const checks = [
    ['runtime 仍写保护 journal（#protectBeforeSummary/protection-write）', runtime.includes('#protectBeforeSummary') && runtime.includes("'protection-write'")],
    ['runtime 仍物化保护条目（#materializeProtection）', runtime.includes('#materializeProtection') && runtime.includes('protection-materialized')],
    ['mem_write/mem_query 工具仍存在并注册', tools.includes('MEM_WRITE_NAME') && tools.includes('MEM_QUERY_NAME') && index.includes('registerMemoryTools')],
    ['memoryHeader 既有能力文件仍在（不在取消范围）', existsSync(path.join(PKG, 'src', 'memory', 'header.js')) && index.includes('memoryHeader')],
    ['生产默认 apply + 非空 session 的 G1 行为回归真实通过（非裸根库/空 exec）', g1Run.ok && g1Test.includes('await apply(ctx') && g1Test.includes('exec.agent.session = built.session') && g1Test.includes("delete process.env.DSH_CG_SESSION_MEMORY")],
    ['零回注/记忆保留专项行为回归真实通过（生产式 registerMemoryTools/resolver + 非空 session）', zeroRun.ok && read('packages/dsh-context-governance/test/zero-reinjection-1.1.2.test.mjs').includes('registerMemoryTools') && read('packages/dsh-context-governance/test/zero-reinjection-1.1.2.test.mjs').includes('appendAttempts, 0')],
    ['G2 deduped 覆盖资格反例/正例行为回归真实通过（pending/superseded/expired/ordinary 不授覆盖）', g2Run.ok],
    ['O1 公开 create 的普通 writer:rule 同结构条 ID>=1000 不获 kind/不授覆盖/假 pass 消失（回归含 fail-closed 恢复/pending、B1 在途保护不撞号/S1、R10-1 materialize 并发/残留重放幂等与真冲突归档重试、R11-FP 合法编辑后旧 journal 重放保持同一记录）', g2Run.ok && g2Test.includes('G2/O1') && g2Test.includes('可恢复 fail-closed') && g2Test.includes('G2/R6') && g2Test.includes('G2/B1') && g2Test.includes('G2/S1') && g2Test.includes('G2/R10-1') && g2Test.includes('G2/R11-FP') && read('packages/dsh-context-governance/src/memory/store.js').includes("'.ordinary-ids'") && read('packages/dsh-context-governance/src/memory/store.js').includes('#ordinaryLedgerWritable') && read('packages/dsh-context-governance/src/memory/store.js').includes("'.ordinary-ids.pending'") && read('packages/dsh-context-governance/src/memory/store.js').includes('#nextOrdinaryEntryId') && read('packages/dsh-context-governance/src/memory/store.js').includes('#materializeInFlight')],
    ['R2/G2 旧版无 sidecar 保护条由固定保护结构推断同 kind（H 回归真实通过）', g2Run.ok && g2Test.includes('G2/H') && g2Test.includes('模拟 1.1.1 留下的根')],
    ['R1 回滚兼容行为回归真实通过（1.1.2 写 → git HEAD 1.1.1 读/写），topics 格式不写 protectionKind', rollbackRun.ok && !entryFormat.includes('protectionKind') && read('packages/dsh-context-governance/src/memory/store.js').includes("'.entry-kinds'")],
  ];
  for (const [label, ok] of checks) {
    lines.push(`${label}: ${ok ? '✓' : '✗'}`);
    if (!ok) fail++;
  }
  lines.push('SC-006 行为证据：本脚本已实际执行 g1-production、zero-reinjection、g2-deduped/legacy/O1 与 rollback-compat 专项（见上 ✓/✗）；真机最终候选端到端仍留验收单实测。');
  record('SC-006', fail === 0 ? 'PASS' : 'FAIL', lines);
}

console.log('verify-spec-002-1.1.2 · SC-001..SC-006 本地机检（零自动回注口径）');
console.log(`root: ${ROOT}`);
console.log('');
const safe = (id, fn) => {
  try { fn(); } catch (error) {
    if (!results.some((item) => item.id === id)) record(id, 'FAIL', [`检查内部异常: ${error?.message ?? String(error)}`]);
  }
};
safe('SC-001', checkSc001);
safe('SC-002', checkSc002);
safe('SC-003', checkSc003);
safe('SC-004', checkSc004);
safe('SC-005', checkSc005);
safe('SC-006', checkSc006);
for (const { id, status, lines } of results) {
  console.log(`${id}: ${status}`);
  for (const line of lines) console.log(`  - ${line}`);
}
const pass = results.filter((item) => item.status === 'PASS').length;
const fail = results.filter((item) => item.status === 'FAIL').length;
console.log('');
console.log(`SUMMARY: PASS=${pass} FAIL=${fail}`);
console.log(`RESULT: ${fail === 0 ? 'PASS' : 'FAIL'}`);
console.log(`EXIT: ${fail === 0 ? 0 : 1} (${fail === 0 ? 'all local applicable SC PASS' : `${fail} FAIL`})`);
process.exit(fail === 0 ? 0 : 1);
