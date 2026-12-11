import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lintN8nWorkflows } from '../../scripts/lint-n8n.js';
import { createCallbackDispatcher } from '../../src/api/callback-dispatcher.js';
import type { ExternalWebhookClient } from '../../src/domain/webhook-auth.js';
import { DeviceRunner, mockStageExecutor, type StageExecutor } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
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
    publishEnabled?: boolean;
    callbackSend?: (url: string, body: string, headers: Record<string, string>) => Promise<void>;
    n8nTrigger?: (url: string, payload: unknown, headers: Record<string, string>) => Promise<void>;
    externalWebhookClients?: ExternalWebhookClient[];
  } = {},
) {
  const store = opts.dbPath ? TaskStore.openWorker(opts.dbPath, 'mock') : new TaskStore(':memory:');
  const runner = new DeviceRunner(store, executor);
  const app = createApp(store, runner, {
    token: testAuth,
    mock: true,
    runScheduler: false,
    publishEnabled: opts.publishEnabled,
    n8nWebhookBaseUrl: mockN8nBase,
    n8nTrigger: opts.n8nTrigger,
    dashboardEnabled: opts.dashboardEnabled ?? false,
    agyBridgeEnabled: false,
    captureDir: opts.captureDir,
    callbackSend: opts.callbackSend,
    externalWebhookClients: opts.externalWebhookClients,
  });
  const server = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, 'localhost', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://localhost:${port}`;
  let closed = false;
  return {
    store,
    baseUrl,
    close: async () => {
      if (closed) return;
      closed = true;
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
    expect(result.files).toBe(9);
    expect(result.webhooks).toEqual(
      expect.arrayContaining([
        'external/start-pipeline',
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
  it('runs Android and Chrome independently and queues a handoff to an occupied device', async () => {
    const ctx = await startServer();
    cleanups.push(ctx.close);
    const post = (route: string, body: unknown) => fetch(`${ctx.baseUrl}/api${route}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body),
    });
    const pipeline = [{ module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }];
    const chrome = 'job_12345678-0000-4000-8000-000000000001';
    const android = 'job_12345678-0000-4000-8000-000000000002';
    for (const id of [chrome, android]) expect((await post('/jobs', { job_id: id, keyword: '并行', pipeline })).status).toBe(201);
    const run = async (id: string, step: number) => {
      const response = await post(`/stages/${pipeline[step].module}`, { job_id: id, step_index: step, orchestrated: true, sync: true });
      expect(response.status).toBe(200);
      return response.json();
    };
    const transition = async (id: string, result: Record<string, unknown>, action: string) => {
      const { step_index, module, execution_id } = result;
      const response = await post(`/jobs/${id}/transition`, { step_index, module, execution_id, action });
      expect(response.status).toBe(200);
      return (await response.json()).job;
    };
    expect(await transition(chrome, await run(chrome, 0), 'continue')).toMatchObject({ status: 'running' });
    const [androidResult, chromeResult] = await Promise.all([run(android, 0), run(chrome, 1)]);
    expect(await transition(android, androidResult, 'continue')).toMatchObject({ status: 'queued', current_step: 1 });
    expect(ctx.store.listRecoverableStages(true)).toEqual([{ job_id: chrome, module: 'M3_Sourcing', step_index: 1 }]);
    expect(await transition(chrome, chromeResult, 'done')).toMatchObject({ status: 'done' });
    expect(ctx.store.listRecoverableStages(true)).toEqual([{ job_id: android, module: 'M3_Sourcing', step_index: 1 }]);
    expect(await transition(android, await run(android, 1), 'done')).toMatchObject({ status: 'done' });
  });

  it.each(['M1_Discover', 'M2_PriceCheck', 'M3_Sourcing', 'M4_Enrich', 'M5a_Draft'] as const)(
    'recovers interrupted %s claims at startup and preserves draft reconciliation',
    async module => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-claim-'));
      cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, 'worker.db');
      const jobId = 'job_12345678-0000-4000-8000-000000000003';
      const first = TaskStore.openWorker(dbPath, 'mock');
      let executionId;
      try {
        first.createJob({ job_id: jobId, owner_id: 'test', raw_prompt: '', pipeline: [{ module, params: {} }] });
        if (module === 'M5a_Draft') {
          first.upsertSupplierShop({ shop_id: 'draft-shop', shop_url: 'https://draft-shop.1688.com' });
          first.insertCandidateItem({ item_id: 'draft-item', job_id: jobId, douyin_title: 'test',
            douyin_price: 100, douyin_sales: 20, image_path: 'image.png' });
          first.updateItemSourcing('draft-item', 'draft-shop', 20);
          first.updateItemEnrichDecision('draft-item', 'qualified', 0.8);
        }
        const stage = first.prepareAtomicStage(jobId, module, undefined, { stepIndex: 0 });
        executionId = first.startStage(stage).attempt;
        if (module === 'M5a_Draft') first.beginDraft(jobId, 'draft-shop', ['draft-source']);
        expect(first.listRecoverableStages(true)).toEqual([]);
      } finally {
        first.close();
      }
      const draftTopProducts = vi.fn();
      const restarted = await startServer(req => req.module === 'M5a_Draft' ?
        createPipelineStageExecutor({
          store: restarted.store,
          mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
          web: { draftTopProducts, search1688ByImage: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch: vi.fn() },
        })(req) : mockStageExecutor(req), { dbPath });
      cleanups.push(restarted.close);
      const recovery = await fetch(`${restarted.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
      expect(await recovery.json()).toEqual({ stages: [{ job_id: jobId, module, step_index: 0 }] });
      const response = await fetch(`${restarted.baseUrl}/api/stages/${module}`, {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: jobId, step_index: 0, orchestrated: true, sync: true }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        execution_id: executionId, status: module === 'M5a_Draft' ? 'awaiting_reconciliation' : 'done',
      });
      expect(draftTopProducts).not.toHaveBeenCalled();
    },
  );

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

  it('triggers stage webhook on confirm_job when running, skips trigger when queued, and recovers step 0 running jobs', async () => {
    const calls: Array<{ url: string; payload: Record<string, unknown> }> = [];
    let failNextTrigger = false;
    const ctx = await startServer(mockStageExecutor, {
      dashboardEnabled: true,
      n8nTrigger: async (url, payload) => {
        if (failNextTrigger) {
          failNextTrigger = false;
          throw new Error('n8n temporarily unreachable');
        }
        calls.push({ url, payload: payload as Record<string, unknown> });
      },
    });
    cleanups.push(ctx.close);

    const getHome = await fetch(`${ctx.baseUrl}/dashboard`);
    const cookie = getHome.headers.get('set-cookie')?.split(';')[0] ?? '';
    const token = cookie.slice('shangjia_operator='.length);
    const ownerId = 'dashboard:' + createHash('sha256').update(token).digest('hex');

    const postAction = (jobId: string, body: Record<string, string>) => fetch(`${ctx.baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });

    ctx.store.createJob({
      job_id: 'dash_confirm_run',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '夹克',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '夹克', limit: 3 } }],
    });
    const confirmRun = await postAction('dash_confirm_run', { action: 'confirm_job' });
    expect(confirmRun.status).toBe(303);
    expect(ctx.store.getJob('dash_confirm_run')?.status).toBe('running');
    expect(calls).toEqual([{
      url: `${mockN8nBase}/stage-m1-discover`,
      payload: { job_id: 'dash_confirm_run', step_index: 0, params: { keyword: '夹克', limit: 3 } },
    }]);

    ctx.store.createJob({
      job_id: 'dash_confirm_queued',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '衬衫',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '衬衫', limit: 2 } }],
    });
    const confirmQueued = await postAction('dash_confirm_queued', { action: 'confirm_job' });
    expect(confirmQueued.status).toBe(303);
    expect(ctx.store.getJob('dash_confirm_queued')?.status).toBe('queued');
    expect(calls).toHaveLength(1);

    ctx.store.updateJobStatus('dash_confirm_run', 'done');
    ctx.store.updateJobStatus('dash_confirm_queued', 'cancelled');

    ctx.store.createJob({
      job_id: 'dash_confirm_recover',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '卫衣',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '卫衣', limit: 4 } }],
    });
    failNextTrigger = true;
    const failedDispatch = await postAction('dash_confirm_recover', { action: 'confirm_job' });
    expect(failedDispatch.status).toBe(502);
    expect(ctx.store.getJob('dash_confirm_recover')?.status).toBe('running');

    const recoveryRes = await fetch(`${ctx.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
    expect(recoveryRes.status).toBe(200);
    expect(await recoveryRes.json()).toEqual({
      stages: [{ job_id: 'dash_confirm_recover', module: 'M1_Discover', step_index: 0 }],
    });
  });

  it('dequeues next ready job on cancel_job, skips M5b_Publish when publishEnabled is false, and recovers on trigger failure', async () => {
    const calls: Array<{ url: string; payload: Record<string, unknown> }> = [];
    let failNextTrigger = false;
    const ctx = await startServer(mockStageExecutor, {
      dashboardEnabled: true,
      publishEnabled: false,
      n8nTrigger: async (url, payload) => {
        if (failNextTrigger) {
          failNextTrigger = false;
          throw new Error('n8n temporarily unreachable');
        }
        calls.push({ url, payload: payload as Record<string, unknown> });
      },
    });
    cleanups.push(ctx.close);

    const getHome = await fetch(`${ctx.baseUrl}/dashboard`);
    const cookie = getHome.headers.get('set-cookie')?.split(';')[0] ?? '';
    const token = cookie.slice('shangjia_operator='.length);
    const ownerId = 'dashboard:' + createHash('sha256').update(token).digest('hex');

    const postAction = (jobId: string, body: Record<string, string>) => fetch(`${ctx.baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });

    ctx.store.createJob({
      job_id: 'dash_paused_1',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '帽子',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '帽子', limit: 5 } }],
    });
    const pause1 = ctx.store.appendStepLog({
      job_id: 'dash_paused_1',
      step_index: 0,
      module_name: 'M1_Discover',
      status: 'paused_captcha',
    });
    ctx.store.updateJobStatus('dash_paused_1', 'paused_captcha', { current_step: 0 });

    ctx.store.createJob({
      job_id: 'dash_queued_m5b',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '待上架',
      pipeline: [{ module: 'M5a_Draft', params: {} }],
      publish_policy: 'manual_review',
    });
    ctx.store.upsertSupplierShop({ shop_id: 'sup_dequeue_skip', shop_url: 'https://sup-dequeue-skip.1688.com' });
    ctx.store.createPublishBatch({
      batch_id: 'batch_dequeue_skip',
      job_id: 'dash_queued_m5b',
      supplier_shop_id: 'sup_dequeue_skip',
      draft_success_count: 1,
      draft_failed_count: 0,
      report_json: { erp: 'miaoshou', draft_ids: ['d-skip-1'] },
    });
    ctx.store.updatePublishBatchStatus('batch_dequeue_skip', 'confirmed', { confirmed_by: ownerId });
    ctx.store.updateJobStatus('dash_queued_m5b', 'queued', { current_step: 1 });

    ctx.store.createJob({
      job_id: 'dash_queued_m1',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '围巾',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '围巾', limit: 3 } }],
    });
    ctx.store.updateJobStatus('dash_queued_m1', 'queued');

    const cancel1 = await postAction('dash_paused_1', {
      action: 'cancel_job',
      step_index: '0',
      pause_id: String(pause1),
    });
    expect(cancel1.status).toBe(303);
    expect(ctx.store.getJob('dash_paused_1')?.status).toBe('cancelled');
    expect(ctx.store.getJob('dash_queued_m5b')?.status).toBe('queued');
    expect(ctx.store.getJob('dash_queued_m1')?.status).toBe('running');
    expect(calls).toEqual([{
      url: `${mockN8nBase}/stage-m1-discover`,
      payload: { job_id: 'dash_queued_m1', step_index: 0, params: { keyword: '围巾', limit: 3 } },
    }]);

    // When n8n is momentarily unreachable on dequeue, cancellation still commits and recovery picks up the running job.
    ctx.store.updateJobStatus('dash_queued_m1', 'done');
    ctx.store.createJob({
      job_id: 'dash_paused_2',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '风衣',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '风衣', limit: 5 } }],
    });
    const pause2 = ctx.store.appendStepLog({
      job_id: 'dash_paused_2',
      step_index: 0,
      module_name: 'M1_Discover',
      status: 'paused_captcha',
    });
    ctx.store.updateJobStatus('dash_paused_2', 'paused_captcha', { current_step: 0 });

    ctx.store.createJob({
      job_id: 'dash_queued_recover',
      source: 'dashboard',
      owner_id: ownerId,
      raw_prompt: '毛衣',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '毛衣', limit: 2 } }],
    });
    ctx.store.updateJobStatus('dash_queued_recover', 'queued');

    failNextTrigger = true;
    const cancel2 = await postAction('dash_paused_2', {
      action: 'cancel_job',
      step_index: '0',
      pause_id: String(pause2),
    });
    expect(cancel2.status).toBe(303);
    expect(ctx.store.getJob('dash_paused_2')?.status).toBe('cancelled');
    expect(ctx.store.getJob('dash_queued_recover')?.status).toBe('running');

    const recoveryRes = await fetch(`${ctx.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
    expect(recoveryRes.status).toBe(200);
    expect(await recoveryRes.json()).toEqual({
      stages: [{ job_id: 'dash_queued_recover', module: 'M1_Discover', step_index: 0 }],
    });
  });

  it('isolates paused device scenes, runs ready stages on the other device, and resumes idempotently', async () => {
    const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-device-pause-'));
    cleanups.push(async () => fs.rmSync(captureDir, { recursive: true, force: true }));

    const executed: string[] = [];
    const triggered: Array<{ url: string; payload: Record<string, unknown> }> = [];
    let pauseAndroidOnce = true;
    let pauseChromeOnce = true;

    const ctx = await startServer(async req => {
      executed.push(`${req.job_id}:${req.module}`);
      if (req.module === 'M1_Discover' && pauseAndroidOnce && req.job_id.endsWith('0001')) {
        pauseAndroidOnce = false;
        const dir = path.join(captureDir, req.job_id);
        fs.mkdirSync(dir, { recursive: true });
        const shot = path.join(dir, 'android-captcha.png');
        fs.writeFileSync(shot, Buffer.from('android-png'));
        return {
          ...req,
          status: 'paused_captcha',
          device: 'android',
          summary: { message: '抖音需要滑块验证', reason: 'security_verification', device: 'android' },
          screenshot_path: shot,
        };
      }
      if (req.module === 'M3_Sourcing' && pauseChromeOnce && req.job_id.endsWith('0004')) {
        pauseChromeOnce = false;
        return {
          ...req,
          status: 'paused_captcha',
          device: 'chrome',
          summary: { message: '1688 需要滑块验证', reason: 'security_verification', device: 'chrome' },
        };
      }
      return mockStageExecutor(req);
    }, {
      captureDir,
      dashboardEnabled: true,
      n8nTrigger: async (url, payload) => {
        triggered.push({ url, payload: payload as Record<string, unknown> });
      },
    });
    cleanups.push(ctx.close);

    const post = (route: string, body: unknown) => fetch(`${ctx.baseUrl}/api${route}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body),
    });
    const getJob = async (id: string) => (await fetch(`${ctx.baseUrl}/api/jobs/${id}`, { headers: jsonHeaders() })).json();
    const recovery = async () => (await (await fetch(`${ctx.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() })).json()).stages;

    const home = await fetch(`${ctx.baseUrl}/dashboard`);
    const cookie = home.headers.get('set-cookie')?.split(';')[0] ?? '';
    const reqId = '11111111-1111-4111-8111-000000000001';
    const createDash = await fetch(`${ctx.baseUrl}/dashboard/jobs`, {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        request_id: reqId, keyword: '夹克', limit: '5', sales_min: '10', sales_max: '1000', margin: '35',
        step_selection: 'yes', sourcing: 'yes',
      }),
    });
    expect(createDash.status).toBe(303);
    const jobA = `job_${reqId}`;

    // Prepare Job B at step 1 (M3_Sourcing) before Job A pauses on Android.
    const jobB = 'job_22222222-2222-4222-8222-000000000002';
    const jobC = 'job_33333333-3333-4333-8333-000000000003';
    const twoStage = [{ module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }];
    expect((await post('/jobs', { job_id: jobB, keyword: 'Chrome寻源', pipeline: twoStage })).status).toBe(201);
    const jobBM1 = await (await post('/stages/M1_Discover', { job_id: jobB, step_index: 0, orchestrated: true, sync: true })).json();
    expect((await post(`/jobs/${jobB}/transition`, {
      step_index: 0, module: 'M1_Discover', execution_id: jobBM1.execution_id, action: 'continue',
    })).status).toBe(200);

    // 1. Job A pauses on Android M1_Discover.
    const pauseStage = await (await post('/stages/M1_Discover', {
      job_id: jobA, step_index: 0, orchestrated: true, sync: true,
    })).json();
    expect(pauseStage).toMatchObject({ status: 'paused_captcha', device: 'android' });
    expect((await post(`/jobs/${jobA}/transition`, {
      step_index: 0, module: 'M1_Discover', execution_id: pauseStage.execution_id, action: 'paused_captcha',
    })).status).toBe(200);

    const detailA = await getJob(jobA);
    expect(detailA.pause).toMatchObject({
      pause_id: pauseStage.pause_id,
      step_index: 0,
      module: 'M1_Discover',
      device: 'android',
      has_screenshot: true,
      pause_image_path: `/api/jobs/${jobA}/pause-image/${pauseStage.pause_id}`,
    });
    const dashHtml = await (await fetch(`${ctx.baseUrl}/dashboard/jobs/${jobA}`, { headers: { Cookie: cookie } })).text();
    expect(dashHtml).toContain('暂停阶段：抖音选品');
    expect(dashHtml).toContain('受影响设备：Android 真机');
    expect(dashHtml).toContain('class="pause-shot"');

    // Re-dispatching paused stage before resume replays saved result without touching Android.
    const beforeResumeReplay = await post('/stages/M1_Discover', {
      job_id: jobA, step_index: 0, orchestrated: true, sync: true,
    });
    expect(beforeResumeReplay.status).toBe(200);
    expect((await beforeResumeReplay.json()).execution_id).toBe(pauseStage.execution_id);
    expect(executed.filter(entry => entry.startsWith(jobA))).toEqual([`${jobA}:M1_Discover`]);

    // 2. While Android is paused, Chrome stage on Job B executes, while another Android job C stays queued.
    expect((await post('/jobs', { job_id: jobC, keyword: 'Android排队', pipeline: [{ module: 'M1_Discover', params: {} }] })).status).toBe(201);

    const chromeRun = await post('/stages/M3_Sourcing', { job_id: jobB, step_index: 1, orchestrated: true, sync: true });
    expect(chromeRun.status).toBe(200);
    const chromeRes = await chromeRun.json();
    expect(chromeRes.status).toBe('done');
    expect((await post(`/jobs/${jobB}/transition`, {
      step_index: 1, module: 'M3_Sourcing', execution_id: chromeRes.execution_id, action: 'done',
    })).status).toBe(200);

    const androidBlocked = await post('/stages/M1_Discover', { job_id: jobC, step_index: 0, orchestrated: true });
    expect(androidBlocked.status).toBe(202);
    expect(await androidBlocked.json()).toMatchObject({
      accepted: true, queued: true, callback_configured: false, blocked_by_device: 'android',
    });
    expect(await recovery()).toEqual([]);

    // 3. Duplicate resume on Dashboard only succeeds once and creates one resumed execution.
    const resumeForm = {
      method: 'POST', redirect: 'manual' as const,
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'resume_captcha', step_index: '0', pause_id: String(pauseStage.pause_id) }),
    };
    const [resume1, resume2] = await Promise.all([
      fetch(`${ctx.baseUrl}/dashboard/jobs/${jobA}/action`, resumeForm),
      fetch(`${ctx.baseUrl}/dashboard/jobs/${jobA}/action`, resumeForm),
    ]);
    expect([resume1.status, resume2.status].sort()).toEqual([303, 409]);
    expect(triggered.filter(t => t.url.endsWith('/stage-m1-discover'))).toHaveLength(1);
    expect((await getJob(jobA)).steps.filter((s: { status: string }) => s.status === 'resumed')).toHaveLength(1);

    const resumedM1 = await (await post('/stages/M1_Discover', {
      job_id: jobA, step_index: 0, orchestrated: true, sync: true,
    })).json();
    expect(resumedM1.status).toBe('done');
    expect((await post(`/jobs/${jobA}/transition`, {
      step_index: 0, module: 'M1_Discover', execution_id: resumedM1.execution_id, action: 'continue',
    })).status).toBe(200);
    const nextM3 = await (await post('/stages/M3_Sourcing', {
      job_id: jobA, step_index: 1, orchestrated: true, sync: true,
    })).json();
    expect((await post(`/jobs/${jobA}/transition`, {
      step_index: 1, module: 'M3_Sourcing', execution_id: nextM3.execution_id, action: 'done',
    })).status).toBe(200);

    // Once Job A leaves paused_captcha and finishes, Job C becomes recoverable.
    expect(await recovery()).toEqual([{ job_id: jobC, module: 'M1_Discover', step_index: 0 }]);
    const jobCRun = await (await post('/stages/M1_Discover', { job_id: jobC, step_index: 0, orchestrated: true, sync: true })).json();
    expect((await post(`/jobs/${jobC}/transition`, {
      step_index: 0, module: 'M1_Discover', execution_id: jobCRun.execution_id, action: 'done',
    })).status).toBe(200);

    // 4. Reverse direction: Chrome pause blocks Chrome while allowing Android ready stage.
    const jobD = 'job_44444444-4444-4444-8444-000000000004';
    const jobE = 'job_55555555-5555-4555-8555-000000000005';
    const jobF = 'job_66666666-6666-4666-8666-000000000006';
    expect((await post('/jobs', { job_id: jobD, keyword: 'Chrome暂停', pipeline: twoStage })).status).toBe(201);
    expect((await post('/jobs', { job_id: jobE, keyword: 'Android可执行', pipeline: [{ module: 'M1_Discover', params: {} }] })).status).toBe(201);
    expect((await post('/jobs', { job_id: jobF, keyword: 'Chrome排队', pipeline: twoStage })).status).toBe(201);

    for (const id of [jobD, jobF]) {
      const m1 = await (await post('/stages/M1_Discover', { job_id: id, step_index: 0, orchestrated: true, sync: true })).json();
      expect((await post(`/jobs/${id}/transition`, {
        step_index: 0, module: 'M1_Discover', execution_id: m1.execution_id, action: 'continue',
      })).status).toBe(200);
    }

    const pauseChrome = await (await post('/stages/M3_Sourcing', { job_id: jobD, step_index: 1, orchestrated: true, sync: true })).json();
    expect((await post(`/jobs/${jobD}/transition`, {
      step_index: 1, module: 'M3_Sourcing', execution_id: pauseChrome.execution_id, action: 'paused_captcha',
    })).status).toBe(200);
    expect((await getJob(jobD)).pause).toMatchObject({ module: 'M3_Sourcing', device: 'chrome', has_screenshot: false });

    const androidReady = await (await post('/stages/M1_Discover', { job_id: jobE, step_index: 0, orchestrated: true, sync: true })).json();
    expect(androidReady.status).toBe('done');
    expect((await post(`/jobs/${jobE}/transition`, {
      step_index: 0, module: 'M1_Discover', execution_id: androidReady.execution_id, action: 'done',
    })).status).toBe(200);

    const chromeBlocked = await post('/stages/M3_Sourcing', { job_id: jobF, step_index: 1, orchestrated: true });
    expect(chromeBlocked.status).toBe(202);
    expect(await chromeBlocked.json()).toMatchObject({ queued: true, blocked_by_device: 'chrome' });
  });

  it('enforces scoped publish authorizations, blocks when publishEnabled is false, handles scope drifts, and reuses authorization on retry', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-scoped-publish-'));
    const dbPath = path.join(dbDir, 'scoped.db');
    cleanups.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    let targetShop = 'shop-target-1';
    let failBeforeSubmitOnce = false;
    const submitted: Array<{ jobId: string; batchId: string; draftIds: string[]; targetShopId?: string }> = [];

    const web = {
      async search1688ByImage() { return []; },
      matchedOfferTarget: () => targetShop,
      async draftTopProducts() { throw new Error('unused'); },
      async publishDraftBatch(input: {
        jobId: string; batchId: string; draftIds: string[]; targetShopId?: string; beforeSubmit(): void;
      }) {
        if (failBeforeSubmitOnce) {
          failBeforeSubmitOnce = false;
          throw new Error('ERP 草稿箱响应超时');
        }
        input.beforeSubmit();
        submitted.push({
          jobId: input.jobId,
          batchId: input.batchId,
          draftIds: [...input.draftIds],
          targetShopId: input.targetShopId,
        });
        return { published_ids: input.draftIds };
      },
      async verifyPublished(input: { draftIds: string[] }) {
        return input.draftIds;
      },
    };

    let ctxRef: Awaited<ReturnType<typeof startServer>> | undefined;
    const ctx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: ctxRef!.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web,
      })(req);
    }, { dbPath, publishEnabled: true });
    ctxRef = ctx;
    cleanups.push(ctx.close);

    const post = (url: string, payload: unknown) => fetch(`${ctx.baseUrl}/api${url}`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
    });
    const getJob = async (jobId: string) => (await (await fetch(`${ctx.baseUrl}/api/jobs/${jobId}`, {
      headers: jsonHeaders(),
    })).json());

    const seedMatchedBatch = (
      jobId: string,
      batchId: string,
      shopId: string,
      draftIds: string[],
      sourceOffset: number,
      shopTarget = 'shop-target-1',
    ) => {
      const sourceIds = draftIds.map((_, i) => `1016023091${String(sourceOffset + i).padStart(3, '0')}`);
      const items = sourceIds.map((source_id, i) => ({
        source_id,
        status: 'draft' as const,
        product_id: draftIds[i],
      }));
      ctx.store.upsertSupplierShop({ shop_id: shopId, shop_name: `店-${shopId}`, shop_url: `https://${shopId}.1688.com` });
      ctx.store.beginMatchedDraft(jobId, shopId, shopTarget, sourceIds);
      ctx.store.finishDraft(jobId, shopId, {
        erp: 'doudian',
        target_shop_id: shopTarget,
        draft_ids: draftIds,
        draft_success_count: draftIds.length,
        draft_failed_count: 0,
        items,
      });
      ctx.store.createPublishBatch({
        batch_id: batchId,
        job_id: jobId,
        supplier_shop_id: shopId,
        draft_success_count: draftIds.length,
        draft_failed_count: 0,
        report_json: {
          shop_name: `店-${shopId}`,
          erp: 'doudian',
          draft_ids: draftIds,
          target_shop_id: shopTarget,
          items,
        },
      });
    };

    // 1. Subset approval publishes ONLY approved draftIds; duplicate approval returns 409.
    const job1 = 'job_a1111111-1111-4111-8111-000000000001';
    const pipeline = [
      { module: 'M1_Discover', params: {} },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M4_Enrich', params: {} },
      { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];
    const stepIdx = pipeline.length;
    expect((await post('/jobs', { job_id: job1, keyword: '子集审批', pipeline })).status).toBe(201);
    seedMatchedBatch(job1, 'batch_sub_1', 'sup-sub-1', ['draft-1', 'draft-2'], 100);
    ctx.store.updateJobStatus(job1, 'awaiting_publish_confirm', { current_step: stepIdx });

    const approveSub = await post(`/jobs/${job1}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_sub_1', target_shop_id: 'shop-target-1', draft_ids: ['draft-1'] }],
    });
    expect(approveSub.status).toBe(200);
    expect(await approveSub.json()).toMatchObject({
      accepted: true,
      batch_ids: ['batch_sub_1'],
      authorizations: [expect.objectContaining({ batch_id: 'batch_sub_1', draft_ids: ['draft-1'] })],
    });
    // Duplicate approval must not succeed or expand scope.
    expect((await post(`/jobs/${job1}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_sub_1', target_shop_id: 'shop-target-1', draft_ids: ['draft-1', 'draft-2'] }],
    })).status).toBe(409);

    const m5bSub = await (await post('/stages/M5b_Publish', { job_id: job1, orchestrated: true, sync: true })).json();
    expect(m5bSub.status).toBe('done');
    expect(submitted).toEqual([{
      jobId: job1, batchId: 'batch_sub_1', draftIds: ['draft-1'], targetShopId: 'shop-target-1',
    }]);
    expect((await post(`/jobs/${job1}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: m5bSub.execution_id, action: 'done',
    })).status).toBe(200);
    expect((await getJob(job1)).job.status).toBe('done');

    // 2. Retry within authorized scope reuses authorization after pre-submit failure.
    submitted.length = 0;
    const job2 = 'job_a2222222-2222-4222-8222-000000000002';
    expect((await post('/jobs', { job_id: job2, keyword: '范围重试', pipeline })).status).toBe(201);
    seedMatchedBatch(job2, 'batch_retry_1', 'sup-retry-1', ['r1', 'r2'], 200);
    ctx.store.updateJobStatus(job2, 'awaiting_publish_confirm', { current_step: stepIdx });
    expect((await post(`/jobs/${job2}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_retry_1', target_shop_id: 'shop-target-1', draft_ids: ['r1'] }],
    })).status).toBe(200);

    failBeforeSubmitOnce = true;
    const failRun = await (await post('/stages/M5b_Publish', { job_id: job2, orchestrated: true, sync: true })).json();
    expect(failRun.status).toBe('failed');
    expect((await post(`/jobs/${job2}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: failRun.execution_id, action: 'failed', reason: failRun.error_msg,
    })).status).toBe(200);
    expect(ctx.store.applyJobAction(ctx.store.getJob(job2)!, 'retry_failed', {
      review_id: ctx.store.currentFailureId(ctx.store.getJob(job2)!),
    }, false)).toBe(true);
    const retryRun = await (await post('/stages/M5b_Publish', { job_id: job2, orchestrated: true, sync: true })).json();
    expect(retryRun.status).toBe('done');
    expect(submitted).toEqual([{
      jobId: job2, batchId: 'batch_retry_1', draftIds: ['r1'], targetShopId: 'shop-target-1',
    }]);

    expect((await post(`/jobs/${job2}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: retryRun.execution_id, action: 'done',
    })).status).toBe(200);

    // 3. Scope drift (added draft + runtime target shop change + unapproved batch) blocks submission and requires re-confirmation.
    submitted.length = 0;
    const job3 = 'job_a3333333-3333-4333-8333-000000000003';
    expect((await post('/jobs', { job_id: job3, keyword: '范围漂移', pipeline })).status).toBe(201);
    seedMatchedBatch(job3, 'batch_drift_1', 'sup-drift-1', ['d1', 'd2'], 300);
    ctx.store.updateJobStatus(job3, 'awaiting_publish_confirm', { current_step: stepIdx });
    expect((await post(`/jobs/${job3}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_drift_1', target_shop_id: 'shop-target-1', draft_ids: ['d1'] }],
    })).status).toBe(200);

    // Inject a post-approval added draft ('d3') into report_json.
    const rawDb = new DatabaseSync(dbPath);
    const currentBatch = ctx.store.getPublishBatch('batch_drift_1')!;
    const report = JSON.parse(currentBatch.report_json!);
    report.draft_ids = ['d1', 'd2', 'd3'];
    report.items.push({ source_id: '1016023091599', status: 'draft', product_id: 'd3' });
    rawDb.prepare(`
      UPDATE publish_batches SET draft_success_count = 3, report_json = ? WHERE batch_id = ?
    `).run(JSON.stringify(report), 'batch_drift_1');
    rawDb.prepare(`
      UPDATE draft_attempts SET source_ids = ?, receipt = ? WHERE job_id = ? AND shop_id = ?
    `).run(
      JSON.stringify(['1016023091300', '1016023091301', '1016023091599']),
      JSON.stringify({ erp: 'doudian', target_shop_id: 'shop-target-1', draft_ids: ['d1', 'd2', 'd3'], draft_success_count: 3, draft_failed_count: 0, items: report.items }),
      job3,
      'sup-drift-1',
    );
    rawDb.close();

    const driftRun = await (await post('/stages/M5b_Publish', { job_id: job3, orchestrated: true, sync: true })).json();
    expect(driftRun.status).toBe('awaiting_publish_confirm');
    expect(driftRun.summary.scope_drifts).toEqual([
      expect.objectContaining({ batch_id: 'batch_drift_1', reason: 'added_drafts', unapproved_draft_ids: ['d3'] }),
    ]);
    expect(submitted).toEqual([]);
    expect((await post(`/jobs/${job3}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: driftRun.execution_id, action: 'awaiting_publish_confirm',
    })).status).toBe(200);
    expect((await getJob(job3)).publish_scope_drifts).toEqual([
      expect.objectContaining({ reason: 'added_drafts', unapproved_draft_ids: ['d3'] }),
    ]);

    // Re-confirm with d1 + d3, then test runtime target shop drift.
    expect((await post(`/jobs/${job3}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_drift_1', target_shop_id: 'shop-target-1', draft_ids: ['d1', 'd3'] }],
    })).status).toBe(200);

    targetShop = 'shop-target-2';
    const shopDriftRun = await (await post('/stages/M5b_Publish', { job_id: job3, orchestrated: true, sync: true })).json();
    expect(shopDriftRun.status).toBe('awaiting_publish_confirm');
    expect(shopDriftRun.summary.scope_drifts).toEqual([
      expect.objectContaining({ batch_id: 'batch_drift_1', reason: 'target_shop_changed', expected_target_shop_id: 'shop-target-1', actual_target_shop_id: 'shop-target-2' }),
    ]);
    expect(submitted).toEqual([]);
    expect((await post(`/jobs/${job3}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: shopDriftRun.execution_id, action: 'awaiting_publish_confirm',
    })).status).toBe(200);

    // Align target shop back and add an unapproved second batch to verify unapproved_batch drift.
    targetShop = 'shop-target-1';
    expect((await post(`/jobs/${job3}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_drift_1', target_shop_id: 'shop-target-1', draft_ids: ['d1', 'd3'] }],
    })).status).toBe(200);
    ctx.store.upsertSupplierShop({ shop_id: 'sup-drift-2', shop_url: 'https://sup-drift-2.1688.com' });
    ctx.store.createPublishBatch({
      batch_id: 'batch_drift_extra',
      job_id: job3,
      supplier_shop_id: 'sup-drift-2',
      draft_success_count: 1,
      draft_failed_count: 0,
      report_json: { erp: 'miaoshou', draft_ids: ['extra-1'] },
    });
    const extraBatchRun = await (await post('/stages/M5b_Publish', { job_id: job3, orchestrated: true, sync: true })).json();
    expect(extraBatchRun.status).toBe('awaiting_publish_confirm');
    expect(extraBatchRun.summary.scope_drifts).toEqual([
      expect.objectContaining({ batch_id: 'batch_drift_extra', reason: 'unapproved_batch', unapproved_draft_ids: ['extra-1'] }),
    ]);
    expect(submitted).toEqual([]);
    expect((await post(`/jobs/${job3}/transition`, {
      step_index: stepIdx, module: 'M5b_Publish', execution_id: extraBatchRun.execution_id, action: 'awaiting_publish_confirm',
    })).status).toBe(200);

    // Re-confirm selecting only batch_drift_1 (cancelling batch_drift_extra), then publish succeeds cleanly.
    expect((await post(`/jobs/${job3}/approve-publish`, {
      publish: true,
      scopes: [{ batch_id: 'batch_drift_1', target_shop_id: 'shop-target-1', draft_ids: ['d1', 'd3'] }],
    })).status).toBe(200);
    const okAfterReconfirm = await (await post('/stages/M5b_Publish', { job_id: job3, orchestrated: true, sync: true })).json();
    expect(okAfterReconfirm.status).toBe('done');
    expect(submitted).toEqual([{
      jobId: job3, batchId: 'batch_drift_1', draftIds: ['d1', 'd3'], targetShopId: 'shop-target-1',
    }]);
    expect(ctx.store.getPublishBatch('batch_drift_extra')?.status).toBe('cancelled');

    // 4. publishEnabled=false blocks approved dispatch, recovery, and direct executor execution.
    await ctx.close();
    const disabledCtx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: disabledCtx.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web,
        publishEnabled: false,
      })(req);
    }, { dbPath, publishEnabled: false });
    cleanups.push(disabledCtx.close);

    const job4 = 'job_a4444444-4444-4444-8444-000000000004';
    disabledCtx.store.createJob({
      job_id: job4, source: 'integration', owner_id: 'n8n', raw_prompt: '开关关闭阻止', pipeline: [{ module: 'M5a_Draft', params: {} }],
    });
    disabledCtx.store.upsertSupplierShop({ shop_id: 'sup-disabled', shop_url: 'https://sup-disabled.1688.com' });
    disabledCtx.store.createPublishBatch({
      batch_id: 'batch_disabled', job_id: job4, supplier_shop_id: 'sup-disabled',
      draft_success_count: 1, draft_failed_count: 0, report_json: { erp: 'miaoshou', draft_ids: ['dis-1'] },
    });
    disabledCtx.store.updateJobStatus(job4, 'awaiting_publish_confirm', { current_step: 1 });
    expect(disabledCtx.store.resolveDraftApproval(job4, ['batch_disabled'], 'n8n', true)).toBe(true);

    const recRes = await fetch(`${disabledCtx.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
    expect((await recRes.json()).stages).toEqual([]);
    const blockedDispatch = await fetch(`${disabledCtx.baseUrl}/api/stages/M5b_Publish`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: job4, orchestrated: true, sync: true }),
    });
    expect(blockedDispatch.status).toBe(409);

    submitted.length = 0;
    const blockedDirect = await createPipelineStageExecutor({
      store: disabledCtx.store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web,
      publishEnabled: false,
    })({ job_id: job4, step_index: 1, module: 'M5b_Publish', params: {} });
    expect(blockedDirect.status).toBe('awaiting_reconciliation');
    expect(submitted).toEqual([]);
  });

  it('ignores spoofed source: dashboard on POST /api/jobs and denies dashboard control', async () => {
    const ctx = await startServer(mockStageExecutor, { dashboardEnabled: true });
    cleanups.push(ctx.close);

    const spoofRes = await fetch(`${ctx.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        source: 'dashboard',
        owner_id: 'dashboard:' + 'ab'.repeat(32),
        keyword: '伪造来源任务',
      }),
    });
    expect(spoofRes.status).toBe(201);
    const spoofJob = await spoofRes.json();
    expect(spoofJob.source).toBe('integration');

    const actionRes = await fetch(`${ctx.baseUrl}/dashboard/jobs/${spoofJob.job_id}/action`, {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3100',
        Cookie: 'shangjia_operator=' + 'cd'.repeat(32),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ action: 'confirm_job' }).toString(),
    });
    expect(actionRes.status).toBe(403);
  });

  it('recovers interrupted publish from checkpoint, verifies items first, retries only confirmed unsubmitted items, and prevents duplicate submission', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-t06-checkpoint-'));
    const dbPath = path.join(dbDir, 't06.db');
    cleanups.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    const jobId = 'job_06111111-1111-4111-8111-000000000001';
    const batchId = 'batch_t06_1';
    const targetShop = 'target-shop-t06';
    const draftIds = ['d1', 'd2', 'd3', 'd4'];
    const pipeline = [
      { module: 'M1_Discover' as const, params: {} },
      { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];

    // Phase 1: Seed approved batch, claim M5b_Publish, persist pre-submit checkpoint, and close without completeStage (simulating crash mid-submit).
    const worker1 = await startServer(mockStageExecutor, { dbPath, publishEnabled: true });
    try {
      const post1 = (url: string, payload: unknown) => fetch(`${worker1.baseUrl}/api${url}`, {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify(payload),
      });
      expect((await post1('/jobs', { job_id: jobId, keyword: '中断恢复', pipeline })).status).toBe(201);
      const sourceIds = draftIds.map((_, i) => `1016023092${String(100 + i)}`);
      const items = sourceIds.map((source_id, i) => ({
        source_id, status: 'draft' as const, product_id: draftIds[i],
      }));
      worker1.store.upsertSupplierShop({ shop_id: 'sup_t06', shop_name: '中断测试供应链', shop_url: 'https://sup-t06.1688.com' });
      worker1.store.beginMatchedDraft(jobId, 'sup_t06', targetShop, sourceIds);
      worker1.store.finishDraft(jobId, 'sup_t06', {
        erp: 'doudian', target_shop_id: targetShop, draft_ids: draftIds, draft_success_count: 4, draft_failed_count: 0, items,
      });
      worker1.store.createPublishBatch({
        batch_id: batchId, job_id: jobId, supplier_shop_id: 'sup_t06', draft_success_count: 4, draft_failed_count: 0,
        report_json: { shop_name: '中断测试供应链', erp: 'doudian', draft_ids: draftIds, target_shop_id: targetShop, items },
      });
      worker1.store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: pipeline.length });
      expect((await post1(`/jobs/${jobId}/approve-publish`, {
        publish: true,
        scopes: [{ batch_id: batchId, target_shop_id: targetShop, draft_ids: draftIds }],
      })).status).toBe(200);

      const dispatchReq = worker1.store.prepareAtomicStage(jobId, 'M5b_Publish', undefined, { stepIndex: pipeline.length });
      worker1.store.startStage(dispatchReq);
      worker1.store.recordPublishSubmitCheckpoint(jobId, batchId, targetShop, draftIds);
      expect(worker1.store.getPublishCheckpoint(batchId)?.attempt_no).toBe(1);
    } finally {
      await worker1.close();
    }

    // Phase 2: Restart Worker on same DB -> releases interrupted claim -> verify-first + selective retry -> duplicate dispatch safe.
    const verifyCalls: string[][] = [];
    const submitCalls: string[][] = [];
    let worker2Ref: Awaited<ReturnType<typeof startServer>> | undefined;
    const worker2 = await startServer(async req => {
      return createPipelineStageExecutor({
        store: worker2Ref!.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => targetShop,
          draftTopProducts: vi.fn(),
          async verifyPublished(input) {
            verifyCalls.push([...input.draftIds]);
            return {
              items: [
                { draft_id: 'd1', status: 'published', douyin_product_id: 'dy-pub-d1', evidence: '已上架列表命中 dy-pub-d1' },
                { draft_id: 'd2', status: 'failed', reason: '主图违规', retryable: false, evidence: '抖店审核驳回不可重提' },
                { draft_id: 'd3', status: 'not_submitted', reason: '未到达提交节点', evidence: '草稿仍在列表且无提交流水' },
                { draft_id: 'd4', status: 'unverified', evidence: '单次列表未查到，待人工对账' },
              ],
            };
          },
          async publishDraftBatch(input) {
            input.beforeSubmit();
            submitCalls.push([...input.draftIds]);
            return {
              published_ids: ['d3'],
              items: [{ draft_id: 'd3', status: 'published', douyin_product_id: 'dy-pub-d3', evidence: '重提后上架' }],
            };
          },
        },
        publishEnabled: true,
      })(req);
    }, { dbPath, dashboardEnabled: true, publishEnabled: true });
    worker2Ref = worker2;
    cleanups.push(worker2.close);

    const recRes = await fetch(`${worker2.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() });
    expect((await recRes.json()).stages).toEqual([{ job_id: jobId, module: 'M5b_Publish', step_index: pipeline.length }]);

    const syncDispatch = fetch(`${worker2.baseUrl}/api/stages/M5b_Publish`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: jobId, orchestrated: true, sync: true }),
    });
    const dupDispatch = fetch(`${worker2.baseUrl}/api/stages/M5b_Publish`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: jobId, orchestrated: true }),
    });
    const [firstRes, secondRes] = await Promise.all([syncDispatch, dupDispatch]);
    expect(firstRes.status).toBe(200);
    expect([200, 202]).toContain(secondRes.status);
    const firstBody = await firstRes.json();
    const secondBody = await secondRes.json();
    expect(secondBody.execution_id).toBe(firstBody.execution_id);
    expect(firstBody.status).toBe('awaiting_reconciliation');

    // Verify first ran once on all 4 items; only d3 (confirmed not_submitted) was re-submitted!
    expect(verifyCalls).toEqual([['d1', 'd2', 'd3', 'd4']]);
    expect(submitCalls).toEqual([['d3']]);
    expect(worker2.store.getPublishCheckpoint(batchId)?.attempt_no).toBe(2);

    expect((await fetch(`${worker2.baseUrl}/api/jobs/${jobId}/transition`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        step_index: pipeline.length,
        module: 'M5b_Publish',
        execution_id: firstBody.execution_id,
        action: 'awaiting_reconciliation',
      }),
    })).status).toBe(200);

    const jobData = await (await fetch(`${worker2.baseUrl}/api/jobs/${jobId}`, { headers: jsonHeaders() })).json();
    expect(jobData.job.status).toBe('awaiting_reconciliation');
    expect(jobData.publish_report).toMatchObject({
      status: 'in_progress',
      counts: { total: 4, published: 2, failed: 1, unverified: 1, pending: 0 },
    });
    expect(jobData.publish_items).toEqual(expect.arrayContaining([
      expect.objectContaining({ draft_id: 'd1', status: 'published', douyin_product_id: 'dy-pub-d1' }),
      expect.objectContaining({ draft_id: 'd2', status: 'failed', failure_reason: '主图违规', retryable: false }),
      expect.objectContaining({ draft_id: 'd3', status: 'published', douyin_product_id: 'dy-pub-d3' }),
      expect.objectContaining({ draft_id: 'd4', status: 'unverified' }),
    ]));

    const dashHtml = await (await fetch(`${worker2.baseUrl}/dashboard/jobs/${jobId}`, {
      headers: { Host: '127.0.0.1:3100' },
    })).text();
    expect(dashHtml).toContain('上架结果报表');
    expect(dashHtml).toContain('过程结果');
    expect(dashHtml).toContain('已核实上架（2 件）');
    expect(dashHtml).toContain('dy-pub-d1');
    expect(dashHtml).toContain('明确失败（1 件）');
    expect(dashHtml).toContain('主图违规');
    expect(dashHtml).toContain('待核实（1 件）');
  });

  it('continues other ready batches when one batch enters awaiting_reconciliation without resubmitting unverified items', async () => {
    const jobId = 'job_08111111-1111-4111-8111-000000000001';
    const targetShop = 'target-shop-multi-1';
    const pipeline = [
      { module: 'M1_Discover' as const, params: {} },
      { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];
    vi.stubEnv('DOUDIAN_PUBLISH_MERGE_BATCHES', 'false');
    cleanups.push(async () => { vi.unstubAllEnvs(); });
    const batchA = `${jobId}_shop_sup_a`;
    const batchB = `${jobId}_shop_sup_b`;
    const submitCalls: Array<{ batchId: string; draftIds: string[] }> = [];
    const verifyCalls: Array<{ batchId: string; draftIds: string[] }> = [];

    let ctxRef: Awaited<ReturnType<typeof startServer>> | undefined;
    const ctx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: ctxRef!.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => targetShop,
          draftTopProducts: vi.fn(),
          async verifyPublished(input) {
            verifyCalls.push({ batchId: input.batchId, draftIds: [...input.draftIds] });
            return [];
          },
          async publishDraftBatch(input) {
            submitCalls.push({ batchId: input.batchId, draftIds: [...input.draftIds] });
            input.beforeSubmit();
            if (input.batchId === batchA) {
              throw new Error('批次 A 点击上架后网络断开');
            }
            return {
              published_ids: input.draftIds,
              items: input.draftIds.map(id => ({
                draft_id: id,
                status: 'published' as const,
                douyin_product_id: `dy-${id}`,
                evidence: `批次 B 回执确认 ${id}`,
              })),
            };
          },
        },
        publishEnabled: true,
      })(req);
    });
    ctxRef = ctx;
    cleanups.push(ctx.close);

    const post = (p: string, body: unknown) =>
      fetch(`${ctx.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });

    expect((await post('/jobs', { job_id: jobId, owner_id: 'ou_multi', keyword: '多批次夹克', pipeline })).status).toBe(201);
    ctx.store.upsertSupplierShop({ shop_id: 'sup_a', shop_name: '一号供应链', shop_url: 'https://sup-a.1688.com' });
    ctx.store.upsertSupplierShop({ shop_id: 'sup_b', shop_name: '二号供应链', shop_url: 'https://sup-b.1688.com' });
    const srcA = ['101608110001', '101608110002'];
    const itemsA = [
      { source_id: srcA[0], status: 'draft' as const, product_id: 'da1' },
      { source_id: srcA[1], status: 'draft' as const, product_id: 'da2' },
    ];
    ctx.store.beginMatchedDraft(jobId, 'sup_a', targetShop, srcA);
    ctx.store.finishDraft(jobId, 'sup_a', {
      erp: 'doudian', target_shop_id: targetShop, draft_ids: ['da1', 'da2'], draft_success_count: 2, draft_failed_count: 0, items: itemsA,
    });
    const srcB = ['101608110003', '101608110004'];
    const itemsB = [
      { source_id: srcB[0], status: 'draft' as const, product_id: 'db1' },
      { source_id: srcB[1], status: 'draft' as const, product_id: 'db2' },
    ];
    ctx.store.beginMatchedDraft(jobId, 'sup_b', targetShop, srcB);
    ctx.store.finishDraft(jobId, 'sup_b', {
      erp: 'doudian', target_shop_id: targetShop, draft_ids: ['db1', 'db2'], draft_success_count: 2, draft_failed_count: 0, items: itemsB,
    });
    ctx.store.createPublishBatch({
      batch_id: batchA, job_id: jobId, supplier_shop_id: 'sup_a', draft_success_count: 2, draft_failed_count: 0,
      report_json: { shop_name: '一号供应链', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['da1', 'da2'], items: itemsA },
    });
    ctx.store.createPublishBatch({
      batch_id: batchB, job_id: jobId, supplier_shop_id: 'sup_b', draft_success_count: 2, draft_failed_count: 0,
      report_json: { shop_name: '二号供应链', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['db1', 'db2'], items: itemsB },
    });
    ctx.store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: pipeline.length });
    expect((await post(`/jobs/${jobId}/approve-publish`, {
      publish: true,
      scopes: [
        { batch_id: batchA, target_shop_id: targetShop, draft_ids: ['da1', 'da2'] },
        { batch_id: batchB, target_shop_id: targetShop, draft_ids: ['db1', 'db2'] },
      ],
    })).status).toBe(200);

    const run1 = await post('/stages/M5b_Publish', { job_id: jobId, orchestrated: true, sync: true });
    expect(run1.status).toBe(200);
    const res1 = await run1.json();
    expect(res1.status).toBe('awaiting_reconciliation');
    expect(res1.summary.completed_batches).toEqual([batchB]);

    // Batch B submitted & published while Batch A stayed publishing with unverified items.
    expect(submitCalls).toEqual([
      { batchId: batchA, draftIds: ['da1', 'da2'] },
      { batchId: batchB, draftIds: ['db1', 'db2'] },
    ]);
    expect(ctx.store.getPublishBatch(batchA)?.status).toBe('publishing');
    expect(ctx.store.getPublishBatch(batchB)?.status).toBe('published');
    expect(ctx.store.getPublishReport(jobId)).toMatchObject({
      status: 'in_progress',
      counts: { total: 4, published: 2, failed: 0, unverified: 2, pending: 0 },
    });

    expect((await post(`/jobs/${jobId}/transition`, {
      step_index: pipeline.length, module: 'M5b_Publish', execution_id: res1.execution_id, action: 'awaiting_reconciliation',
    })).status).toBe(200);

    // Re-trigger verify without resolving batch A -> verify runs ONLY on batch A, NO re-submission happens!
    expect(ctx.store.applyJobAction(
      ctx.store.getJob(jobId)!,
      'reconcile_publish',
      { review_id: ctx.store.latestLogId(jobId)! },
      false,
    )).toBe(true);
    const run2 = await post('/stages/M5b_Publish', { job_id: jobId, orchestrated: true, sync: true });
    expect(run2.status).toBe(200);
    const res2 = await run2.json();
    expect(res2.status).toBe('awaiting_reconciliation');
    expect(verifyCalls).toEqual([{ batchId: batchA, draftIds: ['da1', 'da2'] }]);
    expect(submitCalls).toHaveLength(2);
    expect((await post(`/jobs/${jobId}/transition`, {
      step_index: pipeline.length, module: 'M5b_Publish', execution_id: res2.execution_id, action: 'awaiting_reconciliation',
    })).status).toBe(200);

    // Reconcile batch A items directly in store -> batch B items/evidence stay untouched, unified report finalizes.
    const reconciled = ctx.store.reconcilePublishItems(jobId, batchA, 'ou_multi', [
      { draft_id: 'da1', decision: 'published', douyin_product_id: 'dy-da1', evidence: '人工核对已上架' },
      { draft_id: 'da2', decision: 'failed', reason: '类目受限', evidence: '人工核对失败记录' },
    ]);
    expect(reconciled).toMatchObject({ ok: true, finalized: true });

    const jobData = await (await fetch(`${ctx.baseUrl}/api/jobs/${jobId}`, { headers: jsonHeaders() })).json();
    expect(jobData.job.status).toBe('done');
    expect(jobData.publish_report).toMatchObject({
      status: 'finalized',
      counts: { total: 4, published: 3, failed: 1, unverified: 0, pending: 0 },
    });
    const bItem1 = jobData.publish_items.find((item: { draft_id: string }) => item.draft_id === 'db1');
    expect(bItem1).toMatchObject({
      status: 'published',
      douyin_product_id: 'dy-db1',
      evidence_source: 'erp_submit_receipt',
      evidence_detail: '批次 B 回执确认 db1',
      reconciled_by: null,
    });
  });

  it('halts remaining batches when ERP target shop or device operability fails', async () => {
    const jobId = 'job_08222222-2222-4222-8222-000000000002';
    const targetShop = 'target-shop-lock';
    const pipeline = [
      { module: 'M1_Discover' as const, params: {} },
      { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];
    vi.stubEnv('DOUDIAN_PUBLISH_MERGE_BATCHES', 'false');
    cleanups.push(async () => { vi.unstubAllEnvs(); });
    const batchA = `${jobId}_shop_sup_1`;
    const batchB = `${jobId}_shop_sup_2`;
    const submitCalls: string[] = [];

    let ctxRef: Awaited<ReturnType<typeof startServer>> | undefined;
    const ctx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: ctxRef!.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => targetShop,
          draftTopProducts: vi.fn(),
          verifyPublished: vi.fn(async () => []),
          async publishDraftBatch(input) {
            submitCalls.push(input.batchId);
            input.beforeSubmit();
            throw new Error('当前 ERP 店铺与预期目标店铺不一致');
          },
        },
        publishEnabled: true,
      })(req);
    });
    ctxRef = ctx;
    cleanups.push(ctx.close);

    const post = (p: string, body: unknown) =>
      fetch(`${ctx.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });

    expect((await post('/jobs', { job_id: jobId, owner_id: 'ou_stop', keyword: '切店停机', pipeline })).status).toBe(201);
    ctx.store.upsertSupplierShop({ shop_id: 'sup_1', shop_name: '店铺一', shop_url: 'https://sup-1.1688.com' });
    ctx.store.upsertSupplierShop({ shop_id: 'sup_2', shop_name: '店铺二', shop_url: 'https://sup-2.1688.com' });
    const items1 = [{ source_id: '101608220001', status: 'draft' as const, product_id: 'd1' }];
    const items2 = [{ source_id: '101608220002', status: 'draft' as const, product_id: 'd2' }];
    ctx.store.beginMatchedDraft(jobId, 'sup_1', targetShop, ['101608220001']);
    ctx.store.finishDraft(jobId, 'sup_1', { erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d1'], draft_success_count: 1, draft_failed_count: 0, items: items1 });
    ctx.store.beginMatchedDraft(jobId, 'sup_2', targetShop, ['101608220002']);
    ctx.store.finishDraft(jobId, 'sup_2', { erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d2'], draft_success_count: 1, draft_failed_count: 0, items: items2 });
    ctx.store.createPublishBatch({
      batch_id: batchA, job_id: jobId, supplier_shop_id: 'sup_1', draft_success_count: 1, draft_failed_count: 0,
      report_json: { shop_name: '店铺一', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d1'], items: items1 },
    });
    ctx.store.createPublishBatch({
      batch_id: batchB, job_id: jobId, supplier_shop_id: 'sup_2', draft_success_count: 1, draft_failed_count: 0,
      report_json: { shop_name: '店铺二', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d2'], items: items2 },
    });
    ctx.store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: pipeline.length });
    expect((await post(`/jobs/${jobId}/approve-publish`, {
      publish: true,
      scopes: [
        { batch_id: batchA, target_shop_id: targetShop, draft_ids: ['d1'] },
        { batch_id: batchB, target_shop_id: targetShop, draft_ids: ['d2'] },
      ],
    })).status).toBe(200);

    const runRes = await post('/stages/M5b_Publish', { job_id: jobId, orchestrated: true, sync: true });
    expect(runRes.status).toBe(200);
    const body = await runRes.json();
    expect(body.status).toBe('awaiting_reconciliation');
    expect(submitCalls).toEqual([batchA]);
    expect(ctx.store.getPublishBatch(batchB)?.status).toBe('confirmed');
    expect(body.summary.device_blocked_reason).toContain('当前 ERP 店铺与预期目标店铺不一致');
  });

  it('executes the same pipeline differently for draft_only, manual_review, and auto policies while persisting auto-publish scope', async () => {
    const targetShop = 'target-shop-policies';
    const pipeline = [
      { module: 'M1_Discover' as const, params: { keyword: '夹克', limit: 1 } },
      { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];
    const submittedBatches: Array<{ jobId: string; batchId: string; draftIds: string[] }> = [];

    let ctxRef: Awaited<ReturnType<typeof startServer>> | undefined;
    let runCounter = 0;
    const ctx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: ctxRef!.store,
        mobile: {
          discoverDouyinItems: vi.fn(async input => [
            { title: `选品-${input.jobId.slice(-4)}`, price: 99, sales: 120, image_path: 'p.png' },
          ]),
          searchPddByImage: vi.fn(async () => []),
        },
        web: {
          search1688ByImage: vi.fn(async input => [{
            shopId: `shop_${input.jobId.slice(-4)}`,
            shopName: '策略测试供应链',
            shopUrl: `https://shop-${input.jobId.slice(-4)}.1688.com`,
            supportsDropshipping: true,
            repeatBuyerRate: 0.35,
            ratingScore: 4.8,
            unitPrice: 30,
            offerId: String(101609100000 + (++runCounter)),
          }]),
          matchedOfferTarget: () => targetShop,
          draftTopProducts: vi.fn(),
          async draftMatchedOffers(input) {
            input.beforeSave();
            return input.sourceIds.map((id, i) => ({
              source_id: id,
              status: 'draft' as const,
              product_id: `draft_${input.jobId.slice(-4)}_${i + 1}`,
            }));
          },
          verifyPublished: vi.fn(async () => []),
          async publishDraftBatch(input) {
            input.beforeSubmit();
            submittedBatches.push({ jobId: input.jobId, batchId: input.batchId, draftIds: [...input.draftIds] });
            return {
              published_ids: input.draftIds,
              items: input.draftIds.map(id => ({
                draft_id: id,
                status: 'published' as const,
                douyin_product_id: `dy-${id}`,
                evidence: `自动上架成功 ${id}`,
              })),
            };
          },
        },
        publishEnabled: true,
      })(req);
    }, { publishEnabled: true });
    ctxRef = ctx;
    cleanups.push(ctx.close);

    const post = (p: string, body: unknown) =>
      fetch(`${ctx.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });

    const policies = [
      ['draft_only', 'job_09111111-1111-4111-8111-000000000001'],
      ['manual_review', 'job_09111111-1111-4111-8111-000000000002'],
      ['auto', 'job_09111111-1111-4111-8111-000000000003'],
    ] as const;

    for (const [policy, jobId] of policies) {
      expect((await post('/jobs', {
        job_id: jobId, owner_id: 'scheduler', keyword: `策略-${policy}`, pipeline, publish_policy: policy,
      })).status).toBe(201);
      for (const [stepIndex, step] of pipeline.entries()) {
        const res = await post(`/stages/${step.module}`, {
          job_id: jobId, step_index: stepIndex, orchestrated: true, sync: true,
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        const isLast = stepIndex === pipeline.length - 1;
        let action: string;
        if (!isLast) action = 'continue';
        else if (policy === 'draft_only') action = 'done';
        else if (policy === 'auto') {
          expect(body).toMatchObject({ publish_policy: 'auto', publish_enabled: true });
          action = 'continue';
        } else {
          action = 'awaiting_publish_confirm';
        }
        expect((await post(`/jobs/${jobId}/transition`, {
          step_index: stepIndex, module: step.module, execution_id: body.execution_id, action,
        })).status).toBe(200);
      }
    }

    expect(ctx.store.getJob(policies[0][1])?.status).toBe('done');
    expect(ctx.store.getJob(policies[1][1])?.status).toBe('awaiting_publish_confirm');
    expect(ctx.store.listJobPublishAuthorizations(policies[1][1])).toEqual([]);

    const autoJobId = policies[2][1];
    expect(ctx.store.getJob(autoJobId)).toMatchObject({
      status: 'running',
      publish_policy: 'auto',
      current_step: pipeline.length,
    });
    expect(ctx.store.listJobPublishAuthorizations(autoJobId)).toEqual([
      expect.objectContaining({
        target_shop_id: targetShop,
        draft_ids: ['draft_0003_1'],
        snapshot_draft_ids: ['draft_0003_1'],
        authorization_source: 'auto',
        authorized_by: 'scheduler',
      }),
    ]);

    // Auto job executes M5b_Publish with saved auto scope only.
    const pubRes = await post('/stages/M5b_Publish', {
      job_id: autoJobId, step_index: pipeline.length, orchestrated: true, sync: true,
    });
    expect(pubRes.status).toBe(200);
    const pubBody = await pubRes.json();
    expect(pubBody.status).toBe('done');
    expect((await post(`/jobs/${autoJobId}/transition`, {
      step_index: pipeline.length, module: 'M5b_Publish', execution_id: pubBody.execution_id, action: 'done',
    })).status).toBe(200);

    expect(submittedBatches).toEqual([
      { jobId: autoJobId, batchId: `${autoJobId}_shop_shop-0003`, draftIds: ['draft_0003_1'] },
    ]);
    expect(ctx.store.getPublishReport(autoJobId)).toMatchObject({
      status: 'finalized',
      counts: { total: 1, published: 1, failed: 0, unverified: 0, pending: 0 },
    });
  });

  it('halts auto-publish on post-draft scope drift and blocks auto-publish when publishEnabled is false while preserving policy & scope on recovery', async () => {
    const targetShop = 'target-shop-drift-09';
    const currentTargetShop = targetShop;
    const pipeline = [
      { module: 'M1_Discover' as const, params: {} },
      { module: 'M3_Sourcing' as const, params: {} },
      { module: 'M4_Enrich' as const, params: {} },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers' } },
    ];

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-t09-guard-'));
    cleanups.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));
    const dbPath = path.join(dbDir, 't09.db');

    // Part 1: publishEnabled = false stops auto-publish at awaiting_publish_confirm, rejects continue & M5b_Publish.
    const disabledCtx = await startServer(async req => {
      return createPipelineStageExecutor({
        store: disabledCtx.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => currentTargetShop,
          draftTopProducts: vi.fn(),
          verifyPublished: vi.fn(async () => []),
          publishDraftBatch: vi.fn(async () => {
            throw new Error('should not submit when publishEnabled=false');
          }),
        },
        publishEnabled: false,
      })(req);
    }, { dbPath, publishEnabled: false });

    const jobBlocked = 'job_09222222-2222-4222-8222-000000000001';
    const postBlocked = (p: string, body: unknown) =>
      fetch(`${disabledCtx.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });

    try {
      expect((await postBlocked('/jobs', {
        job_id: jobBlocked, owner_id: 'sched', keyword: '禁用开关自动单', pipeline, publish_policy: 'auto',
      })).status).toBe(201);
      disabledCtx.store.upsertSupplierShop({ shop_id: 'sup_blk', shop_name: '禁用单供应商', shop_url: 'https://sup-blk.1688.com' });
      disabledCtx.store.insertCandidateItem({
        item_id: `${jobBlocked}_item_1`, job_id: jobBlocked, douyin_title: '禁用商品', douyin_price: 99, douyin_sales: 100, image_path: 'b.png',
      });
      disabledCtx.store.updateItemSourcing(`${jobBlocked}_item_1`, 'sup_blk', 30, '101609220001');
      disabledCtx.store.updateItemEnrichDecision(`${jobBlocked}_item_1`, 'qualified', 0.6);
      const itemsBlk = [{ source_id: '101609220001', status: 'draft' as const, product_id: 'blk_1' }];
      disabledCtx.store.beginMatchedDraft(jobBlocked, 'sup_blk', targetShop, ['101609220001']);
      disabledCtx.store.finishDraft(jobBlocked, 'sup_blk', {
        erp: 'doudian', target_shop_id: targetShop, draft_ids: ['blk_1'], draft_success_count: 1, draft_failed_count: 0, items: itemsBlk,
      });
      disabledCtx.store.createPublishBatch({
        batch_id: `${jobBlocked}_shop_sup_blk`, job_id: jobBlocked, supplier_shop_id: 'sup_blk',
        draft_success_count: 1, draft_failed_count: 0,
        report_json: { shop_name: '禁用单供应商', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['blk_1'], items: itemsBlk },
      });
      disabledCtx.store.updateJobStatus(jobBlocked, 'running', { current_step: 3 });

      const draftStage = await postBlocked('/stages/M5a_Draft', {
        job_id: jobBlocked, step_index: 3, orchestrated: true, sync: true,
      });
      expect(draftStage.status).toBe(200);
      const draftBody = await draftStage.json();
      expect(draftBody).toMatchObject({ publish_policy: 'auto', publish_enabled: false, status: 'awaiting_publish_confirm' });

      expect((await postBlocked(`/jobs/${jobBlocked}/transition`, {
        step_index: 3, module: 'M5a_Draft', execution_id: draftBody.execution_id, action: 'continue',
      })).status).toBe(409);
      expect((await postBlocked(`/jobs/${jobBlocked}/transition`, {
        step_index: 3, module: 'M5a_Draft', execution_id: draftBody.execution_id, action: 'awaiting_publish_confirm',
      })).status).toBe(200);
      expect(disabledCtx.store.getJob(jobBlocked)?.status).toBe('awaiting_publish_confirm');
      expect(disabledCtx.store.listJobPublishAuthorizations(jobBlocked)).toEqual([]);
      expect((await postBlocked('/stages/M5b_Publish', { job_id: jobBlocked, sync: true })).status).toBe(409);
    } finally {
      await disabledCtx.close();
    }

    // Part 2: Scope drift after auto-authorization halts before device submit; another authorized job recovers across restart.
    const submitSpy = vi.fn(async (input: { beforeSubmit: () => void; draftIds: string[] }) => {
      input.beforeSubmit();
      return {
        published_ids: input.draftIds,
        items: input.draftIds.map(id => ({
          draft_id: id, status: 'published' as const, douyin_product_id: `dy-${id}`, evidence: '恢复后完成',
        })),
      };
    });

    const enabled1 = await startServer(async req => {
      return createPipelineStageExecutor({
        store: enabled1.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => currentTargetShop,
          draftTopProducts: vi.fn(),
          verifyPublished: vi.fn(async () => []),
          publishDraftBatch: submitSpy,
        },
        publishEnabled: true,
      })(req);
    }, { dbPath, publishEnabled: true });

    const jobDrift = 'job_09222222-2222-4222-8222-000000000002';
    const jobRecover = 'job_09222222-2222-4222-8222-000000000003';
    const postE1 = (p: string, body: unknown) =>
      fetch(`${enabled1.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });

    try {
      // Seed drift job and authorize auto scope on d_orig1, then mutate batch to add d_extra2 before M5b_Publish.
      expect((await postE1('/jobs', {
        job_id: jobDrift, owner_id: 'sched', keyword: '漂移自动单', pipeline, publish_policy: 'auto',
      })).status).toBe(201);
      enabled1.store.upsertSupplierShop({ shop_id: 'sup_drf', shop_name: '漂移店', shop_url: 'https://sup-drf.1688.com' });
      enabled1.store.insertCandidateItem({
        item_id: `${jobDrift}_item_1`, job_id: jobDrift, douyin_title: '漂移商品', douyin_price: 99, douyin_sales: 100, image_path: 'd.png',
      });
      enabled1.store.updateItemSourcing(`${jobDrift}_item_1`, 'sup_drf', 30, '101609220002');
      enabled1.store.updateItemEnrichDecision(`${jobDrift}_item_1`, 'qualified', 0.6);
      const itemsDrf = [{ source_id: '101609220002', status: 'draft' as const, product_id: 'd_orig1' }];
      enabled1.store.beginMatchedDraft(jobDrift, 'sup_drf', targetShop, ['101609220002']);
      enabled1.store.finishDraft(jobDrift, 'sup_drf', {
        erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d_orig1'], draft_success_count: 1, draft_failed_count: 0, items: itemsDrf,
      });
      enabled1.store.createPublishBatch({
        batch_id: `${jobDrift}_shop_sup_drf`, job_id: jobDrift, supplier_shop_id: 'sup_drf',
        draft_success_count: 1, draft_failed_count: 0,
        report_json: { shop_name: '漂移店', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d_orig1'], items: itemsDrf },
      });
      enabled1.store.updateJobStatus(jobDrift, 'running', { current_step: 3 });
      const dRes = await (await postE1('/stages/M5a_Draft', { job_id: jobDrift, step_index: 3, orchestrated: true, sync: true })).json();
      expect((await postE1(`/jobs/${jobDrift}/transition`, {
        step_index: 3, module: 'M5a_Draft', execution_id: dRes.execution_id, action: 'continue',
      })).status).toBe(200);

      // Mutate batch draft_ids post-authorization (added_drafts drift).
      enabled1.store.finishDraft(jobDrift, 'sup_drf', {
        erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d_orig1', 'd_extra2'], draft_success_count: 2, draft_failed_count: 0,
        items: [
          ...itemsDrf,
          { source_id: '101609220003', status: 'draft' as const, product_id: 'd_extra2' },
        ],
      });
      const mutItems = [
        ...itemsDrf,
        { source_id: '101609220003', status: 'draft' as const, product_id: 'd_extra2' },
      ];
      // Simulate updated draft report in batch + attempt before M5b runs.
      const dbDirect = enabled1.store as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } };
      dbDirect.db.prepare('UPDATE draft_attempts SET source_ids = ? WHERE job_id = ? AND shop_id = ?')
        .run(JSON.stringify(['101609220002', '101609220003']), jobDrift, 'sup_drf');
      dbDirect.db.prepare('UPDATE publish_batches SET draft_success_count = 2, report_json = ? WHERE batch_id = ?')
        .run(JSON.stringify({ shop_name: '漂移店', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['d_orig1', 'd_extra2'], items: mutItems }), `${jobDrift}_shop_sup_drf`);

      const driftM5b = await (await postE1('/stages/M5b_Publish', { job_id: jobDrift, step_index: 4, orchestrated: true, sync: true })).json();
      expect(driftM5b.status).toBe('awaiting_publish_confirm');
      expect(driftM5b.summary.scope_drifts).toEqual([expect.objectContaining({ reason: 'added_drafts' })]);
      expect((await postE1(`/jobs/${jobDrift}/transition`, {
        step_index: 4, module: 'M5b_Publish', execution_id: driftM5b.execution_id, action: 'awaiting_publish_confirm',
      })).status).toBe(200);
      expect(enabled1.store.getJob(jobDrift)?.status).toBe('awaiting_publish_confirm');
      expect(submitSpy).not.toHaveBeenCalled();

      // Seed recovery job and stop right after M5a_Draft commits auto-continue transition.
      expect((await postE1('/jobs', {
        job_id: jobRecover, owner_id: 'sched', keyword: '恢复自动单', pipeline, publish_policy: 'auto',
      })).status).toBe(201);
      enabled1.store.upsertSupplierShop({ shop_id: 'sup_rec', shop_name: '恢复店', shop_url: 'https://sup-rec.1688.com' });
      enabled1.store.insertCandidateItem({
        item_id: `${jobRecover}_item_1`, job_id: jobRecover, douyin_title: '恢复商品', douyin_price: 99, douyin_sales: 100, image_path: 'r.png',
      });
      enabled1.store.updateItemSourcing(`${jobRecover}_item_1`, 'sup_rec', 30, '101609220004');
      enabled1.store.updateItemEnrichDecision(`${jobRecover}_item_1`, 'qualified', 0.6);
      const itemsRec = [{ source_id: '101609220004', status: 'draft' as const, product_id: 'rec_1' }];
      enabled1.store.beginMatchedDraft(jobRecover, 'sup_rec', targetShop, ['101609220004']);
      enabled1.store.finishDraft(jobRecover, 'sup_rec', {
        erp: 'doudian', target_shop_id: targetShop, draft_ids: ['rec_1'], draft_success_count: 1, draft_failed_count: 0, items: itemsRec,
      });
      enabled1.store.createPublishBatch({
        batch_id: `${jobRecover}_shop_sup_rec`, job_id: jobRecover, supplier_shop_id: 'sup_rec',
        draft_success_count: 1, draft_failed_count: 0,
        report_json: { shop_name: '恢复店', erp: 'doudian', target_shop_id: targetShop, draft_ids: ['rec_1'], items: itemsRec },
      });
      enabled1.store.updateJobStatus(jobRecover, 'running', { current_step: 3 });
      const recM5a = await (await postE1('/stages/M5a_Draft', { job_id: jobRecover, step_index: 3, orchestrated: true, sync: true })).json();
      expect((await postE1(`/jobs/${jobRecover}/transition`, {
        step_index: 3, module: 'M5a_Draft', execution_id: recM5a.execution_id, action: 'continue',
      })).status).toBe(200);
    } finally {
      await enabled1.close();
    }

    // Restart with publishEnabled: false -> recovery hides M5b, endpoint rejects 409, auto policy & auth preserved!
    const disabledRestart = await startServer(mockStageExecutor, { dbPath, publishEnabled: false });
    try {
      const recOff = await (await fetch(`${disabledRestart.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() })).json();
      expect(recOff.stages).toEqual([]);
      expect((await fetch(`${disabledRestart.baseUrl}/api/stages/M5b_Publish`, {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: jobRecover, orchestrated: true, sync: true }),
      })).status).toBe(409);
      const preserved = await (await fetch(`${disabledRestart.baseUrl}/api/jobs/${jobRecover}`, { headers: jsonHeaders() })).json();
      expect(preserved.job.publish_policy).toBe('auto');
      expect(preserved.publish_authorizations).toEqual([
        expect.objectContaining({ authorization_source: 'auto', draft_ids: ['rec_1'], target_shop_id: targetShop }),
      ]);
    } finally {
      await disabledRestart.close();
    }

    // Restart again with publishEnabled: true -> stage-recovery lists M5b_Publish and finishes with original scope!
    let enabled2Ref: Awaited<ReturnType<typeof startServer>> | undefined;
    const enabled2 = await startServer(async req => {
      return createPipelineStageExecutor({
        store: enabled2Ref!.store,
        mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
        web: {
          search1688ByImage: vi.fn(async () => []),
          matchedOfferTarget: () => currentTargetShop,
          draftTopProducts: vi.fn(),
          verifyPublished: vi.fn(async () => []),
          publishDraftBatch: submitSpy,
        },
        publishEnabled: true,
      })(req);
    }, { dbPath, publishEnabled: true });
    enabled2Ref = enabled2;
    cleanups.push(enabled2.close);

    const recOn = await (await fetch(`${enabled2.baseUrl}/api/stage-recovery`, { headers: jsonHeaders() })).json();
    expect(recOn.stages).toEqual([{ job_id: jobRecover, module: 'M5b_Publish', step_index: 4 }]);
    const recoveredRun = await (await fetch(`${enabled2.baseUrl}/api/stages/M5b_Publish`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ job_id: jobRecover, step_index: 4, orchestrated: true, sync: true }),
    })).json();
    expect(recoveredRun.status).toBe('done');
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy.mock.calls[0]?.[0]).toMatchObject({ draftIds: ['rec_1'], targetShopId: targetShop });
    expect((await fetch(`${enabled2.baseUrl}/api/jobs/${jobRecover}/transition`, {
      method: 'POST', headers: jsonHeaders(),
      body: JSON.stringify({ step_index: 4, module: 'M5b_Publish', execution_id: recoveredRun.execution_id, action: 'done' }),
    })).status).toBe(200);
    expect(enabled2.store.getPublishReport(jobRecover)).toMatchObject({
      status: 'finalized',
      counts: { total: 1, published: 1, failed: 0, unverified: 0, pending: 0 },
    });
  });

  it('authorizes external webhooks with independent tokens, deduplicates concurrent/replayed auto-publish requests, rejects conflicts, and isolates callers across restarts', async () => {
    const clients: ExternalWebhookClient[] = [
      {
        caller_id: 'erp-alpha',
        token: 'ext-alpha-secret',
        allow_auto_publish: true,
        allowed_target_shop_ids: ['shop-alpha'],
      },
      {
        caller_id: 'erp-beta',
        token: 'ext-beta-secret',
        allow_auto_publish: true,
        allowed_target_shop_ids: ['shop-beta'],
      },
      {
        caller_id: 'erp-viewer',
        token: 'ext-viewer-secret',
        allow_auto_publish: false,
      },
    ];

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-t10-webhook-'));
    cleanups.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));
    const dbPath = path.join(dbDir, 't10.db');

    // 1. publishEnabled = false blocks external auto-publish creation with 409 without persisting a job.
    const disabledCtx = await startServer(mockStageExecutor, {
      dbPath,
      publishEnabled: false,
      externalWebhookClients: clients,
    });
    try {
      const blocked = await fetch(`${disabledCtx.baseUrl}/api/external/jobs`, {
        method: 'POST',
        headers: { ...jsonHeaders(), 'X-External-Webhook-Token': 'ext-alpha-secret' },
        body: JSON.stringify({ event_id: 'evt-disabled', keyword: '禁开自动', publish_policy: 'auto' }),
      });
      expect(blocked.status).toBe(409);
      expect(disabledCtx.store.listJobs(undefined, 20, 0)).toEqual([]);
    } finally {
      await disabledCtx.close();
    }

    // 2. publishEnabled = true enforces credentials, caller allowlist, event_id, shop scope, concurrency dedup, conflict & restart persistence.
    const submitCalls: Array<{ jobId: string; batchId: string; draftIds: string[] }> = [];
    let ctx1Ref: Awaited<ReturnType<typeof startServer>> | undefined;
    const ctx1 = await startServer(async req => {
      return createPipelineStageExecutor({
        store: ctx1Ref!.store,
        mobile: {
          discoverDouyinItems: vi.fn(async () => [
            { title: 'Webhook夹克', price: 110, sales: 120, image_path: 'w.png' },
          ]),
          searchPddByImage: vi.fn(async () => []),
        },
        web: {
          search1688ByImage: vi.fn(async () => [{
            shopId: 'sup-alpha',
            shopName: '外部供应商',
            shopUrl: 'https://sup-alpha.1688.com',
            supportsDropshipping: true,
            repeatBuyerRate: 0.4,
            ratingScore: 4.8,
            unitPrice: 30,
            offerId: '101610100001',
          }]),
          matchedOfferTarget: () => 'shop-alpha',
          draftTopProducts: vi.fn(),
          async draftMatchedOffers(input) {
            input.beforeSave();
            return [{ source_id: input.sourceIds[0], status: 'draft' as const, product_id: 'ext_d_1' }];
          },
          verifyPublished: vi.fn(async () => []),
          async publishDraftBatch(input) {
            input.beforeSubmit();
            submitCalls.push({ jobId: input.jobId, batchId: input.batchId, draftIds: [...input.draftIds] });
            return {
              published_ids: input.draftIds,
              items: [{ draft_id: 'ext_d_1', status: 'published' as const, douyin_product_id: 'dy-ext-1', evidence: '外部自动上架已核验' }],
            };
          },
        },
        publishEnabled: true,
      })(req);
    }, { dbPath, publishEnabled: true, externalWebhookClients: clients });
    ctx1Ref = ctx1;

    const extPost = (urlToken: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
      fetch(`${ctx1.baseUrl}/api/external/jobs`, {
        method: 'POST',
        headers: { ...jsonHeaders(), 'X-External-Webhook-Token': urlToken, ...extraHeaders },
        body: JSON.stringify(body),
      });

    let alphaJobId: string;
    let betaJobId: string;
    try {
      // Missing / wrong / internal token all rejected 401.
      expect((await extPost('wrong-secret', { keyword: '夹克' })).status).toBe(401);
      expect((await extPost(testAuth, { event_id: 'e1', keyword: '夹克', publish_policy: 'auto' })).status).toBe(401);

      // Unauthorized caller rejected on auto, allowed on draft_only; owner_id ignores spoofing.
      expect((await extPost('ext-viewer-secret', {
        event_id: 'e-view', keyword: '夹克', publish_policy: 'auto',
      })).status).toBe(403);
      const viewerDraft = await extPost('ext-viewer-secret', {
        keyword: '只读预览', owner_id: 'dashboard:spoof', source: 'dashboard', publish_policy: 'draft_only',
      });
      expect(viewerDraft.status).toBe(201);
      expect(await viewerDraft.json()).toMatchObject({
        source: 'integration',
        owner_id: 'webhook:erp-viewer',
        publish_policy: 'draft_only',
      });

      // Missing event_id on auto -> 400; disallowed shop scope -> 403.
      expect((await extPost('ext-alpha-secret', { keyword: '缺ID', publish_policy: 'auto' })).status).toBe(400);
      expect((await extPost('ext-alpha-secret', {
        event_id: 'e-bad-shop', keyword: '越权店铺', publish_policy: 'auto', target_shop_id: 'shop-beta',
      })).status).toBe(403);

      // 5 concurrent identical requests for (erp-alpha, evt-same-1) -> 1 created (201) + 4 deduplicated (200), same job_id.
      const basePipeline = [
        { module: 'M1_Discover', params: { keyword: '并发夹克', limit: 1 } },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M4_Enrich', params: { min_margin: 0.3 } },
        { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
      ];
      const concurrent = await Promise.all(
        Array.from({ length: 5 }, () =>
          extPost('ext-alpha-secret', {
            event_id: 'evt-same-1',
            keyword: '并发夹克',
            target_shop_id: 'shop-alpha',
            publish_policy: 'auto',
            pipeline: basePipeline,
          }),
        ),
      );
      expect(concurrent.filter(r => r.status === 201)).toHaveLength(1);
      expect(concurrent.filter(r => r.status === 200)).toHaveLength(4);
      const concurrentBodies = await Promise.all(concurrent.map(r => r.json() as Promise<{ job_id: string }>));
      const uniqueIds = new Set(concurrentBodies.map(b => b.job_id));
      expect(uniqueIds.size).toBe(1);
      alphaJobId = [...uniqueIds][0];

      // Key-reordered sequential replay returns 200 with identical job_id.
      const reorderedReplay = await extPost('ext-alpha-secret', {
        publish_policy: 'auto',
        target_shop_id: 'shop-alpha',
        pipeline: [
          { module: 'M1_Discover', params: { limit: 1, keyword: '并发夹克' } },
          { module: 'M3_Sourcing', params: {} },
          { module: 'M4_Enrich', params: { min_margin: 0.3 } },
          { module: 'M5a_Draft', params: { copy_mode: 'matched_offers', erp: 'doudian' } },
        ],
        keyword: '并发夹克',
        event_id: 'evt-same-1',
      });
      expect(reorderedReplay.status).toBe(200);
      expect(await reorderedReplay.json()).toMatchObject({ job_id: alphaJobId, deduplicated: true });

      // Mutating limit or policy on same (caller, event_id) -> 409 Conflict.
      expect((await extPost('ext-alpha-secret', {
        event_id: 'evt-same-1',
        keyword: '并发夹克',
        target_shop_id: 'shop-alpha',
        publish_policy: 'manual_review',
        pipeline: basePipeline,
      })).status).toBe(409);
      expect((await extPost('ext-alpha-secret', {
        event_id: 'evt-same-1',
        keyword: '并发夹克',
        target_shop_id: 'shop-alpha',
        publish_policy: 'auto',
        pipeline: [
          { module: 'M1_Discover', params: { keyword: '并发夹克', limit: 2 } },
          ...basePipeline.slice(1),
        ],
      })).status).toBe(409);

      // Different caller using same event_id gets an independent job_id!
      const betaRes = await extPost('ext-beta-secret', {
        event_id: 'evt-same-1',
        keyword: '并发夹克',
        target_shop_id: 'shop-beta',
        publish_policy: 'auto',
        pipeline: basePipeline,
      });
      expect(betaRes.status).toBe(201);
      const betaBody = await betaRes.json() as { job_id: string };
      betaJobId = betaBody.job_id;
      expect(betaJobId).not.toBe(alphaJobId);

      // Execute alpha's auto pipeline once -> device receives 1 submission.
      const internalPost = (p: string, body: unknown) =>
        fetch(`${ctx1.baseUrl}/api${p}`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });
      for (const [idx, step] of basePipeline.entries()) {
        const sRes = await (await internalPost(`/stages/${step.module}`, {
          job_id: alphaJobId, step_index: idx, orchestrated: true, sync: true,
        })).json();
        expect((await internalPost(`/jobs/${alphaJobId}/transition`, {
          step_index: idx, module: step.module, execution_id: sRes.execution_id, action: 'continue',
        })).status).toBe(200);
      }
      const m5bRes = await (await internalPost('/stages/M5b_Publish', {
        job_id: alphaJobId, step_index: basePipeline.length, orchestrated: true, sync: true,
      })).json();
      expect((await internalPost(`/jobs/${alphaJobId}/transition`, {
        step_index: basePipeline.length, module: 'M5b_Publish', execution_id: m5bRes.execution_id, action: 'done',
      })).status).toBe(200);
      expect(submitCalls).toHaveLength(1);
    } finally {
      await ctx1.close();
    }

    // 3. Restart Worker -> verify persistence via caller-scoped GET /webhooks/jobs/:jobId.
    const ctx2 = await startServer(mockStageExecutor, { dbPath, publishEnabled: true, externalWebhookClients: clients });
    cleanups.push(ctx2.close);

    // Internal token cannot read external webhook endpoint.
    expect((await fetch(`${ctx2.baseUrl}/webhooks/jobs/${alphaJobId}`, {
      headers: { 'X-Webhook-Token': testAuth },
    })).status).toBe(401);

    // Another caller cannot read alpha's job.
    expect((await fetch(`${ctx2.baseUrl}/webhooks/jobs/${alphaJobId}`, {
      headers: { Authorization: 'Bearer ext-beta-secret' },
    })).status).toBe(404);

    // Owner caller reads persisted status, policy, per-item results, and finalized report.
    const alphaDetailRes = await fetch(`${ctx2.baseUrl}/webhooks/jobs/${alphaJobId}`, {
      headers: { Authorization: 'Bearer ext-alpha-secret' },
    });
    expect(alphaDetailRes.status).toBe(200);
    expect(await alphaDetailRes.json()).toMatchObject({
      caller_id: 'erp-alpha',
      job: { job_id: alphaJobId, status: 'done', publish_policy: 'auto' },
      publish_report: { status: 'finalized', counts: { total: 1, published: 1, failed: 0, unverified: 0, pending: 0 } },
      publish_items: [expect.objectContaining({ draft_id: 'ext_d_1', status: 'published', douyin_product_id: 'dy-ext-1' })],
    });
    expect((await fetch(`${ctx2.baseUrl}/webhooks/jobs/${betaJobId}`, {
      headers: { 'X-Webhook-Token': 'ext-beta-secret' },
    })).status).toBe(200);
  });
});
