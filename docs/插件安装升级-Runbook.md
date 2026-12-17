# 真插件安装/升级 Runbook（`dsh-context-governance`）

> 状态：**1.0 已执行（2026-10-26：隔离 profile 装/卸/回滚全过；见 `analysis/req-20261025-12/1.0-10条-复验/08-install/`）**。本文档由 00/用户照着操作；开发会话不安装、不重启、不改 `cordis.patch.yml`。
> 适用：DSH Desktop `0.2.1-rc.3`（asar；旧运行缓存可能显示 rc.2；**1.1.0 起 `engines.dsh` 为双区间**，见 `packages/dsh-context-governance/package.json` 的 `engines` 段（当前 HEAD `:50-53`）；本文步骤在 `0.2.1-rc.3` 实测），profile 目录 = `<profile-dir>`（例如 `$DSH_HOME/profiles/desktop`）。
> 改动依据：2026-10-25 实测——`dsh plugin add` 会 prune（`Packages: -33`）、把 compression redirect 挪进 `node_modules\.ignored`、并用 `link:` 写 lock；本 Runbook **完全绕开 pnpm**。**该次实测的终端输出未随仓归档**（B 档历史读数）。
> 相关：架构 §10“安装/升级约束”；`packages/dsh-context-governance/cordis.patch.yml`；`packages/cg-stub/README.md`（redirect 恢复脚本）。
>
> 路径约定：`<repo>` = 本插件源码/发布包所在目录；`<profile-dir>` = 目标 profile；`<shared>` = 校验脚本目录。


---

## 0. 方案与红线

**方案：`file:` 声明 + Windows junction 落位 + bundle 自动登记；不运行 pnpm。**

- profile `package.json`：
  - `dependencies["dsh-context-governance"] = "file:<repo>/packages/dsh-context-governance"`
  - `dsh.profile.bundles` 追加 `"dsh-context-governance"`
- `node_modules\dsh-context-governance`：目录 junction → 插件包目录。
- 插件包自带 `dsh.bundle.patch`，loader 会读 `cordis.patch.yml` 插入行；**不需要改 profile 的 `cordis.patch.yml`**。
- **不运行** `pnpm install`、`dsh plugin add/remove`；**不跑** `pnpm install --lockfile-only`（见 §1.3）。
- 红线：不 `RunAs`、不代点 UAC、不重启由开发执行；所有命令由 00/用户在自己会话里跑。

### 0.1 1.0 安装契约（D9=A / logFile / project / profile）

- **根来源（1.0 多根）**：发布包默认 `projectRoot: ""`（不预填本机路径）。`projectRoot` 为空时，每个会话按
  `session.header.cwd` 上溯最近含 `.git` 的祖先独立成根；`projectRoot` 非空时，其下会话**强制合并**到该根
  （`source=config`，嵌套 `.git` 不另立根），其外会话按自身 cwd 独立成根。根集合持久化为 **state v2**
  `<pc.home>/context-governance/root-state-<profile>.json`（`roots[rootId]`）；v1 自动迁移并留 `.v1.bak`。
  **重启沿用、不重新推断**；无法判定 = 该会话 `no-project-root` fail-closed，不猜主根、不落盘。
  `primaryRoot` 只作 v1 迁移锚点/展示；**config 不改写持久化主根**（移除配置后回落到它）。
- **logFile**：发布包默认 `logFile: ""`（关闭，不建文件、不报错、不写进程 cwd）。要采集安装/升级诊断时，
  在**用户 profile patch** 里配**绝对路径**；非空相对路径会被 `resolveConfig` 以 `CONFIG` 拒绝
  （避免 `path.resolve` 落到应用安装目录）。
- **project**：发布包默认 `project: ""`，运行期由推断出的项目根 `basename` 自动补；`/cg status` 的
  `memory:`、审计成本行、记忆条目 project 均显示该值。
- **/cg profile**：`/cg profile [status|reset|<batch|coding|review|research>]` 给**当前会话**打 profile 标签；
  只影响本会话、进程内不持久化（重启回配置/默认）。`/cg set profile=...` 会按未知键拒绝——**唯一入口是本命令**。
- **隔离安装结论**：`file:` 声明 + Windows junction + `dsh.profile.bundles` 登记，**不跑 pnpm / 不跑
  `dsh plugin add/remove`**；隔离 profile 演练通过装→验→卸→回滚 v0.2.1（见 §2.1 与 08-install 证据）。

---

## 1. 为什么是这套方式

### 1.1 `file:` 而不是 `link:`

- `link:` 是 pnpm 的“链接协议”，写进 lock 后会被后续 pnpm 操作重新解析；本次事故里 pnpm 同时把未登记的 `@deepseek-ai/dsh-compaction-basic` redirect 当 extraneous 挪走。
- `file:` 是“本地目录依赖”的标准声明；本 Runbook 不跑包管理器，运行时由 junction 满足 Node 解析。manifest 与 lock 会暂时不一致，但 DSH 启动只读 manifest；**这是有意的取舍**，换来零 prune、零 lock 改写、零 redirect 漂移。

### 1.2 为什么手动 junction

- Node/DSH 只需要 `node_modules\<name>` 能解析到包；junction 正是 Windows 上最轻的等价物。
- 已在临时目录验证：junction 下 `createRequire(...).resolve('dsh-context-governance/package.json')` 与 ESM `import` 都正常（2026-10-25）。
- 卸载时只删 junction，不碰插件源码目录。

### 1.3 要不要 `pnpm install --lockfile-only`？

**不要。** 理由：
1. 它仍会重写整份 `pnpm-lock.yaml`（解析/registry 状态都可能变），而运行时根本不需要 lock 条目；
2. 插件零运行依赖，junction 已满足解析；
3. 一旦跑 pnpm，就必须重新承担 prune/redirect 风险。
本插件不使用 npm、不发布到 npm；若未来确实要改成由 pnpm 管理，另立方案：先完整备份、先演练、装后按 §6 恢复 redirect。

---

## 2. 基线（安装前现测，不写死数字）

| 项 | 取值方式 |
|---|---|
| profile dependencies | 安装前读 `package.json` 的 `dependencies` 数量（记为 N） |
| `dsh.profile.bundles` | 安装前读 `dsh.profile.bundles` 数量（记为 B） |
| compression redirect（`node_modules\@deepseek-ai\dsh-compaction-basic\package.json`） | 若存在记版本；本 Runbook 不做 pnpm，**不得变化** |
| `dsh-context-governance` 依赖 / bundle | 安装前应均不存在 |
| 插件源码目录 | `<repo>/packages/dsh-context-governance`（junction 目标） |

**安装成功后应变为**：dependencies **N+1**、bundles **B+1**、redirect **不变**、`logs/governance.log` 出现
`capability@apply`/`apply` 行（若启用诊断）。

### 2.1 隔离安装演练结论（P4，2026-10-26）

- fresh `p4-fresh`：deps 0→1、bundles 2→3、junction 正常；`apply version=1.0.0`；`/cg status` 显示 `project-root=…\ws-fresh (source=inferred)`、`roots: 1`；卸载回 deps 0 / bundles 2 / junction 无。
- migrate `p4-migrate`：v1 seed → v2（`migratedFrom=1`、`primaryRoot=ws-a`、`.v1.bak` 字节一致）；重启不重推；A/B 两真实根，`roots: 2 (active=2)`；卸载后 A/B artifacts 14→14、项目文件 4 files/106 bytes 不变。
- configRoot `p4-configroot`：outer/outside 两根、nested 不立根；只读根真实 `/compact` 后 `protection=unavailable` + `b1-host-native-unprotected`；卸载 6→6 artifacts、3 files/108 bytes 不变。
- 兼容回滚：`v0.2.1`（tag `f585434`）单根 ws-a 启动，只读 v1；**不是完整/多根回滚**。
- 收尾：三个 profile 删除、18769/18770/18771 无监听、无 `p4-*` 进程、worktree 移除；desktop 配置字段不变（进程 ID 有宿主子进程抖动，未改配置）。
- **未验/不声称**：orphaned 无真机样本（引用 B2d）；EBUSY 三连前有两次瞬时失败；`/compact` 有 `compaction-loss`，不写“保护全过”；configRoot `primaryRoot=null`（计划原写 outer 与 P1 冲突）。
- 证据：`analysis/req-20261025-12/P4-drill-20261026-200123/`（**该目录现存 1 个文件 `P4-复签-20261026.md`**；本节 deps/bundles 计数、14→14、106 bytes、6→6、108 bytes 的**原始读数未随仓归档**）→ **本节为 B 档历史读数，不可复跑**；报告 `docs/发布演练-安装卸载回滚.md`。

---

## 3. 装前检查与备份

> 在**普通 PowerShell**（非管理员）里逐段执行；建议**全程同一个 PS 会话**（`$prof`/`$before`/函数会在下文复用）。先完整退出 DSH（托盘退出，不是关窗口）。

```powershell
# 0) 必须无输出
Get-Process | Where-Object { $_.ProcessName -eq 'DeepSeek Harness' } | Select-Object Id,ProcessName

$prof   = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$plugin = '<repo>\packages\dsh-context-governance'
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $prof ".backup-cg-$stamp"
New-Item -ItemType Directory -Force $backup | Out-Null

# 1) 备份 manifest / lock / patch / redirect
foreach ($f in 'package.json','pnpm-lock.yaml','cordis.patch.yml') {
  Copy-Item (Join-Path $prof $f) (Join-Path $backup $f) -Force
}
Copy-Item (Join-Path $prof 'node_modules\@deepseek-ai\dsh-compaction-basic') `
          (Join-Path $backup 'dsh-compaction-basic') -Recurse -Force
Write-Host "backup -> $backup"

# 2) 环境自检：与装前基线一致即可；不应新增 MISSING/WARN（退出码 0）
pwsh -NoProfile -File '<shared>\check-env.ps1'

# 3) `.dsh` JSON 不得有 BOM（期望无输出）
Get-ChildItem "$env:USERPROFILE\.dsh" -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -eq '.json' -and $_.FullName -notmatch '\\node_modules\\' } |
  ForEach-Object {
    $b = [IO.File]::ReadAllBytes($_.FullName)
    if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) { "BOM: $($_.FullName)" }
  }

# 4) 记录基线（抄下来，装完对比）
function Get-CgProfileState {
  $m = Get-Content (Join-Path $prof 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $r = (Get-Content (Join-Path $prof 'node_modules\@deepseek-ai\dsh-compaction-basic\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  [pscustomobject]@{
    dependencies   = @($m.dependencies.PSObject.Properties).Count
    bundles        = @($m.dsh.profile.bundles).Count
    redirect       = $r
    pluginDep      = @($m.dependencies.PSObject.Properties.Name) -contains 'dsh-context-governance'
    pluginBundle   = @($m.dsh.profile.bundles) -contains 'dsh-context-governance'
  }
}
$before = Get-CgProfileState
$before | Format-List
```

期望：`dependencies`/`bundles` 等于 §2 记录的 N/B（本机历史基线为 13/16，1.0 以现测为准）、`redirect` 与安装前一致、两个 plugin 标记 `False`。

---

## 4. 安装

### 4.0 前置：`node_modules\dsh-context-governance` 已存在怎么办

**先记住一条**：`install.ps1` 默认 `-PluginDir` ＝ `$PSScriptRoot`（脚本所在目录），它把 `dependencies` 与 junction **都指向该目录**。所以**你指向哪，决定耐久性**：

| 指向 | 结果 |
|---|---|
| **持久路径**（如 `%USERPROFILE%\.dsh\packages\1.1.1\dsh-context-governance`，或任何长期保留的目录） | ✅ **推荐**。清理别处不影响插件 |
| **临时/下载目录**（`Downloads`、`%TEMP%`、`D:\tmp\…`） | ⚠️ **能装上，但会失效**：清理该目录后 junction 悬空、DSH 解析失败（`/cg status` 报 `mem_*` 未注册一类症状） |
| **开发树**（clone 出来的 `packages\dsh-context-governance`） | 改源码即时生效；但它是 **153 文件开发树**（含 `test\` 103），**不是发布包**（50 文件） |

**装后自查**：`(Get-Item '<profile>\node_modules\dsh-context-governance' -Force).Target` 的值必须是你**会长期保留**的路径；指向 `Downloads`/`tmp` 就当场改。

`install.ps1` **不会删除真实目录**（规划期 `:494` 报错、删除期 `:300` 兜底拒删），这是有意的。先判定它是 junction 还是实体目录：

| 判定 | 命令 | 处置 |
|---|---|---|
| **junction**（`install.ps1` 建的） | `(Get-Item '<link>' -Force).LinkType` → `Junction` | 走 §6 的删链接（`cmd /c rmdir "<link>"`，只删链接不碰源码），再回 §4 重装 |
| **实体目录**（旧装法：把包拷进去的） | `LinkType` 为空、`Target` 为空，`fsutil reparsepoint query "<link>"` 报 `not a reparse point` | **改名留档（不删内容）**，见下 |

实体目录的处置（**可逆**）：

```powershell
$prof = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$link = Join-Path $prof 'node_modules\dsh-context-governance'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# 1) 先判定（误判成实体目录会更糟）
$it = Get-Item $link -Force
if ($it.LinkType -eq 'Junction') { throw '这是 junction：走 §6 删链接，不要改名' }
if (-not $it.PSIsContainer)      { throw '不是目录：停手' }

# 2) 记录改名前状态（留档后要能核对）
$beforeVersion = (Get-Content (Join-Path $link 'package.json') -Raw | ConvertFrom-Json).version
$beforeCount   = (Get-ChildItem $link -Recurse -File | Measure-Object).Count
Write-Output "before: version=$beforeVersion files=$beforeCount"

# 3) 改名留档（不删除）
$bak = "dsh-context-governance.bak-$stamp"
Rename-Item -LiteralPath $link -NewName $bak

# 4) 验证留档完整（必须与改名前一致）
Test-Path -LiteralPath $link                                   # False：原路径已让出
(Get-Content (Join-Path $link "$bak\package.json") -Raw | ConvertFrom-Json).version   # = $beforeVersion
(Get-ChildItem (Join-Path $link $bak) -Recurse -File | Measure-Object).Count          # = $beforeCount
```

原路径让出后，`install.ps1` 即可正常建 junction。

- **回退**：安装失败要回旧版 → 删新 junction，把 `<name>.bak-<时间戳>` 改回原名（内容从未被删）。
- **不推荐的替代**：先备份再**删除**实体目录——内容可恢复但多一道风险，且删除属不可逆动作，须先确认备份可用。
- 若多个旧留档同时存在（`.bak-*` 多份），**保留全部、不自动清理**；清理属人工运维（见 §6「备份清理」）。

```powershell
$prof   = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$plugin = '<repo>\packages\dsh-context-governance'

# 5) 建 junction（已存在就停手，按回滚/旧安装处理）
$link = Join-Path $prof 'node_modules\dsh-context-governance'
if (Test-Path $link) { throw "已存在 $link：先确认是否旧安装，不要覆盖" }
New-Item -ItemType Junction -Path $link -Target $plugin | Out-Null
Test-Path (Join-Path $link 'cordis.patch.yml')     # True
Test-Path (Join-Path $link 'src\index.js')         # True

# 6) 改 profile package.json（Node 写 UTF-8 无 BOM；不跑 pnpm）
$env:CG_PROFILE_JSON = Join-Path $prof 'package.json'
node --input-type=module -e @'
import fs from 'node:fs';
const file = process.env.CG_PROFILE_JSON;
const name = 'dsh-context-governance';
const spec = 'file:<repo>/packages/dsh-context-governance';
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.dependencies ??= {};
if (manifest.dependencies[name] !== undefined) throw new Error('dependency already present: ' + name);
manifest.dependencies[name] = spec;
manifest.dsh ??= {};
manifest.dsh.profile ??= {};
manifest.dsh.profile.bundles ??= [];
if (manifest.dsh.profile.bundles.includes(name)) throw new Error('bundle already present: ' + name);
manifest.dsh.profile.bundles.push(name);
fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('updated ' + file);
'@

# 7) 立即验证：无 BOM、能 JSON.parse、能解析到包
$b = [IO.File]::ReadAllBytes($env:CG_PROFILE_JSON)
if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) { throw 'package.json 有 BOM，立即回滚' }
node -e "JSON.parse(require('node:fs').readFileSync(process.env.CG_PROFILE_JSON,'utf8')); console.log('json ok')"
node -e "const {createRequire}=require('node:module');const r=createRequire(process.env.CG_PROFILE_JSON);console.log('resolved=' + r.resolve('dsh-context-governance/package.json'))"

# 8) 对比基线（deps +1、bundles +1、redirect 不变）
$after = Get-CgProfileState
$after | Format-List
if ($after.dependencies -ne ($before.dependencies + 1)) { throw 'dependencies 数量不符，回滚' }
if ($after.bundles -ne ($before.bundles + 1)) { throw 'bundles 数量不符，回滚' }
if ($after.redirect -ne $before.redirect) { throw 'redirect 版本变了，按 §6 处理/回滚' }
if (-not ($after.pluginDep -and $after.pluginBundle)) { throw 'plugin 依赖或 bundle 未登记，回滚' }

# 9) 重复装后检查：check-env 全绿 + BOM 扫描无输出
pwsh -NoProfile -File '<shared>\check-env.ps1'
Get-ChildItem "$env:USERPROFILE\.dsh" -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -eq '.json' -and $_.FullName -notmatch '\\node_modules\\' } |
  ForEach-Object {
    $x = [IO.File]::ReadAllBytes($_.FullName)
    if ($x.Length -ge 3 -and $x[0] -eq 0xEF -and $x[1] -eq 0xBB -and $x[2] -eq 0xBF) { "BOM: $($_.FullName)" }
  }
```

到这里**不要启动 DSH**，先确认第 8/9 步全部通过。

---

## 5. 重启与装后自检

1. 正常启动 DSH（用户手动）。
2. 等 10 秒，检查启动记录：

```powershell
Get-Content '<repo>\logs\governance.log' -Tail 3
```

**期望两行**（时间/pid/host 可不同；v0.1.3 起）：

```
2026-10-25T…Z governance capability version=<package.json> pid=… probe=on=fn,emit=fn,get=fn,events=obj(dispatch=fn),bus=absent,session=absent,sessions=absent,agents=absent,workspace=absent,compaction=absent,commands=obj,tools=obj,logger=obj,sessionProjections=absent,get.events=absent,get.sessions=absent,…,root=child
2026-10-25T…Z governance apply version=<package.json> pid=… adapter=none mode=event-level host=… backend=unknown compaction-service=absent(token=compaction) perception=event event-api=on audit=…\memory\governance\audit.jsonl memory=… warning=provider-unavailable
```

- `perception=event event-api=on`：`ctx.on('session/event')` 订阅成功；若为 `event-api=off`，能力探测行会指出哪个 token 缺失。
- `adapter=none`：本机拿不到 `compaction` 服务（根作用域不可见），走事件级路线，属预期；识别到 provider 时会变 `context-zip`/`host-basic` 且 `mode=full`。
- `audit=…`：`audit.jsonl` 在 apply 时即创建，首行是 `{"event":"apply",…}`。
- 没有这两行：按 §7 排查，不要反复重启。

**1.0（多根）装后必须能看出根/记忆/来源**：
- 首个带 cwd 的会话事件后，`/cg status` 应出现
  `project-root: <root> (source=inferred|persisted|config)`、
  `persistence-identity: source=profileContext name=<profile> … path=<home>/context-governance/root-state-<profile>.json`、
  `memory: project=<root basename> root=<root>/<memoryRoot>`；
- 状态文件 `root-state-<profile>.json` 为 **v2**：`{version:2, roots:{rootId:{…}}, primaryRootId, configRoot}`；v1 迁移后留 `.v1.bak`；
- **重启不得出现**新的 `inferred-fresh`/`project-root-changed`，v2 状态 hash/mtime 不变（沿用不重推）；
- 多根时应看到 `roots: N`，每根独立 `memory`/`audit`；`configRoot` 下嵌套 `.git` 不新增根；
- 根未知时 `/cg status` 显示 `project-root: unknown (no-project-root)`，记忆工具/header/提前压不挂载（fail-closed）。

3. 工具面（可选人工确认）：新开一个会话，让模型调用 `mem_query`/`mem_write` 或查看工具列表；能调用即注册成功。
4. 命令面：`/cg status`、`/cg policy show`、`/cg set`、`/cg profile [status|reset|<batch|coding|review|research>]`、
   `/cg header [status|on|off]`、`/cg compact [status|arm|disarm]`。`/cg profile` 只影响当前会话、进程内不持久化；
   `/cg set profile=...` 会按未知键拒绝。
5. 再跑一遍装后状态（不要重装）：

```powershell
$prof = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
function Get-CgProfileState {
  $m = Get-Content (Join-Path $prof 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $r = (Get-Content (Join-Path $prof 'node_modules\@deepseek-ai\dsh-compaction-basic\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  [pscustomobject]@{
    dependencies = @($m.dependencies.PSObject.Properties).Count
    bundles      = @($m.dsh.profile.bundles).Count
    redirect     = $r
    pluginDep    = @($m.dependencies.PSObject.Properties.Name) -contains 'dsh-context-governance'
    pluginBundle = @($m.dsh.profile.bundles) -contains 'dsh-context-governance'
  }
}
Get-CgProfileState | Format-List      # 本机样例值：14 / 17 / 0.1.0-context-zip / True / True
                                      # 非通用断言——以「装前快照 +1」为准（见 §2/§3）；样例值随本机已装件数变化
pwsh -NoProfile -File '<shared>\check-env.ps1'
```

---

## 6. 回滚（任一步失败都先回滚，再排查）

> 先完整退出 DSH。原则：**只还原本插件实际改过的内容**——manifest 只删本插件条目（不整份覆盖），
> `cordis.patch.yml`/`pnpm-lock.yaml` 本插件安装时**从未改过**，默认不还原（避免覆盖他方后来的改动）。

```powershell
$prof = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
# 默认取最新备份；也可显式：$backup = '<指定目录>'
$backup = Get-ChildItem $prof -Directory -Filter '.backup-cg-*' | Sort-Object Name -Descending |
          Select-Object -First 1 -ExpandProperty FullName
if (-not $backup) { throw '找不到 .backup-cg-* 备份目录' }

# 1) 删 junction（只删链接，不碰源码）；失败即停，并断言链接已消失
$link = Join-Path $prof 'node_modules\dsh-context-governance'
if (Test-Path $link) { cmd /c rmdir "$link"; if ($LASTEXITCODE -ne 0) { throw "删除 junction 失败: $link" } }
if (Test-Path $link) { throw "junction 仍存在: $link" }

# 2) manifest：先留 .bak，再只删本插件的 dependency + bundle（保留其它插件后来加的条目）
$env:CG_PROFILE_JSON = Join-Path $prof 'package.json'
$manifestBak = "$env:CG_PROFILE_JSON.cg-bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
Copy-Item $env:CG_PROFILE_JSON $manifestBak -Force
Write-Host "manifest 已备份: $manifestBak"
node -e @'
const fs = require('node:fs');
const file = process.env.CG_PROFILE_JSON;
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
const removed = [];
if (manifest.dependencies && Object.hasOwn(manifest.dependencies, 'dsh-context-governance')) {
  delete manifest.dependencies['dsh-context-governance'];
  removed.push('dependency');
}
const bundles = manifest?.dsh?.profile?.bundles;
if (Array.isArray(bundles) && bundles.includes('dsh-context-governance')) {
  manifest.dsh.profile.bundles = bundles.filter((name) => name !== 'dsh-context-governance');
  removed.push('bundle');
}
fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
const stillDependency = saved.dependencies && Object.hasOwn(saved.dependencies, 'dsh-context-governance');
const stillBundle = Array.isArray(saved?.dsh?.profile?.bundles) && saved.dsh.profile.bundles.includes('dsh-context-governance');
if (stillDependency || stillBundle) throw new Error('manifest 断言失败：dsh-context-governance 仍存在');
console.log('removed:', removed.join(',') || 'none', '| assert: dsh-context-governance absent');
'@
if ($LASTEXITCODE -ne 0) { throw 'manifest 回滚失败；.bak 未丢失，可人工恢复' }

# 3) redirect：先确认文件存在；只有当前值与备份不同才还原（相同说明本插件没动过它）
$redirectDir = Join-Path $prof 'node_modules\@deepseek-ai\dsh-compaction-basic'
$redirectPkg = Join-Path $redirectDir 'package.json'
if (-not (Test-Path $redirectPkg)) { throw "redirect 缺 package.json: $redirectPkg" }
$redirectVersion = (Get-Content $redirectPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($redirectVersion -ne '0.1.0-context-zip') {
  New-Item -ItemType Directory -Force $redirectDir | Out-Null
  Copy-Item (Join-Path $backup 'dsh-compaction-basic\*') $redirectDir -Recurse -Force
  if (-not (Test-Path $redirectPkg)) { throw "还原后 redirect 缺 package.json: $redirectPkg" }
  $redirectVersion = (Get-Content $redirectPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version
}
if ($redirectVersion -ne '0.1.0-context-zip') { throw "redirect 版本不对: $redirectVersion" }

# 4) 校验：JSON 无 BOM/可解析、本插件已从 manifest 消失、redirect 正确、check-env 全绿
$b = [IO.File]::ReadAllBytes((Join-Path $prof 'package.json'))
if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) { throw 'package.json 有 BOM' }
node -e "JSON.parse(require('node:fs').readFileSync(process.env.CG_PROFILE_JSON,'utf8')); console.log('json ok')"
pwsh -NoProfile -File '<shared>\check-env.ps1'
```

- **不强还原**：`cordis.patch.yml`、`pnpm-lock.yaml` 在 §4 安装步骤里没有改过；若它们与备份不同，说明另有改动，默认保留现状。需要比对时先看 diff：
  ```powershell
  foreach ($f in 'cordis.patch.yml','pnpm-lock.yaml') {
    if ((Get-FileHash (Join-Path $prof $f)).Hash -ne (Get-FileHash (Join-Path $backup $f)).Hash) {
      Write-Warning "$f 与备份不同（可能是他方改动），默认不还原；如确认是本次安装造成，再手动 Copy-Item"
    }
  }
  ```
- **`.ignored` 两份 redirect 副本取哪一份**：优先用 `.backup-cg-*/dsh-compaction-basic`。只有备份缺失时才用 `.ignored`，判据是 **`package.json.version === '0.1.0-context-zip'`**；两份都满足时取 `LastWriteTime` 较新的，并在移回后立即断言版本。不要只看目录名（`_1` 不保证更新）。
- **备份清理（人工步骤，插件不自动做）**：保留最近 **3** 份，超过的按名字（含时间戳）删旧；不要删仍在回滚窗口内的那份（`install.ps1` 只列出备份、**从不裁剪**，见 §11 索引）：
  ```powershell
  $old = Get-ChildItem $prof -Directory -Filter '.backup-cg-*' | Sort-Object Name -Descending | Select-Object -Skip 3
  $old | ForEach-Object { Write-Host "可删除: $($_.FullName)" }   # 确认后再 Remove-Item -Recurse
  ```
- **记录回滚点**（RB-05）：回滚完成后把“备份目录、当前 manifest 计数、redirect 版本、时间”写进 `memory\ARTIFACTS.md`，例如：
  `2026-10-25 · 回滚：.backup-cg-20261025-185959 → deps 13 / bundles 16 / redirect 0.1.0-context-zip`
- 重启后确认：`logs\governance.log` 不再出现新行；DSH 正常；工作区可用。
- **数据目录去留**（RB-06）：
  - 保留（默认）：`memory\governance\`（记忆）、`logs\governance.log`（诊断日志）；`memory/governance/` 已在 `.gitignore` 中，不随仓库提交。
  - 彻底清理：退出 DSH 后删除 `memory\governance\`、`logs\governance.log`、profile 下的 junction 与 `.backup-cg-*`（源码 `packages\dsh-context-governance\` 不动）。

---

## 7. 失败排查（按顺序，不要跳）

| 症状 | 先查 | 处置 |
|---|---|---|
| DSH 起不来 / 工作区 unavailable | `package.json` 是否有 BOM、能否 `JSON.parse` | 立即按 §6 回滚；BOM 是 2026-10-25 事故根因 |
| DSH 正常但没有 `governance.log` 行 | `dsh.profile.bundles` 是否含插件；junction 是否可解析；`cordis.patch.yml` 的 `diagnostics.logFile` | 修 manifest/junction 后重启；仍无则回滚 |
| 日志 `adapter=host-basic` | redirect 版本是否 `0.1.0-context-zip`；备份 `.backup-cg-*/dsh-compaction-basic` | 优先用备份恢复；`.ignored` 只作二次来源，按 §6 的版本判据取，再重启 |
| 日志 `mode=observe-only` | 行内 `conflicts` / 宿主版本 | 它只是状态标签（当前 runtime 不按 mode 拦截保护写入/early）；贴日志报开发 |
| `check-env` 有 WARN | redirect / threshold / context-zip 配置 | 先恢复 redirect；不要改 `cordis.patch.yml` |
| 插件工具没注册 | 启动日志是否有 `tool mem_* was not registered`；宿主是否 `UNSUPPORTED_SCHEMA` | v0.1.6 起 schema 已改为宿主子集；仍失败则贴日志报开发 |

DSH 启动失败诊断：CLI 路径会写 `%USERPROFILE%\.dsh\logs\startup-*.log`；桌面版看应用错误提示。

---

## 8. 升级

1. 完整退出 DSH。
2. 更新 `<repo>\packages\dsh-context-governance\` 源码（junction 自动指向新内容；同名同路径无需改 manifest）。
3. 改插件版本号后，启动自检看 `logs\governance.log` 的 `version=`。
4. 若插件**路径或包名**变了：删旧 junction、建新 junction、更新 `dependencies` 的 `file:` 值；bundle 名不变则无需动 `dsh.profile.bundles`。
5. 若 `cordis.patch.yml` 的 config 变了：随包生效，重启即可；**不要**在 profile patch 里重复插入同一 `id`。
6. 升级同样执行 §5 的装后自检；不需要 pnpm。

### 8.1 发布面回滚（Release / 装机；npm 已彻底退出、不发布）

发布一旦执行，回滚只走下面三条，**不得删版本、不得改写已发附件**；发布顺序与检查项见 `analysis\dsh-021-turn-cursor\出包必跑清单-常驻.md` §9a。

1. **npm（1.1.2 起彻底退出）** → 不发布、不作为分发渠道；无 npm 回滚动作，本机安装一律走 §4 的 `file:`／junction 或 GitHub Releases 解压包。
2. **Release 附件** → 保留留痕，不删、不覆盖；说明写错只能**追加更正段落**（注明原因与时间），历史附件与其 SHA256 一并保留。
3. **装机回滚（1.1.2 即时目标）** → 重装 **`1.1.1`**：tag `v1.1.1` peeled commit `266723f6c5a6398c953a57303d7a89d220ca959f`（短 `266723f`）/ zip `dsh-context-governance-1.1.1.zip` 295,595 B / SHA256 `EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F`（与验收基线一致），走 §8 升级流程 + §5 自检。**记忆与审计不删**（回滚不回写旧根、不迁移数据）。更早的 `1.1.0`（tag 树 `624db37` / rc.19 包 282,986 B / SHA256 `A3AAD8CD…C02F9846`）与 `v1.0.3`（`9d62299`）仅为历史更早基线，**非本次 1.1.2 R1 兼容承诺范围、未验**。

> **1.1.2 草稿的升级/回滚兼容边界（R1/R2/O1/R6）**：正向类别 `protection/.entry-kinds` 精确格式 `{version:1,kinds:{MEM-id:kind}}`；负向台账 `protection/.ordinary-ids` 精确 `{version:1,ids:["MEM-…",…]}`；fail-closed 窗口待补记 `protection/.ordinary-ids.pending` 同负向格式（三者均点前缀非 `.json` 本地元数据，仅 ID/kind 无正文，不改 `topics/*.md` v1；不是 Windows Hidden 属性或签名防篡改凭据，同属本地信任域）。回滚/迁移保留整个记忆根（含 `topics/`、`audit.jsonl`、`protection/` 及三个隐藏文件）；1.1.1 忽略并按原格式读写。**O1 现行 API**：1.1.2 公开 `create/update/supersede` 的同结构 `writer:rule` 条即使 ID≥1000 也由负向/pending 排除，不获 kind、不写正向、不授覆盖、不产生假 pass；已加开发本地回归。**旧 1.1.1 有界遗留（用户已裁定 A）**：用户知悉并选 **A**——保留对无标签旧保护条的自动兼容，接受已披露的旧 1.1.1 低概率有界遗留（旧版/回滚期旧代码普通条精确凑齐完整旧保护结构、状态/时间与高水位时无法与真实旧保护条区分，迁移可能被推断）；风险未消除，不得写彻底解决/普通 rule 绝不获 kind，策略不变。**回滚三类**：①回滚期 1.1.1 新增普通/用户/普通 rule 自动化条（或原普通条经修改）不写负向台账；不满足结构者不获类别不授覆盖。②回滚期 1.1.1 产生的真实保护条不更新台账，再升级在有合法高水位且负向台账可用时按固定结构联合推断，匹配才恢复同 kind、可作合法旧保护条；无标签旧条被改到不匹配不授（宁 fail）。③原有正向标签条保留记忆根与 `.entry-kinds` 即保留明确 kind、按标签判定。推断要求：不在负向/pending、有合法 `.id-watermark`（同日期序号≥1000且≤当日高水位）、保护 ID 区间、`writer=rule/risk=low/confidence=.5/evidence compaction:`、状态 `proposed` 或曾确认 `active`（updatedAt>createdAt）、该 kind 固定 type/标题模式；不同 kind、pending/superseded/expired 不授。**fail-closed 可恢复与 R6 pending**：正向存在但负向缺失/损坏/含非法项、或 pending 损坏/含非法项时，本次对未列旧条只在内存不授予（不误授、可能暂假阴性；pending 坏时整体停推断，连未标正向的真实旧保护条本次也不授、不合并/不重写，修复或删除坏 pending 后重开恢复）；仅 `.id-watermark` 缺失时推断同样关闭，但不激活 pending：负向/pending 健康时普通写仍走健康主负向，不因仅水位缺失写 pending；**不写/不重写 `.ordinary-ids`、不自动修复、不把未列旧条登记为普通**，不是永久冻结。窗口内公开 `create/update/supersede` 若产出/更新后的保护 ID 区间条目能通过当前旧条推断形态（潜在可误推断的 `writer:rule` 固定结构条，含 proposed 新建、active 后 update 成 updatedAt>createdAt、supersede 新条），提交前把 ID 持久化到独立 `.ordinary-ids.pending`（成功给 warning；主负向缺失/损坏保持原样）；pending 也不可用则拒绝该潜在可推断普通写（`ORDINARY_PROVENANCE_UNAVAILABLE`/`ORDINARY_PROVENANCE_PENDING`），不静默丢失；明显不可推断的其他普通写只内存记负向，不写 pending，之后经本版 update/supersede 变成可推断形态时再于提交前补入。**恢复旧负向备份/水位时不能删 pending**：重开先让 pending ID 与负向取并集并排除推断，台账健康后合并写回 `.ordinary-ids`、清理 pending。因此窗口内 proposed 新建、active 后 update、supersede 的普通结构条即使随后真实 `protectSync` 推进水位超过其 ID、再恢复不含它们的旧负向备份，也不会被推断或授覆盖；真实旧保护条仍按 R2 恢复同 kind。健康主负向的常规 `create/update/supersede` 现在**提交前**持久化主负向（临时+rename，无 fsync）；主写失败在提交前回退 pending 并 warning；主与 pending 双失败抛 `ORDINARY_PROVENANCE_UNPERSISTED`，拒绝本次写且 entries/topics 不修改；写入/加载均检查负向/pending 各≤100,000条/≤4MiB，超限按写失败拒绝/回退。断电或存储介质丢失未刷盘元数据仍可能丢标，之后水位推进且状态/结构满足可落入旧数据有界遗留同类（极低概率）。旧口径「提交后落负向、提交→落盘间隙强杀丢标、双失败仅 warning」已作废，完整恢复步骤见 §8.2。**正/负/pending 均被整体删除且后续保护水位推进、状态/结构/时间满足时，旧根窗口或 1.1.2 公开 create 同结构普通条（proposed，或 active 经 confirm/update 使 updatedAt>createdAt）也可重现行误标**；原始未更新 active 且 ID>水位不重现，属本地元数据整体移除边界、非正常路径。以上仅**开发本地回归**，尚待独立复测/验收，不写独立通过结论；真机回滚演练未执行、须用户另批。

---

## 9. 装完自检清单（打勾）

- [ ] DSH 已完整退出（`Get-Process` 无输出）
- [ ] 备份目录已生成（manifest/lock/patch/redirect 四份）
- [ ] 装前 `check-env.ps1` 无新增 MISSING/WARN、`.dsh` JSON 无 BOM
- [ ] 基线：deps N / bundles B / redirect 0.1.0-context-zip（按 §2 现测）
- [ ] junction 存在且 `cordis.patch.yml`、`src\index.js` 可见
- [ ] manifest 写入后无 BOM、`JSON.parse` 通过、`createRequire` 能解析
- [ ] 装后：deps N+1 / bundles B+1 / redirect 不变 / pluginDep=true / pluginBundle=true
- [ ] 装后 `check-env.ps1` 全绿、BOM 扫描无输出
- [ ] 重启后 `logs\governance.log` 有 `capability@apply` 与 `apply version=<package.json 版本>` 两行
- [ ] apply 行含 `perception=event`、`event-api=on`、`audit=…audit.jsonl`；`audit.jsonl` 首行为 `event=apply`
- [ ] 首个项目会话后 `/cg status` 显示 `project-root`（`source=inferred|persisted|config`）、`persistence-identity`、`memory: project=<basename> root=…`；多根时 `roots: N`
- [ ] 状态文件 `root-state-<profile>.json` 为 v2（`roots`/`primaryRootId`/`configRoot`）；v1 迁移留 `.v1.bak`；重启后 hash/mtime 不变、无新 `inferred-fresh`
- [ ] `configRoot` 下嵌套 `.git` 不新增根；只读根 `/compact` 后为 `protection=unavailable`（不是 `ok`）
- [ ] `/cg profile status` 可用；`/cg set profile=...` 被按未知键拒绝（1.0 新入口）
- [ ] 包内 `diagnostics.logFile` 为空（默认关闭）；如需诊断在 profile patch 配**绝对路径**
- [ ] 任意会话能看到 `mem_write` / `mem_query`
- [ ] 回滚路径已读一遍（§6），备份目录位置已记下

---

## 10. 本 Runbook 的来源

- 装载通道已由 `cg-stub` 验证（3–5 次 apply；`observer=registered(count-only)`）。
- `dsh plugin add` 的副作用来自 2026-10-25 实测：prune、redirect 移入 `.ignored`、lock 写 `link:`。
- junction 解析已用临时目录验证：`createRequire(...).resolve` + ESM `import` 均通过。
- BOM 事故：PS 5.1 `Set-Content -Encoding UTF8` 写 BOM → DSH `JSON.parse` 失败 → `workspaceRegistry`/`workspaceController` 挂起；本 Runbook 所有写 JSON 的地方都走 Node `fs.writeFileSync(...,'utf8')` 或 `[IO.File]::WriteAllText` + `UTF8Encoding(false)`。

---

## 11. 证据索引

> **A** = 可复跑命令+输出行 / 可打开的 `文件:行`；**B** = 历史读数或负命题，**非可复跑**；**C** = 环境前置，**未验证/需真机/当刻状态**。**档位列只写单字母**。
> 覆盖范围：本文的**事实性陈述**（路径、默认值、脚本行为、历史读数分级）。**操作步骤本身不列入**（§3–§7 是让人照着做的指令，不是待核验断言）。
> 行号基准：src 以 commit **`15e03bb`** 为准（此后无 src 变更，最后笔 src 变更即 `15e03bb` 自身）；`package.json` 行号随元数据笔漂移，以当前树现读为准；⚠️ `install.ps1` **不在 `v1.1.0` tag 树内**（`0640cd8` 才加入）→ 按 1.1.0 tag 检出时不存在；**1.1.1 起 `files` 纳入该脚本（两产物条目数出包后实测）**。

| 本文陈述 | 支撑 | 档位 |
|---|---|---|
| 1.0 装/卸/回滚已在隔离 profile 执行过 | `analysis/req-20261025-12/1.0-10条-复验/08-install/` 目录在库内（含 `rollback/`） | A |
| `engines.dsh` 1.1.0 起为双区间 | `packages/dsh-context-governance/package.json` 的 `engines` 段（当前 HEAD `:50-53`） | A |
| `install.ps1` 写 `dependencies[…]="file:…"` | `install.ps1:459`（值构造）+ `:596`（写入） | A |
| `install.ps1` 追加 `dsh.profile.bundles`（幂等：`bundleCount -eq 0` 才加） | `install.ps1:601`、`:617-618` | A |
| `install.ps1` 建 junction | `install.ps1:578` | A |
| 只在内容变化时备份 `package.json.bak-<时间戳>` | `install.ps1:534`（`$jsonWillChange`）、`:585-588` | A |
| 非 junction 的真实目录只报错、不删除 | `install.ps1:494`（规划期冲突）+ `:300`（删除期兜底） | A |
| 默认 profile 推导 `$env:DSH_HOME\profiles\desktop` → `~\.dsh\profiles\desktop` | `install.ps1:373-378` | A |
| `-ProfileDir` / `-Uninstall` / `-DryRun` / `-PluginDir` 参数存在 | `install.ps1:56-60`（`param` 块） | A |
| 装后 deps +1 / bundles +1（语义） | `install.ps1:596`（新增/覆盖单个键）、`:617`（追加一项） | A |
| 装后 deps/bundles 实测读数 | 见 §2.1；**原始读数未随仓归档** | B |
| state v2 文件 `root-state-<profile>.json`、v1 迁移留 `.v1.bak` | `src/root-state.js`（`loadStateV2`）；迁移与备份命名在该文件内 | A |
| 回滚包 tag `v0.2.1` = `f585434` | `git rev-parse v0.2.1^{commit}`；证据 `analysis/req-20261025-12/1.0-10条-复验/08-install/rollback/` | A |
| 重装 1.1.0 的锚：tag 树 `624db37` / rc.19 包 / 282,986 B / SHA256 全文 | `git cat-file -p v1.1.0`；`(Get-FileHash dist\dsh-context-governance-1.1.0-rc.19.zip -Algorithm SHA256).Hash` → `A3AAD8CD…C02F9846` | A |
| npm 彻底退出、不发布（无 npm 回滚动作）；唯一分发 GitHub Releases | 对外口径见 `docs/1.1.2-发布说明-002-草稿.md`；不需要运行任何 npm 发布命令 | A |
| `memory/governance/` 已被 `.gitignore` 忽略 | `.gitignore:22` | A |
| `cg-stub` 恢复脚本存在 | `packages/cg-stub/README.md`（`Test-Path` True） | A |
| 宿主版本读法：`resources/app.asar` 的 `package.json` 或 `dsh --version` | 命令可复跑 | A |
| 全量测试现状（1.1.2 修复轮） | `cd packages/dsh-context-governance; node --test "test/*.test.mjs"` → 主工作树 `tests 736 / pass 735 / fail 1`（唯一 fail 为 `no-control-chars` 读取主工作树已删除的 13 个旧 tracked `TASKS\REQ-20261025-*` 的既存环境问题，非本包改动；排除该文件 735/735；干净 HEAD 基线 706/706 全绿） | A |
| `npm pack --dry-run --json` 当前 files 面 | `packages/dsh-context-governance/package.json:32-38`（`src`、`lib/client.js`、`README.md`、`cordis.patch.yml`、`install.ps1`）；1.1.1 起 `files` 含该脚本（发布面条目数出包后实测） | A |
| `dsh plugin add` 会 prune（`Packages: -33`）、挪 redirect、写 `link:` | 2026-10-25 实测；**终端输出未随仓归档** | B |
| §2.1 P4 演练读数（deps 0→1、bundles 2→3、14→14、106 B、6→6、108 B） | `P4-drill-20261026-200123/` 现存仅 1 个 md，**原始读数未归档** | B |
| §10 `cg-stub` 验证 3–5 次 apply | 无归档输出 | B |
| BOM 事故（PS 5.1 写 BOM → `JSON.parse` 失败） | 历史事故记录，无归档日志 | B |
| 备份清理：保留最近 3 份（**人工运维规则**） | 规则出处：本文 §6「备份清理」条目——**是让人手工执行的步骤，不是插件行为**。插件侧只为「列出备份 + 从不自动裁剪」：`install.ps1:314-321`（`Get-BackupFiles` 只枚举并按名排序，**无裁剪逻辑**）、`:682`（明示「已保留历史备份 N 个（`package.json.bak-*`，审计用，**不随卸载删除**）」）；全脚本无备份删除路径 | A |
| 端口 18769/18770/18771 无监听 | 当刻环境状态，非长期断言 | C |
| redirect 版本必须 `0.1.0-context-zip` | 本机当刻环境值（随宿主/已装件变化） | C |
| `Get-CgProfileState` 样例 14/17/0.1.0-context-zip/True/True | 本机样例值；通用判据是「装前快照 +1」 | C |
| 宿主进程/`p4-*` 收尾状态 | 当刻环境 | C |

### 8.2 1.1.2 隐藏台账恢复操作提示与低残余边界（2026-12-17，R6 后）

- **pending 损坏是全局保守停推断**：`protection/.ordinary-ids.pending` 若为非法 JSON、含非法项/超限，加载时告警忽略但原样保留、不合并/不重写；`allowStructureInference=false` 且普通写窗口保持不可用，因此**所有未列旧条（包括未标正向的真实旧保护条）本次均不授 kind、不写健康主负向合并**；潜在可推断普通写报 `ORDINARY_PROVENANCE_UNAVAILABLE`。修复/删除该坏 pending 后重开，真实旧保护条可恢复同 kind。
- **仅水位缺失不等于 pending 窗口**：只 `.id-watermark` 缺失时推断同样关闭，但负向与 pending 健康时 `ordinaryLedgerWritable=true`，普通 `create/update/supersede` 仍直写健康主负向，不写 `.ordinary-ids.pending`；恢复合法水位后重开恢复旧保护条推断。
- **健康主负向写失败/双失败**：常规普通写现在**提交前**写主负向；主写失败回退 pending（成功给 warning）；主与 pending 都失败抛 `ORDINARY_PROVENANCE_UNPERSISTED`，拒绝该写且 entries/topics 不修改。pending 不可用/写失败分别抛 `ORDINARY_PROVENANCE_UNAVAILABLE`/`ORDINARY_PROVENANCE_PENDING`，三写操作均拒绝且不改状态。写入/加载均检查负向/pending 各≤100,000条/≤4MiB；运行期超限按写失败处理。没有 fsync，断电或存储介质丢失未刷盘元数据仍可能丢标，属低残余持久化边界。
- **异常窗口勿用普通 API 修旧保护条（C4）**：fail-closed 窗口内未标正向的真实旧保护条本次仅内存不授；若此时用公开 `update/supersede` 修改它，会按普通来源记入 pending/负向，恢复后被保守排除、失保护 kind（偏假阴性、不误授）。不修改它，恢复合法台账/水位后重开自动恢复同 kind。
- **不要用陈旧备份覆盖健康新负向（F1）**：恢复旧负向备份只用于异常窗口恢复；R6 pending 只能保住仍在 pending 的窗口 ID，若健康主负向已成功登记更新状态，再用更旧备份覆盖会丢掉这些较新直接登记 ID。恢复前先确认主台账损坏/缺失或备份版本，保留 pending，勿覆盖健康较新的主负向。
- **归属提示**：旧1.1.1精确同结构普通条遗留用户已选 A 接受（未消除）；`.entry-kinds`/`.ordinary-ids`/`.ordinary-ids.pending` 整体删除+水位推进边界、断电/无 fsync、pending 损坏偏假阴性均不等于正常路径，不写彻底解决/普通 rule 绝不获 kind；真机回滚演练未执行、须用户另批。

### 8.3 B1 在途保护 ID 分域与 R8 残余边界（2026-12-17，审核阻断修复）

- **取号分域**：公开普通 `MemoryStore.create/supersede` 的 ID 必须同时避让已物化 `#entries`、在途未物化保护 `#protectionEntries`（含待物化 journal 条）、正向 `.entry-kinds` 标签与 `.id-watermark` 当日高水位，取最大值+1。普通条不会再拿到刚由 `protectSync` 占用、尚未物化的保护 ID。
- **ensure 不凭标签放行**：普通 `update` 仅当同 ID 目标仍具保护链 provenance（writer rule/risk low/conf .5/evidence `compaction:`/type 匹配正向 kind）时保留保护编辑语义；其他正向标签同 ID 普通条/新条按 `PROTECTION_ID_COLLISION` 拒绝，不写负向/不静默 already。
- **materialize 幂等与冲突显式化**：per-cycle in-flight 单飞 + 事务内重读当前 journal；同进程并发两次首笔 moved1、第二笔等待后 moved0/无冲突/无归档。遇同 ID owner 先辨识同一已物化保护记录（仅不可变身份 id/kind/type/writer/risk/confidence/createdAt，且 owner 当前 evidence 仍属 `compaction:` 保护链类别；**不比较可合法编辑的 source/evidence 具体值**）：合法 update 把 evidence 改为 `compaction:edited`、改 source 或同时改后，残留旧 journal 重放仍计 `alreadyMaterialized` 幂等清理，不清 kind、不写负向、不归档、不是冲突；纯崩溃重放同。真实周期仍由该真保护覆盖。仅确认异所有者才真冲突：返回 `conflicts`、`skipped`、warning，清陈旧正向标签并保留 owner（普通条无 kind、进负向；主负向不可写且 pending 可写则把 owner ID 记入 pending），整册 journal（含混合册正常条）归档 `protection/orphaned/`；runtime moved<requested 审计缺失。归档失败返回 `archived:false/archiveFailed:true`、保留源 journal 可重试；只有真实留下 orphan 文件才返回 `archived:true`+存在 `archiveFile`；archive 源缺失返回 `ok:false,missing,reason`，不冒充成功。正常在途保护条仍 moved；保护 dedupe 优先真保护条，真实周期覆盖 target 必须真保护 ID。**R11 低残余披露**：materialize 首笔 reject→原调用方收到拒绝不自动重试，并发 waiter 循环由下一位领跑单飞（不再各自重入）；若首笔内存已移动/改状态但 topic 后段持久化失败，同进程重试可能凭不可变身份判 alreadyMaterialized 并删 journal 而磁盘 topic 未写（跨文件非原子、保守损失保护不误授）；冲突 owner 记 pending 持久失败不回滚内存清理且仍尝试归档，重试不保证重写 pending；普通 API 主负向失败会回退 pending，`protectSync` 仅保留既有负向失败仍只 warning 不回退；归档副本写成功但删源失败→返回失败留双份，重试生成带后缀重复 orphan；waiter 固定 no-op 不继承首笔 conflicts/archiveFailed 审计细节，仅首笔报告。以上属已披露低概率持久化/审计残余，不宣称跨文件原子或强一致。
- **R8 低残余（已披露）**：① `ensure` 提交前写 provenance 成功后，若 entries/topics 后段持久化失败，可能留下保守 orphan 负向 ID 或仅旧内存状态（偏假阴性、不误授，不承诺跨文件原子事务）；② `protectSync` 对主负向只保留/清理既有台账记录，主写失败仅 warning、不回退 pending、不抛错、不新增 ordinary，保护链继续；不是普通 API 登记路径；③ 主负向与 pending 都是临时+rename、**两者都无 fsync**；④ 用陈旧备份覆盖健康较新主负向会丢掉健康期间直接登记的较新 ID，可能回到旧数据有界误标同类后果，旧备份仅用于异常恢复。
- **S1 旧根首开自愈**：三本 provenance 台账均缺失但 `.id-watermark` 合法时，首开推断恢复旧真条后同时写合法空 `.ordinary-ids`（不写 pending）；二次启动不再因主负向缺失误入 fail-closed，旧真条保持恢复，普通写可直写主负向。
