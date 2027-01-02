# dsh-context-governance

面向 DeepSeek Harness（DSH）的上下文治理插件。它在压缩前整理任务态、写入会话记忆，压缩后不自动回注，需要时用 `mem_*` 主动查询。

- 适合：长任务、长工具链、需要跨会话接着做的事。
- 不适合：只问几个短问题，或要求压缩后逐字保留全部原文的人。

## 版本与兼容

- **当前源码是 `v1.2.0-RC1` 预发布，不是正式 GA；最近稳定版是 `v1.1.2`。** 下文按 RC1 描述；稳定版能力以 v1.1.2 的 Release 说明为准。分发只在 [GitHub Releases](https://github.com/zz12138111/dsh-context-governance/releases)，不通过 npm。
- 仅 Windows 实测；macOS / Linux 未验证。DSH 须满足包内 `engines.dsh`：`>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-0 <0.4.0-0`；0.3.x 的 full 模式未实测。Node.js 须 `>=22.19.0`。
- 安装、升级、回滚和卸载前先完整退出 DSH；操作后需要（重新）启动 DSH 才会生效。

## 做什么

- 压缩前把目标、待办、决定、约束等任务态写进会话记忆并检查保护项；压缩沿用宿主引擎，不替换它。RC1 在引擎正常提交并闭合该次压缩后保存摘要原文，供 `mem_query` 按需查阅，不会自动回注。
- 新会话的 `memoryHeader` 默认开（最多 8 行、800 字符）；默认在窗口约 60% 时尝试提前压，`research` 档不提前压，可随时关。可用 `/cg status` 看当前生效值。
- 记忆是用户级目录下的普通文件：`<DSH home>/context-governance/sessions/<sessionId>/`，可读。根状态、摘要、审计等也在 `<DSH home>/context-governance/` 或各根的记忆目录（默认 `memory/governance/`）。

## 安装（从 Releases 到持久路径）

选对附件：要当前 RC1 就取 [v1.2.0-RC1](https://github.com/zz12138111/dsh-context-governance/releases/tag/v1.2.0-RC1) 的 `dsh-context-governance-1.2.0-RC1.zip`；要稳定版就取 [v1.1.2](https://github.com/zz12138111/dsh-context-governance/releases/tag/v1.1.2) 的 `dsh-context-governance-1.1.2.zip`。不要下载 GitHub 自动生成的 Source code 压缩包。

```powershell
$dst = "$env:USERPROFILE\.dsh\packages\dsh-context-governance-1.2.0-RC1"
New-Item -ItemType Directory -Force $dst | Out-Null
Invoke-WebRequest 'https://github.com/zz12138111/dsh-context-governance/releases/download/v1.2.0-RC1/dsh-context-governance-1.2.0-RC1.zip' -OutFile "$env:TEMP\dsh-context-governance-1.2.0-RC1.zip"
Expand-Archive "$env:TEMP\dsh-context-governance-1.2.0-RC1.zip" -DestinationPath $dst -Force
$pkg = Join-Path $dst 'dsh-context-governance'
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg -DryRun
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -PluginDir $pkg
```

先看 `-DryRun` 的计划；确认 `dependencies` 与 junction 都指向持久目录 `$pkg`，再运行安装命令并手动重启 DSH。下载到 `$env:TEMP` 的 ZIP 只是中转，**插件本体要放在 `$dst` 这类不会被清理的目录**，不要从 Downloads / tmp 直接安装。稳定版走同样步骤，换成上面的稳定版 ZIP 和独立的持久目录。示例用 PowerShell 7（`pwsh`），脚本要求至少 PowerShell 5.1。

安装脚本只改三处：目标 profile 的 `package.json` 中 `dependencies["dsh-context-governance"]`（`file:` 指向 `$pkg`）、`dsh.profile.bundles` 中的插件名，以及 `node_modules\dsh-context-governance` 这个指向 `$pkg` 的 junction。默认 profile 是 `$env:DSH_HOME\profiles\desktop`；未设置 `DSH_HOME` 时为 `$HOME\.dsh\profiles\desktop`（通常即 `%USERPROFILE%\.dsh\profiles\desktop`）；其它 profile 用 `-ProfileDir <路径>` 指定。`package.json` 有改动时，同目录会留下 `package.json.bak-<yyyyMMdd-HHmmss>`。若同名节点是真实目录而非 junction，脚本会拒绝删除并报错；请先核对、改名留档后重试，不要直接删内容。不要用包管理器的 install 命令或 `dsh plugin add` 代替上述流程。

## 升级、回滚与卸载

- **升级**：完整退出 DSH → 把新版本 ZIP 解压到**新的**持久目录，保留旧目录 → 在新包目录执行 `pwsh -NoProfile -File "<新包目录>\install.ps1" -PluginDir "<新包目录>" -Force`（非默认 profile 加 `-ProfileDir`）→ 重启，确认 `/cg status` 正常，并对照启动诊断日志 `governance.log` 中 `version=` 与新包 `package.json` 的版本是否一致。`-Force` 会把旧 junction 与 `file:` 依赖改为新目录。
- **回滚**：完整退出 DSH，推荐回滚到仍带 `install.ps1` 的 `v1.1.1` 或 `v1.1.2`，用仍保留的对应旧包自带的 `install.ps1` 安装（`-PluginDir "<旧包目录>" -Force`；或先用当时已安装且带 `install.ps1` 的包的 `-Uninstall`，再安装旧包）→ 重启。更早或没有 `install.ps1` 的目标版本不能照套这些命令，须按对应版本说明手工处理。不要为回滚删除会话记忆、摘要或审计文件。RC1 的真实降级/回滚未实测，不保证旧版本可读新数据或能无损回退；这不是原子回滚。
- **卸载**：完整退出 DSH，然后对已安装的包运行下面的命令，再重启。脚本只移除本插件的 `file:` 依赖、`bundles` 项和它指向的 junction，保留历史 `package.json.bak-*` 备份；**不删除**插件源码、会话记忆、摘要或审计文件。

```powershell
$pkg = '<解压后的 dsh-context-governance 目录>'
pwsh -NoProfile -File (Join-Path $pkg 'install.ps1') -Uninstall
```

## 常用命令与上手

重启后先看 `/cg status`；让模型用 `mem_write` / `mem_query` 存取记忆与查询摘要。常用 `/cg` 命令：

- `/cg status`、`/cg roots`、`/cg policy show`、`/cg last-cost`：状态、当前根、策略来源、上次压缩成本。
- `/cg profile [status|reset|batch|coding|review|research]`：给当前会话换档；`research` 默认不提前压。
- `/cg compact [status|arm|disarm]`：查看 / 开关本会话的提前压；`/cg header [status|on|off]`：新会话记忆 header 开关。
- `/cg set compact.at=0.65`：本会话改阈值；`/cg set reset`：清除本会话的普通策略覆盖。
- `/cg set summary.ttlDays=30 summary.maxCount=100`：本会话摘要保留天数 / 条数；`/cg set summaryReset` 恢复默认（30 天 / 100 条）。按新值超出保留范围的摘要会立即清理且不可撤销。

## 已知限制

- 仅 Windows 实测；DSH 0.3.x 的 full 模式未实测，真实降级/回滚未实测。不承诺所有宿主、provider、窗口尺寸或降级路径可用或恒稳。
- **压缩不可逆，插件不保留被压缩掉的完整对话原文。** 压缩会丢弃旧对话，只留下摘要和记忆条目；摘要（引擎生成的摘要原文）和保护标题等可能含路径、短摘录或用户消息首行。重要结论请自行留档；治理记录通过不等于上下文无损。
- 记忆是普通文件，没有数据库、向量检索或自动跨设备同步；手工修改有风险。不要把记忆目录当成加密保险柜。
- **不防误删**：不能阻止模型执行 `rm -rf` 等危险命令，也不提供完整的删除保护。
- 提前压的收益没有 A/B 量化数据；插件不替你保证无损、全量可恢复或任何未列明场景的结果。涉及不可替代的数据，请先备份并先在可丢弃的环境中验证。

## 许可证

MIT。见根目录 [LICENSE](LICENSE)（包内 `LICENSE` 同文）。插件运行于 DSH 宿主之上；DSH 及其 `@deepseek-ai/*` 组件的许可证与版权属于各自作者，本仓库不包含其源码副本。
