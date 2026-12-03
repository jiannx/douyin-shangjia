# 分阶段与真机验收

离线回归与编排验收请按五层测试体系执行：

- **L0–L2（零外部依赖）**：`pnpm check` 一键运行 TypeScript 类型检查、`pnpm lint:n8n`（7 份 n8n 工作流契约校验）与全部 Vitest 单测及 Worker Mock 集成测试。
- **L3（Docker n8n + Mock Worker，零真机依赖）**：启动 `pnpm n8n:up && pnpm n8n:import`（在 n8n 界面激活全部 7 条工作流）及 `EXECUTION_MODE=mock pnpm dev` 后，运行 `pnpm test:e2e:mock` 验证完整 `M1→M5a`、跳步执行、单阶段独立触发与 `M5b` 审批上架闭环。
- **L4（真机与测试店铺实跑）**：按本文档以下两节执行。

## 单独验证一个阶段（L4 单阶段）

```sh
pnpm test:stage M1
pnpm test:stage M2
pnpm test:stage M3
pnpm test:stage M4
pnpm test:stage M5a
pnpm test:stage M5b
```

每次运行在 `data/acceptance/runs/run-*` 创建独立 SQLite、`input.json` 和 `result-*.json`。实跑的主图、页面截图和 1688 抽取结果保存在该次运行的 `captures/` 子目录。

真机实跑前，先复制 `.env.acceptance.example` 到 `.env.acceptance` 并填写所需配置（可用 `--env 路径` 切换配置）。单阶段脚本直接复用生产执行器，不依赖 n8n；M4 始终可离线运行。

| 阶段 | 命令 | 核对内容 |
| --- | --- | --- |
| M1 | `pnpm test:stage M1 --live` | 手机上打开抖音商品详情，默认验证一款。核对标题、售价、销量、落盘主图及品牌 Logo 剔除逻辑。可传 `--fixture` 自定义关键词与销量范围。 |
| M2 | `pnpm test:stage M2 --live --fixture item.json` | 独立使用固定商品图。核对结果截图、原始价格、剔除原因和有效底价。 |
| M3 | `pnpm test:stage M3 --live --fixture item.json` | 在验收 Chrome 中图搜固定商品。核对页面、代发条件、供货店铺 ID 与 `offerId`。 |
| M4 | `pnpm test:stage M4 --fixture shop.json` | 核对成本来源、毛利与历史店铺去重结果。 |
| M5a | `pnpm test:stage M5a --live --fixture shop.json` | 用已通过 M4 的来源店铺导入测试 ERP，核对来源 ID、草稿 ID 和成功数。 |
| M5b | `pnpm test:stage M5b --live --fixture batch.json --approve-publish` | 用测试店铺已知草稿 ID 验证真实提交和发布后核查，需设置 `ACCEPTANCE_PUBLISH=true`。 |

`--fixture` 接受 JSON（图片路径相对于 JSON）：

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

实跑遇到验证码暂停或 ERP 结果待核对时退出码为 2；人工处理后加 `--resume run-...` 续跑。核实 M5a 导入结果后可加 `--draft-receipt receipt.json` 按回执恢复报告。按商品复制模式（`matched_offers`）需在 `item.offer_id` 提供已核对的 1688 商品 ID。

### 店长搬家浏览器验收要点

- 1688 首页上传主图后在图片面板点击「搜索」，结果在新标签页打开；遇滑块在该标签页完成验证后继续。切换「严格同款」后进详情核对供货店铺与代发入口。
- 店长搬家「预览复制」支持逐行填入 1688 商品详情链接；提交后通过「复制日志」按来源商品 ID 核对抖店商品 ID 与实际状态（含「已下架／待审核」），已有复制成功记录的店铺会在后续任务自动去重。

## 完整真机验收环境（L4 全链路）

复制 `.env.acceptance.example` 到 `.env.acceptance`。验收环境使用独立的 Compose 项目、端口、SQLite、n8n 数据目录和 Chrome 用户目录（默认位于 `data/acceptance/stack`）。n8n、Worker 和 Chrome 的默认验收端口分别为 `15678`、`13100` 和 `19222`。

1. 填写 `INTERNAL_API_TOKEN` 与模型凭证，先保持 `EXECUTION_MODE=mock` 启动并导入 7 条工作流，在 `http://localhost:15678` 全部激活：

   ```sh
   pnpm test:acceptance config
   pnpm test:acceptance n8n-up
   pnpm test:acceptance n8n-import
   ```

2. 启动验收 Worker 并执行健康检查与 L3 Mock E2E：

   ```sh
   pnpm test:acceptance worker
   pnpm test:acceptance check
   ```

3. 切换 `EXECUTION_MODE=live` 重启 Worker，接入 `ANDROID_DEVICE_ID` 对应手机并启动独立 Chrome 登录 1688 与测试 ERP 店铺（配置 `<ERP>_TEST_SHOP_SELECTOR` 与 `<ERP>_TEST_SHOP_ID`）：

   ```sh
   pnpm test:acceptance chrome
   pnpm test:acceptance check
   ```

4. 从验收看板（`http://localhost:13100/dashboard`）或直接调用 `POST http://localhost:15678/webhook/start-pipeline` 发起小批量任务（如选品 1–3 款、1 家店铺）。到达草稿审批后执行证据核验；如需验证真实上架，设置 `ACCEPTANCE_PUBLISH=true` 并在看板审批后加 `--published` 复核：

   ```sh
   pnpm test:acceptance verify job_<UUID>
   pnpm test:acceptance verify job_<UUID> --published
   ```

   `verify` 核查已完成阶段、有效底价、草稿回执与已核验上架 ID，并输出 `job_<UUID>-evidence.json`；暂停或失败时可用 `pnpm test:acceptance evidence job_<UUID>` 导出同格式证据。验收结束后停止 Worker 和测试 Chrome，并用 `pnpm test:acceptance n8n-down` 停止 Compose 项目。
