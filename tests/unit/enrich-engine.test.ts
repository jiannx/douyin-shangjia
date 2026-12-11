import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runEnrichFilter } from '../../src/domain/enrich-engine.js';
import { TaskStore } from '../../src/store/task-store.js';

const makeShopUrl = (id: string) => `https://${id}.1688.com`;

describe('M4 毛利过滤与全局历史店铺去重引擎', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
    store.createJob({
      job_id: 'job_history',
      source: 'integration', owner_id: 'ou_1',
      raw_prompt: '历史任务',
      pipeline: [{ module: 'M5a_Draft', params: { top_n: 30 } }],
    });
    store.upsertSupplierShop({
      shop_id: 'shop_already_drafted',
      shop_name: '历史已铺过厂家',
      shop_url: makeShopUrl('shop_already_drafted'),
      last_job_id: 'job_history',
    });
    store.createPublishBatch({
      batch_id: 'batch_old',
      job_id: 'job_history',
      supplier_shop_id: 'shop_already_drafted',
      draft_success_count: 30,
      draft_failed_count: 0,
      report_json: {},
    });
  });

  afterEach(() => {
    store.close();
  });

  it('filters low-margin items, skips historically drafted shops, and deduplicates shops within the batch', () => {
    const result = runEnrichFilter(
      [
        {
          item_id: 'item_low_margin',
          douyin_price: 100,
          pdd_floor_price: 75,
          source_1688_price: 72,
          supplier_shop_id: 'shop_low',
          supplier_shop_name: '低毛利厂',
          supplier_shop_url: makeShopUrl('shop_low'),
        },
        {
          item_id: 'item_history_dup',
          douyin_price: 100,
          pdd_floor_price: 45,
          source_1688_price: 40,
          supplier_shop_id: 'shop_already_drafted',
          supplier_shop_name: '历史已铺过厂家',
          supplier_shop_url: makeShopUrl('shop_already_drafted'),
        },
        {
          item_id: 'item_good_1',
          douyin_price: 100,
          pdd_floor_price: 55,
          source_1688_price: 50,
          supplier_shop_id: 'shop_new_a',
          supplier_shop_name: '新源头厂A',
          supplier_shop_url: makeShopUrl('shop_new_a'),
        },
        {
          item_id: 'item_good_2_same_shop_higher_margin',
          douyin_price: 100,
          pdd_floor_price: 45,
          source_1688_price: 38,
          supplier_shop_id: 'shop_new_a',
          supplier_shop_name: '新源头厂A',
          supplier_shop_url: makeShopUrl('shop_new_a'),
        },
        {
          item_id: 'item_missing_cost',
          douyin_price: 100,
          pdd_floor_price: null,
          source_1688_price: null,
          supplier_shop_id: 'shop_new_b',
        },
      ],
      store,
      { minMargin: 0.35 },
    );

    expect(result.stats).toEqual({
      total: 5,
      qualified: 1,
      rejected_margin: 1,
      rejected_duplicate_shop: 2,
      failed: 1,
    });
    expect(result.qualifiedShops).toHaveLength(1);
    expect(result.qualifiedShops[0]).toMatchObject({
      shop_id: 'shop_new_a',
      trigger_item_id: 'item_good_2_same_shop_higher_margin',
      estimated_margin: 0.62,
    });
  });

  it('promotes a profitable alternative and assigns a shared pool shop only once', () => {
    const candidate = (shopId: string, unitPrice: number, offerId: string) => ({ shopId, shopName: shopId,
      shopUrl: makeShopUrl(shopId), supportsDropshipping: true, repeatBuyerRate: .4, ratingScore: 4, unitPrice, offerId });
    const result = runEnrichFilter([
      { item_id: 'a', douyin_price: 100, pdd_floor_price: null, source_1688_price: 80,
        supplier_shop_id: 'old-a', source_1688_offer_id: '123459', sourcing_candidates: [candidate('shared', 45, '123456'), candidate('a-alt', 40, '123457')] },
      { item_id: 'b', douyin_price: 100, pdd_floor_price: null, source_1688_price: 80,
        supplier_shop_id: 'old-b', source_1688_offer_id: '123460', sourcing_candidates: [candidate('shared', 45, '123456'), candidate('b-alt', 44, '123458')] },
    ], store, { minMargin: .35 });
    expect(result.stats.qualified).toBe(2);
    expect(new Set(result.decisions.map(d => d.supplier_shop_id)).size).toBe(2);
    expect(result.decisions.every(d => d.selected_supplier?.promoted_from_pool)).toBe(true);
  });

  it('promotes past a historically drafted shop and ignores invalid offers in matched-offer mode', () => {
    const result = runEnrichFilter([{
      item_id: 'matched', douyin_price: 100, pdd_floor_price: null, source_1688_price: 40,
      supplier_shop_id: 'shop_already_drafted', source_1688_offer_id: '123456',
      sourcing_candidates: [
        { shopId: 'shop_already_drafted', shopName: 'old', shopUrl: makeShopUrl('shop_already_drafted'), supportsDropshipping: true, repeatBuyerRate: null, ratingScore: null, unitPrice: 40, offerId: '123456' },
        { shopId: 'missing-offer', shopName: 'bad', shopUrl: makeShopUrl('missing-offer'), supportsDropshipping: true, repeatBuyerRate: null, ratingScore: null, unitPrice: 30, offerId: 'bad' },
        { shopId: 'fresh', shopName: 'fresh', shopUrl: makeShopUrl('fresh'), supportsDropshipping: true, repeatBuyerRate: null, ratingScore: null, unitPrice: 45, offerId: '123457' },
      ],
    }], store, { minMargin: .35, useMatchedOffers: true });
    expect(result.decisions[0]).toMatchObject({ decision: 'qualified', supplier_shop_id: 'fresh', selected_supplier: { promoted_from_pool: true } });
  });

  it('lets a single-choice item claim its only shop before a flexible item uses its alternative', () => {
    const candidate = (shopId: string, unitPrice: number) => ({ shopId, shopName: shopId,
      shopUrl: makeShopUrl(shopId), supportsDropshipping: true, repeatBuyerRate: null, ratingScore: null, unitPrice });
    const result = runEnrichFilter([
      { item_id: 'flexible', douyin_price: 100, pdd_floor_price: null, source_1688_price: null,
        supplier_shop_id: 'primary', sourcing_candidates: [candidate('shopX', 50), candidate('shopY', 55)] },
      { item_id: 'constrained', douyin_price: 100, pdd_floor_price: null, source_1688_price: 60,
        supplier_shop_id: 'shopX', sourcing_candidates: [candidate('shopX', 60)] },
    ], store, { minMargin: .35 });
    expect(result.stats.qualified).toBe(2);
    expect(Object.fromEntries(result.decisions.map(decision => [decision.item_id, decision.supplier_shop_id])))
      .toEqual({ constrained: 'shopX', flexible: 'shopY' });
  });

  it('keeps a missing supplier ID null on failed decisions when the pool is empty', () => {
    const result = runEnrichFilter([{
      item_id: 'unsourced', douyin_price: 100, pdd_floor_price: 30, source_1688_price: null,
      supplier_shop_id: null, sourcing_candidates: [],
    }], store);
    expect(result.decisions[0]).toMatchObject({ decision: 'failed', supplier_shop_id: null });
    expect(result.decisions[0]?.supplier_shop_id).toBeNull();
  });

  it('skips margin filtering when ignoreMargin is enabled while keeping deduplication and offer validation', () => {
    const result = runEnrichFilter([
      {
        item_id: 'low_margin_ok', douyin_price: 50, pdd_floor_price: null, source_1688_price: 60,
        supplier_shop_id: 'shop_low', source_1688_offer_id: '123456',
      },
      {
        item_id: 'no_price_ok', douyin_price: 50, pdd_floor_price: null, source_1688_price: null,
        supplier_shop_id: 'shop_no_price', source_1688_offer_id: '123457',
      },
      {
        item_id: 'history_dup_still_blocked', douyin_price: 100, pdd_floor_price: null, source_1688_price: 20,
        supplier_shop_id: 'shop_already_drafted', source_1688_offer_id: '123458',
      },
      {
        item_id: 'missing_offer_fails', douyin_price: 100, pdd_floor_price: null, source_1688_price: 20,
        supplier_shop_id: 'shop_bad_offer', source_1688_offer_id: 'invalid',
      },
    ], store, { useMatchedOffers: true, ignoreMargin: true });
    expect(result.stats).toEqual({
      total: 4, qualified: 2, rejected_margin: 0, rejected_duplicate_shop: 1, failed: 1,
    });
    expect(result.qualifiedShops.map(shop => shop.shop_id)).toEqual(['shop_low', 'shop_no_price']);
    expect(result.qualifiedShops.find(shop => shop.shop_id === 'shop_no_price')?.estimated_margin).toBeNull();
  });
});
