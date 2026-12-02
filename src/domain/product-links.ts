function isProductId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{5,23}$/.test(value);
}

export function douyinProductUrl(id: unknown): string | undefined {
  if (isProductId(id)) return `https://haohuo.jinritemai.com/views/product/item2?id=${id}`;
}

export function pddProductUrl(id: unknown): string | undefined {
  if (isProductId(id)) return `https://mobile.yangkeduo.com/goods.html?goods_id=${id}`;
}

export function douyinIdFromProductRedirect(location: string | null): string | undefined {
  if (!location) return;
  try {
    const url = new URL(location);
    if (url.origin !== 'https://haohuo.jinritemai.com' || url.username || url.password ||
        !['/views/product/item2', '/ecommerce/trade/detail/index.html'].includes(url.pathname)) return;
    const ids = url.searchParams.getAll('id');
    if (ids.length === 1 && isProductId(ids[0])) return ids[0];
  } catch {
    // Only the platform's product page identifies a Douyin product.
  }
}

export function douyinProductShareUrl(text: string, title: string): string | undefined {
  const compact = (value: string) => value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const expected = compact(title);
  if (expected.length < 8) return;
  const urls = new Set<string>();
  for (const match of text.matchAll(/【抖音商城】\s*(https:\/\/v\.douyin\.com\/[A-Za-z0-9_-]{5,32}\/)\s+([^\r\n]+?)\s+长按复制/gu)) {
    if (compact(match[2]) === expected) urls.add(match[1]);
  }
  if (urls.size === 1) return urls.values().next().value;
}

export function pddIdFromGoodsRoute(route: string): string | undefined {
  if (!route.startsWith('goods.html?')) return;
  const ids = new URLSearchParams(route.slice('goods.html?'.length)).getAll('goods_id');
  if (ids.length === 1 && isProductId(ids[0])) return ids[0];
}
