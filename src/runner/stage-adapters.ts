import type { PddPriceCandidate } from '../domain/floor-price.js';
import type { Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';
import type { StageName } from '../types.js';

export class CaptchaDetectedError extends Error {
  constructor(
    public readonly stage: StageName,
    public readonly screenshotPath: string,
    message = `Captcha or risk popup detected during ${stage}`,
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
}

export interface DraftShopResult {
  draft_success_count: number;
  draft_failed_count: number;
  warnings: string[];
  draft_ids: string[];
}

export interface MobileAutomationAdapter {
  discoverDouyinItems(input: {
    jobId: string;
    keyword: string;
    salesMin: number;
    salesMax: number;
    limit: number;
  }): Promise<DiscoveredDouyinItem[]>;

  searchPddByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
  }): Promise<PddPriceCandidate[]>;

  releaseMobileSession?(): Promise<void>;
}

export interface PublishInput {
  jobId: string;
  batchId: string;
  shopId: string;
  draftIds: string[];
  erp: 'miaoshou' | 'doudian';
}

export interface WebAutomationAdapter {
  search1688ByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
  }): Promise<Alibaba1688ShopCandidate[]>;

  draftTopProducts(input: {
    jobId: string;
    shopId: string;
    shopUrl: string;
    topN: number;
    beforeSave: (sourceIds: string[]) => void;
    erp: 'miaoshou' | 'doudian';
  }): Promise<DraftShopResult>;

  publishDraftBatch(input: PublishInput & { beforeSubmit(): void }): Promise<{ published_ids: string[] }>;
  verifyPublished(input: PublishInput): Promise<string[]>;
}
