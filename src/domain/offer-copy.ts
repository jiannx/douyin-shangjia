import { is1688OfferId } from './sourcing-1688.js';

export interface OfferCopyReceipt {
  source_id: string;
  status: 'draft' | 'off_shelf' | 'failed';
  product_id?: string;
  detail?: string;
}

export function matchedDraftResult(targetShopId: string, sources: string[], value: unknown) {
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
