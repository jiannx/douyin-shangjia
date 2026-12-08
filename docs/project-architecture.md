# 项目模块图与执行链路

本页描述当前执行链路。下一版的职责划分、恢复和上架规则及验收场景见[已确认的架构规格](../.scratch/project-architecture/spec.md)。

系统采用 **控制面（n8n）与执行面（本地 Worker）彻底分离** 的架构：

- **n8n（编排控制面）**负责任务入口、按 `pipeline` 动态循环调度、阶段间分支控制（无达标早退、暂停/异常汇合）与人工审批上架触发；
- **Node.js Worker（原子执行面）**提供渠道无关的幂等阶段 API（`/api/stages/:module`）、单机硬件串行锁（`DeviceRunner`）、异步回调重试队列（`callback_outbox`）、本地证据管理与内置看板。

业务选品口径与比价规则见 [抖音选品到抖店上架流程](./douyin-selection-workflow.md)，启动与测试命令见 [README](../README.md)。

## 模块图

```mermaid
flowchart TD
    subgraph Triggers[触发入口]
      Operator[操作人 / 外部渠道 / 定时任务] --> Board[本机任务看板 /dashboard]
      Operator --> Hook[直接调用 n8n Webhook]
    end

    subgraph N8N[Docker n8n 编排控制面]
      Orch[workflow-orchestrator<br/>POST /webhook/start-pipeline]
      S1[stage-m1-discover]
      S2[stage-m2-price-check]
      S3[stage-m3-sourcing]
      S4[stage-m4-enrich]
      S5a[stage-m5a-draft]
      M5b[workflow-m5b-publish<br/>POST /webhook/publish-approved]
      Orch -->|按 pipeline 动态接力| S1 & S2 & S3 & S4 & S5a
    end

    subgraph Worker[Node.js Worker 进程 :3100]
      Dashboard[看板路由与证据视图]
      API[原子阶段路由 /api/*]
      Outbox[CallbackDispatcher<br/>callback_outbox 指数退避重试]
      Runner[DeviceRunner 硬件串行锁与时限]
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

    Hook --> Orch & M5b
    S1 & S2 & S3 & S4 & S5a & M5b -->|HTTP + X-Worker-Token| API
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
    B->>DB: 创建 pending_confirm 任务
    B->>O: POST /webhook/start-pipeline
    O->>W: POST /api/jobs（幂等建单）
    O-->>B: 202 Accepted

    loop 按 job.pipeline 逐阶段执行
        O->>S: POST /webhook/stage-mX（附 parent_resume_url）
        S->>W: POST /api/stages/MX（附 resume_url）
        W-->>S: 202 Accepted
        Note over W: DeviceRunner 串行锁执行并落盘结果
        W->>DB: 保存业务数据、日志与 callback_outbox
        W->>S: POST resume_url（失败指数退避重试）
        S->>O: POST parent_resume_url（附 continue 标志）
    end

    Note over O: M5a 完成后主调度流正常结束，不长挂起

    opt 人工审批正式上架
        U->>B: 核对草稿并点击确认上架
        B->>O: POST /webhook/publish-approved (workflow-m5b-publish)
        O->>W: POST /api/jobs/:id/approve-publish
        O->>W: POST /api/stages/M5b_Publish（附 resume_url）
        W->>O: POST resume_url 返回核验结果
    end
```

## 模块职责与核心接口

| 模块 | 文件位置 | 职责与约束 |
| --- | --- | --- |
| **n8n 动态主调度** | [n8n/workflow-orchestrator.json](../n8n/workflow-orchestrator.json) | 接收 `start-pipeline`，按 `job.pipeline` 动态循环调用对应阶段 Webhook；任一阶段暂停、失败或 M4 无达标店铺时立即早退 |
| **n8n 独立阶段流** | `n8n/stage-m1-discover.json` ~ `stage-m5a-draft.json` | 各自独立可执行（支持验证码后单阶段断点重跑）；耗时阶段用 `HTTP + Wait` 接力，M4 采用 `sync: true` 同步返回 |
| **n8n 审批上架流** | [n8n/workflow-m5b-publish.json](../n8n/workflow-m5b-publish.json) | 独立接收 `publish-approved`，调用审批落盘并派发 `M5b_Publish`，避免主流程长时间挂起 |
| **Worker 原子 API** | [src/api/stage-routes.ts](../src/api/stage-routes.ts) | 提供 `POST /api/jobs`、`GET /api/jobs/:jobId`、`POST /api/stages/:module`、`POST /api/jobs/:jobId/approve-publish`、`GET /api/jobs/:jobId/pause-image/:pauseId`（统一 `X-Worker-Token` 鉴权） |
| **异步回调重试器** | [src/api/callback-dispatcher.ts](../src/api/callback-dispatcher.ts) | 消费 SQLite `callback_outbox`，向 n8n `resume_url` 投递阶段结果，失败按指数退避最多重试 5 次 |
| **设备执行锁** | [src/runner/device-runner.ts](../src/runner/device-runner.ts) | 维护单台 Android 真机与单份 Chrome 会话的串行执行链，并负责 M1 选品总时限保护 |
| **阶段执行与规则** | [src/runner/real-stage-executor.ts](../src/runner/real-stage-executor.ts)、[src/runner/publish-stages.ts](../src/runner/publish-stages.ts)、`src/domain/*` | 组合移动/网页适配器与纯业务规则（底价清洗、1688 排序、毛利去重、ERP 提交前检查点），各阶段通过 SQLite 数据交接并天然支持断点续跑 |
| **本地看板** | [src/dashboard/router.ts](../src/dashboard/router.ts) | 本机只读证据与对账工作台；创建任务、验证码恢复、回执核对与审批上架统一转发对应 n8n Webhook |
| **SQLite 存储** | [src/store/task-store.ts](../src/store/task-store.ts)、[schema.sql](../schema.sql) | 单一 `shangjia.db`（WAL 模式）独占写入，维护任务、候选商品、历史店铺去重、ERP 检查点与回调重试队列 |

## 阶段之间的数据交接

| 阶段 | 读取输入 | 落盘产物与下游使用方 |
| --- | --- | --- |
| **M1 抖音选品** | 关键词、销量范围、目标数量和时限 | 标题、售价、销量、商品 ID、裁切主图与手机原截图；M2/M3 用主图，人工核价看原截图 |
| **M2 拼多多比价** | M1 主图与售价 | 原始报价清单与清洗后有效底价（`FloorPrice`）；M4 可作成本参考，看板展示截图与直链 |
| **M3 1688 寻源** | M1 主图 | 供货店铺 ID、来源商品 ID（`offerId`）、单价与图搜证据；M4 筛选与 M5a 按商品复制依赖该数据 |
| **M4 毛利筛选** | M1 售价、M3 成本、可选 M2 底价与历史处理记录 | 预估毛利、筛选决定与达标店铺列表；无达标时 n8n 主调度流直接结束 |
| **M5a 草稿复制** | 达标货源、目标店铺和复制模式 | 导入前检查点（`draft_attempts`）、逐件回执、草稿批次（`publish_batches`）与汇总报告 |
| **M5b 正式上架** | 已审批草稿批次、ERP 与草稿 ID | 逐项核验已上架 ID（`verified_publications`）并更新批次与店铺状态 |
