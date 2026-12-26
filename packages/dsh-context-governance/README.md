# dsh-context-governance

> **1.2.0RC1 最终候选（含 REQ-20261226-01；尚未发布、未验收；不是已发布版本）**：当前正式说明见 [`../../docs/REQ-20261225-01-v1.2.0-发布说明.md`](../../docs/REQ-20261225-01-v1.2.0-发布说明.md)。对外发布名为 **1.2.0RC1**，`package.json` 的 npm semver 规范形是 `1.2.0-RC1`（同一候选）。本版在既有摘要记忆上，设置页压缩阈值区仅保留全局压缩阈值，并另有「全部恢复默认」入口；本会话摘要保留 T／N 移入现有会话气泡（不再是设置页摘要面板），与 `/cg set` 共用当前会话值；批量恢复仅针对可确认已纳管用户会话的显式摘要 T／N，逐会话尽力并如实反馈，无全局摘要 T／N 或计数接口。下方旧版入口／历史正文（含 1.1.0 D2 的“设置页保留同一套字段”）不替代当前说明与 004 需求口径；R3 [使用与边界说明](../../docs/REQ-20261225-01-摘要检查点记忆-R3-使用与边界说明.md) 与 [开发自测记录](../../docs/REQ-20261225-01-摘要检查点记忆-R3-开发自测记录.md) 保留为历史依据。摘要只记可查不回注；这是审核中的说明，不是上线、验收或发布通知。

上下文治理插件（DSH / DeepSeek Harness）。M1 目标：**压缩前写会话记忆**——**会话指针**（`MEM-<session>-…` → 文件路径:行号）存用户级，正文留在人工文件；1.1.2 起压缩后**不再自动回注**，需要时由模型用 `mem_*` 主动查询。

> 版本：**以 `package.json` 为唯一来源**（启动行/审计里的 version 由运行时读取）；下一行是**最近一次已发布**的快照，不随代码自动更新。
> 当前已发布：**v1.1.2**（最近正式发布，annotated tag `v1.1.2`，peeled commit `60bc7152fc69646c81ce8ac80de5ede29522af13`）；**1.2.0RC1 仅为定版候选（semver 规范形 1.2.0-RC1），尚未发布，替代未发布的旧 R4 2044 候选**。上一版 **v1.1.1** 历史快照（非当前最新）：tag commit `266723f6c5a6398c953a57303d7a89d220ca959f`；附件 `dsh-context-governance-1.1.1.zip`，50 文件 / 295,595 B / SHA256 `EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F`，含 `install.ps1`。**全量测试以最新报告为准**；**新会话 header 默认开启**（`/cg header off` 或配置 `memoryHeader.enabled=false` 可关）。
> 安装（约 30 秒）：本包目录内 `install.ps1`（仓库内 `packages/dsh-context-governance/install.ps1`；幂等；`-Uninstall` 卸载；`-PluginDir` 支持解压包）。**自 1.1.1 起该脚本纳入发布面**（`package.json` 的 `files` 已含），**1.1.0 及更早的 Release zip 不含它**；拿到不含脚本的旧包时，从仓库下载 `packages/dsh-context-governance/install.ps1` 后运行 `pwsh -File install.ps1 -PluginDir <解压目录>`；或按 Runbook 手动安装。
> **宿主兼容边界**（1.1.2 起三段与 `DEFAULT_MATRIX.host` 同值）：`engines.dsh = ">=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-0 <0.4.0-0"`。0.3.x 已转正：**event-level 已实跑（基线 `0.3.0-rc.3`；rc.2 仅加载证据）**，受支持 provider 按现行判定可进 full，但 **full 未在 0.3.x 实测、不宣称**。0.2.1 线**实测到 0.2.1-rc.3**；0.2.2 线以 **`0.2.2-rc.3` 为下界**声明。
> **设置页 / 输入框入口（1.1.0 D2）**：输入框下方统计行新增「压 65%」chip；点开气泡后**打开即聚焦并全选**、大号当前生效值 + 来源层/生命周期/写入层三行、数字输入（`%` 单位，自动清洗全角/空格/百分号）、失焦或保存才校验、成功显示「已保存」、可「恢复默认」（值来自快照 `defaultAt`，不写死）；Esc/点外部/再点 chip 关闭并重置；深/浅色用变量+fallback。设置页保留同一套字段。

## 适用范围（用户速览）

有 **session id** 的会话都会纳入治理（压缩策略、保护写入记忆、审计与成本）；**工作区是否有 `.git` 不影响是否受治**（C36 已实现）。每个会话的压缩比独立保存、重启后各自保留；工作区只决定审计/分组与项目默认值，记忆按会话隔离（**`mem_*` 默认读写会话指针库**；`DSH_CG_SESSION_MEMORY=0` 可回退 legacy，供过渡/回滚）。1.1.2 起**取消压缩后的全部自动回注**，只保留记忆写入与 `mem_*` 主动查询。

工作目录不可读/不可写/离线时**仍然受治理**：压缩与审计照常，记忆不落项目并留 `root-unresolved` 审计，压缩比仍保存、重启保留。显式关闭（`policy.early=false`，如 `research` 档）不干预但留审计——落在 `early-skipped` 事件、`reason=out-of-scope`（`out-of-scope` 是 reason 取值，不是独立事件名）；observe-only 只是状态标签，当前 runtime 不按 mode 拦截保护写入或 early，仍记账。

当前已知限制见发布说明（GitHub Releases §4）：`rollback-point` 的 b 类损失、显式配置根内多根隔离不完整等；完整清单以当版 Release 说明与 `docs/适用范围与已知限制.md` 为准。

## 新用户先读（5 分钟上手）

> 完整版：[快速上手 →](https://github.com/zz12138111/dsh-context-governance/blob/main/docs/guides/quickstart.md)（含安装步骤）。**1.1.2 起 npm 彻底退出、不发布；唯一分发渠道为 GitHub Releases；本包只含插件运行文件，完整指南在仓库内 `docs/guides/`。**

**一句话**：给长任务加一层「防失忆 + 自动清理」——压缩前替你记笔记，压缩后帮你接上；不用复杂配置，装好默认就工作。

**它会做什么（装完即生效）**

1. **压缩前先写备忘**：动手前把【目标、待办、最近决定、关键约束】存进**会话级记忆**；压缩后不自动回注，需要时用 `mem_*` 主动查询，不生成第二份啰嗦摘要。
2. **新会话自动带前情提要**：摘要**条目预算 8 行、整段 ≤800 字符**（历史实测约 69 tokens），只带动态状态；与规则文件（AGENTS.md）冲突时**以规则文件为准**。
3. **提前压但不抢戏**：默认 **60%** 找安全时机清理旧账，清理完收手，不干扰宿主原生压缩。
4. **一个会话一个档**：长跑 `batch`、写码 `coding`、评审 `review`、研究 `research`（完全不提前压）；会话内可临时微调，重启回默认。
5. **多工作区全覆盖**：**有 session id 即纳入治理**，`.git` 不再是闸门（C36）；root 只作审计/压缩分组，**记忆按会话隔离**（C38），不用挨个登记。
6. **老决策自动让位**：旧决定标 `[Old]` 排到末尾、不占主预算；**去重已在 1.0.3 实现**（同标题合并 + 短键前缀近似），**对存量重复的批量清理**尚未交付（代码中无 purge/GC 入口）。
7. **压缩留痕**：每次压前/压后 token、后端类型都有记录；**跨会话汇总账单尚未交付（后续版本）**。

**怎么用**

- 看状态：`/cg status`
- 给本会话换档：`/cg profile review`（或 `batch` / `coding` / `research`）
- 临时改阈值（只影响本会话，重启回默认）：`/cg set compact.at=0.65`
- 关掉本会话的提前压：`/cg compact disarm`；全局关：配置 `compact.early.armed=false`，重启生效

**它不做什么**

- **不防误删**：不能阻止模型执行 `rm -rf` 这类危险命令，请不要让它乱删文件。
- **不存原文**：压缩不可逆，旧对话会被丢弃，只留记忆指针；重要结论请自行存档。
- **不做图表和计费**：只提供 token 级单次记录，不折算成钱，暂不支持多机同步。

**已知限制（1.0）**

- 提前压的收益**没有 A/B 量化数据**。
- 单次压缩会产生少量重建开销（约 **3.4KB/次**），暂未单列进成本字段。
- **自动压缩在常规聊天里触发很少**，该路径**尚未真机验证**——这是**证据范围**说明，不代表稳定性问题。

## 提前压（0.2.4，默认开）⚠️

- **默认真实触发**：每个 `turn/end` 后 50ms 检查；`effective ∈ [compact.at, native−0.02)` 时调用宿主 `compactNow`。
- **风险**：真实压缩**不可逆**——原文只剩摘要 + 记忆指针（`mem_query` 取回的是指针/标题，不是正文）。
- 默认参数：`compact.at=0.60`、`native≈0.6934`（观测窗口 1,048,576）→ 触发窗口 **60.0%–67.34%**；≥67.34%（近 native）交给宿主原生（≈69.34%）。冷却 10 分钟、增量 1 个百分点。
- **关闭（三层，均留证据）**：
  1. 当前会话：`/cg compact disarm`（`/cg compact arm` 恢复；会话结束回默认）
  2. 全局配置：`compact.early.armed: false`（加载后生效）
  3. profile：`compact.early: false`（`research` 已预置）
- 查看：`/cg status` 的 `early=on|off (default|config|session)` 与 `last-early: …`；审计 `early-armed/disarmed`、`early-forced/skipped/aborted/failed`，以及 1.0.1 起的 `early-report-wait`（等本 cycle 报告未命中：`timeout`/`mismatch`/`error` + `waitedMs`）与 `early-forced-reconciled`（报告迟到后的回填行，只追加、不改写 `early-forced`）。
- 项目层 `.cg-policy.json` **不能**开关 armed：出现即忽略并记 `policy-invalid(project-excluded)`，同层其它键仍生效。


## 为什么不是“又一个记忆插件”

- 只记任务态（决定/偏好/待办/进度/事实/判据/锚点）；压缩保护条目会保留**最新用户消息首行 ≤200 字**与路径/批次等指针（`captureTitle: false` 可关，改为只存 ID/状态/通用标签），其余正文不入库；命中已知凭据形态直接拒写（fail-closed）。
- 记忆是**文件**：人可读、可 git、可人工修；无数据库、无向量检索、无第三方依赖。
- 1.1.2 起**取消压缩后的 gov 自动回注**（限压缩完成后；不分 user/非 user、落盘/请求时均无；也不发 MEM 指针通知）；记忆照常写入，默认生产接线带非空 session 时 `mem_*` 按 ID 可查根库受保护条目。既有新会话首步 `memoryHeader`（默认开、role:`user`、仅 active 动态状态）按 G7 保留，不属压缩回注、不得借它推送受保护条/压缩通知（不称插件完全不注入消息）。
- 压缩沿用宿主或 context-zip，不写第二个压缩引擎，也**不替换** `ctx.compaction`。
- **1.1 会话级记忆与多根**：root 只作审计/压缩分组；**指针库在用户级** `<home>/context-governance/sessions/<sessionId>/`（`MEMORY.md`/`topics/`/`.id-watermark`），**不进项目根**；共享只经 `shared/<rootId>/` + 显式 `memory promote`；legacy `<root>/memory/governance/` 标 `legacy-shared-v1` **只读**。**已知限制**：显式配置根内多根隔离不完整（v3 冻结口径，不是 bug）。
> **会话记忆默认口径**：`mem_*` 默认读写会话指针库；`DSH_CG_SESSION_MEMORY=0` 可显式回退 legacy 根级记忆（过渡/回滚用途，审计可见）。

### 隐私边界（准确口径）

- `protection/<cycle>.json`、`topics/*.md`、`MEMORY.md` 里**可能有**：最新用户消息的首行摘要（≤200 字）、规则文件路径、批次路径/数字、回滚点路径、工具 callId。
- `protection/.entry-kinds` 是 1.1.2 的隐藏正向类别旁路，精确格式 `{version:1,kinds:{MEM-id:kind}}`；`protection/.ordinary-ids` 是隐藏负向普通条台账，精确格式 `{version:1,ids:["MEM-…",…]}`；fail-closed 窗口的待补记 `.ordinary-ids.pending` 同负向格式。它们只存元数据、无标题/正文，不写进 `topics/*.md`；1.1.1 回滚时忽略它们、仍按原格式读写。均为点前缀本地元数据，不是 Windows Hidden 属性或签名防篡改凭据；回滚与迁移应保留记忆根及这些隐藏文件。1.1.2 公开 `create/update/supersede` 的普通条（含同结构 `writer:rule`）由负向/pending 台账排除推断、不获保护类别；旧 1.1.1 已存在的精确同结构普通条有不可区分的低概率遗留风险，**用户已知悉并裁定 A：保留对无标签旧保护条的自动兼容、接受该已披露风险（未消除，不得写彻底解决/普通 rule 绝不获 kind）**。正向存在但负向台账缺失/损坏/含非法项或水位缺失时，本次仅内存 fail-closed（不授 kind、不写/不重写主负向）；窗口内普通 API 若产出/更新后能通过当前旧条推断形态（潜在可误推断的 `writer:rule` 固定结构条）会把 ID 持久化到 pending 并 warning；明显不可推断的其他普通写仅内存记负向，之后经本版 update/supersede 变成可推断形态时补入 pending。恢复旧负向备份/水位后重开先合并 pending 到负向再推断，防止窗口新建/更新/supersede 普通条在水位推进后被误标；pending 不可用则拒绝该潜在可推断普通写。若全部隐藏台账被整体删除且水位推进/状态时间满足，旧根/同结构普通条推断窗口可重现行误标。pending 自身损坏/含非法项会整体停推断（连未标正向真实旧条本次也不授）、不合并/不重写，修复或删除坏 pending 后重开可恢复；仅水位缺失不激活 pending（负向/pending健康时普通写仍直写主负向，推断关闭）。健康主负向写失败先回退 pending，主与 pending 双失败抛 `ORDINARY_PROVENANCE_UNPERSISTED` 拒绝且不改 state；异常窗口勿用普通 API 改无标签真保护条（会被保守排除失 kind）；勿用更旧备份覆盖健康较新主负向。详见记忆契约 §2.1 与 Runbook §8.2。
- **B1 在途保护 ID 分域**：普通 `create/supersede` 取号避让已物化条目、尚未物化的保护 journal、正向标签和保护水位，不再与在途保护撞 ID；普通 API 不因“正向标签存在”就直接放行，非保护链同 ID 按 `PROTECTION_ID_COLLISION` 拒绝。`materializeProtection` 遇历史冲突显式 `skipped/conflicts`+warning、清理陈旧标签、保留普通条负向身份并归档冲突 journal 留审；正常在途保护条会成功物化，保护同标题 dedupe 优先真实保护条，真实周期由真保护覆盖。`materializeProtection` 为 per-cycle in-flight 单飞，并发第二笔 moved0 无副作用；同一已物化保护记录的残留 journal 重放仅按不可变身份（id/kind/type/writer/risk/confidence/createdAt，owner 当前 evidence 仍为 compaction: 保护链类别；不比较可合法编辑的 source/evidence 具体值）识别 `alreadyMaterialized` 幂等清理，合法 edit evidence/source 后重放旧字节仍保持 kind、不清标签/不写负向/不归档；仅异所有者才真冲突归档整册，归档失败保留源可重试且不报 archived:true/archiveFile:null（只有真实 orphan 文件才报成功）。低残余：首笔 reject 不自动重试（并发 waiter 循环由下一位领跑）；首笔内存已移动但 topic 持久失败后同进程重试可能判 alreadyMaterialized 并删 journal 而磁盘未写（跨文件非原子、保守损失保护不误授）；冲突 owner pending 持久失败不回滚内存且仍尝试归档；归档副本成功但删源失败会失败留双份、重试生成后缀重复 orphan；waiter no-op 不继承首笔 conflicts/archiveFailed 审计。详见契约 §2.1/Runbook §8.3。低残余：ensure 提交前写 provenance 成功后若 entries/topics 后段持久化失败，会留保守 orphan 负向 ID 或仅旧内存状态（偏假阴性不误授）；`protectSync` 对主负向只保留/清理既有记录，主写失败仅 warning、不回退/不抛/不新增 ordinary，保护链继续；主负向与 pending 都是临时+rename、**均无 fsync**；用陈旧备份覆盖健康较新主负向会丢失健康期间直接登记的较新 ID，可能回到旧数据有界误标同类后果。
- 这些内容**不是**“完整正文”，但也**不是**“只知道 ID”：容易泄露的短句/路径会以标题形式长期留在会话记忆里（`MEMORY.md` 可被人读/提交）。
- 关闭方式：`captureTitle: false`（只存通用标签 + `source=session:<id>#<seq>` 指针，细节靠 `mem_query` 回原文）。
- 审计 `audit.jsonl` 永不写标题/正文，只写元数据；凭据形态（**8 条正则 / 6 个厂商族**，见 `src/memory/contract.js:61-70`）在写入记忆前会被拒。

## 目录

```
packages/dsh-context-governance/
├─ src/
│  ├─ index.js                 插件入口（配置 → 记忆库 → 工具 → 压缩观察）
│  ├─ diagnostics.js           可选诊断日志（启动/能力 + 保护失败行）
│  ├─ audit.js                 最小审计 JSONL（同步追加、字段白名单、不写正文）
│  ├─ metrics.js               p50/p95 统计
│  ├─ memory/                  契约、主题文件格式、原子写、写者锁、MemoryStore、保护 journal
│  ├─ compress/
│  │  ├─ adapters.js           行为契约 + 后端识别 + 自检 + 宿主版本探测
│  │  ├─ protection.js         压缩前后保护校验（6 项）
│  │  ├─ protection-memory.js  5 类保护项 → 标题+指针
│  │  ├─ selection.js          冲突检测 + 模式/降级
│  │  └─ runtime.js            CompressionGuard（start 固化记忆 / end 校验与报告 / 写盘耗时；1.1.2 零自动回注）
│  ├─ policy.js                M2 策略层：四层合成/校验/native/压力四段（纯函数）
│  ├─ commands/cg-status.js    `/cg status`、`/cg policy show`、`/cg set`
│  └─ tools/mem-tools.js       mem_write / mem_query
├─ test/                       node:test（数量见运行输出；含真实压缩双样本 fixture）
├─ cordis.patch.yml            bundle patch（本机安装 config）
└─ package.json
```

文档：`../../docs/记忆契约-v1.md`、`../../docs/T3-压缩适配与保护.md`、`../../docs/T4-压缩前固化与回注.md`、`../../docs/T5-状态命令与审计.md`、`../../docs/插件安装升级-Runbook.md`。
实验：`../../analysis/e1e2/`（E1/E2）、`../../analysis/t3/`（T3 真实日志审计）。

## 工具面（T2）

- `mem_write`：`create` / `update` / `confirm` / `supersede` / `expire`；模型写入与高风险项默认 `proposed`。
- `mem_query`：不带 `ids` 只回索引行；带 `ids` 才回详情（≤20 条）。1.1.2 起压缩后不再自动推送，需主动查询。

## 压缩面（T3 + T4）

- 订阅 `session/event`：`compaction/start` 快照 → `summary` 校准 → checkpoint → `end` 核对；**只读**，不改宿主。
- 识别宿主默认 / context-zip（运行时标记），自检失败或 provider 未知 → 状态标签 `observe-only`（不拦保护写入/early）；摘要不可读 → `degraded-summary-unreadable`。
- 保护检查：最新用户消息、规则注入（**仅审计：当前版本由宿主下个 pre-step 自愈，历史修订版不重放；插件不重建 rules**）、工具配对切口、批次清单、回滚点、产物/摘要。
- **压缩前固化（S4=B）**：`compaction/start` 内同步写 5 类**记忆指针**（最新用户首行、规则在场、批次 STATE、回滚点、未闭合 callId）到 `protection/` journal 与记忆；随后异步物化。
- **压缩后不重建、不自动回注（1.1.2）**：`latestUser` 的 `surface-rebuild` 原话副本与旧 user-role notice 均已砍；rules 只做委托分类，由宿主下个 pre-step 自愈（本插件不重建）。
- **压缩回注 = 零**：`compaction/end` 后不再向 session/surface/请求注入任何 gov 回注内容（任何角色、落盘或请求时均无；无 MEM 指针通知）；旧 `reinjection.maxFailures` 仅作已废弃无效果键被配置接受。`memoryHeader` 新会话首步既有能力保留，不属压缩回注。
- 失败：保护写失败 → audit + `degraded-protection`；不抛宿主；旧回注失败降级/暂停机制已随自动回注一起移除。
- 发现（**真实 16 次压缩**；原始数据 `analysis/e1e2/data/compaction-inventory.json`，47 个会话逐会话 `compactions` 求和 = 16）：宿主**手动压缩不保护**最新用户消息/批次/回滚点；1.1.2 取消自动回注后仅保留记忆写入/记录与 `mem_*` 主动查询，不再以回注标题补偿。

## 状态与审计（T5）

- `/cg status`：后端/能力、mode/degraded/conflicts、记忆计数、上次压缩/成本、写盘 `p50/p95`、审计文件与最近失败（1.1.2 不再展示回注能力/计数）；P1 起另有 `roots:` 根清单、`root-audit:` 与 `diagnostics: file=…`。
- 审计 `audit.jsonl`：显式字段白名单（`src/audit.js` 的 `AUDIT_FIELD_WHITELIST`）；只写元数据，不写正文/标题；敏感字符串替换为 `[redacted:kind]`。
- 写盘耗时：每次 `protectSync` 的 `durationMs` 进 audit 与 guard 样本；`/cg status` 显示 p50/p95；判据 p95>50ms 才考虑减 fsync，**不改异步**。
- M1.2：`capability@apply`/`capability@ready` 两行能力探测（诊断 + audit，只记类型）；`tokenMeter` 延迟获取 + `assistant/message.usage` 兜底；`compaction-cost` 增加 `tokensBefore/AfterSource`（`tokenMeter`/`usage`/`none`）与可选 parts，`auditVersion` 自 0.1.11 起为 `cost-v1.1`；`/cg status` 增加 `last-cost:` 行。
- T2′（0.1.12）：只读观测宿主 `compaction/prune`，写 `prune-observed`（工具名、阴影范围、token、replacementSeq、cycle）；`compaction-cost` 增 `tokensPruned`/`pruneCount`/`pruneTools`，`auditVersion=cost-v1.2`；`/cg last-cost` 显示 `pruned=<tokens> tools=<top5>`（旧写法 `/cg status last-cost` 会落到 usage；1.0.1 统一）。**不折叠、不改 content、不写落盘文件**。
- 0.1.13：`batch-list` 判据收窄——只从人类 `user/message` 与 `assistant/message` 正文取“数字/数字”比例（排除 `tool/*`、JSON/代码块、日期）；没有比例判 `skip` 并写 `protection-skip`（`reason=no-ratio-in-user-messages`），不再空泛 pass；能力探测加 `get.compaction(strict=false)`（`obj`=有 impl 未 active / `undefined`=本 scope 未提供 / 不支持=`unknown`）。
- 0.1.14：`batch-list` 改为**同消息绑定**——批次语义（`批次|进度|progress|batch`）与比例必须在同一条对话正文里，否则 `skip(no-batch-semantics)`；`YYYY/MM` 不算比例（`date-like-ratio`）；`stripStructuredPayload` 只剥像 JSON 的 `{…}`/`[…]`，正文 `{511/958}` 保留。判据原则：宁可 `skip` 不可 `fail`。
- 0.1.15：后端识别补**事件形态推断**——原生 free-form → host-basic (inferred)、五段式 → context-zip (inferred)、混合 → mixed (unverified)；只进 /cg status/审计展示，功能路径不读推断。
- 0.1.16：成本字段拆分——`backend`/`backendKind` 只写枚举（`host-basic`/`context-zip`/`unknown`，不含括号/空格），展示串移到 `backendLabel`，推断补位由 `backendInferred` 标记，`auditVersion=cost-v1.4`；`/cg status` 用 `backend-label=`；包内文本文件禁止控制字符（有测试闸）。0.1.17：`backend`/`backendKind` 枚举补 `none`（实测 none 不折叠）；控制字符闸扩到仓库根（排除 `.tmp`/`node_modules`/`.git`）。
- 0.1.18：`/cg status` 改用 `backend-kind=`（实测 none 显示 none，与成本行一致；推断时另附 `backend-label=`）。注意 `adapter=` 是实测 kind，`backend-kind=` 是解析结果——无推断时相同、推断补位时不同；`backend=` 仍指宿主/后端版本。控制字符闸改用 `git ls-files` 只扫 tracked 文件。

## 策略层（M2 / 0.2.0）

**0.2.0 只做“什么时候压可控、压了值不值能算”的配置与状态层**：不提前压、不调用宿主引擎、不接管 provider（引擎接线是 0.2.1）。

- 合成顺序（低 → 高）：**内置 → profile 标签 → 插件配置 → 项目 `.cg-policy.json` → 会话 `/cg set`**；`/cg policy show` 逐键给出 `source`，`layers:` 链里空层标 `(empty)`。
- `compact.at` 是**占窗口比例**（默认 0.60），上限是动态 `native = floor(min(W×0.8, W−O−65536))/W`。**0.2.1 起默认取观测窗口 1,048,576 → 0.6934**；无观察时回退配置窗口 1,000,000 → 0.6785。`at > native` 拒绝并说明“M2 不支持推迟”。`at < 0.30` 需配置文件 `compact.lowThresholdAck=true`，否则回退内置值并记 `low-threshold-unacked`。
- `compact.early` 是**纯配置 `on|off`**（默认 on；`research` profile 默认 off）；“引擎通道是否可取到”留给 0.2.1 的 `early-channel`，0.2.0 没有任何引擎接线。
- 项目文件 `.cg-policy.json` 按**不可信输入**处理（`DEC-20261025-62` A+C）：
  - 只允许项目内相对路径（绝对路径/`..` 拒绝），containment 复核（**词法层**，不解析 junction/symlink），>64KB 不读；
  - **禁** `compact.lowThresholdAck` / `compact.estimateSafety`（`project-denied`），`compact.at` 下限 **0.45**（`below-min`），上限 `native`；
  - 任一键被拒 → **整层拒绝**（不逐键降级）→ 退回下一层；`source=project` + 键 + 原因进 `policy-invalid` 审计，并在 `/cg status` 的 `policy-invalid:` 行可见；
  - **只在 `apply` 读一次**：改文件后需重启插件才生效。
- **窗口来源与校验（0.2.1 / 1.0 #4）**：`current` = `#lastSession` 的 `request/context.contextWindow`，`conservative = min(已观察窗口)`；`native` 每次用同一个 `W` 现算（`nativeFromWindow`），无观察回退配置并标 `config-fallback`；`request/context` 不带 `contextWindow` → **删除旧值置 unknown（不沿用）**；校验按 conservative，`at ≥ native−0.02`（含边界）→ 拒绝该层 + `policy-invalid(above-effective-window)`。**退化口径 A**（`W ≤ O+65536`）：`native=unknown (degenerate)`，禁造常数 0.6785，设置 `at` 的层一律拒绝（`native-uncomputable`），继承值标 `unverified-degenerate`，`W` 恢复后自动恢复。运行时窗口收缩使生效层落入 `(native−0.02, native]` → 该层自动失效（`policy-invalid(window-shrunk)`），`/cg status` 的 `early=` 不得显示 on；回落层也不可用时记 `fallback-over-native`。**该版（0.2.1）不触发任何压缩**；**0.2.4 起** early 通道会在 `turn/end` 后调用 `compactNow`（`src/compress/early.js:80`，默认开、可按配置或会话命令关闭，口径见 `docs/提前压-early-能力说明.md`）——本节其余描述仍属 0.2.1 策略层。
- 压力四段（只展示，不据此压缩）：`measured`（最近 `assistant/message.usage` 的 input+cacheRead+cacheWrite 占窗口）、`estimated`（`tokenMeter` 估算）、`adjusted = estimated × estimateSafety`、`effective = max(measured, adjusted)`；`ratio = measured/estimated` 用来判断估算是否偏低；行内带 `window=1M (session 58a2e845)`（分母 + 会话可见）。任一来源缺失写 `-`，不伪造。
- `/cg set <key>=<value>` / `/cg set reset`：写会话层（最高优先级）。只允许 `compact.at`/`compact.early`/`compact.cooldownMin`/`compact.minDeltaTokens`/`cost.remainingTurns`；`estimateSafety`/`lowThresholdAck` 明确拒绝（只能改配置文件）。覆盖是**进程内**的，重启即失效。
- `/cg profile [status|reset|<batch|coding|review|research>]`：给**当前会话**打 profile 标签（只影响本会话；进程内，重启回配置/默认）。`/cg set profile=...` 会被当作未知键拒绝——profile 的唯一入口是本命令。
- `/cg header [status|on|off]`、`/cg compact [status|arm|disarm]`：会话级 header 开关与提前压可退开关。

样例输出（带 fixture 头）见 `../../analysis/req-20261025-09/samples-0.2.1.txt`（**示意/裁剪，非实跑**）；完整口径见 `../../docs/T5-状态命令与审计.md` §1.1–§1.5。

**命令可用性（1.0）**：`/cg status` / `/cg roots` / `/cg policy show` / `/cg set` / `/cg profile` / `/cg header` / `/cg compact` / `/cg last-cost`。`/cg compact now`、`/cg cost` 仍未实现——当前对未知参数只返回 usage，不假装执行。

## 配置（bundle patch）

```yaml
config:
  projectRoot: ""                     # D9=A：空 = 首次推断并持久化；包内不预填
  memoryRoot: "memory/governance"     # legacy 只读位置；新指针存用户级 sessions/<sessionId>/
  project: ""                         # 空 = 运行期按根 basename 推导
  compression:
    enabled: true
    hostVersion: ""                   # 空 = 自动探测
    backendVersion: ""                # 空 = 运行时识别，版本标 unknown
  diagnostics:
    logFile: ""                       # 空=默认用户级 <home>/context-governance/logs/governance.log；显式必须是绝对路径且只允许用户级或该根 memory/governance（v3 containment）
    # 0.2.2 起：除启动/能力行外，保护失败也写一行（1.1.2 起记固定子原因 detail 定位分支，不写正文）
  audit:
    maxBytes: 8388608                 # 8 MiB 后轮转 audit-YYYYMMDD.jsonl
  reinjection:                        # 已废弃（1.1.2 起无效果，仅为旧 profile 兼容接受）
    maxFailures: 3                    # 已废弃、无效果：旧回注失败阈值；不恢复任何回注
  memoryHeader:
    enabled: true                     # M3 T2（0.3.1）：新会话 header 默认开；/cg header off 或此键可关
    maxLines: 8                       # ≤8 行；配额 todo2/progress2/decision2/anchor1/preference1
    maxChars: 800
    oldAgeDays: 14                    # >14 天仍注入，标 [Old] 排末尾
    oldLimit: 30                      # 旧条目上限
  policy:                             # M2 / 0.2.0 策略层
    profile: ""                       # batch | coding | research | review（空 = 不打标）
    windowTokens: 1000000             # 窗口；native 上限据此计算
    reservedTokens: 256000            # 输出预留；native = floor(min(W*0.8, W-O-65536))/W
    projectFile: ".cg-policy.json"    # 只允许项目内相对路径；>64KB 不读
    values: {}                        # 插件层（最高配置优先级，低于会话 /cg set）
    # 例：values: {"compact.at": 0.58, "compact.early": false}
```

配置非法 → 插件不加载（DSH 继续默认行为）。`compression.enabled=false` 时只注册记忆工具，不订阅压缩事件。

### 多根治理与状态（v2，1.0）

- **定位**：每个会话都纳管（有 session id 即纳入，`.git` 非闸门）；`/cg roots` 列出分组根，各根独立 audit/guard/header/提前压，**记忆按会话隔离**。
- **根判定**：`configRoot` 非空 → cwd 在其下即归该根、`source=config`，**configRoot 内不再按 `.git` 细分（root=configRoot）**（**显式配置根内多根隔离不完整**，已知限制）；configRoot 外/默认空根 → **cwd 的 `realpath` 归一分组**（不要求 `.git`）。
- **状态文件 v2**：`<home>/context-governance/root-state-<profile>.json`，`roots` 以 `rootId`（路径 hash）为键；`primaryRootId` 只作 v1 迁移锚点/展示，**config 不改写持久化主根**；v1 自动迁移并留 `.v1.bak`。
- **`/cg roots`**：只读列出全部已登记根（`id`/`name`/`project`/`state`/`memory`/`audit` 末行）；`/cg status` 也含同一段。
- **写入边界**：① `<home>/context-governance/`（状态/root audit/日志）；② `sessions/<sessionId>/`（指针/会话审计）；③ `shared/<rootId>/`（显式 promote）；`<root>/memory/governance/` 仅 legacy 只读、不再新写；每次实际写入前做 realpath/`..`/符号链接/盘符归一 containment，白名单外 fail-closed。
- **`logFile`**：只允许用户级 `<home>/context-governance/`；legacy 根目录不再接受新日志；旧 `<root>/logs/` 路径会 CONFIG 拒绝、插件不加载该 profile。
- **`mem_*`**：只读写本会话根；`no-root/fail-closed/子会话写` 均拒绝并审计 `memory-tool-rejected`；1.0 不做跨根查询。
- 身份不可得 → fail-closed：不猜路径、不落盘、根保持 unknown。
- 根未知时 `/cg status` 显示 `project-root: unknown (no-project-root)`；根变化可见（`source=config|persisted|inferred`、`inferred-fresh` / `changed-from=`），根生命周期事件写用户级 root audit。
- 状态文件损坏/版本不符按未持久化处理（重推 + `inferred-fresh`），旧记忆不迁移、不删除；多进程同根不合并（第二进程只读/锁提示）。
- **只读根**：真实压缩后精确 `protection=unavailable` + root audit `b1-host-native-unprotected`；不得显示 `protection=ok`。
- **回滚**：v0.2.1 只作兼容回滚（单根语义、v1 可读）；不迁移 B、不读 v2 多根。

## 存储布局

```
<home>/context-governance/           用户级：root-state-<profile>.json、root-audit-<profile>.jsonl、
                                     logs/governance.log（默认诊断；旧 <root>/logs/ 已废弃）
<home>/context-governance/sessions/<sessionId>/   指针：MEMORY.md / topics/ / .id-watermark / audit
<home>/context-governance/shared/<rootId>/       显式 promote 的共享指针
<root>/memory/governance/                         legacy-shared-v1（只读，不新写）
├─ MEMORY.md      派生索引（一行一条，不手改；手改会在下次写入时被覆盖）
├─ .writer.json   进程间写者锁
├─ audit.jsonl    审计（只写元数据，不写正文）
├─ protection/    压缩前同步落盘的保护 journal（物化成功后清理）
└─ topics/*.md    每种类型一个主题文件，条目块可人工编辑
```

## 自测

```powershell
cd packages/dsh-context-governance
node --test "test/*.test.mjs"
```

运行 `node --test "test/*.test.mjs"`。**测试数以现跑输出为准**：1.1.2 修复轮现跑 **736 tests / 735 pass / 1 fail**（唯一 fail 是仓库 tracked 文件 `no-control-chars` 测试读取主工作树已删除的 13 个旧 `TASKS\REQ-20261025-*` 的既存环境问题，非本包改动；排除该文件 735/735，clean HEAD 基线 706/706 全绿）。历史快照「1.0 全量 486/486 ×3、P3 fix 后 488/488」**无归档日志可复核**（`test-run-*.log` / `p3-fix-full-final.log` 均不在库内、磁盘亦无），只作版本沿革记录、已过时。覆盖字段/状态/并发/外部修改/锁/损坏/敏感信息/工具/宿主 schema 子集/适配器/保护/运行时/项目归属/隐私开关/固化/零自动回注/审计/轮转/只读/能力探测/S1–S6/真实自动+手动序列回放/版本单一来源，以及多根 registry/store pool/RootGuardPool、v1→v2 迁移、configRoot 合并、只读披露。

## 1.0 P4 观察项（发布口径）

- **orphaned journal**：只归档、不删除，**无 TTL/GC**；P4 隔离演练未在真机创建样本，引用 B2d 单测；不得写成“自动清理”。
- **EBUSY**：历史三次全量 486/486 + teardown 已做（**该组数字无归档日志，见上条「自测」**）；正式三连前有两次瞬时失败，未改测试；不宣称零抖动。
- **只读根**：真实 `/compact` 后精确 `protection=unavailable` + root audit `b1-host-native-unprotected`；不得写成 `protection=ok`。
- **兼容回滚**：v0.2.1 只验证单根启动/v1 可读，不是完整/多根回滚。
- 详细证据：`../../docs/发布演练-安装卸载回滚.md`；`analysis/req-20261025-12/P4-drill-20261026-200123/`。

## 设计约束（与架构一致）

- 1.1.2 起只取消压缩后的 gov 自动回注（含 MEM 指针通知）；记忆只写入/记录，由 `mem_*` 主动查询；既有 `memoryHeader` 新会话首步保留（G7）。`latest-user-message: pass`/`report.ok=true` 经 materialized 覆盖得到时仅表保护记录已物化，不表上下文无损/原话仍在；`compaction-loss=0` 不等于无上下文丢失（G3）。
- 进程内单写者队列；跨进程只做检测与只读，不承诺合并。
- 原子写（临时文件 + rename），覆盖前留一代 `.bak`。
- 不写凭据；命中常见凭据形态直接拒绝。
- 不替换压缩 provider；不自动切换后端；降级只改变治理层自身行为并显式报告。

## 证据索引

> **A** = 可复跑命令+输出行 / 可打开的 `文件:行`；**B** = 历史留痕、估算或负命题，**非可复跑承诺**；**C** = 环境前置，**未验证/需真机**。**档位列只写单字母**。
> 覆盖范围：本文中**可外部核验的硬陈述**（数字、默认值、路径、行为判据）；纯设计意图/示例不单列。行号基准：src 以 commit **`15e03bb`** 为准（此后无 src 变更，最后笔 src 变更即 `15e03bb` 自身）；`package.json` 行号随元数据笔漂移，以当前树现读为准。⚠️ 本包 `install.ps1` **不在 `v1.1.0` tag 树内**（`0640cd8` 才加入）→ 按 1.1.0 tag 检出时不存在；**1.1.1 起 `files` 纳入该脚本（两产物条目数出包后实测）**。

| 本文陈述 | 支撑 | 档位 |
|---|---|---|
| 版本以 `package.json` 为唯一来源 | `packages/dsh-context-governance/package.json:3`（`"version"`） | A |
| 已发布 `v1.1.0` / 包面锚 `52e5fe8` / 49 文件 / 282,986 B / SHA256 | `git cat-file -p v1.1.0` → 对象 `341f0f7` → commit `624db37`；`(tar -tf dist\dsh-context-governance-1.1.0-rc.19.zip \| Measure-Object).Count` → `49`；`(Get-Item …).Length` → `282986`；`(Get-FileHash … -Algorithm SHA256).Hash` → `A3AAD8CD…C02F9846` | A |
| `install.ps1` 三步（备份 / `file:` 依赖 + bundles / junction） | `install.ps1:585`、`:459`+`:596`、`:601-618`、`:578` | A |
| 1.1.0 及更早的 Release zip **不含** `install.ps1`（49 项）；1.1.1 起 `files` 白名单纳入该脚本，已发布 `dsh-context-governance-1.1.1.zip` 实测 50 条目且含 `install.ps1` | `package.json` 的 `files` 段；1.1.0 rc.19 zip 49 条目无该脚本；1.1.1 zip 295,595 B / SHA256 `EB11FC51…BB9F`，`tar -tf` 50 文件含 `install.ps1` | A |
| `engines.dsh` 三段区间（第三段 0.3.x 已转正：event-level 已实跑，full 未在 0.3.x 实测不宣称） | `package.json` 的 `engines` 段（当前 HEAD `:50-53`，第三段 `>=0.3.0-0 <0.4.0-0`）；`src/compress/adapters.js:36-39` | A |
| 摘要条目 8 行 / 整段 800 字符 | `src/memory/header.js:22-23`；整段硬截断 `:128` | A |
| 历史实测约 69 tokens | `analysis/req-20261025-11/T3-评测记录.md:29`（3 条 / 276 字符）；算式 `src/memory/header.js:156` | B |
| 默认 60% 提前压 | `src/policy.js:14` = `'compact.at': 0.60,` | A |
| `armed` 默认开；`research` 档关 early | `src/policy.js:16`、`:47`（`PROFILE_PRESETS.research`） | A |
| 四档 profile | `src/policy.js:43-47` | A |
| `.git` 不再是闸门（有 session id 即受治） | `src/roots/identity.js:220-223`（`inferAttachRoot`：`.git` 根 → cwd 归一） | A |
| 去重已在 1.0.3 实现（同标题合并） | `src/memory/store.js:1010-1011`（`#findRecentByTitle` 命中即返回既有条目） | A |
| 短键 ≥8 字符前缀近似 | `src/memory/contract.js:172`、`:185-186` | A |
| 对存量重复的批量清理未交付 | `git grep -n -E "purge\|garbageCollect\|collectGarbage\|\bgc\(\|dedupeAll\|dedupeExisting" b9dad13 -- packages/dsh-context-governance/src` → **0 命中（exit=1）**。边界：**写入时去重已实现**（`src/memory/store.js:1010-1011`），故只能写「存量批量清理」未交付 | A |
| 跨会话汇总账单未交付 | `git grep -n -i -E "aggregate\|across-session\|crossSession\|billing" b9dad13 -- packages/dsh-context-governance/src` → **0 命中（exit=1）**；正证只有单会话：`src/compress/runtime.js:1843`（每周期一条、带 `sessionId`），展示层 `src/commands/cg-status.js:68-69` 只读 `last-cost` | A |
| `mem_write` 5 个 op | `src/tools/mem-tools.js:49` | A |
| `mem_query` 带 ids ≤20 | `src/tools/mem-tools.js:438-440` | A |
| 凭据 8 条正则 / 6 厂商族，写入前拒 | `src/memory/contract.js:61-70` + `:73` | A |
| 审计只写元数据、不写正文/标题 | 字段白名单 `src/audit.js`（`AUDIT_FIELD_WHITELIST`）；脱敏 `src/audit.js:332-337` | A |
| 敏感串替换为 `[redacted:kind]` | `src/audit.js:332-337`（`redactText`） | A |
| 真实 16 次压缩 | 数据侧：`analysis/e1e2/data/compaction-inventory.json`（47 个会话逐会话 `compactions` 求和 = 16）；**代码内无该计数**（此条 A 档指数据侧可复跑，代码侧无对应实现） | A |
| `auditVersion=cost-v1.4`（现行） | `src/compress/runtime.js:1870` | A |
| `cost-v1.1`/`cost-v1.2` 历史版本 | 现树仅存 `cost-v1.4`，v1.1/v1.2 只在 `docs/T8-回注自愈与成本归属.md:52` 有记录 | B |
| `native = floor(min(W×0.8, W−O−65536))/W` | `src/policy.js:86`；常量 `:54-55` | A |
| `at<0.30` 需 `lowThresholdAck`；项目层下限 0.45 | `src/policy.js:298`、`:303`；`:73`（`PROJECT_AT_MIN`） | A |
| 项目文件 `.cg-policy.json` >64KB 不读 | `src/policy.js:75`（`POLICY_FILE_MAX_BYTES`）+ `src/index.js:387-388`（判据与 `too-large`） | A |
| 配置默认值（`windowTokens` 1,000,000 / `reservedTokens` 256,000 / `oldAgeDays` 14 / `oldLimit` 30 / 读盘上限 64,000 字符 / `proposedTtlDays` 7 / `dedupWindowDays` 7 等） | `src/index.js:86-139`（`DEFAULT_CONFIG`）；审计上限 `src/audit.js:21` | A |
| 样例输出为「示意/裁剪，非实跑」 | 文件在库内、非包内：`analysis/req-20261025-09/samples-0.2.1.txt`（`git ls-files` 命中；包内 `git ls-tree \| grep sample` 为空） | A |
| 命令面 8 条；`/cg compact now`、`/cg cost` 未实现 | `src/commands/cg-status.js:875/942/980/993/1029/1035`；`now`/`cost` 走 usage 分支 `:1047` | A |
| 测试现状（1.1.2 修复轮） | `node --test "test/*.test.mjs"` → `tests 736 / pass 735 / fail 1`（唯一 fail 为既存 no-control-chars 缺失旧 tracked TASKS 的环境问题；排除该文件 735/735，clean HEAD 706/706 全绿） | A |
| 历史「486/486 ×3」「488/488」 | **无归档日志**（`test-run-*.log`、`p3-fix-full-final.log` 在 `git ls-files` 与磁盘均不存在），不可复核，仅作沿革 | B |
| orphaned journal 只归档、无 TTL/GC | `git grep -n -i -E "orphan[^\n]{0,80}(delete\|remove\|unlink\|purge\|gc\b)" b9dad13 -- packages/dsh-context-governance/src` → **0 命中（exit=1）**；正证「不删除」：`src/memory/store.js:700-701`（注释「归档到 `protection/orphaned/`，**不删除**；P3 不做 TTL/GC」）。注：`store.js:738` 的 `fs.rm` 删的是**源 journal**（归档副本写完之后），不是 orphaned 归档件 | A |
| EBUSY 不宣称零抖动 | 机制：`src/compress/runtime.js:580`（`EACCES/EPERM/EROFS/ENOSPC/EBUSY` → `#setReadOnly`）、`:2082`（同款第二处）。读数**需真机**：Windows 本机 / 桌面 `desktop` profile / **需重启**（先停 DSH 实例再跑，避免残留句柄）/ 当刻状态（当刻运行实例数与残留句柄；历史 486-488 原始日志未归档、不可复核） | C |
| 只读根 `protection=unavailable` + `b1-host-native-unprotected` | **机制可 A 档**：`src/compress/runtime.js:1976-1988`（`#markHostNativeUnprotected` → `protection:'unavailable'` + `b1-host-native-unprotected` 审计 `:1987`、`protection-skip` `:1988`）。**读数需真机**：Windows 本机 / 桌面 `desktop` profile / **无需重启**（每个 compaction start 调 `#refreshReadOnly()` 重试恢复，`:421`、`:2472`）/ 当刻状态（当刻根可写性；P4 演练报告在库，数字无逐条归档） | C |
| 多根 registry/store pool、v1→v2 迁移 | registry：`src/roots/registry.js:102`（`class RootRegistry`）、`:448`（`resolveSessionRoot`）、`:452`（`#resolveSessionRootInner`）；store pool：`src/roots/store-pool.js:25`（`class RootStorePool`）、`:189`（`get`）、`:283`（`closeIdle`）；v1→v2：`src/root-state.js:443`（`loadStateV2`）、`:468`（判 `version`）、`:474`（`buildV2FromV1`）、`:479`（写 `.v1.bak`）、`:369`/`:373`（`copyFileSync` 落备份） | A |
