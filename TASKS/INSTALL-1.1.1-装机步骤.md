# 1.1.1 本机装机步骤（desktop profile）

> 用途：让用户（或经批准的会话）照着做、并**逐条看着对**。
> 前置：出包已完成，三锚见 `docs/1.1.1-发布说明-草稿.md` §1。
> **红线**：装本机插件须用户批准（已批）；**重启 DSH 需再单独确认**；不得动其他 profile、不得动用户数据、不得改 `engines.dsh`。

## 0. 装机包在哪

| 项 | 值 |
|---|---|
| zip | `dist\dsh-context-governance-1.1.1.zip`（**50 条目** / 295,595 B / SHA256 `EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F`） |
| tarball | `dist\dsh-context-governance-1.1.1.tgz`（50 条目 / 262,578 B / SHA256 `F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F`） |

**解包**（建议解到工作区外的临时目录，便于回滚时直接删）：

```powershell
Expand-Archive -Path 'D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.zip' -DestinationPath 'D:\tmp\cg-1.1.1' -Force
Get-ChildItem 'D:\tmp\cg-1.1.1\dsh-context-governance' | Select-Object Name
# 期望看到：install.ps1 / package.json / cordis.patch.yml / README.md / LICENSE / lib / src
```

> **⚠ 重装 / 覆盖安装必读（2026-12-11）**：本机现存解包树 `dist\unpacked\1.1.1\` 是 **1.1.1 第一版**（包内 `README.md:21` 仍为旧句，不是本版措辞）。**必须用本版新 zip 重新解包**（或解到新路径再改 `-PluginDir`）；直接沿用旧解包树会让装机树停在旧文本，**「装机树 ＝ 发布树」不成立**。
> 解包后须核三件：① 新 zip `SHA256 = EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F`（295,595 B）；② 解出 **50 文件**；③ 解包树与新 zip 逐文件一致（无多无少、内容同）。
> **执行细节（重装时）**：① **原地重解** `dist\unpacked\1.1.1` 时 junction 目标路径不变 → **不必重建 junction**（只有 `-PluginDir` 换到新路径时才需要）；② 旧解包树被覆盖后**仍可复原**——`dist\` 保留的 `dsh-context-governance-1.1.1-作废-锚d65f510.zip` 可重解出旧版，**来源不断**（这也是"留痕不删"的实际用途之一）。

## 1. 装前备份（**先做，出问题靠它回退**）

```powershell
$prof = Join-Path $env:DSH_HOME 'profiles\desktop'
if (-not (Test-Path $prof)) { $prof = Join-Path $HOME '.dsh\profiles\desktop' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$bak   = Join-Path 'D:\tmp\cg-1.1.1-backup' $stamp
New-Item -ItemType Directory -Path $bak -Force | Out-Null

# ① profile 清单
Copy-Item (Join-Path $prof 'package.json') (Join-Path $bak 'profile-package.json') -Force
# ② 压缩 redirect 配置文件
$patch = Join-Path $prof 'cordis.patch.yml'
if (Test-Path $patch) { Copy-Item $patch (Join-Path $bak 'cordis.patch.yml') -Force }
# ③ 现有 junction / 目录状态（只记录，不修改）
Get-Item (Join-Path $prof 'node_modules\dsh-context-governance') -Force -ErrorAction SilentlyContinue |
  Select-Object Name, LinkType, Target | Format-List | Out-File (Join-Path $bak 'junction-state.txt')
# ④ 装前读数
Get-Content (Join-Path $prof 'package.json') -Raw | Select-String -Pattern 'dsh-context-governance' 
Write-Output "backup at $bak"
```

**期望**：`$bak` 目录生成三样（`profile-package.json` / `cordis.patch.yml`（若有）/ `junction-state.txt`）。

## 2. 装机（先 DryRun，再执行）

```powershell
# ① 只预览，不改任何文件
pwsh -NoProfile -File 'D:\tmp\cg-1.1.1\dsh-context-governance\install.ps1' -DryRun
#    期望：打印「模式=Install」「将新增/更新 dependencies」「追加 bundles」「创建 junction」，末行「未做任何修改（-DryRun）。」

# ② 正式执行
pwsh -NoProfile -File 'D:\tmp\cg-1.1.1\dsh-context-governance\install.ps1'
#    期望：退出码 0；打印已建 junction、已写 dependencies 与 bundles
```

**脚本会做三件事**（`install.ps1`）：①`dependencies["dsh-context-governance"] = "file:<插件目录>"`；②`dsh.profile.bundles` 追加（幂等，已存在不重复）；③`node_modules\dsh-context-governance` 建 junction。**不改 `engines.dsh`、不动其他 profile**。

## 3. 装后核对（三条，缺一不算装好）

```powershell
$prof = Join-Path $env:DSH_HOME 'profiles\desktop'
if (-not (Test-Path $prof)) { $prof = Join-Path $HOME '.dsh\profiles\desktop' }

# ① 版本 = 1.1.1
(Get-Content (Join-Path $prof 'node_modules\dsh-context-governance\package.json') -Raw | ConvertFrom-Json).version
# 期望：1.1.1

# ② 包面 50/50 对树（逐文件比对解包目录 vs zip 内文件）
$src = 'D:\tmp\cg-1.1.1\dsh-context-governance'
$cnt = (Get-ChildItem $src -Recurse -File | Where-Object { $_.FullName -notmatch '\\\.git\\' }).Count
Write-Output "unpacked_files=$cnt"      # 期望：50

# ③ install.ps1 在位
Test-Path (Join-Path $prof 'node_modules\dsh-context-governance\install.ps1')
# 期望：True
```

## 4. 五条硬线（验收单 §3；逐条照做并抄读数）

### 硬线 1 — 空目录（无 `.git`）首推生效
```powershell
New-Item -ItemType Directory 'D:\tmp\empty-ws' -Force | Out-Null
# 在该目录用 DSH 开一个新会话（不要 git init），然后：
```
- 看工具目录是否出现 `mem_write` / `mem_query`
- `/cg status` 看根
- **期望**：`root=D:\tmp\empty-ws (source=…)`；`mem_*` 可用；`analysis` 侧 `root-state-<profile>.json` 出现该根

### 硬线 2 — 压缩一次：保护 / 回注 / `early` 审计
在会话里让上下文增长，或手动触发一次压缩（`/compact`），然后：
```powershell
$audit = Join-Path (Split-Path $prof -Parent) '..\memory\governance\audit.jsonl'
# 实际路径以 /cg status 的 audit 行为准
Select-String -Path $audit -Pattern 'protection-write|reinjection|compaction-cost|early-forced|early-skipped' |
  Select-Object -Last 20
```
- **期望**：出现 `compaction-cost`；`protection-write` 或 `protection-skip`；`reinjection`；early 侧要么 `early-forced` 要么 `early-skipped{reason=…}`（有 reason 即正常，非静默）

### 硬线 3 — `/cg status` 的 provider 口径
```
/cg status
```
- **期望**：`provider: present (early=agentPresets, guard=event)` 或 `provider: absent[provider-not-mounted] (…)` / `absent[provider-scope-invisible]`
- **不得**出现无解释的 `provider-unavailable`

### 硬线 4 — zip 与 npm tarball 逐文件一致
```powershell
(Get-FileHash 'D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.zip' -Algorithm SHA256).Hash
(Get-FileHash 'D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.tgz' -Algorithm SHA256).Hash
```
- **期望**：`EB11FC51…BB9F` / `F1EE4D3F…EB2F`；两侧各 50 条目、逐文件一致（审核已核 `onlyInZip=0/onlyInTarball=0/rawContentDiffs=0/normContentDiffs=0`）
- 注意：`install.ps1` 包内为 CRLF（25,401 B）、commit blob 为 LF（24,715 B），**内容相同**（EOL 归一口径，详见发布说明 §1）

### 硬线 5 — 文档索引表在册、A 档缺失 0
```powershell
Get-Content 'D:\DS-PROJECT\DSH插件开发\analysis\dsh-021-turn-cursor\放行清单-1.1.1.md' -TotalCount 40
```
- **期望**：§1 表 8 份全建索引、`A 档缺失` 列全为 **0**；合计 `200 条 / A157·B26·C17`（2026-12-11：包 `README:261` 由 A 降 B，故 A158→157、B25→26）

## 5. 回滚（任一步不对就退回）

```powershell
# ① 卸载 1.1.1（删依赖键、bundle 项与 junction；保留备份）
pwsh -NoProfile -File 'D:\tmp\cg-1.1.1\dsh-context-governance\install.ps1' -Uninstall

# ② 重装 1.1.0（rc.19 包；tag 树 624db37）
Expand-Archive -Path 'D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.0-rc.19.zip' -DestinationPath 'D:\tmp\cg-1.1.0' -Force
pwsh -NoProfile -File 'D:\tmp\cg-1.1.0\dsh-context-governance\install.ps1' -PluginDir 'D:\tmp\cg-1.1.0\dsh-context-governance'
# 重启 DSH
```

- **记忆与审计不删**（`sessions\` / `audit.jsonl` 保留）
- npm 侧回滚只能 `npm deprecate` + 出 `1.1.2`，不得删版本
- 若只想恢复 profile 清单：把 §1 备份的 `profile-package.json` 覆盖回 `<profile>\package.json`，再手工删 junction

## 6. 生效条件

**装完必须重启 DSH 才加载新包**。本指引不含重启动作——**重启须用户单独确认**。
