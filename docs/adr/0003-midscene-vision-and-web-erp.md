# ADR-0003: 跨端执行采用 Midscene.js 视觉驱动，首期 M5 操作网页端进草稿箱

- **状态**：已采纳
- **日期**：2026-12-01

## 背景

抖音、拼多多 App 与 1688、妙手/抖店后台横跨移动端与 Web 端，传统逆向抓包和 XPath/控件脚本在平台改版和反爬升级时维护成本极高；同时直接对接 [妙手开放平台](https://erp.91miaoshou.com/open_platform.html) 或 [抖店开放平台商品 API](https://op.jinritemai.com/docs/question-docs/92) 存在开发者资质申请与类目属性映射的前期门槛。

## 决策

1. 跨端 UI 操作统一采用字节跳动开源的 [Midscene.js](https://www.midscenejs.com/zh/)（支持 [Android ADB](https://www.midscenejs.com/zh/platforms/android) 与 Web 浏览器），默认接入 Google Gemini API Key（或 OpenCode 兼容视觉模型，详见 [Midscene 模型配置文档](https://www.midscenejs.com/model-api-setup)）。
2. 单台安卓真机由 `DeviceRunner` 内部串行队列管理，新任务自动排队，避免多任务抢占屏幕。
3. 首期 M5 采用**两阶段异步上架**：
   - **`M5a_Draft`（进草稿箱 + 输出报告）**：Midscene.js 操作妙手或抖店网页端，采集 `SupplierShop` 前 30 款默认推入草稿箱（`draft_only: true`），生成 `DraftReport` 并通过飞书互动卡片推送审批按钮；随后将 `Job` 标记为 `awaiting_publish_confirm` 并**正常结束本次工作流执行**（避免 n8n `Wait` 节点长时间挂起丢上下文）。
   - **`M5b_Publish`（确认后异步上架）**：用户审阅报告并在飞书点击“确认上架”后，通过独立 Webhook 回调按 `job_id` / `batch_id` 唤醒 `M5b_Publish`，将草稿箱对应批次批量提交正式上架并更新为 `published`。

## 取舍与后果

- **收益**：极大降低选择器维护成本和初期 API 申请阻塞；“进草稿箱出报告 → 人工确认 → 一键正式上架”既守住店铺风控底线，又保留完整自动化闭环，且彻底规避长时间挂起 `Wait` 节点的稳定性风险。
- **代价**：视觉模型调用会产生一定 Token 成本和单步延迟（约 1–3 秒/步）；进入详情页核验销量会比列表页略慢，但换来更高的数据准确度。后续单量放大后，可将 `M1` 切换为蝉妈妈导出、将 `M5` 升级为官方 API，不影响上下游模块。
