import { afterEach, expect, it, vi } from 'vitest';
import {
  checkCjdzCopyStatus,
  classifyDoudianAllProductsRow,
  ensureDraftOptionChecked,
  ensureMoveTargetOptionChecked,
  parseCopyLogRow,
  parsePreviewStatus,
} from '../../src/adapters/cjdz-copy.js';
import { normalizePipeline } from '../../src/domain/pipeline.js';
import { DeviceRunner } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import type { WebAutomationAdapter } from '../../src/runner/stage-adapters.js';
import { TaskStore } from '../../src/store/task-store.js';
import { runM5aDraft } from '../../src/runner/publish-stages.js';
import { copyMonitorDeadline, nextCopyCheck, type OfferCopyReceipt } from '../../src/domain/offer-copy.js';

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
  expect(parseCopyLogRow(row.replace('3857173155873423679', '').replace('复制成功', '复制失败'), '亿恩男装'))
    .toMatchObject({ status: 'failed', detail: '店长搬家复制失败' });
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
    const copied = await run();
    expect(copied.status).toBe('awaiting_publish_confirm');
    expect(copied.summary).toMatchObject({ erp_batches: [
      { operation: 'copy', shop_count: 2, item_count: 3, target_shop_id: target,
        before_submit_ms: expect.any(Number), after_submit_ms: expect.any(Number), total_ms: expect.any(Number) },
    ] });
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
    expect(done.summary).toMatchObject({ merged_verify_chunks: 1, erp_batches: [
      { operation: 'verify', shop_count: 2, item_count: 3, target_shop_id: target, total_ms: expect.any(Number) },
    ] });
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

it('retries selecting the draft radio when an async template reset reverts the first click and saves the template', async () => {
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
  const saveButton = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  };
  const group = {
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) })),
  };
  const waitForResponse = vi.fn(async (predicate: (res: unknown) => boolean) => {
    const res = {
      url: () => 'https://dywebs.cjdz.com/api/dc-template/add',
      request: () => ({ method: () => 'POST' }),
      ok: () => true,
      json: async () => ({ retCode: '0000', retData: 'tpl-1' }),
    };
    expect(predicate(res)).toBe(true);
    return res;
  });
  const page = {
    getByText: vi.fn(() => ({})),
    getByRole: vi.fn(() => ({ first: () => saveButton })),
    waitForResponse,
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => label }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;

  await expect(ensureDraftOptionChecked(page, { timeout: 1_000 })).resolves.toBe(radio);
  expect(clicks).toBe(2);
  expect(saveButton.click).toHaveBeenCalledOnce();
  expect(waitForResponse).toHaveBeenCalledOnce();
});

it('fails fast when saving move template fails or radio stays unchecked', async () => {
  const saveButton = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  };
  const group = {
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) })),
  };
  const failSavePage = {
    getByText: vi.fn(() => ({})),
    getByRole: vi.fn(() => ({ first: () => saveButton })),
    waitForResponse: vi.fn(async () => ({
      url: () => 'https://dywebs.cjdz.com/api/dc-template/add',
      request: () => ({ method: () => 'POST' }),
      ok: () => true,
      json: async () => ({ retCode: '9999', retMsg: '运费模板未设置' }),
    })),
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => ({
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        locator: () => ({ isChecked: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) }),
      }) }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;
  await expect(ensureDraftOptionChecked(failSavePage, { timeout: 1_000 })).rejects.toThrow('运费模板未设置');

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

it('uses throttled copy-log reload intervals and plain-language reconciliation guidance', async () => {
  const deadline = copyMonitorDeadline(0);
  expect(deadline).toBe(1_800_000);
  expect([0, 60_000, 300_000, 900_000, 1_799_000, deadline].map(now => nextCopyCheck(0, deadline, now)))
    .toEqual([10_000, 80_000, 330_000, 960_000, deadline, null]);
  await withMatchedShops(async ({ copy, run }) => {
    copy.mockImplementationOnce(async ({ beforeSave }) => {
      beforeSave();
      return [];
    });
    const res = await run();
    expect(res.status).toBe('awaiting_reconciliation');
    expect(res.error_msg).toContain('已提交复制到店长搬家');
    expect(res.error_msg).toContain('批量复制日志');
    expect(res.error_msg).not.toContain('["');
    expect(res.error_msg).not.toContain('商品级回执');
  });
});

it('parses skipped/failed preview counters and backfills shop_top_offers when top offer is skipped pre-submit', async () => {
  expect(parsePreviewStatus('商品列表 抓取成功：0 跳过复制：1 待复制商品已全部被跳过或抓取失败')).toEqual({
    successCount: 0, skipCount: 1, failCount: 0, allSkipped: true,
  });
  expect(parsePreviewStatus('抓取成功：2 跳过复制：1 抓取失败：1')).toEqual({
    successCount: 2, skipCount: 1, failCount: 1, allSkipped: false,
  });

  const store = new TaskStore(':memory:');
  try {
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'shop_top_offers', top_n: 1, draft_only: true } },
    ]);
    store.createJob({ job_id: 'backfill-job', source: 'integration', owner_id: 'owner', raw_prompt: '连衣裙', pipeline, publish_policy: 'draft_only' });
    store.upsertSupplierShop({ shop_id: supplier, shop_name: '示例女装厂', shop_url: `https://${supplier}.1688.com` });
    store.insertCandidateItem({
      job_id: 'backfill-job', item_id: 'bf-item', douyin_title: '针织连衣裙',
      douyin_price: 299, douyin_sales: 50, image_path: sources[0],
    });
    store.updateItemSourcing('bf-item', supplier, 90, sources[0]);
    store.updateItemEnrichDecision('bf-item', 'qualified', 0.65);
    store.updateJobStatus('backfill-job', 'running', { current_step: 2 });

    const seenBatches: string[][] = [];
    const web: WebAutomationAdapter = {
      search1688ByImage: vi.fn(),
      draftTopProducts: vi.fn(),
      publishDraftBatch: vi.fn(),
      verifyPublished: vi.fn(),
      matchedOfferTarget: () => target,
      list1688ShopTopOffers: vi.fn(async () => [sources[1], sources[2]]),
      draftMatchedOffers: vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ sourceIds, beforeSave }) => {
        seenBatches.push([...sourceIds]);
        if (sourceIds[0] === sources[1]) {
          // Pre-submit skip: do not call beforeSave.
          return [{ source_id: sources[1], status: 'failed' as const, detail: '店长搬家已跳过：商品已复制过' }];
        }
        beforeSave();
        return sourceIds.map(id => ({ source_id: id, status: 'draft' as const, product_id: `draft-${id}` }));
      }),
    };

    const result = await runM5aDraft(
      { job_id: 'backfill-job', step_index: 2, module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'shop_top_offers', top_n: 1, draft_only: true } },
      store,
      web,
    );
    expect(seenBatches).toEqual([[sources[1]], [sources[0]]]);
    expect(result.status).toBe('awaiting_publish_confirm');
    expect(result.draft_report).toMatchObject({
      draft_success_count: 1,
      draft_failed_count: 0,
      warnings: expect.arrayContaining([expect.stringContaining(sources[1])]),
    });
  } finally {
    store.close();
  }
});

it('isolates shop history per target shop, enforces cross-mode guardrails, and handles null template save responses', async () => {
  const store = new TaskStore(':memory:');
  try {
    const targetA = 'shop-a';
    const targetB = 'shop-b';
    store.upsertSupplierShop({ shop_id: supplier, shop_url: `https://${supplier}.1688.com` });

    // 1. Target A uses matched_offers on sources[0] and fails sources[1].
    const jobA1 = 'job_00000000-0000-4000-8000-000000000101';
    const jobA2 = 'job_00000000-0000-4000-8000-000000000102';
    const jobB1 = 'job_00000000-0000-4000-8000-000000000103';
    for (const [jobId, targetShopId] of [[jobA1, targetA], [jobA2, targetA], [jobB1, targetB]] as const) {
      store.createJob({
        job_id: jobId, source: 'integration', owner_id: 'owner', raw_prompt: '夹克',
        target_shop_id: targetShopId,
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: targetShopId } }],
      });
      store.updateJobStatus(jobId, 'running', { current_step: 0 });
    }

    store.beginMatchedDraft(jobA1, supplier, targetA, [sources[0], sources[1]], 'matched_offers');
    store.finishDraft(jobA1, supplier, {
      target_shop_id: targetA,
      draft_ids: ['d-a1'],
      items: [
        { source_id: sources[0], status: 'draft', product_id: 'd-a1' },
        { source_id: sources[1], status: 'failed', detail: '缺图' },
      ],
    }, 'matched_offers');
    store.createPublishBatch({
      batch_id: 'batch-a1', job_id: jobA1, supplier_shop_id: supplier,
      draft_success_count: 1, draft_failed_count: 1,
      report_json: {
        erp: 'doudian',
        target_shop_id: targetA,
        draft_ids: ['d-a1'],
        items: [
          { source_id: sources[0], status: 'draft', product_id: 'd-a1' },
          { source_id: sources[1], status: 'failed', detail: '缺图' },
        ],
      },
    });
    store.updateJobStatus(jobA1, 'awaiting_publish_confirm', { current_step: 1 });
    expect(store.resolveDraftApproval(jobA1, ['batch-a1'], 'owner', true, [{ batch_id: 'batch-a1', target_shop_id: targetA, draft_ids: ['d-a1'] }])).toBe(true);
    store.updatePublishBatchStatus('batch-a1', 'published');

    // Same supplier, previously failed offer sources[1] IS allowed on targetA in matched_offers while sources[0] is blocked.
    expect(store.isShopAlreadyPublishedOrDrafted(supplier, targetA, 'matched_offers')).toBe(false);
    expect(store.isOfferCopyBlocked(targetA, sources[0])).toBe(true);
    expect(store.isOfferCopyBlocked(targetA, sources[1])).toBe(false);
    // shop_top_offers IS blocked on targetA because supplier already has history on targetA.
    expect(store.isShopAlreadyPublishedOrDrafted(supplier, targetA, 'shop_top_offers')).toBe(true);
    // TargetB is completely unaffected by targetA!
    expect(store.isShopAlreadyPublishedOrDrafted(supplier, targetB, 'matched_offers')).toBe(false);
    expect(store.isShopAlreadyPublishedOrDrafted(supplier, targetB, 'shop_top_offers')).toBe(false);
    expect(store.isOfferCopyBlocked(targetB, sources[0])).toBe(false);

    // Second matched_offers draft on targetA must NOT downgrade 'published' status in shop_supplier_history!
    store.beginMatchedDraft(jobA2, supplier, targetA, [sources[1]], 'matched_offers');
    store.finishDraft(jobA2, supplier, {
      target_shop_id: targetA,
      draft_ids: ['d-a2'],
      items: [{ source_id: sources[1], status: 'draft', product_id: 'd-a2' }],
    }, 'matched_offers');
    store.beginMatchedDraft(jobB1, supplier, targetB, [sources[0]], 'shop_top_offers');
    store.finishDraft(jobB1, supplier, {
      target_shop_id: targetB,
      draft_ids: ['d-b1'],
      items: [{ source_id: sources[0], status: 'draft', product_id: 'd-b1' }],
    }, 'shop_top_offers');
    // shop_top_offers on targetB now blocks future matched_offers on targetB (cross-mode conservative guard).
    expect(store.isShopAlreadyPublishedOrDrafted(supplier, targetB, 'matched_offers')).toBe(true);

    // 2. Manual off_shelf reconciliation promotes to publishable draft for manual_review/auto, NOT draft_only.
    store.upsertSupplierShop({ shop_id: 'sup-rec', shop_url: 'https://sup-rec.1688.com' });
    for (const [id, policy, offerId] of [
      ['job-rec-manual', 'manual_review', '1098765432101'],
      ['job-rec-draftonly', 'draft_only', '1098765432102'],
    ] as const) {
      store.createJob({
        job_id: id, source: 'integration', owner_id: 'owner', raw_prompt: '夹克', target_shop_id: targetB,
        publish_policy: policy,
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: targetB } }],
      });
      store.updateJobStatus(id, 'running', { current_step: 0 });
      store.beginMatchedDraft(id, 'sup-rec', targetB, [offerId], 'matched_offers');
      store.updateJobStatus(id, 'awaiting_reconciliation', { current_step: 0 });
      expect(store.reconcileMatchedDraftReceipt(id, 'sup-rec', targetB, [
        { source_id: offerId, status: 'off_shelf', product_id: `dy-${id}` },
      ])).toBe(true);
      const attempt = store.draftAttempt(id, 'sup-rec');
      const parsed = JSON.parse(String(attempt?.receipt)) as { draft_ids: string[]; items: Array<{ actual_location?: string; status: string }> };
      if (policy === 'manual_review') {
        expect(parsed.draft_ids).toEqual([`dy-${id}`]);
        expect(parsed.items[0]).toMatchObject({ status: 'draft', actual_location: 'off_shelf' });
      } else {
        expect(parsed.draft_ids).toEqual([]);
        expect(parsed.items[0]).toMatchObject({ status: 'off_shelf', actual_location: 'off_shelf' });
      }
    }
  } finally {
    store.close();
  }
});

it('rejects null JSON body from /dc-template/add during ensureMoveTargetOptionChecked', async () => {
  let checked = false;
  const radio = { isChecked: vi.fn(async () => checked) };
  const label = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn(async () => { checked = true; }),
    locator: vi.fn(() => radio),
  };
  const group = {
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) })),
  };
  const saveButton = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  };
  const page = {
    getByText: vi.fn(() => ({})),
    getByRole: vi.fn(() => ({ first: () => saveButton })),
    waitForResponse: vi.fn(async () => ({ ok: () => true, json: async () => null })),
    locator: vi.fn((selector: string) => selector === 'label'
      ? { filter: () => label }
      : { filter: () => ({ first: () => group }) }),
  } as unknown as import('playwright').Page;

  await expect(ensureMoveTargetOptionChecked(page, 'off_shelf', { timeout: 1_000 })).rejects.toThrow('保存搬家配置');
});

it('classifies Doudian all-products rows and copy log audit states accurately', () => {
  expect(classifyDoudianAllProductsRow('商品标题\n3857173155873423679\n审核驳回\n驳回原因：类目资质不符')).toEqual({
    status: 'audit_rejected',
    detail: '抖店「全部商品」显示审核驳回（驳回原因：类目资质不符）',
  });
  expect(classifyDoudianAllProductsRow('商品标题\n3857173155873423679\n审核中')).toEqual({
    status: 'under_review',
    detail: '抖店「全部商品」显示审核中',
  });
  // Action button text "上架" on an off-shelf row must not be misclassified as online.
  expect(classifyDoudianAllProductsRow('商品标题 3857173155873423679 已下架 上架 编辑')).toEqual({
    status: 'off_shelf',
  });
  expect(classifyDoudianAllProductsRow('商品标题 3857173155873423679 售卖中 下架')).toMatchObject({
    status: 'online',
  });
  expect(classifyDoudianAllProductsRow('商品标题 3857173155873423679 草稿 删除')).toEqual({
    status: 'draft',
  });
  expect(classifyDoudianAllProductsRow('商品标题 3857173155873423679 待商家调整')).toMatchObject({
    status: 'unverified',
  });

  const baseRow = ['20261201_1', '上家ID：1016023091513', '店铺：亿恩男装', '2026-12-01 23:27:48',
    '3857173155873423679', '审核驳回', '复制成功'].join('\n');
  expect(parseCopyLogRow(baseRow, '亿恩男装')).toMatchObject({
    sourceId: sources[0], status: 'audit_rejected', productId: '3857173155873423679',
  });
  expect(parseCopyLogRow(baseRow.replace('审核驳回', '审核中'), '亿恩男装')).toMatchObject({
    sourceId: sources[0], status: 'under_review', productId: '3857173155873423679',
  });
});

it('resolves missing primary-list items from Doudian all-products via checkCjdzCopyStatus without false online triggers', async () => {
  const rowTexts = [
    ['20261201_1', `上家ID：${sources[0]}`, '店铺：测试店铺', '2026-12-01 23:27:48', '3810000000001', '已下架', '复制成功'].join('\n'),
    ['20261201_2', `上家ID：${sources[1]}`, '店铺：测试店铺', '2026-12-01 23:28:10', '3810000000002', '已下架', '复制成功'].join('\n'),
    ['20261201_3', `上家ID：${sources[2]}`, '店铺：测试店铺', '2026-12-01 23:29:00', '3810000000003', '已下架', '复制成功'].join('\n'),
  ];
  const waitFor = vi.fn().mockResolvedValue(undefined);
  const logPage = {
    bringToFront: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn(() => ({
      filter: () => ({
        first: () => ({ or: () => ({ first: () => ({ waitFor }) }) }),
        allInnerTexts: vi.fn().mockResolvedValue(rowTexts),
      }),
    })),
    getByText: vi.fn(() => ({ first: () => ({}) })),
  } as unknown as import('playwright').Page;

  const verifyDrafts = vi.fn(async () => ['3810000000001']);
  const inspectProducts = vi.fn(async (ids: string[]) => {
    expect(ids).toEqual(['3810000000002', '3810000000003']);
    return [
      { productId: '3810000000002', status: 'audit_rejected' as const, detail: '抖店「全部商品」显示审核驳回' },
      { productId: '3810000000003', status: 'under_review' as const, detail: '抖店「全部商品」显示审核中' },
    ];
  });

  const receipts = await checkCjdzCopyStatus({
    page: logPage,
    items: sources.map(sourceId => ({ sourceId })),
    targetShopName: '测试店铺',
    targetStatus: 'off_shelf',
    verifyShop: vi.fn().mockResolvedValue(undefined),
    verifyDrafts,
    inspectProducts,
  });
  expect(receipts).toEqual([
    expect.objectContaining({ source_id: sources[0], status: 'draft', product_id: '3810000000001', actual_location: 'off_shelf' }),
    expect.objectContaining({ source_id: sources[1], status: 'audit_rejected', product_id: '3810000000002', actual_location: 'all_products' }),
    expect.objectContaining({ source_id: sources[2], status: 'under_review', product_id: '3810000000003', actual_location: 'all_products' }),
  ]);

  rowTexts[0] = rowTexts[0].replace('复制成功', '复制中');
  const pending = await checkCjdzCopyStatus({
    page: logPage,
    items: sources.map(sourceId => ({ sourceId })),
    targetShopName: '测试店铺',
    targetStatus: 'off_shelf',
    baseline: [parseCopyLogRow(rowTexts[1], '测试店铺')!.key],
    includeUnverifiedFallback: true,
    verifyShop: vi.fn(),
    verifyDrafts: vi.fn(async () => []),
  });
  expect(pending[0]).toMatchObject({ status: 'unverified', copying: true });
  expect(pending[1]).toMatchObject({ status: 'unverified', copying: false });

  await expect(checkCjdzCopyStatus({
    page: logPage,
    items: [{ sourceId: sources[1] }],
    targetShopName: '测试店铺',
    targetStatus: 'off_shelf',
    verifyShop: vi.fn().mockResolvedValue(undefined),
    verifyDrafts: vi.fn(async () => []),
    inspectProducts: vi.fn(async () => [{ productId: '3810000000002', status: 'online' as const }]),
  })).rejects.toThrow('已被直接上架');
});

it('handles audit_rejected, under_review, draft_only unverified, read-only refresh, and manual finalization cleanly', async () => {
  const store = new TaskStore(':memory:');
  try {
    // 1. audit_rejected and under_review do not pause in awaiting_reconciliation and stay excluded from M5b draft_ids.
    seed(store, 'audit-job', sources);
    const copyAudit = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave }) => {
      beforeSave();
      return [
        { source_id: sources[0], status: 'draft', product_id: 'dy-ok-1', actual_location: 'off_shelf' },
        { source_id: sources[1], status: 'audit_rejected', product_id: 'dy-rej-2', detail: '抖店「全部商品」显示审核驳回', actual_location: 'all_products' },
        { source_id: sources[2], status: 'under_review', product_id: 'dy-rev-3', detail: '抖店「全部商品」显示审核中', actual_location: 'all_products' },
      ];
    });
    const checkStatus = vi.fn<NonNullable<WebAutomationAdapter['checkMatchedOffersStatus']>>();
    const auditRunner = new DeviceRunner(store, createPipelineStageExecutor({
      store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web: {
        async search1688ByImage({ localImagePath }) {
          return [{ shopName: supplier, shopUrl: `https://${supplier}.1688.com`, supportsDropshipping: true,
            repeatBuyerRate: null, ratingScore: null, unitPrice: 40, offerId: localImagePath }];
        },
        matchedOfferTarget: () => target, draftMatchedOffers: copyAudit, checkMatchedOffersStatus: checkStatus,
        draftTopProducts: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch: vi.fn(),
      },
    }));
    await auditRunner.submitStage(store.currentStage(store.getJob('audit-job')!)!);
    await auditRunner.submitStage(store.currentStage(store.getJob('audit-job')!)!);
    const auditRes = await auditRunner.submitStage(store.currentStage(store.getJob('audit-job')!)!);
    expect(auditRes.status).toBe('awaiting_publish_confirm');
    expect(auditRes.draft_report).toMatchObject({
      draft_success_count: 1,
      copy_audit_rejected_count: 1,
      copy_under_review_count: 1,
      copy_unverified_count: 0,
      copy_failed_count: 0,
    });
    expect(store.getBatchDraft(store.listJobPublishBatches('audit-job')[0]!)?.draftIds).toEqual(['dy-ok-1']);
    expect(store.isOfferCopyBlocked(target, sources[1])).toBe(true);
    expect(store.isOfferCopyBlocked(target, sources[2])).toBe(true);

    const draftOnlyPipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} },
      { module: 'M4_Enrich', params: { max_shops: 1 } }, { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: target } },
    ]);
    store.createJob({
      job_id: 'draft-only-unverified', source: 'dashboard', owner_id: 'owner', raw_prompt: '仅保留草稿',
      publish_policy: 'draft_only', target_shop_id: target, pipeline: draftOnlyPipeline,
    });
    const offerUnverified = '1077777777701';
    store.insertCandidateItem({
      job_id: 'draft-only-unverified', item_id: 'do-item-1', douyin_title: offerUnverified,
      douyin_price: 100, douyin_sales: 20, image_path: offerUnverified,
    });
    store.upsertSupplierShop({ shop_id: 'sup-do', shop_url: 'https://sup-do.1688.com' });
    store.updateItemSourcing('do-item-1', 'sup-do', 40, offerUnverified);
    store.updateItemEnrichDecision('do-item-1', 'qualified', 0.6);
    store.updateJobStatus('draft-only-unverified', 'running', { current_step: 3 });

    const copyIncompleteOnce = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave }) => {
      beforeSave();
      return [];
    });
    const doRunner = new DeviceRunner(store, createPipelineStageExecutor({
      store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web: {
        matchedOfferTarget: () => target,
        draftMatchedOffers: copyIncompleteOnce,
        checkMatchedOffersStatus: vi.fn<NonNullable<WebAutomationAdapter['checkMatchedOffersStatus']>>(async ({ items }) => items.map(item => ({
          source_id: item.sourceId,
          status: 'draft' as const,
          product_id: 'dy-do-cleared-1',
          actual_location: 'draft' as const,
        }))),
        search1688ByImage: vi.fn(),
        draftTopProducts: vi.fn(),
        verifyPublished: vi.fn(),
        publishDraftBatch: vi.fn(),
      },
    }));
    const doRes = await doRunner.submitStage(store.currentStage(store.getJob('draft-only-unverified')!)!);
    expect(doRes.status).toBe('awaiting_reconciliation');
    expect(store.getJob('draft-only-unverified')?.copy_monitoring).toBe(true);
    expect(store.isOfferCopyBlocked(target, offerUnverified)).toBe(true);

    const next = store.copyMonitor('draft-only-unverified')!.next!;
    store.enqueueDueCopyChecks(next - 1);
    expect(store.getJob('draft-only-unverified')?.status).toBe('awaiting_reconciliation');
    store.enqueueDueCopyChecks(next);
    store.enqueueDueCopyChecks(next);
    const doRefreshed = await doRunner.submitStage(store.currentStage(store.getJob('draft-only-unverified')!)!);
    expect(doRefreshed.status).toBe('done');
    expect(store.copyMonitor('draft-only-unverified')).toBeUndefined();
    expect(doRefreshed.draft_report).toMatchObject({ copy_unverified_count: 0, draft_success_count: 1 });
    expect(copyIncompleteOnce).toHaveBeenCalledTimes(1);

    // 3. manual_review awaiting_reconciliation can either finalize_draft_report directly or refresh read-only.
    store.createJob({
      job_id: 'finalize-job', source: 'dashboard', owner_id: 'owner', raw_prompt: '直接生成报告',
      publish_policy: 'manual_review', target_shop_id: target, pipeline: draftOnlyPipeline,
    });
    const offerFin = '1077777777702';
    store.insertCandidateItem({
      job_id: 'finalize-job', item_id: 'fin-item-1', douyin_title: offerFin,
      douyin_price: 120, douyin_sales: 15, image_path: offerFin,
    });
    store.upsertSupplierShop({ shop_id: 'sup-fin', shop_url: 'https://sup-fin.1688.com' });
    store.updateItemSourcing('fin-item-1', 'sup-fin', 45, offerFin);
    store.updateItemEnrichDecision('fin-item-1', 'qualified', 0.62);
    store.updateJobStatus('finalize-job', 'running', { current_step: 3 });

    const copyThrow = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave }) => {
      beforeSave();
      throw new Error('网络超时');
    });
    const finRunner = new DeviceRunner(store, createPipelineStageExecutor({
      store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web: {
        matchedOfferTarget: () => target,
        draftMatchedOffers: copyThrow,
        checkMatchedOffersStatus: vi.fn<NonNullable<WebAutomationAdapter['checkMatchedOffersStatus']>>(async ({ items }) => items.map(item => ({
          source_id: item.sourceId,
          status: 'draft' as const,
          product_id: 'dy-fin-approved-1',
          actual_location: 'off_shelf' as const,
        }))),
        search1688ByImage: vi.fn(),
        draftTopProducts: vi.fn(),
        verifyPublished: vi.fn(),
        publishDraftBatch: vi.fn(),
      },
    }));
    expect((await finRunner.submitStage(store.currentStage(store.getJob('finalize-job')!)!)).status).toBe('awaiting_reconciliation');
    const deadline = store.copyMonitor('finalize-job')!.deadline;
    store.enqueueDueCopyChecks(deadline);
    expect(store.copyMonitor('finalize-job')?.next).toBeNull();
    expect(store.getJob('finalize-job')?.copy_monitoring).toBe(false);
    expect(store.applyJobAction(store.getJob('finalize-job')!, 'refresh_draft_receipts', {
      review_id: store.latestLogId('finalize-job'),
    }, false)).toBe(true);
    expect(store.copyMonitor('finalize-job')?.next).toBeGreaterThan(Date.now());
    expect((await finRunner.submitStage(store.currentStage(store.getJob('finalize-job')!)!)).status).toBe('awaiting_publish_confirm');
    expect(copyThrow).toHaveBeenCalledTimes(1);
    store.createJob({
      job_id: 'report-job', source: 'dashboard', owner_id: 'owner', raw_prompt: '生成报告',
      publish_policy: 'manual_review', target_shop_id: target, pipeline: draftOnlyPipeline,
    });
    const reportOffer = '1077777777703';
    store.insertCandidateItem({
      job_id: 'report-job', item_id: 'report-item', douyin_title: reportOffer,
      douyin_price: 120, douyin_sales: 15, image_path: reportOffer,
    });
    store.upsertSupplierShop({ shop_id: 'sup-report', shop_url: 'https://sup-report.1688.com' });
    store.updateItemSourcing('report-item', 'sup-report', 45, reportOffer);
    store.updateItemEnrichDecision('report-item', 'qualified', 0.62);
    store.updateJobStatus('report-job', 'running', { current_step: 3 });
    expect((await finRunner.submitStage(store.currentStage(store.getJob('report-job')!)!)).status).toBe('awaiting_reconciliation');
    expect(store.applyJobAction(store.getJob('report-job')!, 'finalize_draft_report', {
      review_id: store.latestLogId('report-job'),
    }, false)).toBe(true);
    const finalizedJob = store.getJob('report-job')!;
    expect(finalizedJob.status).toBe('done');
    expect(finalizedJob.current_step).toBe(4);
    expect(store.isOfferCopyBlocked(target, reportOffer)).toBe(true);
    expect(store.describeJob('report-job')?.draft_report).toMatchObject({ copy_unverified_count: 1, draft_success_count: 0 });

    // Even after finalizing to done, user can refresh read-only and transition newly available items to approval.
    expect(store.applyJobAction(store.getJob('report-job')!, 'refresh_draft_receipts', {
      review_id: store.latestLogId('report-job'),
    }, false)).toBe(true);
    const refreshedFromDone = await finRunner.submitStage(store.currentStage(store.getJob('report-job')!)!);
    expect(refreshedFromDone.status).toBe('awaiting_publish_confirm');
    expect(refreshedFromDone.draft_report).toMatchObject({ copy_unverified_count: 0, draft_success_count: 1 });
    expect(copyThrow).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});
