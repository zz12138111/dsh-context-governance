# Feature Specification: [FEATURE NAME]

**Feature Branch**: `[###-feature-name]`

**Created**: [DATE]

**Status**: Draft

**Input**: User description: "$ARGUMENTS"

> **Lineage（flow-forward，必填）**：取代/续接 `<REQ-YYYYMMDD-NN / 上一个 specs/NNN-*>`（`<版本>`，`<状态>`）；
> 基线 tag `vX.Y.Z` → commit `<7位>`，产物 `<文件名>` `<字节数>` B / SHA256 `<前8位>…`。
> 本目录 `specs/NNN-<name>/` 是 `<版本>` 的**单一意图源**；旧 spec 目录与 `REQUIREMENTS.md` 的既有条目**不修改**，只作跨版指针。

## Clarifications

<!--
  ACTION REQUIRED: 每个歧义写成 Q / A / 依据（三步，缺一不算关闭）。
  规则：
  1. A 只能是「默认 + 依据 + 待确认」——产品决策只能由用户拍，模型不得自行拍板。
  2. M1（批次截点 / 进入 plan 之前）必须关闭；未关闭项一律不进 plan，
     记入下一版 backlog 并显式标「已知未决」，不得沉默带过。
  3. 被用户否决的分支**不删**：标「已排除」+ 一句原判据，留作决策轨迹。
-->

### Session [DATE]

- Q: [问题原文] → A: [默认选项]（默认；最终由用户 plan 前确认）。
  依据：[DEC-YYYYMMDD-NN / REQ-... R<n> / 当前读数 <数字>]。

### Session [DATE]（用户确认）

用户 [DATE] 直接裁定，以下为最终决策；逐条保留原「默认 + 依据」作为决策轨迹：

- 原 Q1（[默认选项]）→ **用户 [DATE] 定：[X]——[一句话说明]**。[被否决的 A/B：标「已排除」+ 原判据，不删。]

## User Scenarios & Testing *(mandatory)*

<!--
  IMPORTANT: User stories should be PRIORITIZED as user journeys ordered by importance.
  Each user story/journey must be INDEPENDENTLY TESTABLE - meaning if you implement just ONE of them,
  you should still have a viable MVP (Minimum Viable Product) that delivers value.

  Assign priorities (P1, P2, P3, etc.) to each story, where P1 is the most critical.
  Think of each story as a standalone slice of functionality that can be:
  - Developed independently
  - Tested independently
  - Deployed independently
  - Demonstrated to users independently
-->

### User Story 1 - [Brief Title] (Priority: P1)

[Describe this user journey in plain language]

**Why this priority**: [Explain the value and why it has this priority level]

**Independent Test**: [Describe how this can be tested independently - e.g., "Can be fully tested by [specific action] and delivers [specific value]"]

**Acceptance Scenarios**:

1. **Given** [initial state], **When** [action], **Then** [expected outcome]
2. **Given** [initial state], **When** [action], **Then** [expected outcome]

---

### User Story 2 - [Brief Title] (Priority: P2)

[Describe this user journey in plain language]

**Why this priority**: [Explain the value and why it has this priority level]

**Independent Test**: [Describe how this can be tested independently]

**Acceptance Scenarios**:

1. **Given** [initial state], **When** [action], **Then** [expected outcome]

---

### User Story 3 - [Brief Title] (Priority: P3)

[Describe this user journey in plain language]

**Why this priority**: [Explain the value and why it has this priority level]

**Independent Test**: [Describe how this can be tested independently]

**Acceptance Scenarios**:

1. **Given** [initial state], **When** [action], **Then** [expected outcome]

---

[Add more user stories as needed, each with an assigned priority]

### Edge Cases

<!--
  ACTION REQUIRED: The content in this section represents placeholders.
  Fill them out with the right edge cases.
-->

- What happens when [boundary condition]?
- How does system handle [error scenario]?

## Requirements *(mandatory)*

<!--
  ACTION REQUIRED: The content in this section represents placeholders.
  Fill them out with the right functional requirements.
-->

### Functional Requirements

- **FR-001**: System MUST [specific capability, e.g., "allow users to create accounts"]
- **FR-002**: System MUST [specific capability, e.g., "validate email addresses"]
- **FR-003**: Users MUST be able to [key interaction, e.g., "reset their password"]
- **FR-004**: System MUST [data requirement, e.g., "persist user preferences"]
- **FR-005**: System MUST [behavior, e.g., "log all security events"]

*Example of marking unclear requirements:*

- **FR-006**: System MUST authenticate users via [NEEDS CLARIFICATION: auth method not specified - email/password, SSO, OAuth?]
- **FR-007**: System MUST retain user data for [NEEDS CLARIFICATION: retention period not specified]

*Example of marking excluded branches（被用户否决的分支不删，留作决策轨迹）:*

- **FR-0NN**: **已排除（用户 [DATE] 否决 <X> 分支）**；原判据留档、不进入本版验收：[原判据原文，逐字保留]。

### Key Entities *(include if feature involves data)*

- **[Entity 1]**: [What it represents, key attributes without implementation]
- **[Entity 2]**: [What it represents, relationships to other entities]

## Success Criteria *(mandatory)*

<!--
  ACTION REQUIRED: Define measurable success criteria.
  These must be technology-agnostic and measurable.
-->

### Measurable Outcomes

<!--
  ACTION REQUIRED: 每条 SC 必须带「判定方法 + 落地物路径」，缺一视为「未定义」，放行结论不得写 PASS。
  判定方法只许这四个取值（不许"看情况"）：
    `可执行`        —— 改坏实现必红，能机械判
    `可执行(部分)`  —— 本地能验一半，另一半靠外部
    `阻断(<原因>)` —— 需要外部环境/网络，本版跑不了（原因逐条写：network / env / …）
    `不适用(已排除)` —— 决策已排除，无执行项
  纪律：
  1. 不得把 `阻断` 记成 `PASS`——它是"这条断言本版没跑成"，不是"这条断言成立"。
  2. 至少一条 SC 要是「改 1 字节必红」的；一条都没有，这版基本判不动。
  3. 落地物通常是 `tests/verify-spec-NNN-*.mjs`（三态退出码 0/1/2）。
-->

- **SC-001**: [Measurable metric, e.g., "Users can complete account creation in under 2 minutes"]
  - 判定方法：`可执行` — [用什么命令/读哪个字段判定；当前读数]。落地物：[路径]
- **SC-002**: [Measurable metric, e.g., "System handles 1000 concurrent users without degradation"]
  - 判定方法：`可执行(部分)` — [本地哪半段可验；另一半靠什么]。落地物：[路径]
- **SC-003**: [User satisfaction metric, e.g., "90% of users successfully complete primary task on first attempt"]
  - 判定方法：`阻断(<原因>)` — [需要什么环境才能转成可执行]。落地物：[路径]
- **SC-004**: [Business metric, e.g., "Reduce support tickets related to [X] by 50%"]
  - 判定方法：`不适用(已排除)` — [为什么无执行项；留档在哪]

## Assumptions

<!--
  ACTION REQUIRED: The content in this section represents placeholders.
  Fill them out with the right assumptions based on reasonable defaults
  chosen when the feature description did not specify certain details.
-->

- [Assumption about target users, e.g., "Users have stable internet connectivity"]
- [Assumption about scope boundaries, e.g., "Mobile support is out of scope for v1"]
- [Assumption about data/environment, e.g., "Existing authentication system will be reused"]
- [Dependency on existing system/service, e.g., "Requires access to the existing user profile API"]
