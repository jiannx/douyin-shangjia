# Web automation gotchas

以下是配置和源码难以说明的平台运行行为。改动对应自动化前先核对。

## Chrome 标签页

- 切换操作多个标签页（如 `batch` / `batchLog`）前先调用 `bringToFront()`。后台标签的 `requestAnimationFrame` 可能被节流，导致 Playwright 点击稳定性检查停住。

## 抖店后台

- `/ffa/g/draft` 草稿箱没有批量上架按钮。批量上架入口是 `/ffa/g/list?tab=offline`，已上架核验入口是 `/ffa/g/list?tab=online`。
- 商品列表（`/ffa/g/list`）用 `tbody tr.ecom-g-table-row[data-row-key]` 标识商品 ID；但草稿箱（`/ffa/g/draft`）的 `data-row-key` 仅为行序号（`1`、`2`…），真实商品 ID 在行文本 `ID:<数字>`（`.style_productId__*`）中，读取行 ID 时需回退提取。
- 复选框要点外层 `label.ecom-g-checkbox-wrapper`；直接对内层 `<input>` 调用 `setChecked` 不会更新 React 状态。选中计数器 `#selectedNum` 显示 `已选1条`。
- 点“批量上架”后，“上架提醒”弹窗的确认按钮文案是“上架”。确认后等弹窗隐藏再关闭页面。商品进入 `?tab=online` 有 1–6 秒异步延迟。
- 抖店商品列表默认 `20 条/页`，分页器为 `.ecom-g-pagination`，每页条数选择器为 `.ecom-g-pagination-options-size-changer`，下一页按钮为 `.ecom-g-pagination-next`（禁用时带 `aria-disabled="true"`）。
- 抖店商品列表出现 `tbody tr[class*="bufferTr"]` 时使用虚拟滚动。实测每页 20 件时初始只渲染 8 行，勾选引发的滚动会改变行数和行序。可在商品 ID 搜索框输入英文逗号分隔的 ID 后按回车。M5b 每组最多查 5 件，先查齐审批范围，再逐组核对行 ID、勾选状态与全局计数。
- 抖店和超级店长的数字店铺 ID 默认都在隐藏节点，默认校验读取顶栏可见店铺名称。本地 3100 Worker 用 `pnpm dev` 启动，`src/` 或 `schema.sql` 变更后自动重启。修改 `.env` 或使用 `pnpm start` 时需手动重启。重试真实任务前用 `pnpm status` 确认服务已就绪。

## 超级店长搬家

- `dywebs.cjdz.com` 登录过期时不会跳转 `/login` 或清 Cookie，而会清空 `localStorage.userInfo`（`sid`、`loginName`、`shopId` 为空）并隐藏 `.header-right`。
- 搬家模板 `dc-template/get` 异步返回时会回写单选状态（前端初始默认“上架商品”，服务端模板默认可能为“上架商品”或“下架商品”）。`draft_only` 任务选“放至草稿箱”，`manual_review`/`auto` 任务选“下架商品”并在 `?tab=offline` 核验，与 M5b 闭环衔接。
- 「提交复制」只传 `templateId` 而不传页面未保存的 `pushType` 单选值；切换「上架设置」单选后必须点击「保存」并等待 `POST /dc-template/add`（`retCode === "0000"`）落盘，否则后端仍按旧模板设置发布（如旧模板是“上架商品”，商品会进入 `/ffa/g/list?tab=all` 待审核而不进草稿箱）。
