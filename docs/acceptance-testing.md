# 分阶段与真机验收

`pnpm test` 运行离线回归。以下命令用同一套业务执行器验证各阶段和跨系统链路。离线样本可以在没有账号、设备或网络的机器上运行。

## 单独验证一个阶段

```sh
pnpm test:stage M1
pnpm test:stage M2
pnpm test:stage M3
pnpm test:stage M4
pnpm test:stage M5a
pnpm test:stage M5b
```

每次运行在 `data/acceptance/runs/run-*` 创建独立 SQLite、`input.json` 和 `result-*.json`。报告包含任务、阶段日志、候选商品、供货店铺、比价剔除原因、草稿回执及已核对的上架 ID。实跑的主图、页面截图和 1688 抽取结果保存在该次运行的 `captures/` 子目录。

要实跑，先复制 `.env.acceptance.example` 到 `.env.acceptance` 并填写本阶段所需配置。用 `--env 路径` 可以切换验收配置。真机脚本不需要 n8n 或飞书。M4 始终可以离线验收。

| 阶段 | 命令 | 核对内容 |
| --- | --- | --- |
| M1 | `pnpm test:stage M1 --live` | 手机上打开抖音商品详情，默认验证一款。对照详情页核对标题、售价、销量和落盘主图。检查左上角或其他位置带品牌 Logo 的主图是否被剔除。可传 `--fixture` 自定义关键词与销量范围。 |
| M2 | `pnpm test:stage M2 --live --fixture item.json` | 独立使用固定商品图。对照结果截图、原始价格、剔除原因和有效底价。 |
| M3 | `pnpm test:stage M3 --live --fixture item.json` | 在验收 Chrome 中图搜固定商品。对照页面、提取结果、代发条件和最终 1688 店铺 ID。 |
| M4 | `pnpm test:stage M4 --fixture shop.json` | 核对成本来源、毛利与过滤结果。历史店铺去重及临界场景见自动化回归。 |
| M5a | `pnpm test:stage M5a --live --fixture shop.json` | 用已通过 M4 的来源店铺导入测试 ERP。默认一款，核对来源 ID、草稿 ID 和成功数。 |
| M5b | `pnpm test:stage M5b --live --fixture batch.json --approve-publish` | 用测试店铺已知的草稿 ID 验证真实提交和发布后查询，首次可用一款。需设置 `ACCEPTANCE_PUBLISH=true`。该命令以本地验收操作者记录审批。飞书审批用下文的全链路验收。 |

M1 的异常验收应覆盖应用启动失败、网络错误、登录和验证码、明确的无结果页，以及正常搜索后全部被筛除。启动或搜索临时故障共自动重开一次。登录与验证码需要人工处理，发起人也可在卡片取消本次选品并释放队列。部分结果会携带目标数量、实际数量和停止原因，空批次在 M1 结束。

`--fixture` 接受 JSON。不同阶段按需提供以下字段。图片路径相对于 JSON，M2、M3 实跑时会把源图另存为验收目录的 PNG。M5a 的 `shop` 是 **1688 供货来源**，和 ERP 目标测试店铺是两个不同字段。M5b 只需要 `shop` 和 `batch`，商品 ID 须来自测试 ERP 实际回执。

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

`params` 使用 [生产阶段参数](../src/domain/pipeline.ts)，例如 M5a 可以设置 `{"erp":"doudian","top_n":1}`。M2、M3 的实跑需要真实图片，M4 需要明确的成本数据，M5a 需要已核定的 `margin`。实跑返回验证码暂停或 ERP 结果待核对时退出码为 2。人工处理验证码后，用相同阶段和配置加 `--resume run-...` 续跑。已有提交记录的 M5b 续跑会先查已上架列表，按已批准 ID 核对。核实 M5a 的导入结果后，可在续跑时加 `--draft-receipt receipt.json`，文件包含 `shop_id`、`source_ids` 和 `draft_ids`。Worker 会核对来源清单并按回执生成报告。

用单阶段命令验收按商品复制时，在 `params` 中填 `{"erp":"doudian","top_n":1}`，并在 `item.offer_id` 填经图搜核对的 1688 商品 ID。验收和新任务共用 `matched_offers` 默认值。结果需同时核对复制日志、目标店铺和草稿列表。该模式的 `--draft-receipt` 使用 [逐件回执格式](../README.md#真机与-erp-配置)。`stage_ms` 记录阶段执行时间，`device_queue_ms` 记录进入设备执行队列后的等待时间。

### 店长搬家浏览器验收

1688 首页上传主图后，在图片面板单独点击「搜索」。结果在新标签页打开。遇到滑块时，在该标签页完成验证后继续。切换「严格同款」后，打开商品详情核对供货店铺和分销代发入口。品牌和材质以供货商品详情为准。

在店长搬家的「1688 复制」页面，店铺首页链接填入「整店复制」。实测「多页获取」也要求安装插件。若该浏览器缺少插件，可在同页的「预览复制」中使用已核对的 1688 商品详情链接，每行一个。先检查页面识别的链接数和预览抓取成功数，再检查目标店铺和上架设置。

「已提交商品复制」表示平台开始处理。通过「复制日志」按来源商品 ID 核对每条结果和生成的抖店商品 ID。复制成功需同时记录实际商品状态。实测预览复制选中「放至草稿箱」后仍有商品记为「已下架／待审核」。如果日志提示商品属性缺失，补齐真实素材后只处理已核实未导入的商品。若同批有复制成功记录，后续自动任务会按店铺去重，剩余失败项需在 ERP 中逐件处理。

## 完整验收环境

复制 `.env.acceptance.example` 到 `.env.acceptance`。验收命令使用独立的 Compose 项目、端口、SQLite、n8n 数据目录和 Chrome 用户目录，数据默认位于 `data/acceptance/stack`。可在另一份配置里设置不同的 `ACCEPTANCE_PROFILE` 和端口，再用 `--env` 启动另一套环境。连接指定的验收 Android，并登录验收专用的 1688 与 ERP 账号。飞书使用独立应用和测试群。若同一台手机分时使用，先停下占用它的日常任务。n8n、Worker、飞书网关和 Chrome 的默认端口分别为 15678、13100、13101 和 19222。飞书网关使用独立的 `feishu-gateway.db`。

1. 填写测试飞书凭证、群白名单、内部 token 和模型凭证。保留 `EXECUTION_MODE=mock`，先跑通飞书收单、参数确认、回调、排队及卡片更新。
2. 启动并导入工作流。然后在 `http://127.0.0.1:15678` 激活仓库中的四个飞书工作流。已有验收环境升级时先停用旧模板及「阶段派发」。

   ```sh
   pnpm test:acceptance config
   pnpm test:acceptance n8n-up
   pnpm test:acceptance n8n-import
   ```

3. 分开启动 Worker 和飞书网关。网关命令同时启动飞书长连接。向测试群发送一条任务，确认卡片参数并观察执行直至结束。

   ```sh
   pnpm test:acceptance worker
   pnpm test:acceptance bridge
   pnpm test:acceptance check
   ```

4. 结束或取消所有 Mock 任务后，切换 `EXECUTION_MODE=live` 并重启 Worker。接入 `ANDROID_DEVICE_ID` 对应的已授权手机。启动独立 Chrome 并在该配置内登录网页。真实 ERP 草稿和上架都使用测试店铺。按 README 填写选择器，并为所用 ERP 配置 `<ERP>_TEST_SHOP_SELECTOR` 与 `<ERP>_TEST_SHOP_ID`。选择器应唯一匹配当前店铺的可见标识，文本须严格等于配置的 ID，采集、草稿、已上架三个页面都需要能读取该标识。

   ```sh
   pnpm test:acceptance chrome
   pnpm test:acceptance check
   ```

5. 从测试飞书群发起包含 M1 至 M5a 的任务，首次验收可将选品数量设为 1 至 3、店铺数设为 1、铺货数量设为 1。确认卡片上展示的实际参数。达到草稿审批后，用卡片上的任务 ID 核对并导出证据。默认保留草稿，若已具备真实测试店铺发布条件，将 `ACCEPTANCE_PUBLISH=true` 并重启 Worker 后运行新任务，由发起人在飞书批准，最后加 `--published` 核验。

   ```sh
   pnpm test:acceptance verify job_<UUID>
   pnpm test:acceptance verify job_<UUID> --published
   ```

   `verify` 核查阶段完成记录、有效底价、草稿回执和已核验的上架数量，并输出 `job_<UUID>-evidence.json` 与本地截图路径。用 `pnpm test:acceptance evidence job_<UUID>` 导出暂停或失败时的同一份证据。现场还需对照飞书卡片与 ERP 页面确认。同一手机和 ERP 测试店铺一次只运行一个真机验收。

验收结束后停止 Worker、飞书网关和测试 Chrome。用 `pnpm test:acceptance n8n-down` 停止该 Compose 项目，验收数据保留在本机。
