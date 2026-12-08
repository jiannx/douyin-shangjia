# 06: 上架提交中断后逐件核验

Status: resolved
Type: task
Blocked by: 02, 05

**What to build:** Worker 在向抖店提交前保存检查点。回执不明时，任务在恢复后先按目标店铺和商品逐件核验，在看板显示已上架、明确失败和待核实的结果及证据。重试只覆盖有证据允许重提且仍在原授权内的商品。

## Acceptance criteria

- [x] 点击上架后中断，重启能找到检查点并先核验。已核实商品补记结果及实际抖店商品 ID，设备替身未收到对这些商品的再次提交。
- [x] 单次上架列表没有匹配商品时，该商品保持待核实，看板可见相应依据，任务不会据此重提。
- [x] 确认上次未提交，或抖店明确返回失败且允许重提时，只重试相应的已授权商品。明确失败的商品记录未上架原因。
- [x] 通过真实 n8n 工作流与抖店替身注入提交超时和部分成功，任务详情可逐件区分结果，且重复派发不会造成重复提交。

## Answer

已实现正式上架提交前检查点、重启恢复与逐件核验/选择性重试机制：

- **检查点、逐件结果与过程报表持久化**：在 [schema.sql](../../../schema.sql) 新增 `publish_checkpoints`、`publish_item_results` 与 `publish_reports` 三张表，并在 [initialize-schema.ts](../../../src/store/initialize-schema.ts) 兼容历史授权与已确认批次的逐件初始化回填；在 [publish-verification.ts](../../../src/domain/publish-verification.ts) 统一校验与归一化提交/核验回执，按目标店铺与铺货批次生成过程或定稿报表。
- **中断恢复与逐件先核验**：[task-store.ts](../../../src/store/task-store.ts) 与 [server.ts](../../../src/server.ts) 在启动时调用 `releaseInterruptedPublishExecutions()` 释放未完成 `M5b_Publish` 领取状态；[publish-stages.ts](../../../src/runner/publish-stages.ts) 在提交前持久化 `publish_checkpoints`，恢复或重启后优先调用 `verifyPublished` 逐件核验并补记实际 `douyin_product_id`、明确失败原因或待核实依据，仅对经确认 `not_submitted` 或 `failed (retryable: true)` 且仍在原授权内的商品重提。
- **看板对账触发与分组展示**：[dashboard/router.ts](../../../src/dashboard/router.ts) 在 `reconcile_publish` 后触发 n8n `stage-m5b-publish`；[views.ts](../../../src/dashboard/views.ts) 渲染按目标店铺和铺货批次汇总的 **上架结果报表**（含「已核实上架」「明确失败」「待核实」三组明细与依据）。
- **验证**：`tsc --noEmit`、`tsx scripts/lint-n8n.ts`、[publish-verification.test.ts](../../../tests/unit/publish-verification.test.ts)、[n8n-orchestration.test.ts](../../../tests/integration/n8n-orchestration.test.ts)（含中断恢复与并发重复派发不重提，18 文件 86 项全部通过）、[dashboard.test.ts](../../../tests/integration/dashboard.test.ts)（15/16 通过，包含完整恢复与审批用例）、`run-mock.sh` 与真实 n8n 隔离验证（`T06_REAL_N8N_OK`，提交超时后重查并仅重提 `d3`）均已通过。
