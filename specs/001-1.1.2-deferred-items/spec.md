# Feature Specification: 1.1.2 挂账——npm 补发决策与 `engines.dsh` 0.3.x 区间

**Feature Branch**: `001-1.1.2-deferred-items`

**Created**: 2026-12-12

**Status**: Draft

**Input**: 00 派单（2026-12-12）：用 1.1.2 的两件挂账开规格——①npm 是否补发；②`engines.dsh` 0.3.x 区间另开。

> **Lineage（flow-forward，用户 2026-12-11 批）**：取代/续接 `REQ-20261210-01`（1.1.1，已发布）；基线 tag `v1.1.1`→commit `266723f`，产物 zip 295,595 B / SHA256 `EB11FC51…`。本目录 `specs/001-1.1.2-deferred-items/` 是 1.1.2 的**单一意图源**；旧 spec 目录（无）与 `REQUIREMENTS.md` 的既有条目**不修改**，只作跨版指针。

## Clarifications

### Session 2026-12-12

- Q: 1.1.2 的 npm 默认路径是否采用“补发 1.1.1 现有 tarball、不改 tag”？ → A: 是（默认 A；最终由用户 plan 前确认）。依据：`DEC-20261211-02`“以后要补可直接 publish，无需改 tag”；1.1.1 版本 E404 未占用，tarball 262,578 B / `F1EE4D3F…` 在 `dist\` 留档。
- Q: 0.3.x 的 `engines` 区间是否先保持拒载、待隔离验证通过后再扩？ → A: 是（保守默认；扩区间为验证通过后的可选分支）。依据：`REQ-20261210-01` R13“0.3.x 适配另开 1.1.2”；当前宿主 `0.2.2-rc.5`，0.3.x 不在验证环境。
- Q: 1.1.2 的决策与意图记录是否以本 spec 目录为单一源？ → A: 是。`specs/001-1.1.2-deferred-items/` 为单一意图源；`REQUIREMENTS.md` 旧条目不动（只作指针）；决策另记 `DECISIONS.md`/`DEC-*`。依据：constitution“flow-forward，新目录写 lineage”+ 00 派单。
- Q: 1.1.1 的 tag/Release/附件是否零改动？ → A: 是。tag `v1.1.1` 对象 `d6c0a8e2…`→commit `266723f`、zip 295,595 B / `EB11FC51…` 不可变；文档更正只进 main（先例 `4e33f56`）。依据：`DEC-20261211-02`/`-03` 与 1.1.1 收口账。
- Q: 补发时 tarball 与 Release zip 是否沿用 50/50 对账口径？ → A: 是。50/50，差异仅 npm 自动包含项与打包器元数据；沿用 1.1.1 硬线④口径（R7/验收单）。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 决定并执行 npm 补发（Priority: P1）

维护者在 1.1.2 周期面对“1.1.1 已发 GitHub Release、npm 未发”的现状，需要一次明确决策：把 1.1.1 补发到 npm（tarball 已在本地留档、版本未被占用），还是随 1.1.2 首发，或永久只走 Release；若补发，须能与已公开的 Release 附件逐文件对账且不改动 tag。

**Why this priority**: 这是两件挂账中唯一涉及“已发布产物再分发”的决策；拖而不决会让 1.1.1/1.1.2 的对外口径长期含“npm 未发”的悬置说明。

**Independent Test**: 决策记录可查（spec + 验收单）；若补发，registry 可查 `dsh-context-governance@1.1.1`，且其 tarball 与 Release zip 逐文件 50/50；若选择不补发，记录与 registry 404 状态一致。

**Acceptance Scenarios**:

1. **Given** 1.1.1 的 tarball 在本机 `dist\`（262,578 B / `F1EE4D3F…`）且 registry 版本 E404 未被占用，**When** 用户确认补发，**Then** registry 出现 `1.1.1`，其 tarball 与 Release zip 逐文件 50/50（差异仅 npm 自动包含项），tag `v1.1.1` 与 Release 附件不动。
2. **Given** 用户选择“不补发 1.1.1、随 1.1.2 首发”，**When** 1.1.2 发布，**Then** registry 出现 `1.1.2` 且 `latest` 指向它，1.1.1 保持 E404（或已被占用则记录），Release 附件与 tarball 对账通过。
3. **Given** 用户选择“不发布 npm”，**When** 1.1.2 收口，**Then** spec 与验收单记录“npm 非分发渠道”，不再有“延后再议”的悬置句。

---

### User Story 2 - 决定 `engines.dsh` 对 0.3.x 的策略（Priority: P2）

用户把 DSH 升级到 0.3.x 时，插件当前会被 `engines.dsh` 拒载（上界 `<0.3.0-0`）。1.1.2 需要一次明确决策：先做 0.3.x 兼容验证再扩区间，还是保持拒载等待，或扩大声明但标注未验证。

**Why this priority**: 直接影响用户升级 DSH 后插件能否装载；但 0.3.x 宿主当前不在验证环境，验证成本前置，故排在 npm 决策之后。

**Independent Test**: 决策记录可查；若扩区间，0.3.x 隔离/真机安装成功且核心路径（apply/guard/early/status）正常；若保持拒载，文档与 `package.json` 一致，用户可见明确“0.3.x 未适配”。

**Acceptance Scenarios**:

1. **Given** 0.3.x 宿主可用，**When** 在隔离 profile 安装当前声明区间的插件，**Then** 安装被拒载（符合声明），且文档写明“0.3.x 未适配”。
2. **Given** 0.3.x 隔离环境完成核心路径验证，**When** 用户确认扩区间，**Then** `engines.dsh` 扩到 0.3.x，`package.json` 与兼容矩阵/README 同步，回归门绿。
3. **Given** 0.3.x 验证发现核心路径破坏，**When** 决策落地，**Then** 不扩区间，spec 记录阻断证据与后续版本计划。

---

### User Story 3 - 发布记录口径一致（Priority: P3）

两件挂账决策后，对外文本（Release 说明、README、Runbook）与 spec/验收单只写现状，不出现“预告未发生”的 npm/0.3.x 断言。

**Why this priority**: R9 既有约束；本版两件决策都会改变对外口径，须一次性对齐，避免 1.1.1 期间反复补笔。

**Independent Test**: 8 份对外件中 npm/0.3.x 相关陈述可打开命中；无“已上架”“已适配”类未发生断言。

**Acceptance Scenarios**:

1. **Given** 决策为“npm 不发布”，**When** 检查对外件，**Then** 无“npm 已发布”断言，均写“以 registry 为准/非分发渠道”。
2. **Given** 决策为“保持 0.3.x 拒载”，**When** 检查兼容矩阵/README，**Then** 写“0.3.x 未适配、装不上”，无“支持 0.3.x”断言。

### Edge Cases

- npm 登录仍被 CF 挑战阻断（DEC-20261211-02）：补发无法执行 → 记 C 档阻断（环境前置），不得冒充成功，也不得改用凭据贴命令。
- `dsh-context-governance@1.1.1` 在 registry 被他方占用：补发不可行 → 转 1.1.2 首发，记录占用证据。
- 0.3.x 宿主行为与 0.2.x 不兼容（如 `compaction/*` 契约变更）：扩区间前必须先过全量门与核心路径。
- 用户在两件挂账上改变决定（补发↔不补发、扩↔不扩）：spec 的 Decision 节记录最终选择与日期。

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: 1.1.2 必须产出 npm 补发决策并记录依据、执行步骤与验收判据（三选一：补发 1.1.1 / 随 1.1.2 首发 / 不发布 npm）。默认路径 A=补发 1.1.1 现有 tarball、不改 tag；最终由用户确认。
- **FR-002**: 若补发 1.1.1，registry 上的 tarball 必须与已公开 Release zip 逐文件一致（50/50，差异仅 npm 自动包含项与打包器元数据），`name`+`version` 为 `dsh-context-governance@1.1.1`，无 `private`，且不得改动 tag `v1.1.1` 或 Release 附件。
- **FR-003**: 若随 1.1.2 首发，`package.json` 版本为 `1.1.2`，`latest` 指向 1.1.2，tarball 与 Release zip 对账通过；1.1.1 的 registry 状态（未占用/被占用）须记录。
- **FR-004**: 已公开的 tag `v1.1.1`（对象 → commit `266723f`）与 Release 附件（zip 295,595 B / `EB11FC51…`）在本版任何操作中零改动（不可变）。
- **FR-005**: `engines.dsh` 的 0.3.x 决策必须三选一并记录：扩区间（验证后）/ 保持拒载（记录未适配）/ 扩声明但标注未验证（不推荐）。扩区间前须过 0.3.x 隔离环境的核心路径（apply/guard/early/status）与全量门。默认：未完成隔离验证前不扩区间。
- **FR-006**: 1.1.2 的对外文本只写现状（R9）：不得出现“npm 已上架”“支持 0.3.x”等未发生断言；`REQUIREMENTS.md` 既有条目不改，spec 目录为 1.1.2 单一源。
- **FR-007**: npm 发布与 `engines` 变更属本机/发布动作，必须经用户单独批准后执行；spec 只定义判据，不授权执行。

### Key Entities

- **npm 版本记录**：包名、版本号（1.1.1/1.1.2）、tarball SHA、registry 状态（E404/已占用/已发布）。
- **Release 附件**：zip 文件名、字节数、SHA256、tag 对象与 peeled commit。
- **engines 区间**：`engines.dsh` 上下界字符串、宿主实测版本（0.2.x/0.3.x）、拒载行为。
- **spec 目录**：`specs/001-1.1.2-deferred-items/`，含 lineage 头与 Decision 记录。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: npm 决策在 spec/验收单中可查，且与执行后 30 天内的 registry 状态一致（补发则 `npm view` 可得；不补发则记录 404）。
  - 判定方法：`阻断(network)` — 本地可查（spec/验收单文本与决策记录）；registry 部分需联网 `npm view`，当前环境 CF/登录不可控、无法执行。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位，路径以测试回执为准）。
- **SC-002**: 若补发 1.1.1，registry tarball 与 Release zip 逐文件比对为 50/50、0 内容差异（npm 自动包含项除外），SHA 可复算。
  - 判定方法：`可执行(部分)` — 本地可算 tarball ↔ zip 50/50（`dist\` 留档 262,578 B / `F1EE4D3F…`）；registry 侧需网络。当前读数：本地部分可复算；registry 部分阻断。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。
- **SC-003**: `engines.dsh` 决策落地后，0.3.x 宿主的安装结果（成功/拒载）与声明逐字一致，且可复现。
  - 判定方法：`阻断(env)` — 本机无 0.3.x 宿主（现 `0.2.2-rc.5`），无法验证 0.3.x 安装行为。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。
- **SC-004**: 1.1.1 的 tag 对象、Release 附件 digest、zip 字节数与 1.1.1 收口时记录逐项相等（0 漂移）。
  - 判定方法：`可执行` — 本地逐项比较（`git cat-file -p v1.1.1`、`rev-parse v1.1.1^{}`、`Get-FileHash`、`Get-Item`）；当前读数与 1.1.1 收口账（tag 对象 `d6c0a8e2…`→`266723f`、zip 295,595 B / `EB11FC51…`）一致。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。

## Assumptions

- npm 网页登录的 CF 挑战不可控（DEC-20261211-02）；未来补发依赖用户本机桌面浏览器建 token 或 `npm login --auth-type=legacy`，不索取凭据。
- `dsh-context-governance@1.1.1` 在 registry 仍为 E404 未被占用（2026-12-11 状态；执行前须复核）。
- 1.1.2 不含新功能（沿用 `REQ-20261210-01` R13 非目标）。
- 0.3.x 宿主当前不在本机验证环境（现宿主 `0.2.2-rc.5`），0.3.x 验证需用户提供环境或隔离安装。
- 两件挂账的最终选择属用户决策；spec 记录默认建议与判据，不替用户拍板。
