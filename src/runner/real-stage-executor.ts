import { DISCOVERY_TIMEOUT_MESSAGE } from '../domain/discovery-progress.js';
import { runM5aDraft, runM5bPublish } from './publish-stages.js';
import { calculateFloorPrice } from '../domain/floor-price.js';
import { runEnrichFilter, type EnrichResult } from '../domain/enrich-engine.js';
import { parsePersisted1688Candidates } from '../domain/sourcing-1688.js';
import { is1688OfferId } from '../domain/sourcing-1688.js';
import { effectiveCopyMode, usesMatchedOfferCopy } from '../domain/pipeline.js';
import { stageDevice } from '../domain/stage-device.js';
import type { TaskStore } from '../store/task-store.js';
import type { CandidateItemRecord, StageRunRequest, StageRunResult } from '../types.js';
import { persistSourcingCandidates, sourceItem, SourcingPrefetcher } from './sourcing-prefetch.js';
import type { StageExecutor } from './device-runner.js';
import {
  discoveryMetrics, priceCheckMetrics, sourcingMetrics,
  type DiscoveryMetrics, type PriceCheckMetrics, type SourcingMetrics,
} from './stage-metrics.js';
import {
  CaptchaDetectedError,
  StageCancelledError,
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
  sourcingPrefetchEnabled?: boolean;
}

/**
 * 串联 M1_Discover -> M2_PriceCheck -> M3_Sourcing -> M4_Enrich -> M5a_Draft -> M5b_Publish 的完整执行器
 */
export function createPipelineStageExecutor(deps: PipelineExecutorDeps): StageExecutor {
  const { store, mobile, web } = deps;

  const prefetcher = new SourcingPrefetcher(store, web);
  const prefetchEnabled = deps.sourcingPrefetchEnabled ?? process.env.SOURCING_1688_PREFETCH !== 'false';

  return async (req, context): Promise<StageRunResult> => {
    const discovery = req.module === 'M1_Discover' ? discoveryMetrics() : undefined;
    const priceCheck = req.module === 'M2_PriceCheck' ? priceCheckMetrics() : undefined;
    const sourcing = req.module === 'M3_Sourcing' ? sourcingMetrics() : undefined;
    try {
      if (req.module === 'M1_Discover' || req.module === 'M3_Sourcing') await prefetcher.discardTerminalJobs();
      switch (req.module) {
        case 'M1_Discover': {
          const job = store.getJob(req.job_id);
          const prefetch = context && prefetchEnabled && job?.status === 'running' &&
            job.pipeline[req.step_index + 1]?.module === 'M3_Sourcing'
            ? prefetcher.begin(req, context, usesMatchedOfferCopy(job)) : undefined;
          let result: StageRunResult | undefined;
          try {
            result = await runM1Discover(req, store, mobile, discovery!, prefetch?.wake, context?.signal);
            return result;
          } finally {
            if (prefetch) {
              const started = performance.now();
              await prefetch.finish(result?.status === 'done' && Number(result.summary.discovered_count) > 0);
              if (result) result.summary.prefetch_wait_ms = Math.round(performance.now() - started);
            }
          }
        }
        case 'M2_PriceCheck':
          return await runM2PriceCheck(req, store, mobile, priceCheck!, context?.signal);
        case 'M3_Sourcing': {
          const pausedItemId = await prefetcher.takeOver(req.job_id, sourcing!);
          const result = await runM3Sourcing(req, store, web, sourcing!, pausedItemId, context?.signal);
          prefetcher.complete(req.job_id);
          return result;
        }
        case 'M4_Enrich':
          if (context?.signal.aborted) throw new StageCancelledError();
          return await runM4Enrich(req, store);
        case 'M5a_Draft': {
          if (context?.signal.aborted) throw new StageCancelledError();
          const job = store.getJob(req.job_id);
          if (job && !job.pipeline.some(step => step.module === 'M4_Enrich')) {
            prepareDraftSelectionWithoutEnrich(req.job_id, store);
          }
          const result = await runM5aDraft(req, store, web, context);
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
          return await runM5bPublish(req, store, web, context);
        default: {
          const exhaustive: never = req.module;
          throw new Error(`Unsupported stage module: ${String(exhaustive)}`);
        }
      }
    } catch (err) {
      if (err instanceof StageCancelledError || context?.signal.aborted) {
        if (sourcing) web.clearSourcingCache?.(req.job_id);
        throw err instanceof StageCancelledError ? err : new StageCancelledError();
      }
      if (err instanceof CaptchaDetectedError) {
        const device = stageDevice(req.module);
        return {
          job_id: req.job_id,
          step_index: req.step_index,
          module: req.module,
          status: 'paused_captcha',
          device,
          summary: {
            ...discovery, ...priceCheck, ...sourcing,
            message: err.message,
            ...(err.reason && { reason: err.reason }),
            ...(device && { device }),
            ...(err.resourceKey && { resource_key: err.resourceKey }),
          },
          screenshot_path: err.screenshotPath,
        };
      }
      if (sourcing || priceCheck) {
        if (sourcing) web.clearSourcingCache?.(req.job_id);
        return { job_id: req.job_id, step_index: req.step_index, module: req.module,
          status: 'failed', summary: { ...sourcing, ...priceCheck }, error_msg: err instanceof Error ? err.message : String(err) };
      }
      throw err;
    }
  };
}

async function runM1Discover(
  req: StageRunRequest,
  store: TaskStore,
  mobile: MobileAutomationAdapter,
  metrics: DiscoveryMetrics,
  wakePrefetch?: () => void,
  signal?: AbortSignal,
): Promise<StageRunResult> {
  const keyword = String(req.params.keyword ?? '男装');
  const salesMin = Number(req.params.sales_min ?? 10);
  const salesMax = Number(req.params.sales_max ?? 1000);
  const limit = Number(req.params.limit ?? 10);
  const deadlineMs = store.getDiscoveryProgress(req.job_id)?.deadline_ms;
  const withinTime = () => !signal?.aborted && (deadlineMs === undefined || Date.now() < deadlineMs);
  const existing = store.listJobItems(req.job_id);
  const existingTitles = existing.map(item => item.douyin_title);
  const titles = new Set(existingTitles.map(normalizeCardTitle));
  const ids = new Set(existing.map(item => item.douyin_item_id).filter(Boolean));
  let discoveredCount = existing.length;
  const saveItem = (item: DiscoveredDouyinItem) => {
    if (!withinTime()) return false;
    const title = normalizeCardTitle(item.title);
    const id = item.douyin_item_id;
    if (!title || discoveredCount >= limit || titles.has(title) || (id && ids.has(id))) return false;
    store.insertCandidateItem({
      item_id: `${req.job_id}_item_${discoveredCount + 1}`, job_id: req.job_id, douyin_item_id: id ?? null,
      douyin_title: item.title, douyin_price: item.price, douyin_sales: item.sales, image_path: item.image_path,
      douyin_detail_screenshot_path: item.detail_screenshot_path,
    });
    wakePrefetch?.();
    titles.add(title);
    if (id) ids.add(id);
    discoveredCount += 1;
    store.recordDiscoveryEvent(req.job_id, { kind: 'accepted', title: item.title });
    return true;
  };
  if (signal?.aborted) throw new StageCancelledError();
  const discovery = discoveredCount >= limit ? [] : await mobile.discoverDouyinItems({
    jobId: req.job_id,
    keyword,
    salesMin,
    salesMax,
    limit: limit - discoveredCount,
    existingTitles,
    deadlineMs,
    signal,
    metrics,
    onItem: saveItem,
    onProgress: event => {
      if (withinTime()) store.recordDiscoveryEvent(req.job_id, event);
    },
  });
  if (signal?.aborted) throw new StageCancelledError();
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
    summary: { keyword, target_count: limit, discovered_count: discoveredCount, stop_reason: stopReason, ...metrics,
      ...(!Array.isArray(discovery) && {
        ...discovery.metrics,
        search_retries: discovery.searchRetries, logo_rejected_count: discovery.logoRejectedCount, detail: discovery.detail,
      }) },
  };
}

async function runM2PriceCheck(
  req: StageRunRequest,
  store: TaskStore,
  mobile: MobileAutomationAdapter,
  metrics: PriceCheckMetrics,
  signal?: AbortSignal,
): Promise<StageRunResult> {
  const minPriceRatio = Number(req.params.min_price_ratio ?? 0.15);
  const job = store.getJob(req.job_id);
  const scope = req.params.scope ?? 'all';
  const items = store.listJobItems(req.job_id);
  let fallbackCheckedCount = 0;
  let qualifiedCheckedCount = 0;
  const check = async (item: CandidateItemRecord) => {
    if (signal?.aborted) throw new StageCancelledError();
    const rawCandidates = await mobile.searchPddByImage({
      jobId: req.job_id,
      itemId: item.item_id,
      localImagePath: item.image_path,
      signal,
      metrics,
      ...(req.params.link_mode === 'floor_only' && {
        link: { mode: 'floor_only', douyinPrice: item.douyin_price, minPriceRatio },
      }),
    });
    if (signal?.aborted) throw new StageCancelledError();
    const cleaned = calculateFloorPrice(item.douyin_price, rawCandidates, { minPriceRatio });
    store.updateItemPddPrice(item.item_id, rawCandidates, cleaned.floorPrice);
  };

  try {
    if (scope !== 'deferred_enrich') {
      for (const item of items) {
        if (item.pdd_raw_prices_json === null) await check(item);
      }
    } else {
      const enrich = job?.pipeline[req.step_index + 1];
      if (job?.pipeline[req.step_index - 1]?.module !== 'M3_Sourcing' || enrich?.module !== 'M4_Enrich') {
        throw new Error('deferred_enrich 仅用于 1688 图搜后、核算毛利前的拼多多比价');
      }
      const useMatchedOffers = usesMatchedOfferCopy(job.pipeline);
      for (const item of items) {
        if (item.supplier_shop_id !== null && (!useMatchedOffers || is1688OfferId(item.source_1688_offer_id)) &&
          !(item.source_1688_price !== null && item.source_1688_price > 0) && item.pdd_raw_prices_json === null) {
          await check(item);
          fallbackCheckedCount += 1;
        }
      }

      // Fill evidence for the initial qualified set, then re-evaluate after
      // each pass because another job may have reserved a supplier shop.
      for (let pass = 0; ; pass += 1) {
        const missing = missingQualifiedQuotes(evaluateEnrich(req.job_id, store, enrich.params));
        if (!missing.length) break;
        if (pass === 3) throw new Error('供货店铺历史持续变化，请重试拼多多比价以补齐证据。');
        for (const item of missing) {
          await check(item);
          qualifiedCheckedCount += 1;
        }
      }
    }
  } finally {
    await mobile.releaseMobileSession?.();
  }

  const checked = store.listJobItems(req.job_id).filter(item => item.pdd_raw_prices_json !== null);
  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      scope, checked_count: checked.length,
      matched_floor_price_count: checked.filter(item => item.pdd_floor_price !== null).length,
      fallback_checked_count: fallbackCheckedCount, qualified_checked_count: qualifiedCheckedCount,
      skipped_count: items.length - checked.length, ...metrics,
    },
  };
}

async function runM3Sourcing(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
  metrics: SourcingMetrics,
  pausedItemId?: string,
  signal?: AbortSignal,
): Promise<StageRunResult> {
  if (signal?.aborted) throw new StageCancelledError();
  const canWrite = () => !signal?.aborted;
  const items = store.listJobItems(req.job_id);
  const useMatchedOffers = usesMatchedOfferCopy(store.getJob(req.job_id));
  const tail = items.filter(item => item.sourcing_status !== 'no_supplier' &&
    (item.sourcing_status !== 'matched' || (useMatchedOffers && !is1688OfferId(item.source_1688_offer_id))));
  // Re-enter the retained browser session before opening any other item.
  const resumeIndex = tail.findIndex(item => item.item_id === pausedItemId);
  if (resumeIndex >= 0) {
    if (signal?.aborted) throw new StageCancelledError();
    const [resumed] = tail.splice(resumeIndex, 1);
    metrics.tail_count += 1;
    await sourceItem(store, web, resumed, useMatchedOffers, metrics, canWrite);
  }
  if (tail.length > 1 && typeof web.search1688ByImagesBatch === 'function') {
    const started = performance.now();
    const detailBefore = metrics.detail_ms;
    try {
      await web.search1688ByImagesBatch({
        jobId: req.job_id,
        items: tail.map(item => ({ itemId: item.item_id, localImagePath: item.image_path })),
        signal,
        metrics,
        onItemResult: (itemId, candidates) => {
          if (signal?.aborted) throw new StageCancelledError();
          const item = tail.find(candidate => candidate.item_id === itemId);
          if (!item) throw new Error(`Unknown sourcing item: ${itemId}`);
          persistSourcingCandidates(store, item, candidates, useMatchedOffers);
          metrics.tail_count += 1;
        },
        onItemError: (itemId, error) => {
          if (signal?.aborted || error instanceof StageCancelledError) return;
          const item = tail.find(candidate => candidate.item_id === itemId);
          if (!item) return;
          store.recordItemSourcingResult(item.item_id, {
            status: 'failed', error: error instanceof Error ? error.message : String(error),
          });
        },
      });
    } finally {
      metrics.search_ms += Math.max(0, performance.now() - started - (metrics.detail_ms - detailBefore));
    }
  } else {
    for (const item of tail) {
      if (signal?.aborted) throw new StageCancelledError();
      metrics.tail_count += 1;
      await sourceItem(store, web, item, useMatchedOffers, metrics, canWrite);
    }
  }
  const sourcedCount = store.listJobItems(req.job_id).filter(item => item.sourcing_status === 'matched').length;

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: { total_items: items.length, sourced_count: sourcedCount, ...metrics },
  };
}

function evaluateEnrich(
  jobId: string,
  store: TaskStore,
  params: StageRunRequest['params'],
  options: { ignoreMargin?: boolean } = {},
) {
  const minMargin = Number(params.min_margin ?? 0.35);
  const maxShops = params.max_shops === undefined ? undefined : Number(params.max_shops);
  const job = store.getJob(jobId);
  const useMatchedOffers = usesMatchedOfferCopy(job);
  const draftStepTarget = job?.pipeline.find(step => step.module === 'M5a_Draft')?.params.target_shop_id;
  const targetShopId = job?.target_shop_id ?? (typeof draftStepTarget === 'string' && draftStepTarget.trim() ? draftStepTarget.trim() : null);
  const copyMode = effectiveCopyMode(job);
  const items = store.listJobItems(jobId);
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
      sourcing_candidates: parsePersisted1688Candidates(item.sourcing_candidates_json),
    };
  });

  return {
    items,
    result: runEnrichFilter(enrichInput, store, {
      minMargin,
      maxShops,
      useMatchedOffers,
      ignoreMargin: options.ignoreMargin,
      targetShopId,
      copyMode,
    }),
  };
}

function toStoreEnrichDecisions(jobId: string, result: EnrichResult) {
  const promotedCount = result.decisions.filter(decision => decision.selected_supplier?.promoted_from_pool).length;
  return {
    ...result,
    promoted_from_pool_count: promotedCount,
    decisions: result.decisions.map(({ selected_supplier, ...decision }) => ({
      ...decision,
      ...(selected_supplier?.promoted_from_pool && { selected_supplier: {
        shop: { shop_id: selected_supplier.shop_id, shop_name: selected_supplier.shop_name,
          shop_url: selected_supplier.shop_url, supports_dropshipping: selected_supplier.supports_dropshipping,
          repeat_buyer_rate: selected_supplier.repeat_buyer_rate, rating_score: selected_supplier.rating_score,
          last_job_id: jobId },
        price: selected_supplier.unit_price, offer_id: selected_supplier.offer_id,
      } }),
    })),
  } as unknown as EnrichResult & { promoted_from_pool_count: number };
}

function prepareDraftSelectionWithoutEnrich(jobId: string, store: TaskStore): void {
  store.evaluateAndApplyEnrichDecisions<EnrichResult & { promoted_from_pool_count: number }>(() => {
    const items = store.listJobItems(jobId);
    if (!items.some(item => item.filter_decision === 'pending')) return null;
    if (store.listJobPublishBatches(jobId).length || store.listPendingDraftAttempts(jobId).length) return null;
    const evaluation = evaluateEnrich(jobId, store, {}, { ignoreMargin: true });
    return toStoreEnrichDecisions(jobId, evaluation.result);
  });
}

function missingQualifiedQuotes({ items, result }: ReturnType<typeof evaluateEnrich>): CandidateItemRecord[] {
  const qualified = new Set(result.decisions.filter(item => item.decision === 'qualified').map(item => item.item_id));
  return items.filter(item => item.pdd_raw_prices_json === null && qualified.has(item.item_id));
}

async function runM4Enrich(req: StageRunRequest, store: TaskStore): Promise<StageRunResult> {
  const priceCheck = store.getJob(req.job_id)?.pipeline[req.step_index - 1];
  const deferred = priceCheck?.module === 'M2_PriceCheck' && priceCheck.params.scope === 'deferred_enrich';
  let writeStarted = 0;
  const result = store.evaluateAndApplyEnrichDecisions<EnrichResult & { promoted_from_pool_count: number }>(() => {
    const evaluation = evaluateEnrich(req.job_id, store, req.params);
    writeStarted = performance.now();
    if (deferred && missingQualifiedQuotes(evaluation).length) return null;
    return toStoreEnrichDecisions(req.job_id, evaluation.result);
  });
  if (!result) return {
    job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'failed',
    summary: { stop_reason: 'missing_deferred_price_evidence' },
    error_msg: '供货店铺历史已变化，重试任务可补齐新入围商品的拼多多证据。',
  };
  const dbWriteMs = performance.now() - writeStarted;

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      ...result.stats,
      promoted_from_pool_count: result.promoted_from_pool_count,
      db_write_ms: dbWriteMs,
      qualified_shop_ids: result.qualifiedShops.map((s) => s.shop_id),
    },
  };
}
