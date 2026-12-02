import { expect, it, vi } from 'vitest';
import { parseCopyLogRow } from '../src/adapters/cjdz-copy.js';
import { normalizePipeline } from '../src/domain/pipeline.js';
import { buildDraftReportCard } from '../src/feishu/card-builder.js';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import type { WebAutomationAdapter } from '../src/runner/stage-adapters.js';
import { TaskStore } from '../src/store/task-store.js';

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
    const card = buildDraftReportCard(store.getJob('first')!, result.draft_report!);
    expect(JSON.stringify(card)).toContain('复制失败 2 款');
    expect(card.elements.some(element => element.tag === 'action')).toBe(false);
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
