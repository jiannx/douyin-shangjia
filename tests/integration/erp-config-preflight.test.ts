import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server.js';
import { DeviceRunner, mockStageExecutor } from '../../src/runner/device-runner.js';
import { TaskStore } from '../../src/store/task-store.js';
import type { PipelineStep } from '../../src/types.js';

const token = 'erp-config-test-token';
const browserToken = 'ab'.repeat(32);
const owner = 'dashboard:' + createHash('sha256').update(browserToken).digest('hex');
const pipeline: PipelineStep[] = [
  { module: 'M1_Discover', params: { keyword: '外套' } },
  { module: 'M3_Sourcing', params: {} },
  { module: 'M4_Enrich', params: {} },
  { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
];

describe('ERP configuration preflight', () => {
  const servers: http.Server[] = [];
  const stores: TaskStore[] = [];
  const schedulers: Array<() => void> = [];

  async function start(options: { mock?: boolean; dashboard?: boolean; seed?: (store: TaskStore) => void } = {}) {
    const store = new TaskStore(':memory:');
    stores.push(store);
    options.seed?.(store);
    const executor = vi.fn(mockStageExecutor);
    const app = createApp(store, new DeviceRunner(store, executor), {
      token, mock: options.mock ?? false, dashboardEnabled: options.dashboard ?? false,
      publishEnabled: true, runScheduler: Boolean(options.seed), agyBridgeEnabled: false,
      externalWebhookClients: [{ caller_id: 'outside', token: 'outside-token', allow_auto_publish: false }],
    });
    if (app.locals.stopWorker) schedulers.push(app.locals.stopWorker);
    const server = await new Promise<http.Server>(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    servers.push(server);
    return { store, executor, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  const apiPost = (base: string, route: string, body: unknown, external = false) => fetch(`${base}/api${route}`, {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      'X-Worker-Token': token,
      ...(external ? { 'X-External-Webhook-Token': 'outside-token' } : {}),
    }, body: JSON.stringify(body),
  });

  afterEach(async () => {
    schedulers.splice(0).forEach(stop => stop());
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    stores.splice(0).forEach(store => store.close());
    vi.unstubAllEnvs();
  });

  it('blocks API and external webhook creation before insert, while M1–M4 and draft-only work', async () => {
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', '');
    const { base, store } = await start();
    const missing = await apiPost(base, '/jobs', { job_id: 'job_11111111-1111-4111-8111-111111111111', keyword: '外套', pipeline });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toContain('DOUDIAN_TARGET_SHOP_NAME');
    expect(store.getJob('job_11111111-1111-4111-8111-111111111111')).toBeNull();

    const pendingPublish = store.createJob({
      job_id: 'job_11111111-1111-4111-8111-111111111112', owner_id: 'outside', raw_prompt: '待上架',
      pipeline, publish_policy: 'manual_review',
    });
    store.updateJobStatus(pendingPublish.job_id, 'awaiting_publish_confirm', { current_step: pipeline.length });
    const approve = await apiPost(base, `/jobs/${pendingPublish.job_id}/approve-publish`, { publish: true });
    expect(approve.status).toBe(409);
    expect((await approve.json()).error).toContain('DOUDIAN_TARGET_SHOP_NAME');
    const external = await apiPost(base, '/external/jobs', {
      event_id: 'missing-target', keyword: '外套', pipeline,
    }, true);
    expect(external.status).toBe(400);
    expect((await external.json()).error).toContain('DOUDIAN_TARGET_SHOP_NAME');

    const upstream = await apiPost(base, '/jobs', {
      job_id: 'job_22222222-2222-4222-8222-222222222222', keyword: '外套',
      pipeline: pipeline.slice(0, 3),
    });
    expect(upstream.status).toBe(201);

    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '配置店铺');
    const draftOnly = await apiPost(base, '/jobs', {
      job_id: 'job_33333333-3333-4333-8333-333333333333', keyword: '外套', pipeline,
      publish_policy: 'draft_only',
    });
    expect(draftOnly.status).toBe(201);
  });

  it('rechecks ERP configuration before dispatching an approved Job at startup', async () => {
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', '');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const jobId = 'recover-approved';
    try {
      const { store, executor } = await start({ seed(store) {
        store.createJob({ job_id: jobId, owner_id: 'outside', source: 'integration', raw_prompt: '待上架', pipeline });
        store.upsertSupplierShop({ shop_id: 'supply', shop_url: 'https://supply.1688.com/' });
        store.createPublishBatch({ batch_id: 'approved', job_id: jobId, supplier_shop_id: 'supply',
          draft_success_count: 1, draft_failed_count: 0, report_json: { erp: 'doudian', draft_ids: ['draft-1'] } });
        store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: pipeline.length });
        expect(store.resolveDraftApproval(jobId, ['approved'], 'outside', true)).toBe(true);
      } });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('M5b_Publish'),
        expect.objectContaining({ message: expect.stringContaining('DOUDIAN_TARGET_SHOP_NAME') }));
      expect(executor).not.toHaveBeenCalled();
      expect(store.getJob(jobId)?.status).toBe('running');
    } finally {
      errorLog.mockRestore();
    }
  });

  it('leaves mock API creation unrestricted when target shop config is absent', async () => {
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', '');
    const { base } = await start({ mock: true });
    const response = await apiPost(base, '/jobs', { keyword: '模拟', pipeline });
    expect(response.status).toBe(201);
  });

  it('preflights dashboard create, continue, retry and confirm-publish actions', async () => {
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', '');
    const { base, store } = await start({ dashboard: true });
    const dashboardPost = (route: string, fields: Record<string, string>) => fetch(base + route, {
      method: 'POST', redirect: 'manual', headers: {
        'Cookie': `shangjia_operator=${browserToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      }, body: new URLSearchParams(fields),
    });
    const homepage = await fetch(base + '/dashboard', { headers: { Cookie: `shangjia_operator=${browserToken}` } });
    const html = await homepage.text();
    const requestId = html.match(/name="request_id" value="([^"]+)"/)?.[1];
    expect(requestId).toBeTruthy();
    const created = await dashboardPost('/dashboard/jobs', {
      request_id: requestId!, keyword: '外套', sales_min: '0', sales_max: '100', limit: '2',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', margin: '35', publish_policy: 'draft_only',
    });
    expect(created.status).toBe(400);
    expect(await created.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');
    expect(store.listJobs(undefined, 100, 0)).toHaveLength(0);

    const upstreamJob = store.createJob({
      job_id: 'dashboard-continue', owner_id: owner, source: 'dashboard', raw_prompt: '续跑',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '续跑' } }],
    });
    store.updateJobStatus(upstreamJob.job_id, 'done', { current_step: 1 });
    const continued = await dashboardPost(`/dashboard/jobs/${upstreamJob.job_id}/continue`, {
      sourcing: 'yes', enrich: 'yes', draft: 'yes', margin: '35', publish_policy: 'draft_only',
    });
    expect(continued.status).toBe(400);
    expect(await continued.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');
    expect(store.getJob(upstreamJob.job_id)?.pipeline).toHaveLength(1);

    const partialJob = store.createJob({
      job_id: 'dashboard-partial', owner_id: owner, source: 'dashboard', raw_prompt: '部分继续',
      pipeline, publish_policy: 'draft_only',
    });
    store.updateJobStatus(partialJob.job_id, 'failed', { current_step: 0 });
    const partial = await dashboardPost(`/dashboard/jobs/${partialJob.job_id}/action`, { action: 'proceed_partial_discovery' });
    expect(partial.status).toBe(409);
    expect(await partial.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');

    const retryJob = store.createJob({
      job_id: 'dashboard-retry', owner_id: owner, source: 'dashboard', raw_prompt: '重试',
      pipeline, publish_policy: 'draft_only',
    });
    store.updateJobStatus(retryJob.job_id, 'failed', { current_step: 3 });
    const retried = await dashboardPost(`/dashboard/jobs/${retryJob.job_id}/action`, { action: 'retry_failed' });
    expect(retried.status).toBe(409);
    expect(await retried.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');

    const pausedJob = store.createJob({
      job_id: 'dashboard-resume', owner_id: owner, source: 'dashboard', raw_prompt: '恢复',
      pipeline, publish_policy: 'draft_only',
    });
    store.updateJobStatus(pausedJob.job_id, 'paused_captcha', { current_step: 3 });
    const resumed = await dashboardPost(`/dashboard/jobs/${pausedJob.job_id}/action`, { action: 'resume_captcha' });
    expect(resumed.status).toBe(409);
    expect(await resumed.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');

    const publishJob = store.createJob({
      job_id: 'dashboard-publish', owner_id: owner, source: 'dashboard', raw_prompt: '审批',
      pipeline, publish_policy: 'manual_review',
    });
    store.updateJobStatus(publishJob.job_id, 'awaiting_publish_confirm', { current_step: pipeline.length });
    const confirmed = await dashboardPost(`/dashboard/jobs/${publishJob.job_id}/action`, { action: 'confirm_publish', ack: 'yes' });
    expect(confirmed.status).toBe(409);
    expect(await confirmed.text()).toContain('DOUDIAN_TARGET_SHOP_NAME');

    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '配置店铺');
    for (const [jobId, policy] of [
      ['job_44444444-4444-4444-8444-444444444444', 'manual_review'],
      ['job_55555555-5555-4555-8555-555555555555', 'auto'],
    ] as const) {
      const publishReady = await apiPost(base, '/jobs', { job_id: jobId, keyword: '上架预检', pipeline, publish_policy: policy });
      expect(publishReady.status).toBe(201);
    }
    const retryPublishJob = store.createJob({
      job_id: 'dashboard-retry-publish', owner_id: owner, source: 'dashboard', raw_prompt: '重试上架',
      pipeline, publish_policy: 'manual_review',
    });
    store.updateJobStatus(retryPublishJob.job_id, 'failed', { current_step: pipeline.length });
    const retryPublish = await dashboardPost(`/dashboard/jobs/${retryPublishJob.job_id}/action`, { action: 'retry_failed' });
    expect(retryPublish.status).toBe(409);
    expect(await retryPublish.text()).not.toContain('DOUDIAN_PUBLISHED_URL');
  });
});
