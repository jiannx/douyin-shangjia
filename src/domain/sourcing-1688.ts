import { computeEstimatedMargin } from './floor-price.js';

export interface Alibaba1688ShopCandidate {
  shopName: string;
  shopUrl: string;
  supportsDropshipping: boolean;
  repeatBuyerRate: number | null; // 0.0 - 1.0
  ratingScore: number | null;     // 0.0 - 5.0
  unitPrice?: number | null;
  offerId?: string;
}

export interface Raw1688SearchOffer {
  offerId?: string | number | null;
  shopAddition?: {
    text?: string | null;
    shopLinkUrl?: string | null;
    tradeService?: { compositeNewScore?: string | number | null } | null;
  } | null;
  shop?: { text?: string | null } | null;
  loginId?: string | null;
  winPortUrl?: string | null;
  offerRepurchaseRate?: string | number | null;
  tags?: unknown[] | null;
  priceInfo?: { price?: string | number | null } | null;
  afterPriceList?: unknown[] | null;
  fenxiaoSales?: unknown;
  fenxiaoExperience?: unknown;
}

export function build1688ShopOfferListUrl(shopUrl: string, pageNum = 1): string {
  const origin = new URL(shopUrl).origin;
  const url = new URL('/page/offerlist.htm', origin);
  url.searchParams.set('sortType', 'tradenumdown');
  if (pageNum > 1) url.searchParams.set('pageNum', String(pageNum));
  return url.toString();
}

export function extract1688ShopOfferIds(responseText: string): string[] {
  let text = responseText.trim().replace(/;\s*$/, '');
  const open = text.indexOf('(');
  if (open > 0 && text.endsWith(')')) text = text.slice(open + 1, -1).trim();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const root = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : {};
  const content = root.content && typeof root.content === 'object' ? root.content as Record<string, unknown> : {};
  const nestedContent = data.content && typeof data.content === 'object' ? data.content as Record<string, unknown> : {};
  const lists = [nestedContent.offerList, data.offerList, content.offerList, root.offerList];
  const ids: string[] = [];
  for (const list of lists) if (Array.isArray(list)) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = record.id ?? record.offerId;
      if ((typeof id === 'string' || typeof id === 'number') && is1688OfferId(String(id)) && !ids.includes(String(id))) ids.push(String(id));
    }
    if (ids.length) break;
  }
  if (ids.length || !/(?:offerList|moduleasyncservice)/i.test(responseText)) return ids;
  for (const match of responseText.matchAll(/\"(?:offerId|id)\"\s*:\s*\"?(\d{10,14})\"?/g)) {
    if (is1688OfferId(match[1]) && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

function searchOfferText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(searchOfferText).join(' ');
  if (value && typeof value === 'object') return Object.values(value).map(searchOfferText).join(' ');
  return '';
}

function positiveNumber(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(String(value).replace(/[￥¥,\s]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function parseRate(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.endsWith('%')) {
    const percent = Number(text.slice(0, -1).trim());
    return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent / 100 : null;
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (parsed <= 1) return parsed;
  if (parsed <= 100) return parsed / 100;
  return null;
}

function hasCorroboratedDropshippingSignal(value: unknown): boolean {
  const allowedKeys = new Set(['yuedaifa', '7ddaifa', 'puhuoshu', 'fenxiaoshangshu']);
  const negation = /不支持(?:一件)?代发|不可代发|非代发|禁止代发|非分销/;
  const positive = /月代发|7日代发|铺货数|分销商数|一件代发|代发包邮/;
  const inspect = (entry: unknown): boolean => {
    if (Array.isArray(entry)) return entry.some(inspect);
    if (!entry || typeof entry !== 'object') return false;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.matKey === 'string' && allowedKeys.has(obj.matKey.toLowerCase())) {
      const text = searchOfferText(obj.value ?? obj.text ?? obj.content).trim();
      return !!text && !negation.test(text) && !/^(?:0+(?:\.0+)?(?:\s*(?:月|日|个|件|家|人|条|笔|单))?|否|无|false)$/i.test(text);
    }
    return Object.values(obj).some(inspect);
  };
  if (inspect(value)) return true;
  const text = searchOfferText(value);
  return !negation.test(text) && positive.test(text);
}

export function parse1688SearchOffer(
  raw: Raw1688SearchOffer,
  fallbackPrice?: number | null,
): (Alibaba1688ShopCandidate & { offerUrl: string }) | null {
  const offerId = String(raw.offerId ?? '').trim();
  if (!is1688OfferId(offerId)) return null;

  const shopName = (raw.shopAddition?.text || raw.shop?.text || raw.loginId || '').trim();
  if (!shopName) return null;
  let shopUrl = (raw.shopAddition?.shopLinkUrl || raw.winPortUrl || '').trim();
  shopUrl = shopUrl.replace(/^http:\/\//i, 'https://');
  if (!parse1688ShopId(shopUrl)) return null;

  let repeatBuyerRate = parseRate(raw.offerRepurchaseRate);
  if (repeatBuyerRate === null) {
    for (const tag of raw.tags ?? []) {
      const tagObj = tag && typeof tag === 'object' ? tag as Record<string, unknown> : {};
      const rateValue = tagObj.matKey === 'return_rate' ? tagObj.value ?? tagObj.text ?? tagObj.content : undefined;
      const text = searchOfferText(tag);
      const match = text.match(/回头率\s*(\d+(?:\.\d+)?)%/);
      const parsed = rateValue !== undefined ? parseRate(rateValue) : match ? parseRate(match[1] + '%') : null;
      if (parsed !== null) {
        repeatBuyerRate = parsed;
        break;
      }
    }
  }

  const rawScore = raw.shopAddition?.tradeService?.compositeNewScore;
  const score = typeof rawScore === 'string' || typeof rawScore === 'number' ? Number(rawScore) : NaN;
  const ratingScore = Number.isFinite(score) && score >= 0 && score <= 5 ? score : null;
  const unitPrice = positiveNumber(raw.priceInfo?.price) ?? positiveNumber(fallbackPrice);

  const tagsText = searchOfferText(raw.tags);
  const afterPriceText = searchOfferText(raw.afterPriceList);
  const quantityBeginText = (raw.afterPriceList ?? []).filter(entry => {
    return entry && typeof entry === 'object' && (entry as Record<string, unknown>).matKey === 'quantity_begin';
  }).map(searchOfferText).join(' ');
  const negation = /不支持(?:一件)?代发|不可代发|非代发|禁止代发/;
  let supportsDropshipping = false;
  if (negation.test(tagsText) || negation.test(afterPriceText)) supportsDropshipping = false;
  else if (/代发包邮|一件代发/.test(tagsText)) supportsDropshipping = true;
  else if (/([2-9]|\d{2,})\s*件起批/.test(quantityBeginText) || /([2-9]|\d{2,})\s*件起批/.test(afterPriceText)) supportsDropshipping = false;
  else supportsDropshipping = /1\s*件起批/.test(afterPriceText) ||
      hasCorroboratedDropshippingSignal(raw.fenxiaoSales) || hasCorroboratedDropshippingSignal(raw.fenxiaoExperience);

  return {
    shopName, shopUrl, supportsDropshipping, repeatBuyerRate, ratingScore, unitPrice, offerId,
    offerUrl: `https://detail.1688.com/offer/${offerId}.html`,
  };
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
export function build1688CandidatePool(
  candidates: Alibaba1688ShopCandidate[],
  options: { requireDropshipping?: boolean; useMatchedOffers?: boolean; limit?: number } = {},
): Ranked1688Shop[] {
  const valid = candidates.filter(candidate => candidate && (!options.useMatchedOffers || is1688OfferId(candidate.offerId)));
  const ranked = rank1688Suppliers(valid, { requireDropshipping: options.requireDropshipping ?? true });
  const unique = new Map<string, Ranked1688Shop>();
  for (const candidate of ranked) {
    const key = `${candidate.shopId}:${candidate.offerId ?? ''}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  return [...unique.values()].slice(0, options.limit ?? 8);
}

export function parsePersisted1688Candidates(rawJson: string | null | undefined): Ranked1688Shop[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is Ranked1688Shop => {
      if (!entry || typeof entry !== 'object') return false;
      const candidate = entry as Partial<Ranked1688Shop>;
      return typeof candidate.shopId === 'string' && !!candidate.shopId &&
        typeof candidate.shopName === 'string' && typeof candidate.shopUrl === 'string' &&
        typeof candidate.supportsDropshipping === 'boolean' &&
        (candidate.repeatBuyerRate === null || typeof candidate.repeatBuyerRate === 'number') &&
        (candidate.ratingScore === null || typeof candidate.ratingScore === 'number') &&
        (candidate.unitPrice === undefined || candidate.unitPrice === null || typeof candidate.unitPrice === 'number') &&
        (candidate.offerId === undefined || typeof candidate.offerId === 'string');
    });
  } catch {
    return [];
  }
}

export function selectOptimal1688Supplier(
  pool: Ranked1688Shop[],
  context: { douyinPrice?: number; minMargin?: number; isShopProcessed?: (shopId: string) => boolean } = {},
): Ranked1688Shop | null {
  if (!pool.length) return null;
  const isProcessed = context.isShopProcessed ?? (() => false);
  if (Number.isFinite(context.douyinPrice) && (context.douyinPrice ?? 0) > 0) {
    const douyinPrice = context.douyinPrice!;
    const minMargin = context.minMargin ?? 0.35;
    const profitable = pool.filter(c => !isProcessed(c.shopId) && c.unitPrice != null && c.unitPrice > 0 &&
      computeEstimatedMargin(douyinPrice, c.unitPrice) >= minMargin);
    if (profitable.length) return profitable[0]!;
    const fallback = pool.map((candidate, index) => ({ candidate, index }))
      .filter(({ candidate }) => !isProcessed(candidate.shopId) &&
        (candidate.unitPrice == null || candidate.unitPrice <= 0 || computeEstimatedMargin(douyinPrice, candidate.unitPrice) >= 0))
      .sort((a, b) => {
        const margin = (b.candidate.unitPrice && b.candidate.unitPrice > 0 ? computeEstimatedMargin(douyinPrice, b.candidate.unitPrice) : -Infinity) -
          (a.candidate.unitPrice && a.candidate.unitPrice > 0 ? computeEstimatedMargin(douyinPrice, a.candidate.unitPrice) : -Infinity);
        return margin || a.index - b.index;
      });
    if (fallback.length) return fallback[0]!.candidate;
  } else {
    const unprocessed = pool.find(c => !isProcessed(c.shopId));
    if (unprocessed) return unprocessed;
  }
  return pool[0]!;
}
