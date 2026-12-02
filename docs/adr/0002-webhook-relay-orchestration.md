# ADR-0002: n8n 采用总调度器 + Webhook 异步接力编排

- **状态**：历史记录。现行飞书网关与 Worker 接口见 [项目模块图与执行链路](../project-architecture.md)。
- **日期**：2026-12-01

## 背景

流程 2 需要拆分为 5 个可独立细化和自由组合的 `Stage` 模块（`M1_Discover` 至 `M5_Publish`），且单个模块执行耗时可达数分钟，中途可能触发 `CaptchaPause`（需挂起等待人工介入）。在 n8n 中，若子工作流内部包含 [`Wait` 节点](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait)，主流程使用 `Execute Sub-workflow` 同步等待子流程返回存在阻塞失效或丢失返回值的已知限制（参见 [n8n Community 讨论](https://community.n8n.io/t/wait-node-vs-human-in-the-loop-node/259594)）。

## 决策

1. `Job` 的执行顺序以声明式 `pipeline` JSON 数组落盘在 `jobs` 表中。
2. Worker 启动和每次状态变更时检查待运行步骤。兼容已有 Orchestrator 通过 HTTP 将 `{ job_id, step_index }` 交给 Worker。Worker 从 SQLite 核验当前阶段和任务状态后接收派发。
3. Worker 将状态和待转发结果一起提交至 SQLite，再回调固定的 `/stage-result`。Worker 从 SQLite 领取下一阶段或下一任务，n8n 独立刷新原卡片。验证码恢复通过飞书按钮匹配当前暂停记录并重派该阶段。

## 取舍与后果

- n8n 执行无需为耗时阶段保留等待上下文。Worker 需要维护待回调结果和任务状态，双方内部接口使用共同的鉴权凭证。
