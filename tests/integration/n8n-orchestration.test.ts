import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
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
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

async function startServer(
  executor: StageExecutor = mockStageExecutor,
  opts: {
    dbPath?: string;
    captureDir?: string;
    dashboardEnabled?: boolean;
    callbackSend?: (url: string, body: string, headers: Record<string, string>) => Promise<void>;
    n8nTrigger?: (url: string, payload: unknown, headers: Record<string, string>) => Promise<void>;
  } = {},
) {
  const store = new TaskStore(opts.dbPath ?? ':memory:');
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
    expect(result.files).toBe(8);
    expect(result.webhooks).toEqual(
      expect.arrayContaining([
        'start-pipeline',
        'publish-approved',
        'stage-m1-discover',
        'stage-m2-price-check',
        'stage-m3-sourcing',
        'stage-m4-enrich',
        'stage-m5a-draft',
        'stage-m5b-publish',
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

  it('stores draft-only as the job policy and includes it in the draft callback', async () => {
    const ctx = await startServer();
    cleanups.push(ctx.close);
    const post = (url: string, body: unknown) => fetch(`${ctx.baseUrl}/api${url}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body),
    });

    const created = await post('/jobs', { keyword: '夹克', publish_policy: 'draft_only' });
    expect(created.status).toBe(201);
    const job = await created.json();
    expect(job.publish_policy).toBe('draft_only');
    const url = `/jobs/${job.job_id}`;
    for (const [index, step] of job.pipeline.entries()) {
      const draft = step.module === 'M5a_Draft';
      if (draft) {
        expect((await post(`/stages/${step.module}`, {
          job_id: job.job_id, step_index: index, orchestrated: true, sync: true, params: { publish_after_review: true },
        })).status).toBe(409);
      }
      const stage = await post(`/stages/${step.module}`, {
        job_id: job.job_id, step_index: index, orchestrated: true, sync: true,
      });
      expect(stage.status).toBe(200);
      const result = await stage.json();
      if (draft) {
        expect(result).toMatchObject({ publish_policy: 'draft_only', draft_report: { draft_success_count: 30 } });
        expect((await post(`${url}/transition`, {
          step_index: index, module: step.module, execution_id: result.execution_id, action: 'awaiting_publish_confirm',
        })).status).toBe(409);
      }
      expect((await post(`${url}/transition`, {
        step_index: index, module: step.module, execution_id: result.execution_id, action: draft ? 'done' : 'continue',
      })).status).toBe(200);
    }
    const detail = await fetch(`${ctx.baseUrl}/api${url}`, { headers: jsonHeaders() });
    expect(await detail.json()).toMatchObject({
      job: { status: 'done', publish_policy: 'draft_only' },
      draft_report: { draft_success_count: 30, price_range: '¥39 - ¥129', avg_margin_pct: 42 },
    });
    expect((await post(`/stages/M5b_Publish`, { job_id: job.job_id, sync: true })).status).toBe(409);
  });

  it('recovers a saved legacy draft-only result and preserves legacy pending approvals on restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shangjia-publish-policy-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'worker.db');
    const draftOnlyId = 'job_00000000-0000-4000-8000-000000000001';
    const reviewId = 'job_00000000-0000-4000-8000-000000000002';
    const db = new DatabaseSync(dbPath);
    try {
      const legacySchema = fs.readFileSync('schema.sql', 'utf8').replace(/,\n  publish_policy TEXT[^\n]+/, '');
      db.exec(legacySchema);
      const insertJob = db.prepare(`INSERT INTO jobs (job_id, owner_id, raw_prompt, pipeline_json, current_step, status)
        VALUES (?, 'n8n', '夹克', ?, ?, ?)`);
      insertJob.run(draftOnlyId, '[{"module":"M5a_Draft","params":{"publish_after_review":false}}]', 0, 'running');
      insertJob.run(reviewId, '[{"module":"M5a_Draft","params":{}}]', 1, 'awaiting_publish_confirm');
      const { lastInsertRowid } = db.prepare(`INSERT INTO job_step_logs (job_id, step_index, module_name, status)
        VALUES (?, 0, 'M5a_Draft', 'started')`).run(draftOnlyId);
      const draftReport = {
        job_id: draftOnlyId, batch_ids: ['legacy-batch'], shop_count: 1, shop_names: ['旧供货店铺'],
        draft_success_count: 2, draft_failed_count: 1, price_range: '¥40 - ¥60', avg_margin_pct: 38, warnings: [],
      };
      db.prepare('INSERT INTO stage_executions (execution_id, result_json) VALUES (?, ?)').run(lastInsertRowid,
        JSON.stringify({ job_id: draftOnlyId, step_index: 0, module: 'M5a_Draft', status: 'awaiting_publish_confirm',
          summary: {}, draft_report: draftReport }));
    } finally {
      db.close();
    }

    const first = await startServer(mockStageExecutor, { dbPath });
    let newJobId: string;
    try {
      const created = await fetch(`${first.baseUrl}/api/jobs`, {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ keyword: '新夹克' }),
      });
      expect(created.status).toBe(201);
      const job = await created.json();
      expect(job.publish_policy).toBe('manual_review');
      newJobId = job.job_id;
    } finally {
      await first.close();
    }

    const restarted = await startServer(mockStageExecutor, { dbPath });
    cleanups.push(restarted.close);
    const read = async (id: string) => (await fetch(`${restarted.baseUrl}/api/jobs/${id}`, { headers: jsonHeaders() })).json();
    expect((await read(newJobId)).job.publish_policy).toBe('manual_review');
    expect((await read(reviewId)).job).toMatchObject({ publish_policy: 'manual_review', status: 'awaiting_publish_confirm' });
    const legacy = await read(draftOnlyId);
    expect(legacy).toMatchObject({
      job: { publish_policy: 'draft_only', status: 'running' },
      draft_report: { draft_success_count: 2, price_range: '¥40 - ¥60' },
    });
    const recovery = async () => {
      const res = await fetch(`${restarted.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
      expect(res.status).toBe(200);
      return (await res.json()).stages;
    };
    expect(await recovery()).toEqual([{ job_id: draftOnlyId, module: 'M5a_Draft', step_index: 0 }]);
    const replayedStage = await fetch(`${restarted.baseUrl}/api/stages/M5a_Draft`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({
        job_id: draftOnlyId, step_index: 0, orchestrated: true, sync: true,
      }),
    });
    expect(replayedStage.status).toBe(200);
    expect(await replayedStage.json()).toMatchObject({
      execution_id: legacy.steps[0].id,
      publish_policy: 'draft_only',
      draft_report: legacy.draft_report,
    });
    const committed = await fetch(`${restarted.baseUrl}/api/jobs/${draftOnlyId}/transition`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({
        step_index: 0, module: 'M5a_Draft', execution_id: legacy.steps[0].id, action: 'done',
      }),
    });
    expect(committed.status).toBe(200);
    expect(await recovery()).toEqual([]);
    expect(await read(draftOnlyId)).toMatchObject({ job: { status: 'done' }, draft_report: legacy.draft_report });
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

  it('keeps a finished stage current until n8n submits the next task transition', async () => {
    const ctx = await startServer();
    cleanups.push(ctx.close);
    const post = (url: string, payload: unknown) => fetch(`${ctx.baseUrl}/api${url}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
    });
    const { job_id } = await (await post('/jobs', {
      keyword: '卫衣',
      pipeline: [{ module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }],
    })).json();
    const jobsUrl = `/jobs/${job_id}`;
    const read = async () => (await fetch(`${ctx.baseUrl}/api${jobsUrl}`, { headers: jsonHeaders() })).json();

    const skipped = await post('/stages/M3_Sourcing', { job_id, orchestrated: true, sync: true });
    expect(skipped.status).toBe(409);

    const stage = await post('/stages/M1_Discover', { job_id, step_index: 0, orchestrated: true, sync: true });
    expect(stage.status).toBe(200);
    const { execution_id } = await stage.json();
    expect(await read()).toMatchObject({
      job: { status: 'running', current_step: 0 },
      steps: expect.arrayContaining([expect.objectContaining({ module_name: 'M1_Discover', status: 'done' })]),
    });
    expect(execution_id).toEqual(expect.any(Number));
    const decision = { step_index: 0, module: 'M1_Discover', execution_id, action: 'continue' };
    const commit = (body: typeof decision) => post(`${jobsUrl}/transition`, body);
    expect((await commit({ ...decision, execution_id: execution_id + 1 })).status).toBe(409);
    expect((await commit({ ...decision, module: 'M3_Sourcing' })).status).toBe(409);
    expect((await commit({ ...decision, step_index: 1 })).status).toBe(409);
    expect((await commit({ ...decision, action: 'paused_captcha' })).status).toBe(409);
    expect((await read()).job.current_step).toBe(0);
    const committed = await commit(decision);
    expect(committed.status).toBe(200);
    const committedResult = await committed.json();

    const nextStage = await post('/stages/M3_Sourcing', { job_id, step_index: 1, orchestrated: true, sync: true });
    expect(nextStage.status).toBe(200);
    expect((await commit({ ...decision, step_index: 1, module: 'M3_Sourcing', action: 'done' })).status).toBe(409);
    expect(await read()).toMatchObject({ job: { status: 'running', current_step: 1 } });
    const nextExecution = await nextStage.json();
    expect((await commit({
      step_index: 1, module: 'M3_Sourcing', execution_id: nextExecution.execution_id, action: 'done',
    })).status).toBe(200);
    const replay = await commit(decision);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(committedResult);
    expect((await commit({ ...decision, action: 'done' })).status).toBe(409);
    expect(await read()).toMatchObject({ job: { status: 'done' } });
  });

  it('reuses the same stage execution during concurrent dispatch and after Worker restart', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-execution-'));
    cleanups.push(async () => fs.rmSync(tempDir, { recursive: true, force: true }));
    const dbPath = path.join(tempDir, 'worker.db');
    const execute = vi.fn(mockStageExecutor);
    const firstWorker = await startServer(execute, { dbPath });
    const post = (base: string, route: string, payload: unknown) => fetch(`${base}/api${route}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
    });
    let dispatchBody: unknown;
    let completed: Record<string, unknown>;
    try {
      const { job_id } = await (await post(firstWorker.baseUrl, '/jobs', {
        keyword: '卫衣', pipeline: [{ module: 'M1_Discover', params: {} }],
      })).json();
      dispatchBody = { job_id, step_index: 0, orchestrated: true, sync: true };
      const first = post(firstWorker.baseUrl, '/stages/M1_Discover', dispatchBody);
      const duplicate = post(firstWorker.baseUrl, '/stages/M1_Discover', { job_id, step_index: 0, orchestrated: true });
      const [finished, replay] = await Promise.all([first, duplicate]);
      expect(finished.status).toBe(200);
      expect([200, 202]).toContain(replay.status);
      completed = await finished.json();
      expect(await replay.json()).toMatchObject({ execution_id: completed.execution_id });
      const { module, step_index, execution_id } = completed;
      expect((await post(firstWorker.baseUrl, `/jobs/${job_id}/transition`, { module, step_index, execution_id, action: 'done' })).status).toBe(200);
    } finally {
      await firstWorker.close();
    }

    const reopened = await startServer(execute, { dbPath });
    cleanups.push(reopened.close);
    const replay = await post(reopened.baseUrl, '/stages/M1_Discover', dispatchBody);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(completed);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('leaves no completed stage result when the callback cannot be saved', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-atomic-callback-'));
    cleanups.push(async () => fs.rmSync(tempDir, { recursive: true, force: true }));
    const dbPath = path.join(tempDir, 'worker.db');
    const ctx = await startServer(mockStageExecutor, { dbPath, callbackSend: async () => {} });
    cleanups.push(ctx.close);
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER callback_write_failure BEFORE INSERT ON callback_outbox
      BEGIN SELECT RAISE(ABORT, 'simulated callback write failure'); END;`);
    db.close();

    const post = (route: string, payload: unknown) => fetch(`${ctx.baseUrl}/api${route}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
    });
    const { job_id } = await (await post('/jobs', { keyword: '卫衣' })).json();
    const dispatch = { job_id, orchestrated: true, sync: true, resume_url: `${mockN8nBase}-waiting/atomic` };
    expect((await post('/stages/M1_Discover', dispatch)).status).toBe(500);

    const detail = await (await fetch(`${ctx.baseUrl}/api/jobs/${job_id}`, { headers: jsonHeaders() })).json();
    expect(detail.steps.map((step: { status: string }) => step.status)).toEqual(['started']);
  });

  it('serves the pause evidence after n8n commits the stage pause', async () => {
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
        error_msg: '需要完成安全验证',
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
      body: JSON.stringify({ job_id, orchestrated: true, resume_url: `${mockN8nBase}-waiting/2` }),
    });
    await expect.poll(() => delivered.length, { timeout: 2000 }).toBe(1);
    const callback = delivered[0];
    expect(callback.screenshot_path).toBeUndefined();
    const jobUrl = `${ctx.baseUrl}/api/jobs/${job_id}`;
    const before = await (await fetch(jobUrl, { headers: jsonHeaders() })).json();
    expect(before.job).toMatchObject({ status: 'running', current_step: 0 });
    expect(before.pause_id).toBeUndefined();
    expect((await fetch(`${ctx.baseUrl}${String(callback.pause_image_path)}`, { headers: jsonHeaders() })).status).toBe(404);
    const commit = await fetch(`${jobUrl}/transition`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        module: callback.module, step_index: callback.step_index, execution_id: callback.execution_id, action: 'paused_captcha',
      }),
    });
    expect(commit.status).toBe(200);
    expect(await (await fetch(jobUrl, { headers: jsonHeaders() })).json()).toMatchObject({
      job: { status: 'paused_captcha', current_step: 0, error_msg: '需要完成安全验证' },
      pause_id: callback.pause_id,
    });
    const imgRes = await fetch(`${ctx.baseUrl}${String(delivered[0].pause_image_path)}`, {
      headers: { 'X-Worker-Token': testAuth },
    });
    expect(imgRes.status).toBe(200);
    expect(Buffer.from(await imgRes.arrayBuffer()).toString()).toBe('png-bytes');
  });

  it('delivers the discovery timeout to n8n while the device operation settles', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const executing = new Promise<void>(resolve => { entered = resolve; });
    const delivered: unknown[] = [];
    const ctx = await startServer(async req => {
      entered();
      await gate;
      return { ...req, status: 'done', summary: {} };
    }, {
      callbackSend: async (_url, body) => { delivered.push(JSON.parse(body)); },
    });
    cleanups.push(ctx.close);

    try {
      const created = await fetch(`${ctx.baseUrl}/api/jobs`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({
          keyword: '卫衣', pipeline: [{ module: 'M1_Discover', params: { time_limit_minutes: 1 } }],
        }),
      });
      const { job_id } = await created.json();
      const stage = await fetch(`${ctx.baseUrl}/api/stages/M1_Discover`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ job_id, orchestrated: true, resume_url: `${mockN8nBase}-waiting/timeout` }),
      });
      expect(stage.status).toBe(202);
      const { execution_id } = await stage.json();
      await executing;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(delivered).toEqual([expect.objectContaining({
        job_id, execution_id, status: 'failed', error_msg: '抖音选品超时',
      })]);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('publishes the approved batch and waits for the n8n completion transition', async () => {
    const batchId = 'batch_mock_approved';
    const publishedBatches: string[] = [];
    const ctx = await startServer(async req => {
      for (const batch of ctx.store.listJobPublishBatches(req.job_id)) {
        if (batch.status !== 'confirmed') continue;
        publishedBatches.push(batch.batch_id);
        ctx.store.updatePublishBatchStatus(batch.batch_id, 'published');
      }
      return { ...req, status: 'done', summary: {} };
    });
    cleanups.push(ctx.close);
    const post = (url: string, payload: unknown) => fetch(`${ctx.baseUrl}/api${url}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
    });
    const { job_id, pipeline } = await (await post('/jobs', { keyword: '卫衣' })).json();
    ctx.store.upsertSupplierShop({ shop_id: 'mock-shop', shop_url: 'https://shop.example.test' });
    ctx.store.createPublishBatch({
      batch_id: batchId, job_id, supplier_shop_id: 'mock-shop', draft_success_count: 1, draft_failed_count: 0,
      report_json: { erp: 'miaoshou', draft_ids: ['mock-draft'] },
    });
    ctx.store.updateJobStatus(job_id, 'awaiting_publish_confirm', { current_step: pipeline.length });

    const jobUrl = `/jobs/${job_id}`;
    const read = async () => (await fetch(`${ctx.baseUrl}/api${jobUrl}`, { headers: jsonHeaders() })).json();
    const recoveryStages = async () => {
      const response = await fetch(`${ctx.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
      expect(response.status).toBe(200);
      return (await response.json()).stages;
    };
    const dispatch = () => post('/stages/M5b_Publish', { job_id, orchestrated: true, sync: true });
    expect((await dispatch()).status).toBe(409);
    expect((await post(`${jobUrl}/approve-publish`, { batch_ids: [batchId], publish: true })).status).toBe(200);
    expect(await recoveryStages()).toEqual([{ job_id, module: 'M5b_Publish', step_index: pipeline.length }]);
    const stage = await dispatch();
    expect(stage.status).toBe(200);
    const { execution_id, module, step_index, status } = await stage.json();
    expect(publishedBatches).toEqual([batchId]);
    expect((await read()).job.status).toBe('running');
    expect(await recoveryStages()).toEqual([{ job_id, module, step_index }]);
    expect((await post(`${jobUrl}/transition`, { execution_id, module, step_index, action: status })).status).toBe(200);
    expect(await recoveryStages()).toEqual([]);
    expect(await (await dispatch()).json()).toMatchObject({ execution_id, status: 'done' });
    expect(publishedBatches).toEqual([batchId]);
    expect(await read()).toMatchObject({
      job: { status: 'done' },
      batches: [expect.objectContaining({ batch_id: batchId, status: 'published' })],
    });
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
    const now = Math.floor(Date.now() / 1000);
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
