# douyin-shangjia

基于飞书、n8n、Midscene.js 和网页 ERP 的跨端选品与两阶段铺货系统。

## 本地启动

需要 Node.js 24、pnpm 和 Docker。首次启动时从 `.env.example` 创建 `.env`。将 `openssl rand -hex 32` 的输出填写到 `INTERNAL_API_TOKEN`，并填写模型密钥、飞书应用凭证和群聊白名单 `FEISHU_ALLOWED_CHAT_IDS`。Worker、n8n 和飞书长连接进程共用这一份 `.env`。

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm n8n:up
pnpm n8n:import
```

在本机 n8n 激活 `n8n/` 内的五个工作流。替换旧模板时先停用旧工作流，避免 Webhook 路径重复。飞书应用启用接收消息事件 `im.message.receive_v1` 和互动卡片回调 `card.action.trigger` 的长连接订阅。分别启动 `pnpm dev` 与 `pnpm feishu:bridge`。

默认 `EXECUTION_MODE=mock`。白名单群的任何成员都可以发送选品请求。发起者可在原卡片确认任务、查看阶段进度，并审阅模拟草稿报告。第二个已确认任务会排队，前一任务运行结束或进入草稿审批时会接棒。每个任务仅接受发起者操作原卡片。

飞书长连接先将选品消息交给 Worker 落盘。Worker 向 n8n 转发事件；若尚未收到消息 ID，120 秒后可再次转发。同一事件复用建单结果和飞书发送 UUID。参数缺失时返回补充提示。确认卡片展示补齐默认值后的执行参数。

确认、排队、当前步骤和卡片通知都保存在 SQLite 中。Worker 启动时接续可执行的任务，并独立重试卡片更新。验证码恢复仍需发起人在原卡片确认。ADB 命令异步执行，单条命令超时为 15 秒。

升级时同步更新 Worker、飞书长连接和 n8n 工作流。停止旧进程后使用原执行模式启动，Worker 首次打开旧库时会在事务内升级表结构。请为同时保留的 mock 与 live 任务使用各自的 `DB_PATH`。

## 验收环境

用 `pnpm test:stage M1` 至 `pnpm test:stage M5b` 独立验证各阶段。实跑可使用固定上游样本或从测试飞书群走完整链路。验收环境使用独立的端口、数据库、Chrome 配置和测试店铺。见 [分阶段与真机验收](./docs/acceptance-testing.md)。

## 真机与 ERP 配置

实跑需要已授权的 Android ADB 设备、已通过 CDP 连接且已登录的 Chrome，以及 `.env` 中对应的入口地址。先保持 Mock 验证飞书和 n8n，再切换 `EXECUTION_MODE=live`。M1 保存设备大图预览中识别出的首张主图区域，分辨率取决于设备显示。

为实际使用的 ERP 填写下列变量，将 `<ERP>` 替换为 `MIAOSHOU` 或 `DOUDIAN`。选择器取自已登录的实际页面。

| 变量 | 值 |
| --- | --- |
| `<ERP>_ENTRY_URL` | 可进入整店采集的页面 |
| `<ERP>_SOURCE_SHOP_INPUT_SELECTOR`、`<ERP>_SOURCE_SEARCH_BUTTON_SELECTOR` | 店铺链接输入框和搜索按钮 |
| `<ERP>_SOURCE_SALES_DESC_ROW_SELECTOR` | 销量降序结果中的可选商品行 |
| `<ERP>_SOURCE_ID_ATTRIBUTE`、`<ERP>_SOURCE_CHECKBOX_SELECTOR` | 采集结果行的商品 ID 属性和行内复选框 |
| `<ERP>_SOURCE_SELECTED_COUNT_SELECTOR` | 采集中全局选中数量，元素文本为纯数字 |
| `<ERP>_SAVE_DRAFT_BUTTON_SELECTOR` | 仅保存到草稿箱的按钮 |
| `<ERP>_DRAFT_RECEIPT_READY_SELECTOR` | 本次草稿导入完成后才显示的元素 |
| `<ERP>_DRAFT_RECEIPT_ROW_SELECTOR` | 本次采集成功的回执行 |
| `<ERP>_DRAFT_ID_ATTRIBUTE` | 可在回执、草稿列表及已上架列表中核对的同一商品 ID 属性 |
| `<ERP>_DRAFT_URL`、`<ERP>_PUBLISHED_URL` | 草稿列表及已正式上架商品列表 URL |
| `<ERP>_DRAFT_ROW_SELECTOR`、`<ERP>_PUBLISHED_ROW_SELECTOR` | 两个列表中的商品行选择器 |
| `<ERP>_DRAFT_CHECKBOX_SELECTOR` | 单条草稿行内的复选框 |
| `<ERP>_SELECTED_COUNT_SELECTOR` | 全部页面已选中的商品数量，元素文本为纯数字 |
| `<ERP>_PUBLISH_BUTTON_SELECTOR` | 提交当前选中商品正式上架的按钮 |

审批报告展示实际草稿成功数、失败数，以及每家店一款选店样本的抖音售价带和预估毛利。审批后 Worker 使用回执中保存的 ERP 与商品 ID，逐项记录已核验上架的商品。点击发布后遇到超时、回执延迟或 Worker 中断，批次进入核对流程。发起人可在原卡片选择“核对结果并继续获批批次”。对已提交批次只读取已上架列表，核对齐全后才继续其余获批批次。列表需能展示目标商品；分页或筛选会影响可见性。旧批次缺少稳定商品 ID 时需人工检查。

草稿导入会在点击保存前记录店铺和选中商品。如果 ERP 已接收导入但 Worker 未取得回执，任务进入“ERP 结果待核对”，后续任务也会跳过该店铺。运维人员在 ERP 导入记录中确认本次操作的来源商品及实际产出的草稿 ID 后，可向 Worker 提交 `POST /internal/jobs/<job_id>/reconcile-draft`，使用 `X-Worker-Token` 鉴权。请求格式如下。

```json
{"shop_id":"shop-1","source_ids":["source-1","source-2"],"draft_ids":["draft-1"]}
```

`source_ids` 填写该次操作的全部来源 ID，`draft_ids` 填写核实成功的草稿 ID。确定整批均未导入时可填写空的草稿列表。Worker 校验来源集合后按回执恢复报告，再由发起人审批。旧版中断的导入可能缺少来源记录，此时须根据 ERP 的本次导入记录补全来源清单。

## 核心文档

- [架构](./architecture-plan.md) · [领域词汇表](./GLOSSARY.md) · [SQLite 表结构](./schema.sql) · [验收工单](./tickets.md)
- [SQLite Worker 独占](./docs/adr/0001-sqlite-worker-ownership.md) · [Webhook 异步接力](./docs/adr/0002-webhook-relay-orchestration.md) · [两阶段上架](./docs/adr/0003-midscene-vision-and-web-erp.md)
