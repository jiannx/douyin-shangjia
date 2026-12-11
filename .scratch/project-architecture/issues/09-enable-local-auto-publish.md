# 09: 从看板和定时任务显式选择自动上架

Status: resolved
Type: task
Blocked by: 07

**What to build:** 本地看板和定时预设可在建单时显式选择自动上架。当环境允许正式上架时，任务核验草稿后保存其目标店铺、铺货批次和具体商品授权，并进入与人工审批相同的提交、核验、对账与报表流程。

## Acceptance criteria

- [x] 同样的流水线分别选择仅草稿、人工审批和自动上架时，任务分别在草稿完成后结束、等待审批、或在草稿核验后进入正式上架。
- [x] 自动上架在提交前保存授权范围，只向设备提交获授权商品。草稿核验后新增商品或更换目标店铺，需要重新确认受影响范围。
- [x] 关闭环境开关后，人工审批和自动上架均不提交。已创建任务在恢复或重试时仍使用原策略和授权范围。
- [x] 自动上架走相同的逐件核验、待对账和报表流程，操作人可在看板看到过程和最终结果。

## Answer

### 核心改动
1. **策略域模型与 SQLite 表升级**（[publish-policy.ts](../../../src/domain/publish-policy.ts)、[schema.sql](../../../schema.sql)、[initialize-schema.ts](../../../src/store/initialize-schema.ts)、[types.ts](../../../src/types.ts)）：
   - 将 `PublishPolicy` 扩展为 `'draft_only' | 'manual_review' | 'auto'`，允许建单显式选择 `auto` 并拒绝非法的混合参数（`publish_after_review`）。
   - 更新 `jobs.publish_policy` CHECK 约束并在 `initializeSchema` 中自动迁移已有 SQLite 库表（完整保留既有 `draft_only` / `manual_review` 值且外键无违例）。
   - 为 `StageRunResult` 增加 `publish_enabled?: boolean`，供阶段执行与 n8n 流转判断环境正式上架开关状态。
2. **自动授权作用域落盘与流转控制**（[task-store.ts](../../../src/store/task-store.ts)、[real-stage-executor.ts](../../../src/runner/real-stage-executor.ts)、[stage-routes.ts](../../../src/api/stage-routes.ts)）：
   - `TaskStore.authorizeAutoPublishLocked` 在 `M5a_Draft` 核验草稿后、进入 `M5b_Publish` 前将 `authorization_source: 'auto'` 写入 `publish_authorizations`（绑定 `target_shop_id`、`batch_id`、`draft_ids` 与 `snapshot_draft_ids`），将批次推进为 `confirmed` 并初始化过程逐件记录与报表。
   - `commitJobTransition` 与非托管 `completeStage` 在 `publish_policy === 'auto'` 且 `publishEnabled === true` 时完成 `M5a_Draft -> M5b_Publish` 自动衔接；若 `publishEnabled === false`，拒绝 `continue`（409）并将任务停在 `awaiting_publish_confirm`，已授权的 `auto` 任务在重启/开关恢复前后均完整保留 `publish_policy` 与原 `publish_authorizations` 范围。
   - `resolveApproval` 重新确认范围漂移时清理被取消勾选商品遗留的 `pending` 行，避免阻塞定稿。
3. **n8n 编排流与本地看板表单/视图**（[workflow-orchestrator.json](../../../n8n/workflow-orchestrator.json)、[stage-m5a-draft.json](../../../n8n/stage-m5a-draft.json)、[views.ts](../../../src/dashboard/views.ts)、[router.ts](../../../src/dashboard/router.ts)）：
   - 主编排流末尾（`HTTP: 读取任务汇总报告` 之后，含定时预设 `N8N_PIPELINE_PRESET` 启动）及独立草稿流（`HTTP: 提交独立阶段流转` 之后）在检测到 `publish_policy === 'auto'` 且环境允许正式上架时自动触发 `/webhook/stage-m5b-publish`；关停 `M5b` 走完全一致的 `runM5bPublish` 检查点、核验、范围漂移阻断、多批隔离与人工对账报表流程。
   - 看板新建表单提供显式 `自动上架` 单选（`publishEnabled: false` 时禁用并返回 `400`），详情页展示 `自动授权` 来源、过程与定稿报表及对账入口。

### 验证结果
- `./node_modules/.bin/tsc --noEmit` 与 `./node_modules/.bin/tsx scripts/lint-n8n.ts` 通过（8 个工作流）。
- `./node_modules/.bin/vitest run --exclude tests/integration/dashboard.test.ts`：21 个测试文件 / 97 个测试全部通过（含新增 [publish-policy.test.ts](../../../tests/unit/publish-policy.test.ts) 与 `n8n-orchestration.test.ts` 三策略对比、范围漂移拦截、开关关闭恢复保留及复原测试）。
- `./node_modules/.bin/vitest run tests/integration/dashboard.test.ts`：21/22 通过（新增 `auto` 模拟模式、禁用守卫与真机链路自动授权+过程/定稿对账全部通过；仅剩既有基线失败 `cancels M1_Discover paused_captcha job from dashboard and dequeues waiting job`）。
- 隔离 Mock n8n 全链路 `run-mock.sh` 退出码 `0` 全部通过。
- 隔离真实 n8n 端到端验证（同流水线 `draft_only` / `manual_review` / `auto` 对比、定时预设载荷 `publish_policy: 'auto'` 及 `publishEnabled: false` 守卫）：`T09_REAL_N8N_OK on(draft=done,review=awaiting_publish_confirm,auto=done,submits=1) off(halted=awaiting_publish_confirm,submits=0)`。
