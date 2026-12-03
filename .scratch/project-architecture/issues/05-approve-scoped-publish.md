# 05: 在看板按商品范围审批上架

Status: resolved
Type: task
Blocked by: 04

**What to build:** 获授权的本地操作人在任务详情核对目标店铺、铺货批次和具体草稿商品后，可以批准正式上架或保留草稿。批准记录保存核对过的范围。n8n 在收到批准后派发 M5b，Worker 在提交前校验当前范围和环境开关。

## Acceptance criteria

- [x] 看板展示可审批草稿及其目标店铺、铺货批次和商品。获授权的操作人选择保留草稿后，任务结束且不提交上架。
- [x] 环境允许正式上架时，批准仅触发已授权商品的提交。关闭环境开关后，已批准任务也不会向抖店发起提交。
- [x] 批准后新增商品、更换目标店铺或更换铺货批次时，未获批准的范围不会提交，完成重新确认后才可继续。
- [x] 同一授权范围内的重试复用已保存的授权。重复审批不会扩展授权范围，外部请求中的身份字段不能授予本地看板操作权限。

## Answer

已实现基于目标店铺、铺货批次和具体草稿商品 ID 的上架授权范围校验与看板审批流程：

- **授权落库与范围校验**：在 [schema.sql](../../../schema.sql) 新增 `publish_authorizations` 表（含已批准子集 `draft_ids_json` 与审批时批次全量快照 `snapshot_draft_ids_json`），在 [initialize-schema.ts](../../../src/store/initialize-schema.ts) 为历史已审批批次补充向后兼容回填；新增 [publish-authorization.ts](../../../src/domain/publish-authorization.ts) 校验未授权批次（`unapproved_batch`）、批准后新增商品（`added_drafts`）、目标店铺变更（`target_shop_changed`）与已授权商品缺失（`missing_authorized_drafts`）。
- **审批、重试、重确认与执行保护**：[task-store.ts](../../../src/store/task-store.ts) 持久化作用域授权并在范围变化退回后重确认时写入 `resumed` 阶段日志；[publish-stages.ts](../../../src/runner/publish-stages.ts) 在提交及核验前强制对比当前范围并仅提交/核验 `authorization.draft_ids`；[real-stage-executor.ts](../../../src/runner/real-stage-executor.ts) 与 [live-runner.ts](../../../src/runner/live-runner.ts) 在环境开关关闭时拦截已批准任务的正式上架。
- **接口防伪造、n8n 转发与看板 UI**：[stage-routes.ts](../../../src/api/stage-routes.ts) 强制 `POST /api/jobs` 以 `source: 'integration'` 建单并支持 `POST /api/jobs/:jobId/approve-publish` 的 `scopes` 校验与持久化；[workflow-m5b-publish.json](../../../n8n/workflow-m5b-publish.json) 透传 `scopes`；[dashboard/router.ts](../../../src/dashboard/router.ts) 与 [views.ts](../../../src/dashboard/views.ts) 展示批次、目标店铺与草稿/授权商品明细，支持逐商品勾选审批、范围漂移告警提示及重新确认。
- **验证**：已通过 `tsc --noEmit`、`tsx scripts/lint-n8n.ts`、[publish-authorization.test.ts](../../../tests/unit/publish-authorization.test.ts)、[n8n-orchestration.test.ts](../../../tests/integration/n8n-orchestration.test.ts)（含全部 unit/invariants 共 17 文件 83 项）、[dashboard.test.ts](../../../tests/integration/dashboard.test.ts) 定向用例、`run-mock.sh` 全量脚本及真实 n8n 隔离验证（`T05_REAL_N8N_OK`，覆盖子集审批仅提交 `d1` 与新增 `b3` 漂移退回后重确认上架 `b1,b2,b3`）。
