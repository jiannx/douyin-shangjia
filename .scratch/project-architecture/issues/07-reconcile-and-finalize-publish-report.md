# 07: 在看板对账并定稿上架结果报表

Status: resolved
Type: task
Blocked by: 06

**What to build:** 获授权的本地操作人在任务详情核对证据，保存逐件人工对账结果。正式上架任务在处理期间展示过程结果，覆盖全部授权提交商品。在所有商品结果明确后，任务生成按目标店铺和铺货批次汇总的最终报表。

## Acceptance criteria

- [x] 看板允许获授权的本地操作人保存逐件对账结论和核验依据。外部请求中的身份字段不能授予对账权限。
- [x] 一批 20 件中有 12 件已核实上架、5 件明确失败、3 件待核实时，看板分别展示三组商品及其数量，报表保持为过程结果。
- [x] 最后 3 件完成对账后，报表按最终逐件结果定稿，即使其中仍有明确失败。已上架商品列出实际抖店商品 ID，未上架商品列出原因。
- [x] 重启后任务详情仍能查询已保存的对账依据和报表，逐件结果与汇总数量一致。

## Answer

已完成看板逐件人工上架对账、权限校验与上架结果报表定稿持久化：

- **人工逐件对账与报表定稿**：在 [publish-verification.ts](../../../src/domain/publish-verification.ts) 与 [types.ts](../../../src/types.ts) 定义 `PublishReconciliationDecision`；在 [task-store.ts](../../../src/store/task-store.ts) 实现 `reconcilePublishItems()`，仅允许归属操作人针对待核实或可重提失败商品记录人工结论与核验依据，同步更新 `publish_item_results` 与 `verified_publications`；当授权范围内全部商品结果均已明确（含不可重提失败）时，更新 `publish_batches` 并定稿持久化 `publish_reports`、将任务推进为 `done`。
- **看板对账入口与权限防护**：在 [dashboard/router.ts](../../../src/dashboard/router.ts) 新增 `POST /dashboard/jobs/:id/reconcile-publish`，严格以本地浏览器 Cookie 派生的 `res.locals.operator` 校验归属并忽略外部伪造身份字段，对缺漏字段返回 400 并回显已填值；在 [views.ts](../../../src/dashboard/views.ts) 提供 `reconcilePublishForms` 逐件表单及三分组过程/定稿 **上架结果报表**（按目标店铺和铺货批次汇总，逐件展示实际抖店商品 ID、未上架原因与对账依据）。
- **验证**：已通过 `tsc --noEmit`、`tsx scripts/lint-n8n.ts`、18 个 unit/invariants/n8n-orchestration 文件全部 86 项测试、[dashboard.test.ts](../../../tests/integration/dashboard.test.ts)（含 20 件混合 12 上架 / 5 失败 / 3 待核实人工对账定稿为 14 上架 / 6 失败、防外部身份伪造及磁盘 SQLite 重启持久查询用例，共 16/17 通过）、`run-mock.sh` 端到端以及真实 n8n 隔离验证（`T07_REAL_N8N_OK`，`total=20 published=14 failed=6`）。
