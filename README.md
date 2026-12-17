# dsh-context-governance

面向 **DeepSeek Harness（DSH）** 的上下文治理插件：**压缩前后不断线**。

在系统压缩上下文之前，把任务态（目标、待办、最近决定、关键约束）写进**会话级记忆**；压缩后不再自动回注，需要时由模型用 `mem_*` 主动查询（默认生产接线带非空 session id 时，按 ID 查根库受保护条目：指针库优先、根库只读补缺）。

- **谁适合**：长任务（单次 >20 轮）、长工具链、需要跨会话接着干、同时开多个工作区的人。
- **谁不适合**：只问几句短问题的人；要求压缩后原文一字不差完整保留的人。

## 它做什么 / 不做什么

- **不换压缩引擎**：沿用宿主（或 `context-zip`），只做观测与保护写入记忆，不写第二个压缩器；1.1.2 起只取消**压缩后的 gov 自动回注**，既有新会话首步 `memoryHeader` 等能力保留（非压缩回注，不用于推送受保护 MEM 指针）。
- **记忆是文件**：会话指针库在 `<DSH home>/context-governance/sessions/<sessionId>/`，可读、可手工修；无数据库、无向量检索。
- **有 session id 即纳入治理**：不要求工作区有 `.git`；root 只作审计/压缩分组，**记忆按会话隔离**。
- **不防误删**：不能阻止模型执行 `rm -rf` 这类危险命令。
- **不存原文**：压缩不可逆，旧对话会被丢弃，只留记忆条目；重要结论请自行存档。
- **不做图表与计费**：只提供 token 级单次记录，不折算成钱。

## 环境（前置）

- **Windows**（实测 Windows 11）；macOS / Linux 未验证。
- **DSH Desktop**：`engines.dsh = ">=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-0 <0.4.0-0"`。
  - 0.2.1 线实测到 `0.2.1-rc.3`；0.2.2 线以 `0.2.2-rc.3` 为下界；**0.3.x 已转正（1.1.2 起）**：event-level 已实跑（基线 `0.3.0-rc.3`；rc.2 仅加载证据），受支持 provider 按现行判定可进 full 但 **full 未在 0.3.x 实测、不宣称**。
- **Node.js `>=22.19.0`**。
- 安装/卸载后需**重启 DSH** 生效。

## 安装（约 30 秒）

**两种来源拿到的东西不一样，先选对**：

| 来源 | 拿到的是什么 | 包内文件数 | 适合 |
|---|---|---|---|
| **Release zip**（**推荐**） | **发布包**（白名单内容，**无 `test\`**） | **50** | 正常安装 / 验证发布件 |
| `git clone` 仓库 | **开发树**（含 `test\` 103 个文件） | 153 | 改代码 / 跑测试 |

### 推荐路径：发布包（解压到**持久路径**）

> ⚠️ **必须解压到不会被清理的目录**（**不要**用 `Downloads` / `tmp`）：`file:` 依赖与 junction 会指向解压位置，**临时目录一被清理，插件即失效**。

```powershell
# 1) 解压到持久位置（示例：用户 DSH home 下；任何"不会被清理"的目录都可以）
$dst = "$env:USERPROFILE\.dsh\packages\1.1.1"
New-Item -ItemType Directory $dst -Force | Out-Null
Expand-Archive -Path .\dsh-context-governance-1.1.1.zip -DestinationPath $dst -Force
$pkg = Join-Path $dst 'dsh-context-governance'

# 2) -PluginDir 指向**那个持久路径**；先 -DryRun 看计划
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg -DryRun
#    确认计划里的 dependencies 与 junction 都指向 $pkg，再去掉 -DryRun 正式执行
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg
# 重启 DSH
```

### 开发路径：`git clone` 仓库（得到的是**开发树**）

```powershell
git clone https://github.com/zz12138111/dsh-context-governance.git
pwsh -NoProfile -File .\dsh-context-governance\packages\dsh-context-governance\install.ps1
# 重启 DSH
```

脚本默认 `-PluginDir` = 脚本所在目录，所以 clone 后直接跑 = junction 指向**开发树**（153 文件、含 `test\`）：改源码即时生效，**但它不是发布包内容**（发布包是 50 文件）。

脚本行为（幂等，可重跑；默认 profile = `$env:DSH_HOME\profiles\desktop`，否则 `~\.dsh\profiles\desktop`）：

1. 备份 profile `package.json`（`.bak-<时间戳>`，仅内容有变化时）；
2. 写入 `dependencies["dsh-context-governance"] = "file:<插件目录>"` 与 `dsh.profile.bundles`；
3. 建 `node_modules\dsh-context-governance` junction 指向插件目录。

- 指定 profile：`-ProfileDir <path>`。
- 卸载：同一脚本加 `-Uninstall`（删依赖键、bundle 项与 junction；保留备份）。
- 只预览：`-DryRun`。
- **1.1.0 及更早**的 Release zip **不含** `install.ps1`：需从仓库另取脚本，再 `pwsh -File install.ps1 -PluginDir <解压目录>`；或按 Runbook 手动安装。
- **不要**跑 `pnpm install` / `dsh plugin add`：会 prune 依赖或搬走 compression redirect。
- **PowerShell 5.1**：若被 ExecutionPolicy 拦住，用 `powershell -NoProfile -ExecutionPolicy Bypass -File ...`（只影响本次进程）或改用 `pwsh` 7。
- **旧装法是真实目录**（`node_modules\dsh-context-governance` 不是 junction）时，脚本会报错退出、**不会删除**；先按 **[Runbook §4.0](docs/插件安装升级-Runbook.md)** 判定是 junction 还是实体目录——junction 走删链接，**实体目录改名留档（不删内容）**，再重跑脚本。
- 手动步骤、升级与回滚见 **[插件安装升级 Runbook](docs/插件安装升级-Runbook.md)**。

## 快速上手

见 **[快速上手 —— 上下文治理插件](docs/guides/quickstart.md)**。装好默认就工作：窗口到 **60%** 找安全时机提前压（`armed` 默认为**开**；要关用会话命令 `/cg compact disarm` 或配置 `compact.early.armed=false`，口径见 [提前压（early）能力说明](docs/提前压-early-能力说明.md)）；新会话 header 的**条目预算 8 行、整段 ≤800 字符**（实测约 69 tokens）。

## 命令

| 命令 | 作用 |
|---|---|
| `/cg status` | 状态：根、窗口、策略、上次压缩/成本、审计 |
| `/cg roots` | 当前纳管根清单 |
| `/cg policy show` | 四层策略合成结果与每键来源 |
| `/cg set <key>=<value>` | 会话内临时改阈值（重启回默认） |
| `/cg profile [batch\|coding\|review\|research]` | 给当前会话换档 |
| `/cg compact [status\|arm\|disarm]` | 本会话提前压开关 |
| `/cg last-cost` | 上一次压缩的成本行 |

## 已知限制（随 Release 披露）

1. `/cg policy show` 的 `layers:` 不含运行时 A2，且 A1 标签写 `session`。
2. `user-store:` 分隔符混用（仅诊断文本层面）。
3. `compaction-loss{rollback-point,b-class}` 历史遗留假告警不删除；`8097e0a` 起改判 pass + `protection-covered`。
4. 显式配置根内多根隔离不完整（`projectRoot` 内不再按 `.git` 细分根）。
5. 宿主 cwd 校验先终止的任务形态（CP5）未真机覆盖，靠离线等价覆盖。
6. 第二个 `DSH_HOME` 场景未做真机覆盖。
7. token 由快照下发；真实边界是 loopback，**勿在非 loopback 暴露监听**。
8. （内部发布工具）`compliance-scan.mjs` 按 git 跟踪文件扫；对解包目录运行会假绿。

另：提前压的收益没有 A/B 量化数据；1.1.2 起压缩后不再重建原话/自动回注任何消息（无回注文本开销）；自动压缩在常规聊天里触发较少（防护重心在长任务）。

## 发布形态

- **发布渠道**：仅 GitHub Releases（当前已发布 `v1.1.1`，tag commit `266723f6c5a6398c953a57303d7a89d220ca959f`，附件 `dsh-context-governance-1.1.1.zip`（50 文件 / 295,595 B / SHA256 `EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F`，含 `install.ps1`））。
- **npm**：1.1.2 起彻底退出、不发布（包名 `dsh-context-governance` 不再作为分发渠道）。
- 发布说明以 **[GitHub Releases](https://github.com/zz12138111/dsh-context-governance/releases)** 为准。

## 许可

**MIT**，`Copyright (c) 2026 zz12138111`，见 [LICENSE](LICENSE)。运行时依赖 DSH 的 `@deepseek-ai/*`（MIT，`Copyright (c) 2026 DeepSeek`）；仓库内不含其源码副本。文档中出现的宿主源码行号/事件名/短句引用仅用于兼容性说明，版权归 DeepSeek。

## 证据索引

> 口径：**A** = 可复跑命令+输出行，或可打开的 `文件:行`（打开即命中陈述）；**B** = 观感/估算，**非承诺**；**C** = 环境前置，**未验证/需真机**。**档位列只写 `A`/`B`/`C` 单字母**（补充说明在支撑列括号内），便于机械统计。
> 行号基准：src 以 commit **`15e03bb`** 为准（此后无 src 变更，最后笔 src 变更即 `15e03bb` 自身）；`package.json` 行号随元数据笔漂移，以当前树现读为准。`v1.1.0` tag = `624db37` **早于该冻结点**，`src/index.js`、`src/commands/cg-status.js`、`src/roots/identity.js` 三处在 tag 树会偏移；**`install.ps1` 不在 `v1.1.0` tag 树内**（`0640cd8` 才加入）→ 按 1.1.0 tag 检出时该文件不存在；**1.1.1 起 `files` 纳入该脚本（两产物条目数出包后实测）**。距离数字不写死，以 `git rev-list --count v1.1.0..15e03bb` 现读为准。

| 本文陈述 | 支撑 | 档位 |
|---|---|---|
| 窗口到 60% 提前压 | `packages/dsh-context-governance/src/policy.js:14` = `'compact.at': 0.60,` | A |
| `armed` 默认为开 | `packages/dsh-context-governance/src/policy.js:16` = `'compact.early.armed': true,` | A |
| `engines.dsh` 三段区间（第三段 0.3.x 已转正，event-level 已实跑，full 未在 0.3.x 实测不宣称） | `packages/dsh-context-governance/package.json` 的 `engines` 段（当前 HEAD `:50-53`，第三段 `>=0.3.0-0 <0.4.0-0`）；`src/compress/adapters.js:36-39` | A |
| Node `>=22.19.0` | `packages/dsh-context-governance/package.json` 的 `engines.node`（当前 HEAD `:51`） | A |
| header 条目 8 行 / 整段 800 字符 | `packages/dsh-context-governance/src/memory/header.js:22-23`（`maxLines: 8` / `maxChars: 800`）；硬截断 `:128` | A |
| 实测约 69 tokens | 历史实测快照：`analysis/req-20261025-11/T3-评测记录.md:29`（3 条、`totalChars=276`、`tokensInjected=69`）；算式 `src/memory/header.js:156` = `Math.ceil(text.length / 4)`（随条目内容变化，非固定值） | B |
| 会话指针库 `<DSH home>/context-governance/sessions/<sessionId>/` | `packages/dsh-context-governance/src/memory/session-store.js:149` | A |
| 8 条 `/cg` 子命令（usage 面，`cg-status.js:1047-1053`） | `packages/dsh-context-governance/src/commands/cg-status.js`：usage 串 `:1050-1053` 列 8 条（`status [last-cost]` / `roots` / `policy show` / `set` / `header` / `compact` / `profile` / `project-template`；`set <key>=<value>` 与 `set reset` 同属 `set`）；分支行号 `profile:875`、`header:911`、`compact:942`、`set:980`、`policy show:993`、`roots:1029`、`project-template:977`、默认 `status:1056`；`last-cost` 为 `status` 子形（`:1035`）；`memory:971` / `role:974` 为内部/隐藏分支，**不在 usage 8 条内** | A |
| 安装脚本三步（备份 / deps+bundles / junction） | `packages/dsh-context-governance/install.ps1:585`（变化才备份）、`:459`+`:596`（`file:` 依赖）、`:601-618`（bundles）、`:578`（junction） | A |
| 备份名 `.bak-<时间戳>` | `install.ps1:283-284` | A |
| 旧装法是真实目录时只报错不删 | `install.ps1:494`（规划期冲突）+ `:300`（删除期兜底） | A |
| 默认 profile = `$env:DSH_HOME\profiles\desktop`，否则 `~\.dsh\…` | `install.ps1:373-378` | A |
| `v1.1.0`（2026-11-15）/ tag | `git cat-file -p v1.1.0` → 对象 `341f0f7` → commit `624db37`；`taggerdate=2026-11-15T14:36:16+08:00` | A |
| 附件 49 文件 / 282,986 B / SHA256 | `(tar -tf dist\dsh-context-governance-1.1.0-rc.19.zip \| Measure-Object).Count` → `49`；`(Get-Item …).Length` → `282986`；`(Get-FileHash … -Algorithm SHA256).Hash` → `A3AAD8CD…C02F9846`（全文见 [Runbook](docs/插件安装升级-Runbook.md) §8.1） | A |
| `private`：1.1.0 时为 `"private": true`；1.1.1 起已去 `private`；1.1.2 起彻底退出 npm、不发布（唯一分发 GitHub Releases） | `packages/dsh-context-governance/package.json:4`（现为 `"license": "MIT"`；`git show v1.1.0:packages/dsh-context-governance/package.json` 同行为 `"private": true`） | A |
| MIT / Copyright | `packages/dsh-context-governance/LICENSE:1`、`:3` | A |
| Windows 实测；macOS / Linux 未验 | 无真机取数行（本机为 Windows 11）（**需真机**） | C |
| CP5 任务形态未真机覆盖；第二个 `DSH_HOME` 未覆盖 | 无取数行，靠离线等价覆盖（**需真机**） | C |
| 不防误删 / 不存原文 / 不做图表 | 能力边界声明，非可核验量（**非承诺**） | B |
| 单次重建开销约 3.4KB/次 | 无取数行（**估算**） | B |
| 收益没有 A/B 量化 | 无取数行（**非承诺**） | B |
