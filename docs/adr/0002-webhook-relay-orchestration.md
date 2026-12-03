# ADR-0002: n8n 动态主调度 + 独立阶段 Webhook 与 `resume_url` 异步回调

- **状态**：已采纳（2026-12 更新）
- **日期**：2026-12-01（2026-12-03 修订）

## 背景

选品到上架流程包含 5 个可自由组合的阶段（`M1_Discover` 至 `M5a_Draft`）以及人工审批后的独立上架阶段（`M5b_Publish`）。单个真机或网页阶段耗时可达数分钟，中途可能触发 `CaptchaPause`。在 n8n 中，若使用 `Execute Sub-workflow` 同步嵌套 [`Wait` 节点](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait)，存在阻塞失效或丢失返回值的已知限制。

## 决策

1. **控制面与执行面彻底分离**：移除 Worker 内自建的 `WorkerLoop` 轮询调度，由 n8n 承担全部业务流程编排；Worker 收敛为无状态/幂等的原子阶段执行服务（`/api/stages/:module`）与单机硬件互斥锁（`DeviceRunner`）。
2. **动态主调度 + 独立阶段 Webhook**：
   - `workflow-orchestrator.json` 接收 `POST /webhook/start-pipeline`，按 `job.pipeline` 声明式数组逐段调用独立阶段流（`stage-m1-discover` 至 `stage-m5a-draft`），避免 `Execute Sub-workflow` 嵌套 `Wait`，同时支持任意跳步组合与单阶段断点重跑。
   - `workflow-m5b-publish.json` 保持为独立审批入口（`POST /webhook/publish-approved`），`M5a` 完成后主调度流正常结束，不长期挂起等待人工审批。
3. **`202 Accepted` + `resume_url` 持久化回调**：
   - n8n 耗时阶段调用 Worker `POST /api/stages/:module` 时传入 `$execution.resumeUrl`，Worker 立即返回 `202` 并经 `DeviceRunner` 串行执行；
   - 阶段结束或触发 `paused_captcha` 后，Worker 将结果写入 SQLite `callback_outbox` 并由 `CallbackDispatcher` 异步回调 `resume_url`（失败按指数退避最多重试 5 次）；纯内存计算的 `M4_Enrich` 使用 `sync: true` 同步返回。

## 取舍与后果

- 彻底消除 Worker 与 n8n 之间的双状态机脑裂和长连接超时问题；
- 每个阶段工作流均可独立演进或接入外部通知/多维表格节点，且无需修改 Worker 核心代码；
- Worker 需维护 `callback_outbox` 回调重试表以应对 n8n 短暂重启。
