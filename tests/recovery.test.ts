import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import { TaskStore } from '../src/store/task-store.js';
import { createApp } from '../src/server.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let dir: string, file: string, store: TaskStore;
const input = { job_id: 'job', feishu_chat_id: 'chat', sender_open_id: 'owner', raw_prompt: '选品' };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'douyin-recovery-'));
  file = join(dir, 'tasks.db');
  store = TaskStore.openWorker(file, 'live');
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function executor() {
  const web = {
    search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch: vi.fn(),
  };
  const runner = new DeviceRunner(store, createPipelineStageExecutor({ store, web,
    mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() } }));
  return { web, runner };
}

function createBatch(id: string) {
  store.upsertSupplierShop({ shop_id: id, shop_url: 'https://' + id + '.1688.com' });
  store.createPublishBatch({ batch_id: id, job_id: 'job', supplier_shop_id: id, draft_success_count: 2,
    draft_failed_count: 0, report_json: { erp: 'doudian', draft_ids: [id + '1', id + '2'] } });
}

it('recovers a submitted batch by ID after restart and resumes other approved batches only after verification', async () => {
  store.createJob({ ...input, pipeline: [{ module: 'M5a_Draft', params: {} }] });
  createBatch('a');
  createBatch('b');
  store.updateJobStatus('job', 'awaiting_publish_confirm', { current_step: 1 });
  expect(store.resolveDraftApproval('job', ['a','b'], 'owner', true)).toBe(true);
  store.updatePublishBatchStatus('a', 'publishing');
  store.recordVerified('a', ['a1']);
  expect(() => TaskStore.openWorker(file, 'live')).toThrow();
  store.close();
  store = TaskStore.openWorker(file, 'live');
  const { runner, web } = executor();
  web.verifyPublished.mockResolvedValue([]);
  web.publishDraftBatch.mockImplementation(async input => {
    input.beforeSubmit();
    return { published_ids: input.draftIds };
  });
  const app = createApp(store, runner, { pollResults: true, token: 'test', deliverResult: async () => {} });
  try {
    await expect.poll(() => store.getJob('job')?.status).toBe('awaiting_reconciliation');
    expect(store.getPublishBatch('b')?.status).toBe('confirmed');
    expect(web.publishDraftBatch).not.toHaveBeenCalled();
    expect(store.applyCardAction(store.getJob('job')!, 'reconcile_publish', { review_id: store.latestLogId('job') }, false)).toBe(true);
    web.verifyPublished.mockResolvedValue(['a2']);
    await expect.poll(() => store.getJob('job')?.status, { timeout: 3000 }).toBe('done');
    expect(web.publishDraftBatch.mock.calls.map(([batch]) => batch.batchId)).toEqual(['b']);
    expect(store.listJobPublishBatches('job').map(b => b.status)).toEqual(['published', 'published']);
  } finally { app.locals.stopWorker(); }
});

it('requires a matching manual receipt after interrupted draft import, then reuses it before approval', async () => {
  store.createJob({ ...input, pipeline: [{ module: 'M5a_Draft', params: {} }] });
  store.upsertSupplierShop({ shop_id: 'shop', shop_url: 'https://shop.1688.com' });
  store.insertCandidateItem({ job_id: 'job', item_id: 'item', douyin_title: '样本', douyin_price: 100, douyin_sales: 20, image_path: 'item.png' });
  store.updateItemSourcing('item', 'shop', 50);
  store.updateItemEnrichDecision('item', 'qualified', 0.5);
  store.enqueueOrStartJob('job');
  const { runner, web } = executor();
  const stage = store.currentStage(store.getJob('job')!)!;
  web.draftTopProducts.mockImplementation(async input => {
    input.beforeSave(['source-1','source-2']);
    throw Error('receipt timeout');
  });
  expect((await runner.submitStage(stage)).status).toBe('awaiting_reconciliation');
  expect(store.isShopAlreadyPublishedOrDrafted('shop')).toBe(true);
  expect(store.reconcileDraftReceipt('job','shop',['other'],['d1'])).toBe(false);
  expect(store.reconcileDraftReceipt('job','shop',['source-1','source-2'],['d1'])).toBe(true);
  const r = await runner.submitStage(stage);
  expect(r.draft_report).toMatchObject({ draft_success_count: 1, draft_failed_count: 1 });
  expect(r.status).toBe('awaiting_publish_confirm');
  expect(web.draftTopProducts).toHaveBeenCalledTimes(1);
  expect(web.publishDraftBatch).not.toHaveBeenCalled();
});

it('upgrades an old database with relationships, pending notifications and a falsely completed publication', () => {
  store.close();
  file = join(dir, 'old.db');
  const db = new DatabaseSync(file);
  const oldSchema = readFileSync('schema.sql', 'utf8').split('-- A durable receipt')[0].replace("'awaiting_reconciliation', ", '');
  db.exec(oldSchema);
  db.exec(`INSERT INTO jobs(job_id,feishu_chat_id,sender_open_id,raw_prompt,pipeline_json,status,current_step)
    VALUES('job','chat','owner','选品','[]','done',0);
    INSERT INTO supplier_shops(shop_id,shop_url) VALUES('a','shop-url');
    INSERT INTO publish_batches(batch_id,job_id,supplier_shop_id,status,confirmed_by,confirmed_at) VALUES('a','job','a','publishing','owner','now');
    INSERT INTO job_step_logs(job_id,step_index,module_name,status) VALUES('job',0,'M5b_Publish','started');
    INSERT INTO stage_result_outbox VALUES(1,'{"job_id":"job","status":"done"}');`);
  db.close();
  store = new TaskStore(file);
  expect(store.getJob('job')?.status).toBe('awaiting_reconciliation');
  expect(store.getPublishBatch('a')?.status).toBe('publishing');
  const old = store.nextStageResult()!;
  expect(old.result.status).toBe('done');
  expect(store.nextStageResult(old.id)?.result.status).toBe('awaiting_reconciliation');
  store.close();
  store = new TaskStore(file);
  expect(store.nextStageResult()?.id).toBe(old.id);
});
