import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import { TaskStore } from '../src/store/task-store.js';
import { createApp } from '../src/server.js';
import { FeishuGatewayStore } from '../src/feishu/gateway-store.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let dir: string, file: string, store: TaskStore;
const input = { job_id: 'job', source: 'integration' as const, owner_id: 'owner', raw_prompt: '选品' };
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
  const app = createApp(store, runner, { runScheduler: true, token: 'test' });
  try {
    await expect.poll(() => store.getJob('job')?.status).toBe('awaiting_reconciliation');
    expect(store.getPublishBatch('b')?.status).toBe('confirmed');
    expect(web.publishDraftBatch).not.toHaveBeenCalled();
    expect(store.applyJobAction(store.getJob('job')!, 'reconcile_publish', { review_id: store.latestLogId('job') }, false)).toBe(true);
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

it('retries an approved batch after a failure before submission, then verifies any unconfirmed submission', async () => {
  store.createJob({ ...input, pipeline: [{ module: 'M5a_Draft', params: {} }] });
  createBatch('a');
  store.updateJobStatus('job', 'awaiting_publish_confirm', { current_step: 1 });
  expect(store.resolveDraftApproval('job', ['a'], 'owner', true)).toBe(true);
  const { runner, web } = executor();
  const stage = store.currentStage(store.getJob('job')!)!;
  web.publishDraftBatch.mockRejectedValueOnce(new Error('草稿列表暂时不可用')).mockImplementationOnce(async input => {
    input.beforeSubmit();
    throw new Error('未收到提交回执');
  });
  expect((await runner.submitStage(stage)).status).toBe('failed');
  expect(store.getPublishBatch('a')?.status).toBe('confirmed');
  const failed = store.getJob('job')!;
  const review_id = store.currentFailureId(failed);
  expect(store.applyJobAction(failed, 'retry_failed', { review_id }, false)).toBe(true);
  expect((await runner.submitStage(stage)).status).toBe('awaiting_reconciliation');
  const unresolved = store.getJob('job')!;
  expect(store.applyJobAction(unresolved, 'retry_failed', { review_id: store.latestLogId('job') }, false)).toBe(false);
  expect(store.applyJobAction(unresolved, 'reconcile_publish', { review_id: store.latestLogId('job') }, false)).toBe(true);
  web.verifyPublished.mockResolvedValue(['a1', 'a2']);
  expect((await runner.submitStage(stage)).status).toBe('done');
  expect(web.publishDraftBatch).toHaveBeenCalledTimes(2);
  expect(web.verifyPublished).toHaveBeenCalledTimes(1);
});

it('upgrades an old database with relationships, pending notifications and a falsely completed publication', () => {
  store.close();
  file = join(dir, 'old.db');
  const db = new DatabaseSync(file);
  const oldSchema = readFileSync('schema.sql', 'utf8').split('-- A durable receipt')[0]
    .replace("  source TEXT NOT NULL DEFAULT 'dashboard' CHECK (source IN ('dashboard', 'integration')),\n  owner_id TEXT NOT NULL,",
      '  feishu_chat_id TEXT NOT NULL,\n  feishu_message_id TEXT,\n  sender_open_id TEXT NOT NULL,')
    .replace("'awaiting_reconciliation', ", '').replace('  source_1688_offer_id TEXT,\n', '');
  db.exec(oldSchema + 'CREATE TABLE stage_result_outbox(id INTEGER PRIMARY KEY, payload_json TEXT NOT NULL);');
  db.exec(`INSERT INTO jobs(job_id,feishu_chat_id,feishu_message_id,sender_open_id,raw_prompt,pipeline_json,status,current_step)
    VALUES('job','chat','original-message','owner','选品','[]','done',0);
    INSERT INTO supplier_shops(shop_id,shop_url) VALUES('a','shop-url');
    INSERT INTO publish_batches(batch_id,job_id,supplier_shop_id,status,confirmed_by,confirmed_at) VALUES('a','job','a','publishing','owner','now');
    INSERT INTO job_step_logs(job_id,step_index,module_name,status) VALUES('job',0,'M5b_Publish','started');
    INSERT INTO stage_result_outbox VALUES(1,'{"job_id":"job","status":"done"}');
    CREATE TABLE feishu_inbox(event_id TEXT PRIMARY KEY, chat_id TEXT, sender_open_id TEXT,
      payload_json TEXT, response_json TEXT, completed INTEGER, retry_after INTEGER);
    INSERT INTO feishu_inbox VALUES('old-event','chat','owner','{}','{"job":{"job_id":"job"}}',0,0);`);
  db.close();
  store = new TaskStore(file);
  expect(store.getJob('job')?.status).toBe('awaiting_reconciliation');
  expect(store.getJob('job')).toMatchObject({ source: 'integration', owner_id: 'owner' });
  expect(store.getPublishBatch('a')?.status).toBe('publishing');
  store.insertCandidateItem({ job_id: 'job', item_id: 'old-item', douyin_title: '旧库测试', douyin_price: 100,
    douyin_sales: 20, image_path: 'item.png' });
  store.updateItemSourcing('old-item', 'a', 40, '1016023091513');
  expect(store.listJobItems('job')[0].source_1688_offer_id).toBe('1016023091513');
  const old = store.nextStageResult()!;
  expect(old.result.status).toBe('done');
  expect(store.nextStageResult(old.id)?.result.status).toBe('awaiting_reconciliation');
  store.close();
  store = new TaskStore(file);
  expect(store.nextStageResult()?.id).toBe(old.id);
  const gateway = new FeishuGatewayStore(join(dir, 'gateway.db'));
  try {
    gateway.importLegacy(file);
    expect(gateway.binding('job')?.message_id).toBe('original-message');
    expect(gateway.incomingEvent('old-event')).toMatchObject({ job_id: 'job', completed: 0 });
    expect(gateway.finishEvent('old-event', 'wrong-message')).toBe(false);
    expect(gateway.finishEvent('old-event', 'original-message')).toBe(true);
    gateway.importLegacy(file);
    expect(gateway.incomingEvent('old-event')?.completed).toBe(1);
  } finally {
    gateway.close();
  }
});
