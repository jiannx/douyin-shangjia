import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../src/store/task-store.js';

describe('TaskStore (SQLite WAL)', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('deduplicates Feishu events by event_id', () => {
    expect(store.recordFeishuEventIfNew('evt_1', 'oc_1', 'ou_1')).toBe(true);
    expect(store.recordFeishuEventIfNew('evt_1', 'oc_1', 'ou_1')).toBe(false);
  });

  it('enforces single-device serial queueing and FIFO dequeue', () => {
    store.createJob({
      job_id: 'job_1',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
      raw_prompt: '男装 10-1000',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '男装' } }],
    });
    store.createJob({
      job_id: 'job_2',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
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
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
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
    store.createJob({ job_id: 'job_1', feishu_chat_id: 'oc_1', sender_open_id: 'ou_1', raw_prompt: '男装',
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
