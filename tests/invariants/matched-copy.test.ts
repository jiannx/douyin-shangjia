import { afterEach, expect, it, vi } from 'vitest';
import { ensureDraftOptionChecked, ensureMoveTargetOptionChecked, parseCopyLogRow } from '../../src/adapters/cjdz-copy.js';
import { normalizePipeline } from '../../src/domain/pipeline.js';
import { DeviceRunner } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import type { WebAutomationAdapter } from '../../src/runner/stage-adapters.js';
import { TaskStore } from '../../src/store/task-store.js';
import { runM5aDraft } from '../../src/runner/publish-stages.js';
import type { OfferCopyReceipt } from '../../src/domain/offer-copy.js';

const sources = ['1016023091513', '1086563264450', '1098765432101'];
const target = 'target-001';
const supplier = 'supplier01';

function seed(store: TaskStore, jobId: string, ids: string[]) {
  const pipeline = normalizePipeline([
    { module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} },
    { module: 'M4_Enrich', params: { max_shops: 1 } }, { module: 'M5a_Draft', params: { erp: 'doudian' } },
  ]);
  store.createJob({ job_id: jobId, source: 'integration', owner_id: 'owner', raw_prompt: '复制同款', pipeline });
  for (const id of ids) {
    store.insertCandidateItem({ job_id: jobId, item_id: `${jobId}-${id}`, douyin_title: id,
      douyin_price: 100, douyin_sales: 20, image_path: id });
  }
  store.updateJobStatus(jobId, 'running', { current_step: 1 });
}

function executor(store: TaskStore, draftMatchedOffers: NonNullable<WebAutomationAdapter['draftMatchedOffers']>) {
  const draftTopProducts = vi.fn();
  const runner = new DeviceRunner(store, createPipelineStageExecutor({
    store, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
    web: {
      async search1688ByImage({ localImagePath }) {
        return [{ shopName: supplier, shopUrl: `https://${supplier}.1688.com`, supportsDropshipping: true,
          repeatBuyerRate: null, ratingScore: null, unitPrice: 40, offerId: localImagePath }];
      },
      matchedOfferTarget: () => target, draftMatchedOffers, draftTopProducts,
      verifyPublished: vi.fn(), publishDraftBatch: vi.fn(),
    },
  }));
  return { run: (jobId: string) => runner.submitStage(store.currentStage(store.getJob(jobId)!)!), draftTopProducts };
}

it('carries matched IDs to per-item receipts and skips the processed shop in another job', async () => {
  const store = new TaskStore(':memory:');
  try {
    seed(store, 'first', sources);
    const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>();
    copy.mockImplementationOnce(async ({ sourceIds, targetShopId, beforeSave }) => {
      expect(sourceIds).toEqual(sources);
      expect(targetShopId).toBe(target);
      beforeSave();
      expect(store.isOfferCopyBlocked(target, sources[0])).toBe(true);
      return [
        { source_id: sources[0], status: 'off_shelf', product_id: '3857173155873423679' },
        { source_id: sources[1], status: 'failed', detail: '请上传水洗标/吊牌图' },
        { source_id: sources[2], status: 'draft', product_id: 'verified-draft' },
      ];
    });
    const { run, draftTopProducts } = executor(store, copy);
    await run('first');
    expect(store.listJobItems('first').map(item => item.source_1688_offer_id).sort()).toEqual([...sources].sort());
    await run('first');
    seed(store, 'queued-draft', [sources[1]]);
    await run('queued-draft');
    await run('queued-draft');
    expect(store.listJobItems('queued-draft')[0].filter_decision).toBe('qualified');
    const result = await run('first');
    expect(result.status).toBe('awaiting_publish_confirm');
    expect(result.draft_report).toMatchObject({ draft_success_count: 1, copy_off_shelf_count: 1, copy_failed_count: 1 });
    expect(store.getBatchDraft(store.listJobPublishBatches('first')[0])).toEqual({
      erp: 'doudian', draftIds: ['verified-draft'], targetShopId: target,
    });
    expect(store.isOfferCopyBlocked(target, sources[0])).toBe(true);
    expect(store.isOfferCopyBlocked('other-target', sources[0])).toBe(false);
    expect(store.isOfferCopyBlocked(target, sources[1])).toBe(false);
    expect(store.getJob('queued-draft')?.status).toBe('queued');
    expect(store.dequeueNextJob()?.job_id).toBe('queued-draft');
    expect((await run('queued-draft')).summary.shop_count).toBe(0);
    expect(store.listJobItems('queued-draft')[0].filter_decision).toBe('rejected_duplicate_shop');
    seed(store, 'retry', sources);
    await run('retry');
    await run('retry');
    expect(store.listJobItems('retry').every(item => item.filter_decision === 'rejected_duplicate_shop')).toBe(true);
    expect((await run('retry')).summary.shop_count).toBe(0);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(draftTopProducts).not.toHaveBeenCalled();
  } finally { store.close(); }
});

it('blocks either copy mode when the same shop has an unresolved whole-shop attempt', () => {
  const store = new TaskStore(':memory:');
  try {
    seed(store, 'whole', sources);
    seed(store, 'matched', sources.slice(1));
    store.upsertSupplierShop({ shop_id: supplier, shop_url: `https://${supplier}.1688.com`, last_job_id: 'whole' });
    store.beginDraft('whole', supplier, sources.slice(0, 1));
    expect(store.draftAttempt('whole', supplier)?.target_shop_id).toBeNull();
    expect(() => store.beginMatchedDraft('matched', supplier, target, sources.slice(1))).toThrow('待核对');
    expect(() => store.beginDraft('matched', supplier, sources.slice(1))).toThrow('待核对');
    expect(store.draftAttempt('matched', supplier)).toBeUndefined();
  } finally { store.close(); }
});

it('reports an unverified 1688 offer instead of silently moving a matched-copy job past sourcing', async () => {
  const store = new TaskStore(':memory:');
  try {
    seed(store, 'unverified', ['only-shop-url']);
    const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>();
    const { run } = executor(store, copy);
    const result = await run('unverified');
    expect(result).toMatchObject({ status: 'failed', error_msg: expect.stringContaining('未核验到商品链接') });
    expect(store.listJobItems('unverified')[0].supplier_shop_id).toBeNull();
    expect(copy).not.toHaveBeenCalled();
  } finally { store.close(); }
});

it('blocks duplicate submission after an ambiguous receipt and requires verified per-item reconciliation', async () => {
  const store = new TaskStore(':memory:');
  try {
    seed(store, 'first', sources.slice(0, 2));
    const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave }) => {
      beforeSave();
      return [{ source_id: '9999999999999', status: 'draft', product_id: 'unrelated' }];
    });
    const { run } = executor(store, copy);
    await run('first');
    await run('first');
    expect((await run('first')).status).toBe('awaiting_reconciliation');
    expect(store.isOfferCopyBlocked(target, sources[1])).toBe(true);
    expect(store.reconcileDraftReceipt('first', supplier, sources.slice(0, 2), ['unrelated'])).toBe(false);
    const items = sources.slice(0, 2).map(source_id => ({ source_id, status: 'failed', detail: '复制记录显示未创建' }));
    expect(store.reconcileMatchedDraftReceipt('first', supplier, 'other-target', items)).toBe(false);
    expect(store.reconcileMatchedDraftReceipt('first', supplier, target, items)).toBe(true);
    const result = await run('first');
    expect(result.status).toBe('done');
    expect(result.draft_report).toMatchObject({ copy_failed_count: 2, draft_success_count: 0 });
    expect(store.isOfferCopyBlocked(target, sources[1])).toBe(false);
    expect(copy).toHaveBeenCalledTimes(1);
  } finally { store.close(); }
});

it('recognizes an actual off-shelf copy without treating the log as draft verification', () => {
  const row = ['20261201_1', '上家ID：1016023091513', '店铺：亿恩男装', '2026-12-01 23:27:48',
    '3857173155873423679', '已下架', '待审核', '复制成功'].join('\n');
  expect(parseCopyLogRow(row, '亿恩男装')).toMatchObject({
    sourceId: sources[0], status: 'off_shelf', productId: '3857173155873423679',
  });
  expect(parseCopyLogRow(row, '其他店铺')).toBeUndefined();
  expect(parseCopyLogRow(row.replace('已下架', '草稿'), '亿恩男装')?.status).toBe('copied');
  expect(parseCopyLogRow(row.replace('已下架', '已上架'), '亿恩男装')?.status).toBe('online');
  expect(parseCopyLogRow(row.replace('已下架', '草稿').replace('复制成功', '复制中'), '亿恩男装')?.status).toBe('pending');
});

const matchedStage = { job_id: 'batch', step_index: 0, module: 'M5a_Draft' as const,
  params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: target } };
const shopA = 'supplier-a';
const shopB = 'supplier-b';
const shopPeer = 'supplier-peer';

function receipt(source_id: string): OfferCopyReceipt {
  return { source_id, status: 'draft', product_id: `draft-${source_id}` };
}

async function withMatchedShops(test: (ctx: ReturnType<typeof matchedShops>) => Promise<void>) {
  const ctx = matchedShops();
  try { await test(ctx); } finally { ctx.store.close(); }
}

function matchedShops(copyMode: 'matched_offers' | 'shop_top_offers' = 'matched_offers', policy: 'manual_review' | 'auto' = 'manual_review') {
  const store = new TaskStore(':memory:');
  const draftParams = { ...matchedStage.params, copy_mode: copyMode, ...(copyMode === 'shop_top_offers' ? { top_n: 5 } : {}) };
  const pipeline = [{ module: matchedStage.module, params: draftParams }];
  for (const job_id of [matchedStage.job_id, 'peer']) {
    store.createJob({ job_id, source: 'integration', owner_id: 'owner', raw_prompt: '复制同款', publish_policy: policy, pipeline });
  }
  for (const shop_id of [shopA, shopB, shopPeer]) {
    store.upsertSupplierShop({ shop_id, shop_url: `https://${shop_id}.1688.com` });
  }
  for (const [index, id] of sources.entries()) {
    store.insertCandidateItem({ job_id: matchedStage.job_id, item_id: id, douyin_title: id, douyin_price: 100,
      douyin_sales: 20, image_path: id });
    store.updateItemSourcing(id, index === 0 ? shopA : shopB, 40, id);
    store.updateItemEnrichDecision(id, 'qualified', index === 0 ? 0.6 : 0.5);
  }
  store.enqueueOrStartJob(matchedStage.job_id);
  const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave, sourceIds }) => {
    beforeSave();
    return sourceIds.map(receipt).reverse();
  });
  const topOffers = ['1100000000001', '1100000000002', '1100000000003', '1100000000004', '1100000000005'];
  const web = { matchedOfferTarget: () => target, draftMatchedOffers: copy, draftTopProducts: vi.fn(),
    list1688ShopTopOffers: vi.fn(async () => topOffers),
    search1688ByImage: vi.fn(), verifyPublished: vi.fn<WebAutomationAdapter['verifyPublished']>(),
    publishDraftBatch: vi.fn<WebAutomationAdapter['publishDraftBatch']>() };
  const runner = new DeviceRunner(store, createPipelineStageExecutor({
    store, web, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
  }));
  return { store, copy, web, run: () => runner.submitStage(store.currentStage(store.getJob(matchedStage.job_id)!)!),
    draft: () => runM5aDraft(matchedStage, store, web) };
}

afterEach(() => vi.unstubAllEnvs());

it.each(['manual_review', 'auto'] as const)('copies shop top %s offers through M5a and M5b', async policy => {
  const { store, copy, web, run } = matchedShops('shop_top_offers', policy);
  try {
    const drafted = await run();
    expect(web.list1688ShopTopOffers).toHaveBeenCalled();
    expect(drafted.summary?.copy_items).toHaveLength(5);
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({
      sourceIds: ['1100000000001', '1100000000002', '1100000000003', '1100000000004', '1100000000005'],
      targetStatus: 'off_shelf',
    }));
    if (policy === 'manual_review') {
      expect(drafted.status).toBe('awaiting_publish_confirm');
      const batches = store.listJobPublishBatches(matchedStage.job_id);
      const scopes = batches.map(batch => ({ batch_id: batch.batch_id, target_shop_id: target, draft_ids: store.getBatchDraft(batch)!.draftIds }));
      expect(store.resolveDraftApproval(matchedStage.job_id, batches.map(batch => batch.batch_id), 'owner', true, scopes)).toBe(true);
      web.publishDraftBatch.mockImplementation(async ({ beforeSubmit, draftIds }) => { beforeSubmit(); return { published_ids: draftIds }; });
      expect((await run()).status).toBe('done');
    } else {
      expect(drafted.status).toBe('done');
      web.publishDraftBatch.mockImplementation(async ({ beforeSubmit, draftIds }) => { beforeSubmit(); return { published_ids: draftIds }; });
      const publishResult = await run();
      expect(publishResult).toMatchObject({ status: 'done' });
      expect(web.publishDraftBatch).toHaveBeenCalled();
    }
  } finally { store.close(); }
});

it.each([
  ['true', '20', 1], ['true', '2', 2], ['true', '1', 2], ['false', '20', 2],
  ['true', '51', 1], ['true', '0', 1], ['true', '2.5', 1], ['true', '2abc', 1],
] as const)('packs matched copies with merge=%s and size=%s in %s calls', async (merge, size, calls) => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', merge);
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', size);
  await withMatchedShops(async ({ copy, run, store }) => {
    const result = await run();
    expect(result).toMatchObject({ status: 'awaiting_publish_confirm', summary: {
      merged_chunks_count: calls === 1 ? 1 : 0, batched_shops_count: calls === 1 ? 2 : 0, draft_success_count: 3,
    } });
    expect(copy.mock.calls.map(([input]) => input.sourceIds)).toEqual(calls === 1 ? [sources] : [sources.slice(0, 1), sources.slice(1)]);
    const batches = store.listJobPublishBatches(matchedStage.job_id);
    expect(batches.map(batch => [batch.supplier_shop_id, store.getBatchDraft(batch)?.draftIds])).toEqual([
      [shopA, [receipt(sources[0]).product_id]],
      [shopB, sources.slice(1).reverse().map(id => receipt(id).product_id)],
    ]);
  });
});

it.each(['shop', 'source'] as const)('replans the remaining entries after a concurrent %s reservation', async kind => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', '20');
  await withMatchedShops(async ({ store, copy, run }) => {
    copy.mockImplementationOnce(async ({ beforeSave, sourceIds }) => {
      expect(sourceIds).toEqual(sources);
      store.beginMatchedDraft('peer', kind === 'shop' ? shopB : shopPeer, target, [sources[1]]);
      try { beforeSave(); } finally {
        expect(store.draftAttempt(matchedStage.job_id, shopA)).toBeUndefined();
        expect(store.draftAttempt(matchedStage.job_id, shopB)).toBeUndefined();
      }
      throw new Error('预占冲突后不得提交');
    });
    const result = await run();
    expect(result.status).toBe('awaiting_publish_confirm');
    expect(result.summary.warnings).toEqual(expect.arrayContaining([expect.stringContaining('待核对')]));
    expect(copy.mock.calls.map(([input]) => input.sourceIds)).toEqual([
      sources, kind === 'shop' ? [sources[0]] : [sources[0], sources[2]],
    ]);
    expect(store.listPendingDraftAttempts(matchedStage.job_id)).toEqual([]);
  });
});

it('leaves every shop awaiting reconciliation after a lost ACK and refuses to resubmit', async () => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', '20');
  await withMatchedShops(async ({ store, copy, run, draft }) => {
    copy.mockImplementationOnce(async ({ beforeSave }) => {
      beforeSave();
      throw new Error('提交后连接中断');
    });
    const pending = [{ shop_id: shopA, source_ids: sources.slice(0, 1) }, { shop_id: shopB, source_ids: sources.slice(1) }];
    expect(await run()).toMatchObject({ status: 'awaiting_reconciliation', summary: { pending_shops: pending } });
    expect(await draft()).toMatchObject({ status: 'awaiting_reconciliation', summary: { pending_shops: pending } });
    expect(store.draftAttempt(matchedStage.job_id, shopA)?.receipt).toBeNull();
    expect(store.draftAttempt(matchedStage.job_id, shopB)?.receipt).toBeNull();
    expect(copy).toHaveBeenCalledTimes(1);
  });
});

it('halts before copying any fresh shop when a later shop already awaits reconciliation', async () => {
  await withMatchedShops(async ({ store, copy, run }) => {
    store.beginMatchedDraft(matchedStage.job_id, shopB, target, sources.slice(1));
    expect(await run()).toMatchObject({ status: 'awaiting_reconciliation',
      summary: { pending_shops: [{ shop_id: shopB, source_ids: sources.slice(1) }] } });
    expect(copy).not.toHaveBeenCalled();
    expect(store.draftAttempt(matchedStage.job_id, shopA)).toBeUndefined();
  });
});

it('persists a complete shop from a partial receipt and resumes after manual reconciliation', async () => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', '20');
  await withMatchedShops(async ({ store, copy, run }) => {
    copy.mockImplementationOnce(async ({ beforeSave }) => {
      beforeSave();
      return [receipt(sources[1]), receipt(sources[0])];
    });
    expect(await run()).toMatchObject({ status: 'awaiting_reconciliation',
      summary: { pending_shops: [{ shop_id: shopB, source_ids: sources.slice(1) }] } });
    expect(store.listJobPublishBatches(matchedStage.job_id).map(batch => batch.supplier_shop_id)).toEqual([shopA]);
    expect(store.draftAttempt(matchedStage.job_id, shopB)?.receipt).toBeNull();
    expect(store.reconcileMatchedDraftReceipt(matchedStage.job_id, shopB, target, sources.slice(1).map(receipt))).toBe(true);
    expect(await run()).toMatchObject({ status: 'awaiting_publish_confirm',
      draft_report: { shop_count: 2, draft_success_count: 3 } });
    expect(copy).toHaveBeenCalledTimes(1);
  });
});

it.each(['online', 'duplicate-product', 'unknown-source', 'duplicate-source'] as const)('rejects %s receipts for the entire chunk', async error => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', '20');
  await withMatchedShops(async ({ store, copy, run }) => {
    copy.mockImplementationOnce(async ({ beforeSave }) => {
      beforeSave();
      const items = sources.map(receipt);
      if (error === 'online') Object.assign(items[1], { status: 'online' });
      if (error === 'duplicate-product') items[1].product_id = items[0].product_id;
      if (error === 'unknown-source') items.push(receipt('9999999999999'));
      if (error === 'duplicate-source') items.push(items[0]);
      return items;
    });
    expect(await run()).toMatchObject({ status: 'awaiting_reconciliation' });
    expect(store.listJobPublishBatches(matchedStage.job_id)).toEqual([]);
    expect(store.listPendingDraftAttempts(matchedStage.job_id)).toHaveLength(2);
  });
});

it('uses scoped approval, per-shop publish checkpoints and merged per-target-shop publish/verify for merged copies', async () => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_MATCHED_COPY_BATCH_SIZE', '20');
  await withMatchedShops(async ({ store, copy, run, web }) => {
    const jobId = matchedStage.job_id;
    expect((await run()).status).toBe('awaiting_publish_confirm');
    const batches = store.listJobPublishBatches(jobId);
    const scopes = batches.map(batch => ({
      batch_id: batch.batch_id, target_shop_id: target, draft_ids: store.getBatchDraft(batch)!.draftIds,
    }));
    const allDraftIds = scopes.flatMap(scope => scope.draft_ids);
    expect(store.resolveDraftApproval(jobId, batches.map(batch => batch.batch_id), 'owner', true, scopes)).toBe(true);
    web.publishDraftBatch.mockImplementation(async ({ beforeSubmit, draftIds, targetShopId }) => {
      expect(targetShopId).toBe(target);
      expect(draftIds).toEqual(allDraftIds);
      beforeSubmit();
      for (const batch of batches) {
        expect(store.listBatchPublishItemResults(batch.batch_id).every(item => item.status === 'submitted')).toBe(true);
      }
      return { published_ids: [] };
    });
    expect((await run()).status).toBe('awaiting_reconciliation');
    expect(store.applyJobAction(store.getJob(jobId)!, 'reconcile_publish', { review_id: store.latestLogId(jobId) }, false)).toBe(true);
    web.verifyPublished.mockImplementation(async ({ draftIds }) => draftIds);
    const done = await run();
    expect(done.status).toBe('done');
    expect(done.summary).toMatchObject({ merged_verify_chunks: 1 });
    expect(web.publishDraftBatch).toHaveBeenCalledTimes(1);
    expect(web.verifyPublished).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(store.getPublishReport(jobId)).toMatchObject({
      status: 'finalized', counts: { total: 3, published: 3, failed: 0, unverified: 0, pending: 0 },
    });
  });
});

it('can disable merged M5b publish via DOUDIAN_PUBLISH_MERGE_BATCHES=false', async () => {
  vi.stubEnv('DOUDIAN_MATCHED_COPY_MERGE_SHOPS', 'true');
  vi.stubEnv('DOUDIAN_PUBLISH_MERGE_BATCHES', 'false');
  await withMatchedShops(async ({ store, run, web }) => {
    const jobId = matchedStage.job_id;
    expect((await run()).status).toBe('awaiting_publish_confirm');
    const batches = store.listJobPublishBatches(jobId);
    const scopes = batches.map(batch => ({
      batch_id: batch.batch_id, target_shop_id: target, draft_ids: store.getBatchDraft(batch)!.draftIds,
    }));
    expect(store.resolveDraftApproval(jobId, batches.map(batch => batch.batch_id), 'owner', true, scopes)).toBe(true);
    web.publishDraftBatch.mockImplementation(async ({ beforeSubmit, draftIds }) => {
      beforeSubmit();
      return { published_ids: draftIds };
    });
    expect((await run()).status).toBe('done');
    expect(web.publishDraftBatch).toHaveBeenCalledTimes(2);
  });
});

it('copies to off_shelf staging for manual_review/auto jobs and draft for draft_only jobs', async () => {
  const store = new TaskStore(':memory:');
  try {
    const seenTargets: Array<string | undefined> = [];
    const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ sourceIds, targetStatus, beforeSave }) => {
      seenTargets.push(targetStatus);
      beforeSave();
      return sourceIds.map(id => ({ source_id: id, status: 'draft', product_id: `prod-${id}` }));
    });
    const { run } = executor(store, copy);
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M5a_Draft', params: { erp: 'doudian' } },
    ]);
    for (const [idx, policy] of (['draft_only', 'manual_review'] as const).entries()) {
      const jobId = `policy-${policy}`;
      const shopId = `shop-${policy}`;
      const offerId = sources[idx]!;
      store.createJob({ job_id: jobId, source: 'integration', owner_id: 'owner', raw_prompt: policy, pipeline, publish_policy: policy });
      store.upsertSupplierShop({ shop_id: shopId, shop_url: `https://${shopId}.1688.com` });
      store.insertCandidateItem({ job_id: jobId, item_id: `${jobId}-item`, douyin_title: policy, douyin_price: 100, douyin_sales: 50, image_path: offerId });
      store.updateItemSourcing(`${jobId}-item`, shopId, 40, offerId);
      store.updateItemEnrichDecision(`${jobId}-item`, 'qualified', 0.6);
      store.updateJobStatus(jobId, 'running', { current_step: 2 });
      expect((await run(jobId)).status).toBe(policy === 'draft_only' ? 'done' : 'awaiting_publish_confirm');
    }
    expect(seenTargets).toEqual([undefined, 'off_shelf']);
  } finally { store.close(); }
});

it('selects 下架商品 radio when targetStatus is off_shelf', async () => {
  const radio = { isChecked: vi.fn().mockResolvedValue(true) };
  const label = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn(() => radio),
  };
  const group = {
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) })),
  };
  const getByText = vi.fn(() => ({}));
  const page = {
    getByText,
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => label }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;

  await expect(ensureMoveTargetOptionChecked(page, 'off_shelf', { timeout: 1_000 })).resolves.toBe(radio);
  expect(getByText).toHaveBeenCalledWith('下架商品', { exact: true });
  expect(label.click).not.toHaveBeenCalled();
});

it('runs M1 -> M3 -> M5a_Draft without M4_Enrich, ignoring margin while keeping shop deduplication', async () => {
  const store = new TaskStore(':memory:');
  try {
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M5a_Draft', params: { erp: 'doudian' } },
    ]);
    for (const jobId of ['direct-1', 'direct-2']) {
      store.createJob({ job_id: jobId, source: 'integration', owner_id: 'owner', raw_prompt: '跳过毛利', pipeline });
      store.insertCandidateItem({
        job_id: jobId, item_id: `${jobId}-item`, douyin_title: '低毛利测试款',
        douyin_price: 20, douyin_sales: 20, image_path: sources[0],
      });
      store.updateJobStatus(jobId, 'running', { current_step: 1 });
    }
    const copy = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ sourceIds, beforeSave }) => {
      beforeSave();
      return sourceIds.map(id => ({ source_id: id, status: 'draft', product_id: `draft-${id}` }));
    });
    const { run } = executor(store, copy);

    // M3_Sourcing (unitPrice=40 > douyin_price=20, negative margin)
    expect((await run('direct-1')).status).toBe('done');
    // Directly run M5a_Draft without M4_Enrich
    const firstDraft = await run('direct-1');
    expect(firstDraft.status).toBe('awaiting_publish_confirm');
    expect(firstDraft.draft_report).toMatchObject({ draft_success_count: 1, shop_count: 1 });
    expect(copy).toHaveBeenCalledTimes(1);

    // Second job hits the same supplier shop and is still deduplicated
    expect((await run('direct-2')).status).toBe('done');
    const secondDraft = await run('direct-2');
    expect(secondDraft.status).toBe('done');
    expect(secondDraft.summary.shop_count).toBe(0);
    expect(copy).toHaveBeenCalledTimes(1);
  } finally { store.close(); }
});

it('retries selecting the draft radio when an async template reset reverts the first click', async () => {
  let clicks = 0;
  let checked = false;
  let checksAfterFirstClick = 0;
  const radio = {
    isChecked: vi.fn(async () => {
      if (clicks === 1) {
        checksAfterFirstClick += 1;
        // Simulate template async response reverting selection during stability check.
        if (checksAfterFirstClick >= 2) checked = false;
      }
      return checked;
    }),
  };
  const label = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn(async () => { clicks += 1; checked = true; }),
    locator: vi.fn(() => radio),
  };
  const group = {
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) })),
  };
  const page = {
    getByText: vi.fn(() => ({})),
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => label }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;

  await expect(ensureDraftOptionChecked(page, { timeout: 1_000 })).resolves.toBe(radio);
  expect(clicks).toBe(2);

  const stuckRadio = { isChecked: vi.fn().mockResolvedValue(false) };
  const stuckLabel = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn(() => stuckRadio),
  };
  const stuckPage = {
    getByText: vi.fn(() => ({})),
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => stuckLabel }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;
  await expect(ensureDraftOptionChecked(stuckPage, { timeout: 1_000 })).rejects.toThrow('搬家配置未选中放至草稿箱');
});
