# Tasks: 1.1.2 挂账——npm 永久非分发（C）＋ `engines.dsh` 放宽到 0.3.x（B）

**Input**: [plan.md](./plan.md) + [spec.md](./spec.md)

**Prerequisites**: `plan.md`（本目录）、`spec.md`（M1 已关闭：npm=C、engines=B 用户已裁）

**Tests**: 本版无新功能；测试任务只有两类——①改既有 `C1` 单一真源断言并加 0.3.x→observe-only 断言；②改 `verify-spec` 的 SC 判据。均为 spec 明确要求的判据，不是"顺手加测试"。

**Format**: `[ID] [P?] [Story] 描述`；`[P]`＝不同文件、可并行；每条尾部标 `→ FR/SC`。

**FR-002 / FR-003：不适用**（用户 2026-12-12 否决 A/B 补发分支）——无实现任务，留档于 spec 与 SC-002 的 `NOT_APPLICABLE` 判定。

---

## Phase 1: Setup

- [ ] **T001** 冻结 1.1.1 不可变基线：记录 `git cat-file -p v1.1.1` 对象、`rev-parse v1.1.1^{}`（`266723f`）、zip 295,595 B / `EB11FC51…`、tgz 262,578 B / `F1EE4D3F…`，写入验收单「不可变基线」栏并确认 `verify-spec` 的 SC-004 期望值不改。→ FR-004 / SC-004（无依赖）

## Phase 2: Foundational（阻塞全部实现）

- [ ] **T002** `packages/dsh-context-governance/package.json`：`engines.dsh` 末尾追加 ` || >=0.3.0-0 <0.4.0-0`（前两段字面不动）→ FR-005（无依赖）
- [ ] **T003** `packages/dsh-context-governance/src/compress/adapters.js`：新增导出 `DECLARED_UNVERIFIED_HOST = '>=0.3.0-0 <0.4.0-0'`，改 `:24-31` 注释为「前两段=实测矩阵；第三段=未验证声明，不进 `DEFAULT_MATRIX.host`」；矩阵保持 2 条 → FR-005（依赖 T002）
- [ ] **T004** `packages/dsh-context-governance/test/compress-adapters.test.mjs`：`C1` 改为 `engines === [...DEFAULT_MATRIX.host, DECLARED_UNVERIFIED_HOST].join(' || ')` 且 `host.length === 2`；新增断言：`hostVersion='0.3.2'` → `host-version` 检查 `fail` → `detectConflicts` 含 `host-version-out-of-matrix` → `selectMode` = `observe-only`。→ FR-005 / SC-003（依赖 T003）
- [ ] **T005** [P] 6 处对外「0.3.0+ 拒载」改口径（`README.md:23/:127`、包 `README.md:8/:262`、`docs/兼容矩阵-1.0.md:11/:91`）：改为「0.3.x 已声明、未在本机验证；运行时 observe-only 降级」；包 `README:8` 的「与 `DEFAULT_MATRIX.host` 字面一致」改为「前两段与实测矩阵一致，第三段为未验证声明」。→ FR-006 / SC-003（依赖 T002，可与 T004 并行）

## Phase 3: User Story 1 — npm = C（P1）

- [ ] **T006** [P] 新建 `docs/1.1.2-发布说明-草稿.md`：写 npm **C**（非分发渠道、无「延后/日后可补」悬置句）、`0.3.x 未在本机验证` 逐字、版本 1.1.2、`latest` 不适用。→ FR-001 / FR-006 / SC-001（无依赖；引用 T002 后区间）
- [ ] **T007** [P] 新建 `TASKS/REQ-20261212-01-1.1.2-验收单.md`：npm C 判据、`0.3.x 未在本机验证` 逐字、不可变基线栏（T001 读数）、发布动作须用户批准。→ FR-001 / FR-005 / FR-007（无依赖；`REQ` 单号以需求侧终稿为准）

## Phase 4: User Story 2 — engines = B（P2）

- [ ] **T008** [P] 登记 0.3.x 真机验证为**独立挂账**（写明「不属 1.1.2 完成定义」、需要 0.3.x 宿主/隔离 profile）：落 spec 的 Assumptions 旁注或 `DECISIONS.md` 新条目，二选一，不改 spec 既有 FR/SC。→ FR-005（无依赖）

## Phase 5: User Story 3 — 发布记录口径（P3）

- [ ] **T009** `tests/verify-spec-001-1.1.2.mjs` 改判：SC-001 去补发分支、只判 C 决策记录 + registry `BLOCKED(network)`；SC-002 输出 `NOT_APPLICABLE (C)`（不计 PASS/FAIL/BLOCKED、不触发非 0）；SC-003 改「区间含 `>=0.3.0-0 <0.4.0-0` + 三处逐字 `0.3.x 未在本机验证` + 无『已适配 0.3.x』」；SC-004 不动。→ FR-001 / FR-005 / SC-001 / SC-002 / SC-003（依赖 T002、T006、T007）
- [ ] **T010** 版本与发布口径：`package.json` `version` → `1.1.2`（`PLUGIN_VERSION` 运行时读取，无第二处硬编码）；发布说明标题同步；验收单记「npm 不发布 → `latest` 不适用」。**此任务属发布动作，须用户单独批准后才执行。** → FR-006 / FR-007（依赖 T006）
- [ ] **T011** 时点纪律：tag **前**跑 `node tests/verify-spec-001-1.1.2.mjs` 并记录三态退出码（允许 `2` 仅当只因 `BLOCKED(network)`；`1` 即停）；tag **前**跑全量门 `node --test "test/*.test.mjs"`（705+ 全绿）；tag **后**在 tag 点复跑门并记录 commit。→ FR-004 / FR-007 / SC-004（依赖 T009、T010）

## Phase 6: Polish

- [ ] **T012** 一致性复核（机器 grep，残留 0 才算过）：`0.3.0+ 拒载`、`npm 延后`、`日后可补`、`已适配 0.3.x`；三处 `0.3.x 未在本机验证` 逐字在册；改过的文档索引计数不变（若动索引表）；1.1.1 zip/tgz 哈希仍等于 SC-004 期望值。→ FR-006 / SC-001 / SC-003 / SC-004（依赖 T005、T009、T011）

---

## Dependencies & Execution Order

```text
T001 ─────────────────────────────────────────────┐
T002 ──> T003 ──> T004                             │
   └──> T005 [P]                                   │
T006 [P] ─┐                                        │
T007 [P] ─┼──> T009 ──> T011 ──> T012 <────────────┘
T008 [P] ─┘         T010 ──> T011
```

- **Phase 1/2 必须先完成**（T001–T005）：包内与对外陈述是后续判据的输入。
- **T005 / T006 / T007 / T008 可并行**（不同文件）。
- **T009 依赖 T002/T006/T007**：脚本要读新区间与三处标注。
- **T010 是发布动作**，只在用户批准后执行；T011 的 tag 前置检查依赖 T009（T010 若未批则不跑 tag）。
- **并行上限**：同时最多 3 路（T005/T006/T007 或 T006/T007/T008）。

## Implementation Strategy

1. **MVP（US1+US2 的可判部分）**：T001→T002→T003→T004，先让包内与 `0.3.x→observe-only` 断言成立；再 T005 清对外旧断言。
2. **口径闭合**：T006/T007 建两份新文档，T009 让 `verify-spec` 按 C/B 判，T011 跑门。
3. **收口**：T010（用户批后）+ T012 一致性复核；随后才谈 tag/Release（均须用户批准）。

## Notes

- 本清单**不含**任何"实现代码"动作的执行；`tasks.md` 只定义未来实现阶段的步骤。
- 本清单**不授权** commit / push / tag / Release / npm publish；这些动作逐项需用户批准（FR-007）。
- 若 `verify-spec` 因 registry 不可达只得 `2`，记录 `BLOCKED(network)` 即可，**不得改写为 PASS**。
