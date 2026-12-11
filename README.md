# douyin-shangjia

基于 **n8n 动态编排中心 + 本地原子执行 Worker（Midscene.js / RapidOCR / Playwright CDP）+ SQLite** 的跨端电商选品与两阶段铺货系统。

抖音选品（M1）产出候选商品，可按任务加跑拼多多比价（M2）、1688 寻源（M3）、毛利筛选（M4）、抖店或妙手复制（M5a）及正式上架（M5b）。

## 本地启动

需要 Node.js 24、pnpm 和 Docker（OrbStack / Docker Desktop）。日常环境使用 `.env`，测试环境使用 `.env.test`。`init` 从相应模板创建配置，在内部 Token 缺失时生成随机值，并保留现有设置。

```bash
pnpm install --frozen-lockfile
pnpm stack init
pnpm stack up --watch
```

`stack up` 校验配置，通过 Docker 启动 n8n，幂等导入并发布全部 9 条工作流，然后启动本地 Worker。首次运行如提示未初始化 n8n 管理员，请访问 http://localhost:5678 完成注册，再重跑 `pnpm stack up --watch`。用 `pnpm stack status` 查看健康状态，按 Ctrl+C 停止本次命令启动的本地进程，再用 `pnpm stack down` 停止 n8n。添加 `--test` 或 `--env <path>` 可操作独立的测试环境。

### Docker / n8n 常用命令

通过 `pnpm stack n8n <子命令>` 管理选定环境，现有的 `pnpm n8n:*` 命令也可继续使用。

> 修改 `.env`（尤其是 `INTERNAL_API_TOKEN`）后，请运行 `pnpm n8n:up` 或 `pnpm n8n:restart` 重建容器以同步环境变量。

| 命令 | 说明 |
| :--- | :--- |
| `pnpm n8n:setup` | 一键校验环境、启动容器、幂等导入并发布全部 9 条工作流 |
| `pnpm n8n:up` | 启动或重建 n8n 容器并等待 `/healthz` 就绪 |
| `pnpm n8n:down` | 停止并移除 Compose 容器 |
| `pnpm n8n:restart` | 强制重建 n8n 容器以同步最新 `.env` 并等待就绪 |
| `pnpm n8n:import` | 幂等导入 `n8n/` 下全部模板（不会产生重复副本），默认自动发布（加 `-- --no-publish` 仅导入） |
| `pnpm n8n:publish` | 发布全部模板工作流、停用多余重复副本并重载激活状态 |
| `pnpm n8n:status` | 检查 Docker、容器健康、Token 一致性与工作流导入/发布状态 |
| `pnpm n8n:logs` | 查看容器日志（默认持续跟踪最后 100 行，传参即可单次查看，如 `pnpm n8n:logs -- --tail=50`） |
| `pnpm n8n:pull` | 拉取最新 n8n Docker 镜像 |
| `pnpm n8n:reset -- --yes` | 危险操作：停止容器并清空本地 `N8N_DATA_DIR`（需显式 `--yes`） |

日常 `.env` 默认以 `live` 模式启动，连接一台已授权 Android 真机时会自动识别；同时连接多台时，在 `.env` 填写 `ANDROID_DEVICE_ID` 指定目标设备。模型 API Key 需要在首次执行 `pnpm stack up` 前填写。测试环境 `.env.test` 默认以 `mock` 模式启动。也可通过 `EXECUTION_MODE` 或 `--mode` 显式选择 `mock`、`web-live` 或 `live`；切换日常环境模式时，为每种模式配置独立的 `DB_PATH`。

定时任务使用主调度流的 Schedule Trigger。给 n8n 配置 `N8N_PIPELINE_CRON`（例如每天 03:00 的 `0 3 * * *`）和 `N8N_PIPELINE_PRESET`（与 `start-pipeline` 请求体同格式的 JSON，例如 `{"keyword":"男士夹克","pipeline":[{"module":"M1_Discover","params":{"keyword":"男士夹克","limit":5}}]}`），然后重新发布主调度流。预设省略 `job_id` 和 `event_id` 时，每次触发都会创建新任务。

包含草稿阶段的任务可在请求体或定时预设中设置 `publish_policy`，支持 `draft_only`（仅保留草稿）、`manual_review`（人工审批后上架）和 `auto`（自动上架）。例如 `{"keyword":"男士夹克","publish_policy":"draft_only"}` 使用默认流水线，生成草稿汇总报告后结束。请求省略策略时默认采用 `manual_review`，历史 `M5a_Draft.params.publish_after_review: false` 仍按仅保留草稿处理。

外部集成通过 n8n 的 `POST /webhook/external/start-pipeline` 建单，凭证在 `EXTERNAL_WEBHOOK_CLIENTS_JSON` 配置，通过 `X-Webhook-Token` 头传入。自动上架需调用方具备权限、当前环境允许上架，并提供稳定的 `event_id`。同一调用方用同一 ID 重发相同请求会获得原任务 ID。可用同一凭证访问 Worker 的 `GET /webhooks/jobs/:jobId` 查询任务状态及逐件上架结果。

## 本地任务看板

Worker 默认开启内置任务看板（`DASHBOARD_ENABLED=true`，`http://localhost:3100/dashboard`，仅接受本机连接，可通过 `DASHBOARD_ENABLED=false` 关闭）。看板负责证据查看、人工回执核对与触发 n8n Webhook：

- **发起任务**。填写关键词、首轮候选目标、销量范围和抖音选品总时限，按需勾选后续阶段。看板默认仅保留草稿，允许上架的环境也可选人工审批或自动上架。
- **监控与恢复**。按状态筛选任务，查看选品进度和暂停现场。处理验证后从原任务继续，也可重试失败阶段或延长选品时限。
- **审批与对账**。查看商品截图、报价与复制回执。人工审批可按商品选择上架范围。提交结果不明时，可在看板逐件补录核验证据和结论。
- **权限边界**：看板通过本机浏览器 Cookie 识别发起人，写操作需在同一浏览器与同一访问地址执行。

## 三层测试与验收

运行 `pnpm stack test base` 执行 TypeScript 检查、n8n 工作流契约校验和 Vitest 测试。Docker 编排测试、网页实跑和 Android 真机验收的配置与命令见 [分阶段与真机验收](./docs/acceptance-testing.md)。

## 真机与 ERP 配置

`web-live` 与 `live` 都需要视觉模型密钥、已通过 CDP 连接且已登录 1688 与 ERP 的 Chrome，以及相应环境配置中的入口与选择器。`live` 还需要已授权的 Android ADB 设备；仅连接一台时自动识别，多台同时连接时需设置 `ANDROID_DEVICE_ID`。

`pnpm stack up` 在实跑模式下会自动启动或复用配置端口上的 Chrome。需要手动启动时，可在 macOS 上从项目根目录运行：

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
