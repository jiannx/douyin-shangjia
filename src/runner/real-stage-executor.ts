import { runM5aDraft, runM5bPublish } from './publish-stages.js';
import { calculateFloorPrice } from '../domain/floor-price.js';
import { runEnrichFilter } from '../domain/enrich-engine.js';
import { selectBest1688Supplier } from '../domain/sourcing-1688.js';
import type { FeishuImageUploader } from '../feishu/image-uploader.js';
import type { TaskStore } from '../store/task-store.js';
import type { StageRunRequest, StageRunResult } from '../types.js';
import type { StageExecutor } from './device-runner.js';
import {
  CaptchaDetectedError,
  type MobileAutomationAdapter,
  type WebAutomationAdapter,
} from './stage-adapters.js';

export interface PipelineExecutorDeps {
  store: TaskStore;
  mobile: MobileAutomationAdapter;
  web: WebAutomationAdapter;
  uploadCaptchaImage?: FeishuImageUploader;
}

/**
 * 串联 M1_Discover -> M2_PriceCheck -> M3_Sourcing -> M4_Enrich -> M5a_Draft -> M5b_Publish 的完整执行器
 */
export function createPipelineStageExecutor(deps: PipelineExecutorDeps): StageExecutor {
  const { store, mobile, web, uploadCaptchaImage } = deps;

  return async (req: StageRunRequest): Promise<StageRunResult> => {
    try {
      switch (req.module) {
        case 'M1_Discover':
          return await runM1Discover(req, store, mobile);
        case 'M2_PriceCheck':
          return await runM2PriceCheck(req, store, mobile);
        case 'M3_Sourcing':
          return await runM3Sourcing(req, store, web);
        case 'M4_Enrich':
          return await runM4Enrich(req, store);
        case 'M5a_Draft':
          return await runM5aDraft(req, store, web);
        case 'M5b_Publish':
          return await runM5bPublish(req, store, web);
        default: {
          const exhaustive: never = req.module;
          throw new Error(`Unsupported stage module: ${String(exhaustive)}`);
        }
      }
    } catch (err) {
      if (err instanceof CaptchaDetectedError) {
        const imageKey = uploadCaptchaImage
          ? await uploadCaptchaImage(err.screenshotPath).catch(() => null)
          : null;
        return {
          job_id: req.job_id,
          step_index: req.step_index,
          module: req.module,
          status: 'paused_captcha',
          summary: { message: err.message },
          screenshot_path: err.screenshotPath,
          feishu_image_key: imageKey ?? undefined,
        };
      }
      throw err;
    }
  };
}

async function runM1Discover(
  req: StageRunRequest,
  store: TaskStore,
  mobile: MobileAutomationAdapter,
): Promise<StageRunResult> {
  const keyword = String(req.params.keyword ?? '男装');
  const salesMin = Number(req.params.sales_min ?? 10);
  const salesMax = Number(req.params.sales_max ?? 1000);
  const limit = Number(req.params.limit ?? 10);
  const discovered = await mobile.discoverDouyinItems({
    jobId: req.job_id,
    keyword,
    salesMin,
    salesMax,
    limit,
  });

  store.replaceDiscoveredItems(req.job_id, discovered.map((d, i) => ({
    item_id: `${req.job_id}_item_${i + 1}`, job_id: req.job_id, douyin_item_id: d.douyin_item_id ?? null,
    douyin_title: d.title, douyin_price: d.price, douyin_sales: d.sales, image_path: d.image_path,
  })));

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: { keyword, discovered_count: discovered.length },
  };
}

async function runM2PriceCheck(
  req: StageRunRequest,
  store: TaskStore,
  mobile: MobileAutomationAdapter,
): Promise<StageRunResult> {
  const minPriceRatio = Number(req.params.min_price_ratio ?? 0.15);
  const items = store.listJobItems(req.job_id);
  let matchedCount = 0;

  try {
    for (const item of items) {
      if (item.pdd_raw_prices_json !== null) {
        if (item.pdd_floor_price !== null) matchedCount += 1;
        continue;
      }
      const rawCandidates = await mobile.searchPddByImage({
        jobId: req.job_id,
        itemId: item.item_id,
        localImagePath: item.image_path,
      });
      const cleaned = calculateFloorPrice(item.douyin_price, rawCandidates, { minPriceRatio });
      store.updateItemPddPrice(item.item_id, rawCandidates, cleaned.floorPrice);
      if (cleaned.floorPrice !== null) {
        matchedCount += 1;
      }
    }
  } finally {
    await mobile.releaseMobileSession?.();
  }

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: { checked_count: items.length, matched_floor_price_count: matchedCount },
  };
}

async function runM3Sourcing(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
): Promise<StageRunResult> {
  const items = store.listJobItems(req.job_id);
  let sourcedCount = 0;

  for (const item of items) {
    if (item.supplier_shop_id !== null) {
      sourcedCount += 1;
      continue;
    }
    const candidates = await web.search1688ByImage({
      jobId: req.job_id,
      itemId: item.item_id,
      localImagePath: item.image_path,
    });
    const best = selectBest1688Supplier(candidates, { requireDropshipping: true });
    if (!best) {
      store.updateItemSourcing(item.item_id, null, null);
      continue;
    }

    store.upsertSupplierShop({
      shop_id: best.shopId,
      shop_name: best.shopName,
      shop_url: best.shopUrl,
      supports_dropshipping: best.supportsDropshipping,
      repeat_buyer_rate: best.repeatBuyerRate,
      rating_score: best.ratingScore,
      last_job_id: req.job_id,
    });
    store.updateItemSourcing(item.item_id, best.shopId, best.unitPrice ?? null);
    sourcedCount += 1;
  }

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: { total_items: items.length, sourced_count: sourcedCount },
  };
}

async function runM4Enrich(req: StageRunRequest, store: TaskStore): Promise<StageRunResult> {
  const minMargin = Number(req.params.min_margin ?? 0.35);
  const maxShops =
    req.params.max_shops !== undefined ? Number(req.params.max_shops) : undefined;

  const items = store.listJobItems(req.job_id);
  const enrichInput = items.map((item) => {
    const shop = item.supplier_shop_id ? store.getSupplierShop(item.supplier_shop_id) : null;
    return {
      item_id: item.item_id,
      douyin_price: item.douyin_price,
      pdd_floor_price: item.pdd_floor_price,
      source_1688_price: item.source_1688_price,
      supplier_shop_id: item.supplier_shop_id,
      supplier_shop_name: shop?.shop_name ?? null,
      supplier_shop_url: shop?.shop_url ?? null,
    };
  });

  const result = runEnrichFilter(enrichInput, store, { minMargin, maxShops });
  for (const decision of result.decisions) {
    store.updateItemEnrichDecision(
      decision.item_id,
      decision.decision,
      decision.estimated_margin,
      decision.reason ?? null,
    );
  }

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      ...result.stats,
      qualified_shop_ids: result.qualifiedShops.map((s) => s.shop_id),
    },
  };
}
