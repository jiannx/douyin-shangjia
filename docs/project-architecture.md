# 项目模块图与执行链路

Worker 按任务的 `pipeline` 派发阶段，依据结果继续、暂停、等待审批或结束。阶段结果和任务流转在同一 SQLite 事务中保存。相关设计见 [Worker 编排](./adr/0006-worker-job-orchestration.md) 和 [上架策略](./adr/0005-publish-policy-and-verification.md)。

业务选品口径与比价规则见 [抖音选品到抖店上架流程](./douyin-selection-workflow.md)，命令见 [README](../README.md)。

## 模块图

```mermaid
flowchart TD
    Operator[本机操作人] --> Dashboard
    Integration[外部集成或系统定时器] --> API
    subgraph Worker[Node.js Worker]
      Dashboard[本地看板 /dashboard]
      API[建单和审批接口]
      Orchestrator[任务编排和启动恢复]
      Runner[DeviceRunner 设备排队与时限]
      Stage[阶段执行器 M1 至 M5b]
      Store[TaskStore 状态与事务]
      Dashboard & API -->|任务与授权| Store
      Dashboard & API -->|唤醒| Orchestrator
      Orchestrator -->|查找可执行阶段| Store
      Orchestrator -->|派发| Runner
      Runner --> Stage
      Runner -->|提交结果与流转| Store
    end
    Store --> DB[(SQLite)]
    Stage -->|M1 / M2| Android[Android 抖音 / 拼多多]
    Stage -->|M3 / M5| Chrome[Chrome 1688 / ERP]
    Stage -->|截图与报价| Evidence[本地截图和 JSON]
```

## 模块职责与核心接口

| 模块 | 文件位置 | 职责 |
| --- | --- | --- |
| 任务编排器 | [job-orchestrator.ts](../src/runner/job-orchestrator.ts) | 在建单、人工操作和阶段完成后唤醒调度。启动时优先处理已保存但尚未流转的阶段结果，再派发可执行工作。 |
| HTTP 入口 | [stage-routes.ts](../src/api/stage-routes.ts) | 外部调用经 `POST /webhooks/start-pipeline` 建单，凭证与去重按调用方处理。内部调用经 `POST /api/jobs` 建单，使用 `X-Worker-Token`。 |
| 设备执行器 | [device-runner.ts](../src/runner/device-runner.ts) | Android 与 Chrome 各自串行排队。验证暂停保留受影响设备。Chrome 空闲时支持 M1 期间预取 1688 货源。 |
| 阶段执行器 | [real-stage-executor.ts](../src/runner/real-stage-executor.ts)、[publish-stages.ts](../src/runner/publish-stages.ts) | 连接移动和网页适配器，执行比价、寻源、复制、上架及逐件对账。 |
| 看板 | [router.ts](../src/dashboard/router.ts) | 建单、监控、恢复、审批、查看证据和人工对账。 |
| 任务存储 | [task-store.ts](../src/store/task-store.ts)、[schema.sql](../schema.sql) | 独占 SQLite 写入，管理阶段领取、任务流转、草稿报告和 ERP 检查点。 |

## 阶段之间的数据交接

| 阶段 | 读取输入 | 落盘产物与下游使用方 |
| --- | --- | --- |
| **M1 抖音选品** | 关键词、销量范围、目标数量和时限 | 标题、售价、销量、商品 ID、详情页完整截图，供 M2/M3 图搜与人工核价 |
| **M2 拼多多比价** | M1 详情截图与售价 | 原始报价清单与清洗后有效底价（`FloorPrice`）；M4 可作成本参考，看板展示截图与直链 |
| **M3 1688 寻源** | M1 详情截图 | 1688 候选池、已选店铺与商品 ID（`offerId`）、列表价和图搜证据，供后置比价、M4 筛选及 M5a 复制使用 |
| **M4 毛利筛选** | M1 售价、M3 成本、可选 M2 底价与历史处理记录 | 预估毛利、筛选决定与达标店铺列表；无达标时结束任务 |
| **M5a 草稿复制** | 达标货源、目标店铺和复制模式 | 导入前检查点（`draft_attempts`）、逐件回执、草稿批次（`publish_batches`）与汇总报告 |
| **M5b 正式上架** | 已授权的目标店铺、批次和商品 ID | 提交检查点、逐件核验与对账结果。全部结论明确后定稿上架结果报表 |
