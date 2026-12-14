# ADR-0007：多目标店铺管理、共享选品拆分子任务与分店隔离执行

- **状态**：已采纳
- **日期**：2026-12-13

## 背景

系统最初围绕单家默认目标店铺（`.env` 中 `DOUDIAN_TARGET_SHOP_NAME` / `DOUDIAN_TARGET_SHOP_ID`）与单个本机 Chrome CDP（`CHROME_CDP_URL`）设计，并将供货店铺去重状态全局保存在 `supplier_shops.publish_status`、以单个 `Job` 承担完整 `M1 -> M5b` 流程。若直接支持多店铺，单 `Job` 无法分别表达不同目标店铺的毛利过滤结果、登录暂停、草稿核对、审批范围与上架对账，而共享 Chrome 与全局去重会导致串店写入和误拦截。

## 决策

1. **目标店铺注册与独立 Chrome Profile（`TargetShop` / `ShopProfile`）**
   - 在运行数据目录维护 `shops.json`（由 `TargetShopStore` 串行读改写、同目录临时文件原子替换；配置损坏直接报错，不静默回退 `.env`）。
   - 在看板 `/dashboard/shops` 提供添加店铺、自动分配本机回环 CDP 端口与独立 `--user-data-dir`、拉起独立 Chrome（`ShopChromeManager`）、扫码登录后经「同步店铺信息」读取并校验抖店商家后台店名及超级店长 `userInfo`（不存储 `sid`）完成绑定。
   - 店铺绑定后不可借重新同步更改为另一家店铺；停用保留历史且仅禁止新写入，已提交未决批次仍允许只读核对。

2. **创建阶段选店 + 共享选品母任务拆分子任务（Parent-Child Fanout）**
   - 仅选中 0 或 1 个店铺时，沿用现有单 `Job` 流水线并绑定 `target_shop_id`。
   - 创建任务时选择 >=2 家店铺时，仅校验完整请求后创建共享上游母任务（`M1_Discover -> M2_PriceCheck(all) -> M3_Sourcing`，多店场景暂不支持整店采集 `whole_shop` 与妙手 ERP），将目标店铺列表、下游步骤和分发策略存入 `fanout_config_json`。
   - 共享上游阶段在 `BEGIN IMMEDIATE` 事务中完成并确认存在可用候选商品时，在同一事务内为每个目标店铺派生独立子任务（`parent_job_id`, `target_shop_id`），通过 `source_item_id` 继承母任务商品、底价与 1688 候选池，再按各自独立流水线执行 `M4_Enrich -> M5a_Draft -> M5b_Publish`。母任务与子任务均禁止再调用 `continueCompletedJob` 追加阶段。

3. **按 `(target_shop_id, supplier_shop_id)` 隔离历史与差异化去重**
   - 新增 `shop_supplier_history` 表替代全局 `supplier_shops.publish_status` 作为主去重依据。
   - `matched_offers` 允许同一目标店从同一供货店复制不同 1688 offer（具体 offer 仍受 `isOfferCopyBlocked` 与同店并发占位约束），而 `shop_top_offers` / `whole_shop` 按 `(target_shop_id, supplier_shop_id)` 拦截且双向保守兼容历史整店占位。

4. **按实际浏览器资源与全局单 ERP 写槽调度**
   - `DeviceRunner` 按资源键（`android`、`chrome:<1688_cdp>`、`chrome:<shop_cdp>`）分别排队；`M5a`/`M5b` 的 ERP 写操作通过单机全局写槽串行防串焦，遇到 `CaptchaDetectedError` 立即释放写槽并仅按实际 `resource_key` 阻塞同资源任务，其余目标店铺继续执行；`list1688ShopTopOffers` 先借共享 1688 锁读清单并释放后，再申请目标店铺写槽。

5. **模板保存与跨页 `M5b` 检查点加固**
   - `cjdz-copy.ts` 严格要求模板保存响应成功且 `retCode === '0000'`，并记录实际落点 `actual_location`；人工草稿对账在 `manual_review`/`auto` 策略下统一接纳预期 `off_shelf` 商品进入后续上架范围。
   - `publishDraftBatch` 在跨页批量上架时于每页点击前调用 `beforeSubmit(matchedOnPage)` 仅登记当页商品进入 `publishing` / `submitted`，避免后续页中断时将未点击的 `pending` 商品误标记为 `unverified`。

## 后果

- 各目标店铺保留完全独立的审批、对账、暂停恢复与重试周期，最大化复用 ADR-0001/0003/0005/0006 状态机。
- 原生子任务仍使用 UUID `job_<UUID>`，母任务详情与看板提供子任务汇总导航，图片/证据接口通过数据库校验证明母子关系后复用母任务 `CAPTURE_DIR` 原始截图与报价文件。
