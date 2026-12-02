# douyin-shangjia

基于本机 Worker、Midscene.js 和网页 ERP 的跨端选品与两阶段铺货系统。飞书是可选的任务入口。

## 本地启动

需要 Node.js 24 和 pnpm。从 `.env.example` 创建 `.env` 后，启动 Worker 即可使用本机看板。

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm dev
```

默认 `EXECUTION_MODE=mock`。实跑参数见下文。请为同时保留的 mock 与 live 任务使用各自的 `DB_PATH`。

### 启用飞书入口

飞书入口由独立网关和 n8n 容器提供。n8n 只处理飞书指令解析、卡片操作和消息交付。Worker 启动、排队、真机操作和实际审批均独立运行。

1. 填写飞书应用凭证、群白名单 `FEISHU_ALLOWED_CHAT_IDS`、指令解析模型配置和 `INTERNAL_API_TOKEN`。可用 `FEISHU_PARSE_MODEL_*` 为飞书配置独立的文本模型。内部 token 由 Worker、网关与 n8n 共用，可用 `openssl rand -hex 32` 生成。
2. 启用飞书应用的长连接订阅 `im.message.receive_v1` 和 `card.action.trigger`。用 Docker 启动 n8n，并导入工作流。

   ```bash
   pnpm n8n:up
   pnpm n8n:import
   ```

3. 在 n8n 激活四个模板，并单独运行 `pnpm feishu:bridge`。该命令同时启动网关 HTTP 和飞书长连接。网关默认在宿主机端口 3101，容器通过 `host.docker.internal` 访问。网关通过 `WORKER_BASE_URL` 访问 Worker，默认地址为 `http://127.0.0.1:3100`。

白名单群成员可发指令。网关保存消息、建单请求和原卡片绑定。同一事件重试复用同一个任务 ID 及发卡 UUID，尚未收到飞书消息 ID 时可在 120 秒后再次转发。发起人在原卡片确认开跑、恢复任务及审批。通知和飞书图片上传由网关处理，Worker 继续按 SQLite 状态执行已确认的任务。

升级已有飞书部署时，先停止旧 Worker 和长连接，停用旧 n8n 模板（含「阶段派发」），再启动新版 Worker、导入并激活四个模板、启动网关。Worker 迁移老库后保留旧的飞书绑定及收件箱，网关首次启动从旧库只读导入，随后用独立的 `FEISHU_DB_PATH`（默认 `data/feishu-gateway.db`）。迁移源默认使用 `DB_PATH`，也可通过 `FEISHU_LEGACY_DB_PATH` 指定。新版以是否启动网关控制飞书入口。

## 任务看板（可选，不依赖飞书）

Worker 默认开启内置的 Bootstrap 任务看板（`DASHBOARD_ENABLED=true`）。在 Worker 所在机器用 `http://localhost:3100/dashboard` 访问，`/` 会自动跳转。看板仅接受本机连接。如需关闭看板，设置 `DASHBOARD_ENABLED=false`。

仅用看板时运行 Worker 即可。飞书凭证和 n8n 配置仅在接入飞书时使用。

看板复用 Worker 的状态机与审批规则，支持：

- **发起任务**：填写关键词、首轮候选目标和销量范围，默认只执行抖音选品。点击「创建任务并执行」后直接启动，设备忙时自动排队。可按需勾选拼多多比价、1688 图搜、毛利核算、复制到抖店草稿箱和审批后上架。选中后续步骤会同时选中其前置步骤。只选复制草稿时，保存草稿后任务完成。选择上架时，需要在任务详情中另行审批。
- **监控与控制**：按状态筛选与分页浏览，取消排队中或验证码暂停的任务，查看现场截图并恢复执行，逐商品或整批核对复制回执，以及审批正式上架或保留草稿。
- **抖音选品进度与总时限**：新建任务可设置抖音选品总时限，默认 10 分钟。实际开始选品后计时，重试、限流及等待验证共用同一截止时间。详情每 5 秒刷新，显示已用时间、入选数量、剔除原因和最近操作。超时后停止进入后续阶段，已保存的商品和截图可以继续查看。需要补选时，可延长时限再继续。
- **商品链接与截图**：商品表可打开抖音取价时的手机原始截图，「商品链接与截图」还展示抖音主图、拼多多图搜报价与截图、1688 图搜截图和候选货源。有已核验商品 ID 的条目提供商品直链。抖音取链会更新手机剪贴板，拼多多取链会打开有对应卡片的报价详情。旧记录可查看已保存的截图与报价。
- **权限边界**：看板用浏览器 Cookie 识别任务发起者。确认、继续和审批需要使用创建任务时的浏览器及同一访问地址。升级前使用共用身份创建的任务只能查看。飞书任务仍由发起人在飞书卡片操作。

## 验收环境

用 `pnpm test:stage M1` 至 `pnpm test:stage M5b` 独立验证各阶段。实跑可使用固定上游样本或从测试飞书群走完整链路。验收环境使用独立的端口、数据库、Chrome 配置和测试店铺。见 [分阶段与真机验收](./docs/acceptance-testing.md)。

## 真机与 ERP 配置

实跑需要已授权的 Android ADB 设备、已通过 CDP 连接且已登录的 Chrome，以及 `.env` 中对应的入口地址。先用 Mock 验证所用入口，再切换 `EXECUTION_MODE=live`。M1 保存设备大图预览中识别出的首张主图区域，分辨率取决于设备显示。

在 macOS 上，从项目根目录启动专用 Chrome，并在该窗口登录 1688 和 ERP。

```bash
open -na 'Google Chrome' --args "--user-data-dir=$PWD/data/chrome" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222
curl -fsS http://127.0.0.1:9222/json/version >/dev/null
```

如果 9222 已被占用，选一个空闲端口，并将 `.env` 的 `CHROME_CDP_URL` 改为对应地址后重启 Worker。`/json/version` 应返回 HTTP 200。

看板任务详情中的「在任务 Chrome 中打开 1688」会在 Worker 连接的 Chrome 中打开 1688。完成登录或验证后，在看板继续任务即可。

### 抖音本地 OCR 与视觉模型

用 Python 3.12 创建虚拟环境并安装 OCR 依赖。macOS 和 Linux 可以运行以下命令。

```bash
python -m venv data/ocr-venv
./data/ocr-venv/bin/python -m pip install -r scripts/ocr/requirements.txt
```

Windows 上用 `py -3.12` 创建环境，并用 `./data/ocr-venv/Scripts/python.exe` 安装依赖。把虚拟环境的解释器路径填入 `.env` 的 `DOUYIN_OCR_PYTHON`，再重启 Worker。抖音阶段会优先用 RapidOCR 读取商品列表和详情，通过 ADB 点击读到的商品。页面识别不确定时用视觉模型，商品主图定位和 Logo 核查也使用视觉模型。

拼多多图搜会先检查照片权限，再通过 Android 界面树定位相机、相册和商品卡。选图和写入报价前，分别核对相册缩略图和结果页原图。界面树读价不完整时，用同一套 RapidOCR 配置补读，界面异常或本地无法确认时回退到视觉模型。

视觉模型可接本机提供 OpenAI Chat Completions 图像接口的服务。以 Ollama 下载并运行 `qwen3-vl:8b` 为例，可在 `.env` 替换默认模型配置，再重启 Worker。

```dotenv
MIDSCENE_MODEL_BASE_URL=http://127.0.0.1:11434/v1
MIDSCENE_MODEL_API_KEY=local
MIDSCENE_MODEL_NAME=qwen3-vl:8b
MIDSCENE_MODEL_FAMILY=qwen3-vl
MIDSCENE_MODEL_PROTOCOL=openai-chat
```

已有的 `MIDSCENE_LOCATE_MODEL_*`、`MIDSCENE_INSIGHT_MODEL_*` 或 `MIDSCENE_PLANNING_MODEL_*` 配置优先用于对应操作。需要所有视觉调用走本机时，将这些配置也指向本机或清除它们。

如果本机已登录 Antigravity CLI（`agy`），也可以直接复用 Worker 内置的 `/agy/v1` OpenAI 兼容桥接（底层通过 `agy acp` 转发图像与提示词），`MIDSCENE_MODEL_API_KEY` 与 `INTERNAL_API_TOKEN` 保持一致即可：

```dotenv
MIDSCENE_MODEL_BASE_URL=http://127.0.0.1:3100/agy/v1
MIDSCENE_MODEL_API_KEY=<INTERNAL_API_TOKEN>
MIDSCENE_MODEL_NAME=gemini-4-hydrogen-low
MIDSCENE_MODEL_FAMILY=gemini
MIDSCENE_MODEL_PROTOCOL=openai-chat
```

为实际使用的 ERP 填写下列变量，将 `<ERP>` 替换为 `MIAOSHOU` 或 `DOUDIAN`。选择器取自已登录的实际页面。

新建的抖店任务默认使用 `copy_mode=matched_offers`，只提交图搜已核对的 1688 商品。明确指定 `copy_mode=whole_shop` 时使用整店采集。按商品复制默认进入店长搬家的「预览复制」，可用 `DOUDIAN_MATCHED_COPY_URL` 设置入口。

按商品复制需要配置 `DOUDIAN_TARGET_SHOP_ID`、`DOUDIAN_TARGET_SHOP_NAME` 和 `DOUDIAN_TARGET_SHOP_SELECTOR`。目标标识取元素文本，也可用 `DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE` 指定属性。复制页面、复制日志、草稿列表和上架核查页面均会核对目标店铺。还需配置下表中的草稿列表地址、商品行和 ID 属性。验收时 `DOUDIAN_TEST_SHOP_ID` 应与目标店铺 ID 一致。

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

草稿导入会在点击保存前记录店铺和选中商品。按商品复制与整店采集共用历史店铺去重，已有成功记录（含复制为下架商品）或导入待核对的店铺会被后续任务标为重复。确定未导入任何商品的回执可解除待核对占用。运维人员在 ERP 导入记录中确认本次操作的来源商品及实际产出的草稿 ID 后，可向 Worker 提交 `POST /internal/jobs/<job_id>/reconcile-draft`，使用 `X-Worker-Token` 鉴权。请求格式如下。

```json
{"shop_id":"shop-1","source_ids":["source-1","source-2"],"draft_ids":["draft-1"]}
```

`source_ids` 填写该次操作的全部来源 ID，`draft_ids` 填写核实成功的草稿 ID。确定整批均未导入时可填写空的草稿列表。Worker 校验来源集合后按回执恢复报告，再由发起人审批。旧版中断的导入可能缺少来源记录，此时须根据 ERP 的本次导入记录补全来源清单。

按商品链接提交后，如果结果需要人工核对，使用同一接口提交目标店铺 ID 和每款商品的实际状态。已下架的商品需提供抖店商品 ID，失败项需提供原因。只有草稿列表中核实存在的商品才填 `draft`。

```json
{"shop_id":"shop-1","target_shop_id":"target-shop-1","items":[{"source_id":"1234567890123","status":"off_shelf","product_id":"9876543210123"},{"source_id":"1234567890124","status":"failed","detail":"缺少水洗标图"}]}
```

## 核心文档

- [项目模块图与执行链路](./docs/project-architecture.md) · [抖音选品到抖店上架流程](./docs/douyin-selection-workflow.md)
- [架构](./architecture-plan.md) · [领域词汇表](./GLOSSARY.md) · [SQLite 表结构](./schema.sql) · [验收工单](./tickets.md)
- [SQLite Worker 独占](./docs/adr/0001-sqlite-worker-ownership.md) · [Webhook 异步接力](./docs/adr/0002-webhook-relay-orchestration.md) · [两阶段上架](./docs/adr/0003-midscene-vision-and-web-erp.md)
