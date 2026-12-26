#!/usr/bin/env node
/**
 * REQ-20261225-01 R3 / SC-01..SC-25 的独立测试验收入口（测试写域）。
 *
 * 只做三件事：读取 --spec 指定的现行规范并按内容哈希锚定；对下方明确列出的
 * 测试文件与完整精确标题运行 Node 内置测试报告器；据真实 TAP 结果逐 SC 标明
 * PASS/FAIL/BLOCKED/NOT-AUTOMATED。没有宽泛 regex 判绿、没有用旧报告判绿。
 *
 * PASS 的含义仅为“该 SC 列出的可执行 oracle 在隔离合成候选上通过”，
 * 不代表整条 SC 的所有真机、真实耐久/落盘、真实桌面或用户验收已经满足。
 * 不创建正式报告/验收单，不签放行。RESULT=PASS 也仅在 25/25 真 PASS 时出现。
 *
 * 用法（cwd 无关；ROOT 由本文件位置推出）：
 *   node tests/verify-spec-003-r3-summary-checkpoint.mjs --spec <现行spec.md> [--json]
 * 退出码：0 仅 25/25 PASS；1 有 FAIL（含 oracle 红/缺失/执行异常）；
 *         2 无 FAIL 但有 BLOCKED/NOT-AUTOMATED（本候选常态）。
 * --json 在普通输出后追加 JSON_BEGIN..JSON_END 的机器摘要，不另跑测试。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT), '..');
const PKG = path.join(ROOT, 'packages', 'dsh-context-governance');
const EXPECTED_SPEC_SHA = '5F2127B012E062010659DC924C941F34FB614E8E9137FAF565687A1F2F2ED609';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex').toUpperCase();

const argv = process.argv.slice(2);
let specArg = null;
let json = false;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--json') json = true;
  else if (arg === '--spec' && i + 1 < argv.length) specArg = argv[++i];
  else if (arg.startsWith('--spec=')) specArg = arg.slice('--spec='.length);
  else { console.error(`未知或缺少值的参数：${arg}（用法：--spec <spec.md> [--json]）`); process.exitCode = 1; }
}
if (process.exitCode === 1) process.exit(1);
if (!specArg && process.env.REQ003_SPEC) specArg = process.env.REQ003_SPEC;
if (!specArg) { console.error('缺少 --spec <现行 spec.md>；脚本不内置、不复制规范正文。'); process.exit(1); }

const startedAt = new Date().toISOString();
const specFile = path.resolve(process.cwd(), specArg);
if (!existsSync(specFile)) { console.error(`spec 不存在：${specFile}`); process.exit(1); }
const specBytes = readFileSync(specFile);
const specSha = sha256(specBytes);
const specText = specBytes.toString('utf8').replace(/^\uFEFF/, '');
const specLines = specText.split(/\r?\n/).filter((line, i, arr) => !(i === arr.length - 1 && line === '')).length;
// R3 的 SC-15 还有一条“SC-15 的 R3 安全资格验收”补充句；只计正式的
// “SC-nn（FR…）”主判据标题，不把补充句重复计为第 26 个 SC。
const specSc = [...specText.matchAll(/^- \*\*SC-(\d{2})（/gm)].map((m) => `SC-${m[1]}`);
const specValid = specSha === EXPECTED_SPEC_SHA && specLines === 269 && specSc.length === 25
  && new Set(specSc).size === 25 && /^\*\*Status\*\*: Confirmed/.test(specText);

const git = (...args) => {
  const r = spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
};
let pkgVersion = null;
try { pkgVersion = JSON.parse(readFileSync(path.join(PKG, 'package.json'), 'utf8')).version ?? null; } catch { /* record null */ }
const meta = {
  requirement: 'REQ-20261225-01', round: 'R3', root: ROOT, head: git('rev-parse', 'HEAD'),
  tree: git('rev-parse', 'HEAD^{tree}'), parent: git('rev-parse', 'HEAD^'), branch: git('branch', '--show-current'),
  packageVersion: pkgVersion, node: process.version, specPath: specFile, specSha256: specSha,
  specLines, specScCount: specSc.length, specValid, scriptPath: SCRIPT, scriptSha256: sha256(readFileSync(SCRIPT)),
  startedAt, finishedAt: null,
};

console.log('REQ-20261225-01 R3 summary-checkpoint independent executable SC oracle');
console.log(`ROOT: ${meta.root}`);
console.log(`HEAD: ${meta.head}`);
console.log(`TREE: ${meta.tree}`);
console.log(`PARENT: ${meta.parent}`);
console.log(`BRANCH: ${meta.branch}`);
console.log(`PACKAGE_VERSION: ${JSON.stringify(meta.packageVersion)}`);
console.log(`NODE: ${meta.node}`);
console.log(`SPEC: ${meta.specPath}`);
console.log(`SPEC_SHA256: ${meta.specSha256}`);
console.log(`SPEC_LINES: ${meta.specLines}`);
console.log(`SPEC_VALID: ${meta.specValid}`);
console.log(`SCRIPT: ${meta.scriptPath}`);
console.log(`SCRIPT_SHA256: ${meta.scriptSha256}`);
console.log(`TIME: ${meta.startedAt}`);
console.log('BOUNDARY: 隔离合成行为机检不冒充真机/真实durable/用户验收；不预填验收单；本脚本不签放行。');
if (!specValid) {
  console.log('PREFLIGHT: FAIL — spec 必须为已确认 R3 269 行/25 SC/上列哈希；不据错规范判绿。');
  console.log('SUMMARY: TOTAL=25 PASS=0 FAIL=25 BLOCKED=0 NOT-AUTOMATED=0');
  console.log('RESULT: FAIL');
  console.log('EXIT: 1');
  process.exitCode = 1;
} else {
  const SCS = [
    {
      id: 'SC-01', fr: 'FR-01', ts: 'TS-01', outcome: 'BLOCKED',
      reason: '无直接行为 oracle 同时证明记录内容排除了 checkpoint 独有内容、未另写/重总结（引擎调用次数不因本功能新增）。现有精确读取与全文相等测试只证明读回原文一致，不能单独充当该反事实。',
      owner: '测试岗补强 oracle（开发提供通用模型调用计数/契约落点）；本脚本不扩测试。',
    },
    {
      id: 'SC-02', fr: 'FR-02', ts: 'TS-01', outcome: 'PASS',
      boundary: '仅合成公开闭合链：自动 end 后读、未闭合/error end 不读；manual 成功 done/缺回执、early 元数据与 flush/reject 负例的隔离候选 oracle。不证明宿主真实 durable/flush ack、掉电或真实桌面；R-01 解释的合成合法形状边界仍须 lead/审核裁量。',
      oracles: [
        ['test/summary-capture.test.mjs', 'auto：end 后才精确读 summarySeq 原文并原样写入（多块/首尾空白/>8000）'],
        ['test/summary-capture.test.mjs', 'auto：未闭合（仅 summary/缺 end）不读不写；无 start 不写；end error（含空串）不读不写'],
        ['test/summary-capture.test.mjs', 'manual：end 未 done 不写；run+成功 done 且 sourceEventSeq===summarySeq 才写；失败/错 seq 不写'],
        ['test/summary-capture.test.mjs', 'early：仅 compactNow 元数据到达才写；null/无元数据/不匹配不写；turn:null'],
        ['test/r01-closure-boundary.test.mjs', 'R-01/SC-02 manual（合成）：无 error end 后持久化 flush 拒绝/缺成功回执 → 不读、不 append、不写；旧摘要原样'],
        ['test/r01-closure-boundary.test.mjs', 'R-01/SC-02 early（合成）：完整无 error end 已观测、但 compactNow reject/持久化 flush 失败 → 不回调元数据、不读不写'],
      ],
    },
    {
      id: 'SC-03', fr: 'FR-03', ts: 'TS-02', outcome: 'BLOCKED',
      reason: '缺直接 oracle 断言记录读写失败时原压缩结果/流程与用户可见行为保持不变（现为事件注入+存储失败局部证据）；须把失败隔离完整判据落为可失败的行为测试。',
      owner: '测试岗（oracle 缺口）；如契约落点不清由开发确认。',
    },
    {
      id: 'SC-04', fr: 'FR-04', ts: 'TS-03', outcome: 'PASS',
      boundary: '三条路径在隔离替身/合成夹具下各验成功一次；不是实机自动/手动/早压端到端，也不签放行。',
      oracles: [
        ['test/summary-capture.test.mjs', 'auto：end 后才精确读 summarySeq 原文并原样写入（多块/首尾空白/>8000）'],
        ['test/summary-capture.test.mjs', 'manual：end 未 done 不写；run+成功 done 且 sourceEventSeq===summarySeq 才写；失败/错 seq 不写'],
        ['test/summary-capture.test.mjs', 'early：仅 compactNow 元数据到达才写；null/无元数据/不匹配不写；turn:null'],
      ],
    },
    {
      id: 'SC-05', fr: 'FR-05', ts: 'TS-03', outcome: 'PASS',
      boundary: '同进程不同 K 同文均记、同 K 重复 end/重送一条且不覆盖，以及新 capture 实例同一 core root 重送不增条；核心 store 重开去重。合成候选 oracle，不称真实 DSH 重启或长期全负载。',
      oracles: [
        ['test/summary-capture.test.mjs', 'auto：不同 K 同文各一条；同 K 重复 end / 重送只一条且不覆盖'],
        ['test/summary-capture.test.mjs', '重启（新 capture 实例、同一 core root）重送已存在周期：core 去重不增第二条'],
        ['test/summary-store.test.mjs', '追加/去重/排序/隔离：不同 cycle 同文各一条、同 cycle 恰一、跨会话隔离'],
      ],
    },
    {
      id: 'SC-06', fr: 'FR-06', ts: 'TS-01', outcome: 'BLOCKED',
      reason: '已有“end error 不读不写”的直接负例（SC-02 oracle 中运行），但失败/中止时“不含正文原因可审计”的完整请求未由该测试断言，也无独立精确标题 oracle；不得把半覆盖当 PASS。',
      owner: '测试岗补失败/中止审计行为 oracle；若无失败审计的契约落点由开发/需求确认。',
    },
    {
      id: 'SC-07', fr: 'FR-07', ts: 'TS-04', outcome: 'BLOCKED',
      reason: '已有五类/负例部分行为（含 SC-15 oracle），但 SC-07 还要求同一字面 K 跨分支独立 T/N/保留/清理/重置、互不复制或串父历史的完整矩阵；现有 scope 单测与摘要隔离片段不足以单独判整 SC PASS。',
      owner: '测试岗补 SC-07 分支归属/保留/重置集成 oracle；本脚本不扩测试。',
    },
    {
      id: 'SC-08', fr: 'FR-08', ts: 'TS-02', outcome: 'PASS',
      boundary: '故障注入与真实本地 summary core；仅合成失败/重送边界（明确未提交→宿主自行新链恰一条；已提交/不明/终态不多写），不是实际 DSH 重启或宿主日志回读审计。',
      oracles: [
        ['test/summary-capture.test.mjs', '失败：append ambiguous 后重送不再写；uncommitted-failed 后新正常同 K 链可写一条；append 抛错不抛出'],
        ['test/summary-capture-known-uncommitted.test.mjs', 'R4 真实 core 终态不放松：ambiguous、lock-timeout(unknown)、真 invalid-blocks 均不允许同 K 新链再写'],
        ['test/summary-capture-known-uncommitted.test.mjs', 'R4 真实 core：rename 前失败 uncommitted-failed → 新链同 K success 恰一条；已有 ledger 的 uncommitted 分支仍可用'],
        ['test/summary-capture-known-uncommitted.test.mjs', 'R4 真实 core：遗留 temp 清理失败（无写入尝试）→ 修复后宿主新链同 K success 恰一条；旧失败审计仍在，再送不重复'],
      ],
    },
    {
      id: 'SC-09', fr: 'FR-09', ts: 'TS-05', outcome: 'PASS',
      boundary: '摘要侧多块/首尾空白/>8000/假凭据样式/CJK/特殊字符原样、长度与搜索尾部动态 oracle；普通记忆的 8,000/筛选“未放宽”未由这些测试单独重证（不是把旧结论当新通过），整体验收仍待补。',
      oracles: [
        ['test/summary-store.test.mjs', '完整原样：多块、首尾空白换行、>8000、<!--、假凭据样式、CJK、特殊字符'],
        ['test/summary-tools.test.mjs', '摘要列表（type摘要/text/无text/长文）只返回定位元数据，无 text/detail/blocks/片段；count/total 仅摘要'],
        ['test/summary-capture.test.mjs', 'auto：end 后才精确读 summarySeq 原文并原样写入（多块/首尾空白/>8000）'],
      ],
    },
    {
      id: 'SC-10', fr: 'FR-10、FR-11', ts: 'TS-06', outcome: 'PASS',
      boundary: '固定“摘要”类型、标题不载正文、普通/摘要筛选与 mem_write 拒绝手动摘要的合成 core/tool oracle；不代替真实 UI 验收。',
      oracles: [
        ['test/summary-store.test.mjs', '完整原样：多块、首尾空白换行、>8000、<!--、假凭据样式、CJK、特殊字符'],
        ['test/summary-tools.test.mjs', 'schema：查询 type 枚举增加摘要；mem_write type 枚举不含摘要且写入摘要被拒；普通写入不变'],
        ['test/summary-tools.test.mjs', '普通 type 不混摘要：type=fact 的 ids 含 SUM 仍只走普通路径，不解析摘要 store'],
        ['test/summary-tools.test.mjs', '摘要列表（type摘要/text/无text/长文）只返回定位元数据，无 text/detail/blocks/片段；count/total 仅摘要'],
      ],
    },
    {
      id: 'SC-11', fr: 'FR-12', ts: 'TS-06', outcome: 'BLOCKED',
      reason: '缺“仅在压缩前聊天/工具结果/系统提示中出现的合成哨兵未进摘要记录”的行为 oracle；现有记录含 session/cycle/hostTime 的读取测试不能替代该反向存储证据。',
      owner: '测试岗补合成哨兵存储边界 oracle。',
    },
    {
      id: 'SC-12', fr: 'FR-13', ts: 'TS-06', outcome: 'BLOCKED',
      reason: '已有 mem_write 不接受摘要类型的 schema/创建拒绝（可在 SC-10 证据中复核），但未直接验证对既有摘要的 update/confirm/单独 delete 路径均不可用；不能由前者自动推出整条。',
      owner: '测试岗补摘要只追加/无手动变更 oracle。',
    },
    {
      id: 'SC-13', fr: 'FR-14', ts: 'TS-05、TS-07', outcome: 'PASS',
      boundary: '真实摘要 core/tool 的 trim 后大小写不敏感字面 includes、CJK 中段与超长尾部命中；合成夹具候选 oracle，不称真实 UI/模糊搜索。',
      oracles: [
        ['test/summary-store.test.mjs', '完整原样：多块、首尾空白换行、>8000、<!--、假凭据样式、CJK、特殊字符'],
        ['test/summary-tools.test.mjs', '摘要列表（type摘要/text/无text/长文）只返回定位元数据，无 text/detail/blocks/片段；count/total 仅摘要'],
      ],
    },
    {
      id: 'SC-14', fr: 'FR-14、FR-15、FR-16、FR-17', ts: 'TS-06、TS-08', outcome: 'PASS',
      boundary: '真实摘要 core + MemoryStore/指针桩的列表无正文、ids 同会话全文、跨会话不可取、计数隔离与普通路径保持；合成候选 oracle，不称真实 DSH 生产存储。',
      oracles: [
        ['test/summary-tools.test.mjs', '摘要列表（type摘要/text/无text/长文）只返回定位元数据，无 text/detail/blocks/片段；count/total 仅摘要'],
        ['test/summary-tools.test.mjs', 'type摘要 + ids 展开全文；跨会话/未知 ids 取不到；ids 上限 20 仍生效'],
        ['test/summary-tools.test.mjs', '无 type 的混合 ids：摘要只按 id 展开；普通 id 原路径原字段；按原 ID 顺序合并，limit 整体生效'],
        ['test/summary-tools.test.mjs', '无 type 不混摘要、不触摘要 store；普通列表/ids 路径保持原行为（含指针库）'],
      ],
    },
    {
      id: 'SC-15', fr: 'FR-18、FR-19（含 FR-19·R3）', ts: 'TS-09、TS-18', outcome: 'PASS',
      boundary: '真实 apply→guard/verify 的隔离合成五类用户分支（ordinal/普通 fork/side/rewind/携父历史 fork）本期三 kind 证据持久、原谓词消费、无 loss、rule-injection 独立 skip；负对照/坏证/旧条不借证由列出的原测试覆盖。临时 profile/home 与合成 header，非真机；未重审 FR-18 全部旁路，整 SC 仍非验收签字。',
      oracles: [
        ['test/r3-branch-evidence-eligibility.test.mjs', 'R3 A：真实 apply 五类用户分支各写本会话本期同 K 同文摘要、三 kind 持久证据，原谓词消费且无损失'],
        ['test/r3-branch-evidence-eligibility.test.mjs', 'R3 A 负对照：官方 origin / 自有 projection / 自有 descriptor 不记摘要不写证据；继承 descriptor 的用户 fork 允许'],
        ['test/r3-branch-evidence-eligibility.test.mjs', 'R3 A 负例：未知身份不默许；无根/未纳管不写；坏证不借证且 loss entries=0；无合格 kind 不造 pass；摘要独立仍记'],
        ['test/r3-evidence-successor.test.mjs', 'R3 N1 正例：旧普通同标题条与旧合法保护条在场时，本周期真实有效 psev 只覆盖本期三项，无 loss、旧条原样'],
        ['test/r3-evidence-successor.test.mjs', 'R3 N2 正例：错 cycle/错 session 两份合法 committed 邻证仍在，当前 identity 有自身证据时只消费当期 psev 三项，邻证原样'],
        ['test/evidence-r03-r1-equivalence.test.mjs', 'R-03 等价正例：两个同标题周期的本期证据分别覆盖三项，新 ID 不复用；旧普通/旧保护有效条与摘要都不授新覆盖'],
      ],
    },
    {
      id: 'SC-16', fr: 'FR-20、FR-21', ts: 'TS-09、TS-10', outcome: 'BLOCKED',
      reason: '仅有部分旧条原样/普通查询保留证据；缺覆盖 active/proposed/superseded/expired 预设各态的升级前后逐项不变与所有旧自动保护类无新增的完整行为 oracle。',
      owner: '测试岗补旧条矩阵/普通能力回归（SC-15 的部分旧条 oracle 不重复冒充）。',
    },
    {
      id: 'SC-17', fr: 'FR-22、FR-23', ts: 'TS-11', outcome: 'BLOCKED',
      reason: '有 appendCalls=0、普通列表隔离及跨会话 ids 片段，但缺记录前后 session/surface/模型请求对照与摘要存在时 memoryHeader 行为不变的直接 oracle；不能仅由摘要写入成功推出零自动回注。',
      owner: '测试岗补零回注/memoryHeader/新会话不继承的整合对照 oracle。',
    },
    {
      id: 'SC-18', fr: 'FR-24、FR-26', ts: 'TS-19', outcome: 'PASS',
      boundary: '可控时钟/合成摘要夹具下默认 T=30 N=100、hostTime 反置保存/访问时间、T/N 各自及同时越界从最旧、同刻守约束；不把同刻先后次序当判据。非真实墙钟/真机。',
      oracles: [
        ['test/summary-store.test.mjs', '按 hostTime 排序与到期，不随保存/访问时间变化（clock 故意相反）'],
        ['test/summary-retention.test.mjs', '默认有效值 30/100 且不伪造显式设置'],
        ['test/summary-retention.test.mjs', 'T、N 任一越界都从最旧清到两条件同时满足'],
        ['test/summary-retention.test.mjs', '同刻视为同样新旧：不要求稳定业务序，但 T/N 约束仍满足'],
        ['test/summary-retention.test.mjs', 'T 边界：恰好 T 天到期删除，差 1ms 保留（BigInt 比较，不经 Date）'],
        ['test/summary-retention.test.mjs', 'N 边界：等于 N 保留，N+1 从最旧整条删除'],
      ],
    },
    {
      id: 'SC-19', fr: 'FR-25、FR-27', ts: 'TS-12', outcome: 'BLOCKED',
      reason: '有触达清理、tombstone/temp 的部分动态测试，但缺“摘要功能自有的全部分类派生（索引/内存磁盘搜索/缓存/临时件/诊断副本/可恢复备份）清除后均不可命中或恢复”的完整枚举与反例 oracle；不得以查询列表为空代替全部派生态。',
      owner: '测试岗补整条删除派生态盘点 oracle；实现载体清单由开发提供。',
    },
    {
      id: 'SC-20', fr: 'FR-33、FR-34', ts: 'TS-17', outcome: 'PASS',
      boundary: '白名单/真实 AuditLog JSONL/失败与清理审计无正文/敏感哨兵不在审计的合成或真实本地文件 oracle；不证明真机宿主全局日志、真实凭据或掉电可靠。',
      oracles: [
        ['test/summary-audit.test.mjs', '新增摘要事件全部在 AUDIT_EVENTS；白名单旧字段不变且新增只元数据字段'],
        ['test/summary-audit.test.mjs', '写入成功/失败/去重/已删重送：元数据完整且白名单丢弃正文、片段、hash、错误自由文本'],
        ['test/summary-audit.test.mjs', '真实 AuditLog JSONL：写入/失败/清理/去重/保留可追溯，敏感哨兵与正文、hash 不在文件里'],
        ['test/summary-tools.test.mjs', '查询清理失败 fail-closed：不返回过期正文，不造成功结果；审计无正文'],
      ],
    },
    {
      id: 'SC-21', fr: 'FR-28', ts: 'TS-13', outcome: 'BLOCKED',
      reason: '已有“调 N/T 立即重估并清旧、已删不恢复”的存储层直接测试，但 SC-21 同时要求只清摘要不影响普通/旧保护条；所选行为测试未直接断言该隔离，不以静态读码补绿。',
      owner: '测试岗补改设置后普通/旧保护不变的同链 oracle。',
    },
    {
      id: 'SC-22', fr: 'FR-29', ts: 'TS-14', outcome: 'PASS',
      boundary: '规范十进制串原值往返、至少 9007199254740993 与 100000000000000000000、5000/6000 位 HTTP/core/客户端原串、BigInt 边界与非法拒绝；真实本地 HTTP loopback/合成 core/client mock，不是已装 UI。',
      oracles: [
        ['test/summary-retention.test.mjs', 'T/N 仅接受规范十进制正整数字符串（无符号/空白/前导零/小数/指数/空）'],
        ['test/summary-retention.test.mjs', '超大 T/N：保存原值可比较，不提前误删'],
        ['test/summary-retention.test.mjs', 'T 边界：恰好 T 天到期删除，差 1ms 保留（BigInt 比较，不经 Date）'],
        ['test/summary-store.test.mjs', '非法 T/N 不改原值、不触发清理；T/N 精确大数原样往返跨重开'],
        ['test/settings-summary-retention.test.mjs', 't13 F3 真实流式 HTTP：>5000 位 T/N POST→GET 原串→core 重开→/cg set 原样写回；仅 >1MiB 才 413'],
        ['test/settings-summary-retention-client.test.mjs', 'c9 F3 客户端大数往返：GET 5000/6000 位原串→输入框原样显示（无 maxlength 截断）→保存 POST 同长原串→已保存'],
      ],
    },
    {
      id: 'SC-23', fr: 'FR-30', ts: 'TS-15', outcome: 'BLOCKED',
      reason: '命令/服务/HTTP/客户端的测试分别存在，但客户端用 fakeFetch、服务端路由用真实 core，缺少同一当前后端上“命令写→真实设置页读、设置页写→命令读”的同链两前端 oracle；不把分别通过当同一份值已联验。',
      owner: '测试岗补两前端同 service/同会话集成 oracle。',
    },
    {
      id: 'SC-24', fr: 'FR-31', ts: 'TS-16', outcome: 'BLOCKED',
      reason: '已有同进程 core 重开读回 retention 的片段，但缺插件/DSH 重启及 A2 超过 90 天/500 条淘汰后 T/N 仍在的直接行为 oracle；不能以新 store 对象替代整套重启。',
      owner: '测试岗补重启+A2 淘汰隔离 oracle。',
    },
    {
      id: 'SC-25', fr: 'FR-32', ts: 'TS-16', outcome: 'PASS',
      boundary: '真实 summary core/service 的 summaryReset 只动当前会话摘要默认 30/100并立即重估/tombstone、不触其他设置/会话，客户端真实 hooks reset 路由；客户端 fetch 为合成替身，非真机桌面两前端同屏实测。',
      oracles: [
        ['test/settings-summary-retention.test.mjs', 't5 summaryReset 只恢复本会话摘要默认并立即重估（旧条目删除、tombstone 留、不复活），不触其他设置/会话'],
        ['test/settings-summary-retention.test.mjs', 't4 会话 A/B 隔离；普通 reset/clear 只清 A1/A2 不清摘要 T/N；show 显示独立摘要行'],
        ['test/settings-summary-retention-client.test.mjs', 'c5 非法输入不发 POST；reset 只发 summary 路由 {sessionId, reset:true}；部分提交不算成功并显示实际值'],
      ],
    },
  ];
  const ALLOWED = new Set(['PASS', 'FAIL', 'BLOCKED', 'NOT-AUTOMATED']);
  if (SCS.length !== 25 || SCS.some((s, i) => s.id !== `SC-${String(i + 1).padStart(2, '0')}` || !ALLOWED.has(s.outcome))) {
    throw new Error('内部 SC 目录必须按 SC-01..SC-25 完整、唯一且有明确状态');
  }

  // 同一(文件,精确标题)只运行/计一次；每个 SC 的 PASS 必须全部来自这里的原测试结果。
  const wanted = new Map();
  for (const sc of SCS) {
    if (sc.outcome !== 'PASS') {
      if (sc.oracles !== undefined) throw new Error(`${sc.id} 非 PASS 不得带 oracle 列表`);
      continue;
    }
    if (!Array.isArray(sc.oracles) || sc.oracles.length === 0) throw new Error(`${sc.id} PASS 无 oracle`);
    for (const [file, title] of sc.oracles) {
      const key = `${file}\u0000${title}`;
      if (!wanted.has(key)) wanted.set(key, { file, title, ok: null, number: null, why: '未运行' });
    }
  }
  const byFile = new Map();
  for (const entry of wanted.values()) {
    if (!byFile.has(entry.file)) byFile.set(entry.file, []);
    byFile.get(entry.file).push(entry);
  }
  const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const runs = [];
  for (const [file, entries] of byFile) {
    const abs = path.join(PKG, file);
    if (!existsSync(abs)) {
      for (const e of entries) { e.ok = false; e.why = '测试文件不存在'; }
      runs.push({ file, status: null, error: 'TEST_FILE_MISSING', counts: {} });
      continue;
    }
    const pattern = `^(?:${entries.map((e) => escapeRegex(e.title)).join('|')})$`;
    const args = ['--test', '--test-reporter=tap', '--test-concurrency=1', `--test-name-pattern=${pattern}`, file];
    const r = spawnSync(process.execPath, args, { cwd: PKG, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const stdout = r.stdout ?? '';
    const stderr = r.stderr ?? '';
    const parsed = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(not ok|ok) (\d+) - (.+)$/.exec(line);
      if (!m) continue;
      const title = m[3].replace(/\s+# (?:SKIP|TODO).*$/i, '');
      if (!parsed.has(title)) parsed.set(title, { ok: m[1] === 'ok', number: Number(m[2]) });
    }
    const counts = {};
    for (const m of stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm)) counts[m[1]] = Number(m[2]);
    const spawnProblem = r.error ? String(r.error.code ?? r.error.message) : (r.status === null ? `signal:${r.signal ?? 'null'}` : '');
    for (const e of entries) {
      const got = parsed.get(e.title);
      if (got && r.status === 0 && !spawnProblem) { e.ok = true; e.number = got.number; e.why = `TAP ok ${got.number}`; }
      else if (got) { e.ok = false; e.number = got.number; e.why = `TAP ${got.ok ? 'ok' : 'not ok'} ${got.number}，但文件退出/执行=${r.status ?? (spawnProblem || '异常')}`; }
      else { e.ok = false; e.why = `TAP 精确标题缺失（文件退出=${r.status ?? (spawnProblem || '异常')}）`; }
    }
    runs.push({
      file, status: r.status, signal: r.signal ?? null, error: spawnProblem || null, counts, entries: entries.length,
      ok: r.status === 0 && !spawnProblem ? entries.filter((e) => e.ok).length : 0,
      stderrTail: stderr.trim() ? stderr.trim().slice(-4000) : '',
      notOk: entries.filter((e) => !e.ok).map((e) => ({ title: e.title, why: e.why })),
    });
  }
  for (const sc of SCS) {
    if (sc.outcome === 'PASS') {
      const matched = sc.oracles.map(([file, title]) => wanted.get(`${file}\u0000${title}`));
      sc.oracleRows = matched.map((e) => ({ file: e.file, title: e.title, result: e.why, number: e.number }));
      if (!matched.every((e) => e.ok === true)) sc.outcome = 'FAIL';
    }
  }

  for (const sc of SCS) {
    console.log(`${sc.id} [FR ${sc.fr}; ${sc.ts}] ${sc.outcome}`);
    if (sc.outcome === 'PASS' || sc.outcome === 'FAIL') {
      for (const row of sc.oracleRows) console.log(`  oracle: ${row.file} :: ${row.title} => ${row.result}`);
      console.log(`  boundary: ${sc.boundary}`);
    } else {
      console.log(`  reason: ${sc.reason}`);
      console.log(`  owner: ${sc.owner}`);
    }
  }
  console.log('');
  console.log('RAW TEST RUNS (whitelisted files/exact titles; TAP reporter; concurrency=1):');
  for (const run of runs) {
    const cnt = run.counts;
    console.log(`FILE ${run.file} EXIT=${run.status ?? 'NULL'}${run.error ? ` ERROR=${run.error}` : ''} SELECTED=${run.entries} ok=${run.ok} tapTests=${cnt.tests ?? '?'} pass=${cnt.pass ?? '?'} fail=${cnt.fail ?? '?'} skipped=${cnt.skipped ?? '?'} cancelled=${cnt.cancelled ?? '?'}`);
    for (const bad of run.notOk) console.log(`  NOT-OK: ${bad.title} :: ${bad.why}`);
    if (run.stderrTail) console.log(`  STDERR-TAIL: ${run.stderrTail.replace(/\r?\n/g, ' | ')}`);
  }
  const pass = SCS.filter((s) => s.outcome === 'PASS').length;
  const fail = SCS.filter((s) => s.outcome === 'FAIL').length;
  const blocked = SCS.filter((s) => s.outcome === 'BLOCKED').length;
  const notAutomated = SCS.filter((s) => s.outcome === 'NOT-AUTOMATED').length;
  const result = fail > 0 ? 'FAIL' : (pass === 25 ? 'PASS' : 'INCOMPLETE');
  const exitCode = fail > 0 ? 1 : (pass === 25 ? 0 : 2);
  meta.finishedAt = new Date().toISOString();
  const output = { meta, boundary: '隔离合成行为机检不冒充真机/真实durable/用户验收；不预填验收单；不签放行。', scs: SCS, runs, summary: { total: 25, pass, fail, blocked, notAutomated }, result, exitCode };
  console.log('');
  console.log(`SUMMARY: TOTAL=25 PASS=${pass} FAIL=${fail} BLOCKED=${blocked} NOT-AUTOMATED=${notAutomated}`);
  console.log(`RESULT: ${result}`);
  console.log(`EXIT: ${exitCode}`);
  if (json) console.log(`JSON_BEGIN\n${JSON.stringify(output, null, 2)}\nJSON_END`);
  process.exitCode = exitCode;
}
