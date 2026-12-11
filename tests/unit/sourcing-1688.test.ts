import { describe, expect, it } from 'vitest';
import { build1688CandidatePool, build1688ShopOfferListUrl, extract1688ShopOfferIds, parse1688SearchOffer, parse1688ShopId, parseRate, selectBest1688Supplier, selectOptimal1688Supplier } from '../../src/domain/sourcing-1688.js';

describe('1688 供货店销量商品列表', () => {
  it('builds the sorted offer list URL with optional pagination', () => {
    expect(build1688ShopOfferListUrl('https://factory.1688.com/some/path?x=1')).toBe('https://factory.1688.com/page/offerlist.htm?sortType=tradenumdown');
    expect(build1688ShopOfferListUrl('https://factory.1688.com', 3)).toBe('https://factory.1688.com/page/offerlist.htm?sortType=tradenumdown&pageNum=3');
  });

  it('extracts ordered, unique valid IDs from JSON and JSONP responses', () => {
    expect(extract1688ShopOfferIds(JSON.stringify({ data: { content: { offerList: [
      { id: '1234567890123' }, { offerId: 1234567890124 }, { id: '1234567890123' }, { id: 'bad' },
    ] } } }))).toEqual(['1234567890123', '1234567890124']);
    expect(extract1688ShopOfferIds(`mtopjsonp1(${JSON.stringify({ offerList: [{ offerId: '1234567890125' }] })});`)).toEqual(['1234567890125']);
  });
});

const buildUrl = (sub: string, domain: string, path = '/page/offerlist.htm') =>
  `https://${sub}.${domain}${path}`;

describe('M3 1688 店铺 shop_id 解析与排序', () => {
  it('builds a ranked, deduplicated dropshipping candidate pool and supports matched offer filtering', () => {
    const candidates = Array.from({ length: 10 }, (_, index) => ({
      shopName: `店${index}`, shopUrl: `https://pool${index < 2 ? 0 : index}.1688.com`,
      supportsDropshipping: index !== 3, repeatBuyerRate: index / 20, ratingScore: 4,
      unitPrice: 10 + index, offerId: String(index < 2 ? 123450 : 123450 + index),
    }));
    expect(build1688CandidatePool(candidates)).toHaveLength(8);
    expect(build1688CandidatePool(candidates, { useMatchedOffers: true }).every(c => !!c.offerId)).toBe(true);
    expect(build1688CandidatePool([{ ...candidates[0]!, offerId: undefined }], { useMatchedOffers: true })).toEqual([]);
    expect(build1688CandidatePool(candidates).some(c => c.shopId === 'pool3')).toBe(false);
    expect(build1688CandidatePool(candidates).filter(c => c.shopId === 'pool0')).toHaveLength(1);
  });

  it('selects the best profitable unprocessed shop before an attractive but unprofitable shop', () => {
    const pool = build1688CandidatePool([
      { shopName: 'high', shopUrl: 'https://high.1688.com', supportsDropshipping: true, repeatBuyerRate: .9, ratingScore: 5, unitPrice: 98, offerId: '123456' },
      { shopName: 'mid', shopUrl: 'https://mid.1688.com', supportsDropshipping: true, repeatBuyerRate: .5, ratingScore: 4, unitPrice: 46.3, offerId: '123457' },
      { shopName: 'low', shopUrl: 'https://low.1688.com', supportsDropshipping: true, repeatBuyerRate: .4, ratingScore: 4, unitPrice: 39.9, offerId: '123458' },
    ], { useMatchedOffers: true });
    expect(selectOptimal1688Supplier(pool, { douyinPrice: 79.9, minMargin: .35 })?.shopId).toBe('mid');
    expect(selectOptimal1688Supplier(pool, { douyinPrice: 79.9, minMargin: .35, isShopProcessed: id => id === 'mid' })?.shopId).toBe('low');
    expect(selectOptimal1688Supplier(pool, { douyinPrice: 79.9, minMargin: .99 })?.shopId).toBe('low');
  });

  it('parses a search result offer and normalizes its shop URL', () => {
    expect(parse1688SearchOffer({
      offerId: '123456', shopAddition: { text: ' 源头工厂 ', shopLinkUrl: 'http://factory.1688.com',
        tradeService: { compositeNewScore: '4.0' } }, offerRepurchaseRate: '58%',
      priceInfo: { price: '98' }, tags: ['一件代发'],
    })).toEqual({
      offerId: '123456', shopName: '源头工厂', shopUrl: 'https://factory.1688.com', supportsDropshipping: true,
      repeatBuyerRate: 0.58, ratingScore: 4, unitPrice: 98,
      offerUrl: 'https://detail.1688.com/offer/123456.html',
    });
  });

  it('does not infer dropshipping from an offer with a two-piece minimum', () => {
    const parsed = parse1688SearchOffer({ offerId: '123456', loginId: '源头工厂',
      winPortUrl: 'https://m.1688.com/winport/factory-123.html',
      afterPriceList: [{ matKey: 'quantity_begin', value: '2件起批' }],
    });
    expect(parsed?.shopUrl).toBe('https://m.1688.com/winport/factory-123.html');
    expect(parsed?.supportsDropshipping).toBe(false);
  });

  it('uses a return_rate tag and the visible card price as fallbacks', () => {
    const parsed = parse1688SearchOffer({ offerId: '123456', shop: { text: '店铺' },
      shopAddition: { shopLinkUrl: 'https://seller.1688.com' }, tags: [{ matKey: 'return_rate', value: '62%' }],
      priceInfo: { price: '0' },
    }, 12.5);
    expect(parsed?.repeatBuyerRate).toBe(0.62);
    expect(parsed?.unitPrice).toBe(12.5);
  });

  it.each(['不支持代发', '不支持一件代发'])('honors explicit dropshipping negation: %s', text => {
    expect(parse1688SearchOffer({ offerId: '123456', loginId: '店铺', winPortUrl: 'https://m.1688.com/winport/factory.html',
      tags: [text], afterPriceList: [{ value: '1件起批' }] })?.supportsDropshipping).toBe(false);
  });

  it.each([
    [{ fenxiaoSales: '不支持代发' }],
    [{ fenxiaoExperience: '非分销' }],
    [{ fenxiaoExperience: '代发规则说明' }],
  ])('does not infer dropshipping from ambiguous metadata %o', metadata => {
    expect(parse1688SearchOffer({ offerId: '123456', loginId: '店铺', winPortUrl: 'https://m.1688.com/winport/factory.html',
      ...metadata })?.supportsDropshipping).toBe(false);
  });

  it.each([
    [{ fenxiaoSales: [{ matKey: 'yuedaifa', value: '12' }] }],
    [{ fenxiaoExperience: [{ matKey: 'puhuoshu', value: '3' }] }],
  ])('accepts corroborated structured distribution metadata %o', metadata => {
    expect(parse1688SearchOffer({ offerId: '123456', loginId: '店铺', winPortUrl: 'https://m.1688.com/winport/factory.html',
      ...metadata })?.supportsDropshipping).toBe(true);
  });

  it.each([
    [0.62, 0.62], ['62', 0.62], ['62%', 0.62], ['150%', null], ['-5', null],
  ])('normalizes return_rate value %s', (input, expected) => {
    expect(parseRate(input)).toBe(expected);
    expect(parse1688SearchOffer({ offerId: '123456', loginId: '店铺', winPortUrl: 'https://m.1688.com/winport/factory.html',
      tags: [{ matKey: 'return_rate', value: input }] })?.repeatBuyerRate).toBe(expected);
  });

  it('rejects invalid offer ids and shop URLs', () => {
    expect(parse1688SearchOffer({ offerId: '123', shopAddition: { text: '店铺', shopLinkUrl: 'https://seller.1688.com' } })).toBeNull();
    expect(parse1688SearchOffer({ offerId: '123456', shopAddition: { text: '店铺', shopLinkUrl: 'https://www.1688.com' } })).toBeNull();
  });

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
