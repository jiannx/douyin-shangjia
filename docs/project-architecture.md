# 项目模块图与执行链路

Worker 是独立的 Node.js 进程，承载任务看板、队列、选品、审批和 ERP 操作。飞书入口由独立网关和 n8n 容器提供。停掉网关和 n8n 后，仍能通过看板发起和运行任务。已进入人工验证或审批的外部任务需要由发起人从原入口继续。

阶段操作、售价口径及两轮真机比价见 [抖音选品到抖店上架流程](./douyin-selection-workflow.md)。启动见 [README](../README.md)。

## 模块图

```mermaid
flowchart TD
    Operator[操作人] --> Board[本机浏览器]
    Operator --> Feishu[飞书群和原卡片]
    subgraph Connector[可选的飞书入口]
      Feishu --> WS[飞书长连接]
      WS -->|消息事件| Gateway[飞书网关]
      WS -->|卡片操作| N8N[n8n 容器]
      Gateway -->|入站事件和待发通知| N8N
      N8N -->|计划、卡片操作和渲染请求| Gateway
      N8N -->|发卡和更新| Feishu
      Gateway --> GatewayDB[(飞书收件箱和原卡片绑定)]
    end
    subgraph Worker[Node.js Worker 进程]
      Dashboard[看板路由和视图]
      HTTP[通用任务 HTTP 接口]
      Loop[WorkerLoop 领取任务]
      Runner[DeviceRunner 串行执行和超时]
      Stage[阶段执行器 M1 至 M5b]
      Rules[业务规则]
      Store[TaskStore 状态和事务]
      Evidence[截图与报价清单]
      Mobile[Android 适配器]
      Web[Web 适配器]
      Agy[Agy 模型桥接]
      Board --> Dashboard
      Dashboard -->|建单和操作| Store
      HTTP -->|任务操作和待发通知| Store
      Dashboard -->|任务状态改变| Loop
      HTTP -->|任务状态改变| Loop
      Loop -->|领任务| Store
      Loop -->|校验和派发| Runner
      Runner -->|阶段请求| Stage
      Runner -->|阶段日志和状态| Store
      Stage -->|阶段数据和提交记录| Store
      Stage --> Rules
      Dashboard -->|读取取证文件| Evidence
      Stage -->|M1 和 M2| Mobile
      Stage -->|M3 和 M5| Web
      Mobile --> Evidence
      Web --> Evidence
    end
    Gateway -->|任务操作、读取状态、结果和截图| HTTP
    Store --> DB[(SQLite 业务库)]
    Evidence --> Files[(本地截图和 JSON)]
    Mobile -->|ADB| Android[Android 抖音和拼多多]
    Mobile -->|配置后启用| OCR[RapidOCR Python 进程]
    Web -->|CDP| Chrome[Chrome 1688 和 ERP]
    Mobile -->|Midscene| Vision[配置的视觉模型接口]
    Web -->|需要时用 Midscene| Vision
    Vision -.->|选择本机桥接时| Agy
    Agy --> CLI[agy CLI]
    Acceptance[独立阶段验收] -.->|复用执行器，用独立库与上游样本| Runner
```

箭头表示调用、数据访问或事件方向。n8n 的四个模板分别处理飞书指令及参数解析、卡片按钮回调、结果通知转换和原卡片更新。网关使用通用任务接口调用 Worker。Worker 只记录外部入口任务的通知，网关拉取并投递成功后确认。设备视觉模型由 Worker 适配器调用，飞书文本指令解析由 n8n 调用。

## 跨模块执行流程

```mermaid
sequenceDiagram
    actor U as 发起人
    participant B as 本机看板
    participant G as 飞书网关
    participant N as n8n
    participant W as Worker 与业务库
    participant X as 阶段执行器与适配器
    alt 看板任务
        U->>B: 填写条件并提交
        B->>W: 校验参数、建单并进入队列
    else 飞书任务
        U->>G: 长连接接收飞书消息
        G->>G: 保存事件并按事件 ID 去重
        G->>N: 转发指令
        N->>G: 提交解析后的任务计划
        G->>W: 使用预留任务 ID 幂等建单
        W-->>G: 返回任务与归一化参数
        G-->>N: 确认卡片与发卡去重标识
        N-->>U: 在原群发送确认卡片
        N->>G: 登记飞书消息 ID
        U->>G: 点击原卡片确认
        G->>N: 转发卡片回调
        N->>G: 提交卡片操作
        G->>W: 校验原卡片后请求确认任务
    end
    loop Worker 按所选步骤串行执行
        W->>X: 执行 StageRunRequest
        X->>W: 保存业务结果并返回阶段状态
        W->>W: 同一事务记录阶段状态和外部任务待发通知
    end
    par 看板查询
        B->>W: 查询最新进度和结果
        B-->>U: 展示状态与证据
    and 飞书通知交付
        G->>W: 读取当前任务和待发通知
        G->>N: 请求更新飞书原卡片
        N->>G: 获取按最新状态生成的卡片
        N-->>U: 更新原卡片
        G->>W: 交付成功后确认通知
    end
    opt 待审批或需要人工处理
        U->>W: 从看板操作或由飞书网关代理
        W->>W: 校验当前状态并重新调度
    end
```

Worker 重启后根据业务库恢复当前阶段。已保存的报价和货源按阶段条件复用。`paused_captcha` 会占住任务队列，直到恢复、允许取消或 M1 到期。等待草稿审批和 ERP 回执核对的任务释放队列。M5b 在审批成功后由 Worker 生成并重新调度。

M5a 与 M5b 都先记录准备提交的 ID，再点击外部页面。草稿结果未明时以来源商品和 ERP 实际状态登记回执。发布结果未明时按已审批的草稿 ID 查询目标店铺的已上架列表。核验到的发布结果逐项保存，其余已获批批次按顺序继续。飞书网关投递通知失败时，Worker 中的待发记录保留。业务阶段按已持久化状态推进。

## 模块职责与接口

| 模块 | 归属职责 | 调用接口与约束 |
| --- | --- | --- |
| 本机看板 | 展示表单、进度、商品、证据和回执，接收页面操作 | 向同进程的 `TaskStore` 查询及提交操作。使用浏览器 Cookie 校验发起人，本机套接字和本机 Host 限制访问 |
| 飞书网关 | 接收长连接事件、保存收件箱和原卡片绑定、生成卡片并上传暂停截图 | 校验群、操作者和原消息，通过通用任务 HTTP 接口发起操作、读取通知和当前截图。独立运行和存储 |
| n8n | 指令解析、发送确认卡片、转发卡片操作、更新飞书卡片 | 通过带 `X-Worker-Token` 的 HTTP 调用飞书网关。阶段调度由 WorkerLoop 执行 |
| WorkerLoop、DeviceRunner | 调度、串行设备执行、M1 时限、递交阶段状态和通知 | 使用 `StageRunRequest` 和 `StageRunResult`。以 `job_id`、`step_index`、阶段名及本次执行记录校验结果 |
| 阶段执行器 | 接收阶段请求，组合业务规则和适配器，把结果按任务及商品写回 | 调用 `MobileAutomationAdapter`、`WebAutomationAdapter` 和 `TaskStore`。各阶段通过已保存的数据交接 |
| 业务规则 | 参数校验、拼多多底价、1688 排序、毛利与去重判定、链接和复制回执校验 | 接收业务数据，返回结果。M4 通过 `ShopHistoryLookup` 查询店铺历史 |
| Android 适配器 | ADB、抖音详情取价与主图、拼多多照片图搜、手机截图与链接 | 返回入选商品或列表报价。封装临时相册图片、页面识别和人工验证异常 |
| Web 适配器 | 已登录 Chrome、1688 图搜、ERP 复制和上架 | 返回候选、草稿回执或已核验商品 ID。提交前调用 `beforeSave` 或 `beforeSubmit` 持久化本次操作 |
| OCR 与视觉模型 | 图片文字识别、界面识别与视觉判断 | RapidOCR 本地返回文本和坐标。Midscene 使用配置的视觉模型。任务状态和审批由 Worker 管理 |
| TaskStore | 维护任务状态、历史店铺与提交去重、草稿批次和通知 | Worker 对业务 SQLite 独占写入。状态、审批、阶段进度和通知按事务管理 |
| 证据文件 | 归档主图、取价原截图、图搜截图和报价清单 | 按任务与商品关联。看板用专用图片路由读取，数据库保存主图及原截图路径 |
| 验收工具 | 隔离验证单阶段或完整流程 | `pnpm test:stage` 通过样本装载上游数据，复用生产执行器。正式任务、验收库及测试店铺各自配置 |

入口见 [看板路由](../src/dashboard/router.ts)、[飞书网关](../src/feishu/gateway.ts)、[Worker 路由](../src/server.ts) 和 [n8n 工作流](../n8n)。执行和存储接口见 [阶段类型](../src/types.ts)、[适配器接口](../src/runner/stage-adapters.ts)、[阶段执行器](../src/runner/real-stage-executor.ts) 和 [TaskStore](../src/store/task-store.ts)。

### 阶段之间的数据交接

| 阶段 | 从哪里读 | 写入的数据及使用方 |
| --- | --- | --- |
| M1 抖音选品 | 关键词、销量范围、目标数量和时限 | 商品标题、普通售价、销量、商品 ID（取到时）、裁切主图和全屏原截图。M2、M3 用裁切主图，人工核价看原截图 |
| M2 拼多多比价 | M1 主图和售价 | 原始列表报价和清洗后底价。M4 在 1688 成本缺失时可用其估算，采购核价可看截图和已验证链接 |
| M3 1688 寻源 | M1 主图 | 供货店 ID、已选来源商品 ID（取到时）、列表单价和候选证据。M4 需要符合条件的供货店，M5a 按商品复制需要已核验来源 ID |
| M4 毛利筛选 | M1 售价、M3 货源及价格、可选 M2 底价、历史处理记录 | 毛利、筛选决定和原因。M5a 读取达标货源 |
| M5a 草稿复制 | 达标来源商品或供货店、目标店铺和复制模式 | 导入检查点、逐项回执、已核验草稿 ID 和批次。审批读取实际草稿批次 |
| M5b 正式上架 | 已审批批次、ERP、目标店铺及草稿 ID | 按 ID 写入正式上架核验结果和批次状态 |

数据库中，`jobs`、`job_step_logs` 和 `douyin_discovery_progress` 记录运行进度。`candidate_items`、`supplier_shops` 持久化阶段业务数据。`draft_attempts`、`publish_batches`、`verified_publications` 记录外部写入及核验。`feishu_inbox` 及卡片绑定属于独立网关库。`worker_notifications` 属于业务库，记录通用的待发通知。字段见 [SQLite 表结构](../schema.sql)。

## 解耦位置与当前共享依赖

| 当前代码接缝 | 变更影响与拆分要求 |
| --- | --- |
| 看板和外部入口共用任务状态机 | 看板用浏览器身份，飞书网关用群和卡片绑定。两者都由 Worker 校验操作适用的任务状态。看板直接调用本进程中的 `TaskStore`，网关只走 HTTP |
| `TaskStore` 同时承担数据读取、状态转换和提交事务 | 阶段仍通过同一个具体存储类交接。若拆分读取和命令接口，保留审批、外部提交检查点及通知落盘的现有事务边界 |
| 抖音和拼多多共用 `MobileAutomationAdapter`，1688 和 ERP 共用 `WebAutomationAdapter` | 平台选择器、页面兼容和本地识别留在对应适配器实现中。若要独立替换找货或 ERP，将平台能力接口分开，同时保留设备串行、登录会话和提交前落盘回调 |
| 暂停取证和通知交付 | 阶段执行器保存暂停原因和截图。网关只读取当前暂停的图片并负责上传飞书，Worker 推进独立于通知成功与否 |
| 看板与阶段共享证据文件和商品 ID 约定 | 报价清单及图片命名由存储模块维护。业务价格和截图复核依靠同一商品 ID 或任务内条目 ID 关联。独立验收证据有单独标记 |

这些接缝可用样本测试替换设备或浏览器。阶段执行由 Worker 串行驱动，飞书网关和 n8n 作为独立进程运行。验收方法见 [分阶段与真机验收](./acceptance-testing.md)。
