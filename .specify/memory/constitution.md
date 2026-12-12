# dsh-context-governance Constitution

> 本文件只写**不可协商**的东西。可协商的流程在 `analysis/dsh-021-turn-cursor/出包必跑清单-常驻.md`、
> `analysis/dsh-021-turn-cursor/项目管理逻辑-SpecKit整合-20261212.md` 与各技能里——**本文件不复制它们的细节，只锁原则**。

## Core Principles

### I. 单一意图源（flow-forward，不可协商）

每次需求变更**开新目录** `specs/NNN-<name>/`，已完成目录**永不就地修改**。
新目录必须在 `spec.md` 头部写明 **lineage**（取代哪个目录 / 哪个 tag / 基线 commit）。
`REQUIREMENTS.md` 等旧文档降为指针，不再承载当版意图。

依据：用户 2026-12-11 批；`DEC-20261211-*`。

### II. 判据先于表述（结论必须可机械重算）

每条 SC 必须带「**判定方法**（`可执行` / `可执行(部分)` / `阻断(<原因>)` / `不适用(已排除)`）+ **落地物路径**」。
凡称"已验证"，必须能指出**改坏哪一处会变红**；说不出就是**未定义**，放行结论不得写 PASS。
`BLOCKED` **不得**记成 `PASS`；"SC 已跑" ≠ "SC 成立"。

依据：用户 2026-12-12；`specs/001-1.1.2-deferred-items/spec.md` SC 段；出包清单 §8 SC 断言条。

### III. 冻结点不可变（产物与口径一起冻）

tag 打在门验过的 sha 上，打后 `<tag>^{commit}` **必须等于**门验的 sha。
**冻结期只许删 / 缩 / 纠错，不许新增表述。**
已发布版本的 Release 正文**不回头改**。

依据：`REQ-20261210-01` R9；1.1.1 收口账；项目管理逻辑 §4。

### IV. 不可逆动作归用户

删 tag / 建 tag / 发 Release / 推送 / 装工具 / 提权：由**用户亲手**或明确认可。
agent 不得绕过安全网，也不得自行提权。

依据：`A1`/`A4`/`C1`（`G:\DS-HARNESS\约束效力清单.md`）；用户 2026-12-11/12 当面令。

### V. 只写现状（不写未发生的预告）

对外文本不得出现"npm 已上架""支持 0.3.x"等**未发生断言**。
**已声明但未验证**的支持，必须逐字标注「**未在本机验证**」，且不得写成「已适配」。

依据：R9；用户 2026-12-12 定 `engines.dsh` 0.3.x 走 B 分支（放宽 + 三处逐字标注）。

## 发布与合规约束

- **单一分发渠道**：npm 为**永久非分发渠道**，只走 GitHub Release（用户 2026-12-12 定 C）。`dist\` 的 tarball 是**内部留档**，不是待发件；对外不得出现「npm 延后」「日后可补」等悬置句。
- **放行前三道，时点不同、对象不同，不可互替**：
  1. `verify-spec-NNN-*.mjs` —— 验**当前工作树 + `dist\` 产物**，在 tag **之前**；三态退出码 `0/1/2`（`1` 不得放行）。
  2. `gate <tag>` —— 验 **tag 树的静止快照**，在 tag **之后**（也可对 commit 预跑）；退出码必须 `0`。
  3. `gate-check-pass.ps1 -Tag <tag>` —— 通行证校验七判据，**建 Release 前**退出码必须 `0`。
- **放行清单六字段**（缺一不得写 PASS）：`gate` / `commit` / `tag` / `exit` / `script-sha256` / `log`。两个 hash 一律**复制不手抄**。
- **文件数一律以逐文件对树为准**，不按历史记。

> 判据细节的**单一源**是 `analysis/dsh-021-turn-cursor/出包必跑清单-常驻.md`；本文件只声明"必须跑、不可互替"。

## 工作流与质量门

- 阶段顺序与角色分工的**单一源**是 `analysis/dsh-021-turn-cursor/项目管理逻辑-SpecKit整合-20261212.md`（14 步）。本文件只锁三条不可协商的：
  1. `clarify` 的问题必须在 **M1（批次截点 / 进 plan 之前）** 关闭；未关闭项不得进 plan。
  2. `checklists/requirements.md` 的 `[x]` **只能由评审者打**，实现方无权改自己的检查单。
  3. `verify-spec` 与 `gate` **不得混成一道门**，也不得因为两个都绿就少跑一个。

## Specification Persistence (2026-12-11, user decision)

- Model: **flow-forward**. Each requirement change opens a new `specs/NNN-<name>/` directory; completed directories are never edited in place.
- Lineage is mandatory: every new directory states in its `spec.md` header which earlier directory (or tag) it supersedes.
- `specs/` is version-controlled — audit trail matters more than repository noise.
- `plan.md` and `tasks.md` are delivery artifacts inside their own directory; they are not co-equal sources of intent across versions.

## Clarification Closure (2026-12-12, user decision)

- 理由：我们不是实时在线评审，clarify 不可能靠"人坐在那里一次次回答"；因此用**里程碑**当关闭器，而不是等无人回应的会话。
- clarify 产生的问题必须在 **M1（批次截点 / 进入 plan 之前）**关闭；未关闭项一律不得进入 plan。
- 关闭 = 留下明确答案 + 依据时点；**答案中的产品决策只能来自用户**，模型只能给"默认 + 依据 + 待确认"，不得自行拍板。
- 未能在 M1 关闭的问题 → 记入下一版 backlog（显式列出），本版按"已知未决"放行，不得沉默带过。

## Governance

- 本文件**优先于**任何工作流文档、技能正文与临时约定。与之冲突时**不自行判谁赢**：停手、报用户裁定。
- **新增或修改原则**：须用户明确批准，并记 `DEC-*`；模型只能提议，不能自行写进本文件。
- 每条原则须可指回**一条真实条款或一次真实返工**；指不回去的条目按过度工程删除。
- 规则应标注**效力档**（A 机制级 / B 可审计级 / C 文本级，见 `G:\DS-HARNESS\约束效力清单.md`）；**C 档不得写成 A 档语气**。
- **本文件自身的改动也受 I 约束**：不就地改写已批定的原则原文，改则新增条目并注明取代关系。

**Version**: 1.0.0 | **Ratified**: 2026-12-12 | **Last Amended**: 2026-12-12
