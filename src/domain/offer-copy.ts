import { is1688OfferId } from './sourcing-1688.js';

export interface OfferCopyReceipt {
  source_id: string;
  status: 'draft' | 'off_shelf' | 'failed';
  product_id?: string;
  detail?: string;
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

export function matchedDraftResult(targetShopId: string, sources: readonly string[], value: unknown) {
  if (!targetShopId.trim() || !sources.length || !sources.every(is1688OfferId) ||
      new Set(sources).size !== sources.length || !Array.isArray(value) || value.length !== sources.length) return null;
  const items: OfferCopyReceipt[] = [];
  const seenSources = new Set<string>();
  const seenProducts = new Set<string>();
  for (const raw of value) {
    const item: Partial<OfferCopyReceipt> | null = raw;
    if (!item || !is1688OfferId(item.source_id) || !sources.includes(item.source_id) || seenSources.has(item.source_id) ||
        (item.status !== 'draft' && item.status !== 'off_shelf' && item.status !== 'failed') ||
        (item.detail !== undefined && typeof item.detail !== 'string')) return null;
    const productId = item.product_id;
    if (item.status === 'failed') {
      if (productId !== undefined || !item.detail?.trim()) return null;
    } else {
      if (typeof productId !== 'string' || !productId.trim() || seenProducts.has(productId)) return null;
      seenProducts.add(productId);
    }
    seenSources.add(item.source_id);
    items.push({ source_id: item.source_id, status: item.status, product_id: productId, detail: item.detail });
  }
  const draftIds = items.filter(item => item.status === 'draft').map(item => item.product_id!);
  return {
    target_shop_id: targetShopId, items, draft_ids: draftIds, draft_success_count: draftIds.length,
    draft_failed_count: sources.length - draftIds.length,
    warnings: items.filter(item => item.status !== 'draft').map(item => item.status === 'off_shelf'
      ? `1688 商品 ${item.source_id} 已复制为下架商品（${item.product_id}）`
      : `1688 商品 ${item.source_id} 复制失败：${item.detail}`),
  };
}
