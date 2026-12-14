import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizePipeline } from '../../src/domain/pipeline.js';
import { DeviceRunner, type StageExecutor } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { createApp } from '../../src/server.js';
import { TaskStore } from '../../src/store/task-store.js';
import type { PipelineStep, StageRunRequest, StageRunResult } from '../../src/types.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const internalToken = 'worker-test-token';
const externalToken = 'worker-test-external';
const otherExternalToken = 'worker-test-other-external';
const discovery: PipelineStep = { module: 'M1_Discover', params: { keyword: '样本', limit: 1 } };
const pipeline: PipelineStep[] = [discovery, { module: 'M3_Sourcing', params: {} },
  { module: 'M4_Enrich', params: {} }, { module: 'M5a_Draft', params: {} }];
const integration = { source: 'integration' as const, owner_id: 'scheduler', raw_prompt: '样本' };
const done = (stage: StageRunRequest, summary: StageRunResult['summary'] = {}): StageRunResult => ({
  job_id: stage.job_id, step_index: stage.step_index, module: stage.module, status: 'done', summary,
});

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function memoryStore() {
  const store = new TaskStore(':memory:');
  cleanup.push(() => store.close());
  return store;
}

async function serve(
  store: TaskStore,
  executor: StageExecutor,
  publishEnabled = true,
  extra?: Partial<Parameters<typeof createApp>[2]>,
) {
  const app = createApp(store, new DeviceRunner(store, executor), {
    token: internalToken, mock: true, publishEnabled,
    externalWebhookClients: [
      { caller_id: 'test', token: externalToken, allow_auto_publish: true, allowed_target_shop_ids: ['test-shop'] },
      { caller_id: 'other', token: otherExternalToken, allow_auto_publish: false },
    ],
    agyBridgeEnabled: false,
    ...extra,
  });
  const server: Server = app.listen(0, '127.0.0.1');
  cleanup.push(async () => {
    app.locals.stopWorker();
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = (route: string, data: unknown, headers: Record<string, string>) => fetch(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
  });
  const page = await fetch(url + '/dashboard');
  const cookie = page.headers.get('set-cookie')!.split(';')[0];
  await page.text();
  const form = (route: string, data: Record<string, string>) => fetch(url + route, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(data),
  });
  return { url, form, json };
}

it('runs dashboard jobs and applies the empty discovery and enrichment exits', async () => {
  const store = memoryStore();
  const calls = new Map<string, string[]>();
  const http = await serve(store, async stage => {
    calls.set(stage.job_id, [...(calls.get(stage.job_id) ?? []), stage.module]);
    if (stage.module === 'M1_Discover') return done(stage, { discovered_count: stage.params.keyword === '无候选' ? 0 : 1 });
    return done(stage, { qualified_shop_ids: [] });
  });
  for (const [keyword, expected] of [['无候选', ['M1_Discover']], ['无达标', ['M1_Discover', 'M3_Sourcing', 'M4_Enrich']]] as const) {
    const id = randomUUID();
    const response = await http.form('/dashboard/jobs', {
      request_id: id, keyword, limit: '1', sales_min: '0', sales_max: '100', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes',
    });
    expect(response.status).toBe(303);
    await expect.poll(() => store.getJob(`job_${id}`)?.status).toBe('done');
    expect(calls.get(`job_${id}`)).toEqual(expected);
    expect(store.getJob(`job_${id}`)?.error_msg).toMatch(keyword === '无候选' ? /未发现/ : /没有达标/);
  }
  const headers = { 'X-Worker-Token': internalToken };
  expect((await fetch(http.url + '/api/stage-recovery', { headers })).status).toBe(404);
  expect((await http.json('/api/stages/M1_Discover', {}, headers)).status).toBe(404);
  expect((await http.json('/api/jobs/job/transition', {}, headers)).status).toBe(404);
});

it('enqueues an external Job idempotently before acknowledging and resumes a previously accepted event on replay', async () => {
  const store = memoryStore();
  const existing = store.createOrDeduplicateWebhookJob({
    caller_id: 'test', event_id: 'previous', pipeline: normalizePipeline([discovery]), raw_prompt: '样本', publish_policy: null,
  });
  if (existing.status !== 'created') throw new Error('Expected seed to create a job');
  store.updateJobStatus(existing.job.job_id, 'pending_confirm');
  const executor = vi.fn(async stage => done(stage));
  const http = await serve(store, executor);
  const request = { keyword: '样本', pipeline: [discovery], event_id: 'new' };
  const route = '/webhook/external/start-pipeline';
  const headers = { 'X-Webhook-Token': externalToken };
  expect((await http.json(route, request, { 'X-Webhook-Token': internalToken })).status).toBe(401);
  const responses = await Promise.all([http.json(route, request, headers), http.json('/webhooks/start-pipeline', request, headers)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 202]);
  const [first, second] = await Promise.all(responses.map(response => response.json()));
  expect(first.job_id).toBe(second.job_id);
  expect((await http.json(route, { ...request, keyword: '冲突' }, headers)).status).toBe(409);
  const replay = await http.json(route, { ...request, event_id: 'previous' }, headers);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ job_id: existing.job.job_id, deduplicated: true });
  await expect.poll(() => store.getJob(first.job_id)?.status).toBe('done');
  await expect.poll(() => store.getJob(existing.job.job_id)?.status).toBe('done');
  expect(executor).toHaveBeenCalledTimes(2);
});

it('keeps internal job requests idempotent and binds them to their integration owner', async () => {
  const store = memoryStore();
  const executor = vi.fn(async stage => done(stage));
  const http = await serve(store, executor);
  const headers = { 'X-Worker-Token': internalToken };
  const body = { keyword: '样本', pipeline: [discovery], event_id: 'scheduled-tick', source: 'dashboard' };
  const responses = await Promise.all([http.json('/api/jobs', body, headers), http.json('/api/jobs', body, headers)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
  const [first, second] = await Promise.all(responses.map(response => response.json()));
  expect(first.job_id).toBe(second.job_id);
  expect(first.source).toBe('integration');
  expect((await http.json('/api/jobs', { ...body, owner_id: 'different' }, headers)).status).toBe(409);
  expect((await http.form('/dashboard/jobs/' + first.job_id + '/action', { action: 'cancel_job' })).status).toBe(403);
  await expect.poll(() => store.getJob(first.job_id)?.status).toBe('done');
  expect(executor).toHaveBeenCalledTimes(1);
});

it('scopes external event IDs and reads to their caller and blocks unauthorized automatic publishing', async () => {
  const store = memoryStore();
  const http = await serve(store, async stage => done(stage));
  const origin = '/webhooks/start-pipeline';
  const body = { keyword: '样本', pipeline: [discovery], event_id: 'same-event' };
  const firstHeaders = { 'X-Webhook-Token': externalToken };
  const otherHeaders = { 'X-Webhook-Token': otherExternalToken };
  const first = await (await http.json(origin, body, firstHeaders)).json();
  const second = await (await http.json(origin, body, otherHeaders)).json();
  expect(first.job_id).not.toBe(second.job_id);
  expect((await fetch(http.url + '/webhooks/jobs/' + first.job_id, { headers: firstHeaders })).status).toBe(200);
  expect((await fetch(http.url + '/webhooks/jobs/' + first.job_id, { headers: otherHeaders })).status).toBe(404);
  const auto = { keyword: '样本', pipeline, publish_policy: 'auto' };
  expect((await http.json(origin, { ...auto, event_id: 'auto' }, otherHeaders)).status).toBe(403);
  expect((await http.json(origin, { ...auto, target_shop_id: 'other-shop', event_id: 'auto' }, firstHeaders)).status).toBe(403);
  expect((await http.json(origin, auto, firstHeaders)).status).toBe(400);
});

it.each(['queued', 'claimed', 'result'] as const)('recovers a Job after reopening SQLite with a %s stage', async state => {
  const dir = mkdtempSync(join(tmpdir(), 'shangjia-worker-recovery-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.db');
  const old = TaskStore.openWorker(file, 'mock');
  const jobId = 'restart';
  let savedStage: number | undefined;
  try {
    old.createAndStartJob({ ...integration, job_id: jobId, pipeline: pipeline.slice(0, 2) });
    if (state !== 'queued') {
      const reserved = old.reserveStage({ job_id: jobId, module: 'M1_Discover', step_index: 0 });
      const { stage, attempt } = old.startStage(reserved);
      savedStage = attempt;
      if (state === 'result') {
        old.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'done' });
        const legacy = new DatabaseSync(file);
        try {
          legacy.exec('ALTER TABLE stage_executions ADD COLUMN callback_url TEXT; CREATE TABLE callback_outbox (id INTEGER PRIMARY KEY);');
          legacy.prepare('UPDATE stage_executions SET result_json = ?, callback_url = ? WHERE execution_id = ?')
            .run(JSON.stringify(done(stage, { discovered_count: 1 })), 'http://127.0.0.1:1/unavailable', attempt);
          legacy.exec('INSERT INTO callback_outbox VALUES (1)');
        } finally {
          legacy.close();
        }
      }
    }
  } finally {
    old.close();
  }
  const store = TaskStore.openWorker(file, 'mock');
  cleanup.push(() => store.close());
  const executor = vi.fn(async stage => done(stage, { discovered_count: 1 }));
  await serve(store, executor);
  await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
  expect(executor.mock.calls.map(([stage]) => stage.module)).toEqual(
    state === 'result' ? ['M3_Sourcing'] : ['M1_Discover', 'M3_Sourcing'],
  );
  expect(store.describeJob(jobId)?.steps.filter(step => step.status === 'started' && step.module_name === 'M1_Discover')).toHaveLength(1);
  if (savedStage) expect(store.describeJob(jobId)?.steps).toContainEqual(expect.objectContaining({ id: savedStage }));
  if (state === 'result') {
    const legacy = new DatabaseSync(file, { readOnly: true });
    try {
      expect(legacy.prepare('SELECT id FROM callback_outbox').all()).toEqual([{ id: 1 }]);
    } finally {
      legacy.close();
    }
  }
});

it('rolls back a completed stage result if committing its transition fails', () => {
  const store = memoryStore();
  const jobId = 'atomic-transition';
  store.createAndStartJob({ ...integration, job_id: jobId, pipeline: [discovery] });
  const reserved = store.reserveStage({ job_id: jobId, step_index: 0, module: 'M1_Discover' });
  const { stage, attempt } = store.startStage(reserved);
  const db = store['db'];
  db.exec("CREATE TRIGGER fail_transition BEFORE UPDATE OF transitioned_at ON stage_executions BEGIN SELECT RAISE(ABORT,'transition failed'); END");
  expect(() => store.completeStage(done(stage, { discovered_count: 1 }), false, attempt)).toThrow('transition failed');
  expect(store.getJob(jobId)?.status).toBe('running');
  expect(store.describeJob(jobId)?.steps.map(step => step.status)).toEqual(['started']);
  expect(db.prepare('SELECT result_json, transitioned_at FROM stage_executions').get()).toMatchObject({
    result_json: null, transitioned_at: null,
  });
  db.exec('DROP TRIGGER fail_transition');
  store.completeStage(done(stage, { discovered_count: 1 }), false, attempt);
  expect(store.getJob(jobId)?.status).toBe('done');
});

it('resumes a captcha on its original Job and runs Chrome while Android waits', async () => {
  const store = memoryStore();
  const stageCalls: string[] = [];
  let paused = false;
  const http = await serve(store, async stage => {
    stageCalls.push(stage.job_id);
    if (stage.module === 'M1_Discover' && stage.params.keyword === '暂停' && !paused) {
      paused = true;
      return { ...done(stage), status: 'paused_captcha' };
    }
    return done(stage);
  });
  const id = randomUUID();
  const create = (request_id: string, keyword: string) => http.form('/dashboard/jobs', {
    request_id, keyword, limit: '1', sales_min: '0', sales_max: '100', step_selection: 'yes',
  });
  expect((await create(id, '暂停')).status).toBe(303);
  const jobId = `job_${id}`;
  await expect.poll(() => store.getJob(jobId)?.status).toBe('paused_captcha');
  const androidId = randomUUID();
  expect((await create(androidId, '排队')).status).toBe(303);
  store.createAndStartJob({ ...integration, job_id: 'chrome', pipeline: [pipeline[1]] });
  await expect.poll(() => store.getJob('chrome')?.status, { timeout: 3_500 }).toBe('done');
  expect(store.getJob(`job_${androidId}`)?.status).toBe('queued');
  const pauseId = store.currentPauseId(jobId, 0)!;
  expect((await http.form(`/dashboard/jobs/${jobId}/action`, {
    action: 'resume_captcha', step_index: '0', pause_id: String(pauseId),
  })).status).toBe(303);
  await expect.poll(() => store.getJob(`job_${androidId}`)?.status).toBe('done');
  expect(stageCalls).toEqual([jobId, 'chrome', jobId, `job_${androidId}`]);
});

it.each(['draft_only', 'manual_review', 'auto'] as const)('applies the %s publish policy and authorizes the submitted IDs', async policy => {
  const store = memoryStore();
  const batchId = 'draft-batch';
  const draftIds = ['draft-1', 'draft-2'];
  const publishDraftBatch = vi.fn(async ({ draftIds, beforeSubmit }: { draftIds: string[]; beforeSubmit(): void }) => {
    beforeSubmit();
    return { published_ids: draftIds };
  });
  const runPublish = createPipelineStageExecutor({
    store, publishEnabled: true, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
    web: { search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch },
  });
  const http = await serve(store, async stage => {
    if (stage.module === 'M5b_Publish') return runPublish(stage);
    if (stage.module !== 'M5a_Draft') return done(stage, { discovered_count: 1 });
    store.upsertSupplierShop({ shop_id: 'shop', shop_url: 'https://shop.1688.com' });
    store.createPublishBatch({ batch_id: batchId, job_id: stage.job_id, supplier_shop_id: 'shop', draft_success_count: 2,
      draft_failed_count: 0, report_json: { erp: 'doudian', draft_ids: draftIds } });
    return { ...done(stage), status: 'awaiting_publish_confirm' };
  });
  const id = randomUUID();
  const jobId = `job_${id}`;
  expect((await http.form('/dashboard/jobs', {
    request_id: id, keyword: '上架样本', limit: '1', sales_min: '0', sales_max: '100',
    step_selection: 'yes', sourcing: 'yes', draft: 'yes', publish_policy: policy,
  })).status).toBe(303);
  if (policy === 'manual_review') {
    await expect.poll(() => store.getJob(jobId)?.status).toBe('awaiting_publish_confirm');
    expect(publishDraftBatch).not.toHaveBeenCalled();
    expect((await http.form(`/dashboard/jobs/${jobId}/action`, {
      action: 'confirm_publish', scope_selection: 'yes', approved_item: JSON.stringify({ batch_id: batchId, draft_id: draftIds[0] }),
    })).status).toBe(303);
  }
  await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
  if (policy === 'draft_only') {
    expect(publishDraftBatch).not.toHaveBeenCalled();
    expect(store.listJobPublishAuthorizations(jobId)).toEqual([]);
  } else {
    const authorizedIds = policy === 'auto' ? draftIds : draftIds.slice(0, 1);
    expect(publishDraftBatch.mock.calls.map(([input]) => input.draftIds)).toEqual([authorizedIds]);
    expect(store.listJobPublishAuthorizations(jobId)).toEqual([expect.objectContaining({
      batch_id: batchId, draft_ids: authorizedIds, authorization_source: policy === 'auto' ? 'auto' : 'manual',
    })]);
  }
});

it('resumes partial copy monitoring after restart and publishes only verified items once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-monitor-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'monitor.sqlite');
  const original = new TaskStore(file);
  const jobId = 'copy-restart';
  const ids = ['655055710886', '896139756839', '1077777777701'];
  const shop = 'supplier';
  const target = 'test-shop';
  original.createJob({ ...integration, job_id: jobId, publish_policy: 'auto', target_shop_id: target,
    pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: target } }] });
  original.upsertSupplierShop({ shop_id: shop, shop_url: 'https://supplier.1688.com' });
  for (const id of ids) {
    original.insertCandidateItem({ job_id: jobId, item_id: id, douyin_title: id,
      douyin_price: 100, douyin_sales: 20, image_path: id });
    original.updateItemSourcing(id, shop, 40, id);
    original.updateItemEnrichDecision(id, 'qualified', 0.6);
  }
  original.updateJobStatus(jobId, 'running');
  const copy = vi.fn(async ({ beforeSave }: { beforeSave: (baseline: string[]) => void }) => {
    beforeSave(['old-log']);
    return [];
  });
  const check = vi.fn()
    .mockResolvedValueOnce([
      { source_id: ids[0], status: 'draft', product_id: 'draft-a', actual_location: 'off_shelf' },
      { source_id: ids[1], status: 'unverified', copying: true },
      { source_id: ids[2], status: 'failed', detail: '缺少吊牌' },
    ])
    .mockResolvedValueOnce([{ source_id: ids[1], status: 'draft', product_id: 'draft-b', actual_location: 'off_shelf' }]);
  const publish = vi.fn(async ({ draftIds, beforeSubmit }: { draftIds: string[]; beforeSubmit(): void }) => {
    beforeSubmit();
    return { published_ids: draftIds };
  });
  const executor = (store: TaskStore) => createPipelineStageExecutor({
    store, publishEnabled: true, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
    web: { search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), verifyPublished: vi.fn(),
      matchedOfferTarget: () => target, draftMatchedOffers: copy, checkMatchedOffersStatus: check, publishDraftBatch: publish },
  });
  const runner = new DeviceRunner(original, executor(original));
  const run = () => runner.submitStage(original.reserveStage({ job_id: jobId, module: 'M5a_Draft', step_index: 0 }), false, true);
  await run();
  expect(original.getJob(jobId)?.copy_monitoring).toBe(true);
  original.enqueueDueCopyChecks(original.copyMonitor(jobId)!.next!);
  await run();
  expect(original.copyMonitor(jobId)?.items[1].copying).toBe(true);
  original.close();
  const database = new DatabaseSync(file);
  database.exec('UPDATE copy_monitors SET next_ms=1');
  database.close();
  const reopened = new TaskStore(file);
  cleanup.push(() => reopened.close());
  await serve(reopened, executor(reopened));
  await expect.poll(() => reopened.getJob(jobId)?.status).toBe('done');
  expect(check.mock.calls[1][0]).toMatchObject({ baseline: ['old-log'], items: [{ sourceId: ids[1] }] });
  expect(copy).toHaveBeenCalledTimes(1);
  expect(publish.mock.calls.map(([input]) => input.draftIds)).toEqual([['draft-a', 'draft-b']]);
  expect(reopened.describeJob(jobId)?.draft_report?.copy_failed_count).toBe(1);
});

it('keeps publication checkpoints and verifies uncertain submits after reopening SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shangjia-worker-publish-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.db');
  const old = TaskStore.openWorker(file, 'mock');
  const jobId = 'publish-restart';
  const batchId = 'test-batch';
  const draftId = 'draft-1';
  const makeWeb = () => ({
    search1688ByImage: vi.fn(), draftTopProducts: vi.fn(),
    verifyPublished: vi.fn(async () => [] as string[]),
    publishDraftBatch: vi.fn(async ({ beforeSubmit }: { beforeSubmit(): void }) => {
      beforeSubmit();
      throw new Error('中断抖店响应');
    }),
  });
  const executor = (store: TaskStore, web: ReturnType<typeof makeWeb>) => createPipelineStageExecutor({
    store, web, mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() }, publishEnabled: true,
  });
  try {
    old.createJob({ ...integration, job_id: jobId, pipeline: [pipeline[3]] });
    old.upsertSupplierShop({ shop_id: 'shop', shop_url: 'https://shop.1688.com' });
    old.createPublishBatch({ batch_id: batchId, job_id: jobId, supplier_shop_id: 'shop', draft_success_count: 1,
      draft_failed_count: 0, report_json: { erp: 'doudian', draft_ids: [draftId] } });
    old.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });
    expect(old.resolveDraftApproval(jobId, [batchId], integration.owner_id, true)).toBe(true);
    const reserved = old.reserveStage({ job_id: jobId, module: 'M5b_Publish', step_index: 1 });
    old.startStage(reserved);
    const web = makeWeb();
    await executor(old, web)(reserved);
    expect(web.publishDraftBatch).toHaveBeenCalledTimes(1);
  } finally {
    old.close();
  }
  const store = TaskStore.openWorker(file, 'mock');
  cleanup.push(() => store.close());
  const web = makeWeb();
  await serve(store, executor(store, web));
  await expect.poll(() => store.getJob(jobId)?.status).toBe('awaiting_reconciliation');
  expect(web.verifyPublished).toHaveBeenCalled();
  expect(web.publishDraftBatch).not.toHaveBeenCalled();
  expect(store.getPublishReport(jobId)).toMatchObject({ status: 'in_progress', counts: { unverified: 1 } });
});

it('fans out multi-shop webhooks idempotently, enforces target whitelists, and supports internal child recovery', async () => {
  const { TargetShopStore } = await import('../../src/domain/target-shops.js');
  const dir = mkdtempSync(join(tmpdir(), 'shangjia-worker-multishop-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shopStore = new TargetShopStore({ dataDir: dir, envFallback: false });
  const pA = await shopStore.createPendingShop('A店');
  const pB = await shopStore.createPendingShop('B店');
  const sA = await shopStore.completeShopSync(pA.id, { erp_shop_name: '平台一店' });
  const sB = await shopStore.completeShopSync(pB.id, { erp_shop_name: '平台二店' });

  const dbFile = join(dir, 'worker.db');
  const store = TaskStore.openWorker(dbFile, 'mock', {
    legacyDefaultTargetShopId: shopStore.getDefaultLegacyTargetShopId(),
  });
  cleanup.push(() => store.close());

  const seenExecutions: Array<{ jobId: string; module: string; target?: string | null }> = [];
  const executor: StageExecutor = async stage => {
    const job = store.getJob(stage.job_id);
    seenExecutions.push({ jobId: stage.job_id, module: stage.module, target: job?.target_shop_id });
    if (stage.module === 'M3_Sourcing') {
      return { job_id: stage.job_id, step_index: stage.step_index, module: stage.module, status: 'done', summary: { mock: true, sourced_count: 1 } };
    }
    if (stage.module === 'M4_Enrich') {
      return { job_id: stage.job_id, step_index: stage.step_index, module: stage.module, status: 'done', summary: { mock: true, qualified_shop_ids: ['sup-rec'] } };
    }
    if (stage.module === 'M5a_Draft') {
      if (job?.target_shop_id === sA.id) {
        store.upsertSupplierShop({ shop_id: 'sup-rec', shop_url: 'https://sup-rec.1688.com' });
        const recItems = [{ source_id: '1016023091513', status: 'draft' as const, product_id: 'd-rec-1' }];
        store.beginMatchedDraft(stage.job_id, 'sup-rec', sA.id, ['1016023091513']);
        store.finishDraft(stage.job_id, 'sup-rec', { target_shop_id: sA.id, draft_ids: ['d-rec-1'], items: recItems });
        store.createPublishBatch({
          batch_id: 'b-rec', job_id: stage.job_id, supplier_shop_id: 'sup-rec',
          draft_success_count: 1, draft_failed_count: 0,
          report_json: { erp: 'doudian', target_shop_id: sA.id, draft_ids: ['d-rec-1'], items: recItems },
        });
      }
      return { job_id: stage.job_id, step_index: stage.step_index, module: stage.module, status: 'awaiting_publish_confirm', summary: { mock: true } };
    }
    if (stage.module === 'M5b_Publish' && job?.target_shop_id === sA.id) {
      store.recordPublishSubmitCheckpoint(stage.job_id, 'b-rec', sA.id, ['d-rec-1']);
      return { job_id: stage.job_id, step_index: stage.step_index, module: stage.module, status: 'awaiting_reconciliation', summary: { mock: true } };
    }
    return done(stage, { mock: true });
  };

  const http = await serve(store, executor, true, {
    shopStore,
    externalWebhookClients: [
      { caller_id: 'multi', token: externalToken, allow_auto_publish: true, allowed_target_shop_ids: [sA.id, sB.id] },
      { caller_id: 'restricted', token: otherExternalToken, allow_auto_publish: false, allowed_target_shop_ids: [sA.id] },
    ],
  });

  const multiPipeline: PipelineStep[] = [
    discovery,
    { module: 'M3_Sourcing', params: {} },
    { module: 'M4_Enrich', params: { min_margin: 0.35 } },
    { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
  ];
  const headers = { 'X-Webhook-Token': externalToken };
  const restrictedHeaders = { 'X-Webhook-Token': otherExternalToken };

  // Restricted caller cannot target sB (403) and omitting target_shop_ids across multiple active shops is rejected (400).
  expect((await http.json('/webhooks/start-pipeline', {
    keyword: '夹克', event_id: 'm-denied', target_shop_ids: [sA.id, sB.id], pipeline: multiPipeline,
  }, restrictedHeaders)).status).toBe(403);
  expect((await http.json('/webhooks/start-pipeline', {
    keyword: '夹克', event_id: 'm-omit', pipeline: multiPipeline,
  }, restrictedHeaders)).status).toBe(400);

  // Order-independent replay returns same parent job, while adding/removing a target or changing policy returns 409.
  const firstRes = await http.json('/webhooks/start-pipeline', {
    keyword: '夹克', event_id: 'm-1', target_shop_ids: [sB.id, sA.id], publish_policy: 'manual_review', pipeline: multiPipeline,
  }, headers);
  expect(firstRes.status).toBe(202);
  const firstBody = await firstRes.json() as { job_id: string; deduplicated: boolean; target_shop_ids: string[] };
  expect(firstBody.deduplicated).toBe(false);

  const replayRes = await http.json('/webhooks/start-pipeline', {
    keyword: '夹克', event_id: 'm-1', target_shop_ids: [sA.id, sB.id], publish_policy: 'manual_review', pipeline: multiPipeline,
  }, headers);
  expect(replayRes.status).toBe(200);
  expect((await replayRes.json()).job_id).toBe(firstBody.job_id);

  const conflictRes = await http.json('/webhooks/start-pipeline', {
    keyword: '夹克', event_id: 'm-1', target_shop_ids: [sA.id], publish_policy: 'manual_review', pipeline: multiPipeline,
  }, headers);
  expect(conflictRes.status).toBe(409);

  await expect.poll(() => {
    const children = store.listChildJobs(firstBody.job_id);
    return children.length === 2 && children.every(c => c.status === 'awaiting_publish_confirm');
  }).toBe(true);

  const detailRes = await fetch(http.url + '/webhooks/jobs/' + firstBody.job_id, { headers });
  expect(detailRes.status).toBe(200);
  const detail = await detailRes.json() as { child_jobs: Array<{ job: { job_id: string; target_shop_id: string } }> };
  expect(detail.child_jobs.map(c => c.job.target_shop_id).sort()).toEqual([sA.id, sB.id].sort());

  // Parent M1/M3 ran once, children ran M4/M5a per shop.
  expect(seenExecutions.filter(e => e.jobId === firstBody.job_id && e.module === 'M1_Discover')).toHaveLength(1);
  expect(seenExecutions.filter(e => e.jobId === firstBody.job_id && e.module === 'M3_Sourcing')).toHaveLength(1);

  // Child internal recovery API (captcha pause + resume via /api/jobs/:id/action, and /api/jobs/:id/reconcile-publish).
  const childA = detail.child_jobs.find(c => c.job.target_shop_id === sA.id)!.job;
  const childB = detail.child_jobs.find(c => c.job.target_shop_id === sB.id)!.job;
  expect(store.resolveDraftApproval(childA.job_id, ['b-rec'], 'webhook:multi', true, [
    { batch_id: 'b-rec', target_shop_id: sA.id, draft_ids: ['d-rec-1'] },
  ])).toBe(true);
  store.recordPublishSubmitCheckpoint(childA.job_id, 'b-rec', sA.id, ['d-rec-1']);
  store.updateJobStatus(childA.job_id, 'awaiting_reconciliation', { current_step: 2 });

  const wrongOwner = await http.json(`/api/jobs/${childA.job_id}/reconcile-publish`, {
    batch_id: 'b-rec', operator: 'wrong-op',
    items: [{ draft_id: 'd-rec-1', decision: 'published', douyin_product_id: 'dy-1', evidence: '核实已上架' }],
  }, { 'X-Worker-Token': internalToken });
  expect(wrongOwner.status).toBe(403);

  const recOk = await http.json(`/api/jobs/${childA.job_id}/reconcile-publish`, {
    batch_id: 'b-rec',
    items: [{ draft_id: 'd-rec-1', decision: 'published', douyin_product_id: 'dy-1', evidence: '核实已上架' }],
  }, { 'X-Worker-Token': internalToken });
  expect(recOk.status).toBe(200);
  expect((await recOk.json()).finalized).toBe(true);
  expect(store.getJob(childA.job_id)?.status).toBe('done');

  const pauseId = store.appendStepLog({
    job_id: childB.job_id,
    step_index: 1,
    module_name: 'M5a_Draft',
    status: 'paused_captcha',
    summary: { reason: 'mock captcha' },
  });
  store.updateJobStatus(childB.job_id, 'paused_captcha', { current_step: 1 });
  const resumeB = await http.json(`/api/jobs/${childB.job_id}/action`, {
    action: 'resume_captcha',
    step_index: 1,
    pause_id: pauseId,
  }, { 'X-Worker-Token': internalToken });
  expect(resumeB.status).toBe(200);
  await expect.poll(() => store.getJob(childB.job_id)?.status).toBe('awaiting_publish_confirm');

  store.updateJobStatus(childB.job_id, 'failed', { current_step: 1 });
  const cancelB = await http.json(`/api/jobs/${childB.job_id}/action`, {
    action: 'cancel_job',
  }, { 'X-Worker-Token': internalToken });
  expect(cancelB.status).toBe(200);
  expect(store.getJob(childB.job_id)?.status).toBe('cancelled');
});
