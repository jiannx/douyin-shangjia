import { computeEstimatedMargin } from './floor-price.js';
import { is1688OfferId, type Ranked1688Shop } from './sourcing-1688.js';

export type FilterDecision =
  | 'qualified'
  | 'rejected_margin'
  | 'rejected_duplicate_shop'
  | 'failed';

export interface EnrichCandidate {
  item_id: string;
  douyin_price: number;
  pdd_floor_price: number | null;
  source_1688_price: number | null;
  supplier_shop_id: string | null;
  source_1688_offer_id?: string | null;
  supplier_shop_name?: string | null;
  supplier_shop_url?: string | null;
  sourcing_candidates?: Ranked1688Shop[];
}

export interface ShopHistoryLookup {
  isShopAlreadyPublishedOrDrafted(shopId: string, targetShopId?: string | null, copyMode?: string): boolean;
  isOfferCopyBlocked?(targetShopId: string, sourceId: string): boolean;
}

export interface EnrichOptions {
  /** 最低预估毛利率阈值（0 - 1），默认 0.35 */
  minMargin?: number;
  /** 单次任务最多保留多少家达标店铺（不传则不限制） */
  maxShops?: number;
  useMatchedOffers?: boolean;
  /** 跳过毛利核算直接复制草稿时启用：保留货源校验、候选替补与历史店铺去重，不做毛利门槛过滤 */
  ignoreMargin?: boolean;
  targetShopId?: string | null;
  copyMode?: 'matched_offers' | 'shop_top_offers' | 'whole_shop';
}

export interface EnrichItemDecision {
  item_id: string;
  supplier_shop_id: string | null;
  cost_basis: number | null;
  estimated_margin: number | null;
  decision: FilterDecision;
  reason?: string;
  selected_supplier?: {
    shop_id: string; shop_name: string | null; shop_url: string; supports_dropshipping: boolean;
    repeat_buyer_rate: number | null; rating_score: number | null; offer_id: string | null;
    unit_price: number | null; promoted_from_pool: boolean;
  };
}

export interface QualifiedShopSummary {
  shop_id: string;
  shop_name: string | null;
  shop_url: string | null;
  trigger_item_id: string;
  estimated_margin: number | null;
}

export interface EnrichResult {
  decisions: EnrichItemDecision[];
  qualifiedShops: QualifiedShopSummary[];
  stats: {
    total: number;
    qualified: number;
    rejected_margin: number;
    rejected_duplicate_shop: number;
    failed: number;
  };
}

/**
 * M4 毛利过滤与全局历史店铺去重引擎：
 * 1. 优先以 1688 拿货价为成本基准（缺失时回退至拼多多 FloorPrice）
 * 2. 按预估毛利率从高到低处理，确保同一店铺保留毛利最高的那条触发记录
 * 3. 过滤低于 minMargin 的候选款
 * 4. 校验全局历史去重（TaskStore.isShopAlreadyPublishedOrDrafted）与本次任务内去重
 */
export function runEnrichFilter(
  items: EnrichCandidate[],
  shopHistory: ShopHistoryLookup,
  options: EnrichOptions = {},
): EnrichResult {
  const minMargin = options.minMargin ?? 0.35;
  const maxShops = options.maxShops ?? Number.POSITIVE_INFINITY;
  const targetShopId = options.targetShopId ?? null;
  const copyMode = options.copyMode ?? (options.useMatchedOffers ? 'matched_offers' : 'shop_top_offers');

  const prepared = items.map(item => {
    const rawOptions: Array<Ranked1688Shop> = item.sourcing_candidates?.length
      ? [...item.sourcing_candidates]
      : [{
        shopId: item.supplier_shop_id ?? '', shopName: item.supplier_shop_name ?? '',
        shopUrl: item.supplier_shop_url ?? '', supportsDropshipping: true,
        repeatBuyerRate: null, ratingScore: null, unitPrice: item.source_1688_price,
        offerId: item.source_1688_offer_id ?? undefined,
      }];
    if (item.sourcing_candidates?.length && item.supplier_shop_id &&
      !rawOptions.some(option => option.shopId === item.supplier_shop_id &&
        (option.offerId ?? null) === (item.source_1688_offer_id ?? null))) {
      rawOptions.push({ shopId: item.supplier_shop_id, shopName: item.supplier_shop_name ?? '',
        shopUrl: item.supplier_shop_url ?? '', supportsDropshipping: true, repeatBuyerRate: null,
        ratingScore: null, unitPrice: item.source_1688_price, offerId: item.source_1688_offer_id ?? undefined });
    }
    const evaluated: Array<{ option: Ranked1688Shop; costBasis: number | null; estimatedMargin: number | null; valid: boolean }> = rawOptions.map(option => {
      const costBasis = option.unitPrice != null && option.unitPrice > 0 ? option.unitPrice
        : item.pdd_floor_price != null && item.pdd_floor_price > 0 ? item.pdd_floor_price : null;
      const estimatedMargin = costBasis === null ? null : computeEstimatedMargin(item.douyin_price, costBasis);
      const valid = !!option.shopId && (item.sourcing_candidates?.length ? option.supportsDropshipping === true : true) &&
        (!options.useMatchedOffers || is1688OfferId(option.offerId));
      return { option, costBasis, estimatedMargin, valid };
    });
    const feasibleOptions = evaluated.filter(option => {
      if (!option.valid) return false;
      if (shopHistory.isShopAlreadyPublishedOrDrafted(option.option.shopId, targetShopId, copyMode)) {
        return false;
      }
      if (options.useMatchedOffers && targetShopId && option.option.offerId &&
          shopHistory.isOfferCopyBlocked?.(targetShopId, option.option.offerId)) {
        return false;
      }
      return options.ignoreMargin || (option.costBasis !== null && option.estimatedMargin !== null && option.estimatedMargin >= minMargin);
    });
    const uniqueFeasibleShopCount = new Set(feasibleOptions.map(option => option.option.shopId)).size;
    return { item, evaluated, feasibleOptions, uniqueFeasibleShopCount,
      bestFeasibleMargin: Math.max(...feasibleOptions.map(option => option.estimatedMargin ?? -Infinity), -Infinity) };
  });

  // Give single-shop items first claim when pools overlap; legacy items are all
  // single-choice, so their existing highest-margin ordering is unchanged.
  prepared.sort((a, b) => Number(b.feasibleOptions.length > 0) - Number(a.feasibleOptions.length > 0) ||
    Number(b.feasibleOptions.length > 0 && b.uniqueFeasibleShopCount === 1) - Number(a.feasibleOptions.length > 0 && a.uniqueFeasibleShopCount === 1) ||
    b.bestFeasibleMargin - a.bestFeasibleMargin);

  const seenShopsInBatch = new Set<string>();
  const seenOffers = new Set<string>();
  const decisions: EnrichItemDecision[] = [];
  const qualifiedShops: QualifiedShopSummary[] = [];

  const stats = {
    total: items.length,
    qualified: 0,
    rejected_margin: 0,
    rejected_duplicate_shop: 0,
    failed: 0,
  };

  for (const entry of prepared) {
    const { item, evaluated } = entry;
    const optionsByQuality = entry.feasibleOptions;
    const selected = optionsByQuality.find(({ option }) => {
      const repeated = options.useMatchedOffers ? !!option.offerId && seenOffers.has(option.offerId) : seenShopsInBatch.has(option.shopId);
      return !repeated && (seenShopsInBatch.has(option.shopId) || seenShopsInBatch.size < maxShops);
    });
    if (!selected) {
      const eligible = options.ignoreMargin
        ? evaluated.filter(option => option.valid)
        : evaluated.filter(option => option.valid && option.estimatedMargin !== null && option.estimatedMargin >= minMargin);
      const nonnegative = options.ignoreMargin
        ? []
        : evaluated.filter(option => option.valid && option.costBasis !== null && option.estimatedMargin !== null && option.estimatedMargin >= 0);
      const best = (eligible.length ? eligible : nonnegative).sort((a,b) => (b.estimatedMargin ?? -Infinity) - (a.estimatedMargin ?? -Infinity))[0];
      if (eligible.length) {
        stats.rejected_duplicate_shop++;
        decisions.push({ item_id: item.item_id, supplier_shop_id: best!.option.shopId,
          cost_basis: best!.costBasis, estimated_margin: best!.estimatedMargin, decision: 'rejected_duplicate_shop',
          reason: options.ignoreMargin
            ? 'Valid supplier options are unavailable due to history or batch deduplication'
            : 'Profitable supplier options are unavailable due to history or batch deduplication' });
      } else if (nonnegative.length) {
        stats.rejected_margin++;
        decisions.push({ item_id: item.item_id, supplier_shop_id: best!.option.shopId,
          cost_basis: best!.costBasis, estimated_margin: best!.estimatedMargin, decision: 'rejected_margin',
          reason: `Margin ${best!.estimatedMargin} below threshold ${minMargin}` });
      } else {
        const bestAny = evaluated.sort((a,b) => (b.estimatedMargin ?? -Infinity) - (a.estimatedMargin ?? -Infinity))[0];
        stats.failed++;
        decisions.push({ item_id: item.item_id, supplier_shop_id: bestAny?.option.shopId || item.supplier_shop_id,
          cost_basis: bestAny?.costBasis ?? null, estimated_margin: bestAny?.estimatedMargin ?? null, decision: 'failed',
          reason: options.ignoreMargin
            ? 'Missing valid supplier or matched offer'
            : 'Missing valid supplier, matched offer, or cost price' });
      }
      continue;
    }
    const { option, costBasis, estimatedMargin } = selected;
    const firstForShop = !seenShopsInBatch.has(option.shopId);
    seenShopsInBatch.add(option.shopId);
    if (option.offerId) seenOffers.add(option.offerId);
    const promoted = option.shopId !== item.supplier_shop_id ||
      (option.offerId ?? null) !== (item.source_1688_offer_id ?? null) ||
      (option.unitPrice ?? null) !== (item.source_1688_price ?? null);
    stats.qualified += 1;
    decisions.push({
      item_id: item.item_id,
      supplier_shop_id: option.shopId,
      cost_basis: costBasis,
      estimated_margin: estimatedMargin,
      decision: 'qualified',
      ...(promoted && { selected_supplier: { shop_id: option.shopId, shop_name: option.shopName || null,
        shop_url: option.shopUrl, supports_dropshipping: option.supportsDropshipping,
        repeat_buyer_rate: option.repeatBuyerRate, rating_score: option.ratingScore,
        offer_id: option.offerId ?? null, unit_price: option.unitPrice ?? null, promoted_from_pool: true } }),
    });
    if (firstForShop) qualifiedShops.push({
      shop_id: option.shopId,
      shop_name: option.shopName || (option.shopId === item.supplier_shop_id ? item.supplier_shop_name ?? null : null),
      shop_url: option.shopUrl || (option.shopId === item.supplier_shop_id ? item.supplier_shop_url ?? null : null),
      trigger_item_id: item.item_id,
      estimated_margin: estimatedMargin,
    });
  }

  return { decisions, qualifiedShops, stats };
}
