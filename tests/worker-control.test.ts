import type { Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceRunner, type StageExecutor } from '../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import { createApp } from '../src/server.js';
import { createFeishuGateway } from '../src/feishu/gateway.js';
import { FeishuGatewayStore } from '../src/feishu/gateway-store.js';
import type { FeishuImageUploader } from '../src/feishu/image-uploader.js';
import { TaskStore } from '../src/store/task-store.js';
import type { StageRunResult, WorkerNotification } from '../src/types.js';

const token = 'test-internal-token';
const operator = 'owner';
let store: TaskStore;
let gatewayStore: FeishuGatewayStore;
let core: Server | undefined;
let server: Server | undefined;
let stopGateway: (() => void) | undefined;
let workerUrl: string;
let url: string;
let results: StageRunResult[];

async function listen(app: ReturnType<typeof createApp>) {
  const listener = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not open a TCP port');
  return { listener, url: `http://127.0.0.1:${address.port}` };
}

async function start(executor?: StageExecutor, deliverResult = async (result: StageRunResult) => {
  results.push(result);
}, deliverAction = async () => {}, publishEnabled = true,
options: { captureDir?: string; uploadImage?: FeishuImageUploader } = {}) {
  const worker = await listen(createApp(store, new DeviceRunner(store, executor), {
    token, mock: false, publishEnabled, captureDir: options.captureDir,
  }));
  core = worker.listener;
  workerUrl = worker.url;
  const gateway = createFeishuGateway(gatewayStore, {
    token, workerUrl, allowedChats: 'chat', n8nUrl: 'http://localhost:5678/webhook', pollMs: 25,
    uploadImage: options.uploadImage,
    forward: async (target, payload) => {
      if (!target.endsWith('/stage-result')) return;
      const notice = payload as WorkerNotification;
      if (notice.status === 'job_action') await deliverAction();
      else await deliverResult(notice);
    },
  });
  const gatewayListener = await listen(gateway.app);
  server = gatewayListener.listener;
  url = gatewayListener.url;
  stopGateway = gateway.start();
  return gateway;
}

function post(path: string, body: unknown, auth = token) {
  return fetch(`${url}${path}`, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Worker-Token': auth,
  }, body: JSON.stringify(body) });
}

function action(jobId: string, name: string, extras: Record<string, unknown> = {}) {
  return post('/internal/feishu/action', { action: name, job_id: jobId, operator_open_id: operator,
    message_id: `message-${jobId}`, chat_id: 'chat', ...extras });
}

function createJob(jobId: string) {
  store.createJob({ job_id: jobId, source: 'integration', owner_id: operator, raw_prompt: '男装',
    pipeline: [{ module: 'M1_Discover', params: {} }] });
  gatewayStore.bindJob(jobId, 'chat', operator, `message-${jobId}`);
}

describe('Worker control plane', () => {
  beforeEach(() => {
    store = new TaskStore(':memory:');
    gatewayStore = new FeishuGatewayStore(':memory:');
    results = [];
  });

  afterEach(async () => {
    stopGateway?.();
    for (const listener of [server, core]) {
      if (listener) await new Promise<void>(resolve => listener.close(() => resolve()));
    }
    server = core = undefined;
    gatewayStore.close();
    store.close();
  });

  it('accepts any sender in an allowed chat and restricts card actions to the job owner', async () => {
    await start();
    const sender = 'ou_new_member';
    const event = { event_id: 'event-new', chat_id: 'chat', sender_open_id: sender };
    expect((await post('/internal/events/dedup', { ...event, chat_id: 'unlisted-chat' })).status).toBe(403);
    expect((await post('/internal/events/dedup', { ...event, sender_open_id: '' })).status).toBe(400);
    const acceptedEvent = await post('/internal/events/dedup', event);
    expect(acceptedEvent.status).toBe(200);
    expect(await acceptedEvent.json()).toEqual({ is_new: true });
    expect(await (await post('/internal/events/dedup', event)).json()).toEqual({ is_new: false });

    const input = { feishu_chat_id: 'chat', sender_open_id: sender, raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: {} }] };
    expect((await post('/internal/jobs', { ...input, feishu_chat_id: 'unlisted-chat' })).status).toBe(403);
    expect((await post('/internal/jobs', { ...input, sender_open_id: '' })).status).toBe(403);
    const created = await post('/internal/jobs', input);
    expect(created.status).toBe(201);
    const { job } = await created.json();
    expect(job.owner_id).toBe(sender);
    gatewayStore.bindMessage(job.job_id, `message-${job.job_id}`);

    expect((await action(job.job_id, 'confirm_job')).status).toBe(403);
    expect((await action(job.job_id, 'confirm_job', { operator_open_id: sender, message_id: 'other-card' })).status).toBe(403);
    expect((await action(job.job_id, 'confirm_job', { operator_open_id: sender })).status).toBe(200);
    await expect.poll(() => results.length).toBe(1);
  });

  it('resumes an unfinished Feishu event and binds one job and one message to concurrent deliveries', async () => {
    await start();
    const event = { header: { event_id: 'evt', event_type: 'im.message.receive_v1' },
      event: { sender: { sender_id: { open_id: operator } }, message: { message_type: 'text', chat_id: 'chat', content: '{"text":"男装"}' } } };
    expect((await post('/internal/events/receive', event)).status).toBe(202);
    expect(gatewayStore.incomingEvent('evt')?.event_id).toBe('evt');
    // The first parser execution disappeared before creating a job.
    expect((await post('/internal/events/receive', event)).status).toBe(202);
    const input = { event_id: 'evt', feishu_chat_id: 'chat', sender_open_id: operator, raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: { limit: '3' } }] };
    const replies = await Promise.all([post('/internal/jobs', input), post('/internal/jobs', input)]);
    const [first, second] = await Promise.all(replies.map(r => r.json()));
    expect(second).toEqual(first);
    expect(first.job.pipeline[0].params).toEqual({ keyword: '男装', limit: 3, sales_min: 10, sales_max: 1000, time_limit_minutes: 10 });
    expect((await post('/internal/events/finish', { event_id: 'evt', message_id: 'original' })).status).toBe(200);
    expect((await post('/internal/events/finish', { event_id: 'evt', message_id: 'different' })).status).toBe(409);
    expect(gatewayStore.incomingEvent('evt')?.completed).toBe(1);
    expect(gatewayStore.binding(first.job.job_id)?.message_id).toBe('original');
  });

  it('rejects invalid plans before confirmation and returns actionable feedback for missing fields', async () => {
    await start();
    const input = { feishu_chat_id: 'chat', sender_open_id: operator, raw_prompt: '选品' };
    const prefix = [{ module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }];
    const enrich = { module: 'M4_Enrich', params: { min_margin: 0.35 } };
    for (const pipeline of [[enrich], [...prefix, { ...enrich, params: { min_margin: 'unknown' } }],
      [...prefix, enrich, { module: 'M5a_Draft', params: { erp: 'typo' } }]]) {
      expect((await post('/internal/jobs', { ...input, pipeline })).status).toBe(400);
    }
    gatewayStore.receiveEvent('incomplete', 'chat', operator, {});
    const response = await post('/internal/jobs', { ...input, event_id: 'incomplete', missing_fields: ['keyword'] });
    expect(await response.json()).toMatchObject({ feedback: expect.stringContaining('keyword') });
  });

  it('authenticates requests and dispatches a queued job after the current job finishes', async () => {
    await start();
    createJob('first');
    createJob('second');
    expect((await fetch(workerUrl + '/internal/integration/notifications')).status).toBe(401);
    expect((await fetch(workerUrl + '/internal/events/evt', { headers: { 'X-Worker-Token': token } })).status).toBe(404);
    expect((await action('first', 'confirm_job', { operator_open_id: 'other' })).status).toBe(403);
    expect((await action('first', 'confirm_job')).status).toBe(200);
    expect((await action('first', 'confirm_job')).status).toBe(409);
    expect((await action('second', 'confirm_job')).status).toBe(200);
    expect(store.getJob('second')?.status).toBe('queued');
    await expect.poll(() => results.length).toBe(2);
    expect(results.map(r => r.job_id)).toEqual(['first', 'second']);
    const final = await post('/internal/stages/result', results[0]);
    expect(await final.json()).toMatchObject({ message_id: 'message-first' });
    expect(store.getJob('second')?.status).toBe('done');
  });

  it('retains a failed stage callback and delivers later results', async () => {
    let offline = true;
    await start(undefined, async result => {
      if (result.job_id === 'unavailable-card' && offline) throw new Error('Feishu card unavailable');
      results.push(result);
    });
    for (const id of ['unavailable-card', 'second']) {
      createJob(id);
      await action(id, 'confirm_job');
    }
    await expect.poll(() => results.some(r => r.job_id === 'second')).toBe(true);
    expect(store.nextStageResult()?.result.job_id).toBe('unavailable-card');
    offline = false;
    createJob('third');
    await action('third', 'confirm_job');
    await expect.poll(() => results.length).toBe(3);
    expect(store.nextStageResult()).toBeNull();
  });

  it('executes the confirmed stage while the initial Feishu card update is still pending', async () => {
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    await start(undefined, undefined, () => pending);
    createJob('unavailable');
    try {
      await action('unavailable', 'confirm_job');
      await expect.poll(() => store.getJob('unavailable')?.status).toBe('done');
      expect(store.nextStageResult()?.result.status).toBe('job_action');
    } finally { resolve(); }
    await expect.poll(() => results.length).toBe(1);
  });

  it('finishes in the Worker with the gateway stopped and delivers its result after restart', async () => {
    let release!: () => void;
    const heldStage = new Promise<void>(resolve => { release = resolve; });
    const gateway = await start(async stage => {
      await heldStage;
      return { ...stage, status: 'done', summary: {} };
    });
    createJob('offline-gateway');
    try {
      expect((await action('offline-gateway', 'confirm_job')).status).toBe(200);
      stopGateway?.();
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
    } finally { release(); }
    await expect.poll(() => store.getJob('offline-gateway')?.status).toBe('done');
    expect(results).toHaveLength(0);
    const listener = await listen(gateway.app);
    server = listener.listener;
    url = listener.url;
    stopGateway = gateway.start();
    await expect.poll(() => results.at(-1)?.job_id).toBe('offline-gateway');
    await expect.poll(() => store.nextStageResult()).toBeNull();
  });

  it('serves the current pause image through the Worker interface and uploads it in the gateway', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'shangjia-pause-'));
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=', 'base64');
    const jobDir = path.join(dir, 'image-pause');
    const file = path.join(jobDir, 'pause.png');
    try {
      await mkdir(jobDir);
      await writeFile(file, bytes);
      await start(async stage => ({ ...stage, status: 'paused_captcha', screenshot_path: file, summary: {} }),
        undefined, undefined, true, { captureDir: dir, uploadImage: async image => {
          expect(image).toBeInstanceOf(Blob);
          expect(Buffer.from(await (image as Blob).arrayBuffer())).toEqual(bytes);
          return 'img_test_pause';
        } });
      createJob('image-pause');
      expect((await action('image-pause', 'confirm_job')).status).toBe(200);
      await expect.poll(() => results.length).toBe(1);
      expect(results[0]).not.toHaveProperty('screenshot_path');
      const card = await (await post('/internal/stages/result', results[0])).json();
      expect(JSON.stringify(card)).toContain('img_test_pause');
      expect((await fetch(`${workerUrl}/internal/integration/jobs/image-pause/pause-image/999`, {
        headers: { 'X-Worker-Token': token },
      })).status).toBe(404);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('shows an Android unlock button, resumes the same stage and rejects stale buttons', async () => {
    await start(async (stage) => ({ ...stage, status: 'paused_captcha', summary: { reason: 'android_unlock_required' } }));
    createJob('paused');
    await action('paused', 'confirm_job');
    await expect.poll(() => results.length).toBe(1);
    const firstPause = results[0];
    const card = await (await post('/internal/stages/result', firstPause)).json();
    expect(card.card.header.title.content).toContain('解锁 Android 设备');
    expect(JSON.stringify(card)).toContain('已解锁，继续执行');
    expect((await action('paused', 'resume_captcha', { step_index: 0, pause_id: firstPause.pause_id })).status).toBe(200);
    await expect.poll(() => results.length).toBe(2);
    expect(results[1].step_index).toBe(0);
    expect(results[1].pause_id).not.toBe(firstPause.pause_id);
    expect((await action('paused', 'resume_captcha', { step_index: 0, pause_id: firstPause.pause_id })).status).toBe(409);
  });

  it('lets the Feishu owner retry a failed stage without repeating completed stages', async () => {
    const attempts: number[] = [];
    await start(async stage => {
      attempts.push(stage.step_index);
      return attempts.length === 2
        ? { ...stage, status: 'failed', summary: {}, error_msg: '1688 连接超时' }
        : { ...stage, status: 'done', summary: {} };
    });
    store.createJob({ job_id: 'failed-sourcing', source: 'integration', owner_id: operator, raw_prompt: '男装',
      pipeline: [
        { module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} },
      ] });
    gatewayStore.bindJob('failed-sourcing', 'chat', operator, 'message-failed-sourcing');
    await action('failed-sourcing', 'confirm_job');
    await expect.poll(() => results.length).toBe(2);
    const rendered = await (await post('/internal/stages/result', results[1])).json();
    expect(JSON.stringify(rendered)).toContain('已处理，继续执行');
    const [retry] = rendered.card.elements.find((element: { tag: string }) => element.tag === 'action').actions;
    expect(retry.value.action).toBe('retry_failed');
    expect((await action('failed-sourcing', retry.value.action, { ...retry.value, operator_open_id: 'other' })).status).toBe(403);
    expect((await action('failed-sourcing', retry.value.action, retry.value)).status).toBe(200);
    expect((await action('failed-sourcing', retry.value.action, retry.value)).status).toBe(409);
    await expect.poll(() => store.getJob('failed-sourcing')?.status).toBe('done');
    expect(attempts).toEqual([0, 1, 1]);
    expect(store.describeJob('failed-sourcing')?.steps.find(step => step.status === 'failed')?.summary_json).toContain('1688 连接超时');
  });

  it('lets the owner cancel a login pause and releases the Android queue', async () => {
    await start(async stage => ({ ...stage, status: stage.job_id === 'needs-login' ? 'paused_captcha' : 'done',
      summary: { reason: 'login_required' } }));
    createJob('needs-login');
    createJob('next');
    expect((await action('needs-login', 'confirm_job')).status).toBe(200);
    await expect.poll(() => results.length).toBe(1);
    const pause = results[0];
    const paused = await post('/internal/stages/result', pause);
    expect(JSON.stringify(await paused.json())).toContain('需要人工登录');
    expect((await action('next', 'confirm_job')).status).toBe(200);
    expect(store.getJob('next')?.status).toBe('queued');
    expect((await action('needs-login', 'cancel_job', { step_index: 0, pause_id: -1 })).status).toBe(409);
    expect((await action('needs-login', 'cancel_job', { step_index: 0, pause_id: pause.pause_id })).status).toBe(200);
    expect(store.getJob('needs-login')?.status).toBe('cancelled');
    await expect.poll(() => store.getJob('next')?.status).toBe('done');
  });

  it.each([0, 1])('reports %s out of 10 without sourcing before the target after an interruption', async count => {
    let sourcingCalls = 0;
    const stopReason = count ? 'budget_exhausted' : 'no_results';
    const executor = createPipelineStageExecutor({ store,
      mobile: {
        async discoverDouyinItems() {
          return { items: count ? [{ title: '男装', price: 100, sales: 100, image_path: 'sample.png' }] : [],
            stopReason, searchRetries: 0, logoRejectedCount: 0 };
        },
        async searchPddByImage() { throw new Error('unexpected price check'); },
      },
      web: {
        async search1688ByImage() { sourcingCalls += 1; return []; },
        async draftTopProducts() { throw new Error('unexpected draft'); },
        async publishDraftBatch() { throw new Error('unexpected publication'); },
        async verifyPublished() { return []; },
      },
    });
    await start(executor);
    const id = `discovery-${count}`;
    store.createJob({ job_id: id, source: 'integration', owner_id: operator, raw_prompt: '男装',
      pipeline: [
        { module: 'M1_Discover', params: { limit: 10 } }, { module: 'M3_Sourcing', params: {} },
      ] });
    gatewayStore.bindJob(id, 'chat', operator, `message-${id}`);
    expect((await action(id, 'confirm_job')).status).toBe(200);
    await expect.poll(() => store.getJob(id)?.status).toBe(count ? 'failed' : 'done');
    await expect.poll(() => results.length).toBe(1);
    expect(sourcingCalls).toBe(0);
    const card = JSON.stringify(await (await post('/internal/stages/result', results.at(-1))).json());
    expect(card).toContain(`目标 10 款，实际取得 ${count} 款`);
    expect(card).toContain(count ? '达到搜索预算上限' : '抖音商品页没有搜索结果');
  });

  it('keeps ERP drafts when acceptance publishing is disabled', async () => {
    await start(undefined, undefined, undefined, false);
    createJob('draft-only');
    store.upsertSupplierShop({ shop_id: 'source', shop_url: 'https://source.1688.com' });
    store.createPublishBatch({ batch_id: 'test-batch', job_id: 'draft-only', supplier_shop_id: 'source',
      draft_success_count: 1, draft_failed_count: 0, report_json: { erp: 'miaoshou', draft_ids: ['test-product'] } });
    store.updateJobStatus('draft-only', 'awaiting_publish_confirm', { current_step: 1 });

    const result: StageRunResult = { job_id: 'draft-only', module: 'M5a_Draft', step_index: 0,
      status: 'awaiting_publish_confirm', summary: {}, draft_report: {
        job_id: 'draft-only', batch_ids: ['test-batch'], shop_count: 1, shop_names: ['样例店'],
        draft_success_count: 1, draft_failed_count: 0, price_range: '100', avg_margin_pct: 60, warnings: [],
      } };
    const response = await post('/internal/stages/result', result);
    const { card } = await response.json();
    expect(JSON.stringify(card)).not.toContain('confirm_publish');
    expect((await action('draft-only', 'confirm_publish', { batch_ids: ['test-batch'] })).status).toBe(409);
    expect(store.getPublishBatch('test-batch')?.status).toBe('drafted');
    expect((await action('draft-only', 'keep_draft_only', { batch_ids: ['test-batch'] })).status).toBe(200);
    expect(store.getJob('draft-only')?.status).toBe('done');
  });

  it('rejects foreign approvals and reconciles an uncertain submission without publishing twice', async () => {
    let publishedIds: string[] = [];
    let submissions = 0;
    const execute = createPipelineStageExecutor({ store,
      mobile: { async discoverDouyinItems() { return []; }, async searchPddByImage() { return []; } },
      web: { async search1688ByImage() { return []; }, async draftTopProducts() { throw new Error('unexpected draft'); },
        async verifyPublished() { return publishedIds; },
        async publishDraftBatch({ erp, draftIds, beforeSubmit }) {
          beforeSubmit();
          expect(erp).toBe('doudian');
          submissions++;
          publishedIds = draftIds;
          return { published_ids: [] };
        },
      },
    });
    await start(execute);
    for (const jobId of ['approved', 'foreign']) {
      createJob(jobId);
      const shopId = `shop-${jobId}`;
      store.upsertSupplierShop({ shop_id: shopId, shop_url: `https://${shopId}.1688.com` });
      store.createPublishBatch({ batch_id: `batch-${jobId}`, job_id: jobId, supplier_shop_id: shopId, draft_success_count: 1,
        draft_failed_count: 0, report_json: { erp: 'doudian', draft_ids: [`draft-${jobId}`] } });
      store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });
    }
    expect((await action('approved', 'confirm_publish', { batch_ids: ['batch-foreign'] })).status).toBe(409);
    expect((await fetch(workerUrl + '/worker/run-stage', { method: 'POST' })).status).toBe(404);
    expect((await action('approved', 'confirm_publish', { batch_ids: ['batch-approved'] })).status).toBe(200);
    expect((await action('approved', 'confirm_publish', { batch_ids: ['batch-approved'] })).status).toBe(409);
    await expect.poll(() => results.length).toBe(1);
    expect(publishedIds).toEqual(['draft-approved']);
    expect(store.getJob('approved')?.status).toBe('awaiting_reconciliation');
    expect(store.getPublishBatch('batch-approved')?.status).toBe('publishing');
    expect((await action('approved', 'reconcile_publish', { review_id: store.latestLogId('approved') })).status).toBe(200);
    await expect.poll(() => store.getJob('approved')?.status).toBe('done');
    expect(submissions).toBe(1);
    expect(store.getPublishBatch('batch-foreign')?.status).toBe('drafted');
  });
});
