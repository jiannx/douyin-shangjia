import { afterEach, expect, it, vi } from 'vitest';
import { runEnrichFilter } from '../../src/domain/enrich-engine.js';
import { continueJobPlan, normalizePipeline } from '../../src/domain/pipeline.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { TaskStore } from '../../src/store/task-store.js';
import type { StageName } from '../../src/types.js';

const stores: TaskStore[] = [];
afterEach(() => stores.splice(0).forEach(store => store.close()));

const discover = { module: 'M1_Discover', params: {} };
const priceCheck = { module: 'M2_PriceCheck', params: {} };
const sourcing = { module: 'M3_Sourcing', params: {} };
const enrich = { module: 'M4_Enrich', params: { max_shops: 1 } };
const draft = { module: 'M5a_Draft', params: { erp: 'doudian' } };

function setup(steps: unknown) {
  const pipeline = normalizePipeline(steps);
  const store = new TaskStore(':memory:');
  stores.push(store);
  const jobId = 'candidate-job';
  store.createJob({ job_id: jobId, owner_id: 'test', raw_prompt: '', pipeline });
  const samples = [
    { id: 'A', shop: 'A', cost: 55, quote: 35 },
    { id: 'B-trigger', shop: 'B', cost: null, quote: 30 },
    { id: 'B-tied', shop: 'B', cost: 30.004, quote: 31 },
    { id: 'B-other', shop: 'B', cost: 48, quote: 0 },
    { id: 'B-duplicate', shop: 'B', cost: 49, quote: 29, offerId: '123456789012' },
    { id: 'low-margin', shop: 'C', cost: 91, quote: 34 },
    { id: 'no-sourcing', shop: null, cost: null, quote: null },
    { id: 'invalid-offer', shop: 'C', cost: 25, quote: 40, offerId: 'invalid' },
    { id: 'zero-cost', shop: 'C', cost: 0, quote: null },
    { id: 'negative-cost', shop: 'D', cost: -1, quote: 80 },
    { id: 'invalid-cost', shop: 'D', cost: Infinity, quote: 35 },
  ];
  for (const [index, sample] of samples.entries()) {
    const { id, shop, cost, offerId } = sample;
    if (shop) store.upsertSupplierShop({ shop_id: shop, shop_url: `https://${shop}.1688.com` });
    store.insertCandidateItem({ item_id: id, job_id: jobId, douyin_title: id, image_path: id, douyin_price: 100, douyin_sales: 10 });
    store.updateItemSourcing(id, shop, cost, offerId ?? String(123456789010 + index));
  }
  const search = vi.fn(async ({ itemId }: { itemId: string }) => {
    const quote = samples.find(sample => sample.id === itemId)!.quote;
    return quote === null ? [] : [{ title: '图搜商品', price: quote }];
  });
  const execute = createPipelineStageExecutor({
    store, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: search },
    web: { search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), publishDraftBatch: vi.fn(), verifyPublished: vi.fn() },
  });
  const run = (module: StageName) => {
    const step_index = pipeline.findIndex(step => step.module === module);
    return execute({ ...pipeline[step_index], job_id: jobId, step_index });
  };
  const items = () => store.listJobItems(jobId);
  const evaluate = () => runEnrichFilter(items(), store, { minMargin: 0.35, maxShops: 1, useMatchedOffers: true });
  return { store, run, evaluate, items, search, jobId, pipeline };
}

it('normalizes both positions and leaves legacy default params intact', () => {
  expect(normalizePipeline([discover, priceCheck, sourcing, enrich])[1].params).toEqual({ min_price_ratio: 0.15 });
  expect(normalizePipeline([discover, sourcing, priceCheck, enrich])[2].params.scope).toBe('deferred_enrich');
  expect(normalizePipeline([discover, sourcing, { ...priceCheck, params: { scope: 'all', link_mode: 'floor_only' } }, enrich])[2].params)
    .toMatchObject({ scope: 'all', link_mode: 'floor_only' });
  for (const invalid of [
    [discover, { ...priceCheck, params: { scope: 'deferred_enrich' } }, sourcing, enrich],
    [discover, sourcing, priceCheck], [discover, priceCheck, sourcing, priceCheck, enrich],
    [discover, sourcing, enrich, priceCheck], [discover, { ...priceCheck, params: { link_mode: 'invalid' } }],
  ]) expect(() => normalizePipeline(invalid)).toThrow();
});

it('plans valid continuation suffixes and enforces deferred price and publish policy rules', () => {
  const asJob = (steps: unknown[]) => ({
    job_id: 'continuation', source: 'dashboard' as const, owner_id: 'owner', raw_prompt: '',
    pipeline: normalizePipeline(steps), publish_policy: null, current_step: steps.length, status: 'done' as const,
    error_msg: null, created_at: '', updated_at: '',
  });
  const m1 = [discover];
  expect(continueJobPlan(asJob(m1), { sourcing: 'yes' }, true).addedSteps.map(step => step.module)).toEqual(['M3_Sourcing']);
  expect(continueJobPlan(asJob(m1), { price_check: 'yes' }, true).addedSteps.map(step => step.module)).toEqual(['M2_PriceCheck']);
  expect(continueJobPlan(asJob(m1), { price_check: 'yes', sourcing: 'yes' }, true).addedSteps.map(step => step.module))
    .toEqual(['M2_PriceCheck', 'M3_Sourcing']);
  expect(continueJobPlan(asJob(m1), { sourcing: 'yes', publish_policy: 'draft_only' }, true).publish_policy).toBeNull();
  expect(continueJobPlan(asJob(m1), { sourcing: 'yes', copy_mode: '', top_n: '' }, true).addedSteps.map(step => step.module)).toEqual(['M3_Sourcing']);
  for (const policy of ['manual_review', 'auto', 'invalid_policy']) {
    expect(() => continueJobPlan(asJob(m1), { sourcing: 'yes', publish_policy: policy }, true)).toThrow();
  }
  const all = continueJobPlan(asJob(m1), { sourcing: 'yes', price_check: 'yes', enrich: 'yes', draft: 'yes' }, true);
  expect(all.addedSteps.map(step => step.module)).toEqual(['M3_Sourcing', 'M2_PriceCheck', 'M4_Enrich', 'M5a_Draft']);
  expect(all.addedSteps[1].params.scope).toBe('deferred_enrich');
  expect(all.addedSteps[2].params.min_margin).toBe(0.35);
  expect(all.addedSteps[3].params).toMatchObject({ erp: 'doudian', copy_mode: 'matched_offers', top_n: 10 });

  const m1m3 = [discover, sourcing];
  expect(continueJobPlan(asJob(m1m3), { price_check: 'yes', enrich: 'yes' }, true).addedSteps[0].params.scope)
    .toBe('deferred_enrich');
  expect(() => continueJobPlan(asJob(m1m3), { price_check: 'yes' }, true)).toThrow('需要同时选择核算毛利');
  const m1m3m4 = [discover, sourcing, enrich];
  for (const policy of ['draft_only', 'manual_review', 'auto'] as const) {
    expect(continueJobPlan(asJob(m1m3m4), { draft: 'yes', publish_policy: policy }, true).publish_policy).toBe(policy);
  }
  expect(() => continueJobPlan(asJob(m1m3m4), { draft: 'yes', publish_policy: 'auto' }, false)).toThrow('无法正式上架');
  expect(() => continueJobPlan(asJob(m1), {}, true)).toThrow('至少选择一个');
  expect(() => continueJobPlan(asJob([...m1, priceCheck]), { price_check: 'yes' }, true)).toThrow('已完成');
});

it('matches full M4 ordering, decisions, margins, and trigger items while skipping unnecessary PDD calls', async () => {
  const full = setup([discover, priceCheck, sourcing, enrich, draft]);
  const deferred = setup([discover, sourcing, priceCheck, enrich, draft]);
  await full.run('M2_PriceCheck');
  expect(full.search).toHaveBeenCalledTimes(full.items().length);
  expect(await deferred.run('M2_PriceCheck')).toMatchObject({
    status: 'done', summary: { scope: 'deferred_enrich', fallback_checked_count: 3, qualified_checked_count: 2, skipped_count: 6 },
  });
  expect(deferred.search.mock.calls.map(([input]) => input.itemId))
    .toEqual(['B-trigger', 'zero-cost', 'negative-cost', 'B-tied', 'B-other']);
  expect(deferred.items().every(item => item.filter_decision === 'pending')).toBe(true);
  expect(deferred.items().find(item => item.item_id === 'zero-cost')?.pdd_raw_prices_json).toBe('[]');
  expect(deferred.evaluate()).toEqual(full.evaluate());
  expect(deferred.evaluate().qualifiedShops).toMatchObject([{ shop_id: 'B', trigger_item_id: 'B-trigger', estimated_margin: 0.7 }]);
  for (const fixture of [full, deferred]) {
    expect(await fixture.run('M4_Enrich')).toMatchObject({ status: 'done', summary: { qualified_shop_ids: ['B'] } });
  }
  const decisions = (fixture: typeof full) => fixture.items().map(item => [item.filter_decision, item.estimated_margin]);
  expect(decisions(deferred)).toEqual(decisions(full));
});

it('fills evidence for a replacement shop when another job reserves the winning shop during PDD search', async () => {
  const fixture = setup([discover, sourcing, priceCheck, enrich, draft]);
  const { store, search, jobId } = fixture;
  store.createJob({ job_id: 'other', owner_id: 'test', raw_prompt: '', pipeline: normalizePipeline([discover]) });
  const lookup = search.getMockImplementation()!;
  search.mockImplementation(async input => {
    if (input.itemId === 'B-other') store.beginDraft('other', 'B', ['offer-b']);
    return lookup(input);
  });
  expect(await fixture.run('M2_PriceCheck')).toMatchObject({ status: 'done', summary: { qualified_checked_count: 3 } });
  expect(search.mock.calls.at(-1)?.[0].itemId).toBe('A');
  expect(await fixture.run('M4_Enrich')).toMatchObject({ status: 'done', summary: { qualified_shop_ids: ['A'] } });
  expect(store.listJobItems(jobId).find(item => item.item_id === 'A')?.pdd_floor_price).toBe(35);
});

it('requires new PDD evidence if a shop is reserved after M2 and retries from M2', async () => {
  const { store, run, jobId, pipeline, search } = setup([discover, sourcing, priceCheck, enrich, draft]);
  await run('M2_PriceCheck');
  store.createJob({ job_id: 'other', owner_id: 'test', raw_prompt: '', pipeline: normalizePipeline([discover]) });
  store.beginDraft('other', 'B', ['offer-b']);
  store.updateJobStatus(jobId, 'running', { current_step: 3 });
  const stage = store.prepareAtomicStage(jobId, 'M4_Enrich', undefined, { stepIndex: 3 });
  const { attempt } = store.startStage(stage);
  const result = await run('M4_Enrich');
  expect(result).toMatchObject({ status: 'failed', summary: { stop_reason: 'missing_deferred_price_evidence' } });
  expect(store.listJobItems(jobId).every(item => item.filter_decision === 'pending')).toBe(true);
  store.completeStage(result, false, attempt);
  const job = store.commitJobTransition(jobId, { ...stage, execution_id: attempt, action: 'failed' })!;
  expect(store.applyJobAction(job, 'retry_failed', { review_id: store.currentFailureId(job) }, false)).toBe(true);
  expect(store.getJob(jobId)).toMatchObject({ status: 'running', current_step: 2 });
  const retry = store.prepareAtomicStage(jobId, 'M2_PriceCheck', undefined, { stepIndex: 2 });
  const resumed = store.startStage(retry);
  store.completeStage(await run('M2_PriceCheck'), false, resumed.attempt);
  expect(store.commitJobTransition(jobId, { ...retry, execution_id: resumed.attempt, action: 'continue' })).toMatchObject({
    status: 'running', current_step: 3, pipeline,
  });
  expect(store.prepareAtomicStage(jobId, 'M4_Enrich', undefined, { stepIndex: 3 }).execution_id).not.toBe(attempt);
  expect(search.mock.calls.at(-1)?.[0].itemId).toBe('A');
});

it('checks every item in M1+M2 and never searches PDD in M1+M3+M4', async () => {
  const full = setup([discover, priceCheck]);
  await full.run('M2_PriceCheck');
  expect(full.search).toHaveBeenCalledTimes(full.items().length);
  const noPdd = setup([discover, sourcing, enrich]);
  expect(await noPdd.run('M4_Enrich')).toMatchObject({ status: 'done' });
  expect(noPdd.search).not.toHaveBeenCalled();
});

it('keeps the exclusion decision for unsourced items whose legacy margins depended on PDD', async () => {
  const full = setup([discover, priceCheck, sourcing, enrich, draft]);
  const deferred = setup([discover, sourcing, priceCheck, enrich, draft]);
  const lookup = full.search.getMockImplementation()!;
  full.search.mockImplementation(input => input.itemId === 'no-sourcing'
    ? Promise.resolve([{ title: '有报价但无 1688 店铺', price: 30 }]) : lookup(input));
  for (const fixture of [full, deferred]) {
    await fixture.run('M2_PriceCheck');
    await fixture.run('M4_Enrich');
    expect(fixture.evaluate().qualifiedShops).toEqual(full.evaluate().qualifiedShops);
  }
  expect(full.items().find(item => item.item_id === 'no-sourcing')).toMatchObject({
    filter_decision: 'failed', estimated_margin: 0.7,
  });
  expect(deferred.items().find(item => item.item_id === 'no-sourcing')).toMatchObject({
    filter_decision: 'failed', estimated_margin: null, pdd_raw_prices_json: null,
  });
});

it('fetches deferred PDD evidence for a pool-only winner and atomically promotes it during M4', async () => {
  const pipeline = normalizePipeline([discover, sourcing,
    { ...priceCheck, params: { scope: 'deferred_enrich' } }, enrich]);
  const store = new TaskStore(':memory:');
  stores.push(store);
  const jobId = 'deferred-pool-promotion';
  store.createJob({ job_id: jobId, owner_id: 'test', raw_prompt: '', pipeline });
  store.insertCandidateItem({ item_id: 'pool-only', job_id: jobId, douyin_title: 'Pool promotion',
    image_path: 'pool-only', douyin_price: 100, douyin_sales: 10 });
  const candidates = [
    { shopId: 'primary-expensive', shopName: 'Primary', shopUrl: 'https://primary-expensive.1688.com',
      supportsDropshipping: true, repeatBuyerRate: .8, ratingScore: 4.8, unitPrice: 80, offerId: '123456' },
    { shopId: 'pool-profitable', shopName: 'Pool winner', shopUrl: 'https://pool-profitable.1688.com',
      supportsDropshipping: true, repeatBuyerRate: .5, ratingScore: 4.5, unitPrice: 40, offerId: '123457' },
  ];
  store.recordItemSourcingResult('pool-only', { status: 'matched',
    shop: { shop_id: 'primary-expensive', shop_name: 'Primary', shop_url: 'https://primary-expensive.1688.com' },
    price: 80, offerId: '123456', candidates });
  const pddSearch = vi.fn(async () => [{ title: 'PDD match', price: 30 }]);
  const execute = createPipelineStageExecutor({
    store,
    mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: pddSearch },
    web: { search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), publishDraftBatch: vi.fn(), verifyPublished: vi.fn() },
  });
  const m2Index = pipeline.findIndex(step => step.module === 'M2_PriceCheck');
  const m2 = await execute({ ...pipeline[m2Index]!, job_id: jobId, step_index: m2Index });
  expect(m2).toMatchObject({ status: 'done', summary: { scope: 'deferred_enrich', qualified_checked_count: 1 } });
  expect(pddSearch).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'pool-only' }));
  expect(store.listJobItems(jobId)[0]?.pdd_raw_prices_json).not.toBeNull();

  const m4Index = pipeline.findIndex(step => step.module === 'M4_Enrich');
  const m4 = await execute({ ...pipeline[m4Index]!, job_id: jobId, step_index: m4Index });
  expect(m4).toMatchObject({ status: 'done', summary: { qualified: 1, promoted_from_pool_count: 1 } });
  expect(store.listJobItems(jobId)[0]).toMatchObject({ supplier_shop_id: 'pool-profitable',
    source_1688_offer_id: '123457', source_1688_price: 40, sourcing_status: 'matched',
    filter_decision: 'qualified', estimated_margin: .6 });
  expect(store.getSupplierShop('pool-profitable')).toMatchObject({ shop_name: 'Pool winner', last_job_id: jobId });
});
