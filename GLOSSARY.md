# Glossary（领域词汇表）

本项目所有代码变量、SQLite 表/字段、n8n 节点、HTTP 契约与飞书卡片文案统一使用以下术语，避免同义词混用。

| 术语（英文标识） | 中文含义 | 精确定义与边界 |
| :--- | :--- | :--- |
| **`Job`** | 任务 | 白名单群成员发起的一次自动化跑批，由发起人通过原卡片确认后执行。 |
| **`Pipeline`** | 执行流水线 | `Job` 内的有序 `Stage` 数组（声明式 JSON），决定本次要执行哪些模块及先后顺序。 |
| **`Stage`** | 阶段 / 模块 | `Pipeline` 中的单个原子执行单元，包含 `M1_Discover`、`M2_PriceCheck`、`M3_Sourcing`、`M4_Enrich` 与两阶段上架模块 `M5a_Draft`（进草稿箱出报告）+ `M5b_Publish`（确认后正式上架）。 |
| **`CandidateItem`** | 候选商品 | `M1_Discover` 从抖音商品详情页核验通过（默认销量 10 至 1000）并截取首张高清主图后落库的商品记录，对应 `candidate_items` 表。 |
| **`FloorPrice`** | 有效底价 | `M2_PriceCheck` 在拼多多以图搜款结果中，剔除异常低价（如配件/空盒/低于抖音价 15% 的引流 SKU）后取到的最低有效价格。 |
| **`SupplierShop`** | 源头店铺 | `M3_Sourcing` 在 1688 以图搜款中筛选出“支持一件代发”且回头率/综合评分第 1 的目标工厂店铺，对应 `supplier_shops` 表，支持**全局历史去重**。 |
| **`PublishBatch`** | 铺货批次 | 对应 `publish_batches` 表：记录 `M5a_Draft` 将某个 `SupplierShop` 前 N 款（默认 30 款）推入草稿箱并生成汇总报告，以及用户确认后 `M5b_Publish` 批量正式上架的完整生命周期（`drafted` → `confirmed` → `published`）。 |
| **`DraftReport`** | 草稿汇总报告 | `M5a_Draft` 完成后通过飞书卡片推送的审批摘要（含命中店铺、草稿成功/失败数、价格带、平均毛利率与异常提示），附带“确认上架 / 仅保留草稿”按钮。 |
| **`DeviceRunner`** | 设备执行器 | 本地 Worker 内封装“安卓真机 ADB 串行队列锁 + [Midscene.js](https://www.midscenejs.com/zh/) 视觉执行 + 验证码截屏中断”的深模块。 |
| **`TaskStore`** | 任务存储层 | 本地 Worker 内独占 SQLite（WAL 模式）读写与状态机流转的深模块，对外提供内部 HTTP 接口供 n8n 调用。 |
| **`CaptchaPause`** | 验证码挂起 | 执行过程中检测到滑块/登录风控时触发的暂停状态：截屏上传飞书卡片并挂起 n8n [`Wait` 节点](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait)，等待人工处理后点击恢复。 |
