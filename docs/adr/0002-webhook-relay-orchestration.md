# ADR-0002: n8n 动态主调度 + 独立阶段 Webhook 与 `resume_url` 异步回调

状态：已被 [ADR-0006](0006-worker-job-orchestration.md) 取代，供历史查阅。

## 背景

选品流水线按任务配置运行 `M1_Discover` 至 `M5a_Draft` 的阶段。正式上架有独立的 `M5b_Publish` 阶段。真机或网页阶段可能耗时数分钟或等待人工处理验证，因此阶段派发与结果返回采用独立请求。

## 决策

1. n8n 承担业务流程编排。Worker 提供幂等阶段 API，并管理设备占用和持久化执行记录。任务流转边界见 [ADR-0004](0004-n8n-job-transitions.md)。
2. 主调度按 `job.pipeline` 逐段调用独立阶段 Webhook，支持按依赖跳过可选阶段和从指定阶段恢复。人工审批与自动上架共用独立的 M5b 工作流，人工审批可以在主流程结束后触发。策略见 [ADR-0005](0005-publish-policy-and-verification.md)。
3. n8n 派发耗时阶段时传入 `resume_url`，Worker 接受请求后返回 `202`。阶段结果和待发回调落盘后，`CallbackDispatcher` 异步投递，失败后按指数退避，总计最多尝试 5 次。M4 同步执行并返回结果。

## 取舍与后果

- 独立阶段入口可用于恢复执行，耗时操作期间无需保持派发请求的连接。
- Worker 需维护 `callback_outbox`，n8n 需定期检查可恢复的任务，以便在中断后补齐派发与流转。
