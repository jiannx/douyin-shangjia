# 04: 按任务保存仅草稿或人工审批策略

Status: resolved
Type: task
Blocked by: 01

**What to build:** 在本地看板或定时预设中选择仅保留草稿或人工审批后上架，策略作为任务的一部分保存。两种策略都生成草稿汇总报告。仅草稿任务保存报告后结束，人工策略在草稿准备好后由 n8n 转入等待审批。

## Acceptance criteria

- [x] 相同流水线采用仅草稿策略时，操作人能查看草稿汇总报告和结束状态，设备替身未收到正式上架提交。
- [x] 开启正式上架且未显式选择其他正式上架策略时，任务默认进入人工审批，任务详情可查看草稿汇总报告。等待审批不要求建单工作流保持运行。
- [x] 定时预设遵循与看板相同的策略语义。重启、恢复和重试沿用任务已保存的策略。
- [x] 从新旧任务混合的 SQLite 记录启动时，历史显式设置 `publish_after_review: false` 的任务按仅草稿处理，原待审批任务继续要求审批，已有结果可查询并供恢复使用。

## Answer

新增 `src/domain/publish-policy.ts` 解析与校验任务级 `publish_policy`（`draft_only` / `manual_review`），并在 `jobs.publish_policy` 持久化。含草稿阶段的任务默认采用 `manual_review`，支持从看板建单表单、`/api/jobs` 与定时预设保存 `publish_policy`，且任务开始后禁止通过阶段参数修改策略；看板审批入口额外阻止 `draft_only` 或非待审批状态提交 `confirm_publish`。两种策略共享 `M5a_Draft` 与 `DraftReport` 草稿汇总报告，`stage-m5a-draft.json` 根据 `publish_policy`（兼容旧 `publish_after_review: false`）决定流转为 `done` 或 `awaiting_publish_confirm`，重启旧库时通过 `TaskStore` 回退映射保留历史任务策略与已保存阶段结果。

集成分支已通过 `pnpm typecheck`、`pnpm lint:n8n`、`tests/integration/n8n-orchestration.test.ts`（含新旧混合数据库迁移与恢复复用测试）、`tests/integration/dashboard.test.ts` 中 `shows the saved draft_only/manual_review` 用例，以及隔离真实 n8n 端到端验收（覆盖看板 `draft_only`、默认 `manual_review` 与定时预设 `publish_policy: "draft_only"`）。全量 Vitest 仍仅剩既有 2 项基线看板测试失败。
