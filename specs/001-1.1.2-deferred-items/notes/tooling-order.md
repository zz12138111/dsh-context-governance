# 备忘：Spec Kit 脚本的执行顺序（避免 `Feature directory not found`）

> 需求侧实测记录（2026-12-12，本仓 `.specify` 1.5.0 / DSH 集成）。**本文件未提交，随 `specs/` 一起等用户批**。

## 现象

直接跑 `speckit-clarify`（或任何调 `check-prerequisites.ps1` 的命令）而此前**没有跑过 `speckit-specify`** 时：

```
pwsh -NoProfile -File .specify\scripts\powershell\check-prerequisites.ps1 -Json -PathsOnly
ERROR: Feature directory not found. Set SPECIFY_FEATURE_DIRECTORY or run the specify command to create .specify/feature.json.
exit=1
```

报错来自 `common.ps1:217`（路径解析阶段），不是 spec.md/plan.md 缺失。

## 原因与正确顺序

1. **`speckit-specify` 的步骤 3** 才创建 `specs/NNN-<name>/` 并写 `.specify/feature.json`
   （内容形如 `{"feature_directory": "specs/001-1.1.2-deferred-items"}`）。
2. `clarify` / `plan` / `tasks` 的脚本都从 `feature.json` 解析 `FEATURE_DIR`。
3. → 顺序固定为 **specify → clarify → plan → tasks**；跳过 specify 直接跑 clarify 必报上述 ERROR。

## 两个易踩点

- **`feature.json` 被 `.specify/.gitignore` 有意忽略**（不入库）。新克隆仓库/新会话里它不存在——跑 clarify 前必须先跑 specify，或手写上述 JSON 指定既有目录。
- **本仓 lead 会话无 pwsh**：`resolve-template.ps1`、`check-prerequisites.ps1` 等须派子代理执行；脚本本身可跑（`resolve-template.ps1` exit 0、模板 4556 字符/132 行）。无 `extensions.yml` 时 before/after hooks 自动跳过。
