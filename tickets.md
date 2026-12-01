# Tracer-Bullet Tickets（竖切工单清单）

参照 [mattpocock/skills](https://github.com/mattpocock/skills) 的竖切示踪弹原则拆分：每张工单都打通自身涉及的端到端层级，完成后可独立运行和演示，并明确标注阻塞依赖与可测接缝（Seam）。

---

## T1: Midscene.js + Gemini 真机探路原型（Prototype）

- **类型**：Prototype（一次性验证，先拆最大技术风险）
- **Blocked By**：无
- **目标**：在搭 n8n 与飞书前，验证 [Midscene.js](https://www.midscenejs.com/zh/) + Gemini API Key 通过 ADB 控制安卓真机执行核心视觉动作的准确率、单条耗时与验证码触发率。
- **范围**：
  1. 初始化最小 Node/TS 验证脚本，配置 Gemini `.env`（`MIDSCENE_MODEL_FAMILY="gemini"`）。
  2. 跑通抖音搜索“男装” → 进详情页核验销量（10 至 1000）→ 保存首张高清主图（连续跑 3 款）。
  3. 跑通 `adb push` 主图 → 拼多多以图搜款 → 提取前 10 个结果价格列表 JSON。
- **验收标准**：
  - 成功跑通 3 条真实商品，输出实测平均耗时、估算 Token 成本及风控/验证码观察记录。
  - 若真机抖音详情页耗时或风控不可接受，立刻在此阶段决定是否将 `M1` 默认源改为蝉妈妈导出。

---

## T2: 飞书 ↔ n8n ↔ Worker 最小闭环（Tracer Bullet）

- **类型**：Tracer Bullet（可独立演示的端到端骨架）
- **Blocked By**：无（可与 T1 并行）
- **目标**：先用 Mock 执行器打通“飞书自然语言下单 → 确认卡片 → 队列排队 → 卡片原地刷进度 → 完成汇总”的完整控制面。
- **范围**：
  1. 实现 `TaskStore`（基于 `schema.sql`，WAL 模式）+ 本地 HTTP Worker 服务（`/internal/*` 与 Mock `/worker/*` 接口）。
  2. 实现 `DeviceRunner` 串行队列锁（验证同时发 2 个 `Job` 时第 2 个自动进入 `queued` 并在第 1 个结束后自动启动）。
  3. 搭建 n8n `Workflow A`（飞书接收事件 + `event_id` 去重 + 白名单校验 + LLM Structured Output + 确认卡片）、`Orchestrator`（声明式 `pipeline` 接力）与 `Sub-Workflow C`（飞书卡片 `PATCH` 刷新）。
- **可测接缝（TDD）**：
  - `TaskStore` 状态机流转、事件去重与排队出队逻辑（纯单元测试，不依赖飞书/真机）。
  - 飞书卡片 JSON 拼装器（校验 `update_multi: true` 与各阶段状态渲染）。
- **验收标准**：
  - 在飞书白名单群聊发一句自然语言，收到参数确认卡片；点“确认”后同一张卡片自动依次刷新 5 个阶段直至“已完成”。

---

## T3: 接入 M1–M3 真实执行与验证码人工接管

- **类型**：Vertical Slice
- **Blocked By**：T1、T2
- **目标**：将 T2 中的 Mock 替换为真实 Midscene.js 执行，并跑通 `CaptchaPause` 人工接管闭环。
- **范围**：
  1. `M1_Discover`：接真机抖音详情页核验销量（10 至 1000）并保存高清主图。
  2. `M2_PriceCheck`：接真机拼多多以图搜款，实现 `FloorPrice` 异常低价剔除算法并写库。
  3. `M3_Sourcing`：接持久化 Chrome（Playwright/Midscene）在 1688 以图搜款，筛选支持一件代发 + 回头率/综合评分第 1 的 `SupplierShop`。
  4. `CaptchaPause`：Worker 检测到滑块/登录异常时截屏回调 n8n → 飞书卡片附截图与“已处理，继续”按钮 → 点击唤醒 `Wait` 节点继续执行。
- **可测接缝（TDD）**：
  - `FloorPrice` 清洗算法（用包含配件/空盒/引流假低价的 Fixture JSON 做单测）。
  - 1688 店铺排序与 `shop_id` 解析器（纯函数单测）。
- **验收标准**：
  - 从飞书触发一次真实选品任务（`limit: 5`），成功在 SQLite 中落盘 `CandidateItem`、`FloorPrice` 与 `SupplierShop`，并完成至少 1 次模拟或真实 `CaptchaPause` 恢复演练。

---

## T4: 接入 M4 利润清洗/全局去重 + M5 两阶段铺货（草稿出报告 → 确认后正式上架）

- **类型**：Vertical Slice
- **Blocked By**：T3
- **目标**：打通选品到正式上架的最后一公里，实现“自动采集进草稿箱 → 飞书推汇总报告 → 人工点确认 → 异步触发正式上架”的安全闭环。
- **范围**：
  1. `M4_Enrich`：毛利率计算过滤 + 查询 `supplier_shops` 做**全局历史去重** + 可选 LLM 标题重组。
  2. `M5a_Draft`：Midscene.js 驱动持久化 Chrome 登录妙手或抖店网页端，输入 `SupplierShop` 链接采集前 30 款推入**草稿箱（`draft_only: true`）**，写入 `publish_batches`（状态 `drafted`），生成 `DraftReport`（命中店铺、草稿成功/失败数、价格带、平均毛利、异常项）推送飞书审批卡片，将 `Job` 设为 `awaiting_publish_confirm` 并正常结束当前工作流。
  3. `M5b_Publish`：接收飞书“确认上架 / 仅保留草稿”按钮回调；若确认，则异步触发 Midscene.js 将该 `PublishBatch` 对应的草稿箱商品批量提交正式上架，更新 `publish_batches.status = 'published'` 与 `supplier_shops.publish_status = 'published'`，最后原地刷新飞书卡片为“已正式上架”。
- **可测接缝（TDD）**：
  - `M4_Enrich` 毛利过滤与全局店铺去重逻辑（基于内存 SQLite Fixture 单测）。
  - `DraftReport` 汇总计算与 `PublishBatch` 状态机流转（`drafted` → `confirmed` → `published` / `cancelled`）。
- **验收标准**：
  - 同一 1688 店铺在第二次任务中自动标记 `rejected_duplicate_shop` 跳过；
  - 新店铺成功推入草稿箱并在飞书收到含“确认上架”按钮的 `DraftReport` 卡片；点击确认后成功异步触发正式上架并刷新卡片状态。
