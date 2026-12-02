# 抖音选品与自动铺货系统架构方案（定稿）

当前运行链路和模块接口见 [项目模块图与执行链路](./docs/project-architecture.md)。本文保留最初的架构方案。

本方案面向“**抖音选品（男装、销量 10–1000）→ 拼多多以图搜底价 → 1688 以图搜源头店铺 → 抖店批量上架前 30 款**”的跨端电商自动化流程，采用 **飞书 + n8n + Midscene.js + 铺货 ERP（网页端草稿箱）** 的模块化组合。

**配套工程文档索引**：
- 统一领域词汇表：[GLOSSARY.md](./GLOSSARY.md)
- SQLite 数据库建表脚本：[schema.sql](./schema.sql)
- 竖切交付工单清单：[tickets.md](./tickets.md)
- 架构决策记录：[ADR-0001 SQLite 独占](./docs/adr/0001-sqlite-worker-ownership.md) · [ADR-0002 Webhook 异步接力](./docs/adr/0002-webhook-relay-orchestration.md) · [ADR-0003 Midscene 与草稿箱](./docs/adr/0003-midscene-vision-and-web-erp.md)

---

## 1. 已拍板的核心业务与工程规则

1. **M1 抖音选品口径**：进入商品详情页核验销量（10 至 1000）并截取/获取首张高清主图（准确度优先）。
2. **M2 拼多多有效底价（`FloorPrice`）**：以图搜款后剔除异常低价（配件/空盒/低于抖音价 15% 的引流 SKU），取剩余结果的最低有效价。
3. **M3 1688 寻源与去重**：优先筛选“支持一件代发”的厂家，按回头率/综合评分选第 1 家作为 `SupplierShop`，并基于 `supplier_shops` 表执行**全局历史去重**。
4. **M5 铺货上架方式（两阶段提交）**：
   - **`M5a_Draft`**：首期使用 [Midscene.js](https://www.midscenejs.com/zh/) 操作妙手或抖店网页端，采集目标店铺前 30 款**默认进草稿箱（`draft_only: true`）**，输出 `DraftReport` 汇总报告推飞书审批卡片，将 `Job` 置为 `awaiting_publish_confirm` 并正常结束本次执行。
   - **`M5b_Publish`**：用户在飞书点击“确认上架”后，通过独立 Webhook 回调异步触发批量正式上架，避免 `Wait` 节点长挂起。
5. **并发与权限**：单台安卓真机由 `DeviceRunner` 自动入队串行执行。白名单群的任何成员都可以发起任务，每个任务仅接受发起人操作原卡片。
6. **轻量存储**：单一 SQLite 文件（开启 WAL 模式 + `busy_timeout = 5000`），由本地 Worker 内的 `TaskStore` 独占读写，n8n 通过内部 HTTP 接口访问。

---

## 2. 整体技术选型与职责边界

| 层级 | 选用方案 / 产品 | 核心职责 | 后续演进 / 可替换方案 |
| :--- | :--- | :--- | :--- |
| **交互与监控层** | 飞书自建应用机器人 + 互动卡片 | 白名单自然语言触发、参数确认、原地刷新进度、`CaptchaPause` 人工接管 | 同步汇总到飞书多维表格作可视化看板 |
| **编排与状态层** | 自托管 [n8n](https://docs.n8n.io/deploy/host-n8n) + `TaskStore` (SQLite) | n8n 语义转 JSON、Worker 根据持久化的 `Pipeline` 调度、超时保护与告警 | 多机扩展时升级 [n8n Queue Mode](https://docs.n8n.io/deploy/host-n8n/configure-n8n/scaling/enable-queue-mode) + PostgreSQL |
| **跨端 UI 执行层** | [Midscene.js](https://www.midscenejs.com/zh/)（封装为本地 HTTP Worker） | 视觉驱动的 [Android ADB](https://www.midscenejs.com/zh/platforms/android) 与持久化 Chrome 自动化 | `M1` 可切换 [蝉妈妈选品库](https://www.chanmama.com/promotionRank/)；`M3` 可接 [1688 图搜官方 API](https://open.1688.com/api/apidocdetail.htm?id=com.alibaba.product:alibaba.public.image.similar.offer.search-1) |
| **末端铺货上架层** | Midscene 操作 [妙手](https://www.91miaoshou.com/) / 抖店网页端（两阶段） | `M5a_Draft` 采集前 30 款进草稿箱出报告；用户确认后 `M5b_Publish` 异步正式上架 | [妙手开放平台](https://erp.91miaoshou.com/open_platform.html) / [逸淘软件](https://www.1tsoft.com/) / [抖店商品 API](https://op.jinritemai.com/docs/question-docs/92) |

---

## 3. 飞书触发与 n8n 模块化编排

### 3.1 四部分工作流划分

1. **Workflow A（飞书入口与语义解析）**：
   - 接收飞书 [`im.message.receive_v1`](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive?lang=zh-CN)，3 秒内返回 HTTP `200 OK`，由 Worker 校验白名单并通过 `feishu_inbox` 按 `event_id` 持久化续办。
   - n8n 请求 LLM 返回 JSON，Worker 校验阶段依赖、参数和取值范围，持久化确认卡片展示的计划。
   - 调用飞书 [发送消息接口](https://open.feishu.cn/document/server-docs/im-v1/message/create?lang=zh-CN) 发送带“确认 / 取消”按钮的互动卡片并创建 `Job`。
2. **Orchestrator（总调度器）**：
   - 收到 `{ job_id, step_index }` 后异步派发给 Worker，由 Worker 依据 SQLite 的任务状态和 `pipeline` 校验当前阶段（见 [ADR-0002](./docs/adr/0002-webhook-relay-orchestration.md)）。
3. **独立可组合模块（`M1`–`M4` + `M5a_Draft` / `M5b_Publish`）**：
   - 统一入参 `{ job_id, step_index, params }`，业务数据通过 `TaskStore` 按 `job_id` 读写共享。
   - Worker 持久化阶段结果后独立推进任务，并通过固定的 `/stage-result` Webhook 投递卡片通知。验证码暂停由 SQLite 记录，人工操作后重派当前阶段。`M5a_Draft` 完成后推 `DraftReport` 审批卡片，飞书按钮独立触发发布审批。
4. **Sub-Workflow C（飞书进度卡片更新器）**：
   - 取得 `tenant_access_token` 并调用 [`PATCH /open-apis/im/v1/messages/:message_id`](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch?lang=zh-CN) 更新原卡片（`config.update_multi: true`）。

---

## 4. Midscene.js 模型配置

根据 [Midscene.js Model Selection Guide](https://www.midscenejs.com/model-selection) 与 [Use a model API key](https://www.midscenejs.com/model-api-setup)，默认使用 Google Gemini API Key，也可切换到 OpenCode 兼容网关的视觉模型：

```env
# 方案 A：Google Gemini API Key（默认推荐）
MIDSCENE_MODEL_BASE_URL="https://generativelanguage.googleapis.com/v1beta/openai/"
MIDSCENE_MODEL_API_KEY="你的_Gemini_API_Key"
MIDSCENE_MODEL_NAME="gemini-3.5-flash"
MIDSCENE_MODEL_FAMILY="gemini"

# 方案 B：OpenCode Zen / Console（按需切换，必须选视觉模型）
# MIDSCENE_MODEL_BASE_URL="https://opencode.ai/zen/v1"
# MIDSCENE_MODEL_API_KEY="你的_OpenCode_API_Key"
# MIDSCENE_MODEL_NAME="实际调用的视觉模型ID"
# MIDSCENE_MODEL_FAMILY="对应底层模型的family" # 如 gemini / gpt-6 / kimi3 / qwen3
# MIDSCENE_MODEL_PROTOCOL="openai-responses"    # 仅当调用 Responses API 模型时启用
```

---

## 5. 工程质量与执行节奏

- **深模块与可测接缝**：将设备操控与持久化收进 `DeviceRunner` 与 `TaskStore` 两个深模块；`FloorPrice` 清洗、1688 选店排序、毛利过滤、全局去重和飞书卡片拼装全部保持纯函数/接口接缝，使用 Fixture JSON 跑离线单元测试（TDD）。
- **按竖切工单推进**：严格按照 [tickets.md](./tickets.md) 从 **T1（真机探路原型）** 与 **T2（飞书 + n8n + SQLite 最小闭环）** 开始，先拆技术风险，再逐块接入 `M1`–`M5`。
