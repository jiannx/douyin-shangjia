# 项目模块图与执行链路

n8n 按任务的 `pipeline` 派发阶段，根据执行结果决定继续、暂停、等待审批或结束。Worker 执行阶段，记录结果与证据，校验流转并写入 SQLite。看板读取 SQLite 中已保存的状态。相关设计见 [任务流转 ADR](./adr/0004-n8n-job-transitions.md) 和 [上架策略 ADR](./adr/0005-publish-policy-and-verification.md)。

业务选品口径与比价规则见 [抖音选品到抖店上架流程](./douyin-selection-workflow.md)，启动与测试命令见 [README](../README.md)。

## 模块图

```mermaid
flowchart TD
    subgraph Triggers[触发入口]
      Operator[本机操作人] --> Board[本机任务看板 /dashboard]
      Hook[外部集成]
      Timer[定时预设]
    end

    subgraph N8N[Docker n8n 编排控制面]
      Orch[workflow-orchestrator<br/>POST /webhook/start-pipeline]
      S1[stage-m1-discover]
      S2[stage-m2-price-check]
      S3[stage-m3-sourcing]
      S4[stage-m4-enrich]
      S5a[stage-m5a-draft]
      M5b[workflow-m5b-publish<br/>审批 / 正式上架]
      External[workflow-external-webhook]
      Recovery[workflow-stage-recovery]
      Orch -->|按 pipeline 动态接力| S1 & S2 & S3 & S4 & S5a
      S5a -->|自动上架| M5b
      External --> Orch
    end

    subgraph Worker[Node.js Worker 进程 :3100]
      Dashboard[看板路由与证据视图]
      API[原子阶段路由 /api/*]
      Outbox[CallbackDispatcher<br/>callback_outbox 指数退避重试]
      Runner[DeviceRunner 按设备排队与时限]
      Stage[阶段执行器 M1 至 M5b]
      Rules[业务规则 src/domain/*]
      Store[TaskStore 事务与去重]
      Evidence[截图与报价清单]
      Mobile[Android 适配器]
      Web[Web 适配器]
      Agy[Agy 模型桥接 /agy/v1]

      Board --> Dashboard
      Dashboard -->|建单 / 恢复 / 审批| N8N
      Dashboard -->|只读证据与人工对账| Store
      Dashboard -->|读取截图| Evidence
      API -->|建单 / 准备阶段 / 审批| Store
      API -->|入队执行| Runner
      Runner --> Stage
      Runner -->|阶段结果与日志| Store
      Stage --> Rules
      Stage -->|M1 / M2| Mobile
      Stage -->|M3 / M5| Web
      Mobile & Web --> Evidence
      API -->|回调入队| Outbox
      Outbox -->|POST resume_url| N8N
    end

    Hook --> External
    Timer --> Orch
    S1 & S2 & S3 & S4 & S5a & M5b -->|HTTP + X-Worker-Token| API
    External -->|建单与去重| API
    Recovery -->|补齐流转与派发| API
    Store --> DB[(SQLite shangjia.db)]
    Evidence --> Files[(本地截图和 JSON)]
    Mobile -->|ADB| Android[Android 抖音 / 拼多多]
    Mobile -->|可选| OCR[RapidOCR Python]
    Web -->|CDP| Chrome[Chrome 1688 / ERP]
    Mobile & Web -->|Midscene| Vision[视觉模型接口]
    Vision -.->|本机桥接时| Agy
```

## 跨模块执行流程

```mermaid
sequenceDiagram
    actor U as 发起人 / 外部触发器
    participant B as 本地看板（可选）
    participant O as n8n 主调度流 (Orchestrator)
    participant S as n8n 独立阶段流 (stage-m1..m5a)
    participant W as Worker API & DeviceRunner
    participant DB as SQLite (TaskStore)

    U->>B: 填写条件并选择阶段
    B->>DB: 保存任务及看板归属
    B->>O: POST /webhook/start-pipeline
    O->>W: POST /api/jobs（幂等建单）
    O-->>B: 202 Accepted

    loop 按 job.pipeline 逐阶段执行
        O->>S: POST /webhook/stage-mX（附 parent_resume_url）
        alt 耗时阶段
            S->>W: POST /api/stages/:module（附 resume_url）
            W-->>S: 202 Accepted
            W->>DB: 保存阶段结果与待发送回调
            W->>S: POST resume_url
        else M4 毛利筛选
            S->>W: POST /api/stages/M4_Enrich（sync: true）
            W-->>S: 返回已保存的阶段结果
        end
        S->>W: POST /api/jobs/:jobId/transition
        W->>DB: 校验执行记录并提交任务流转
        S->>O: POST parent_resume_url（回传流转结果）
    end

    Note over O,S: 仅保留草稿时结束。人工审批或自动策略通过独立工作流启动 M5b
```

## 模块职责与核心接口

| 模块 | 文件位置 | 职责与约束 |
| --- | --- | --- |
| **n8n 动态主调度** | [n8n/workflow-orchestrator.json](../n8n/workflow-orchestrator.json) | 接收 `start-pipeline`，按 `job.pipeline` 动态循环调用对应阶段 Webhook；任一阶段暂停、失败或 M4 无达标店铺时立即早退 |
| **n8n 独立阶段流** | `n8n/stage-m1-discover.json` ~ `stage-m5a-draft.json` | 各自独立可执行（支持验证码后单阶段断点重跑）；耗时阶段用 `HTTP + Wait` 接力，M4 采用 `sync: true` 同步返回 |
| **n8n 上架流** | [n8n/workflow-m5b-publish.json](../n8n/workflow-m5b-publish.json) | `publish-approved` 保存人工审批并派发 M5b。自动策略由 M5a 流转保存授权，再调用同一工作流的 `stage-m5b-publish` |
| **n8n 阶段恢复流** | [n8n/workflow-stage-recovery.json](../n8n/workflow-stage-recovery.json) | 定期查询 `GET /api/stage-recovery`，重派待恢复阶段并复用已保存的执行结果 |
| **n8n 外部入口** | [n8n/workflow-external-webhook.json](../n8n/workflow-external-webhook.json) | 将 `external/start-pipeline` 转给 Worker 的 `POST /api/external/jobs` 识别调用方、检查自动上架权限并去重，建单后触发主调度流 |
| **Worker 原子 API** | [src/api/stage-routes.ts](../src/api/stage-routes.ts) | 内部路由用 `X-Worker-Token` 鉴权，负责建单、派发阶段、批准上架和提交任务流转。外部建单路由使用独立的外部凭证 |
| **异步回调重试器** | [src/api/callback-dispatcher.ts](../src/api/callback-dispatcher.ts) | 消费 SQLite `callback_outbox`，向 n8n `resume_url` 投递阶段结果，失败后按指数退避，总计最多尝试 5 次 |
| **设备执行器** | [src/runner/device-runner.ts](../src/runner/device-runner.ts) | 同一设备上的阶段串行，Android 与 Chrome 各自排队。验证暂停时保留受影响设备，另一端仍可执行。Chrome 空闲时支持 M1 期间预取 1688 货源 |
| **阶段执行与规则** | [src/runner/real-stage-executor.ts](../src/runner/real-stage-executor.ts)、[src/runner/publish-stages.ts](../src/runner/publish-stages.ts)、`src/domain/*` | 组合移动/网页适配器与纯业务规则（底价清洗、1688 排序、毛利去重、ERP 提交前检查点），各阶段通过 SQLite 数据交接并天然支持断点续跑 |
| **本地看板** | [src/dashboard/router.ts](../src/dashboard/router.ts) | 展示证据并保存人工对账结论。发起任务、恢复阶段和审批上架时触发对应的 n8n Webhook |
| **SQLite 存储** | [src/store/task-store.ts](../src/store/task-store.ts)、[schema.sql](../schema.sql) | 单一 `shangjia.db`（WAL 模式）独占写入，维护任务、候选商品、历史店铺去重、ERP 检查点与回调重试队列 |

## 阶段之间的数据交接

| 阶段 | 读取输入 | 落盘产物与下游使用方 |
| --- | --- | --- |
| **M1 抖音选品** | 关键词、销量范围、目标数量和时限 | 标题、售价、销量、商品 ID、详情页完整截图，供 M2/M3 图搜与人工核价 |
| **M2 拼多多比价** | M1 详情截图与售价 | 原始报价清单与清洗后有效底价（`FloorPrice`）；M4 可作成本参考，看板展示截图与直链 |
| **M3 1688 寻源** | M1 详情截图 | 1688 候选池、已选店铺与商品 ID（`offerId`）、列表价和图搜证据，供后置比价、M4 筛选及 M5a 复制使用 |
| **M4 毛利筛选** | M1 售价、M3 成本、可选 M2 底价与历史处理记录 | 预估毛利、筛选决定与达标店铺列表；无达标时 n8n 主调度流直接结束 |
| **M5a 草稿复制** | 达标货源、目标店铺和复制模式 | 导入前检查点（`draft_attempts`）、逐件回执、草稿批次（`publish_batches`）与汇总报告 |
| **M5b 正式上架** | 已授权的目标店铺、批次和商品 ID | 提交检查点、逐件核验与对账结果。全部结论明确后定稿上架结果报表 |
