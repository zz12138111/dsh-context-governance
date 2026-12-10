# 1.0.0 发布说明

> **⚠️ 历史件（1.0.0 发布当刻）**：本文**保留发布时的原始口径，不随现行版本更新**。其中部分内容**已过时**——`engines.dsh` 当时为单区间（现行是双区间）、测试数为 488/488（现行以 `node --test` 现跑为准）、`node_modules/@local/…` 的路径写法与实际 junction 名（`node_modules\dsh-context-governance`）不一致。**行文口径以仓根 `README.md`、`docs/适用范围与已知限制.md` 与当版 Release 说明为准。**
> 本文按 R6「历史留痕」处理：**不改正文**（改历史发布件等于篡改留痕），仅加本标注。

> **发布形态**：仅 GitHub（tag `v1.0.0`），不发布到 npm。
> 当前 tag：`v1.0.0`。`v0.2.1` 为历史兼容 tag（保留在仓库中、可见），仅作旧版兼容回滚参考，不推荐新装；1.0 的回滚以 `v1.0.0` 为准，见文末「回滚」。

## 亮点

1. **全会话多根治理**：按会话 cwd 上溯最近的 `.git`（文件或目录）判定项目根；每个纳管根独立 `MemoryStore`、`memory/governance/audit.jsonl`、写者锁、`RootGuardPool` guard、header 与提前压状态。A 根的事件不落 B 根。
2. **`configRoot` 强制合并**：`projectRoot` 非空时其下会话统一归该根，嵌套 `.git` 不另立根；根外会话按自身 cwd 独立成根。
3. **压缩保护与重建**：压缩前把任务态写进项目记忆；压缩后只回注核心索引。被 shadow 的最新用户消息/规则注入会用同源内容重建副本，再按新序号校验。
4. **新会话 header**：最多 **8 行 / 800 字符**，只带动态状态；与 `AGENTS.md` 冲突时以规则文件为准；子会话不注入、不写记忆。
5. **提前压**：默认窗口 **60%** 找安全时机触发，近宿主原生阈值时让给宿主；冷却 10 分钟、增量 1 个百分点。可会话级 `disarm` 或配置关闭。
6. **安装 / 卸载 / 迁移**：`file:` 依赖 + junction + bundle；v1→v2 状态自动迁移并留 `.v1.bak`；卸载保留各根记忆与用户级根状态。
7. **成本与留痕**：每次压缩写 `compaction-cost`（压前/压后 token、来源、后端类型）；审计只写元数据，不写正文。

## 默认值

| 键 | 默认 | 说明 |
|---|---|---|
| `compact.early.armed` | `true` | 默认允许真实提前压；`/cg compact disarm` 或配置 `false` 关闭 |
| `compact.at` | `0.60` | 占窗口比例；有效上界 `< native − 0.02`（1M 窗口本机实测 native ≈ `0.6934`） |
| `header.enabled` | `true` | 新会话注入记忆 header；`/cg header off` 或配置关闭 |
| `projectRoot` | `""` | 空 = 按会话 cwd 推断；显式配置优先且强制合并 |
| `memoryRoot` | `memory/governance` | 相对项目根 |
| `diagnostics.logFile` | `""` | 空 = 不写诊断文件；非空必须绝对路径 |

## 已知限制

- **提前压的收益没有 A/B 量化数据**：机制上更早释放上下文，实际节省未实测。
- 单次压缩有少量重建开销（约 **3.4KB/次**），暂未单列进 `compaction-cost.tokensInjected`；成本以 `tokenMeter` 的 before/after 为准。
- **自动压缩在常规聊天里触发很少**（防护重心在长任务、高频工具调用）；该路径已在桌面默认部署**真机触发 ≥3 次**（2026-10-25，`early-forced` + `compaction-cost`），但**完整闭合链仍缺一份同会话 `/cg status` 原文**——证据范围说明，不代表稳定性问题。
- **1.1 才提供**：记忆去重清理、跨会话汇总账单；本版不宣称已提供。
- `configRoot` 内嵌套 `.git` 不另立根，显式配置根内多根隔离不完整（已知限制，不是 bug）。
- 不防误删：不能阻止模型执行 `rm -rf` 等危险命令。
- 不存原文：压缩不可逆，旧对话丢弃后只留记忆指针；重要结论请自行存档。
- 不做图表与计费：只有 token 级单次记录，不折算金额、不支持多机同步。
- 宿主兼容：`engines.dsh = ">=0.2.1-rc.2 <0.2.2-0"`；DSH 升到 0.2.2+ 会被拒载。

## 安装

解压包目录，在 DSH profile 中用 `file:` 依赖 + bundle 挂载，`node_modules/@local/dsh-context-governance` 指向包目录（junction）。**不要**运行 `pnpm install` / `dsh plugin add`。

- 详细步骤：[插件安装升级 Runbook](../插件安装升级-Runbook.md)
- 使用说明：[快速上手](quickstart.md)

## 验证

- 全量单测：**488/488，0 fail**（Windows 11 / DSH Desktop `0.2.1-rc.3` / Node `>=22.19.0`）。
- 发布包面：**36 个文件、0 个 `test/`、0 个本机绝对路径**。
- 验证范围：字段/状态/并发/锁/损坏/敏感信息/工具/适配器/保护/回注/审计/只读/能力探测/多根 registry 与 guard pool/状态迁移/`configRoot` 合并/只读披露/隔离安装卸载与兼容回滚。

## 回滚

- 当前版本 tag：`v1.0.0`。
- `v0.2.1` 为历史兼容 tag，保留在仓库中、可见，仅作旧版兼容回滚参考；不推荐新装使用。1.0 的回滚以 `v1.0.0` 为准。
- `v0.2.1` 兼容回滚仅适用于**旧私装环境**：旧版为单根语义、只读取 v1 状态；不迁移 B 根、不读取 v2 多根状态。
- 已写入的记忆不迁移、不删除；卸载保留各根 `memory`，回滚不回写旧根。

## License

MIT，`Copyright (c) 2026 zz12138111`。运行时依赖 DSH 的 `@deepseek-ai/*`（MIT，`Copyright (c) 2026 DeepSeek`）。
