import { build1688CandidatePool, is1688OfferId, selectOptimal1688Supplier, type Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';
import { effectiveCopyMode, effectiveMinMargin } from '../domain/pipeline.js';
import type { TaskStore } from '../store/task-store.js';
import type { CandidateItemRecord, StageRunRequest } from '../types.js';
import type { StageExecutionContext } from './device-runner.js';
import { CaptchaDetectedError, type WebAutomationAdapter } from './stage-adapters.js';
import { sourcingMetrics, type SourcingMetrics } from './stage-metrics.js';

export async function sourceItem(
  store: TaskStore, web: WebAutomationAdapter, item: CandidateItemRecord,
  useMatchedOffers: boolean, metrics: SourcingMetrics, canWrite = () => true,
): Promise<boolean> {
  const started = performance.now();
  const detailBefore = metrics.detail_ms;
  try {
    const candidates = await web.search1688ByImage({
      jobId: item.job_id, itemId: item.item_id, localImagePath: item.image_path, metrics,
    }).finally(() => {
      metrics.search_ms += Math.max(0, performance.now() - started - (metrics.detail_ms - detailBefore));
    });
    if (!canWrite()) return false;
    persistSourcingCandidates(store, item, candidates, useMatchedOffers);
    return true;
  } catch (error) {
    if (canWrite()) store.recordItemSourcingResult(item.item_id, {
      status: 'failed', error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function persistSourcingCandidates(
  store: TaskStore, item: CandidateItemRecord, candidates: Alibaba1688ShopCandidate[], useMatchedOffers: boolean,
): void {
  const eligible = useMatchedOffers ? candidates.filter(candidate => is1688OfferId(candidate?.offerId)) : candidates;
  if (useMatchedOffers && candidates.length && !eligible.length) {
    throw new Error('1688 图搜返回了货源，但未核验到商品链接，无法按商品复制。');
  }
  const pool = build1688CandidatePool(eligible, { requireDropshipping: true, useMatchedOffers, limit: 8 });
  const job = store.getJob(item.job_id);
  const minMargin = effectiveMinMargin(job);
  const copyMode = effectiveCopyMode(job) ?? (useMatchedOffers ? 'matched_offers' : 'shop_top_offers');
  const isShopProcessed = job?.fanout_config
    ? () => false
    : (shopId: string) => store.isShopAlreadyPublishedOrDrafted(shopId, job?.target_shop_id, copyMode);
  const best = selectOptimal1688Supplier(pool, {
    douyinPrice: item.douyin_price, minMargin,
    isShopProcessed,
  });
  store.recordItemSourcingResult(item.item_id, best ? {
    status: 'matched', price: best.unitPrice ?? null, offerId: best.offerId, candidates: pool,
    shop: {
      shop_id: best.shopId, shop_name: best.shopName, shop_url: best.shopUrl,
      supports_dropshipping: best.supportsDropshipping, repeat_buyer_rate: best.repeatBuyerRate,
      rating_score: best.ratingScore, last_job_id: item.job_id,
    },
  } : { status: 'no_supplier', candidates: pool });
}

interface PrefetchProgress {
  metrics: SourcingMetrics;
  pause?: { itemId: string; error: CaptchaDetectedError; reported: boolean };
}

export class SourcingPrefetcher {
  private readonly progress = new Map<string, PrefetchProgress>();
  private readonly active = new Map<string, (keepInFlight: boolean) => Promise<void>>();

  constructor(private readonly store: TaskStore, private readonly web: WebAutomationAdapter) {}

  async discardTerminalJobs(): Promise<void> {
    for (const jobId of this.progress.keys()) {
      if (this.active.has(jobId)) continue;
      const job = this.store.getJob(jobId);
      if (job && job.status !== 'done' && job.status !== 'cancelled') continue;
      this.complete(jobId);
      await this.web.abandonSourcing?.(jobId);
    }
  }

  begin(req: StageRunRequest, context: StageExecutionContext, useMatchedOffers: boolean) {
    const jobId = req.job_id;
    const progress = this.progress.get(jobId) ?? { metrics: sourcingMetrics() };
    this.progress.set(jobId, progress);
    let stopped = false;
    let keepInFlight = true;
    let inFlight: Promise<void> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const deadline = this.store.getDiscoveryProgress(jobId)?.deadline_ms ?? Infinity;
    const canWrite = () => {
      const job = this.store.getJob(jobId);
      return keepInFlight && !context.signal.aborted && Date.now() < deadline &&
        job?.status === 'running' && job.current_step === req.step_index;
    };
    const stop = async (keep: boolean) => {
      stopped = true;
      keepInFlight &&= keep;
      clearTimeout(retry);
      await inFlight;
    };
    const abort = () => { void stop(false); };
    this.active.set(jobId, stop);
    context.signal.addEventListener('abort', abort, { once: true });

    const wake = () => {
      if (stopped || inFlight || progress.pause || !canWrite()) return;
      clearTimeout(retry);
      if (!this.store.nextPendingSourcingItem(jobId)) return;
      const borrowed = this.web.canPrefetchSourcing?.() !== false && context.tryBorrowChrome(async () => {
        if (stopped || !canWrite()) return;
        const item = this.store.nextPendingSourcingItem(jobId);
        if (!item) return;
        try {
          if (await sourceItem(this.store, this.web, item, useMatchedOffers, progress.metrics, canWrite)) {
            progress.metrics.prefetched_count += 1;
          }
        } catch (error) {
          if (error instanceof CaptchaDetectedError) {
            progress.pause = { itemId: item.item_id, error, reported: false };
          } else if (canWrite() && this.store.nextPendingSourcingItem(jobId)?.item_id === item.item_id) {
            // A write failure left no checkpoint. Leave retry to the formal stage.
            stopped = true;
          }
        }
      });
      if (!borrowed) {
        retry = setTimeout(wake, 100);
        return;
      }
      inFlight = borrowed.catch(() => { stopped = true; }).finally(() => {
        inFlight = undefined;
        wake();
      });
    };
    wake();
    return {
      wake,
      finish: async (succeeded: boolean) => {
        await stop(succeeded);
        this.active.delete(jobId);
        context.signal.removeEventListener('abort', abort);
        if (!succeeded) this.web.clearSourcingCache?.(jobId);
      },
    };
  }

  async takeOver(jobId: string, metrics: SourcingMetrics): Promise<string | undefined> {
    await this.active.get(jobId)?.(true);
    const progress = this.progress.get(jobId);
    if (!progress) return;
    Object.assign(metrics, progress.metrics);
    if (progress.pause && !progress.pause.reported) {
      progress.pause.reported = true;
      throw progress.pause.error;
    }
    return progress.pause?.itemId;
  }

  complete(jobId: string): void {
    this.progress.delete(jobId);
    this.web.clearSourcingCache?.(jobId);
  }
}
