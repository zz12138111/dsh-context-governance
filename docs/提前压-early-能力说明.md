# 提前压（`early`）能力说明

> 本文是 `early` 通道的正式能力口径（判据语言，带代码锚点）。面向「想知道它什么时候动手、依赖什么、失败会看到什么码」的读者。
> 生效范围：1.1.x。**默认关**，需显式开启。

## 1. 一句话

在**每轮对话结束之后**、窗口还没到宿主原生压缩点之前，如果压力已过本插件的阈值，就主动压一次，把「等宿主被动压」变成「安全时机主动压」；压完就收手，不干预宿主兜底。

## 2. 触发时机

### 2.1 判定入口

- **主路径**：`turn/end` 事件后，按根串行调用 `check(session)`（`src/compress/root-guards.js:247`、`:269-275`）。
- **辅路径**：定时检查（`src/compress/early-wiring.js:521-526`）；`armed=false` 时**不排定时器**，无服务/审计副作用。
- 判定本身是纯函数 `decideEarly()`（`src/compress/early-gate.js:48-81`），只判断、不触发。

### 2.2 判定顺序（先便宜后昂贵、先硬条件后压力）

| # | 判据 | 不满足时的 skip 码 |
|---|---|---|
| 1 | policy `compact.early` 允许 | `disabled`（profile `research` 恒为关） |
| 2 | `armed=true` | `not-armed`（默认就是这个） |
| 3 | `turn` 已结束 | `turn-in-progress` |
| 4 | agent 已 idle | `not-idle` |
| 5 | 当前无进行中的压缩周期 | `compaction-in-progress` |
| 6 | 能取到 agent 句柄 | `no-agent` |
| 7 | 能取到 preset 压缩引擎 | `no-engine` |
| 8 | 冷却期已过 | `cooldown` |
| 9 | 增量达到门槛 | `min-delta` |
| 10 | 压力 `effective` 与阈值 `at` 均为有限数 | `unknown-pressure` |
| 11 | `effective >= at` | `below-threshold` |
| 12 | `effective < native − 0.02`（不抢宿主） | `near-native` |
| — | 全过 | → `force`（reason=`forced`） |

阈值 `at` 即 `compact.at`，默认 **0.60**（可调 0.20 ~ `native−0.02`）；第 12 条是「接近宿主原生点时让位」，宁可不压，也不与宿主抢。

### 2.3 动手前的最后一道门

`force` 之后、调用 `compactNow` 之前，必须先做 **preProtect 预写保护 journal**（`early-wiring.js:367-385`）；`preProtect.ok !== true` 时**不调用** `compactNow`（门禁 7：宁可这次不压，也不能压了没保护）。

## 3. 前置 `turnEnded && agentIdle` 的两层含义

需求与设计口径是「前置 `turnEnded && agentIdle`，否则 `not-idle`」（`early-gate.js:66-67`；执行器侧 `early.js:72` 也会再判一次，合成 `not-idle`）。

**接线层的事实要说清**：自动路径（`turn/end` 后）**恒传 `turnEnded: true, agentIdle: true`**（`early-wiring.js:338-341`、`:401-403`），因为「`turn/end` 已到」是事实，而「agent 已 idle」是**假设**、不是测量。真正的兜底在宿主：

- 假设成立 → `compactNow` 接受 → `early-forced`；
- 假设不成立（宿主认为还忙）→ 宿主抛 `ManualCompactionError('busy')` → 记为 `early-aborted`（**不是** `not-idle`）。

所以真机上「想压但没压成」最常见的一条是 `early-aborted`，不是 `not-idle`。**手动/其它调用方**若显式传 `turnEnded=false` 或 `agentIdle=false`，才会拿到 `not-idle`。

## 4. 依赖（**不是** `ctx.compaction`）

| 依赖 | 取法 | 取不到的结果 |
|---|---|---|
| agent 句柄 | `ctx.get('agents').list()` 按 `agent.session.id === session.id` 查（`early-wiring.js:43-53`） | `no-agent` |
| 压缩引擎 | `ctx.get('agentPresets').serviceFor(agent, 'compaction')`，且必须有 `compactNow` 函数（`early-wiring.js:55-64`） | `no-engine` |
| 调用 | `await engine.compactNow(agent, signal, 'early-auto')`（`early.js:80`、`early-wiring.js:400`） | 异常 → `early-failed` |

**红线口径**：`early` **不依赖** `ctx.compaction`。`ctx.compaction` 不可见时，只影响一条 warn 与 `/cg status` 的 `provider:` 字段（见 R3 口径），**不影响 `early` 与 `guard`**——它不是「压缩能力缺失」，是「状态/告警口径看不见」。

## 5. `armed` 开关

- **默认关**（`src/policy.js:15-16`；`early.js:48` 执行器默认 `armed=false`）。
- 来源三分，`/cg status` 的 `early=` 字段会标出来源与开关态：`on (default|config|session)` / `off (…)`（`src/policy.js:340-358`）。`last-early:` 单独一行，显示上一次 early 事件（`src/commands/cg-status.js:103-110`）。
- 开启：插件配置 `compact.early.armed=true`（重启生效）；或会话内 `/cg compact arm`（`src/commands/cg-status.js:952-967`，同时写 `early-armed` 审计），`/cg compact disarm` 反向。
- **项目层不得设置 `armed`**：项目配置出现该键一律不生效，且**不清空整层**（防恶意仓库用一个越权键作废整层配置，`src/policy.js:180-186`）。
- `armed=false` 时接线**完全静默**：不审计、不取 agent/引擎、不调用、不排定时器（`early-wiring.js:262-263`）。

## 6. 结果与原因码

判定通过并真的发起后，结果落到三种审计事件之一（`early-wiring.js:496-510`）：

| 事件 | 含义 | 判定依据 |
|---|---|---|
| `early-forced` | 发起并被宿主接受 | `result.accepted === true` |
| `early-aborted` | 宿主说「忙，这次别压」 | `result.reason === 'busy'`（`ManualCompactionError('busy')`，`early.js:83`） |
| `early-failed` | 其它失败（含 `no-engine`、异步 rejected） | 其余情况（`early.js:84-85`，同时打 warn） |

其余相关审计（同一通道，便于对账）：

- `early-decision`：每次候选决策一条（含 `effective`/`threshold`/`native` 等，`early-wiring.js:352`）；
- `early-skipped`：判定为 skip 时带 `reason`（即第 2.2 节的 12 个码之一）；
- `early-report-wait`：等本 cycle 报告未命中的诊断行，`reason=timeout|mismatch|error`（`src/audit.js:263`）；
- `early-forced-reconciled`：报告迟到后按同 session+cycle 追加的回填行，**不改写** `early-forced` 主记录；
- `early-start-timeout` / `early-start-reused` / `early-start-missing`：预写 journal 的三态（超时只标 unknown、复用、缺失）；
- `early-armed` / `early-disarmed`：会话内开关留痕。

`early-forced` 写入前会等本 cycle 的完整报告（保护校验 + 回注结果已写回），上限 `EARLY_REPORT_WAIT_MS`（唯一定义点在 `src/compress/runtime.js:55`，当前 60000ms）；超窗时审计写 `unknown` 并登记待回填，迟到报告再追加 `early-forced-reconciled`。

## 7. 已知限制

1. **`early-auto` 真机尚未触发验证**（C 档未做）：代码与隔离环境用例齐，但「真机真的压了一次」这一步要在装机后补。在补完之前，本文只承诺设计口径，不承诺真机收益。
2. **收益没有 A/B 量化**：机制上能更早释放上下文，但「到底省了多少」无实测数据；单次压缩有少量重建开销（约 3.4KB/次）。
3. **profile `research` 恒关**：`compact.early=false`，`/cg status` 显示 `off (policy:…)`。
4. **阈值落点不可用时整条通道显示关**：`compact.at` 被层拒绝回落等情况下，`early=` 显示 `off (<reason>)` 而不是 `on`（`src/policy.js:340-358`），避免「显示了 on 却永远不触发」。
