# 本地 Markdown 工单

## 工单和规格

- 每个功能使用 `.scratch/<feature>/`。规格写在 `spec.md`，每张工单单独写在 `issues/<NN>-<slug>.md`，从 `01` 编号。
- 发布规格或工单时，在对应目录创建文件。读取时按路径定位，或在对应功能下按编号查找。
- 将 `Status:` 放在工单顶部附近。分诊状态使用 [标签映射](triage-labels.md)，讨论追加到文件末尾的 `## Comments`。

## Wayfinding

- 将决策地图写在 `.scratch/<effort>/map.md`，工单写在同目录的 `issues/` 下。
- 用 `Type:` 标记 `research`、`prototype`、`grilling` 或 `task`。用 `Blocked by: NN, NN` 记录阻塞工单编号。
- 按编号领取第一张未领取且依赖均为 `resolved` 的工单。开始前保存 `Status: claimed`。
- 完成时在 `## Answer` 下记录答案，将状态改为 `Status: resolved`，并把摘要和工单链接追加到地图的已决事项中。
