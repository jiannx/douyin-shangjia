# douyin-shangjia

基于 **n8n 动态编排中心 + 本地原子执行 Worker（Midscene.js / RapidOCR / Playwright CDP）+ SQLite** 的跨端电商选品与两阶段铺货系统。

核心链路：**抖音真机选品（M1）→ 拼多多图搜底价（M2，可选）→ 1688 寻源（M3）→ 毛利与历史店铺去重（M4）→ 抖店/妙手草稿箱复制（M5a）→ 人工审批后正式上架（M5b）**。

## 本地启动

需要 Node.js 24、pnpm 和 Docker。首次启动从 `.env.example` 创建 `.env`，将 `openssl rand -hex 32` 的输出填入 `INTERNAL_API_TOKEN`，并按需填写视觉模型密钥。Worker 与 Docker n8n 共用这份 `.env`。

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm n8n:up
pnpm n8n:import
```

在 `http://localhost:5678` 激活 `n8n/` 目录下的 8 条工作流（`workflow-orchestrator`、`stage-m1-discover` 至 `stage-m5a-draft`、`workflow-m5b-publish`、`workflow-stage-recovery`），再启动本地 Worker：

```bash
EXECUTION_MODE=mock pnpm dev
```

默认以 `EXECUTION_MODE=mock` 启动，先跑通 n8n 编排与看板闭环，再切换 `EXECUTION_MODE=live` 接入真机和 Chrome。升级数据库时请保持 mock 与 live 使用各自的 `DB_PATH`。

定时任务使用主调度流的 Schedule Trigger。给 n8n 配置 `N8N_PIPELINE_CRON`（例如每天 03:00 的 `0 3 * * *`）和 `N8N_PIPELINE_PRESET`（与 `start-pipeline` 请求体同格式的 JSON，例如 `{"keyword":"男士夹克","pipeline":[{"module":"M1_Discover","params":{"keyword":"男士夹克","limit":5}}]}`），然后重新发布主调度流。预设省略 `job_id` 和 `event_id` 时，每次触发都会创建新任务。

包含草稿阶段的任务可在请求体或定时预设中保存 `publish_policy`。例如 `{"keyword":"男士夹克","publish_policy":"draft_only"}` 使用默认流水线，生成草稿汇总报告后结束。`manual_review` 会在草稿准备好后等待人工审批，含草稿阶段的请求省略策略时也采用该方式。历史 `M5a_Draft.params.publish_after_review: false` 仍按仅保留草稿处理。

## 本地任务看板

Worker 默认开启内置任务看板（`DASHBOARD_ENABLED=true`，`http://localhost:3100/dashboard`，仅接受本机连接，可通过 `DASHBOARD_ENABLED=false` 关闭）。看板负责证据查看、人工回执核对与触发 n8n Webhook：

- **发起任务**：填写关键词、首轮候选目标、销量范围和抖音选品总时限（默认 10 分钟），按需勾选比价、1688 图搜、毛利核算和复制草稿。复制草稿时可选择仅保留草稿或人工审批后上架。提交后由看板保存任务并触发 n8n `POST /webhook/start-pipeline`。
- **监控与恢复**：按状态筛选与分页浏览，每 5 秒刷新抖音选品进度；遇到验证码暂停、阶段失败或选品超时时，处理现场后点击恢复/重试，看板将触发对应阶段的 n8n Webhook（`stage-m1-discover` 至 `stage-m5a-draft`）断点续跑。
- **审批与对账**：查看抖音原截图、主图、拼多多/1688 图搜报价与候选证据；草稿完成后在详情页点击审批触发 `POST /webhook/publish-approved`；遇到 ERP 回执未明时支持逐件或整批核对回执并重新汇总报告。
- **权限边界**：看板通过本机浏览器 Cookie 识别发起人，写操作需在同一浏览器与同一访问地址执行。

## 五层测试与验收体系

| 层级 | 命令 | 验证范围 |
| :--- | :--- | :--- |
| **L0 静态契约校验** | `pnpm typecheck` / `pnpm lint:n8n` | TypeScript 类型检查；n8n 工作流 JSON 语法、节点连线、Webhook 唯一性与阶段契约校验 |
| **L1 领域与存储单测** | `pnpm test` | 底价清洗、1688 排序、毛利与全局去重、OCR/页面解析、ERP 日志、`TaskStore` 事务与 `callback_outbox` 退避重试 |
| **L2 Worker Mock 集成** | `pnpm check`（合并 L0 + L1 + L2） | 内存 SQLite 真实 HTTP Worker：`/api/jobs` 幂等与鉴权、`/api/stages/:module` 202 + `resume_url` 异步回调、暂停截图脱敏、看板触发 n8n Webhook |
| **L3 n8n 编排 Mock E2E** | `pnpm test:e2e:mock` | 真实 n8n + Mock Worker：完整 `M1→M5a`、跳步子集（`M1→M3→M4`）、看板发起并在 M4 零达标时结束、单阶段独立触发、模拟草稿审批 |
| **L4 真机与 ERP 实跑** | `pnpm test:stage M1~M5b --live` / `pnpm test:acceptance` | 独立端口、数据库与测试店铺的真机单阶段与全链路验收，详见 [分阶段与真机验收](./docs/acceptance-testing.md) |

## 真机与 ERP 配置

实跑需要已授权的 Android ADB 设备、已通过 CDP 连接且已登录 1688 与 ERP 的 Chrome，以及 `.env` 中对应的入口与选择器配置。

在 macOS 上从项目根目录启动专用 Chrome：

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

抖音与拼多多阶段优先使用 Android 界面树与本地 RapidOCR 读取价格和详情，主图定位、Logo 核查或识别不确定时回退到视觉模型。视觉模型支持任意 OpenAI Chat Completions 兼容接口（例如本机 Ollama `qwen3-vl:8b` 或 Worker 内置的 `/agy/v1` Antigravity CLI 桥接）：

```dotenv
# 示例：复用本机 Worker 内置 /agy/v1 桥接
MIDSCENE_MODEL_BASE_URL=http://localhost:3100/agy/v1
MIDSCENE_MODEL_API_KEY=<INTERNAL_API_TOKEN>
MIDSCENE_MODEL_NAME=gemini-4-hydrogen-low
MIDSCENE_MODEL_FAMILY=gemini
MIDSCENE_MODEL_PROTOCOL=openai-chat
```

### ERP 选择器与人工回执对账

为实际使用的 ERP 填写下列变量（将 `<ERP>` 替换为 `MIAOSHOU` 或 `DOUDIAN`）。新建抖店任务默认使用 `copy_mode=matched_offers`（按已核对 1688 商品链接复制），需配置 `DOUDIAN_TARGET_SHOP_ID`、`DOUDIAN_TARGET_SHOP_NAME` 和 `DOUDIAN_TARGET_SHOP_SELECTOR`（以及可选的 `DOUDIAN_MATCHED_COPY_URL`）。

| 变量 | 说明 |
| --- | --- |
| `<ERP>_ENTRY_URL` | 可进入整店采集的页面 |
| `<ERP>_SOURCE_SHOP_INPUT_SELECTOR`、`<ERP>_SOURCE_SEARCH_BUTTON_SELECTOR` | 店铺链接输入框和搜索按钮 |
| `<ERP>_SOURCE_SALES_DESC_ROW_SELECTOR` | 销量降序结果中的可选商品行 |
| `<ERP>_SOURCE_ID_ATTRIBUTE`、`<ERP>_SOURCE_CHECKBOX_SELECTOR` | 采集结果行的商品 ID 属性和行内复选框 |
| `<ERP>_SOURCE_SELECTED_COUNT_SELECTOR` | 采集中全局选中数量，元素文本为纯数字 |
| `<ERP>_SAVE_DRAFT_BUTTON_SELECTOR` | 仅保存到草稿箱的按钮 |
| `<ERP>_DRAFT_RECEIPT_READY_SELECTOR`、`<ERP>_DRAFT_RECEIPT_ROW_SELECTOR` | 本次草稿导入完成标志与回执行 |
| `<ERP>_DRAFT_ID_ATTRIBUTE` | 回执、草稿列表及已上架列表中一致的商品 ID 属性 |
| `<ERP>_DRAFT_URL`、`<ERP>_PUBLISHED_URL` | 草稿列表及已正式上架列表 URL |
| `<ERP>_DRAFT_ROW_SELECTOR`、`<ERP>_PUBLISHED_ROW_SELECTOR` | 两个列表中的商品行选择器 |
| `<ERP>_DRAFT_CHECKBOX_SELECTOR`、`<ERP>_SELECTED_COUNT_SELECTOR`、`<ERP>_PUBLISH_BUTTON_SELECTOR` | 草稿勾选框、已选计数与正式上架按钮 |

若草稿导入因超时或中断进入 `awaiting_reconciliation`，运维人员在 ERP 核实后可在看板表单提交回执，或直接调用 `POST /internal/jobs/<job_id>/reconcile-draft`（`X-Worker-Token` 鉴权）：

```json
// 整店采集模式
{"shop_id":"shop-1","source_ids":["source-1","source-2"],"draft_ids":["draft-1"]}

// 按商品复制模式（matched_offers）
{"shop_id":"shop-1","target_shop_id":"target-shop-1","items":[{"source_id":"1234567890123","status":"off_shelf","product_id":"9876543210123"},{"source_id":"1234567890124","status":"failed","detail":"缺少水洗标图"}]}
```

## 核心文档

- [项目模块图与执行链路](./docs/project-architecture.md) · [抖音选品到抖店上架流程](./docs/douyin-selection-workflow.md)
- [分阶段与真机验收](./docs/acceptance-testing.md) · [领域词汇表](./GLOSSARY.md) · [SQLite 表结构](./schema.sql)
- [ADR-0001 SQLite 独占](./docs/adr/0001-sqlite-worker-ownership.md) · [ADR-0002 n8n 编排与异步回调](./docs/adr/0002-webhook-relay-orchestration.md) · [ADR-0003 Midscene 与两阶段上架](./docs/adr/0003-midscene-vision-and-web-erp.md)
