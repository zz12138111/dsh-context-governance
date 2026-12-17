# 提前压（`early`）能力说明

> 本文是 `early` 通道的正式能力口径（判据语言，带代码锚点）。面向「想知道它什么时候动手、依赖什么、失败会看到什么码」的读者。
> 生效范围：1.1.x。**默认开**（`compact.early.armed` 内置默认 `true`，`src/policy.js:13-16`）；可按全局配置或会话命令关闭。

## 1. 一句话

在**每轮对话结束之后**、窗口还没到宿主原生压缩点之前，如果压力已过本插件的阈值，就主动压一次，把「等宿主被动压」变成「安全时机主动压」；压完就收手，不干预宿主兜底。

## 2. 触发时机

### 2.1 判定入口

- **主路径**：`turn/end` 事件后，按根串行调用 `check(session)`（`src/compress/root-guards.js:247`、`:269-275`）。
- **同一订阅内的补查**：`turn/end` 处理里还会延迟约 50ms 再查一次（`src/compress/early-wiring.js:518-529`），用于让本轮压力读数落定；**不是**独立的周期定时器，`armed=false` 时连这个补查都不排。
- 判定本身是纯函数 `decideEarly()`（`src/compress/early-gate.js:48-81`），只判断、不触发。

### 2.2 进判定之前的归域门（先过这些，才轮到 2.3 的 12 条）

`check()` 在调用 `decideEarly` 之前，先按顺序判（`early-wiring.js:261-301`），不满足就写一条 `early-skipped` 带对应 `reason` 并返回：

| 门 | 不满足时的 `reason` |
|---|---|
| `armed` 为真（默认真；关掉后**完全静默**，连这条 skip 都不写） | — |
| 取得到该会话的 policy | — |
| policy `compact.early !== false` | `out-of-scope`（profile `research` 走这里，**不是** `disabled`） |
| 会话归域判定无 `skipReason` | 该 `skipReason`（如 `no-project-root` / `unmanaged-root`，见 `src/scope.js`） |
| guard 已挂载 | `guard-unavailable` |
| guard 非只读 | `read-only` |

### 2.3 判定顺序（先便宜后昂贵、先硬条件后压力）

| # | 判据 | 不满足时的 skip 码 |
|---|---|---|
| 1 | policy `compact.early` 允许 | `disabled`（纯函数层可达；接线层实际由 2.2 的 `out-of-scope` 先拦） |
| 2 | `armed=true` | `not-armed`（只有显式关掉 `armed` 才会落到这里） |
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

### 2.4 动手前的最后一道门

`force` 之后、调用 `compactNow` 之前，必须先做 **preProtect 预写保护 journal**（`early-wiring.js:367-391`）；`preProtect.ok !== true` 时**不调用** `compactNow`，并写 `early-skipped`（reason=`protection-prewrite-failed`）——门禁 7：宁可这次不压，也不能压了没保护。

## 3. 前置 `turnEnded && agentIdle` 的两层含义

设计口径是「前置 `turnEnded && agentIdle`，否则不算 idle」（`early-gate.js:66-67`：`turn` 未结束落 `turn-in-progress`、非 idle 落 `not-idle`；执行器侧 `early.js:72` 再判一次，合成 `not-idle`）。

**接线层的事实要说清**：自动路径（`turn/end` 后）**恒传 `turnEnded: true, agentIdle: true`**（`early-wiring.js:338-341`、`:401-403`），因为「`turn/end` 已到」是事实，而「agent 已 idle」是**假设**、不是测量。真正的兜底在宿主：

- 假设成立 → `compactNow` 接受 → `early-forced`；
- 假设不成立（宿主认为还忙）→ 宿主抛 `ManualCompactionError('busy')` → 记为 `early-aborted`（**不是** `not-idle`）。

所以真机上「想压但没压成」常见的一条是 `early-aborted`，而不是 `not-idle`（后者在自动路径基本不可达，只对显式传 `turnEnded=false`/`agentIdle=false` 的调用方可达）。

## 4. 依赖（**不是** `ctx.compaction`）

| 依赖 | 取法 | 取不到的结果 |
|---|---|---|
| agent 句柄 | `ctx.get('agents').list()` 按 `agent.session.id === session.id` 查（`early-wiring.js:43-53`） | `no-agent` |
| 压缩引擎 | `ctx.get('agentPresets').serviceFor(agent, 'compaction')`，且必须有 `compactNow` 函数（`early-wiring.js:55-64`） | `no-engine` |
| 调用 | `await engine.compactNow(agent, signal, 'early-auto')`（`early.js:80`、`early-wiring.js:400`） | 异常 → `early-failed` |

**红线口径**：`early` **不依赖** `ctx.compaction`。`ctx.compaction` 不可见时，只影响一条 warn 与 `/cg status` 的 `provider:` 字段（见 R3 口径），**不影响 `early` 与 `guard`**——它不是「压缩能力缺失」，是「状态/告警口径看不见」。

## 5. `armed` 开关

- **内置默认 `true`（开）**：`src/policy.js:13-16` 的 `POLICY_DEFAULTS` 里 `'compact.early.armed': true`；接线侧 `getArmed` 直接取该 policy 值（`src/index.js:1587-1590`）。
- **别把函数默认参数当产品默认**：`early-gate.js:50` 与 `early.js:48` 里的 `armed = false` 只是**纯函数/执行器的入参默认**；接线层恒传 `armed: true` 且以 policy 为闸（`early-wiring.js:263`、`:338`）。历史注释（`early-gate.js:4-5`「armed=false（默认）… 打开 armed 是用户的单独批准项，不在接线本轮」）是 0.2.2 **接线阶段**的话，0.2.4 起已启用默认开，**该注释不作数**。
- **关闭方式**：插件配置 `compact.early.armed=false`（重启生效）；或会话内 `/cg compact disarm`（`src/commands/cg-status.js:952-967`，落会话层并写 `early-disarmed` 审计），`/cg compact arm` 反向。`/cg set` **不能**改这个键（只能会话命令或配置）。
- **来源三分**：`/cg status` 的 `early=` 字段标出开关态与来源 `on (default|config|session)` / `off (…)`（`src/policy.js:340-358`）；`last-early:` 单独一行，显示上一次 early 事件（`src/commands/cg-status.js:103-110`）。
- **项目层不得设置 `armed`**：项目配置出现该键一律不生效，且**不清空整层**（防恶意仓库用一个越权键作废整层配置，`src/policy.js:180-186`）。
- **关掉后完全静默**：不审计、不取 agent/引擎、不调用、不排补查（`early-wiring.js:262-263`）。

## 6. 结果与原因码

判定通过并真的发起后，结果落到三种审计事件之一（`early-wiring.js:496-515`）：

| 事件 | 含义 | 判定依据 |
|---|---|---|
| `early-forced` | 发起并被宿主接受 | `result.accepted === true` |
| `early-aborted` | 宿主说「忙，这次别压」 | `result.reason === 'busy'`（`ManualCompactionError('busy')`，`early.js:83`） |
| `early-failed` | 其它失败（含 `no-engine`、异步 rejected） | 其余情况（`early.js:84-85`，同时打 warn） |

其余相关审计（同一通道，便于对账）：

- `early-decision`：每次候选决策一条（含 `effective`/`threshold`/`native` 等，`early-wiring.js:352`）；
- `early-skipped`：skip 时带 `reason`。**两类来源**：
  - **归域门**（2.2 节，判定之前）：`out-of-scope`、scope 的 `skipReason`（如 `no-project-root`/`unmanaged-root`）、`guard-unavailable`、`read-only`；
  - **判定门**（2.3 节，12 个码）+ `protection-prewrite-failed`（2.4 节）。
- `early-report-wait`：等本 cycle 报告未命中的诊断行，`reason=timeout|mismatch|error`（`src/audit.js:263`）；
- `early-forced-reconciled`：报告迟到后按同 session+cycle 追加的回填行，**不改写** `early-forced` 主记录；
- `early-start-timeout` / `early-start-reused` / `early-start-missing`：预写 journal 的三态（超时只标 unknown、复用、缺失）；
- `early-armed` / `early-disarmed`：会话内开关留痕。

`early-forced` 写入前会等本 cycle 的完整报告（保护校验/成本结果已写回；1.1.2 起无自动回注结果），上限 `EARLY_REPORT_WAIT_MS`（唯一定义点在 `src/compress/runtime.js:55`，当前 60000ms）；超窗时审计写 `unknown` 并登记待回填，迟到报告再追加 `early-forced-reconciled`。

## 7. 已知限制

1. **真机已触发，闭合链也有样本；唯一无样本的是 `early-aborted`**：取数 **2026-12-10 22:5x**、源 `memory\governance\audit.jsonl`（**工作区审计**；用户级 `root-audit-*.jsonl` 里 early 事件恒为 0，别去错文件）——`early-forced` **18**（首 `2026-10-25T19:15:58Z`、末 `2026-12-10T14:35:54Z`）、`early-forced-reconciled` **11**（首 `2026-11-15T02:25:58Z`）、`early-start-reused` **15**（另有 `early-skipped` 1476、`early-decision` 1339 可作分母参考）。**`early-aborted` 为 0，仍无样本、不得写成已验证。** 审计日志持续增长，引用上述数字须重数。
2. **收益没有 A/B 量化**：机制上能更早释放上下文，但「到底省了多少」无实测数据；单次压缩有少量重建开销（约 3.4KB/次）。
3. **profile `research` 恒关**：`compact.early=false`，`/cg status` 显示 `off (policy:…)`；接线层落 `early-skipped`（reason=`out-of-scope`）。
4. **阈值落点不可用时整条通道显示关**：`compact.at` 被层拒绝回落等情况下，`early=` 显示 `off (<reason>)` 而不是 `on`（`src/policy.js:340-358`），避免「显示了 on 却永远不触发」。
5. **`trigger=manual` 不代表用户手动压**：走宿主 `compactNow` API 的调用都被标 `manual`，插件的提前压显式传 `'early-auto'`（`docs/review-0.2.4-提前压启用.md:80`）；解读审计时不要据此写「用户手动压过」。

## 8. 证据索引

> **A** = 可复跑命令+输出行 / 可打开的 `文件:行`；**B** = 估算或负命题，**非承诺**；**C** = 环境前置，**未验证/需真机**。**档位列只写单字母**。
> 行号基准：src 以 commit **`15e03bb`** 为准（此后无 src 变更，最后笔 src 变更即 `15e03bb` 自身）；`package.json` 行号随元数据笔漂移，以当前树现读为准。`v1.1.0` tag = `624db37` 早于该点，`index.js`/`cg-status.js`/`identity.js` 三处在 tag 树会偏移。

| 本文陈述 | 支撑 | 档位 |
|---|---|---|
| 主路径：`turn/end` 后按根串行调 `check(session)` | `src/compress/root-guards.js:247`、`:269-275` | A |
| 同一订阅内延迟约 50ms 补查（非独立定时器） | `src/compress/early-wiring.js:518-529` | A |
| 判定是纯函数 `decideEarly()`，只判断不触发 | `src/compress/early-gate.js:48-81` | A |
| 归域门顺序（armed → policy → `out-of-scope` → `skipReason` → `guard-unavailable` → `read-only`） | `src/compress/early-wiring.js:261-301`；`out-of-scope` 枚举 `src/scope.js:22` | A |
| `policy.early=false`（`research` 档）落 `out-of-scope`，不是 `disabled` | `src/compress/early-wiring.js:283-285` | A |
| 12 条判定顺序与 skip 码 | `src/compress/early-gate.js:64-80`（`:64` disabled / `:65` not-armed / `:66` turn-in-progress / `:67` not-idle / `:68` compaction-in-progress / `:69` no-agent / `:70` no-engine / `:71` cooldown / `:72` min-delta / `:73-75` unknown-pressure / `:76` below-threshold / `:77-79` near-native / `:80` force） | A |
| 阈值 `at` 默认 0.60 | `src/policy.js:14` | A |
| `native−0.02` 不抢宿主 | `src/policy.js:57`（`WINDOW_USABLE_MARGIN = 0.02`） | A |
| preProtect 必须在 `compactNow` 之前；失败不调用 | `src/compress/early-wiring.js:367-391`（失败码 `:378` = `protection-prewrite-failed`） | A |
| 设计前置：gate 层分 `turn-in-progress` / `not-idle` 两码 | `src/compress/early-gate.js:66-67` | A |
| 执行器再判一次，合成 `not-idle` | `src/compress/early.js:72` | A |
| 接线层恒传 `turnEnded:true, agentIdle:true`（idle 是假设） | `src/compress/early-wiring.js:338-341`、`:401-403` | A |
| 宿主 busy → `early-aborted`（不是 `not-idle`） | `src/compress/early.js:83`（`isBusyCompactionError`）；映射 `src/compress/early-wiring.js:507` | A |
| agent 句柄取法：`agents.list()` 按 `session.id` 查 | `src/compress/early-wiring.js:43-53` | A |
| 引擎取法：`agentPresets.serviceFor(agent,'compaction')` 且须有 `compactNow` | `src/compress/early-wiring.js:55-64` | A |
| 调用形态 `compactNow(agent, signal, 'early-auto')` | `src/compress/early-wiring.js:400`；`src/compress/early.js:80` | A |
| `early` **不依赖** `ctx.compaction`（不可见只影响 warn 与 status） | `src/index.js:1231-1248`（`compactionCause` 派生） | A |
| `armed` 内置默认 `true` | `src/policy.js:16`（`POLICY_DEFAULTS`） | A |
| 接线取 policy 值 `=== true` | `src/index.js:1587-1590`（`getArmed`） | A |
| 函数入参默认 `false` 只是兜底、不作产品默认 | `src/compress/early-gate.js:50`、`src/compress/early.js:48` | A |
| 关闭路径：配置 `compact.early.armed=false` / `/cg compact disarm` | `src/commands/cg-status.js:952-967` | A |
| `/cg set` 不能改 `armed`（显式拒） | `src/commands/cg-status.js:741-744` | A |
| 项目层不得设 `armed`，且不清空整层 | `src/policy.js:180-186` | A |
| `armed=false` 时接线完全静默（不审计/不取服务/不排定时器） | `src/compress/early-wiring.js:262-263` | A |
| 三种结果事件映射（`accepted`→forced / `busy`→aborted / 其余→failed） | `src/compress/early-wiring.js:496-515`；白名单 `src/audit.js:259`（forced）、`:260`（aborted） | A |
| `early-skipped` 在事件白名单内 | `src/audit.js:258` | A |
| `early-report-wait` 的 reason 取值 | `src/audit.js:263`（注释 `:262` 给 `timeout\|mismatch\|error`） | A |
| `early-forced-reconciled` 为迟到回填行 | `src/audit.js:265`（注释 `:264`） | A |
| 等待本 cycle 报告上限 `EARLY_REPORT_WAIT_MS = 60000` | `src/compress/runtime.js:55` | A |
| 真机样本：`early-forced` 18 / `reconciled` 11 / `start-reused` 15 / `aborted` **0** | 命令：`Select-String '"event":"early-forced"' memory\governance\audit.jsonl \| Measure-Object -Line`；源为**工作区审计**（用户级 `root-audit-*.jsonl` 不记 early）。**取数时点 2026-12-10 22:5x；日志持续增长，引用须重数** | A |
| `research` 档 `/cg status` 显示 `off (policy:…)` | `src/policy.js:340-358`（`earlyText` 派生） | A |
| 阈值落点不可用时整条通道显示 `off (<reason>)` | `src/policy.js:340-358` | A |
| `trigger=manual` 不代表用户手动压 | `docs/review-0.2.4-提前压启用.md:80` | A |
| 收益没有 A/B 量化 | 无取数行（**非承诺**） | B |
| 单次重建开销约 3.4KB/次 | 无取数行（**估算**） | B |
