# Implementation Plan: 1.1.2 挂账——npm 永久非分发（C）＋ `engines.dsh` 放宽到 0.3.x（B，标注未验证）

**Branch**: `001-1.1.2-deferred-items` | **Date**: 2026-12-12 | **Spec**: [spec.md](./spec.md)

**Input**: `specs/001-1.1.2-deferred-items/spec.md`（含 `### Session 2026-12-12（用户确认）` 与 FR-001…FR-007 / SC-001…SC-004）

## Summary

1.1.2 只落两件挂账，不加功能：

1. **npm = C**：永久只走 GitHub Release，npm 非分发渠道；`dist\` 的 1.1.1 tarball 降为内部留档；对外文本删除「延后/日后可补」类悬置句。
2. **`engines.dsh` = B**：区间放宽含 0.3.x，但**三处逐字标注「0.3.x 未在本机验证」**；不写「已适配」；0.3.x 真机验证另挂账，不进完成定义。

技术改动面刻意压到最小：`package.json` 一行 + `adapters.js` 一个声明常量/注释 + 一个测试断言 + 6 处对外陈述 + 两份新文档 + `verify-spec` 三条 SC 改判。**不动 `src/` 行为语义**（矩阵仍是"实测组合"，0.3.x 不进矩阵）。

## Technical Context

- **Language/Version**：Node ESM（`>=22.19.0`），无构建步骤；测试 `node --test "test/*.test.mjs"`（基线 **705/705**）。
- **宿主门槛**：DSH 读 `package.json` 的 `engines.dsh` 决定是否装载；插件运行时另有一套"实测矩阵" `DEFAULT_MATRIX.host`（`src/compress/adapters.js:32`），两者由测试 `C1` 强制单一真源。
- **运行时降级链**：`matrixStatus` 不在矩阵 → `host-version` 检查 `fail` → `host-version-out-of-matrix`（severity=error）→ `selectMode` = **observe-only**（只观测/审计，不干预）。这条链是 0.3.x "已声明但未验证"的运行时表达。
- **不可变产物**：tag `v1.1.1`（对象 `d6c0a8e2…` → commit `266723f`）与 zip 295,595 B / `EB11FC51…`、tgz 262,578 B / `F1EE4D3F…` 只读。
- **测试**：`tests/verify-spec-001-1.1.2.mjs` 现为 1.1.1 口径（SC-002 对账、SC-003 反逻辑），本版必须改判。

## Constitution Check

- **flow-forward**：本目录是 1.1.2 单一意图源；不修改 `REQUIREMENTS.md` 与 1.1.1 历史件。✅
- **Clarification Closure**：M1 已关闭——spec 的 `Session 2026-12-12（用户确认）` 已给出 npm=C、engines=B 的**用户裁定**；无未关闭问题进入 plan。✅
- **最小充分**：不引入新抽象；不把 0.3.x 加进"实测矩阵"；不为 0.3.x 写新适配器。✅

## Design

### D1 `engines.dsh` 的确切改动形态

现文（`packages/dsh-context-governance/package.json:52`）：

```
">=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0"
```

改为（**追加第三段，不改前两段**）：

```
">=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-0 <0.4.0-0"
```

- 下界 `>=0.3.0-0`：覆盖 `0.3.0-0`、`0.3.0-rc.*`、`0.3.0` 稳定版及 `0.3.x` 后续 patch。
- 上界 `<0.4.0-0`：挡住 `0.4.0-0`/`0.4.0-rc.*`/`0.4.0`，与既有 `<0.2.2-0`/`<0.3.0-0` 的写法同构，**不引入无上限段**。
- 只放宽 `package.json`（安装门槛）；**不改** `DEFAULT_MATRIX.host`。

### D2 单一真源怎么保持（关键设计点）

现状：`DEFAULT_MATRIX.host` 注释（`adapters.js:24-31`）要求它与 `engines.dsh` 的 `join(' || ')` **字面一致**，且测试 `C1`（`test/compress-adapters.test.mjs:115-122`）断言 `manifest.engines.dsh === DEFAULT_MATRIX.host.join(' || ')`、`host.length === 2`。

若直接把 0.3.x 加进 `DEFAULT_MATRIX.host`，等于把**未验证**组合混进"实测矩阵"，与 FR-005 的标注语义冲突；若只改 `package.json`，`C1` 立刻红。

采用**" declared ⊇ verified " 拆分**：

1. `src/compress/adapters.js` 新增导出常量（紧邻 `DEFAULT_MATRIX`）：
   ```js
   /** 已声明、未在本机验证的宿主线；不得并入 DEFAULT_MATRIX.host（后者只放实测组合）。 */
   export const DECLARED_UNVERIFIED_HOST = '>=0.3.0-0 <0.4.0-0';
   ```
2. `DEFAULT_MATRIX.host` 保持 2 条不动；把 `:24-31` 的注释改为「前两段与 `engines.dsh` 前两段字面一致；第三段来自 `DECLARED_UNVERIFIED_HOST`，**不是实测组合**」。
3. `C1` 改为：
   - `manifest.engines.dsh === [...DEFAULT_MATRIX.host, DECLARED_UNVERIFIED_HOST].join(' || ')`；
   - `DEFAULT_MATRIX.host.length === 2`（**不把 0.3.x 算进实测**）；
   - 保留 `satisfiesRange('0.2.2-rc.3', engines) === false`（引擎串含 `||`，不得喂 `satisfiesRange`）。
4. 新增断言（同文件或 `compress-selection` 测试）：`hostVersion='0.3.2'` 时 `host-version` 检查为 `fail`、`detectConflicts` 含 `host-version-out-of-matrix`、`selectMode` = `observe-only`。这把"未验证"钉成可复跑的运行时行为，而不是只靠文档。

### D3 运行时在 0.3.x 上是什么行为（不得写成"适配"）

- 装载：DSH 按 `engines.dsh` 放行（0.3.x 不再被拒载）。
- 治理层：`host-version-out-of-matrix`（error）→ `selectMode = observe-only`，`/cg status` 显示该 conflict；保护/回注不启用。
- 结论：**"能装、只观测、不承诺压缩治理"**——与「未在本机验证」一致。任何文档不得表述为"支持/适配 0.3.x 的压缩治理"。

### D4 三处逐字标注（SC-003 的唯一文本口径）

标注串固定为 **`0.3.x 未在本机验证`**（逐字，含全角/半角与中点）：

| # | 文件 | 现状 | 动作 |
|---|---|---|---|
| 1 | `specs/001-1.1.2-deferred-items/spec.md` | 已含（`Session 2026-12-12` 与 FR-005） | 不动 |
| 2 | `docs/1.1.2-发布说明-草稿.md` | **不存在** | 新建，含该串 |
| 3 | `TASKS/REQ-20261212-01-1.1.2-验收单.md` | **不存在** | 新建，含该串 |

（新文件名沿用 1.1.1 的 `docs/1.1.x-发布说明-草稿.md` 与 `TASKS/REQ-<日期>-<编号>-1.1.x-验收单.md` 形态；`REQ` 编号以需求侧最终单号为准，若不同只改路径不改内容。）

### D5 对外「0.3.0+ 拒载」陈述的同步（FR-006，6 处）

放宽后以下断言变成假，必须同批改（改为"0.3.x 已声明、未在本机验证；运行时 observe-only 降级"）：

| 文件 | 行 | 现文要点 |
|---|---|---|
| `README.md` | 23 | 「0.3.0+ 拒载」 |
| `README.md` | 127 | 证据行「双区间 / 0.3.0+ 拒载」 |
| `packages/dsh-context-governance/README.md` | 8 | 「0.3.0+ 仍拒载」+「与 `DEFAULT_MATRIX.host` 字面一致」 |
| `packages/dsh-context-governance/README.md` | 262 | 证据行「双区间、0.3.0+ 拒载」 |
| `docs/兼容矩阵-1.0.md` | 11 | 适用范围表「0.3.0+ …仍拒载」 |
| `docs/兼容矩阵-1.0.md` | 91 | 证据行「0.3.0+ 拒载」 |

`docs/1.1.0-发布说明-草稿.md:15`、`REQUIREMENTS.md`、`TASKS/…1.1.0…` 属历史/旧单一源，**不改**（FR-006 只改 1.1.2 对外件；`REQUIREMENTS.md` 明确不动）。

### D6 SC 的机器验（`tests/verify-spec-001-1.1.2.mjs` 改判）

保持三态退出码（0=PASS / 1=FAIL / 2=BLOCKED），改四条判定：

- **SC-001（C）**：去「补发 1.1.1 / 50/50」断言；改为断言 spec/发布说明/验收单含「非分发渠道 / 不发布 npm」记录；registry `npm view` 保持 `BLOCKED(network)`。无 PASS 伪装。
- **SC-002**：改为 **`NOT_APPLICABLE (C 决策，A 分支已排除)`**；不计入 PASS/FAIL/BLOCKED，不触发 exit≠0。
- **SC-003（B）**：本地全机器验，`PASS/FAIL` 二态：
  1. `HEAD:package.json` 的 `engines.dsh` 含 `>=0.3.0-0 <0.4.0-0`（且前两段字面未变）；
  2. `0.3.x 未在本机验证` 在 D4 三处**逐字**命中（`readFileSync` + 字面 `includes`，不用宽正则）；
  3. 三处均**不含**「已适配 0.3.x」类断言（负向 grep）。
- **SC-004（不可变）**：保持现逻辑（tag 对象/peeled/zip/tgz 字节+SHA），期望值不改。

### D7 版本与发布口径

- `package.json` `version` 1.1.1 → **1.1.2**（发布动作，需用户批准；`PLUGIN_VERSION` 运行时读取，无第二处硬编码）。
- npm：**不发布**。registry 无包，`latest` 不适用——发布说明写「registry 无包，`latest` 不适用；npm 非分发渠道」，不写 dist-tag 动作。
- tag/Release/附件：1.1.2 的 tag 由审核在验证后的 HEAD 打；**1.1.1 的 tag 与附件零改动**。

### D8 不可变约束如何保证

1. 所有改动只落 `main` 工作区与 `1.1.2` 的 tag **之前**；不 `push --force`、不改写历史、不重打 1.1.1 tag。
2. `verify-spec` 的 SC-004 在任何时点都钉住 1.1.1 的 tag 对象/peeled/zip/tgz；跑红即停。
3. 1.1.1 的 `dist\` 两件只读；1.1.2 产物另起文件名（`dsh-context-governance-1.1.2.zip/.tgz`）。

## Project Structure

### Documentation (this feature)

```text
specs/001-1.1.2-deferred-items/
├── spec.md            # 既有，不改（M1 已关闭）
├── plan.md            # 本文件
├── tasks.md           # 任务清单
├── checklists/requirements.md
└── notes/tooling-order.md
```

### Source / docs touched (implementation phase)

```text
packages/dsh-context-governance/package.json        # engines 第三段 + version 1.1.2
packages/dsh-context-governance/src/compress/adapters.js  # DECLARED_UNVERIFIED_HOST + 注释
packages/dsh-context-governance/test/compress-adapters.test.mjs  # C1 改判 + 0.3.x→observe-only
README.md                                           # :23/:127
packages/dsh-context-governance/README.md           # :8/:262
docs/兼容矩阵-1.0.md                                 # :11/:91
docs/1.1.2-发布说明-草稿.md                          # 新建
TASKS/REQ-20261212-01-1.1.2-验收单.md               # 新建
tests/verify-spec-001-1.1.2.mjs                     # SC-001/002/003 改判
```

## Risks & 最可能返工的一条

- **最可能返工：`C1` "单一真源" 断言**。它现在要求 `engines.dsh` 与"实测矩阵"**字面相等**；本版刻意把"声明"与"实测"拆开（declared ⊇ verified），任何评委都可能认为这是"削弱单一真源"。返工形态是：要么改回把 0.3.x 并入矩阵（我们不接受，会把未验证冒充实测），要么把 `DECLARED_UNVERIFIED_HOST` 换成 `package.json` 里的注释锚（更脆）。**建议先与审核/需求对齐"矩阵=实测证据、engines=声明"的语义再动手**。
- 次风险：0.3.x 的 **observe-only** 降级是否被接受为"未验证"的正确表达（有人会期待 full）。需在验收单写明判据，避免发布会后被判"装了但功能没了"。
- 低风险：6 处对外陈述漏改（用 grep 兜底：`0.3.0+`/`拒载` 残留 0）。
