# ADR-0003 · 跨端执行采用 Midscene.js，ERP 复制与正式上架分阶段

- **状态**：已采纳
- **日期**：2026-12-01

## 背景

抖音、拼多多 App 与 1688、妙手/抖店后台横跨移动端与 Web 端，传统逆向抓包和 XPath/控件脚本在平台改版和反爬升级时维护成本极高；同时直接对接 [妙手开放平台](https://erp.91miaoshou.com/open_platform.html) 或 [抖店开放平台商品 API](https://op.jinritemai.com/docs/question-docs/92) 存在开发者资质申请与类目属性映射的前期门槛。

## 决策

1. 移动端通过 Android ADB、网页端通过 Chrome CDP 执行。使用 Midscene.js 提供视觉识别和操作，结合页面元素、Android 界面树和本地 OCR 读取可直接取得的数据。
2. 单台 Android 真机由 `DeviceRunner` 排队管理，避免多任务抢占屏幕。
3. ERP 通过网页操作，复制与正式上架分开。`M5a_Draft` 保存复制结果与汇总报告，`M5b_Publish` 再提交获得授权的商品。两阶段之间可以保留证据供操作人核对，人工审批可以在主调度结束后触发。上架策略、授权和核验见 [ADR-0005](0005-publish-policy-and-verification.md)。

## 取舍与后果

- 网页操作绕开了初期开放平台资质与类目映射的实施门槛。操作结果仍依赖页面状态和已登录的会话。
- 视觉模型调用产生费用和延迟。能通过页面元素、界面树或 OCR 稳定识别的信息可直接读取。
