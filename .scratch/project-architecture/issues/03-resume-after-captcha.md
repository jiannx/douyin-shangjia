# 03: 验证码解除后继续原任务

Status: resolved
Type: task
Blocked by: 02

**What to build:** 设备阶段遇到验证码时，操作人可在看板查看暂停阶段、设备和现场证据，在对应设备处理后恢复原任务。设备阶段按就绪顺序串行执行，暂停只保留受影响设备的现场。

## Acceptance criteria

- [x] Android 暂停时 Chrome 的就绪阶段可继续执行，Chrome 暂停时 Android 也可继续。两个设备端的自动化动作仍遵循单机串行和就绪顺序。
- [x] 看板和任务读接口显示暂停状态，任务详情保留关联阶段、设备和现场证据。
- [x] 看板确认解除后，由 n8n 恢复原任务的暂停阶段。该阶段成功后继续原流水线剩余阶段，已完成阶段不重复执行。
- [x] 重复触发恢复操作只产生一次可继续的阶段执行，对应设备暂停现场在解除前得到保留。

## Answer

已按设备维度实现验证码暂停隔离、看板详情展示与恢复续跑链路：

- **设备识别与排队隔离**：新增 [stage-device.ts](../../../src/domain/stage-device.ts)（`stageDevice` / `stageDeviceLabel`）并在 [task-store.ts](../../../src/store/task-store.ts) 中按设备追踪 `paused_captcha` 占用；当一台设备暂停时，队列仍保留受影响设备的后续就绪任务，同时允许另一台设备的就绪阶段在单机串行约束下继续执行。
- **暂停详情与现场保留**：[real-stage-executor.ts](../../../src/runner/real-stage-executor.ts)、[stage-routes.ts](../../../src/api/stage-routes.ts) 与 `TaskStore.describeJob` 保留暂停阶段、设备、时间与截图路径，看板 [views.ts](../../../src/dashboard/views.ts) 展示暂停阶段、受影响设备及截图证据（无截图时展示回退提示）。
- **单次恢复与剩余流水线续跑**：[dashboard/router.ts](../../../src/dashboard/router.ts) 为恢复请求携带 `step_index` 并复用 `STAGE_WEBHOOK_PATH` 触发 n8n，`TaskStore` 仅允许单次从 `paused_captcha` 恢复为 `running`；[stage-m1-discover.json](../../../n8n/stage-m1-discover.json)、[stage-m2-price-check.json](../../../n8n/stage-m2-price-check.json)、[stage-m3-sourcing.json](../../../n8n/stage-m3-sourcing.json) 与 [stage-m4-enrich.json](../../../n8n/stage-m4-enrich.json) 在独立阶段提交成功后自动准备并派发剩余流水线阶段而不重跑已完成阶段。
- **验证**：[stage-device.test.ts](../../../tests/unit/stage-device.test.ts)、[n8n-orchestration.test.ts](../../../tests/integration/n8n-orchestration.test.ts)、`run-mock.sh` 端到端脚本及真实 n8n 隔离验证均已通过（核对 `calls=M1_Discover,M1_Discover,M3_Sourcing,M4_Enrich,M5a_Draft`）。
