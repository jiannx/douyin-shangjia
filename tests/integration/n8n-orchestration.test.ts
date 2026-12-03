import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lintN8nWorkflows } from '../../scripts/lint-n8n.js';
import { createCallbackDispatcher } from '../../src/api/callback-dispatcher.js';
import { DeviceRunner, mockStageExecutor, type StageExecutor } from '../../src/runner/device-runner.js';
import { createApp } from '../../src/server.js';
import { TaskStore } from '../../src/store/task-store.js';

const testAuth = 'local-unit-check';
const mockN8nBase = 'https://n8n.example.test/webhook';

async function startServer(
  executor: StageExecutor = mockStageExecutor,
  opts: {
    captureDir?: string;
    dashboardEnabled?: boolean;
    callbackSend?: (url: string, body: string, headers: Record<string, string>) => Promise<void>;
    n8nTrigger?: (url: string, payload: unknown, headers: Record<string, string>) => Promise<void>;
  } = {},
) {
  const store = new TaskStore(':memory:');
  const runner = new DeviceRunner(store, executor);
  const app = createApp(store, runner, {
    token: testAuth,
    mock: true,
    runScheduler: false,
    n8nWebhookBaseUrl: mockN8nBase,
    n8nTrigger: opts.n8nTrigger,
    dashboardEnabled: opts.dashboardEnabled ?? false,
    agyBridgeEnabled: false,
    captureDir: opts.captureDir,
    callbackSend: opts.callbackSend,
  });
  const server = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, 'localhost', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://localhost:${port}`;
  return {
    store,
    baseUrl,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}

function jsonHeaders() {
  return { 'Content-Type': 'application/json', 'X-Worker-Token': testAuth };
}

describe('L0: n8n workflow contract lint', () => {
  it('validates all workflow JSON files in n8n/ with zero errors', () => {
    const result = lintN8nWorkflows();
    expect(result.errors).toEqual([]);
    expect(result.files).toBe(7);
    expect(result.webhooks).toEqual(
      expect.arrayContaining([
        'start-pipeline',
        'publish-approved',
        'stage-m1-discover',
        'stage-m2-price-check',
        'stage-m3-sourcing',
        'stage-m4-enrich',
        'stage-m5a-draft',
      ]),
    );
  });
});

describe('L1 & L2: Worker atomic API, callback retry, and Dashboard n8n triggers', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('creates jobs idempotently and rejects conflicting replays', async () => {
    const ctx = await startServer();
    cleanups.push(ctx.close);

    const unauth = await fetch(`${ctx.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword: '男装' }),
    });
    expect(unauth.status).toBe(401);

    const first = await fetch(`${ctx.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ event_id: 'evt-1', keyword: '男装夹克' }),
    });
    expect(first.status).toBe(201);
    const created = (await first.json()) as { job_id: string };

    const replay = await fetch(`${ctx.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ event_id: 'evt-1', keyword: '男装夹克' }),
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).job_id).toBe(created.job_id);

    const conflict = await fetch(`${ctx.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ event_id: 'evt-1', keyword: '女装' }),
    });
    expect(conflict.status).toBe(409);
  });

  it('returns 202 and delivers stage results to resume_url asynchronously', async () => {
    const delivered: Array<{ url: string; payload: Record<string, unknown> }> = [];
    const ctx = await startServer(mockStageExecutor, {
      callbackSend: async (url, body) => {
        delivered.push({ url, payload: JSON.parse(body) });
      },
    });
    cleanups.push(ctx.close);

    const { job_id } = (await (
      await fetch(`${ctx.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ keyword: '卫衣' }),
      })
    ).json()) as { job_id: string };

    const resumeUrl = `${mockN8nBase}-waiting/1`;
    const res = await fetch(`${ctx.baseUrl}/api/stages/M1_Discover`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ job_id, resume_url: resumeUrl }),
    });
    expect(res.status).toBe(202);
    await expect.poll(() => delivered.length, { timeout: 2000 }).toBe(1);
    expect(delivered[0]).toMatchObject({
      url: resumeUrl,
      payload: { job_id, module: 'M1_Discover', status: 'done' },
    });
  });

  it('sanitizes paused_captcha callback and serves pause image safely', async () => {
    const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-pause-'));
    cleanups.push(async () => fs.rmSync(captureDir, { recursive: true, force: true }));

    const delivered: Array<Record<string, unknown>> = [];
    const captchaExec: StageExecutor = async req => {
      const dir = path.join(captureDir, req.job_id);
      fs.mkdirSync(dir, { recursive: true });
      const shot = path.join(dir, 'captcha.png');
      fs.writeFileSync(shot, Buffer.from('png-bytes'));
      return {
        job_id: req.job_id,
        step_index: req.step_index,
        module: req.module,
        status: 'paused_captcha',
        summary: { reason: 'security_verification' },
        screenshot_path: shot,
      };
    };

    const ctx = await startServer(captchaExec, {
      captureDir,
      callbackSend: async (_url, body) => {
        delivered.push(JSON.parse(body));
      },
    });
    cleanups.push(ctx.close);

    const { job_id } = (await (
      await fetch(`${ctx.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ keyword: '冲锋衣' }),
      })
    ).json()) as { job_id: string };

    await fetch(`${ctx.baseUrl}/api/stages/M1_Discover`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ job_id, resume_url: `${mockN8nBase}-waiting/2` }),
    });
    await expect.poll(() => delivered.length, { timeout: 2000 }).toBe(1);
    expect(delivered[0].screenshot_path).toBeUndefined();
    const imgRes = await fetch(`${ctx.baseUrl}${String(delivered[0].pause_image_path)}`, {
      headers: { 'X-Worker-Token': testAuth },
    });
    expect(imgRes.status).toBe(200);
    expect(Buffer.from(await imgRes.arrayBuffer()).toString()).toBe('png-bytes');
  });

  it('retries failed callbacks with exponential backoff via callback_outbox', async () => {
    const store = new TaskStore(':memory:');
    cleanups.push(async () => store.close());

    store.createJob({
      job_id: 'job_11111111-2222-3333-4444-555555555555',
      source: 'integration',
      owner_id: 'n8n',
      raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '男装' } }],
    });
    store.enqueueCallback(
      'job_11111111-2222-3333-4444-555555555555',
      'M1_Discover',
      `${mockN8nBase}-waiting/retry`,
      { status: 'done' },
    );

    const send = vi
      .fn<(url: string, body: string, headers: Record<string, string>) => Promise<void>>()
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce(undefined);

    const dispatcher = createCallbackDispatcher(store, { send, baseDelaySec: 5, maxAttempts: 3 });
    const now = 1_700_000_000;
    expect(await dispatcher.flush(now)).toBe(0);
    expect(await dispatcher.flush(now + 3)).toBe(0);
    expect(await dispatcher.flush(now + 5)).toBe(1);
    expect(store.listDueCallbacks(10, now + 100)).toEqual([]);
  });

  it('triggers n8n webhooks from Dashboard for create, publish approval, and captcha resume', async () => {
    const calls: Array<{ url: string; payload: Record<string, unknown> }> = [];
    const ctx = await startServer(mockStageExecutor, {
      dashboardEnabled: true,
      n8nTrigger: async (url, payload) => {
        calls.push({ url, payload: payload as Record<string, unknown> });
      },
    });
    cleanups.push(ctx.close);

    const getHome = await fetch(`${ctx.baseUrl}/dashboard`);
    const cookie = getHome.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('shangjia_operator=');

    const reqId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const createRes = await fetch(`${ctx.baseUrl}/dashboard/jobs`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        request_id: reqId,
        keyword: '男装外套',
        limit: '5',
        sales_min: '10',
        sales_max: '1000',
        margin: '35',
        step_selection: 'yes',
        sourcing: 'yes',
        enrich: 'yes',
        draft: 'yes',
        publish: 'yes',
      }),
    });
    expect(createRes.status).toBe(303);
    const jobId = `job_${reqId}`;
    expect(calls[0]).toMatchObject({
      url: `${mockN8nBase}/start-pipeline`,
      payload: { job_id: jobId, source: 'dashboard' },
    });

    const pauseId = ctx.store.appendStepLog({
      job_id: jobId,
      step_index: 0,
      module_name: 'M1_Discover',
      status: 'paused_captcha',
    });
    ctx.store.updateJobStatus(jobId, 'paused_captcha', { current_step: 0 });
    const resumeRes = await fetch(`${ctx.baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'resume_captcha', step_index: '0', pause_id: String(pauseId) }),
    });
    expect(resumeRes.status).toBe(303);
    expect(calls[1]).toMatchObject({
      url: `${mockN8nBase}/stage-m1-discover`,
      payload: { job_id: jobId },
    });

    ctx.store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 4 });
    const pubRes = await fetch(`${ctx.baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'confirm_publish', batch_ids: '' }),
    });
    expect(pubRes.status).toBe(303);
    expect(calls[2]).toMatchObject({
      url: `${mockN8nBase}/publish-approved`,
      payload: { job_id: jobId, publish: true },
    });
  });
});
