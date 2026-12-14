import { is1688OfferId } from './sourcing-1688.js';
import type { DraftReport, DraftReportCopyItem } from '../types.js';

export type OfferCopyStatus =
  | 'draft'
  | 'off_shelf'
  | 'audit_rejected'
  | 'under_review'
  | 'failed'
  | 'unverified';

export type OfferCopyActualLocation = 'draft' | 'off_shelf' | 'all_products';

export interface OfferCopyReceipt {
  source_id: string;
  copying?: boolean;
  status: OfferCopyStatus;
  product_id?: string;
  detail?: string;
  actual_location?: OfferCopyActualLocation;
}

export function nextCopyCheck(started: number, deadline: number, now: number) {
  if (now >= deadline) return null;
  const elapsed = (now - started) / 60_000;
  const seconds = elapsed < 1 ? 10 : elapsed < 5 ? 20 : elapsed < 15 ? 30 : 60;
  return Math.min(deadline, now + seconds * 1000);
}

export function copyMonitorDeadline(started: number) {
  const minutes = Number(process.env.DOUDIAN_COPY_MONITOR_MINUTES);
  return started + (Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 1440 ? minutes : 30) * 60_000;
}

export interface MatchedOfferEntry {
  shopId: string;
  sourceIds: readonly string[];
}

export class MatchedDraftPreSubmitConflictError extends Error {
  constructor(readonly kind: 'shop' | 'source', readonly id: string) {
    super(kind === 'shop'
      ? `供货店铺 ${id} 已处理或有导入待核对`
      : `来源商品 ${id} 已复制或提交待核对`);
    this.name = 'MatchedDraftPreSubmitConflictError';
  }
}

export function planMatchedOfferChunks(entries: readonly MatchedOfferEntry[], maxChunkOffers: number, mergeShops: boolean) {
  const chunks: MatchedOfferEntry[][] = [];
  const shops = new Set<string>();
  const sources = new Set<string>();
  let chunk: MatchedOfferEntry[] = [];
  let offers = 0;
  for (const entry of entries) {
    if (shops.has(entry.shopId)) throw new Error(`重复供货店铺 ${entry.shopId}`);
    shops.add(entry.shopId);
    for (const id of entry.sourceIds) {
      if (sources.has(id)) throw new Error(`重复来源商品 ${id}`);
      sources.add(id);
    }
    if (!entry.sourceIds.length) continue;
    if (!mergeShops || !chunk.length || offers + entry.sourceIds.length > maxChunkOffers) {
      chunk = [];
      chunks.push(chunk);
      offers = 0;
    }
    chunk.push(entry);
    offers += entry.sourceIds.length;
  }
  return chunks;
}

export function splitMatchedOfferReceipts(chunk: readonly MatchedOfferEntry[], items: readonly OfferCopyReceipt[]) {
  const shopBySource = new Map(chunk.flatMap(({ shopId, sourceIds }) => sourceIds.map(id => [id, shopId] as const)));
  const itemsByShop = new Map(chunk.map(({ shopId }) => [shopId, [] as OfferCopyReceipt[]]));
  const seenSources = new Set<string>();
  const shopByProduct = new Map<string, string>();
  for (const item of items) {
    const shopId = shopBySource.get(item?.source_id);
    if (!shopId || seenSources.has(item.source_id)) throw new Error('复制回执包含未知或重复来源商品');
    // An online receipt invalidates the submission's draft-only guarantee.
    if (String(item.status) === 'online') throw new Error('复制回执包含意外上架商品');
    seenSources.add(item.source_id);
    const productId = typeof item.product_id === 'string' ? item.product_id.trim() : '';
    if (productId) {
      const previousShop = shopByProduct.get(productId);
      if (previousShop && previousShop !== shopId) throw new Error(`不同供货店铺的复制回执包含重复商品 ID：${productId}`);
      shopByProduct.set(productId, shopId);
    }
    itemsByShop.get(shopId)!.push(item);
  }
  return itemsByShop;
}

export function matchedDraftResult(
  targetShopId: string,
  sources: readonly string[],
  value: unknown,
  options: { expectedLocation?: 'draft' | 'off_shelf'; allowExpectedOffShelfAsDraft?: boolean } = {},
) {
  if (!targetShopId.trim() || !sources.length || !sources.every(is1688OfferId) ||
      new Set(sources).size !== sources.length || !Array.isArray(value) || value.length !== sources.length) return null;
  const items: OfferCopyReceipt[] = [];
  const seenSources = new Set<string>();
  const seenProducts = new Set<string>();
  const promoteExpectedOffShelf = Boolean(options.allowExpectedOffShelfAsDraft && options.expectedLocation === 'off_shelf');
  for (const raw of value) {
    const item: Partial<OfferCopyReceipt> | null = raw;
    if (!item || !is1688OfferId(item.source_id) || !sources.includes(item.source_id) || seenSources.has(item.source_id) ||
        (item.status !== 'draft' &&
          item.status !== 'off_shelf' &&
          item.status !== 'audit_rejected' &&
          item.status !== 'under_review' &&
          item.status !== 'failed' &&
          item.status !== 'unverified') ||
        (item.detail !== undefined && typeof item.detail !== 'string')) return null;
    const productId = item.product_id;
    if (item.status === 'failed') {
      if (productId !== undefined || !item.detail?.trim()) return null;
    } else if (item.status === 'draft' || item.status === 'off_shelf') {
      if (typeof productId !== 'string' || !productId.trim() || seenProducts.has(productId)) return null;
      seenProducts.add(productId);
    } else if (productId !== undefined) {
      if (typeof productId !== 'string' || !productId.trim() || seenProducts.has(productId)) return null;
      seenProducts.add(productId);
    }
    seenSources.add(item.source_id);
    const actualLocation: OfferCopyActualLocation | undefined =
      item.actual_location === 'draft' ||
      item.actual_location === 'off_shelf' ||
      item.actual_location === 'all_products'
        ? item.actual_location
        : item.status === 'off_shelf'
          ? 'off_shelf'
          : item.status === 'draft'
            ? 'draft'
            : item.status === 'audit_rejected' || item.status === 'under_review'
              ? 'all_products'
              : undefined;
    const normalizedStatus = promoteExpectedOffShelf && item.status === 'off_shelf' ? 'draft' : item.status;
    items.push({
      source_id: item.source_id,
      status: normalizedStatus,
      product_id: productId,
      detail: item.detail,
      ...(actualLocation && { actual_location: actualLocation }),
    });
  }
  const draftIds = items.filter(item => item.status === 'draft').map(item => item.product_id!);
  return {
    target_shop_id: targetShopId,
    ...(options.expectedLocation && { expected_location: options.expectedLocation }),
    items,
    draft_ids: draftIds,
    draft_success_count: draftIds.length,
    draft_failed_count: sources.length - draftIds.length,
    warnings: items.filter(item => item.status !== 'draft').map(item => {
      if (item.status === 'off_shelf') {
        return `1688 商品 ${item.source_id} 已复制为下架商品（${item.product_id}）`;
      }
      if (item.status === 'audit_rejected') {
        return `1688 商品 ${item.source_id}${item.product_id ? `（${item.product_id}）` : ''} 在抖店「全部商品」中显示为审核驳回${item.detail ? `：${item.detail}` : ''}`;
      }
      if (item.status === 'under_review') {
        return `1688 商品 ${item.source_id}${item.product_id ? `（${item.product_id}）` : ''} 在抖店「全部商品」中显示为审核中${item.detail ? `：${item.detail}` : ''}`;
      }
      if (item.status === 'unverified') {
        return `1688 商品 ${item.source_id}${item.product_id ? `（${item.product_id}）` : ''} 暂未核实复制结果${item.detail ? `：${item.detail}` : ''}`;
      }
      return `1688 商品 ${item.source_id} 复制失败：${item.detail}`;
    }),
  };
}

export interface DraftReportShopEntry {
  shopId: string;
  shopName: string | null;
  batchId: string;
  draft: {
    draft_success_count: number;
    draft_failed_count: number;
    warnings?: string[];
    items?: OfferCopyReceipt[];
  };
  douyinPrice?: number | null;
  estimatedMargin?: number | null;
}

export function buildDraftReportSummary(input: {
  jobId: string;
  useOfferCopy: boolean;
  entries: readonly DraftReportShopEntry[];
  extraWarnings?: readonly string[];
}) {
  const batchIds: string[] = [];
  const shopNames: string[] = [];
  const warningSet = new Set<string>(input.extraWarnings ?? []);
  const prices: number[] = [];
  const margins: number[] = [];
  const copyItems: DraftReportCopyItem[] = [];
  let totalSuccess = 0;
  let totalFailed = 0;

  for (const entry of input.entries) {
    if (entry.draft.draft_success_count) batchIds.push(entry.batchId);
    shopNames.push(entry.shopName ?? entry.shopId);
    totalSuccess += entry.draft.draft_success_count;
    totalFailed += entry.draft.draft_failed_count;
    for (const warning of entry.draft.warnings ?? []) {
      if (warning.trim()) warningSet.add(warning);
    }
    for (const item of entry.draft.items ?? []) {
      copyItems.push({
        source_id: item.source_id,
        shop_id: entry.shopId,
        shop_name: entry.shopName,
        status: item.status,
        ...(item.product_id !== undefined && { product_id: item.product_id }),
        ...(item.detail !== undefined && { detail: item.detail }),
        ...(item.actual_location !== undefined && { actual_location: item.actual_location }),
      });
    }
    if (typeof entry.douyinPrice === 'number' && Number.isFinite(entry.douyinPrice)) {
      prices.push(entry.douyinPrice);
    }
    if (typeof entry.estimatedMargin === 'number' && Number.isFinite(entry.estimatedMargin)) {
      margins.push(entry.estimatedMargin);
    }
  }

  const warnings = [...warningSet];
  const minPrice = prices.length ? Math.min(...prices) : 0;
  const maxPrice = prices.length ? Math.max(...prices) : 0;
  const avgMarginPct =
    margins.length > 0
      ? Math.round((margins.reduce((a, b) => a + b, 0) / margins.length) * 100)
      : 0;
  const copyCounts = input.useOfferCopy
    ? {
        copy_off_shelf_count: copyItems.filter(item => item.status === 'off_shelf').length,
        copy_audit_rejected_count: copyItems.filter(item => item.status === 'audit_rejected').length,
        copy_under_review_count: copyItems.filter(item => item.status === 'under_review').length,
        copy_unverified_count: copyItems.filter(item => item.status === 'unverified').length,
        copy_failed_count: copyItems.filter(item => item.status === 'failed').length,
      }
    : {};

  const draftReport: DraftReport = {
    job_id: input.jobId,
    batch_ids: batchIds,
    shop_count: shopNames.length,
    shop_names: shopNames,
    draft_success_count: totalSuccess,
    draft_failed_count: totalFailed,
    price_range: prices.length ? `¥${minPrice} - ¥${maxPrice}` : '无样本',
    avg_margin_pct: avgMarginPct,
    warnings,
    ...copyCounts,
    ...(input.useOfferCopy && { copy_items: copyItems }),
  };

  return {
    batchIds,
    shopNames,
    totalSuccess,
    totalFailed,
    warnings,
    copyItems,
    copyCounts,
    draftReport,
  };
}
