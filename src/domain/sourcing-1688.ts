export interface Alibaba1688ShopCandidate {
  shopName: string;
  shopUrl: string;
  supportsDropshipping: boolean;
  repeatBuyerRate: number | null; // 0.0 - 1.0
  ratingScore: number | null;     // 0.0 - 5.0
  unitPrice?: number | null;
  offerId?: string;
}

export function is1688OfferId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{5,24}$/.test(value);
}

export interface Ranked1688Shop extends Alibaba1688ShopCandidate {
  shopId: string;
}

const TARGET_DOMAIN = '1688.com';

const GENERIC_SUBDOMAINS = new Set([
  'www',
  'm',
  's',
  'detail',
  'offer',
  'page',
  'air',
  'login',
  'open',
  'fuwu',
]);

/**
 * 从常见 1688 店铺链接中提取唯一 shop_id：
 * 1. query 参数中的 memberId / member_id / shopId
 * 2. 移动端 /winport/<id>.html 路径
 * 3. 独立店铺子域名 <shopId>.1688.com
 */
export function parse1688ShopId(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(`.${TARGET_DOMAIN}`) && host !== TARGET_DOMAIN) {
    return null;
  }

  const queryId =
    parsed.searchParams.get('memberId') ??
    parsed.searchParams.get('member_id') ??
    parsed.searchParams.get('shopId');
  if (queryId && queryId.trim().length > 0) {
    return queryId.trim().toLowerCase();
  }

  const winportMatch = parsed.pathname.match(/\/winport\/([a-zA-Z0-9_-]+?)(?:\.html)?(?:\/|$)/i);
  if (winportMatch?.[1]) {
    return winportMatch[1].toLowerCase();
  }

  const suffix = `.${TARGET_DOMAIN}`;
  if (host.endsWith(suffix)) {
    const subdomain = host.slice(0, -suffix.length);
    if (subdomain && !subdomain.includes('.') && !GENERIC_SUBDOMAINS.has(subdomain)) {
      return subdomain;
    }
  }

  return null;
}

export interface SelectSupplierOptions {
  /** 是否硬性要求必须支持一件代发（默认 false：优先支持一件代发，无则降级） */
  requireDropshipping?: boolean;
}

/**
 * M3 1688 源头店铺排序器：
 * 1. 过滤无法解析 shop_id 的无效链接
 * 2. 优先支持一件代发（supportsDropshipping === true）
 * 3. 按回头率（repeatBuyerRate）降序
 * 4. 按综合评分（ratingScore）降序
 * 5. 平局时按单价（unitPrice）升序
 */
export function rank1688Suppliers(
  candidates: Alibaba1688ShopCandidate[],
  options: SelectSupplierOptions = {},
): Ranked1688Shop[] {
  const withIds: Ranked1688Shop[] = [];
  for (const c of candidates) {
    if (!c || (options.requireDropshipping && c.supportsDropshipping !== true)) continue;
    const shopId = parse1688ShopId(c.shopUrl);
    if (!shopId) continue;
    withIds.push({ ...c, shopId });
  }

  return withIds.sort((a, b) => {
    if (a.supportsDropshipping !== b.supportsDropshipping) {
      return a.supportsDropshipping ? -1 : 1;
    }

    const rateA = a.repeatBuyerRate ?? -1;
    const rateB = b.repeatBuyerRate ?? -1;
    if (rateA !== rateB) {
      return rateB - rateA;
    }

    const scoreA = a.ratingScore ?? -1;
    const scoreB = b.ratingScore ?? -1;
    if (scoreA !== scoreB) {
      return scoreB - scoreA;
    }

    const priceA = a.unitPrice ?? Number.POSITIVE_INFINITY;
    const priceB = b.unitPrice ?? Number.POSITIVE_INFINITY;
    return priceA - priceB;
  });
}

export function selectBest1688Supplier(
  candidates: Alibaba1688ShopCandidate[],
  options: SelectSupplierOptions = {},
): Ranked1688Shop | null {
  const ranked = rank1688Suppliers(candidates, options);
  return ranked[0] ?? null;
}
