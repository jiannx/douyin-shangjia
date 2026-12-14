import type { DiscoveryEvent } from '../domain/discovery-progress.js';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import type { Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';
import type { StageName } from '../types.js';
import type { OfferCopyReceipt } from '../domain/offer-copy.js';
import type { PublishBatchExecutionResult, VerifyPublishedResult } from '../domain/publish-verification.js';
import type { DiscoveryMetrics, PriceCheckMetrics, SourcingMetrics } from './stage-metrics.js';

export const ANDROID_SCREEN_ASLEEP_MESSAGE = 'Android 屏幕处于休眠，请唤醒并解锁设备后重试';
export type ManualPauseReason = 'login_required' | 'security_verification' | 'android_unlock_required';

export class StageCancelledError extends Error {
  constructor(message = '任务已手动终止') {
    super(message);
    this.name = 'StageCancelledError';
  }
}

export class CaptchaDetectedError extends Error {
  constructor(
    public readonly stage: StageName,
    public readonly screenshotPath: string | undefined,
    message = `Captcha or risk popup detected during ${stage}`,
    public readonly reason?: ManualPauseReason,
    public readonly resourceKey?: string,
  ) {
    super(message);
    this.name = 'CaptchaDetectedError';
  }
}

export interface DiscoveredDouyinItem {
  douyin_item_id?: string | null;
  title: string;
  price: number;
  sales: number;
  image_path: string;
  detail_screenshot_path?: string;
}

export function normalizeCardTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 16);
}

export interface DouyinDiscoveryResult {
  items: DiscoveredDouyinItem[];
  stopReason: 'target_reached' | 'no_results' | 'no_qualified_items' | 'search_exhausted' | 'search_limit' |
    'budget_exhausted' | 'time_limit_reached' | 'search_interrupted' | 'rate_limited' | 'model_payment_required';
  searchRetries: number;
  logoRejectedCount: number;
  detail?: string;
  metrics?: DiscoveryMetrics;
}

export interface DouyinDiscoveryInput {
  jobId: string;
  keyword: string;
  salesMin: number;
  salesMax: number;
  limit: number;
  existingTitles?: readonly string[];
  deadlineMs?: number;
  signal?: AbortSignal;
  metrics?: DiscoveryMetrics;
  onItem?: (item: DiscoveredDouyinItem) => boolean | void;
  onProgress?: (event: DiscoveryEvent) => void;
}

export interface DraftShopResult {
  draft_success_count: number;
  draft_failed_count: number;
  warnings: string[];
  draft_ids: string[];
  target_shop_id?: string;
  items?: OfferCopyReceipt[];
}

export interface MobileAutomationAdapter {
  discoverDouyinItems(input: DouyinDiscoveryInput): Promise<DouyinDiscoveryResult | DiscoveredDouyinItem[]>;

  searchPddByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
    signal?: AbortSignal;
    metrics?: PriceCheckMetrics;
    link?: { mode: 'floor_only'; douyinPrice: number; minPriceRatio: number };
  }): Promise<PddPriceCandidate[]>;

  releaseMobileSession?(): Promise<void>;
  close?(): Promise<void>;
}

export interface PublishInput {
  jobId: string;
  batchId: string;
  shopId: string;
  draftIds: string[];
  erp: 'miaoshou' | 'doudian';
  targetShopId?: string;
}

export interface WebAutomationAdapter {
  list1688ShopTopOffers?(input: { jobId: string; shopId: string; shopUrl: string; topN: number }): Promise<string[]>;
  clearSourcingCache?(jobId: string): void;
  abandonSourcing?(jobId: string): Promise<void>;
  canPrefetchSourcing?(): boolean;
  search1688ByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
    signal?: AbortSignal;
    metrics?: SourcingMetrics;
  }): Promise<Alibaba1688ShopCandidate[]>;
  search1688ByImagesBatch?(input: {
    jobId: string;
    items: Array<{ itemId: string; localImagePath: string }>;
    signal?: AbortSignal;
    metrics?: SourcingMetrics;
    onItemResult?: (itemId: string, candidates: Alibaba1688ShopCandidate[]) => Promise<void> | void;
    onItemError?: (itemId: string, error: unknown) => Promise<void> | void;
  }): Promise<Map<string, Alibaba1688ShopCandidate[]>>;

  draftTopProducts(input: {
    jobId: string;
    shopId: string;
    shopUrl: string;
    topN: number;
    beforeSave: (sourceIds: string[]) => void;
    erp: 'miaoshou' | 'doudian';
  }): Promise<DraftShopResult>;

  matchedOfferTarget?(targetShopId?: string): string;
  draftMatchedOffers?(input: {
    jobId: string;
    sourceIds: string[];
    targetShopId: string;
    targetStatus?: 'draft' | 'off_shelf';
    beforeSave: (baseline?: string[], skipped?: OfferCopyReceipt[]) => void;
  }): Promise<OfferCopyReceipt[]>;
  checkMatchedOffersStatus?(input: {
    baseline?: string[];
    jobId: string;
    targetShopId: string;
    targetStatus?: 'draft' | 'off_shelf';
    items: Array<{ sourceId: string; productId?: string }>;
  }): Promise<OfferCopyReceipt[]>;

  publishDraftBatch(input: PublishInput & { beforeSubmit(submittedIds?: string[]): void }): Promise<PublishBatchExecutionResult>;
  verifyPublished(input: PublishInput): Promise<VerifyPublishedResult>;
}
