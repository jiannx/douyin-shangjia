# 02: 从已保存的阶段结果恢复任务

Status: resolved
Type: task
Blocked by: 01

**What to build:** n8n 平时经阶段回调继续任务，也会定期发现已保存结果但未流转、或已流转但未派发的任务。阶段执行身份可持久复用，Worker 在同一事务保存阶段结果和待发送的回调记录，使执行恢复和回调投递各自可重试。

## Acceptance criteria

- [x] 阶段结果保存后回调丢失，或 n8n 在流转前重启时，任务从已保存结果继续。看板在恢复后显示正确阶段和状态。
- [x] 状态已提交但下一阶段尚未派发时，n8n 会补齐派发。可分别从主流水线与正式上架入口验证恢复。
- [x] 同一阶段重复派发返回已有执行记录或结果，重复流转返回已提交结果。过期回调不会回退任务状态，设备替身不会收到重复操作。
- [x] 阶段结果及待发送回调一同提交。回调重投可独立进行，重启后已完成的阶段无需重跑。

## Answer

Worker 在 `stage_executions` 持久化 `claimed_at`、`callback_url`、`result_json` 与 `transition_json`，通过 `TaskStore.completeStage` 在同一事务提交阶段结果与 `callback_outbox` 回调记录。重复派发 `/api/stages/:module` 复用已有执行或直接返回已保存结果，`commitJobTransition` 对重复流转返回原已提交结果并拒绝过期或不一致请求。新增 `GET /api/stage-recovery`、定时恢复流 `n8n/workflow-stage-recovery.json` 及 `workflow-m5b-publish.json` 的 `/stage-m5b-publish` 入口，各阶段工作流通过 `callback_configured` 分支兼容同步复用结果。

集成分支已通过 `pnpm typecheck`、`pnpm lint:n8n`（8 条工作流）、`tests/unit` 与 `tests/invariants` 及 `tests/integration/n8n-orchestration.test.ts`（15 文件 74 项测试全部通过），并通过隔离真实 n8n Mock 端到端验收（含回调丢失与状态提交后中断恢复）及独立隔离 n8n 实例验证 M5b 审批后派发恢复（`M5b_Publish` 仅执行一次）。
