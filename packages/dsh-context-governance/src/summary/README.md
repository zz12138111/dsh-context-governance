# 摘要检查点记忆核心域（summary core）接口说明

状态：摘要 core 接口与边界说明；**R3 候选已在插件生产入口接入**（导航见下），未提交、未发布。本节以下接口契约/进度边界仍有效，不是验收或发布声明。
本目录不接宿主 UI、不写审计、不改普通 MemoryStore，也不读进程全局配置。

> **R3 候选接入注（2026-12-26）**：摘要主链已在候选工作树接入：生产 `src/index.js` 创建并共用同一摘要 store，供 `src/summary-capture.js`、`mem_query` 适配与 `src/summary-retention-service.js`（/cg set 与设置页）使用。下面 core 接口/边界技术说明继续有效（本目录自身仍不接宿主 UI、不直接写审计或普通存储）。见 [R3 开发自测记录](../../../../docs/REQ-20261225-01-摘要检查点记忆-R3-开发自测记录.md) 与 [R3 使用与边界说明](../../../../docs/REQ-20261225-01-摘要检查点记忆-R3-使用与边界说明.md)；候选未提交、未发布，不表示验收通过或 1.1.2 发布。

## 模块

| 文件 | 职责 |
|---|---|
| `constants.js` | 固定类型 `'摘要'`、固定标题、默认 `T='30'`/`N='100'`、文件名/版本 |
| `retention.js` | 规范十进制正整数字符串校验、T→毫秒 BigInt 换算、默认有效值、`planPrune` |
| `atomic.js` | 单文件原子提交原语（temp→write→fsync→close→rename→回读核对→目录 fsync 尝试） |
| `lock.js` | 同进程每会话 FIFO 队列 + Windows 命名管道跨进程互斥（OS 进程死亡即释放） |
| `paths.js` | 根目录真实身份归一（`realpath` + 最近存在祖先），junction/大小写别名同 key |
| `store.js` | 每会话 canonical state 与 retention 的读写、清理、结果分类 |
| `index.js` | 对外导出 |

## 目录与数据模型

`<rootDir>/sessions/<sha256(完整sessionId)>/state.json`

```json
{
  "version": 1,
  "sessionId": "<完整 sessionId>",
  "generation": 1,
  "live": [{
    "id": "SUM-<random uuid>",
    "type": "摘要",
    "title": "摘要",
    "status": "active",
    "cycle": "<compactionId>",
    "hostTime": 1800000000000,
    "blocks": [{"type": "text", "text": "..."}],
    "text": "..."
  }],
  "tombstones": [{"cycle": "<compactionId>", "status": "deleted"}]
}
```

- `blocks`：调用方传入的有序 ContentBlock[] 的无损 JSON 载体（权威原文；未知非 text 块原样保留）。
- `text`：仅 `type==='text'` 的块按原顺序、空分隔、保留空白拼接（与安装版 `dsh-llm` `extractTextContent(content)` 默认一致）；
  用于 `query.text` 搜索和 `ids` 详情展示。非 text 块不参与 text 投影。
- **`text` 是官方默认投影，不是第二份原文；`blocks` 是权威原文。** 空 join 的边界风险：多块时相邻块
  末尾+开头直接拼接，可能产生跨块假命中（如 `['AB','CD']` 可被 `text:'BC'` 命中），而原文视觉上
  若把块间断行当换行则查 `'AB\nCD'` 不命中；同块内字面与空白原样保留。不改 blocks、不造分隔符。
  是否另定义“显示文本检索”留待 Lead/需求复核；当前实现与官方 `extractTextContent` 默认参数一致。
- `title` 固定 `'摘要'`，不含正文；`id` 为随机 UUID，非正文派生；`hostTime` 是调用者传入的宿主
  `compaction/summary` 事件 `time`（ms，安全整数），本域不用本机保存/访问时间替代。
- `tombstones` 仅 `{cycle,status}`；不含正文/片段/hash/长度/时间，不计 N，不参与查询。
- 同会话同 `cycle` 至多一条（live 或 tombstone 二者之一）；不同 cycle 同文各一条；不同会话隔离。
- 不保存 rawOutput、checkpoint、压缩前上下文；不提供改写/单独删除 API（只有 `append`、按保留规则的清理）。

`<rootDir>/sessions/<sha256(sessionId)>/retention.json`

```json
{ "version": 1, "sessionId": "...", "T": "9007199254740993", "N": "100000000000000000000" }
```

- 缺失文件 = 未显式设置，有效默认 `T='30'`、`N='100'`；**不写全局默认、不写 A2/MemoryStore**。
- `T`、`N` 只接受规范十进制正整数字符串 `/^[1-9][0-9]*$/`；原值原样保存读回，全程 BigInt 比较，不经 Number/Date。
- `T` 换算毫秒 `BigInt(T) * 86400000n`；到期判据 `nowMs - hostTime >= T*86400000n`（恰好 T 天算到期）。

## 工厂与 API（冻结供接线）

```js
import { createSummaryStore } from './summary/index.js';
const store = createSummaryStore({ rootDir, clock = Date.now, io = nodeIo, lockTimeoutMs = 20000 });
```

- `rootDir`：本域自己的根目录（建议 `<plugin data>/summary`，由接线方决定；不放进普通记忆文件）。
  **构造时一次性把 `rootDir` 解析为绝对路径并固定**（`store.rootDir` 即该值）；之后每次操作都对这个
  固定绝对输入重新 `realpath`（仍跟踪 junction/别名），**不随调用时 `process.cwd()` 变化**。
  例：在 cwd A 用相对 `rootDir` 构造，切到 cwd B 后 query/append 仍指向 A 那一个库。
- `clock()`：只用于判到期；返回毫秒数（安全整数）。测试可注入可控时钟。
- `io`：与 `nodeIo` 同形（`mkdir/open/rename/readFile/readdir/rm/realpath/stat`），用于故障注入；默认真实 Node fs。
- `acquireLock` 可注入（默认命名管道实现）。
- **根身份归一**：每次操作对 `rootDir` 做 `realpath`（Windows junction/symlink 解析；不存在的根取最近存在
  祖先的 `realpath` 再拼缺失尾段，不提前建目录）。进程内队列 key、命名管道名、文件读写都用归一后的
  真实路径；Windows key 再做小写。`summarySessionDir(root,sessionId)` 仍是纯字符串计算（不做 realpath），
  仅供调用方拼接/校验，内部读写以归一根为准。`canonicalRootInfo(rootDir, io)` 返回 `{ok,root,key,exists}`。
  realpath/stat 失败 → `{ok:false,status:'failure',reason:'root-canonicalize-failed'|'root-stat-failed'|...}`，不回退别名。
  `canonicalRootInfo` 本身是纯函数式 API，相对路径按调用时 cwd 解析（`path.resolve`），所以调用方要
  传稳定绝对路径；`createSummaryStore` 已在构造时固定。`store.rootDir` 是构造时的绝对路径（不是实时 canonical）。
  `acquireSummaryLock` 同样内部归一根（可选 `io`）；`summaryLockScope`/`summaryPipeName` 是同步纯函数，
  调用者须传归一后的 key（store 与 acquireSummaryLock 已如此做）。
- **每次操作返回 `tempCleanup`**：`{ok,complete,removed,residual:[{name,code,phase:'rm'|'verify'}],readdirError}`。
  只含文件名/错误码，绝不含 temp 正文；`owner:{sessionId, cycle?}` 只含定位信息。

所有方法返回普通对象、不抛业务异常（内部异常归为 `status:'failure'` 原因码）；**公共方法不可重入**。

### `append(sessionId, {cycle, hostTime, blocks})`

只追加；同锁内先按当前 T/N 清理既有 live，与本次追加合并为**同一次** canonical 原子提交。

- 成功：`{ok:true,status:'success',committed:true,entry:{id,type,title,status,cycle,hostTime},visible:boolean,removed:[{id,cycle,hostTime,reason}],generation,directorySync,directorySyncCode?}`。
  `entry` 不含正文；`visible:false` 表示新条自身按保留规则被立即清掉（只留 tombstone）。
- 已存在：`{ok:true,status:'already',kind:'existing',entry:{...定位元数据}}`（不覆盖）。
- 已删除：`{ok:true,status:'already',kind:'deleted',cycle}`（不复活）。
- 首次明确未提交：`{ok:false,status:'uncommitted-failed',reason:'<phase>:<code>',committed:false}`（无 canonical 记录、无 tombstone；
  temp 是否清掉见下）。
  该结果还带 `tempRemoved:boolean`、`tempName?`（仅 temp 已创建时）、`tempErrorCode?`、`tempCleanup`、`owner:{sessionId,cycle}`。
  **若本次失败遗留的 temp 删不掉：`tempRemoved:false`、`tempCleanup.ok:false`、`residual` 列名字与错误码；
  此时不得宣称“无 temp 残留”，上层应写失败审计并让后续触达清理。** 首建失败不会留 canonical 文件/tombstone。
- 结果不明：`{ok:false,status:'ambiguous',reason,committed:'unknown'}`（不得再写；后续重读对账）。
- 损坏/读失败/锁失败/内部错误：`{ok:false,status:'failure',reason,...}`。
- 输入非法：`{ok:false,status:'invalid',reason}`（不改任何文件）。
- 注意：`already` 也是触达，会按当前保留值清理既有 live；`removed`/`generation` 字段反映本次清理。
- 成功/已存在（already）结果也带 `tempCleanup`（`ok:true` 表示本次触达把此前遗留 temp 清干净了）。
- **触达前遗留 temp 清理失败 → fail-closed**：`{ok:false,status:'failure',reason:'temp-cleanup-failed',committed:false,
  writesAttempted:false,tempCleanup,owner}`；不读 state、不写、不返回 entries。`query`/`append`/`touch`/`setRetention`/`resetRetention`
  都是如此（`getRetention` 是纯读，不做 temp 清理）。故障排除后下一次触达会清掉并继续。
- 清理失败/提交失败结果都带 `owner:{sessionId,cycle?}`（无正文）与 `tempCleanup`，供上层审计。

### `query(sessionId, filter?)`

同锁内先清理（按当前 T/N，若需要则原子提交），再返回。

- `filter`: `{ids?: string[], type?: string, status?: string|string[], text?: string, limit?: number}`。
- 列表（无 `ids` 或空数组）：`{ok:true,status:'success',count,total,entries:[{id,type,title,status,cycle,hostTime}],removed,generation}`；
  **任何长度都不含正文/片段**（无 `text`/`blocks`/`detail`）。按 `hostTime` 新→旧，同刻以 live 数组稳定破同。
- `text`：`text.trim().toLowerCase()` 对 `title` 与完整 `text` 投影做字面 `includes`。
- 详情（非空 `ids`）：entries 额外含 `text`（完整投影）、`detail`（=text，便于现有 render）、`blocks`（权威原文）。
  只返回同会话 live；顺序按 `ids` 顺序；`limit` 默认 20 上限 100；详情模式不应用 `text` 过滤。
- `count`=返回的 entries 数（limit 后）；`total`=过滤后匹配总数。`removed` 为本次清理条目的定位元数据（无正文）。
- 失败：`{ok:false,status:'invalid'|'failure'|'uncommitted-failed'|'ambiguous',reason,committed:'unknown'|false}`；
  **不返回 entries**（含锁超时、state/retention 损坏、清理提交失败），不返回可能过期/已删正文。
- state 缺失：`{ok:true,status:'success',count:0,total:0,entries:[],removed:[],generation:0}`。

### `touch(sessionId)`

无正文触达清理（供会话恢复/启动等入口）：同锁内按当前 T/N 清理并原子提交，返回 `{ok,status,removed,generation,tempCleanup}`。

### `getRetention(sessionId)`

纯读（不加锁、不写默认、不触发清理）：`{ok:true,status:'success',T,N,explicitT,explicitN}`；
文件缺失 → `T:'30',N:'100',explicitT:false,explicitN:false`；损坏 → `{ok:false,status:'failure',reason}`。

### `setRetention(sessionId, {T?, N?})`

只接受上述规范十进制正整数字符串；至少给一个键且只允许 `T`/`N`；非法 → `{ok:false,status:'invalid',reason}`，
不改原值、不触发清理。成功后同锁内立即按新值全量重估清理：
`{ok:true,status:'success',T,N,explicitT,explicitN,changed,removed,generation}`。
结果还带 `retentionCommitted`（retention 是否已达目标值：写入成功或本已相同为 `true`；明确未写为 `false`；
结果不明为 `'unknown'`）与
`cleanupCommitted`（state 清理结果：`true`/`false`/`'unknown'`/`null` 未尝试）、`committed`、`tempCleanup`。
**分层语义（第二轮修）**：
- 保留值已持久写入，但随后 state 清理提交明确未成功：`{ok:false,status:'cleanup-failed',committed:'partial',
  changed:true,retentionCommitted:true,cleanupCommitted:false,T,N,explicitT,explicitN,removed:[],generation}`。
  **不能误报“值未写”**：`getRetention` 已返回新值；上层可重读/重试清理（下次 `query`/`touch`/`append`/再 `setRetention` 会按新值清）。
  （若保留值本就未变 `changed:false` 而清理失败：`status:'cleanup-failed'`、`committed:false`、`retentionCommitted:true`、
  `cleanupCommitted:false`——仍不能当作“值未写”。）
- 保留值已写入但清理提交结果不明：`{ok:false,status:'ambiguous',committed:'unknown',changed:true,
  retentionCommitted:true,cleanupCommitted:'unknown',...}`，不再写。
- retention 本身明确未提交（如 rename 前失败）：`{ok:false,status:'uncommitted-failed',committed:false,changed:false,
  retentionCommitted:false,cleanupCommitted:null,...}`，原值保持。
- retention 提交结果不明：`{ok:false,status:'ambiguous',committed:'unknown',changed:'unknown',retentionCommitted:'unknown',
  cleanupCommitted:null,...}`，不得猜成未写。
- `changed`：明确变化 `true`；明确未变 `false`；结果不明 `'unknown'`。成功时 `cleanupCommitted:true`、`committed:true`。
- 保留值没变（`changed:false`）且无需清理：不重写 retention 文件。

### `resetRetention(sessionId)`

显式恢复当前会话摘要保留默认（清掉本会话显式 T/N，有效值回 `'30'`/`'100'`），并立即按默认全量重估清理。
只动当前会话的 `retention.json`；不触其它会话、其它设置、A2、普通记忆。
返回值同 `setRetention`（`explicitT/explicitN=false`，`changed` 表示显式值是否真的变化）。

## 提交语义与结果判据

1. 同目录 temp（`wx`）→ `writeFile` → `handle.sync()` → `close()` → `rename(temp, canonical)` → 回读逐字节核对 → 尝试目录 fsync。
2. 不写 `.bak`、不留旧代副本；temp 从不被读侧当记录；每次持锁操作先清理本会话遗留 temp。
3. 失败后重读 canonical 对账：等于新代 → committed（即使 rename 调用已抛错）；等于旧代（首建则仍缺失）→ 明确未提交
   → `uncommitted-failed`，删除 temp、不写 tombstone；其它（损坏/读不出/不匹配）→ `ambiguous`，不重试、不覆盖。
4. 写后目录 fsync：本机 Windows 实测 `open(dir,'r').sync()` 抛 `EPERM`，记为 `directorySync:'unsupported'`（不假称已持久化目录项）；
   rename 成功且回读核对通过仍按 committed 返回。没有做断电/电层面验证。
5. 读侧 state 损坏或读失败一律 fail-closed，不默认空覆盖；retention 损坏同样拒绝写/清理/查询。
6. **temp 清理不得静默**：每次持锁操作先 `sweepTemps`，返回结构化
   `{ok,removed,residual:[{name,code,phase}],readdirError}`；非 `ok` 时 store fail-closed（`temp-cleanup-failed`），
   不继续读/写、不宣称 success。`commitFileAtomic` 失败结果带 `tempRemoved`/`tempCreated`/`tempName`/`tempErrorCode`/
   `tempCleanup`；成功也带 `tempCleanup`（`removed:0`）。`sweepTemps` 的 `rm` 成功后会再 `readdir` 复核，仍在则
   `phase:'verify', code:'TEMP_REMAINS'`。
   **复核必须覆盖整目录**：即使某个名字 `rm` 抛错，也要在全部 rm 尝试后对整目录再 `readdir`；
   `removed` 只数复核时确实不在的（不按“没报错”推断）；复核时仍在的全部进 `residual`——
   rm 抛过错的记 `phase:'rm'`+该错误码，rm 没报错却仍在的记 `phase:'verify'`+`TEMP_REMAINS`。
   复核 readdir 失败：`ok:false`、`removed:0`、`residual` 列未确认名字、`readdirError`。`ok:false` 直到实测无残留。
7. **持久性已证范围**：同进程正常重开新实例读到同一份（state/retention 跨实例，测试）；rename 原子替换后回读一致；
   Windows 目录 fsync 不支持已如实标 `directorySync:'unsupported'`/`directorySyncCode:'EPERM'`。**未证**断电/蓝屏/
   磁盘缓存丢失下的目录项持久（未做电层面测试），不能声称；是否要额外策略由 Lead/需求决定。

## 提交结果不明（ambiguous）后的重启 / 重送状态机

**canonical `state.json` 是唯一提交记录，core 不依赖进程内 ledger，也没有额外的 write-ahead/pending 状态。**
`ambiguous` 只描述「本次调用无法当场判明」，不是持久状态；下一次调用（同实例或重启后的新实例）都重新读盘，
按磁盘实际内容判定。因此跨插件/DSH 重启的去重与进程内一致。

| 重启后读到的 canonical | 同 cycle 重送的结果 | 依据 |
|---|---|---|
| 新代 live 含该 cycle | `already` / `kind:'existing'`（不覆盖、不增第二条） | 成功提交记录 |
| 新代含该 cycle 的 tombstone（含刚写入即被 T/N 清掉） | `already` / `kind:'deleted'`（不复活） | 清理记录 |
| 完整、有效、可读的旧代（不含该 cycle，如 rename 未生效 / 未持久） | 正常 `append` → `success` 恰一条（若该 cycle 之后又被清则按 tombstone 判） | 原子 rename 只有旧或新两种结果；完整旧代 = 上次提交未生效（可靠原子提交结果） |
| `state.json` 缺失（从未提交；或外部删除） | 按「无已提交记录」正常写入恰一条 | 无成功提交记录；core 自己从不删除 state 文件，外部删除不在本域保证内 |
| 读不出（EIO 等） | `{ok:false,status:'failure',reason:'state-unreadable'}`，不写、不返回 entries | fail-closed，不猜未写 |
| 损坏/形状非法 | `{ok:false,status:'failure',reason:'state-corrupt'}`，不写、不删改 | fail-closed |
| 遗留 temp（含正文） | 先清 temp 再按上表判定；清不掉 → `temp-cleanup-failed` fail-closed | temp 从不被当作记录；不当作提交证据 |

- 因此「结果不明后重送」要么读到新代→ `already`（不会第二条），要么读到完整旧代→ 只写这一条（此前确实没有已提交条目，
  仍恰一条），要么读不出/损坏→ 不写。**同会话同周期始终至多一条**，且不需要「首次明确未提交才可重送」之外的任何额外许可。
- 进程内调用方对 `ambiguous` 的正确行为仍是：不自动重试、不当成未写；宿主之后自行正常重送同 cycle 时由 core 按上表裁决。
- 本轮反例矩阵（`test/summary-round4.test.mjs`，含子进程真实进程边界与硬退出窗口）：
  ① rename 成功但回读 EIO → ambiguous → 新实例重开读盘含 cycle → `already existing`（不覆盖）；
  ② ambiguous 后仍读不出 → 新实例重送 `failure:state-unreadable` 不写；恢复可读 → `already existing`；
  ③ rename 未生效但回读也失败 → ambiguous，磁盘为完整旧代 → 新实例重送 `success` 恰一条，再送 `already existing`（8 路并发重送仍 1 success + 7 already）；
  ④ ambiguous 后该 cycle 已被 TTL 清成 tombstone → `already deleted` 不复活；⑤ ambiguous 后 append 另一 cycle 再重送原 cycle → `already existing`；
  ⑥ ambiguous 后 canonical 损坏 → `state-corrupt` 不写；⑦ ambiguous 后遗留 temp → 先清再判 `already existing`；
  ⑧ 硬退出窗口：rename 前退出 → 只留 temp，无 canonical，新实例清 temp 后正常写恰一条；rename 后、回读前退出 → 新实例 `already existing`；
  ⑨ 明确未提交（`uncommitted-failed`：rename 前失败、temp 写 ENOSPC）→ 新实例重送 `success` 恰一条，再送 `already existing`（合法重送不被阻塞）。
- 边界：canonical 被外部整体删除/覆盖或文件系统损坏时，core 无法区分「从未写入」与「写过但被抹掉」——这不在本域保证内；
  断电/蓝屏下目录项持久未证（见上条），若 rename 的持久性丢失则 canonical 回到完整旧代，按上表仍是恰一条。

## 并发

- 同进程：每 `(rootDir, 完整 sessionId)` 一条 FIFO Promise 队列；不同实例共享（同模块实例）。
- 跨进程：Windows 命名管道 `\\.\pipe\dsh-cg-summary-<sha256(rootDir+sessionId)>` 唯一监听；后到者退避重试至 `lockTimeoutMs`；
  持有进程崩溃时由 OS 释放，不依赖 PID/心跳陈旧判定。仅支持 win32；其它平台返回 `unsupported-platform`（不假称已加锁）。
- 锁覆盖 load→清理→commit→写后核对全链。
- **别名同身份**：队列/管道 key 用 `realpath` 归一根（Windows 小写），同一真实目录经 junction/符号链接/大小写
  不同写法访问得到同一把锁（同进程与跨进程实测）；根不存在但父目录是 junction 时按最近存在祖先归一并拼尾段。
  根之后被替换/新建时每次操作重新解析，不缓存过期身份。非 win32 不支持锁（store 写入会 fail-closed）。
