# douyin-shangjia

基于 **本地 Worker（Midscene.js / RapidOCR / Playwright CDP）和 SQLite** 的跨端电商选品与两阶段铺货系统。

抖音选品（M1）产出候选商品，可按任务加跑拼多多比价（M2）、1688 寻源（M3）、毛利筛选（M4）、抖店或妙手复制（M5a）及正式上架（M5b）。

店长搬家按商品复制后，Worker 会在后台同步批量复制日志并核验抖店商品。每批默认监测 30 分钟，可用 `DOUDIAN_COPY_MONITOR_MINUTES` 设置。第 1 分钟内约每 10 秒查询一次，之后在第 1、5、15 分钟分别调整为每 20、30、60 秒一次。等待期间可以关闭看板，Worker 重启后会按原截止时间继续监测。

看板任务详情可「立即同步复制结果」。监测超时或旧任务已暂停时，点击「重新同步并继续监测」即可查询原商品并开启新一轮监测。已提交商品不会重复提交。结果明确后，系统按原上架策略继续处理成功商品，失败原因保留在报告中。如遇日志冲突或意外上架，请先核对平台记录。

## 本地启动

需要 Node.js 24 和 pnpm。日常环境使用 `.env`，验收环境使用 `.env.test`。`pnpm init:env` 从模板生成配置及内部 Token，并保留已有设置。

```bash
pnpm install --frozen-lockfile
pnpm init:env
pnpm dev
```

`pnpm dev` 会在 `src/` 或 `schema.sql` 变更后自动重启 Worker。重启会中断正在执行的操作，长时间实跑可用 `pnpm start` 关闭监听。修改 `.env` 后需要重新运行启动命令。

用 `pnpm status` 检查 Worker、Chrome CDP 和 Android 设备的就绪状态。实跑模式下，启动命令会复用配置端口的 Chrome，或启动项目专用 Chrome。按 Ctrl+C 停止本次命令启动的进程。

日常环境默认使用 `live`，验收环境默认使用 `mock`。可通过 `EXECUTION_MODE` 或 `--mode` 选择 `mock`、`web-live` 或 `live`。实跑前填写模型配置，多台 Android 真机同时连接时用 `ANDROID_DEVICE_ID` 指定设备。切换日常环境的执行模式时，为每种模式配置独立的 `DB_PATH`。

运行 `pnpm init:env --test` 生成验收配置，再运行 `pnpm start --test`。使用单独配置时，给初始化、启动、状态和验收命令传入同一个 `--env <path>`。Worker 从 SQLite 中恢复未完成任务。

## API 建单

外部集成可向 Worker 端口提交 `POST /webhooks/start-pipeline`。调用方凭证配置在 `EXTERNAL_WEBHOOK_CLIENTS_JSON`，请求通过 `X-Webhook-Token` 传入。自动上架需要调用方授权、启用正式上架的环境和稳定的 `event_id`。同一调用方以相同请求重试会获得原任务 ID，并可用同一凭证访问 `GET /webhooks/jobs/:jobId` 查询结果。旧路径 `/webhook/external/start-pipeline` 可在 Worker 端口继续使用。

预约执行可由系统定时器使用内部凭证调用 `POST /api/jobs`，通过 `X-Worker-Token` 传入。重试同一次触发时沿用同一个 `event_id`。

包含草稿阶段的任务可设 `publish_policy` 为 `draft_only`（仅保留草稿）、`manual_review`（人工审批后上架）或 `auto`（自动上架）。例如 `{"keyword":"男士夹克","publish_policy":"draft_only"}` 使用默认流水线，在生成草稿报告后结束。请求省略策略时默认等待人工审批。已有任务的 `M5a_Draft.params.publish_after_review: false` 仍按仅保留草稿处理。

## 本地任务看板

Worker 默认开启内置任务看板（`DASHBOARD_ENABLED=true`，`http://localhost:3100/dashboard`，仅接受本机连接，可通过 `DASHBOARD_ENABLED=false` 关闭）。看板负责建单、恢复、证据查看与人工对账：

- **发起任务**。填写关键词、首轮候选目标、销量范围和抖音选品总时限，按需勾选后续阶段。看板默认仅保留草稿，允许上架的环境也可选人工审批或自动上架。
- **监控与恢复**。按状态筛选任务，查看选品进度和暂停现场。处理验证后从原任务继续，也可重试失败阶段或延长选品时限。
- **审批与对账**。查看商品截图、报价与复制回执。人工审批可按商品选择上架范围。提交结果不明时，可在看板逐件补录核验证据和结论。
- **权限边界**：看板通过本机浏览器 Cookie 识别发起人，写操作需在同一浏览器与同一访问地址执行。

## 测试与验收

运行 `pnpm check` 执行 TypeScript 检查和 Vitest 测试。Worker 编排、网页实跑和 Android 真机验收见 [分阶段与真机验收](./docs/acceptance-testing.md)。

## 真机与 ERP 配置

`web-live` 与 `live` 都需要视觉模型密钥、已通过 CDP 连接且已登录 1688 与 ERP 的 Chrome，以及相应环境配置中的入口与选择器。`live` 还需要已授权的 Android ADB 设备；仅连接一台时自动识别，多台同时连接时需设置 `ANDROID_DEVICE_ID`。

`pnpm start` 在实跑模式下会自动启动或复用配置端口上的 Chrome。需要手动启动时，可在 macOS 上从项目根目录运行：

```bash
open -na 'Google Chrome' --args "--user-data-dir=$PWD/data/chrome" \
  --remote-debugging-port=9222
curl -fsS http://localhost:9222/json/version >/dev/null
```

如果 9222 已被占用，改用空闲端口并同步更新 `.env` 的 `CHROME_CDP_URL`。看板任务详情中的「在任务 Chrome 中打开 1688」可直接在该浏览器中打开 1688 完成登录或验证。

### 本地 OCR 与视觉模型

用 Python 3.12 创建虚拟环境并安装 RapidOCR 依赖，将解释器路径填入 `.env` 的 `DOUYIN_OCR_PYTHON`：

```bash
python -m venv data/ocr-venv
./data/ocr-venv/bin/python -m pip install -r scripts/ocr/requirements.txt
```

抖音与拼多多阶段优先使用 Android 界面树与本地 RapidOCR 读取价格和详情，Logo 核查和识别不确定的情况使用视觉模型。抖音详情页取价原帧直接用于后续图搜。视觉模型支持任意 OpenAI Chat Completions 兼容接口（例如本机 Ollama `qwen3-vl:8b` 或 Worker 内置的 `/agy/v1` Antigravity CLI 桥接）：

```dotenv
# 示例：复用本机 Worker 内置 /agy/v1 桥接
MIDSCENE_MODEL_BASE_URL=http://localhost:3100/agy/v1
MIDSCENE_MODEL_API_KEY=<INTERNAL_API_TOKEN>
MIDSCENE_MODEL_NAME=gemini-4-hydrogen-low
MIDSCENE_MODEL_FAMILY=gemini
MIDSCENE_MODEL_PROTOCOL=openai-chat
```

### ERP 选择器与人工回执对账

抖店看板默认按每家供货店销量降序复制前 30 款（`copy_mode=shop_top_offers`），数量可设为 1–100；也可选择按已匹配的 1688 商品复制（`copy_mode=matched_offers`）。两种方式以及 M5b 正式上架都按后台顶栏可见的店铺名称核验目标店铺，只需配置 `DOUDIAN_TARGET_SHOP_NAME=你的抖店店铺名`。仅当自定义属性读取独立店铺 ID 时，才分别配置 `DOUDIAN_TARGET_SHOP_ID` 与 `DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE`；两者都配置且 ID 与名称不同时，缺少 ID 属性会在配置校验时明确报错。抖店的 M5a 草稿箱 URL、M5b 已下架上架来源页和已上架核验页，以及行选择器、ID 属性、复选框、计数器、上架按钮、目标店铺选择器及店长搬家 URL 均有内置默认值；平台改版或自定义时可用同名环境变量覆盖。`DOUDIAN_DRAFT_URL` 仍指向草稿箱，M5b 来源页仅由独立的 `DOUDIAN_PUBLISH_SOURCE_URL` 控制（默认已下架列表）。

整店采集（妙手或抖店 `copy_mode=whole_shop`）仍需填写对应 ERP 的采集和草稿回执选择器。妙手正式上架任务仍需填写草稿选择、计数、上架按钮及已上架列表配置；抖店 M5b 这些配置均有内置默认值，也可以用下表中的同名变量覆盖。仅保留草稿（`publish_policy=draft_only`）不要求填写正式上架专属变量。非 mock 模式会在建单、继续或重试前检查当前阶段所需配置；仅运行 M1–M4 不受 ERP 配置影响。

| 变量 | 说明 |
| --- | --- |
| `<ERP>_ENTRY_URL` | 可进入整店采集的页面 |
| `<ERP>_SOURCE_SHOP_INPUT_SELECTOR`、`<ERP>_SOURCE_SEARCH_BUTTON_SELECTOR` | 店铺链接输入框和搜索按钮 |
| `<ERP>_SOURCE_SALES_DESC_ROW_SELECTOR` | 销量降序结果中的可选商品行 |
| `<ERP>_SOURCE_ID_ATTRIBUTE`、`<ERP>_SOURCE_CHECKBOX_SELECTOR` | 采集结果行的商品 ID 属性和行内复选框 |
| `<ERP>_SOURCE_SELECTED_COUNT_SELECTOR` | 采集中全局选中数量 |
| `<ERP>_SAVE_DRAFT_BUTTON_SELECTOR` | 仅保存到草稿箱的按钮 |
| `<ERP>_DRAFT_RECEIPT_READY_SELECTOR`、`<ERP>_DRAFT_RECEIPT_ROW_SELECTOR` | 本次草稿导入完成标志与回执行 |
| `<ERP>_DRAFT_ID_ATTRIBUTE` | 回执、草稿列表及已上架列表中一致的商品 ID 属性 |
| `<ERP>_DRAFT_URL`、`<ERP>_PUBLISHED_URL` | 草稿列表及已正式上架列表 URL |
| `<ERP>_DRAFT_ROW_SELECTOR`、`<ERP>_PUBLISHED_ROW_SELECTOR` | 两个列表中的商品行选择器 |
| `<ERP>_DRAFT_CHECKBOX_SELECTOR`、`<ERP>_SELECTED_COUNT_SELECTOR`、`<ERP>_PUBLISH_BUTTON_SELECTOR` | 草稿勾选框、已选计数与正式上架按钮；抖店默认支持 `已选1条` 等计数文本 |

若草稿导入因超时或中断进入 `awaiting_reconciliation`，运维人员在 ERP 核实后可在看板表单提交回执，或直接调用 `POST /internal/jobs/<job_id>/reconcile-draft`（`X-Worker-Token` 鉴权）：

整店采集模式

```json
{"shop_id":"shop-1","source_ids":["source-1","source-2"],"draft_ids":["draft-1"]}
```

按商品链接复制模式

```json
{"shop_id":"shop-1","target_shop_id":"target-shop-1","items":[{"source_id":"1234567890123","status":"off_shelf","product_id":"9876543210123"},{"source_id":"1234567890124","status":"failed","detail":"缺少水洗标图"}]}
```

## 核心文档

- [项目模块图与执行链路](./docs/project-architecture.md) · [抖音选品到抖店上架流程](./docs/douyin-selection-workflow.md)
- [分阶段与真机验收](./docs/acceptance-testing.md) · [领域词汇表](./GLOSSARY.md) · [SQLite 表结构](./schema.sql)
- [架构决策记录（ADR）](./docs/adr/)
