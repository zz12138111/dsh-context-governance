# probe-1.1.2 · 常量采集取证（只读）

- 工作区：`D:\DS-PROJECT\DSH插件开发`（git 仓库根）
- 采集时间：2026-12-12（Asia/Shanghai）
- 采集方式：只读。未改仓库 / 未动 `dist\` / 未 checkout/stash/commit/push / 未装任何东西 / 未联网。
- 写入范围：仅 `tests\probe-1.1.2\collect\`（含 `zip\`、`tgz\` 两个解包目录与两份 hash 清单）。
- 守卫：已读并 dot-source `tests\probe-1.1.1\_env-guard.ps1`（该守卫是 DSH_HOME 隔离断言，本任务不启实例、不设 DSH_HOME，dot-source 未 throw，未产生 abort）。dot-source 命令：
  `. "D:\DS-PROJECT\DSH插件开发\tests\probe-1.1.1\_env-guard.ps1"`

---

## 1) tag 对象 sha

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" rev-parse v1.1.1
```
输出：
```
d6c0a8e2cb7490073a6ee085a7d7a054faa5bf80
```
结论：`TAG_OBJECT = d6c0a8e2cb7490073a6ee085a7d7a054faa5bf80`（40 位，tag 对象本身）。

## 2) peeled commit sha

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" rev-parse "v1.1.1^{}"
```
输出：
```
266723f6c5a6398c953a57303d7a89d220ca959f
```
结论：`TAG_PEELED = 266723f6c5a6398c953a57303d7a89d220ca959f`（40 位，tag 指向的 commit）。

## 3) 对象类型

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" cat-file -t v1.1.1
```
输出：
```
tag
```
结论：`v1.1.1` 是 annotated tag（非轻量 tag），因此第 1、2 项必然是两个不同的 sha。

## 4) 产物字节数 + SHA256

命令（PowerShell，`Get-Item` + `Get-FileHash -Algorithm SHA256`）：
```
$files=@(
 "$repo\dist\dsh-context-governance-1.1.1.zip",
 "$repo\dist\dsh-context-governance-1.1.1.tgz",
 "$repo\analysis\dsh-021-turn-cursor\artifacts\2026-12-11-cd2b980\dsh-context-governance-1.1.1.zip",
 "$repo\analysis\dsh-021-turn-cursor\artifacts\2026-12-11-cd2b980\dsh-context-governance-1.1.1.tgz"
)
foreach($f in $files){ $i=Get-Item -LiteralPath $f; $h=Get-FileHash -LiteralPath $f -Algorithm SHA256
  "PATH: $f"; "BYTES: $($i.Length)"; "SHA256: $($h.Hash)" }
```
输出：
```
PATH: D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.zip
BYTES: 295595
SHA256: EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F
PATH: D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.tgz
BYTES: 262578
SHA256: F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F
PATH: D:\DS-PROJECT\DSH插件开发\analysis\dsh-021-turn-cursor\artifacts\2026-12-11-cd2b980\dsh-context-governance-1.1.1.zip
BYTES: 295595
SHA256: EB11FC51B051B4F7D9702AF7440B83BAFDC51468ED0F90DDCC517DE8E7F5BB9F
PATH: D:\DS-PROJECT\DSH插件开发\analysis\dsh-021-turn-cursor\artifacts\2026-12-11-cd2b980\dsh-context-governance-1.1.1.tgz
BYTES: 262578
SHA256: F1EE4D3F681BBE9BCE216D84AD83A8394B6BFC15C07ABE4C9E9FA9EEDD0CEB2F
```
结论：`dist\` 与 `analysis\...\artifacts\2026-12-11-cd2b980\` 的 zip/tgz **同字节**（字节数与 SHA256 四项全等，2 对/4 文件）。tgz SHA256 前缀 `F1EE4D3F` 与 spec 第 17 行所记 `F1EE4D3F…` 一致。

## 5) `v1.1.1` 的 package.json

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" show "v1.1.1:packages/dsh-context-governance/package.json"
```
输出（完整）：
```json
{
  "name": "dsh-context-governance",
  "version": "1.1.1",
  "license": "MIT",
  "author": "zz12138111",
  "keywords": [
    "dsh",
    "deepseek-harness",
    "context-governance",
    "compaction",
    "memory",
    "plugin"
  ],
  "repository": {
    "type": "git",
    "url": "git+https://github.com/zz12138111/dsh-context-governance.git",
    "directory": "packages/dsh-context-governance"
  },
  "description": "上下文治理（M1）：任务态记忆文件 + 压缩前后不断线。零硬依赖薄治理层，压缩沿用宿主或 context-zip。",
  "type": "module",
  "main": "src/index.js",
  "exports": {
    ".": "./src/index.js",
    "./memory": "./src/memory/index.js",
    "./memory/contract": "./src/memory/contract.js",
    "./memory/store": "./src/memory/store.js",
    "./compress": "./src/compress/index.js",
    "./tools": "./src/tools/mem-tools.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json"
  },
  "files": [
    "src",
    "lib/client.js",
    "README.md",
    "cordis.patch.yml",
    "install.ps1"
  ],
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    },
    "client": {
      "platform": "web"
    }
  },
  "scripts": {
    "test": "node --test \"test/*.test.mjs\""
  },
  "engines": {
    "node": ">=22.19.0",
    "dsh": ">=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0"
  }
}
```
四项结论：
- `name` = `dsh-context-governance`
- `version` = `1.1.1`
- `private` 字段：**无**（全文不含 `"private"`）
- `engines.dsh` 原文：`>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0`

补充（blob sha，唯一稳定标识）：
```
git rev-parse "v1.1.1:packages/dsh-context-governance/package.json"
→ 03b4d75388b79336df122c0b7004c97d85547848
```

## 6) `HEAD` 的 package.json

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" show "HEAD:packages/dsh-context-governance/package.json"
```
输出：与第 5 项**逐字节相同**（已独立验证，见下），四项同值。

验证命令与输出：
```
git -C <repo> rev-parse "HEAD:packages/dsh-context-governance/package.json"
→ 03b4d75388b79336df122c0b7004c97d85547848      （与 tag 的 blob sha 相同）
git -C <repo> diff --stat v1.1.1 HEAD -- packages/dsh-context-governance/package.json
→ （无输出，exit 0）
```
四项结论：
- `name` = `dsh-context-governance`
- `version` = `1.1.1`（**现行版本仍是 1.1.1，未升到 1.1.2**）
- `private` 字段：**无**
- `engines.dsh` 原文：`>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0`（**与 tag 相同，0.3.x 仍被 `<0.3.0-0` 拒载**）

补充：`HEAD = 8436b3af3dddb68ae8d68eb9dfb7da98700b665b`。

## 7) 产物条目数

### 7.1 zip（普通文件条目，不含目录）

命令：
```
Add-Type -AssemblyName System.IO.Compression.FileSystem
$a=[IO.Compression.ZipFile]::OpenRead("D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.zip")
$files=@($a.Entries | Where-Object { $_.Name -ne '' })   # 目录条目 Name 为空
$dirs =@($a.Entries | Where-Object { $_.Name -eq '' })
```
输出：
```
ZIP_TOTAL_ENTRIES: 50
ZIP_FILE_ENTRIES: 50
ZIP_DIR_ENTRIES: 0
--- first 3 (file entries) ---
dsh-context-governance/cordis.patch.yml  (1549 bytes)
dsh-context-governance/install.ps1  (25401 bytes)
dsh-context-governance/LICENSE  (1067 bytes)
--- last 3 (file entries) ---
dsh-context-governance/src/roots/registry.js  (22825 bytes)
dsh-context-governance/src/roots/store-pool.js  (9679 bytes)
dsh-context-governance/src/tools/mem-tools.js  (19234 bytes)
```
结论：`ZIP_ENTRIES = 50`（全部为普通文件，0 个显式目录条目）；顶层前缀为 `dsh-context-governance/`。

### 7.2 tgz

命令：
```
tar -tf "D:\DS-PROJECT\DSH插件开发\dist\dsh-context-governance-1.1.1.tgz"
```
输出摘要：
```
TAR_EXIT: 0
TGZ_TOTAL_LINES: 50
TGZ_NON_DIR_LINES: 50
TGZ_NON_DIR_AFTER_STRIP: 50
--- first 5 raw ---
package/LICENSE
package/src/a2-store.js
package/src/compress/adapters.js
package/src/memory/atomic.js
package/src/audit.js
--- last 5 raw ---
package/src/user-paths.js
package/package.json
package/README.md
package/install.ps1
package/cordis.patch.yml
```
结论：`TGZ_ENTRIES = 50`（50 行全部是普通文件，无 `*/` 目录行；去掉 `package/` 前缀后仍是 50）。顶层前缀为 `package/`。

## 8) 两端可对账最小证据

做法：
- zip：`[IO.Compression.ZipFile]::OpenRead` 逐条目 `ExtractToFile` 解到 `tests\probe-1.1.2\collect\zip\`，**剥掉顶层 `dsh-context-governance/`**（否则与 tgz 树不同层，无法逐文件对账）。
- tgz：`tar -xzf … -C <tmp>` 后把 `<tmp>\package\` 的内容搬到 `tests\probe-1.1.2\collect\tgz\`，即**去掉 `package\` 层级**。
- 两边各自 `Get-FileHash -Algorithm SHA256` 生成 `zip-hashes.txt` / `tgz-hashes.txt`（每行 `<相对路径>  <SHA256>`），再做 `Compare-Object` 等价比较。

命令：
```
# zip
[IO.Compression.ZipFile]::OpenRead($zip) → 逐 Entry:
  $rel = $e.FullName -replace '^dsh-context-governance/',''
  ExtractToFile($e, (Join-Path $out $rel), $true)
# tgz
tar -xzf $tgz -C $tmp
Get-ChildItem -LiteralPath (Join-Path $tmp 'package') -Force | Move-Item -Destination $out -Force
# 比较
$z/$t = 相对路径→SHA256 映射
$onlyZip = $z.Keys 中 $t 没有的；$onlyTgz = $t.Keys 中 $z 没有的
$diff    = 两边都有但 SHA256 不同的
```
输出：
```
ZIP_EXTRACTED_FILES: 50
TAR_EXTRACT_EXIT: 0
TGZ_EXTRACTED_FILES: 50
ZIP_COUNT: 50  TGZ_COUNT: 50
onlyInZip: 0
onlyInTgz: 0
diffCount: 0
commonFiles: 50
ALL_SHA_EQUAL: True
```
结论：两边 **50 / 50 文件，0 仅存于 zip，0 仅存于 tgz，0 个 SHA256 不等**；即 `onlyInZip=0 / onlyInTgz=0 / diffCount=0`，逐文件内容全等。注意：两边**条目顺序不同**（zip 按 `cordis.patch.yml, install.ps1, LICENSE…` 起；tgz 按 `LICENSE, src/a2-store.js…` 起），对账必须按相对路径而非按位置。

证据文件（本目录）：`zip-hashes.txt`、`tgz-hashes.txt`（各 50 行），解包树 `zip\`、`tgz\`。

## 9) spec 里的 npm 决策记录

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" grep -n -E "补发 1\.1\.1|随 1\.1\.2 首发|不发布 npm|npm 决策" -- "specs/001-1.1.2-deferred-items"
```
输出（exit 0）：
```
specs/001-1.1.2-deferred-items/spec.md:17:- Q: 1.1.2 的 npm 默认路径是否采用“补发 1.1.1 现有 tarball、不改 tag”？ → A: 是（默认 A；最终由用户 plan 前确认）。依据：`DEC-20261211-02`“以后要补可直接 publish，无需改 tag”；1.1.1 版本 E404 未占用，tarball 262,578 B / `F1EE4D3F…` 在 `dist\` 留档。
specs/001-1.1.2-deferred-items/spec.md:27:维护者在 1.1.2 周期面对“1.1.1 已发 GitHub Release、npm 未发”的现状，需要一次明确决策：把 1.1.1 补发到 npm（tarball 已在本地留档、版本未被占用），还是随 1.1.2 首发，或永久只走 Release；若补发，须能与已公开的 Release 附件逐文件对账且不改动 tag。
specs/001-1.1.2-deferred-items/spec.md:36:2. **Given** 用户选择“不补发 1.1.1、随 1.1.2 首发”，**When** 1.1.2 发布，**Then** registry 出现 `1.1.2` 且 `latest` 指向它，1.1.1 保持 E404（或已被占用则记录），Release 附件与 tarball 对账通过。
specs/001-1.1.2-deferred-items/spec.md:37:3. **Given** 用户选择“不发布 npm”，**When** 1.1.2 收口，**Then** spec 与验收单记录“npm 非分发渠道”，不再有“延后再议”的悬置句。
specs/001-1.1.2-deferred-items/spec.md:45:**Why this priority**: 直接影响用户升级 DSH 后插件能否装载；但 0.3.x 宿主当前不在验证环境，验证成本前置，故排在 npm 决策之后。
specs/001-1.1.2-deferred-items/spec.md:81:- **FR-001**: 1.1.2 必须产出 npm 补发决策并记录依据、执行步骤与验收判据（三选一：补发 1.1.1 / 随 1.1.2 首发 / 不发布 npm）。默认路径 A=补发 1.1.1 现有 tarball、不改 tag；最终由用户确认。
specs/001-1.1.2-deferred-items/spec.md:82:- **FR-002**: 若补发 1.1.1，registry 上的 tarball 必须与已公开 Release zip 逐文件一致（50/50，差异仅 npm 自动包含项与打包器元数据），`name`+`version` 为 `dsh-context-governance@1.1.1`，无 `private`，且不得改动 tag `v1.1.1` 或 Release 附件。
specs/001-1.1.2-deferred-items/spec.md:83:- **FR-003**: 若随 1.1.2 首发，`package.json` 版本为 `1.1.2`，`latest` 指向 1.1.2，tarball 与 Release zip 对账通过；1.1.1 的 registry 状态（未占用/被占用）须记录。
specs/001-1.1.2-deferred-items/spec.md:100:- **SC-001**: npm 决策在 spec/验收单中可查，且与执行后 30 天内的 registry 状态一致（补发则 `npm view` 可得；不补发则记录 404）。
specs/001-1.1.2-deferred-items/spec.md:102:- **SC-002**: 若补发 1.1.1，registry tarball 与 Release zip 逐文件比对为 50/50、0 内容差异（npm 自动包含项除外），SHA 可复算。
```
结论：**有**明确 npm 决策记录，共 **10 命中**。其中第 17 行写明默认路径 A＝“补发 1.1.1 现有 tarball、不改 tag”，且注明“最终由用户 plan 前确认”——即 spec 记录的是**待用户确认的默认分支**，不是已执行结论。spec 第 82 行还给出了 `50/50` 对账口径，与本轮第 8 项的实测 50/50 吻合。

## 10) 宿主版本声明是否在 spec 里

命令：
```
git -C "D:\DS-PROJECT\DSH插件开发" grep -n "0.2.2-rc.5" -- "specs/001-1.1.2-deferred-items/spec.md"
```
输出（exit 0）：
```
specs/001-1.1.2-deferred-items/spec.md:18:- Q: 0.3.x 的 `engines` 区间是否先保持拒载、待隔离验证通过后再扩？ → A: 是（保守默认；扩区间为验证通过后的可选分支）。依据：`REQ-20261210-01` R13“0.3.x 适配另开 1.1.2”；当前宿主 `0.2.2-rc.5`，0.3.x 不在验证环境。
specs/001-1.1.2-deferred-items/spec.md:105:  - 判定方法：`阻断(env)` — 本机无 0.3.x 宿主（现 `0.2.2-rc.5`），无法验证 0.3.x 安装行为。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。
specs/001-1.1.2-deferred-items/spec.md:114:- 0.3.x 宿主当前不在本机验证环境（现宿主 `0.2.2-rc.5`），0.3.x 验证需用户提供环境或隔离安装。
```
结论：**在**，共 **3 命中**（第 18 / 105 / 114 行）。spec 明确声明当前宿主为 `0.2.2-rc.5`，0.3.x 不在验证环境。

---

## 附：环境与守卫

- `tests\probe-1.1.1\_env-guard.ps1` 存在（65 行），函数 `Assert-IsolatedDshHome` / `Assert-EffectiveDshHome` / `Set-IsolatedDshHome`；dot-source 未 throw，无 abort。
- 本任务不启动插件实例、不改 `DSH_HOME`，故未调用 `Set-IsolatedDshHome`。
- 用到的工具：`git`（rev-parse / cat-file / show / grep / diff）、PowerShell `Get-Item` / `Get-FileHash` / `[IO.Compression.ZipFile]`、`tar`（bsdtar，exit 0）。
