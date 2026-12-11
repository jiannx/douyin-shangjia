import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/store/task-store.js';
import { initializeSchema } from '../../src/store/initialize-schema.js';
import { readFileSync } from 'node:fs';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { normalizePipeline } from '../../src/domain/pipeline.js';

describe('TaskStore (SQLite WAL)', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  function seedSourcingItems(...ids: string[]) {
    store.createJob({ job_id: 'source', owner_id: 'test', raw_prompt: '',
      pipeline: [{ module: 'M3_Sourcing', params: {} }] });
    for (const id of ids) store.insertCandidateItem({
      job_id: 'source', item_id: id, douyin_title: id, douyin_sales: 10, douyin_price: 30, image_path: id,
    });
  }

  const supplier = { shop_id: 'source-shop', shop_url: 'https://source-shop.1688.com' };

  it('backfills legacy matches and leaves unrelated rows pending on migration', () => {
    seedSourcingItems('matched', 'unknown');
    store.upsertSupplierShop(supplier);
    store.updateItemSourcing('matched', supplier.shop_id, 15);
    store['db'].exec('ALTER TABLE candidate_items DROP COLUMN sourcing_status');
    const schema = readFileSync('schema.sql', 'utf8');
    initializeSchema(store['db'], schema);
    expect(store.listJobItems('source').map(row => row.sourcing_status)).toEqual(['matched', 'pending']);
    store.recordItemSourcingResult('unknown', { status: 'no_supplier' });
    initializeSchema(store['db'], schema);
    expect(store.listJobItems('source').map(row => row.sourcing_status)).toEqual(['matched', 'no_supplier']);
  });

  it('commits matches atomically and preserves them on transient failures', () => {
    seedSourcingItems('one');
    const match = { status: 'matched', shop: supplier, price: 15, offerId: '123456' } as const;
    store['db'].exec(`CREATE TRIGGER reject_sourcing BEFORE UPDATE ON candidate_items
      BEGIN SELECT RAISE(ABORT, 'test sourcing write failure'); END`);
    expect(() => store.recordItemSourcingResult('one', match)).toThrow('test sourcing write failure');
    expect(store.getSupplierShop(supplier.shop_id)).toBeNull();
    expect(store.listJobItems('source')[0].sourcing_status).toBe('pending');
    store['db'].exec('DROP TRIGGER reject_sourcing');
    store.recordItemSourcingResult('one', match);
    store.recordItemSourcingResult('one', { status: 'failed', error: 'network' });
    expect(store.getSupplierShop(supplier.shop_id)).toMatchObject(supplier);
    expect(store.listJobItems('source')[0]).toMatchObject({ sourcing_status: 'matched', error_msg: null,
      supplier_shop_id: supplier.shop_id, source_1688_price: 15, source_1688_offer_id: '123456' });
  });

  it('persists sourcing pools and atomically applies a promoted supplier with the M4 decision', () => {
    seedSourcingItems('pool-item');
    const pool = [{ shopId: 'promoted-shop', shopName: '替代店', shopUrl: 'https://promoted-shop.1688.com',
      supportsDropshipping: true, repeatBuyerRate: .4, ratingScore: 4, unitPrice: 12, offerId: '123456' }];
    store.recordItemSourcingResult('pool-item', { status: 'matched', shop: supplier, price: 25, offerId: '123457', candidates: pool });
    expect(JSON.parse(store.listJobItems('source')[0]!.sourcing_candidates_json!)).toEqual(pool);
    store.applyEnrichDecisions([{ item_id: 'pool-item', decision: 'qualified', estimated_margin: .6,
      selected_supplier: { shop: { shop_id: 'promoted-shop', shop_name: '替代店', shop_url: 'https://promoted-shop.1688.com',
        supports_dropshipping: true, last_job_id: 'source' }, price: 12, offer_id: '123456' } }]);
    expect(store.getSupplierShop('promoted-shop')).toMatchObject({ shop_name: '替代店', last_job_id: 'source' });
    expect(store.listJobItems('source')[0]).toMatchObject({ supplier_shop_id: 'promoted-shop', source_1688_offer_id: '123456',
      source_1688_price: 12, sourcing_status: 'matched', filter_decision: 'qualified', estimated_margin: .6 });
  });

  it('retries pending and failed sourcing without visiting matches or confirmed misses', async () => {
    seedSourcingItems('matched', 'empty', 'failed', 'pending');
    store.recordItemSourcingResult('matched', { status: 'matched', shop: supplier, price: 15 });
    store.recordItemSourcingResult('empty', { status: 'no_supplier' });
    store.recordItemSourcingResult('failed', { status: 'failed', error: 'network' });
    const search1688ByImage = vi.fn(async () => []);
    const run = createPipelineStageExecutor({ store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web: { search1688ByImage, draftTopProducts: vi.fn(), publishDraftBatch: vi.fn(), verifyPublished: vi.fn() },
    });
    expect(await run({ job_id: 'source', step_index: 0, module: 'M3_Sourcing', params: {} }))
      .toMatchObject({ status: 'done', summary: { sourced_count: 1, tail_count: 2 } });
    expect(search1688ByImage.mock.calls).toMatchObject([[{ itemId: 'failed' }], [{ itemId: 'pending' }]]);
    expect(store.listJobItems('source').map(row => row.sourcing_status))
      .toEqual(['matched', 'no_supplier', 'no_supplier', 'no_supplier']);
  });

  it('批量填充保留已有错误信息，新错误覆盖，并在后续行失败时整体回滚', () => {
    const jobId = 'job_enrich';
    store.createJob({ job_id: jobId, source: 'integration', owner_id: 'test', raw_prompt: 'test',
      pipeline: [{ module: 'M4_Enrich', params: {} }] });
    for (const itemId of ['a', 'b']) {
      store.insertCandidateItem({
        item_id: itemId, job_id: jobId, douyin_title: itemId, douyin_price: 100, douyin_sales: 50, image_path: '/tmp/item.png',
      });
      store.updateItemEnrichDecision(itemId, 'failed', null, '原有错误');
    }
    store.applyEnrichDecisions([
      { item_id: 'a', decision: 'qualified', estimated_margin: 0.5 },
      { item_id: 'b', decision: 'rejected_margin', estimated_margin: 0.2, reason: '毛利不足' },
    ]);
    expect(store.listJobItems(jobId)).toMatchObject([
      { item_id: 'a', filter_decision: 'qualified', estimated_margin: 0.5, error_msg: '原有错误' },
      { item_id: 'b', filter_decision: 'rejected_margin', estimated_margin: 0.2, error_msg: '毛利不足' },
    ]);
    const before = store.listJobItems(jobId);
    store['db'].exec(`
      CREATE TRIGGER reject_enrich_test BEFORE UPDATE ON candidate_items
      WHEN NEW.item_id = 'b' BEGIN SELECT RAISE(ABORT, 'test write failure'); END;
    `);
    expect(() => store.applyEnrichDecisions([
      { item_id: 'a', decision: 'failed', estimated_margin: null },
      { item_id: 'b', decision: 'failed', estimated_margin: null },
    ])).toThrow('test write failure');
    expect(store.listJobItems(jobId)).toEqual(before);
  });

  it('atomically appends stages to a completed Job and queues behind an occupied device', () => {
    const prefix = normalizePipeline([{ module: 'M1_Discover', params: { keyword: '衬衫', limit: 2 } }]);
    store.createJob({ job_id: 'completed', owner_id: 'test', raw_prompt: '衬衫', pipeline: prefix });
    store.insertCandidateItem({ job_id: 'completed', item_id: 'candidate', douyin_title: '商品', douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
    store.updateJobStatus('completed', 'done', { current_step: 1 });
    store.createJob({ job_id: 'occupier', owner_id: 'test', raw_prompt: '占用 Chrome', pipeline: [
      { module: 'M3_Sourcing', params: {} },
    ] });
    store.updateJobStatus('occupier', 'running');

    const result = store.continueCompletedJob('completed', [{ module: 'M3_Sourcing', params: {} }], undefined, true);
    expect(result).toMatchObject({ status: 'updated', job: { status: 'queued', current_step: 1 } });
    expect(result.status === 'updated' && result.job.pipeline.slice(0, 1)).toEqual(prefix);
    expect(store.listRecoverableStages(true)).not.toContainEqual({ job_id: 'completed', module: 'M3_Sourcing', step_index: 1 });
    store.updateJobStatus('occupier', 'done');
    expect(store.listRecoverableStages(true)).toContainEqual({ job_id: 'completed', module: 'M3_Sourcing', step_index: 1 });
    expect(store.describeJob('completed')?.steps.at(-1)).toMatchObject({
      step_index: 1, module_name: 'M3_Sourcing', status: 'resumed', summary_json: JSON.stringify({ message: '已追加后续阶段并继续执行' }),
    });
  });

  it('rejects continuation for non-completed Jobs, empty items, and unqualified draft input', () => {
    const pipeline = [{ module: 'M1_Discover' as const, params: {} }];
    store.createJob({ job_id: 'not_done', owner_id: 'test', raw_prompt: '', pipeline });
    expect(store.continueCompletedJob('not_done', [{ module: 'M3_Sourcing', params: {} }], undefined, true).status).toBe('conflict');
    store.createJob({ job_id: 'empty', owner_id: 'test', raw_prompt: '', pipeline });
    store.updateJobStatus('empty', 'done', { current_step: 1 });
    expect(store.continueCompletedJob('empty', [{ module: 'M3_Sourcing', params: {} }], undefined, true).status).toBe('conflict');

    const enriched = [
      { module: 'M1_Discover' as const, params: {} }, { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
    ];
    store.createJob({ job_id: 'unqualified', owner_id: 'test', raw_prompt: '', pipeline: enriched });
    store.insertCandidateItem({ job_id: 'unqualified', item_id: 'rejected', douyin_title: '商品', douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
    store.updateItemEnrichDecision('rejected', 'rejected_margin', 0.1);
    store.updateJobStatus('unqualified', 'done', { current_step: enriched.length });
    const rejected = store.continueCompletedJob('unqualified', [{ module: 'M5a_Draft', params: { erp: 'doudian' } }], 'draft_only', true);
    expect(rejected).toMatchObject({ status: 'conflict', reason: expect.stringContaining('没有毛利达标商品') });

    const longer = normalizePipeline([
      { module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} },
    ]);
    store.createJob({ job_id: 'early_stop', owner_id: 'test', raw_prompt: '', pipeline: longer });
    store.insertCandidateItem({ job_id: 'early_stop', item_id: 'early_item', douyin_title: '商品', douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
    store.updateJobStatus('early_stop', 'done', { current_step: 1 });
    expect(store.continueCompletedJob('early_stop', [{ module: 'M4_Enrich', params: {} }], undefined, true).status).toBe('conflict');
  });

  it('allows M5a continuation from a completed M1+M3+M4 Job with qualified items', () => {
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }, { module: 'M4_Enrich', params: {} },
    ]);
    store.createJob({ job_id: 'qualified', owner_id: 'test', raw_prompt: '', pipeline });
    store.insertCandidateItem({ job_id: 'qualified', item_id: 'good', douyin_title: '达标商品', douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
    store.updateItemEnrichDecision('good', 'qualified', 0.4);
    store.updateJobStatus('qualified', 'done', { current_step: pipeline.length });
    expect(store.continueCompletedJob('qualified', [{ module: 'M5a_Draft', params: { erp: 'doudian' } }], 'draft_only', true))
      .toMatchObject({ status: 'updated', job: { status: 'running', current_step: 3, publish_policy: 'draft_only' } });
  });

  it('accepts a partial M1 selection atomically and does not retry discovery after downstream failure', () => {
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '夹克', limit: 3 } },
      { module: 'M3_Sourcing', params: {} },
    ]);
    store.createJob({ job_id: 'partial', owner_id: 'test', raw_prompt: '夹克', pipeline });
    store.insertCandidateItem({ job_id: 'partial', item_id: 'partial-item', douyin_title: '已选夹克',
      douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
    store.appendStepLog({ job_id: 'partial', step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { target_count: 3, discovered_count: 1, stop_reason: 'time_limit_reached' } });
    store.updateJobStatus('partial', 'failed', { error_msg: '抖音选品超时' });
    const reviewId = store.currentFailureId(store.getJob('partial')!)!;

    expect(store.applyJobAction(store.getJob('partial')!, 'proceed_partial_discovery', { review_id: reviewId }, false)).toBe(true);
    expect(store.getJob('partial')).toMatchObject({ current_step: 1, status: 'running', error_msg: null });
    expect(store.describeJob('partial')?.steps.at(-1)).toMatchObject({
      step_index: 0, module_name: 'M1_Discover', status: 'done',
      summary_json: JSON.stringify({ keyword: '夹克', target_count: 3, discovered_count: 1,
        stop_reason: 'time_limit_reached', accepted_partial: true, message: '人工确认按现有 1 款候选商品继续。' }),
    });
    const m3Failure = store.appendStepLog({ job_id: 'partial', step_index: 1, module_name: 'M3_Sourcing', status: 'failed' });
    store.updateJobStatus('partial', 'failed', { error_msg: '1688 error' });
    expect(store.currentFailureId(store.getJob('partial')!)).toBe(m3Failure);
    expect(store.applyJobAction(store.getJob('partial')!, 'retry_failed', { review_id: m3Failure }, false)).toBe(true);
    expect(store.getJob('partial')).toMatchObject({ current_step: 1, status: 'running' });
    expect(store.describeJob('partial')?.steps.at(-1)).toMatchObject({ step_index: 1, module_name: 'M3_Sourcing' });
  });

  it('finishes a one-stage partial discovery for later continuation and rejects empty partial approval', () => {
    store.createJob({ job_id: 'partial_only', owner_id: 'test', raw_prompt: '衬衫', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '衬衫', limit: 2 } },
    ]) });
    store.insertCandidateItem({ job_id: 'partial_only', item_id: 'partial-only-item', douyin_title: '已选衬衫',
      douyin_price: 80, douyin_sales: 12, image_path: 'item.png' });
    store.appendStepLog({ job_id: 'partial_only', step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { target_count: 2, discovered_count: 1 } });
    store.updateJobStatus('partial_only', 'failed');
    const reviewId = store.currentFailureId(store.getJob('partial_only')!)!;
    expect(store.applyJobAction(store.getJob('partial_only')!, 'proceed_partial_discovery', { review_id: reviewId }, false)).toBe(true);
    expect(store.getJob('partial_only')).toMatchObject({ status: 'done', current_step: 1, error_msg: null });
    expect(store.latestDiscoverySummary('partial_only')).toMatchObject({ accepted_partial: true, discovered_count: 1 });
    expect(store.continueCompletedJob('partial_only', [{ module: 'M3_Sourcing', params: {} }], undefined, true).status).toBe('updated');

    store.createJob({ job_id: 'partial_empty', owner_id: 'test', raw_prompt: '夹克', pipeline: [
      { module: 'M1_Discover', params: { keyword: '夹克', limit: 2 } },
    ] });
    store.appendStepLog({ job_id: 'partial_empty', step_index: 0, module_name: 'M1_Discover', status: 'failed' });
    store.updateJobStatus('partial_empty', 'failed');
    const emptyReview = store.currentFailureId(store.getJob('partial_empty')!)!;
    expect(store.applyJobAction(store.getJob('partial_empty')!, 'proceed_partial_discovery', { review_id: emptyReview }, false)).toBe(false);
    expect(store.getJob('partial_empty')).toMatchObject({ status: 'failed', current_step: 0 });
  });

  it('enforces single-device serial queueing and FIFO dequeue', () => {
    store.createJob({
      job_id: 'job_1',
      source: 'integration', owner_id: 'ou_1',
      raw_prompt: '男装 10-1000',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '男装' } }],
    });
    store.createJob({
      job_id: 'job_2',
      source: 'integration', owner_id: 'ou_1',
      raw_prompt: '女装 10-1000',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '女装' } }],
    });

    expect(store.enqueueOrStartJob('job_1')).toBe('running');
    expect(store.enqueueOrStartJob('job_2')).toBe('queued');
    expect(store.dequeueNextJob()).toBeNull();

    store.updateJobStatus('job_1', 'awaiting_publish_confirm');
    const next = store.dequeueNextJob();
    expect(next?.job_id).toBe('job_2');
    expect(next?.status).toBe('running');
  });

  it('tracks global supplier shop deduplication across jobs and two-phase publish batches', () => {
    store.createJob({
      job_id: 'job_1',
      source: 'integration', owner_id: 'ou_1',
      raw_prompt: '男装',
      pipeline: [{ module: 'M5a_Draft', params: { top_n: 30 } }],
    });

    store.upsertSupplierShop({
      shop_id: '1688_shop_abc',
      shop_name: '广州源头男装厂',
      shop_url: 'https://shopabc.1688.com',
      supports_dropshipping: true,
      repeat_buyer_rate: 0.48,
      last_job_id: 'job_1',
    });

    expect(store.isShopAlreadyPublishedOrDrafted('1688_shop_abc')).toBe(false);

    store.createPublishBatch({
      batch_id: 'batch_1',
      job_id: 'job_1',
      supplier_shop_id: '1688_shop_abc',
      draft_success_count: 30,
      draft_failed_count: 0,
      report_json: { avg_margin_pct: 42 },
    });

    expect(store.isShopAlreadyPublishedOrDrafted('1688_shop_abc')).toBe(true);

    store.updatePublishBatchStatus('batch_1', 'confirmed', { confirmed_by: 'ou_1' });
    store.updatePublishBatchStatus('batch_1', 'published');
    expect(store.isShopAlreadyPublishedOrDrafted('1688_shop_abc')).toBe(true);
  });

  it('records the new stage state and queues the callback until acknowledged', () => {
    store.createJob({ job_id: 'job_1', source: 'integration', owner_id: 'ou_1', raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: {} }] });
    store.enqueueOrStartJob('job_1');
    const result = { job_id: 'job_1', step_index: 0, module: 'M1_Discover', status: 'done', summary: {} } as const;
    const { attempt } = store.startStage({ ...result, params: {} });
    store.completeStage(result, true, attempt);
    expect(store.getJob('job_1')).toMatchObject({ status: 'done', current_step: 1 });
    const pending = store.nextStageResult();
    expect(pending?.result).toEqual(result);
    expect(store.nextStageResult()).toEqual(pending);
    store.acknowledgeStageResult(pending!.id);
    expect(store.nextStageResult()).toBeNull();
  });
});
