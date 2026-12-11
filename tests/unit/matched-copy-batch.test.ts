import { afterEach, beforeEach, expect, it } from 'vitest';
import { MatchedDraftPreSubmitConflictError, planMatchedOfferChunks } from '../../src/domain/offer-copy.js';
import { TaskStore } from '../../src/store/task-store.js';

const a = { shopId: 'a', sourceIds: ['1016023091513', '1086563264450'] };
const b = { shopId: 'b', sourceIds: ['1098765432101', '1098765432102'] };

it('packs by qualified-shop order without splitting a shop, including oversized shops', () => {
  const large = { shopId: 'large', sourceIds: ['1', '2', '3', '4'] };
  const small = { shopId: 'small', sourceIds: ['5'] };
  expect(planMatchedOfferChunks([a, b], 4, true)).toEqual([[a, b]]);
  expect(planMatchedOfferChunks([a, b, large, small], 3, true)).toEqual([[a], [b], [large], [small]]);
  expect(planMatchedOfferChunks([a, b], 20, false)).toEqual([[a], [b]]);
  expect(() => planMatchedOfferChunks([a, { ...b, sourceIds: a.sourceIds }], 1, true)).toThrow('重复来源商品');
  expect(() => planMatchedOfferChunks([a, a], 20, true)).toThrow('重复供货店铺');
});

let store: TaskStore;
beforeEach(() => {
  store = new TaskStore(':memory:');
  for (const jobId of ['own', 'peer']) {
    store.createJob({ job_id: jobId, source: 'integration', owner_id: 'owner', raw_prompt: '复制同款',
      pipeline: [{ module: 'M5a_Draft', params: { copy_mode: 'matched_offers' } }] });
  }
  for (const shopId of ['a', 'b', 'peer']) {
    store.upsertSupplierShop({ shop_id: shopId, shop_url: `https://${shopId}.1688.com` });
  }
});
afterEach(() => store.close());

it('reserves every shop and source together', () => {
  store.beginMatchedDraftBatch('own', 'target', [a, b]);
  expect(store.listPendingDraftAttempts('own')).toEqual([a, b]);
  expect([...a.sourceIds, ...b.sourceIds].every(id => store.isOfferCopyBlocked('target', id))).toBe(true);
});

it.each(['shop', 'source'] as const)('rolls back every reservation on a %s conflict', kind => {
  const supplier = kind === 'shop' ? b.shopId : 'peer';
  store.beginMatchedDraft('peer', supplier, 'target', [b.sourceIds[0]]);
  expect(() => store.beginMatchedDraftBatch('own', 'target', [a, b])).toThrow(MatchedDraftPreSubmitConflictError);
  expect(store.draftAttempt('own', a.shopId)).toBeUndefined();
  expect(store.draftAttempt('own', b.shopId)).toBeUndefined();
  expect(store.draftAttempt('peer', supplier)?.receipt).toBeNull();
});

it('rejects duplicate sources and same-job attempts that only contain failed copies', () => {
  expect(() => store.beginMatchedDraftBatch('own', 'target', [a, { ...b, sourceIds: a.sourceIds }])).toThrow('重复');
  expect(store.listPendingDraftAttempts('own')).toEqual([]);
  store.beginMatchedDraft('own', b.shopId, 'target', [...b.sourceIds]);
  store.finishDraft('own', b.shopId, { draft_ids: [], items: [] });
  expect(store.isShopAlreadyPublishedOrDrafted(b.shopId)).toBe(false);
  expect(() => store.beginMatchedDraftBatch('own', 'target', [a, b])).toThrow(MatchedDraftPreSubmitConflictError);
  expect(store.draftAttempt('own', a.shopId)).toBeUndefined();
});
