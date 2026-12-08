import { DISCOVERY_TIMEOUT_MESSAGE } from '../domain/discovery-progress.js';
import { runM5aDraft, runM5bPublish } from './publish-stages.js';
import { calculateFloorPrice } from '../domain/floor-price.js';
import { runEnrichFilter } from '../domain/enrich-engine.js';
import { is1688OfferId, selectBest1688Supplier } from '../domain/sourcing-1688.js';
import { usesMatchedOfferCopy } from '../domain/pipeline.js';
import { stageDevice } from '../domain/stage-device.js';
import type { TaskStore } from '../store/task-store.js';
import type { StageRunRequest, StageRunResult } from '../types.js';
import type { StageExecutor } from './device-runner.js';
import {
  CaptchaDetectedError,
  normalizeCardTitle,
  type DiscoveredDouyinItem,
  type MobileAutomationAdapter,
  type WebAutomationAdapter,
} from './stage-adapters.js';

export interface PipelineExecutorDeps {
  store: TaskStore;
  mobile: MobileAutomationAdapter;
  web: WebAutomationAdapter;
  publishEnabled?: boolean;
}

/**
 * 串联 M1_Discover -> M2_PriceCheck -> M3_Sourcing -> M4_Enrich -> M5a_Draft -> M5b_Publish 的完整执行器
 */
export function createPipelineStageExecutor(deps: PipelineExecutorDeps): StageExecutor {
  const { store, mobile, web } = deps;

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
        case 'M5a_Draft': {
          const result = await runM5aDraft(req, store, web);
          return {
            ...result,
            ...(deps.publishEnabled !== undefined && { publish_enabled: deps.publishEnabled }),
          };
        }
        case 'M5b_Publish':
          if (deps.publishEnabled === false) {
            return {
              job_id: req.job_id,
              step_index: req.step_index,
              module: req.module,
              status: 'awaiting_reconciliation',
              summary: {},
              error_msg: '当前环境未开启正式上架，已阻止向抖店提交。',
            };
          }
          return await runM5bPublish(req, store, web);
        default: {
          const exhaustive: never = req.module;
          throw new Error(`Unsupported stage module: ${String(exhaustive)}`);
        }
      }
    } catch (err) {
      if (err instanceof CaptchaDetectedError) {
        const device = stageDevice(req.module);
        return {
          job_id: req.job_id,
          step_index: req.step_index,
          module: req.module,
          status: 'paused_captcha',
          device,
          summary: {
            message: err.message,
            ...(err.reason && { reason: err.reason }),
            ...(device && { device }),
          },
          screenshot_path: err.screenshotPath,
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
  const deadlineMs = store.getDiscoveryProgress(req.job_id)?.deadline_ms;
  const withinTime = () => deadlineMs === undefined || Date.now() < deadlineMs;
  const existing = store.listJobItems(req.job_id);
  const existingTitles = existing.map(item => item.douyin_title);
  const titles = new Set(existingTitles.map(normalizeCardTitle));
  const ids = new Set(existing.map(item => item.douyin_item_id).filter(Boolean));
  let discoveredCount = existing.length;
  const saveItem = (item: DiscoveredDouyinItem) => {
    if (!withinTime()) return;
    const title = normalizeCardTitle(item.title);
    const id = item.douyin_item_id;
    if (!title || discoveredCount >= limit || titles.has(title) || (id && ids.has(id))) return;
    store.insertCandidateItem({
      item_id: `${req.job_id}_item_${discoveredCount + 1}`, job_id: req.job_id, douyin_item_id: id ?? null,
      douyin_title: item.title, douyin_price: item.price, douyin_sales: item.sales, image_path: item.image_path,
      douyin_detail_screenshot_path: item.detail_screenshot_path,
    });
    titles.add(title);
    if (id) ids.add(id);
    discoveredCount += 1;
    store.recordDiscoveryEvent(req.job_id, { kind: 'accepted', title: item.title });
  };
  const discovery = discoveredCount >= limit ? [] : await mobile.discoverDouyinItems({
    jobId: req.job_id,
    keyword,
    salesMin,
    salesMax,
    limit: limit - discoveredCount,
    existingTitles,
    deadlineMs,
    onItem: saveItem,
    onProgress: event => {
      if (withinTime()) store.recordDiscoveryEvent(req.job_id, event);
    },
  });
  for (const item of Array.isArray(discovery) ? discovery : discovery.items) saveItem(item);
  const stopReason = discoveredCount >= limit ? 'target_reached'
    : Array.isArray(discovery) ? (discoveredCount ? 'search_exhausted' : 'no_qualified_items') : discovery.stopReason;
  const noMatches = discoveredCount === 0 && (stopReason === 'no_results' || stopReason === 'no_qualified_items');
  const incomplete = discoveredCount < limit && !noMatches;

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: incomplete ? 'failed' : 'done',
    ...(incomplete && { error_msg: stopReason === 'time_limit_reached'
      ? DISCOVERY_TIMEOUT_MESSAGE : '抖音选品未达到目标，处理后可继续补足。' }),
    summary: { keyword, target_count: limit, discovered_count: discoveredCount, stop_reason: stopReason,
      ...(!Array.isArray(discovery) && {
        search_retries: discovery.searchRetries, logo_rejected_count: discovery.logoRejectedCount, detail: discovery.detail,
      }) },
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
  const useMatchedOffers = usesMatchedOfferCopy(store.getJob(req.job_id)?.pipeline);
  let sourcedCount = 0;

  for (const item of items) {
    if (item.supplier_shop_id !== null && (!useMatchedOffers || is1688OfferId(item.source_1688_offer_id))) {
      sourcedCount += 1;
      continue;
    }
    const candidates = await web.search1688ByImage({
      jobId: req.job_id,
      itemId: item.item_id,
      localImagePath: item.image_path,
    });
    const eligible = useMatchedOffers ? candidates.filter(candidate => is1688OfferId(candidate?.offerId)) : candidates;
    if (useMatchedOffers && candidates.length && !eligible.length) {
      throw new Error('1688 图搜返回了货源，但未核验到商品链接，无法按商品复制。');
    }
    const best = selectBest1688Supplier(eligible, { requireDropshipping: true });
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
    store.updateItemSourcing(item.item_id, best.shopId, best.unitPrice ?? null, best.offerId);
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

  const useMatchedOffers = usesMatchedOfferCopy(store.getJob(req.job_id)?.pipeline);
  const items = store.listJobItems(req.job_id);
  const enrichInput = items.map((item) => {
    const shop = item.supplier_shop_id ? store.getSupplierShop(item.supplier_shop_id) : null;
    return {
      item_id: item.item_id,
      douyin_price: item.douyin_price,
      pdd_floor_price: item.pdd_floor_price,
      source_1688_price: item.source_1688_price,
      supplier_shop_id: item.supplier_shop_id,
      source_1688_offer_id: item.source_1688_offer_id,
      supplier_shop_name: shop?.shop_name ?? null,
      supplier_shop_url: shop?.shop_url ?? null,
    };
  });

  const result = runEnrichFilter(enrichInput, store, { minMargin, maxShops, useMatchedOffers });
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
