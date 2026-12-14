import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { calculateFloorPrice } from '../src/domain/floor-price.js';
import { matchedDraftResult } from '../src/domain/offer-copy.js';
import { normalizeNewStep } from '../src/domain/pipeline.js';
import { is1688OfferId, parse1688ShopId } from '../src/domain/sourcing-1688.js';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import { TaskStore } from '../src/store/task-store.js';
import type { StageName } from '../src/types.js';
import { acceptanceRoot, required } from './acceptance-env.js';
import { resolveAdbDeviceId } from './worker.js';
import { fixtureAdapters, sample, stages, type StageFixture } from './stage-fixture.js';

const usage = 'pnpm test:stage <M1|M2|M3|M4|M5a|M5b> [--fixture file.json] [--live] [--env .env.test] [--approve-publish] [--resume run-id] [--draft-receipt file.json]';
const runRoot = path.join(acceptanceRoot, 'runs');
const jobId = 'acceptance';
const owner = 'local-acceptance';
const execFileAsync = promisify(execFile);

export async function resolveVerifyAndroidDevice(env: NodeJS.ProcessEnv = process.env,
  readAdbDevices: () => Promise<string> = async () => {
    const { stdout } = await execFileAsync('adb', ['devices'], { timeout: 5_000 });
    return String(stdout);
  }): Promise<string> {
  const configured = env.ANDROID_DEVICE_ID?.trim();
  if (configured) return resolveAdbDeviceId(configured, '');
  return resolveAdbDeviceId(undefined, await readAdbDevices());
}

function uniqueIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim()) &&
    new Set(value).size === value.length;
}

async function seed(store: TaskStore, stage: StageName, fixture: StageFixture, inputImage: string | undefined) {
  const module = stage === 'M5b_Publish' ? 'M5a_Draft' : stage;
  const step = normalizeNewStep(module, { ...(module === 'M1_Discover' ? { limit: 1 } : {}),
    ...(module === 'M5a_Draft' ? { top_n: 1 } : {}), ...fixture.params });
  const { params } = step;
  store.createJob({ job_id: jobId, owner_id: owner, raw_prompt: '独立阶段验收',
    pipeline: [step] });
  if (stage === 'M1_Discover') {
    store.enqueueOrStartJob(jobId);
    return;
  }

  const { item, shop, batch } = fixture;
  if (stage !== 'M5b_Publish') {
    if (!item?.title?.trim() || !Number.isFinite(item.price) || item.price <= 0 ||
        !Number.isSafeInteger(item.sales) || item.sales < 0) throw new Error('fixture.item 需要有效标题、售价和销量');
    const itemId = jobId + '_item_1';
    store.insertCandidateItem({ job_id: jobId, item_id: itemId, douyin_title: item.title, douyin_price: item.price,
      douyin_sales: item.sales, image_path: inputImage ?? 'fixture.png' });
    if (stage === 'M4_Enrich' || stage === 'M5a_Draft') {
      if (item.pdd_floor !== undefined) store.updateItemPddPrice(itemId, [], item.pdd_floor);
      if (!shop || parse1688ShopId(shop.url) !== shop.id) throw new Error('提供与 1688 地址对应的 fixture.shop.id');
      store.upsertSupplierShop({ shop_id: shop.id, shop_url: shop.url, last_job_id: jobId });
      if (params.copy_mode === 'matched_offers' && !is1688OfferId(item.offer_id)) throw new Error('商品链接验收需要 fixture.item.offer_id');
      store.updateItemSourcing(itemId, shop.id, item.source_cost ?? null, item.offer_id);
      if (stage === 'M5a_Draft') {
        const margin = item.margin;
        if (typeof margin !== 'number' || !Number.isFinite(margin) || margin < 0 || margin > 1) throw new Error('草稿验收需要已核定的 item.margin');
        store.updateItemEnrichDecision(itemId, 'qualified', margin);
      }
    }
    store.enqueueOrStartJob(jobId);
    return;
  }

  if (!shop || parse1688ShopId(shop.url) !== shop.id || !batch ||
      !['miaoshou', 'doudian'].includes(batch.erp) || !uniqueIds(batch.draft_ids) ||
      batch.draft_ids.length < 1 || batch.draft_ids.length > 30) throw new Error('需要真实对应的 1688 店铺、ERP 和去重后的草稿 ID');
  store.upsertSupplierShop({ shop_id: shop.id, shop_url: shop.url, last_job_id: jobId });
  // Reconstruct the same source-to-target checkpoint that M5a records before approval.
  if (batch.target_shop_id !== undefined || batch.items !== undefined) {
    if (batch.erp !== 'doudian' || typeof batch.target_shop_id !== 'string' || !Array.isArray(batch.items)) {
      throw new Error('按商品复制的验收批次需要目标店铺和逐件回执');
    }
    const sourceIds = batch.items.map(item => item?.source_id);
    const receipt = matchedDraftResult(batch.target_shop_id, sourceIds, batch.items);
    if (!receipt || receipt.draft_ids.length !== batch.draft_ids.length ||
        !batch.draft_ids.every(id => receipt.draft_ids.includes(id))) throw new Error('验收批次商品与复制回执不一致');
    store.beginMatchedDraft(jobId, shop.id, batch.target_shop_id, sourceIds);
    store.finishDraft(jobId, shop.id, receipt);
  }
  store.createPublishBatch({ batch_id: 'acceptance-batch', job_id: jobId, supplier_shop_id: shop.id,
    draft_success_count: batch.draft_ids.length, draft_failed_count: 0, report_json: batch });
  store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });
  if (!store.resolveDraftApproval(jobId, ['acceptance-batch'], owner, true)) throw new Error('无法审批验收批次');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { fixture: { type: 'string' }, live: { type: 'boolean' }, env: { type: 'string' },
      'approve-publish': { type: 'boolean' }, resume: { type: 'string' },
      'draft-receipt': { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) { console.log(usage); return; }
  if (positionals.length !== 1 || !Object.hasOwn(stages, positionals[0])) throw new Error(usage);
  const stage = stages[positionals[0] as keyof typeof stages];
  const live = Boolean(values.live);
  if (live && process.env.ACCEPTANCE_STACK !== 'true') throw new Error('请通过 pnpm test:stage 启动真机验收');
  if (live && stage === 'M5b_Publish' && (!values['approve-publish'] || process.env.ACCEPTANCE_PUBLISH !== 'true')) {
    throw new Error('上架测试需要 TEST_PUBLISH=true 和 --approve-publish');
  }
  if (live && stage !== 'M4_Enrich') required(process.env, 'MIDSCENE_MODEL_API_KEY');
  if (values.resume && (values.fixture || !/^run-[a-zA-Z0-9]+$/.test(values.resume))) throw new Error('请用原验收运行 ID 续跑');
  if (values['draft-receipt'] && (!values.resume || stage !== 'M5a_Draft')) throw new Error('草稿回执仅用于续跑 M5a');
  if (live && stage !== 'M1_Discover' && !values.fixture && !values.resume) throw new Error('实跑请通过 --fixture 提供上游数据');

  await mkdir(runRoot, { recursive: true });
  const runDir = values.resume ? path.join(runRoot, values.resume) : await mkdtemp(path.join(runRoot, 'run-'));
  const inputFile = path.join(runDir, 'input.json');
  const captureDir = path.join(runDir, 'captures');
  const previous = values.resume ? JSON.parse(await readFile(inputFile, 'utf8')) : undefined;
  if (previous && (previous.stage !== stage || previous.live !== live)) throw new Error('续跑需要原阶段和运行模式');
  const fixture: StageFixture = previous?.fixture ?? (values.fixture ? JSON.parse(await readFile(values.fixture, 'utf8')) : sample);
  let resource: string | undefined;
  if (live && ['M1_Discover', 'M2_PriceCheck'].includes(stage)) resource = await resolveVerifyAndroidDevice();
  if (live && (stage === 'M5a_Draft' || stage === 'M5b_Publish')) {
    const erp = stage === 'M5a_Draft'
      ? normalizeNewStep(stage, fixture.params ?? {}).params.erp : fixture.batch?.erp;
    if (erp !== 'miaoshou' && erp !== 'doudian') throw new Error('草稿验收需要有效的 ERP 配置');
    resource = required(process.env, erp.toUpperCase() + '_TEST_SHOP_ID');
  }
  if (previous && previous.resource !== resource) throw new Error('续跑需要使用原验收设备或 ERP 测试店铺');
  let inputImage: string | undefined = previous?.inputImage;
  if (!previous && live && ['M2_PriceCheck', 'M3_Sourcing'].includes(stage)) {
    if (!values.fixture || !fixture.item?.image) throw new Error('fixture.item.image 需要本地商品主图');
    inputImage = path.join(runDir, 'input.png');
    const { default: sharp } = await import('sharp');
    await sharp(path.resolve(path.dirname(values.fixture), fixture.item.image)).png().toFile(inputImage);
  }
  if (!previous) await writeFile(inputFile, JSON.stringify({ stage, live, fixture, inputImage, resource }, null, 2));
  console.log('验收运行目录 ' + runDir);

  const store = TaskStore.openWorker(path.join(runDir, 'worker.db'), live ? 'live' : 'mock');
  let disconnect: (() => Promise<void>) | undefined;
  try {
    if (!previous) await seed(store, stage, fixture, inputImage);
    const job = store.getJob(jobId);
    if (!job) throw new Error('验收运行未完成初始化，请开启新运行');
    if (values['draft-receipt']) {
      const { shop_id, source_ids, draft_ids, target_shop_id, items } = JSON.parse(await readFile(values['draft-receipt'], 'utf8'));
      const valid = typeof shop_id === 'string' && (target_shop_id !== undefined || items !== undefined
        ? typeof target_shop_id === 'string' && store.reconcileMatchedDraftReceipt(jobId, shop_id, target_shop_id, items)
        : uniqueIds(source_ids) && uniqueIds(draft_ids) && store.reconcileDraftReceipt(jobId, shop_id, source_ids, draft_ids));
      if (!valid) throw new Error('回执与当前导入记录不符');
    } else if (previous && job.status !== 'running') {
      const cardAction = job.status === 'paused_captcha' ? 'resume_captcha' : 'reconcile_publish';
      if (!store.applyJobAction(job, cardAction, { step_index: job.current_step,
        pause_id: store.currentPauseId(jobId, job.current_step), review_id: store.latestLogId(jobId) }, false)) {
        throw new Error('该状态不能直接续跑。草稿导入待核对时可提供 --draft-receipt');
      }
    }

    let runner: DeviceRunner;
    if (live && stage !== 'M4_Enrich') {
      const { createLiveRunner } = await import('../src/runner/live-runner.js');
      ({ runner, disconnect } = await createLiveRunner(store, { acceptance: true, captureDir }));
    } else {
      runner = new DeviceRunner(store, createPipelineStageExecutor({ store, ...fixtureAdapters(fixture) }));
    }
    const request = store.currentStage(store.getJob(jobId)!);
    if (!request || request.module !== stage) throw new Error('没有可领取的验收步骤');
    const result = await runner.submitStage(request);
    const details = store.describeJob(jobId)!;
    const price_decisions = details.items.filter(item => item.pdd_raw_prices_json !== null).map(item => ({
      item_id: item.item_id, ...calculateFloorPrice(item.douyin_price, JSON.parse(item.pdd_raw_prices_json!), {
        minPriceRatio: Number(request.params.min_price_ratio ?? 0.15),
      }),
    }));
    const artifacts = await readdir(path.join(captureDir, jobId)).catch(() => []);
    const resultPath = path.join(runDir, 'result-' + details.steps.at(-1)!.id + '.json');
    await writeFile(resultPath, JSON.stringify({ mode: live ? 'live' : 'fixture', request, result, ...details,
      price_decisions, artifacts: artifacts.map(file => path.join(captureDir, jobId, file)) }, null, 2));
    console.log(result.status + ' ' + resultPath);
    if (result.status === 'paused_captcha' || result.status === 'awaiting_reconciliation') process.exitCode = 2;
    else if (result.status === 'failed' || (live && (
      (stage === 'M1_Discover' && !details.items.length) ||
      (stage === 'M2_PriceCheck' && !result.summary.matched_floor_price_count) ||
      (stage === 'M3_Sourcing' && !result.summary.sourced_count) ||
      (stage === 'M5a_Draft' && !result.draft_report?.draft_success_count)
    ))) process.exitCode = 1;
  } finally {
    store.close();
    await disconnect?.();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
