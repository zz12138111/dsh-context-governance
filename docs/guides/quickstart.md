# 快速上手 —— 上下文治理插件

> 面向用户的正式指南，位于 `docs/guides/`。**1.1.2 起 npm 彻底退出、不发布；唯一分发渠道是 GitHub Releases**；本指南在仓库内，安装包只含插件运行文件。
> 原则：只写**已具备**的能力；不写未量化的收益；不承诺未做的功能。

## 一句话

**给长任务加一层"防失忆 + 自动清理"的治理**：压缩前替你记笔记，压缩后帮你接上；不用写复杂配置，装好默认就工作。

## 安装（约 30 秒）

前置：Windows + DSH Desktop（`engines.dsh` 见仓库 README）+ Node.js `>=22.19.0`。

**先选对来源**：**GitHub Release zip = 发布包（50 文件，推荐）**；`git clone` 仓库 = **开发树（153 文件，含 `test\`）**——装出来的内容不一样；npm 不再分发。

**推荐：发布包（解压到持久路径）**

> ⚠️ **必须解压到不会被清理的目录**（**不要** `Downloads` / `tmp`）：依赖与 junction 会指向解压位置，临时目录被清理后插件即失效。

```powershell
$dst = "$env:USERPROFILE\.dsh\packages\1.1.1"
New-Item -ItemType Directory $dst -Force | Out-Null
Expand-Archive -Path .\dsh-context-governance-1.1.1.zip -DestinationPath $dst -Force
$pkg = Join-Path $dst 'dsh-context-governance'
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg -DryRun   # 先看计划
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg          # 正式执行
# 重启 DSH
```

**开发：clone 仓库（开发树）**

```powershell
git clone https://github.com/zz12138111/dsh-context-governance.git
cd dsh-context-governance
pwsh -NoProfile -File .\packages\dsh-context-governance\install.ps1
# 重启 DSH
```

脚本幂等、可重跑；`-Uninstall` 卸载，`-DryRun` 只预览；默认 `-PluginDir` = 脚本所在目录（所以 clone 后直接跑 = 指向开发树 153 文件，不是发布包 50 文件）。**1.1.0 及更早**的 zip 不含 `install.ps1`，需从仓库另取脚本再 `-PluginDir <解压目录>`；或按 Runbook。安装/卸载后**重启 DSH** 生效。
PowerShell 5.1 若被 ExecutionPolicy 拦住，用 `powershell -NoProfile -ExecutionPolicy Bypass -File ...`（只影响本次进程）。若 `node_modules\dsh-context-governance` 已是真实目录（旧装法），脚本会报错退出、**不删除**；先按 **[Runbook §4.0](../插件安装升级-Runbook.md)** 判定类型——junction 走删链接、**实体目录改名留档（不删）**，再重跑脚本。

## 你是不是遇到过这些"崩溃瞬间"？

- 刚跟模型确认完 5 个架构决定、跑了 20 轮工具，**突然触发系统压缩**。下一秒模型问你："好的，我们要做什么来着？"——你得把之前的决定、进度再啰嗦一遍。
- 换个会话接着干，模型像失忆了一样：不记得架构规范，也不记得定好的技术路线，只能手动把上一把的总结复制过来。
- 系统压得太晚：快撑爆了才压，一压丢一大片，留一堆烂摊子接不上。
- 手上好几个项目文件夹，在这个配了插件，切到另一个等于没装。
- 压了好几次，到底腾出了多少上下文、哪次压得值，心里没底。

## 它是怎么保护你的（装完即生效）

1. **压缩前先写备忘**：系统动手之前，它先把【目标、待办、最近决定、关键约束】存进**会话级记忆**；1.1.2 起只取消**压缩后的 gov 自动回注**（不推送索引/指针），需要时由模型用 `mem_*` 主动查询（默认生产接线带 session id 按 ID 可查受保护 MEM），**绝不生成第二份啰嗦的摘要**。既有新会话首步 `memoryHeader` 按边界保留，不是压缩回注。
2. **新会话自动带前情提要**：开局注入上一把的关键状态。它非常克制——**摘要条目预算 8 行、整段 ≤800 字符（实测约 69 tokens，几十个字的量）**，只带动态状态，绝不霸占模型内存。**如果和规则文件（AGENTS.md）冲突，以规则文件为准。**
3. **提前压，但不抢戏**：系统原本要等窗口**接近七成**才压；本插件默认在 **60%** 就找安全时机清理旧账，给模型留出思考空间。清理完就收手，绝不干扰系统的兜底压缩。
4. **一个会话一个档**：长时间跑自动任务用「长跑档（batch）」、写代码用「编码档（coding）」、评审用「评审档（review）」、研究用「研究档（research，完全不提前压）」。**同一个人的不同会话各用各的档，互不影响**；会话里还能临时微调，重启就回默认——敢试、不污染全局。
5. **有 session id 即纳入**：不必挨个项目配置；**记忆按会话隔离**，工作区只决定审计/分组与项目默认值。
6. **老决策自动让位**：记忆里的旧决定会被标 `[Old]` 排到末尾，**不占主预算**；自动去重/合并清理**尚未交付**（后续版本）。
7. **压缩留痕**：每次压缩前后的 token 消耗、用的什么后端，都有记录（**跨会话汇总账单尚未交付**，后续版本）。

## 怎么用？

装完就能用，默认全部开启（**提前压也在内**）；不想让它提前压，按下面两条关掉即可。

- **看状态**：`/cg status`
- **给这个会话换档**：`/cg profile review`（或 `batch` / `coding` / `research`）
- **临时改阈值**（只影响本会话，重启回默认）：`/cg set compact.at=0.65`
- **关掉本会话的提前压**：`/cg compact disarm`
- **全局关掉**：在插件配置里设 `compact.early.armed=false`，重启生效
- **提前压什么时候会动手、依赖什么、失败看到什么码**：见 **[提前压（early）能力说明](../提前压-early-能力说明.md)**

## 🚫 它不做什么（重要提醒）

- **不防误删**：系统暂不支持可靠的拦截前钩子，本插件**不能阻止**模型执行 `rm -rf` 这类危险命令。请不要让它乱删文件。
- **不存原文**：压缩不可逆，旧对话会被丢弃，只留记忆指针。**重要结论请自行存档。**
- **不做图表和计费**：只提供 token 级别的单次记录，不换算成钱，暂不支持多机器同步。

## 谁适合用？谁不适合？

- **适合**：写长代码、跑长工具链、单次任务超过 **20 轮**、需要跨会话接着干的人；同时开多个项目工作区的人。
- **不适合**：只问几句短问题的人；要求压缩后"原始对话一字不差完整保留"的人。

## ⚠️ 当前版本的已知限制

- **提前压的收益没有 A/B 数据**：机制上能更早释放上下文，但"到底省了多少"尚无实测量化。
- 单次压缩会产生少量重建开销（约 **3.4KB/次**，**估算值、非逐次实测**），暂未单列进成本字段。
- `compaction-loss{rollback-point,b-class}` 历史遗留假告警不删除；`8097e0a` 起改判 pass + `protection-covered`。
- 无 pin / 无 cwd 会话经 UI 保存时，值照写（A2 按 session id 落盘、重启保留），并留 `root-unresolved` 审计行——`reason=no-pin-or-cwd`（无法归根）或 `unmanaged-root`（有 entry 但未受管）；受管会话不写该行。
- 显式配置根内多根隔离不完整；第二个 `DSH_HOME` 未做真机覆盖。
- 完整清单见当版 Release 说明的「已知边界」，以及 [适用范围与已知限制](../适用范围与已知限制.md)。

---

## 技术说明（给要深究的人）

- 提前压阈值 `compact.at` 默认 **0.60**（真实占窗口比例；会话内可调范围 0.20 ~ `native−0.02`，但 **`<0.30` 需 `lowThresholdAck`**，**项目层最低 0.45**）；宿主原生触发点约 **67.85%–69.34%**（本机实测 0.6934；**受模型输出预留下限影响**，换模型会变）。
- header 预算默认**条目 8 行 / 整段 800 字符**，实测注入约 **69 tokens**（历史实测快照：3 条记忆、276 字符，见文末索引）；有规则文件时只带"进度/待办/决定/锚点"，无规则文件时多一行"偏好（非硬规则）"。
- 多工作区：根的判定顺序是「**显式 `projectRoot` 优先 → 工作区 `.git` 根 → cwd 归一**」——`.git` **不是**门槛（无 `.git` 的目录同样有根）；根只用于审计/分组与项目默认值。**记忆本身按会话隔离。**
- 成本：每次压缩写 `compaction-cost`（压前/压后 token、来源、后端类型）；**单次记录已提供，跨会话汇总账单尚未交付（后续版本）**。

---

## 证据索引

> **A** = 可复跑命令+输出行 / 可打开的 `文件:行`；**B** = 估算或历史快照，**非承诺**；**C** = 环境前置，**未验证/需真机**。**档位列只写单字母**（补充说明在支撑列括号内），便于机械统计。
> 行号基准：src 以 commit **`15e03bb`** 为准（此后无 src 变更，最后笔 src 变更即 `15e03bb` 自身）；`package.json` 行号随元数据笔漂移，以当前树现读为准。`v1.1.0` tag = `624db37` 早于该点，`index.js`/`cg-status.js`/`identity.js` 三处在 tag 树会偏移。

| 本文陈述 | 支撑 | 档位 |
|---|---|---|
| 安装命令可照抄执行 | `packages/dsh-context-governance/install.ps1`（**1.1.0 及更早**：不在 tag 树、也不在 Release zip 内，zip 用户须从仓库另取；**1.1.1 起 `files` 纳入该脚本**；两产物条目数出包后实测） | A |
| 脚本幂等 / `-Uninstall` / `-DryRun` | `install.ps1:59-60`（参数）+ `:534`（无变化则不改写） | A |
| 四档 profile，`research` 完全不提前压 | `src/policy.js:43-47`（`:47` = `research: Object.freeze({ 'compact.early': false })`） | A |
| 记忆按会话隔离 | `src/memory/session-store.js:149`（按完整 `sessionId` 建目录）+ `:145`（空 id 直接抛错）；可复跑 `node --test test/c38-shared-import.test.mjs` | A |
| 根的判定顺序（`projectRoot` → `.git` 根 → cwd 归一） | `src/roots/registry.js:240`（显式根）→ `:241`（`.git` 上溯）→ `:512`（cwd 归一）；首挂载 `src/roots/identity.js:220-223` | A |
| `compact.at` 会话内下界 0.20 | `src/policy.js:71` = `export const AT_MIN = 0.2;`（生效点 `:171`） | A |
| `<0.30` 需 `lowThresholdAck` | `src/policy.js:298` + `:303` | A |
| 项目层最低 0.45 | `src/policy.js:73` = `export const PROJECT_AT_MIN = 0.45;` | A |
| `native−0.02` 不抢宿主 | `src/policy.js:57` = `export const WINDOW_USABLE_MARGIN = 0.02;`（使用点 `:62`、`:67`） | A |
| header 条目 8 行 / 整段 800 字符 | `src/memory/header.js:22-23`；整段硬截断 `:128` | A |
| 实测注入约 69 tokens | 历史快照 `analysis/req-20261025-11/T3-评测记录.md:29`（3 条 / 276 字符）；算式 `src/memory/header.js:156`（非当前默认值） | B |
| 宿主原生触发点 67.85% | `src/policy.js:53` = `NATIVE_DEFAULT_RATIO = 0.6785`（即 67.85%） | A |
| 宿主原生触发点 69.34%（本机实测） | 本机实测窗口值；受模型输出预留下限影响，**换模型会变**（**需真机**） | C |
| 每次压缩写 `compaction-cost` | `src/audit.js:230`（白名单）+ `src/compress/runtime.js:1843`（发出点） | A |
| 单次重建开销约 3.4KB/次 | 无取数行（**估算**） | B |
| 去重清理 / 跨会话账单尚未交付 | 负向命令各 0 命中：`git grep -n -E "purge\|garbageCollect\|collectGarbage\|\bgc\(\|dedupeAll" b9dad13 -- packages/dsh-context-governance/src` → **0 命中（exit=1）**；`git grep -n -i -E "aggregate\|across-session\|crossSession\|billing" b9dad13 -- packages/dsh-context-governance/src` → **0 命中（exit=1）**。边界：**写入时去重已实现**（`src/memory/store.js:1010-1011`），故本条只指「存量批量清理」与「跨会话汇总」未交付 | A |
| 不能阻止 `rm -rf` | 能力边界声明（**非承诺**） | B |
| Windows + DSH Desktop；PS 5.1 需 Bypass | 无真机取数行（本机 Win11）（**需真机**） | C |
