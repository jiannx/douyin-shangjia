import { computeEstimatedMargin } from './floor-price.js';
import { is1688OfferId } from './sourcing-1688.js';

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
}

export interface ShopHistoryLookup {
  isShopAlreadyPublishedOrDrafted(shopId: string): boolean;
}

export interface EnrichOptions {
  /** 最低预估毛利率阈值（0 - 1），默认 0.35 */
  minMargin?: number;
  /** 单次任务最多保留多少家达标店铺（不传则不限制） */
  maxShops?: number;
  useMatchedOffers?: boolean;
}

export interface EnrichItemDecision {
  item_id: string;
  supplier_shop_id: string | null;
  cost_basis: number | null;
  estimated_margin: number | null;
  decision: FilterDecision;
  reason?: string;
}

export interface QualifiedShopSummary {
  shop_id: string;
  shop_name: string | null;
  shop_url: string | null;
  trigger_item_id: string;
  estimated_margin: number;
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

  // 预计算成本与毛利，按毛利降序排列以便同店去重时优先保留高毛利款
  const prepared = items.map((item) => {
    const costBasis =
      item.source_1688_price !== null && item.source_1688_price > 0
        ? item.source_1688_price
        : item.pdd_floor_price !== null && item.pdd_floor_price > 0
          ? item.pdd_floor_price
          : null;

    const estimatedMargin =
      costBasis !== null ? computeEstimatedMargin(item.douyin_price, costBasis) : null;

    return { item, costBasis, estimatedMargin };
  });

  prepared.sort((a, b) => (b.estimatedMargin ?? -Infinity) - (a.estimatedMargin ?? -Infinity));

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

  for (const { item, costBasis, estimatedMargin } of prepared) {
    const offerId = item.source_1688_offer_id;
    const missingOffer = options.useMatchedOffers && !is1688OfferId(offerId);
    if (!item.supplier_shop_id || missingOffer || costBasis === null || estimatedMargin === null || estimatedMargin < 0) {
      stats.failed += 1;
      decisions.push({
        item_id: item.item_id,
        supplier_shop_id: item.supplier_shop_id,
        cost_basis: costBasis,
        estimated_margin: estimatedMargin,
        decision: 'failed',
        reason: missingOffer ? '缺少已匹配的 1688 商品 ID' : 'Missing supplier_shop_id or valid cost price',
      });
      continue;
    }

    if (estimatedMargin < minMargin) {
      stats.rejected_margin += 1;
      decisions.push({
        item_id: item.item_id,
        supplier_shop_id: item.supplier_shop_id,
        cost_basis: costBasis,
        estimated_margin: estimatedMargin,
        decision: 'rejected_margin',
        reason: `Margin ${estimatedMargin} below threshold ${minMargin}`,
      });
      continue;
    }

    const alreadyProcessed = shopHistory.isShopAlreadyPublishedOrDrafted(item.supplier_shop_id);
    const repeatedInBatch = options.useMatchedOffers
      ? !!offerId && seenOffers.has(offerId) : seenShopsInBatch.has(item.supplier_shop_id);
    if (alreadyProcessed || repeatedInBatch) {
      stats.rejected_duplicate_shop += 1;
      decisions.push({
        item_id: item.item_id,
        supplier_shop_id: item.supplier_shop_id,
        cost_basis: costBasis,
        estimated_margin: estimatedMargin,
        decision: 'rejected_duplicate_shop',
        reason: alreadyProcessed ? '供货店铺已处理或有导入待核对'
          : options.useMatchedOffers ? '同一来源商品已被本任务选中' : '供货店铺已被本任务选中',
      });
      continue;
    }

    if (!seenShopsInBatch.has(item.supplier_shop_id) && seenShopsInBatch.size >= maxShops) {
      stats.rejected_duplicate_shop += 1;
      decisions.push({
        item_id: item.item_id,
        supplier_shop_id: item.supplier_shop_id,
        cost_basis: costBasis,
        estimated_margin: estimatedMargin,
        decision: 'rejected_duplicate_shop',
        reason: `Exceeded maxShops cap (${maxShops})`,
      });
      continue;
    }

    const firstForShop = !seenShopsInBatch.has(item.supplier_shop_id);
    seenShopsInBatch.add(item.supplier_shop_id);
    if (offerId) seenOffers.add(offerId);
    stats.qualified += 1;
    decisions.push({
      item_id: item.item_id,
      supplier_shop_id: item.supplier_shop_id,
      cost_basis: costBasis,
      estimated_margin: estimatedMargin,
      decision: 'qualified',
    });
    if (firstForShop) qualifiedShops.push({
      shop_id: item.supplier_shop_id,
      shop_name: item.supplier_shop_name ?? null,
      shop_url: item.supplier_shop_url ?? null,
      trigger_item_id: item.item_id,
      estimated_margin: estimatedMargin,
    });
  }

  return { decisions, qualifiedShops, stats };
}
