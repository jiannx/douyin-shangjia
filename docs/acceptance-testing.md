# 分阶段与真机验收

| 层级 | 命令 | 验证范围 |
| --- | --- | --- |
| Base | `pnpm stack test base`（等同于 `pnpm check`） | TypeScript、9 份 n8n 工作流契约、Vitest 单测和集成测试。只需项目依赖。 |
| Docker | `pnpm stack test docker [--down]` | 真实 n8n 与 `mock` Worker，覆盖完整草稿链路、跳步、独立阶段与模拟上架。 |
| Docker 网页实跑 | `pnpm stack up --test --mode web-live` | M1/M2 使用预制商品图与报价，M3/M5 使用真实 Chrome，ERP 操作限定在测试店铺。 |
| Live Device | `pnpm stack up --test --mode live` | 用 Android 真机和 Chrome 操作抖音、拼多多、1688 与测试 ERP。 |

Docker 与 Live Device 共用 `.env.test`。运行 `pnpm stack init --test` 生成配置与随机内部 Token。默认使用 Compose 项目 `douyin-shangjia-test-stack`，Worker、n8n 和 Chrome 端口分别为 `13100`、`15678` 和 `19222`。用 `TEST_PROFILE` 与 `TEST_*_PORT` 配置其他测试环境，或用 `--env <path>` 选取配置文件。

测试数据位于 `data/test/<profile>/`。三种模式分别使用 `worker.db`、`worker-web-live.db` 和 `worker-live.db`，并共用当前 profile 的 `captures/`、`n8n/` 和 `chrome/`。日常环境由 `.env` 配置。测试命令拒绝日常配置文件和默认端口。

`test docker` 会导入并发布工作流，复用测试端口上健康的 mock Worker，或启动临时 Worker 并在结束时关闭。`--down` 同时停止选定测试环境的 n8n。已有的 `ACCEPTANCE_*` 配置仍可通过 `--env <path>` 加载。

## 单独验证一个阶段

```sh
pnpm stack test stage M1
pnpm stack test stage M2
pnpm stack test stage M3
pnpm stack test stage M4
pnpm stack test stage M5a
pnpm stack test stage M5b
```

每次新运行在 `data/test/runs/run-*` 创建独立 SQLite、`input.json` 和 `result-*.json`。实跑的截图与 1688 抽取结果保存在该次运行的 `captures/` 子目录。

单阶段通过 `--live` 读取 `.env.test`，可用 `--env <path>` 切换配置。脚本直接复用生产执行器，可独立于 n8n 运行。实跑 M3 或 M5 前，可用 `pnpm stack chrome --test` 启动测试 Chrome 并登录对应网站。M4 可离线运行。

| 阶段 | 命令 | 核对内容 |
| --- | --- | --- |
| M1 | `pnpm stack test stage M1 --live` | 手机上打开抖音商品详情，默认验证一款。核对标题、售价、销量、落盘的完整详情截图及品牌 Logo 剔除逻辑。可传 `--fixture` 自定义关键词与销量范围。 |
| M2 | `pnpm stack test stage M2 --live --fixture item.json` | 独立使用固定商品图。核对结果截图、原始价格、剔除原因和有效底价。 |
| M3 | `pnpm stack test stage M3 --live --fixture item.json` | 在验收 Chrome 中图搜固定商品，核对「严格同款」结果、代发条件、供货店铺 ID 与 `offerId`。 |
| M4 | `pnpm stack test stage M4 --fixture shop.json` | 核对成本来源、毛利与历史店铺去重结果。 |
| M5a | `pnpm stack test stage M5a --live --fixture shop.json` | 用已通过 M4 的来源店铺导入测试 ERP，核对来源 ID、草稿 ID 和成功数。 |
| M5b | `pnpm stack test stage M5b --live --fixture batch.json --approve-publish` | 用测试店铺已知商品 ID 验证提交和发布后核查。抖店使用已下架列表中的商品 ID。需设置 `TEST_PUBLISH=true`。 |

`--fixture` 接受 JSON。M2/M3 实跑需要 `item.image`，图片路径相对于 JSON 所在目录。M4/M5a 需要 `item` 和 `shop`，M5b 需要 `shop` 和 `batch`。

```json
{
  "params": {},
  "item": {
    "title": "验收商品",
    "price": 100,
    "sales": 50,
    "image": "./item.jpg",
    "pdd_floor": 42,
    "source_cost": 40,
    "margin": 0.6
  },
  "shop": { "id": "sample-factory", "url": "https://sample-factory.1688.com/" },
  "batch": { "erp": "miaoshou", "draft_ids": ["替换为测试草稿ID"] }
}
```

实跑遇到验证码暂停或 ERP 结果待核对时退出码为 2。处理后使用原阶段和运行模式，加 `--resume run-...` 续跑。核实 M5a 导入结果后可加 `--draft-receipt receipt.json` 按回执恢复报告。按匹配商品复制（`matched_offers`）需在 `item.offer_id` 提供已核对的 1688 商品 ID。

### 店长搬家浏览器验收要点

- 1688 首页上传主图后在图片面板点击「搜索」，结果在新标签页打开；遇滑块在该标签页完成验证后继续。切换「严格同款」后从搜索结果列表的 `window.offerList` 读取店铺与代发元数据；仅未解析的商品才打开详情页，设置 `SOURCING_1688_READ_DETAIL=true` 时则读取全部详情页。
- 店长搬家「预览复制」支持逐行填入 1688 商品详情链接；提交后通过「复制日志」按来源商品 ID 核对抖店商品 ID 与实际状态（含「已下架／待审核」），已有复制成功记录的店铺会在后续任务自动去重。

## 全链路验收

1. 在 `.env.test` 设置 `EXECUTION_MODE=web-live` 或 `live`，填写 `MIDSCENE_MODEL_API_KEY`。抖店按商品链接复制时，设置目标店铺和与其匹配的 `DOUDIAN_TEST_SHOP_ID`。整店采集或正式上架还需相应的 `<ERP>_TEST_SHOP_SELECTOR` 和 `<ERP>_TEST_SHOP_ID`。`live` 同时连接多台已授权 Android 设备时填写 `ANDROID_DEVICE_ID`。`web-live` 默认使用内置的一款样品，也可通过 `MOBILE_FIXTURE_MANIFEST` 指定其他商品图与报价。
2. 运行 `pnpm stack up --test` 启动 n8n、Chrome 和 Worker。如 n8n 提示需初始化管理员，先访问 http://localhost:15678 注册，再重跑启动命令。在测试 Chrome 登录 1688 和测试 ERP，随后运行 `pnpm stack status --test` 确认状态。
3. 从 http://localhost:13100/dashboard 发起小批量任务，勾选比价、1688 图搜、毛利核算和复制。使用内置样品时，选品数量设为 1。若要用 `verify --published` 验收，先设置 `TEST_PUBLISH=true`、重启测试栈，以「人工审批后上架」新建任务，并在看板核对及批准全部批次商品。

```sh
pnpm stack test evidence job_<UUID>
pnpm stack test verify job_<UUID>
pnpm stack test verify job_<UUID> --published
```

`evidence` 导出任务、阶段、批次和采集文件路径至 `job_<UUID>-evidence.json`。`verify` 要求 M1 至 M5a 均已完成（包括 M2），至少有一条有效底价且各批次均有复制成功的商品。`--published` 进一步核对由发起人批准且已全部核验上架的批次。自动上架、部分审批和部分失败场景可对照导出的证据与看板逐件结果。验证码恢复和逐件核验的真机验收场景见 [工单 11](../.scratch/project-architecture/issues/11-accept-device-recovery-and-publish-verification.md)。

用 Ctrl+C 停止本次启动的 Worker 和 Chrome，再运行 `pnpm stack down --test` 停止 n8n。`pnpm test:stage` 和 `pnpm test:acceptance` 仍可用于原有命令。
