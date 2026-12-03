import { describe, expect, it } from 'vitest';
import { parse1688ShopId, selectBest1688Supplier } from '../../src/domain/sourcing-1688.js';

const buildUrl = (sub: string, domain: string, path = '/page/offerlist.htm') =>
  `https://${sub}.${domain}${path}`;

describe('M3 1688 店铺 shop_id 解析与排序', () => {
  it('parses shop_id from subdomain, winport path, and memberId query param', () => {
    expect(parse1688ShopId(buildUrl('shop142857abc', '1688.com'))).toBe('shop142857abc');
    expect(
      parse1688ShopId(buildUrl('m', '1688.com', '/winport/b2b-2201234567890.html?spm=a26')),
    ).toBe('b2b-2201234567890');
    expect(
      parse1688ShopId(buildUrl('detail', '1688.com', '/offer/999.html?memberId=b2b-998877')),
    ).toBe('b2b-998877');
  });

  it('rejects generic portals and non-1688 URLs', () => {
    expect(parse1688ShopId(buildUrl('www', '1688.com', '/'))).toBeNull();
    expect(parse1688ShopId(buildUrl('s', '1688.com', '/selloffer/offer_search.htm'))).toBeNull();
    expect(parse1688ShopId(buildUrl('shop123', 'other.test', '/'))).toBeNull();
    expect(parse1688ShopId('not-a-url')).toBeNull();
  });

  it('prioritizes dropshipping, then repeat buyer rate, rating score, and lower unit price', () => {
    const best = selectBest1688Supplier([
      {
        shopName: '不支持代发的高回头率大厂',
        shopUrl: buildUrl('bigfactory', '1688.com', '/'),
        supportsDropshipping: false,
        repeatBuyerRate: 0.72,
        ratingScore: 5.0,
        unitPrice: 30,
      },
      {
        shopName: '代发厂A（回头率高）',
        shopUrl: buildUrl('factorya', '1688.com'),
        supportsDropshipping: true,
        repeatBuyerRate: 0.45,
        ratingScore: 4.8,
        unitPrice: 39,
      },
      {
        shopName: '代发厂B（回头率相同但评分更高）',
        shopUrl: buildUrl('factoryb', '1688.com'),
        supportsDropshipping: true,
        repeatBuyerRate: 0.45,
        ratingScore: 4.9,
        unitPrice: 41,
      },
      {
        shopName: '无效链接店铺',
        shopUrl: buildUrl('www', '1688.com', '/'),
        supportsDropshipping: true,
        repeatBuyerRate: 0.99,
        ratingScore: 5.0,
        unitPrice: 10,
      },
    ]);

    expect(best?.shopId).toBe('factoryb');
    expect(best?.shopName).toBe('代发厂B（回头率相同但评分更高）');
  });
});
