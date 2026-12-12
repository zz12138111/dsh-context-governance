# Feature Specification: 1.1.2 挂账——npm 补发决策与 `engines.dsh` 0.3.x 区间

**Feature Branch**: `001-1.1.2-deferred-items`

**Created**: 2026-12-12

**Status**: Paused（2026-12-12 用户令：等 DSH 宿主升到 0.3.x 再恢复；届时 0.3.x 从“已声明未验证”转为可实测，T010 版本号与出包链另批）

**Input**: 00 派单（2026-12-12）：用 1.1.2 的两件挂账开规格——①npm 是否补发；②`engines.dsh` 0.3.x 区间另开。

> **Lineage（flow-forward，用户 2026-12-11 批）**：取代/续接 `REQ-20261210-01`（1.1.1，已发布）；基线 tag `v1.1.1`→commit `266723f`，产物 zip 295,595 B / SHA256 `EB11FC51…`。本目录 `specs/001-1.1.2-deferred-items/` 是 1.1.2 的**单一意图源**；旧 spec 目录（无）与 `REQUIREMENTS.md` 的既有条目**不修改**，只作跨版指针。

## Clarifications

### Session 2026-12-12

- Q: 1.1.2 的 npm 默认路径是否采用“补发 1.1.1 现有 tarball、不改 tag”？ → A: 是（默认 A；最终由用户 plan 前确认）。依据：`DEC-20261211-02`“以后要补可直接 publish，无需改 tag”；1.1.1 版本 E404 未占用，tarball 262,578 B / `F1EE4D3F…` 在 `dist\` 留档。
- Q: 0.3.x 的 `engines` 区间是否先保持拒载、待隔离验证通过后再扩？ → A: 是（保守默认；扩区间为验证通过后的可选分支）。依据：`REQ-20261210-01` R13“0.3.x 适配另开 1.1.2”；当前宿主 `0.2.2-rc.5`，0.3.x 不在验证环境。
- Q: 1.1.2 的决策与意图记录是否以本 spec 目录为单一源？ → A: 是。`specs/001-1.1.2-deferred-items/` 为单一意图源；`REQUIREMENTS.md` 旧条目不动（只作指针）；决策另记 `DECISIONS.md`/`DEC-*`。依据：constitution“flow-forward，新目录写 lineage”+ 00 派单。
- Q: 1.1.1 的 tag/Release/附件是否零改动？ → A: 是。tag `v1.1.1` 对象 `d6c0a8e2…`→commit `266723f`、zip 295,595 B / `EB11FC51…` 不可变；文档更正只进 main（先例 `4e33f56`）。依据：`DEC-20261211-02`/`-03` 与 1.1.1 收口账。
- Q: 补发时 tarball 与 Release zip 是否沿用 50/50 对账口径？ → A: 是。50/50，差异仅 npm 自动包含项与打包器元数据；沿用 1.1.1 硬线④口径（R7/验收单）。

### Session 2026-12-12（用户确认）

用户 2026-12-12 10:0x 直接裁定，以下为最终决策；逐条保留原「默认 + 依据」作为决策轨迹：

- 原 Q1（npm 默认路径 A：补发 1.1.1、依据 `DEC-20261211-02`）→ **用户 2026-12-12 定：C——npm 永久非分发渠道，只走 GitHub Release；A（补发 1.1.1）与 B（随 1.1.2 首发）均被用户否决。** registry 保持未占用/不发布；`dist\` 的 tarball 降为内部留档（不是待发件）；对外文本不得再出现「npm 延后」「日后可补」等悬置句。
- 原 Q2（0.3.x 保守：未验证不扩）→ **用户 2026-12-12 定：B——放宽区间、按 `FR-005` 第三分支「扩声明但标注未验证」。** 用户当面接受「声明支持但本机未验证」的风险（原判据曾标此分支「不推荐」）；0.3.x 真机验证为独立挂账，不进 1.1.2 完成定义。执行须三处逐字标注「0.3.x 未在本机验证」。
- 原 Q3–Q5（记录源 / 1.1.1 不可变 / 50/50 对账口径）继续适用，不变。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - npm 分发口径：C=永久非分发渠道（Priority: P1）

1.1.1 已发 GitHub Release、npm 未发；用户 2026-12-12 定 **C：npm 永久非分发渠道**，只走 Release。原「补发 1.1.1（A）」「随 1.1.2 首发（B）」两分支**已被用户否决**，各留一句作为排除轨迹；`dist\` 的 tarball 降为内部留档。

**Why this priority**: 这是两件挂账中唯一涉及“已发布产物再分发”的决策；现已定 C，对外口径应一次收口，不再保留“npm 未发/延后再议”的悬置说明。

**Independent Test**: 决策记录可查（本 spec + 验收单）：registry `dsh-context-governance@1.1.1` 保持 E404/未占用，记录即可；无“补发/首发”执行项。

**Acceptance Scenarios**:

1. **Given** 用户已定 C（否决 A/B），**When** 1.1.2 收口，**Then** spec 与验收单记录“npm 永久非分发渠道”，registry 保持 E404，`dist\` tarball 标注为内部留档。
2. **Given** 排除轨迹保留，**When** 读者查 A/B 分支，**Then** 能读到“用户 2026-12-12 否决”及原判据留档（不进入 1.1.2 验收）。

---

### User Story 2 - `engines.dsh` 对 0.3.x：B=放宽区间 + 标注未验证（Priority: P2）

用户把 DSH 升级到 0.3.x 时，插件原被 `engines.dsh` 拒载（上界 `<0.3.0-0`）。用户 2026-12-12 定 **B：放宽区间、按「扩声明但标注未验证」**；原「验证通过后扩」「保持拒载」两分支不再作为本轮路径。0.3.x 真机验证为**独立挂账，不属 1.1.2 完成定义**。

**Why this priority**: 直接影响用户升级 DSH 后插件能否装载；用户已接受“声明支持但本机未验证”的风险，故本轮只收声明与标注，验证后置。

**Independent Test**: `package.json` 的 `engines.dsh` 区间含 0.3.x；spec/发布说明/验收单三处逐字标注「0.3.x 未在本机验证」；不要求 0.3.x 运行行为验证。

**Acceptance Scenarios**:

1. **Given** 用户已定 B，**When** 1.1.2 收口，**Then** `engines.dsh` 上界放宽含 0.3.x，且三处逐字标注「0.3.x 未在本机验证」，无「已适配」表述。
2. **Given** 0.3.x 宿主仍未验证，**When** 检查完成定义，**Then** 真机验证列为独立挂账，不阻塞 1.1.2 收口。

---

### User Story 3 - 发布记录口径一致（Priority: P3）

两件挂账决策后，对外文本（Release 说明、README、Runbook）与 spec/验收单只写现状，不出现“预告未发生”的 npm/0.3.x 断言。

**Why this priority**: R9 既有约束；本版两件决策都会改变对外口径，须一次性对齐，避免 1.1.1 期间反复补笔。

**Independent Test**: 8 份对外件中 npm/0.3.x 相关陈述可打开命中；无“已上架”“已适配”类未发生断言。

**Acceptance Scenarios**:

1. **Given** 决策为“npm 不发布”，**When** 检查对外件，**Then** 无“npm 已发布”断言，均写“以 registry 为准/非分发渠道”。
2. **Given** 决策为“保持 0.3.x 拒载”，**When** 检查兼容矩阵/README，**Then** 写“0.3.x 未适配、装不上”，无“支持 0.3.x”断言。

### Edge Cases

- npm 分发已永久排除（C，用户 2026-12-12）：不发布时边界 = registry 保持 E404/未占用；对外文本不得出现「延后」「日后可补」等悬置句。
- 排除轨迹（A/B）：原「补发 1.1.1」「随 1.1.2 首发」两分支已由用户否决，仅留档、不展开。
- 0.3.x 宿主行为与 0.2.x 不兼容（如 `compaction/*` 契约变更）：本轮只放宽声明并标注未验证；真机验证为独立挂账，若发现破坏再回收区间。
- 决策可被用户改判（C/B 若变）：spec 的 Session 记录最终选择与日期；改判须新 Session、不改历史轨迹。

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: 1.1.2 的 npm 分发决策已定为 **C=永久只走 GitHub Release，npm 非分发渠道**（用户 2026-12-12 定）。须记录依据与「后续版本同样不发布」的口径；registry 保持未占用、不发布；`dist\` 的 tarball 降为内部留档（不是待发件）；对外文本不得出现「npm 延后」「日后可补」等悬置句。
- **FR-002**: **已排除（用户 2026-12-12 否决 A 分支）**；原判据留档、不进入 1.1.2 验收：若未来改主意补发 1.1.1，registry tarball 须与已公开 Release zip 逐文件一致（50/50，差异仅 npm 自动包含项与打包器元数据），`name`+`version` 为 `dsh-context-governance@1.1.1`，无 `private`，且不得改动 tag `v1.1.1` 或 Release 附件。
- **FR-003**: **已排除（用户 2026-12-12 否决 B 分支）**；原判据留档、不进入 1.1.2 验收：若未来改主意改发布 npm，`package.json` 版本递增、`latest` 指向新版本、tarball 与 Release 附件对账通过；1.1.1 的 registry 状态须记录。
- **FR-004**: 已公开的 tag `v1.1.1`（对象 → commit `266723f`）与 Release 附件（zip 295,595 B / `EB11FC51…`）在本版任何操作中零改动（不可变）。
- **FR-005**: `engines.dsh` 的 0.3.x 决策已定为 **B=放宽区间、按「扩声明但标注未验证」**（用户 2026-12-12 定；原判据曾标此分支「不推荐」，用户当面接受「声明支持但本机未验证」的风险）。执行要求：`package.json` 上界放宽含 0.3.x；`spec.md`、发布说明、验收单**三处逐字**写「0.3.x 未在本机验证」；**不得**写「已适配」；0.3.x 真机验证为独立挂账，不进 1.1.2 完成定义。
- **FR-006**: 1.1.2 的对外文本只写现状（R9）：不得出现“npm 已上架”“支持 0.3.x”等未发生断言；`REQUIREMENTS.md` 既有条目不改，spec 目录为 1.1.2 单一源。
- **FR-007**: npm 发布与 `engines` 变更属本机/发布动作，必须经用户单独批准后执行；spec 只定义判据，不授权执行。

### Key Entities

- **npm 版本记录**：包名、版本号（1.1.1/1.1.2）、tarball SHA、registry 状态（E404/已占用/已发布）。
- **Release 附件**：zip 文件名、字节数、SHA256、tag 对象与 peeled commit。
- **engines 区间**：`engines.dsh` 上下界字符串、宿主实测版本（0.2.x/0.3.x）、拒载行为。
- **spec 目录**：`specs/001-1.1.2-deferred-items/`，含 lineage 头与 Decision 记录。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: npm 决策为 **C（不发布，永久非分发渠道）** → registry 保持 E404/未占用，记录即可；无「补发」分支验收。
  - 判定方法：`阻断(network)` — 本地可查决策记录（spec/验收单）；registry E404 状态需联网 `npm view` 确认，当前 CF/登录不可控。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位，路径以测试回执为准）。
- **SC-002**: **已排除（C 决策）**：原补发对账判据不进入 1.1.2 验收，仅留档为未来改主意的参考。
  - 判定方法：`不适用（已排除）` — 无执行项；留档于本 spec 与 `DEC-20261212-*`（待记）。
- **SC-003**: `engines.dsh` 声明含 0.3.x，**且**「0.3.x 未在本机验证」标注在 spec、发布说明、验收单三处逐字存在（可机器验：区间字符串 + 标注 grep）；不验证 0.3.x 运行行为。
  - 判定方法：`可执行` — 检查 `package.json` 的 `engines.dsh` 区间含 0.3.x，并在三处 grep「0.3.x 未在本机验证」；当前 spec 已标注，`package.json`/发布说明/验收单待改（未完成即判未过）。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。
- **SC-004**: 1.1.1 的 tag 对象、Release 附件 digest、zip 字节数与 1.1.1 收口时记录逐项相等（0 漂移）。
  - 判定方法：`可执行` — 本地逐项比较（`git cat-file -p v1.1.1`、`rev-parse v1.1.1^{}`、`Get-FileHash`、`Get-Item`）；当前读数与 1.1.1 收口账（tag 对象 `d6c0a8e2…`→`266723f`、zip 295,595 B / `EB11FC51…`）一致。落地物：`tests\verify-spec-001-1.1.2.mjs`（占位）。

## Assumptions

- npm 分发已永久排除（C，用户 2026-12-12）；不再保留补发前提，`dist\` tarball 仅作内部留档。
- `dsh-context-governance@1.1.1` 在 registry 仍为 E404 未被占用（2026-12-11 状态；执行前须复核）。
- 1.1.2 不含新功能（沿用 `REQ-20261210-01` R13 非目标）。
- 0.3.x 宿主当前不在本机验证环境（现宿主 `0.2.2-rc.5`），0.3.x 验证需用户提供环境或隔离安装。
- 两件挂账均有结论：npm 分发已永久排除（C）；0.3.x 未验证已按用户决定（B）标注。
