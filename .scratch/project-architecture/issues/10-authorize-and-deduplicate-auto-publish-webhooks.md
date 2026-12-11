# 10: 外部 Webhook 自动上架授权与去重

Status: resolved
Type: task
Blocked by: 09

**What to build:** 外部集成使用独立于 Worker 内部凭证的 Webhook 凭证建单并取得任务 ID。获授权的调用方可在建单时显式选择自动上架。自动上架请求使用调用方与稳定 `event_id` 去重，超时重发或并发重发可取得同一个任务。

## Acceptance criteria

- [x] 调用方身份来自已验证的外部凭证。只有获授权、显式选择自动上架、提供 `event_id` 且环境开启的请求可以创建自动上架任务。
- [x] 同一调用方以相同 `event_id` 重发原参数，或并发发送相同请求，返回同一任务 ID。任务读接口只有一个对应任务，设备替身对其中每个批次只收到一次上架提交。
- [x] 同一调用方复用 ID 并改变影响执行、上架策略或授权范围的参数时，返回冲突。不同调用方使用相同 ID 时，各自独立去重。
- [x] 任务的持久化策略与本地自动上架一致。恢复后仍可按原任务 ID 查询实际状态和逐件结果。

## Answer

### 核心改动
1. **独立外部 Webhook 凭证与规范指纹域模块**（[webhook-auth.ts](../../../src/domain/webhook-auth.ts)、[.env.example](../../../.env.example)）：
   - 通过 `EXTERNAL_WEBHOOK_CLIENTS_JSON` 配置多外部调用方（`caller_id`、`token`、`allow_auto_publish` 及可选 `allowed_target_shop_ids`），启动或解析时拒绝与 `INTERNAL_API_TOKEN` 相同、重复 `caller_id` 或重复 `token` 的配置。
   - `authenticateExternalWebhookCaller` 使用常时间 SHA-256 `timingSafeEqual` 比对并显式拒绝内部凭证；`canonicalWebhookFingerprint` 键排序哈希规范覆盖 `raw_prompt`、标准化阶段参数、`publish_policy` 与 `target_shop_id`。
2. **草稿目标店铺绑定、SQLite 去重表与事务级防重**（[schema.sql](../../../schema.sql)、[pipeline.ts](../../../src/domain/pipeline.ts)、[publish-stages.ts](../../../src/runner/publish-stages.ts)、[task-store.ts](../../../src/store/task-store.ts)）：
   - `M5a_Draft` 支持校验并透传 `target_shop_id`，`runM5aDraft` 在按链接复制前核对实际 ERP 目标店铺是否与任务授权目标店铺一致。
   - 新增 `webhook_requests (caller_id, event_id)` 主键表与 `TaskStore.createOrDeduplicateWebhookJob`，在 `BEGIN IMMEDIATE` 事务内对 `(caller_id, event_id)` 原子执行去重或冲突拦截，生成调用方隔离的 `job_id` 并持久化 `owner_id = 'webhook:' + caller_id`。
3. **Worker 与 n8n 外部 Webhook 接口**（[stage-routes.ts](../../../src/api/stage-routes.ts)、[server.ts](../../../src/server.ts)、[workflow-external-webhook.json](../../../n8n/workflow-external-webhook.json)、[lint-n8n.ts](../../../scripts/lint-n8n.ts)）：
   - Worker 暴露 `POST /api/external/jobs`（内部令牌 + 外部凭证双重核验）和 `GET /webhooks/jobs/:jobId`（仅接受独立外部凭证并按 `webhook:<caller_id>` 隔离返回任务状态与逐件结果）。
   - 仅当外部调用方 `allow_auto_publish === true`、显式指定 `publish_policy: 'auto'`、提供非空 `event_id`、符合 `allowed_target_shop_ids` 且环境 `publishEnabled === true` 时才创建自动上架任务；忽略请求体伪造的 `owner_id` / `source` / `job_id`。
   - n8n 新增 `workflow-external-webhook.json`（`/webhook/external/start-pipeline`），首次建单返回 `202` 并派发主调度流，幂等重放返回 `200` 不重复派发，凭证失败/无权/冲突/参数错误精准返回 `401`/`403`/`409`/`400`。

### 验证结果
- `./node_modules/.bin/tsc --noEmit` 与 `./node_modules/.bin/tsx scripts/lint-n8n.ts` 通过（9 个工作流）。
- `./node_modules/.bin/vitest run --exclude tests/integration/dashboard.test.ts`：22 个测试文件 / 101 个测试全部通过（含新增 [webhook-auth.test.ts](../../../tests/unit/webhook-auth.test.ts) 与 `n8n-orchestration.test.ts` 权限、开关、5 并发去重、参数变更冲突、跨调用方隔离、防伪造与重启持久查询测试）。
- `./node_modules/.bin/vitest run tests/integration/dashboard.test.ts`：21/22 通过（仅剩既有基线失败 `cancels M1_Discover paused_captcha job from dashboard and dequeues waiting job`）。
- 隔离 Mock n8n 全链路 `run-mock.sh` 退出码 `0` 全部通过（9 个工作流正常导入发布）。
- 隔离真实 n8n 外部 Webhook 端到端验证（`publishEnabled=false` 拒绝 `409`、凭证隔离 `401` / 权限 `403` / 缺 `event_id` `400`、5 并发 + 事后重放去重仅提交设备 1 次、改参 `409` 冲突、跨调用方独立建单、Worker 重启后 `GET /webhooks/jobs/:jobId` 隔离查询）：`T10_REAL_N8N_OK alpha=job_356a4da7-9659-52fb-c56a-6ae1122f57e5 beta=job_8ccd005b-f90b-9338-3a24-f0277ff1c17b submits=2`。
