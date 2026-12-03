# Glossary（领域词汇表）

本项目所有代码变量、SQLite 表/字段、n8n 工作流、HTTP 契约与看板文案统一使用以下术语，避免同义词混用。

| 术语（英文标识） | 中文含义 | 精确定义与边界 |
| :--- | :--- | :--- |
| **`Job`** | 任务 | 经由本地看板、定时任务或外部 Webhook 发起的一次自动化选品/铺货跑批，对应 `jobs` 表。 |
| **`Pipeline`** | 执行流水线 | `Job` 内的有序 `Stage` 数组（声明式 JSON），由 n8n `workflow-orchestrator` 按顺序动态调度。 |
| **`Stage`** | 阶段 / 模块 | 单个原子执行单元，包含 `M1_Discover`、`M2_PriceCheck`、`M3_Sourcing`、`M4_Enrich`、`M5a_Draft`（进草稿箱出报告）与独立审批触发的 `M5b_Publish`（正式上架）。 |
| **`Orchestrator`** | 动态主调度流 | `n8n/workflow-orchestrator.json`，负责建单并按 `Pipeline` 循环调用各独立阶段 Webhook，统一处理早退与异常汇合。 |
| **`CandidateItem`** | 候选商品 | `M1_Discover` 从抖音商品详情页核验通过（默认销量 10 至 1000）并保存主图及原截图后落库的商品记录，对应 `candidate_items` 表。 |
| **`FloorPrice`** | 有效底价 | `M2_PriceCheck` 在拼多多以图搜款结果中，剔除异常低价（配件/空盒/低于抖音价 15% 的引流 SKU）后取到的最低有效价格。 |
| **`SupplierShop`** | 源头店铺 | `M3_Sourcing` 在 1688 以图搜款中筛选出“支持一件代发”且回头率/综合评分第 1 的目标工厂店铺，对应 `supplier_shops` 表，支持**全局历史去重**。 |
| **`PublishBatch`** | 铺货批次 | 对应 `publish_batches` 表，记录 `M5a_Draft` 将目标货源推入草稿箱并生成汇总报告，以及人工审批后 `M5b_Publish` 批量正式上架并核验的完整生命周期（`drafted` → `confirmed` → `published`）。 |
| **`DraftReport`** | 草稿汇总报告 | `M5a_Draft` 完成后生成的审批摘要（含命中店铺、草稿成功/失败数、下架/失败明细、价格带、平均毛利率与异常提示）。 |
| **`DeviceRunner`** | 设备执行器 | 本地 Worker 内封装单机 Android ADB / Chrome CDP 串行互斥锁、M1 总时限控制与视觉执行的深模块。 |
| **`TaskStore`** | 任务存储层 | 本地 Worker 内独占 SQLite（WAL 模式）读写、历史去重与 ERP 提交前检查点事务的深模块。 |
| **`CallbackOutbox`** | 异步回调重试队列 | SQLite `callback_outbox` 表与 `CallbackDispatcher`，负责在阶段完成后向 n8n `resume_url` 投递结果并在瞬断时按指数退避重试。 |
| **`CaptchaPause`** | 验证码挂起 | 执行过程中检测到滑块/登录/解锁风控时触发的暂停状态：保存现场截图并回调 n8n 中止后续阶段，待人工处理后由单阶段 Webhook 断点续跑。 |
