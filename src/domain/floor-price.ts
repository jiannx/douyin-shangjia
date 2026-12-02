export interface PddPriceCandidate {
  title: string;
  price: number;
  salesText?: string;
  goodsId?: string;
}

export interface FloorPriceOptions {
  /** 最低合理价格比例（相对抖音售价），低于此比例视为引流假低价，默认 0.15 */
  minPriceRatio?: number;
  /** 需要剔除的配件/空盒/补差价等引流关键词 */
  excludedKeywords?: string[];
}

export interface FloorPriceResult {
  floorPrice: number | null;
  matchedItem: PddPriceCandidate | null;
  validCount: number;
  droppedCount: number;
  dropReasons: {
    invalid_price: number;
    excluded_keyword: number;
    below_min_ratio: number;
  };
}

export const DEFAULT_EXCLUDED_KEYWORDS = [
  '运费',
  '补差',
  '差价',
  '定金',
  '专拍',
  '包装',
  '礼盒',
  '手提袋',
  '配件',
  '赠品',
  '样布',
  '色卡',
  '纽扣',
  '空盒',
];

/**
 * M2 拼多多有效底价（FloorPrice）清洗算法：
 * 1. 过滤非法/非正价格
 * 2. 过滤标题含配件/空盒/补差价等引流 SKU
 * 3. 过滤低于抖音售价 minPriceRatio（默认 15%）的异常低价
 * 4. 在剩余有效同款中取最低价作为 FloorPrice
 */
export function calculateFloorPrice(
  douyinPrice: number,
  rawItems: PddPriceCandidate[],
  options: FloorPriceOptions = {},
): FloorPriceResult {
  const minPriceRatio = options.minPriceRatio ?? 0.15;
  const keywords = options.excludedKeywords ?? DEFAULT_EXCLUDED_KEYWORDS;
  const minAllowedPrice = douyinPrice > 0 ? douyinPrice * minPriceRatio : 0;

  const dropReasons = {
    invalid_price: 0,
    excluded_keyword: 0,
    below_min_ratio: 0,
  };

  const validItems: PddPriceCandidate[] = [];

  for (const item of rawItems) {
    if (!Number.isFinite(item.price) || item.price <= 0) {
      dropReasons.invalid_price += 1;
      continue;
    }

    const normalizedTitle = (item.title ?? '').trim();
    if (keywords.some((kw) => normalizedTitle.includes(kw))) {
      dropReasons.excluded_keyword += 1;
      continue;
    }

    if (minAllowedPrice > 0 && item.price < minAllowedPrice) {
      dropReasons.below_min_ratio += 1;
      continue;
    }

    validItems.push(item);
  }

  validItems.sort((a, b) => a.price - b.price);
  const matchedItem = validItems[0] ?? null;

  return {
    floorPrice: matchedItem ? matchedItem.price : null,
    matchedItem,
    validCount: validItems.length,
    droppedCount: rawItems.length - validItems.length,
    dropReasons,
  };
}

export function computeEstimatedMargin(douyinPrice: number, costPrice: number): number {
  if (!Number.isFinite(douyinPrice) || !Number.isFinite(costPrice) || douyinPrice <= 0 || costPrice < 0) {
    return -1;
  }
  return Number(((douyinPrice - costPrice) / douyinPrice).toFixed(4));
}
