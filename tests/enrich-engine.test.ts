import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runEnrichFilter } from '../src/domain/enrich-engine.js';
import { TaskStore } from '../src/store/task-store.js';

const makeShopUrl = (id: string) => `https://${id}.1688.com`;

describe('M4 毛利过滤与全局历史店铺去重引擎', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
    store.createJob({
      job_id: 'job_history',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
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
});
