import type { MobileAutomationAdapter, WebAutomationAdapter } from '../src/runner/stage-adapters.js';
import type { OfferCopyReceipt } from '../src/domain/offer-copy.js';
import type { StageName } from '../src/types.js';

export const stages = {
  M1: 'M1_Discover', M2: 'M2_PriceCheck', M3: 'M3_Sourcing', M4: 'M4_Enrich',
  M5a: 'M5a_Draft', M5b: 'M5b_Publish',
} satisfies Record<string, StageName>;

export interface StageFixture {
  params?: Record<string, unknown>;
  item?: { title: string; price: number; sales: number; image?: string; pdd_floor?: number; source_cost?: number; margin?: number; offer_id?: string };
  shop?: { id: string; url: string };
  batch?: { erp: 'miaoshou' | 'doudian'; draft_ids: string[]; target_shop_id?: string; items?: OfferCopyReceipt[] };
  pdd?: Awaited<ReturnType<MobileAutomationAdapter['searchPddByImage']>>;
  suppliers?: Awaited<ReturnType<WebAutomationAdapter['search1688ByImage']>>;
}

const sampleShop = { id: 'sample-factory', url: 'https://sample-factory.1688.com/' };
const sampleItem = { title: '样例男装', price: 100, sales: 50, pdd_floor: 42, source_cost: 40, margin: 0.6 };
export const sample: StageFixture = {
  item: sampleItem, shop: sampleShop,
  batch: { erp: 'miaoshou', draft_ids: ['fixture-draft-1'] },
  pdd: [{ title: '配件', price: 25 }, { title: '异常低价', price: 1 }, { title: '同款', price: 42 }],
  suppliers: [{ shopName: '样例供应商', shopUrl: sampleShop.url, supportsDropshipping: true,
    repeatBuyerRate: 0.5, ratingScore: 4.8, unitPrice: 40 }],
};

export function fixtureAdapters(fixture: StageFixture): { mobile: MobileAutomationAdapter; web: WebAutomationAdapter } {
  return {
    mobile: {
      async discoverDouyinItems() { return [{ ...sampleItem, image_path: 'fixture.png' }]; },
      async searchPddByImage() { return fixture.pdd ?? sample.pdd!; },
    },
    web: {
      async search1688ByImage() { return fixture.suppliers ?? sample.suppliers!; },
      async draftTopProducts({ topN, beforeSave }) {
        const ids = Array.from({ length: topN }, (_, i) => 'fixture-product-' + (i + 1));
        beforeSave(ids);
        return { draft_ids: ids, draft_success_count: ids.length, draft_failed_count: 0, warnings: [] };
      },
      matchedOfferTarget() { return 'fixture-target-shop'; },
      async draftMatchedOffers({ sourceIds, beforeSave }) {
        beforeSave();
        return sourceIds.map(source_id => ({ source_id, status: 'draft', product_id: `fixture-${source_id}` }));
      },
      async publishDraftBatch({ draftIds, beforeSubmit }) {
        beforeSubmit();
        return { published_ids: draftIds };
      },
      async verifyPublished({ draftIds }) { return draftIds; },
    },
  };
}
