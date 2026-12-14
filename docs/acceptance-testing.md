# 分阶段与真机验收

| 层级 | 命令 | 验证范围 |
| --- | --- | --- |
| 基础 | `pnpm check` | TypeScript、Vitest 单测和集成测试。 |
| Worker 编排 | `pnpm exec vitest run tests/integration/worker-orchestration.test.ts` | 建单与流转、旧库恢复、设备暂停、上架授权和提交后核验。 |
| 网页实跑 | `pnpm start --test --mode web-live` | M1/M2 使用预制商品图与报价，M3/M5 使用真实 Chrome 和测试店铺。 |
| 真机实跑 | `pnpm start --test --mode live` | 用 Android 真机和 Chrome 操作抖音、拼多多、1688 与测试 ERP。 |

运行 `pnpm init:env --test` 生成 `.env.test` 和随机内部 Token。验收 Worker 和 Chrome 默认使用 `13100`、`19222`。用 `TEST_PROFILE`、`TEST_WORKER_PORT` 和 `TEST_CHROME_PORT` 配置独立验收环境，或通过 `--env <path>` 指定配置文件。已有的 `ACCEPTANCE_*` 设置仍可读取。

验收数据位于 `data/test/<profile>/`。三种模式分别使用 `worker.db`、`worker-web-live.db` 和 `worker-live.db`，并共用该环境的 `captures/` 和 `chrome/`。验收命令会检查配置文件与端口隔离。

## 单独验证一个阶段

```sh
pnpm test:stage M1
pnpm test:stage M2
pnpm test:stage M3
pnpm test:stage M4
pnpm test:stage M5a
pnpm test:stage M5b
```

每次新运行在 `data/test/runs/run-*` 创建独立 SQLite、`input.json` 和 `result-*.json`。实跑的截图与 1688 抽取结果保存在该次运行的 `captures/` 子目录。

单阶段通过 `--live` 读取 `.env.test`，可用 `--env <path>` 切换配置。脚本在独立数据库运行生产阶段执行器。实跑 M3 或 M5 前，可用 `pnpm test:acceptance chrome` 启动测试 Chrome 并登录对应网站。M4 可离线运行。

| 阶段 | 命令 | 核对内容 |
| --- | --- | --- |
| M1 | `pnpm test:stage M1 --live` | 手机上打开抖音商品详情，默认验证一款。核对标题、售价、销量、落盘的完整详情截图及品牌 Logo 剔除逻辑。可传 `--fixture` 自定义关键词与销量范围。 |
| M2 | `pnpm test:stage M2 --live --fixture item.json` | 独立使用固定商品图。核对结果截图、原始价格、剔除原因和有效底价。 |
| M3 | `pnpm test:stage M3 --live --fixture item.json` | 在验收 Chrome 中图搜固定商品，核对「严格同款」结果、代发条件、供货店铺 ID 与 `offerId`。 |
| M4 | `pnpm test:stage M4 --fixture shop.json` | 核对成本来源、毛利与历史店铺去重结果。 |
| M5a | `pnpm test:stage M5a --live --fixture shop.json` | 用已通过 M4 的来源店铺导入测试 ERP，核对来源 ID、草稿 ID 和成功数。 |
| M5b | `pnpm test:stage M5b --live --fixture batch.json --approve-publish` | 用测试店铺已知商品 ID 验证提交和发布后核查。抖店使用已下架列表中的商品 ID。需设置 `TEST_PUBLISH=true`。 |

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
2. 运行 `pnpm start --test` 启动 Worker 和 Chrome。通过独立文件验收时传入 `--env <path>`。在测试 Chrome 登录 1688 和测试 ERP，并用同一配置运行 `pnpm status --test` 核对连接。
3. 从 http://localhost:13100/dashboard 发起小批量任务，勾选比价、1688 图搜、毛利核算和复制。使用内置样品时，选品数量设为 1。若要用 `verify --published` 验收，先设置 `TEST_PUBLISH=true`、重启测试栈，以「人工审批后上架」新建任务，并在看板核对及批准全部批次商品。

```sh
pnpm test:acceptance evidence job_<UUID>
pnpm test:acceptance verify job_<UUID>
pnpm test:acceptance verify job_<UUID> --published
```

`evidence` 导出任务、阶段、批次和采集文件路径至 `job_<UUID>-evidence.json`。`verify` 要求 M1 至 M5a 均已完成（包括 M2），至少有一条有效底价且各批次均有复制成功的商品。`--published` 进一步核对由发起人批准且已全部核验上架的批次。自动上架、部分审批和部分失败场景可对照导出的证据与看板逐件结果。验证码恢复和逐件核验的真机验收场景见 [工单 11](../.scratch/project-architecture/issues/11-accept-device-recovery-and-publish-verification.md)。

用 Ctrl+C 停止本次启动的 Worker 和 Chrome。
