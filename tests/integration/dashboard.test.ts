import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { get, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceRunner, type StageExecutor } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { CaptchaDetectedError, type WebAutomationAdapter } from '../../src/runner/stage-adapters.js';
import { createApp } from '../../src/server.js';
import { TaskStore } from '../../src/store/task-store.js';
import { readItemEvidence, writeItemEvidence } from '../../src/store/item-evidence.js';
import { normalizePipeline } from '../../src/domain/pipeline.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

let store: TaskStore;
let server: Server | undefined;
let stopWorker: (() => void) | undefined;
let baseUrl: string;
let tmpDir: string;
let captureDir: string;
let outsideDir: string;
const browserToken = 'ab'.repeat(32);
const browserOwner = 'dashboard:' + createHash('sha256').update(browserToken).digest('hex');

function dashboardFetch(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('Cookie')) headers.set('Cookie', 'shangjia_operator=' + browserToken);
  return fetch(url, { ...init, headers });
}

async function startServer(options: {
  executor?: StageExecutor;
  dashboardEnabled?: boolean;
  publishEnabled?: boolean;
  mock?: boolean;
  token?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  checkBrowserAuth?: () => Promise<import('../../src/domain/browser-auth.js').BrowserAuthStatus>;
  openBrowserLogin?: (site: '1688' | 'doudian', jobId?: string, shopId?: string) => Promise<void>;
  syncShopIdentity?: (shop: import('../../src/domain/target-shops.js').TargetShopConfig) => Promise<import('../../src/domain/target-shops.js').SyncedShopIdentity>;
  shopStore?: import('../../src/domain/target-shops.js').TargetShopStore;
} = {}) {
  const runner = new DeviceRunner(store, options.executor);
  const app = createApp(store, runner, {
    token: options.token,
    dashboardEnabled: options.dashboardEnabled,
    publishEnabled: options.publishEnabled ?? true,
    mock: options.mock ?? false,
    captureDir,
    openSourcingBrowser: options.openSourcingBrowser,
    checkBrowserAuth: options.checkBrowserAuth,
    openBrowserLogin: options.openBrowserLogin,
    syncShopIdentity: options.syncShopIdentity,
    shopStore: options.shopStore,
  });
  stopWorker = app.locals.stopWorker;
  server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

function extractRequestId(html: string): string {
  const match = html.match(/name="request_id" value="([^"]+)"/);
  if (!match) throw new Error('request_id input not found in HTML');
  return match[1];
}

function postForm(urlPath: string, params: Record<string, string | string[]>, headers: Record<string, string> = {}) {
  const body = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (Array.isArray(val)) val.forEach(item => body.append(key, item));
    else body.append(key, val);
  }
  return dashboardFetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: body.toString(),
  });
}

describe('Dashboard and optional-Feishu worker control', () => {
  beforeEach(() => {
    // Live-mode dashboard integration flows use a representative configured ERP.
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '测试目标店铺');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', '测试目标店铺');
    vi.stubEnv('DOUDIAN_PUBLISHED_URL', 'https://fxg.jinritemai.com/ffa/g/list');
    vi.stubEnv('DOUDIAN_PUBLISHED_ROW_SELECTOR', '.published-row');
    vi.stubEnv('DOUDIAN_DRAFT_CHECKBOX_SELECTOR', 'input[type="checkbox"]');
    vi.stubEnv('DOUDIAN_SELECTED_COUNT_SELECTOR', '.selected-count');
    vi.stubEnv('DOUDIAN_PUBLISH_BUTTON_SELECTOR', '.publish-button');
    for (const key of [
      'ENTRY_URL', 'SOURCE_SHOP_INPUT_SELECTOR', 'SOURCE_SEARCH_BUTTON_SELECTOR', 'SOURCE_SALES_DESC_ROW_SELECTOR',
      'SOURCE_ID_ATTRIBUTE', 'SOURCE_CHECKBOX_SELECTOR', 'SOURCE_SELECTED_COUNT_SELECTOR', 'SAVE_DRAFT_BUTTON_SELECTOR',
      'DRAFT_RECEIPT_READY_SELECTOR', 'DRAFT_RECEIPT_ROW_SELECTOR', 'DRAFT_ID_ATTRIBUTE', 'DRAFT_URL',
      'DRAFT_ROW_SELECTOR', 'DRAFT_CHECKBOX_SELECTOR', 'SELECTED_COUNT_SELECTOR', 'PUBLISH_BUTTON_SELECTOR',
      'PUBLISHED_URL', 'PUBLISHED_ROW_SELECTOR',
    ]) vi.stubEnv(`MIAOSHOU_${key}`, `.${key.toLowerCase()}`);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shangjia-dash-'));
    captureDir = path.join(tmpDir, 'captures');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(captureDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    store = new TaskStore(':memory:');
  });

  it('preflights required browser logins and exposes the login opener routes', async () => {
    let loggedIn1688 = false;
    const opened: string[] = [];
    const authStatus = (): import('../../src/domain/browser-auth.js').BrowserAuthStatus => ({ browserConnected: true, sites: {
      '1688': { site: '1688', label: '1688', loggedIn: loggedIn1688, ...(loggedIn1688 ? {} : { reason: '未检测到 1688 登录态' }) },
      doudian: { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: false, reason: '未检测到抖店后台与店长搬家登录态' },
    } });
    await startServer({ checkBrowserAuth: async () => authStatus(), openBrowserLogin: async site => { opened.push(site); } });
    const list = await (await dashboardFetch(baseUrl + '/dashboard')).text();
    const requestId = extractRequestId(list);
    const common = { request_id: requestId, keyword: '登录测试', limit: '2', sales_min: '0', sales_max: '100', step_selection: 'yes' };
    const m1 = await postForm('/dashboard/jobs', common);
    expect(m1.status).toBe(303);
    expect(store.getJob('job_' + requestId)?.pipeline.map(step => step.module)).toEqual(['M1_Discover']);
    const invalidCreate = await postForm('/dashboard/jobs', { ...common, request_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', keyword: '' });
    expect(invalidCreate.status).toBe(400);
    expect(await invalidCreate.text()).toContain('浏览器登录检查');
    const invalidContinue = await postForm(`${m1.headers.get('location')}/continue`, {});
    expect(invalidContinue.status).toBe(400);
    expect(await invalidContinue.text()).toContain('浏览器登录检查');

    const blockedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const blocked = await postForm('/dashboard/jobs', { ...common, request_id: blockedId, sourcing: 'yes' });
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toContain('1688');
    expect(store.getJob('job_' + blockedId)).toBeNull();

    const statusResponse = await dashboardFetch(baseUrl + '/dashboard/browser-auth');
    expect(statusResponse.status).toBe(200);
    expect(await statusResponse.json()).toMatchObject({ browserConnected: true, sites: { '1688': { loggedIn: false } } });
    expect((await postForm('/dashboard/browser-auth/open', { site: 'bogus' })).status).toBe(400);
    const openedResponse = await postForm('/dashboard/browser-auth/open', { site: '1688', return_to: '//evil.example' });
    expect(openedResponse.status).toBe(303);
    expect(openedResponse.headers.get('location')).toBe('/dashboard');
    expect(opened).toEqual(['1688']);
  });

  it('checks browser auth before committing continuation steps', async () => {
    let loggedIn1688 = false;
    let loggedInDoudian = false;
    const authStatus = (): import('../../src/domain/browser-auth.js').BrowserAuthStatus => ({ browserConnected: true, sites: {
      '1688': { site: '1688', label: '1688', loggedIn: loggedIn1688 },
      doudian: { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: loggedInDoudian, ...(loggedInDoudian ? {} : { reason: '未检测到抖店后台与店长搬家登录态' }) },
    } });
    await startServer({ checkBrowserAuth: async () => authStatus() });
    const sourcingJob = 'board_auth_continue_sourcing';
    store.createJob({ job_id: sourcingJob, owner_id: browserOwner, raw_prompt: '货源任务', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '货源任务' } },
    ]) });
    store.insertCandidateItem({ job_id: sourcingJob, item_id: 'sourcing_auth_item', douyin_title: '测试商品', douyin_price: 100, douyin_sales: 50, image_path: 'item.png' });
    store.updateJobStatus(sourcingJob, 'done', { current_step: 1 });
    const sourcingValues = { sourcing: 'yes' };
    const sourcingBlocked = await postForm(`/dashboard/jobs/${sourcingJob}/continue`, sourcingValues);
    expect(sourcingBlocked.status).toBe(409);
    expect(store.getJob(sourcingJob)?.pipeline).toHaveLength(1);
    loggedIn1688 = true;
    expect((await postForm(`/dashboard/jobs/${sourcingJob}/continue`, sourcingValues)).status).toBe(303);

    const draftJob = 'board_auth_continue_draft';
    const completed = normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '草稿任务' } },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M4_Enrich', params: {} },
    ]);
    store.createJob({ job_id: draftJob, owner_id: browserOwner, raw_prompt: '草稿任务', pipeline: completed });
    store.insertCandidateItem({ job_id: draftJob, item_id: 'draft_auth_item', douyin_title: '达标商品', douyin_price: 100, douyin_sales: 50, image_path: 'item.png' });
    store.updateItemEnrichDecision('draft_auth_item', 'qualified', 0.4);
    store.updateJobStatus(draftJob, 'done', { current_step: completed.length });
    const draftValues = { draft: 'yes', publish_policy: 'draft_only' };
    const draftBlocked = await postForm(`/dashboard/jobs/${draftJob}/continue`, draftValues);
    expect(draftBlocked.status).toBe(409);
    expect(store.getJob(draftJob)?.pipeline).toHaveLength(3);
    loggedInDoudian = true;
    expect((await postForm(`/dashboard/jobs/${draftJob}/continue`, draftValues)).status).toBe(303);
  });

  it('continues a completed M1 Job through appended M3, M4, and M5a stages', async () => {
    await startServer({ mock: true });
    const jobId = 'board_continue_pipeline';
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '续接测试', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '续接测试', limit: 1 } },
    ]) });
    store.insertCandidateItem({ job_id: jobId, item_id: 'continue_item', douyin_title: '测试商品', douyin_price: 100, douyin_sales: 50, image_path: 'item.png' });
    store.updateJobStatus(jobId, 'done', { current_step: 1 });
    const response = await postForm(`/dashboard/jobs/${jobId}/continue`, {
      sourcing: 'yes', enrich: 'yes', draft: 'yes', margin: '35', publish_policy: 'draft_only',
    });
    expect(response.status).toBe(303);
    expect(store.getJob(jobId)?.pipeline.map(step => step.module)).toEqual([
      'M1_Discover', 'M3_Sourcing', 'M4_Enrich', 'M5a_Draft',
    ]);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
    expect(store.describeJob(jobId)?.steps.filter(step => step.status === 'done').map(step => step.module_name))
      .toEqual(['M3_Sourcing', 'M4_Enrich', 'M5a_Draft']);
  });

  it('renders continuation constraints and reports empty, unauthorized, and itemless continuation attempts once', async () => {
    await startServer({ mock: true });
    const enrichedPipeline = normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '已核算商品' } },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M4_Enrich', params: {} },
    ]);
    store.createJob({ job_id: 'board_continue_constraints', owner_id: browserOwner, raw_prompt: '已核算商品', pipeline: enrichedPipeline });
    store.insertCandidateItem({ job_id: 'board_continue_constraints', item_id: 'qualified_item', douyin_title: '达标商品', douyin_price: 100, douyin_sales: 50, image_path: 'item.png' });
    store.updateItemEnrichDecision('qualified_item', 'qualified', 0.4);
    store.updateJobStatus('board_continue_constraints', 'done', { current_step: enrichedPipeline.length });

    const detail = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_continue_constraints`)).text();
    expect(detail).toMatch(/id="continue-price_check"[^>]*disabled/);
    expect(detail).toContain('拼多多比价（已跳过）');
    expect(detail).toMatch(/id="continue-draft"[^>]*>/);
    expect(detail).not.toMatch(/id="continue-draft"[^>]*disabled/);
    expect(detail).not.toContain('1688 图搜后的拼多多比价会与毛利核算一并执行。');

    const empty = await postForm('/dashboard/jobs/board_continue_constraints/continue', {});
    expect(empty.status).toBe(400);
    expect(((await empty.text()).match(/role="alert"/g) ?? [])).toHaveLength(1);

    const nonOwner = await postForm('/dashboard/jobs/board_continue_constraints/continue', { draft: 'yes', publish_policy: 'draft_only' }, {
      Cookie: `shangjia_operator=${'cd'.repeat(32)}`,
    });
    expect(nonOwner.status).toBe(403);

    store.createJob({ job_id: 'board_continue_without_items', owner_id: 'dashboard:another-browser', raw_prompt: '空任务', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '空任务' } },
    ]) });
    store.updateJobStatus('board_continue_without_items', 'done', { current_step: 1 });
    const itemless = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_continue_without_items`)).text();
    expect(itemless).not.toContain('data-continue-job-form');
    expect(itemless).not.toContain('请在发起此任务的浏览器中操作。');
  });

  afterEach(async () => {
    const listener = server;
    if (listener) await new Promise<void>(resolve => listener.close(() => resolve()));
    server = undefined;
    try {
      await expect.poll(() => store.getRunningJob(), { timeout: 3500 }).toBeNull();
    } finally {
      stopWorker?.();
      stopWorker = undefined;
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it('disables dashboard routes when dashboardEnabled is false', async () => {
    await startServer({ dashboardEnabled: false });
    const health = await dashboardFetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: 'live', job_orchestrator: 'worker', dashboard: false });
    expect((await dashboardFetch(`${baseUrl}/dashboard`, { redirect: 'manual' })).status).toBe(404);
    expect((await dashboardFetch(`${baseUrl}/`, { redirect: 'manual' })).status).toBe(404);
  });

  it('issues a local browser identity and binds dashboard operations to the browser that created the job', async () => {
    await startServer();
    store.createJob({
      job_id: 'occupies_device', owner_id: browserOwner, raw_prompt: '设备占用',
      pipeline: [{ module: 'M1_Discover', params: {} }],
    });
    store.updateJobStatus('occupies_device', 'paused_captcha');
    const first = await fetch(baseUrl + '/dashboard');
    const setCookie = first.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^shangjia_operator=[a-f0-9]{64};/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const request_id = extractRequestId(await first.text());
    const otherHost = await new Promise<number | undefined>((resolve, reject) => {
      get(baseUrl + '/dashboard', { headers: { Host: 'worker.example.test' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    expect(otherHost).toBe(403);
    const args = { request_id, keyword: '测试商品', sales_min: '10', sales_max: '100', limit: '1', step_selection: 'yes' };
    expect((await postForm('/dashboard/jobs', args, { Cookie: '' })).status).toBe(403);
    const created = await postForm('/dashboard/jobs', args, { Cookie: setCookie.split(';')[0] });
    expect(created.status).toBe(303);
    const jobPath = created.headers.get('location')!;
    expect(store.getJob('job_' + request_id)?.status).toBe('queued');
    expect((await postForm(jobPath + '/action', { action: 'cancel_job' })).status).toBe(403);
    expect(await (await dashboardFetch(baseUrl + jobPath)).text()).toContain('请在发起此任务的浏览器中操作');
    expect((await postForm(jobPath + '/action', { action: 'cancel_job' }, { Cookie: setCookie.split(';')[0] })).status).toBe(303);
  });

  it('continues an existing Android sleep failure and offers a fresh button if the device is still locked', async () => {
    let attempts = 0;
    const executor = createPipelineStageExecutor({ store, mobile: {
      async discoverDouyinItems() {
        attempts += 1;
        if (attempts === 1) throw new Error('Android 屏幕处于休眠，请唤醒并解锁设备后重试');
        if (attempts === 2) {
          throw new CaptchaDetectedError('M1_Discover', undefined, '请解锁 Android 设备', 'android_unlock_required');
        }
        return [];
      },
      async searchPddByImage() { throw new Error('unexpected price check'); },
    }, web: {
      async search1688ByImage() { throw new Error('unexpected sourcing'); },
      async draftTopProducts() { throw new Error('unexpected draft'); },
      async publishDraftBatch() { throw new Error('unexpected publish'); },
      async verifyPublished() { throw new Error('unexpected verification'); },
    } });
    await startServer({ executor });
    const requestId = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
    const created = await postForm('/dashboard/jobs', {
      request_id: requestId, keyword: '男装', limit: '10', sales_min: '10', sales_max: '1000', margin: '35',
    });
    expect(created.status).toBe(303);
    const detail = created.headers.get('location')!;
    const jobId = detail.split('/').pop()!;
    await expect.poll(() => store.getJob(jobId)?.status).toBe('failed');
    expect(await (await dashboardFetch(`${baseUrl}${detail}`)).text()).toContain('已解锁，继续执行');

    const resume = (id: number) => postForm(`${detail}/action`, {
      action: 'resume_captcha', step_index: '0', pause_id: String(id),
    });
    const failedId = store.latestLogId(jobId)!;
    const retryFailed = () => postForm(`${detail}/action`, { action: 'retry_failed', review_id: String(failedId) });
    expect((await retryFailed()).status).toBe(303);
    await expect.poll(() => store.getJob(jobId)).toMatchObject({ status: 'paused_captcha', current_step: 0, error_msg: null });
    const pausedHtml = await (await dashboardFetch(`${baseUrl}${detail}`)).text();
    expect(pausedHtml).toContain('已解锁，继续执行');
    expect(pausedHtml).toContain('请解锁 Android 设备');
    expect((await retryFailed()).status).toBe(409);
    expect((await resume(store.currentPauseId(jobId, 0)!)).status).toBe(303);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
    expect(attempts).toBe(3);
  });

  it.each([
    ['draft_only', '已完成', '仅保留草稿'],
    ['manual_review', '等待上架审批', '人工审批后上架'],
    ['auto', '已完成', '自动上架'],
  ])('shows the saved %s policy and the shared draft report', async (policy, status, label) => {
    await startServer({ mock: true });
    const list = await (await dashboardFetch(baseUrl + '/dashboard')).text();
    expect(list).toContain(`name="publish_policy" value="${policy}"`);
    const created = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(list), keyword: '夹克', limit: '5', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish_policy: policy,
    });
    expect(created.status).toBe(303);
    const read = async () => (await dashboardFetch(baseUrl + created.headers.get('location'))).text();
    await expect.poll(read).toContain('草稿汇总报告');
    const html = await read();
    expect(html).toContain(status);
    expect(html).toContain(`<dt>上架策略</dt><dd>${label}</dd>`);
    expect(html).toContain('¥39 - ¥129');
    expect(html).toContain('42%');
    if (policy === 'manual_review') {
      expect(html).toContain('确认模拟上架');
    } else {
      expect(html).not.toContain('确认模拟上架');
      expect((await postForm(created.headers.get('location') + '/action', { action: 'confirm_publish' })).status).toBe(409);
    }
  });

  it('shows saved selection progress and a custom total limit before discovery ends', async () => {
    let release!: () => void;
    let report!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reported = new Promise<void>(resolve => { report = resolve; });
    const unexpected = async () => { throw new Error('unexpected follow-up stage'); };
    const executor = createPipelineStageExecutor({ store, mobile: {
      async discoverDouyinItems(input) {
        input.onItem?.({ title: '通过筛选的夹克', price: 39, sales: 120, image_path: 'fixture.png' });
        input.onProgress?.({ kind: 'rejected_logo', title: '带品牌标记的夹克' });
        report();
        await gate;
        return { items: [], stopReason: 'search_exhausted', searchRetries: 0, logoRejectedCount: 1 };
      },
      searchPddByImage: unexpected,
    }, web: {
      search1688ByImage: unexpected, draftTopProducts: unexpected, publishDraftBatch: unexpected, verifyPublished: unexpected,
    } });
    await startServer({ executor });
    const list = await (await dashboardFetch(baseUrl + '/dashboard')).text();
    expect(list).toContain('抖音选品总时限（分钟）');
    expect(list).toContain('创建任务并执行');
    const params = { request_id: extractRequestId(list), keyword: '夹克', limit: '2', sales_min: '10',
      sales_max: '1000', step_selection: 'yes' };
    expect((await postForm('/dashboard/jobs', { ...params, time_limit_minutes: '0' })).status).toBe(400);
    const created = await postForm('/dashboard/jobs', { ...params, time_limit_minutes: '3' });
    expect(created.status).toBe(303);
    const detail = created.headers.get('location')!;
    const id = detail.split('/').pop()!;
    await reported;
    try {
      expect(store.getJob(id)?.status).toBe('running');
      const html = await (await dashboardFetch(baseUrl + detail)).text();
      expect(html).toContain('正在继续查找 · 已入选 1/2 · 剔除 1 次');
      expect(html).toContain('已剔除，主图含 Logo · 带品牌标记的夹克');
      expect(html).toContain('总时限 3 分 0 秒');
      expect(html).toContain('data-auto-refresh="discovery-events"');
      expect(html).toContain('通过筛选的夹克');
    } finally {
      release();
      await expect.poll(() => store.getJob(id)?.status).toBe('failed');
    }
  });

  it('opens 1688 via the Worker browser and fills a legacy discovery shortfall before sourcing', async () => {
    const jobId = 'board_legacy_shortfall';
    const detail = `/dashboard/jobs/${jobId}`;
    const first = { title: '已选夹克', price: 110, sales: 50, image_path: 'first.png' };
    const second = { title: '另一款夹克', price: 90, sales: 40, image_path: 'second.png' };
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '夹克', pipeline: [
      { module: 'M1_Discover', params: { limit: 2 } }, { module: 'M3_Sourcing', params: {} },
    ] });
    store.insertCandidateItem({ job_id: jobId, item_id: `${jobId}_item_1`, douyin_title: first.title,
      douyin_price: first.price, douyin_sales: first.sales, image_path: first.image_path });
    store.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'done',
      summary: { target_count: 2, discovered_count: 1, stop_reason: 'budget_exhausted' } });
    store.updateJobStatus(jobId, 'failed', { current_step: 1, error_msg: 'CDP 404' });
    const reviewId = store.appendStepLog({ job_id: jobId, step_index: 1, module_name: 'M3_Sourcing', status: 'failed' });
    const opened: string[] = [];
    const sourced: string[] = [];
    await startServer({ openSourcingBrowser: async id => { opened.push(id); }, executor: createPipelineStageExecutor({ store, mobile: {
      async discoverDouyinItems({ limit, existingTitles, onItem }) {
        expect(limit).toBe(1);
        expect(existingTitles).toEqual([first.title]);
        onItem?.(second);
        return [first, second];
      },
      async searchPddByImage() { throw new Error('unexpected price check'); },
    }, web: {
      async search1688ByImage({ localImagePath }) { sourced.push(localImagePath); return []; },
      async draftTopProducts() { throw new Error('unexpected draft'); },
      async publishDraftBatch() { throw new Error('unexpected publish'); },
      async verifyPublished() { return []; },
    } }) });
    const html = await (await dashboardFetch(baseUrl + detail)).text();
    expect(html).toContain('在任务 Chrome 中打开 1688');
    expect(html).toContain('继续补足选品');
    const logs = html.slice(html.indexOf('id="logs-title"'));
    expect(logs.indexOf('抖音选品')).toBeLessThan(logs.indexOf('1688 图搜'));

    expect((await postForm(`${detail}/open-1688`, {}, { Origin: 'https://other.example' })).status).toBe(403);
    const openResponse = await postForm(`${detail}/open-1688`, {});
    expect(openResponse.status).toBe(303);
    expect(opened).toEqual([jobId]);
    expect(await (await dashboardFetch(baseUrl + openResponse.headers.get('location'))).text()).toContain('已在 Worker 使用的 Chrome 中打开 1688');
    expect((await postForm(`${detail}/action`, { action: 'retry_failed', review_id: String(reviewId) })).status).toBe(303);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
    expect(store.listJobItems(jobId).map(item => item.douyin_title)).toEqual([first.title, second.title]);
    expect(sourced).toEqual([first.image_path, second.image_path]);
  });

  it('lets an operator accept a partial M1 result and dispatch the remaining pipeline', async () => {
    const jobId = 'board_partial_discovery';
    const detail = `/dashboard/jobs/${jobId}`;
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '夹克', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '夹克', limit: 2 } }, { module: 'M3_Sourcing', params: {} },
    ]) });
    store.insertCandidateItem({ job_id: jobId, item_id: 'partial-item', douyin_title: '已选夹克', douyin_price: 100,
      douyin_sales: 20, image_path: 'item.png' });
    store.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { keyword: '夹克', target_count: 2, discovered_count: 1, stop_reason: 'time_limit_reached' } });
    store.updateJobStatus(jobId, 'failed', { error_msg: '抖音选品超时' });
    const reviewId = store.currentFailureId(store.getJob(jobId)!)!;
    const sourced: string[] = [];
    const unexpected = async () => { throw new Error('unexpected stage'); };
    const executor = createPipelineStageExecutor({ store, mobile: {
      discoverDouyinItems: unexpected, searchPddByImage: unexpected,
    }, web: {
      async search1688ByImage({ itemId }) { sourced.push(itemId); return []; },
      draftTopProducts: unexpected, publishDraftBatch: unexpected, verifyPublished: unexpected,
    } });
    let loggedIn1688 = false;
    const authStatus = () => ({ browserConnected: true, sites: {
      '1688': { site: '1688' as const, label: '1688', loggedIn: loggedIn1688,
        ...(!loggedIn1688 ? { reason: '未检测到 1688 登录态' } : {}) },
      doudian: { site: 'doudian' as const, label: '抖店 / 店长搬家', loggedIn: true },
    } });
    await startServer({ executor, checkBrowserAuth: async () => authStatus() });
    const before = await (await dashboardFetch(baseUrl + detail)).text();
    expect(before).toContain('按现有 1 款继续后续阶段');
    expect(before).toContain('继续补足选品');
    expect((await postForm(`${detail}/action`, { action: 'proceed_partial_discovery', review_id: String(reviewId) })).status).toBe(409);
    expect(store.getJob(jobId)?.status).toBe('failed');
    loggedIn1688 = true;
    expect((await postForm(`${detail}/action`, { action: 'proceed_partial_discovery', review_id: String(reviewId) })).status).toBe(303);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('done');
    expect(store.getJob(jobId)?.current_step).toBe(2);
    expect(store.describeJob(jobId)?.steps).toContainEqual(expect.objectContaining({
      step_index: 0, module_name: 'M1_Discover', status: 'done',
      summary_json: expect.stringContaining('"accepted_partial":true'),
    }));
    expect(sourced).toEqual(['partial-item']);
  });

  it('shows both expired discovery actions and extends the time limit before rerunning M1', async () => {
    const jobId = 'board_partial_expired';
    const detail = `/dashboard/jobs/${jobId}`;
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '夹克', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '夹克', limit: 2, time_limit_minutes: 1 } },
      { module: 'M3_Sourcing', params: {} },
    ]) });
    store.insertCandidateItem({ job_id: jobId, item_id: 'expired-item', douyin_title: '已选夹克', douyin_price: 100,
      douyin_sales: 20, image_path: 'item.png' });
    const originalDeadline = store.beginDiscoveryProgress(jobId, 1);
    store['db'].prepare('UPDATE douyin_discovery_progress SET deadline_ms = ? WHERE job_id = ?').run(Date.now() - 1000, jobId);
    store.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { keyword: '夹克', target_count: 2, discovered_count: 1, stop_reason: 'time_limit_reached' } });
    store.updateJobStatus(jobId, 'failed', { error_msg: '抖音选品超时' });
    const reviewId = store.currentFailureId(store.getJob(jobId)!)!;
    const discovered: string[] = [];
    const executor = createPipelineStageExecutor({ store, mobile: {
      async discoverDouyinItems(input) {
        discovered.push(input.jobId);
        return { items: [], stopReason: 'no_qualified_items', searchRetries: 0, logoRejectedCount: 0 };
      },
      async searchPddByImage() { throw new Error('unexpected price check'); },
    }, web: {
      async search1688ByImage() { return []; },
      async draftTopProducts() { throw new Error('unexpected draft'); },
      async publishDraftBatch() { throw new Error('unexpected publish'); },
      async verifyPublished() { throw new Error('unexpected verification'); },
    } });
    await startServer({ executor });
    const html = await (await dashboardFetch(baseUrl + detail)).text();
    expect(html).toContain('id="discovery-extension"');
    expect(html).toContain('name="extra_minutes"');
    expect(html).toContain('延长并继续选品');
    expect(html).toContain('按现有 1 款继续后续阶段');

    const expiredDeadline = store.getDiscoveryProgress(jobId)!.deadline_ms;
    expect(expiredDeadline).toBeLessThanOrEqual(Date.now());
    const response = await postForm(`${detail}/action`, {
      action: 'extend_discovery', review_id: String(reviewId), extra_minutes: '5',
    });
    expect(response.status).toBe(303);
    await expect.poll(() => discovered).toEqual([jobId]);
    expect(store.getDiscoveryProgress(jobId)!.deadline_ms).toBeGreaterThan(expiredDeadline);
    expect(store.getDiscoveryProgress(jobId)!.deadline_ms).toBeGreaterThan(originalDeadline);
  });

  it('ends a one-stage partial discovery and exposes the later-stage continuation form', async () => {
    const jobId = 'board_partial_only';
    const detail = `/dashboard/jobs/${jobId}`;
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '衬衫', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '衬衫', limit: 2 } },
    ]) });
    store.insertCandidateItem({ job_id: jobId, item_id: 'partial-only-item', douyin_title: '已选衬衫', douyin_price: 80,
      douyin_sales: 12, image_path: 'item.png' });
    store.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { target_count: 2, discovered_count: 1, stop_reason: 'no_qualified_items' } });
    store.updateJobStatus(jobId, 'failed', { error_msg: '未达到选品目标' });
    const reviewId = store.currentFailureId(store.getJob(jobId)!)!;
    await startServer();
    const before = await (await dashboardFetch(baseUrl + detail)).text();
    expect(before).toContain('按现有 1 款结束选品');
    expect((await postForm(`${detail}/action`, { action: 'proceed_partial_discovery', review_id: String(reviewId) })).status).toBe(303);
    const html = await (await dashboardFetch(baseUrl + detail)).text();
    expect(store.getJob(jobId)).toMatchObject({ status: 'done', current_step: 1, error_msg: null });
    expect(html).toContain('继续执行后续阶段');
    expect(html).toContain('data-continue-job-form');
  });

  it('hides and rejects partial acceptance when an M1 failure has no candidates', async () => {
    const jobId = 'board_partial_empty';
    const detail = `/dashboard/jobs/${jobId}`;
    store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '鞋子', pipeline: normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '鞋子', limit: 2 } }, { module: 'M3_Sourcing', params: {} },
    ]) });
    store.appendStepLog({ job_id: jobId, step_index: 0, module_name: 'M1_Discover', status: 'failed',
      summary: { target_count: 2, discovered_count: 0, stop_reason: 'no_qualified_items' } });
    store.updateJobStatus(jobId, 'failed', { error_msg: '未达到选品目标' });
    const reviewId = store.currentFailureId(store.getJob(jobId)!)!;
    await startServer();
    const html = await (await dashboardFetch(baseUrl + detail)).text();
    expect(html).not.toContain('proceed_partial_discovery');
    expect(html).not.toContain('按现有 0 款');
    expect((await postForm(`${detail}/action`, { action: 'proceed_partial_discovery', review_id: String(reviewId) })).status).toBe(409);
    expect(store.getJob(jobId)).toMatchObject({ status: 'failed', current_step: 0 });
  });

  it('serves dashboard directly without login, enforces strict headers, and blocks cross-site POSTs', async () => {
    await startServer({  });

    const health = await dashboardFetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: 'live', job_orchestrator: 'worker', dashboard: true });

    const rootRes = await dashboardFetch(`${baseUrl}/`, { redirect: 'manual' });
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('location')).toBe('/dashboard');

    const listRes = await dashboardFetch(`${baseUrl}/dashboard`, { redirect: 'manual' });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('no-store');
    expect(listRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(listRes.headers.get('referrer-policy')).toBe('same-origin');
    expect(listRes.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(listRes.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(listRes.headers.get('content-security-policy')).toContain("img-src 'self' data:");
    expect(listRes.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    const html = await listRes.text();
    expect(html).not.toContain('退出登录');
    const reqId = extractRequestId(html);

    for (const asset of [
      '/dashboard/assets/bootstrap.css',
      '/dashboard/assets/dashboard.css',
      '/dashboard/assets/dashboard.js',
      '/dashboard/assets/favicon.svg',
    ]) {
      const assetRes = await dashboardFetch(`${baseUrl}${asset}`);
      expect(assetRes.status).toBe(200);
    }

    // Cross-site, mismatched Origin, and Origin: null POST requests are blocked.
    const validParams = { request_id: reqId, keyword: '测试', limit: '10', sales_min: '10', sales_max: '100', margin: '35' };
    expect((await postForm('/dashboard/jobs', validParams, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await postForm('/dashboard/jobs', validParams, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await postForm('/dashboard/jobs', validParams, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' })).status).toBe(403);

    // Same-origin browser POST succeeds.
    const sameOriginRes = await postForm('/dashboard/jobs', validParams, {
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    });
    expect(sameOriginRes.status).toBe(303);
    expect(sameOriginRes.headers.get('location')).toBe(`/dashboard/jobs/job_${reqId}`);
  });

  it('validates create-job inputs, preserves values on 400, deduplicates request_id, filters, and paginates', async () => {
    await startServer({ mock: true });
    const html = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(html).toContain('当前环境：模拟运行');

    const reqId = extractRequestId(html);

    // Empty margin or limit must NOT silently coerce to 0.
    const emptyMargin = await postForm('/dashboard/jobs', {
      request_id: reqId, keyword: '休闲裤', limit: '10', sales_min: '10', sales_max: '100', margin: '',
    });
    expect(emptyMargin.status).toBe(400);
    const emptyMarginHtml = await emptyMargin.text();
    expect(emptyMarginHtml).toContain('最低预估毛利率');
    expect(emptyMarginHtml).toContain('value="休闲裤"');

    // sales_max < sales_min rejected and preserves submitted fields.
    const badSales = await postForm('/dashboard/jobs', {
      request_id: reqId, keyword: '卫衣', limit: '12', sales_min: '500', sales_max: '100', margin: '30', price_check: 'yes',
    });
    expect(badSales.status).toBe(400);
    const badSalesHtml = await badSales.text();
    expect(badSalesHtml).toContain('最高销量不能低于最低销量');
    expect(badSalesHtml).toContain('value="卫衣"');
    expect(badSalesHtml).toContain('checked');

    // Valid creation without price_check defaults to M1 -> M3 -> M4 -> M5a(doudian matched_offers).
    const created = await postForm('/dashboard/jobs', {
      request_id: reqId, keyword: '夹克', limit: '15', sales_min: '20', sales_max: '800', margin: '40',
    });
    expect(created.status).toBe(303);
    const jobLocation = created.headers.get('location')!;
    expect(jobLocation).toBe(`/dashboard/jobs/job_${reqId}`);
    const createdJob = store.getJob(`job_${reqId}`);
    expect(createdJob?.pipeline).toEqual([
      { module: 'M1_Discover', params: { keyword: '夹克', sales_min: 20, sales_max: 800, limit: 15, time_limit_minutes: 10 } },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M4_Enrich', params: { min_margin: 0.4 } },
      { module: 'M5a_Draft', params: { erp: 'doudian', top_n: 15, draft_only: true, copy_mode: 'matched_offers' } },
    ]);

    // Idempotent duplicate request_id redirects to same job without creating a duplicate.
    const dup = await postForm('/dashboard/jobs', {
      request_id: reqId, keyword: '夹克', limit: '15', sales_min: '20', sales_max: '800', margin: '40',
    });
    expect(dup.status).toBe(303);
    expect(dup.headers.get('location')).toBe(jobLocation);
    expect(store.listJobs(undefined, 10, 0).length).toBe(1);

    // Optional price_check inserts M2_PriceCheck.
    const list2 = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    const reqId2 = extractRequestId(list2);
    const withPriceCheck = await postForm('/dashboard/jobs', {
      request_id: reqId2, keyword: '衬衫', limit: '40', sales_min: '10', sales_max: '500', margin: '35', price_check: 'yes',
    });
    expect(withPriceCheck.status).toBe(303);
    expect(store.getJob(`job_${reqId2}`)?.pipeline.map(s => s.module)).toEqual([
      'M1_Discover', 'M3_Sourcing', 'M2_PriceCheck', 'M4_Enrich', 'M5a_Draft',
    ]);
    expect(store.getJob(`job_${reqId2}`)?.pipeline[2].params.scope).toBe('deferred_enrich');
    expect(store.getJob(`job_${reqId2}`)?.pipeline[4].params.top_n).toBe(30);

    // Pagination & status filtering (27 total jobs).
    for (let i = 0; i < 25; i += 1) {
      const id = `board_page_${i}`;
      store.createJob({
        job_id: id, owner_id: browserOwner, raw_prompt: `测试款_${i}`,
        pipeline: [{ module: 'M1_Discover', params: { keyword: `测试款_${i}`, limit: 5, sales_min: 10, sales_max: 100 } }],
      });
      if (i < 3) store.updateJobStatus(id, 'done');
    }

    const page1 = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(page1).toContain('下一页');
    expect(page1).not.toContain('上一页');

    const page2 = await (await dashboardFetch(`${baseUrl}/dashboard?offset=25`)).text();
    expect(page2).toContain('上一页');
    expect(page2).not.toContain('下一页');

    const filteredDone = await (await dashboardFetch(`${baseUrl}/dashboard?status=done`)).text();
    expect(filteredDone).toContain('测试款_0');
    expect(filteredDone).not.toContain('/dashboard/jobs/board_page_3');
  });

  it('creates only the selected stages and validates their dependencies', async () => {
    await startServer();
    const listHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(listHtml).toContain('当前环境：真机运行');
    expect(listHtml).toContain('name="step_selection" value="yes"');

    const cases: { fields: Record<string, string>; modules: string[] }[] = [
      { fields: {}, modules: ['M1_Discover'] },
      { fields: { price_check: 'yes' }, modules: ['M1_Discover', 'M2_PriceCheck'] },
      { fields: { sourcing: 'yes' }, modules: ['M1_Discover', 'M3_Sourcing'] },
      { fields: { sourcing: 'yes', draft: 'yes', publish_policy: 'draft_only' }, modules: ['M1_Discover', 'M3_Sourcing', 'M5a_Draft'] },
    ];
    for (const { fields, modules } of cases) {
      const requestId = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
      const created = await postForm('/dashboard/jobs', {
        request_id: requestId, keyword: '衬衫', limit: '2', sales_min: '10', sales_max: '500',
        step_selection: 'yes', ...fields,
      });
      expect(created.status).toBe(303);
      expect(store.getJob(`job_${requestId}`)?.pipeline.map(step => step.module)).toEqual(modules);
    }

    const invalid = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(listHtml), keyword: '衬衫', limit: '2', sales_min: '10', sales_max: '500',
      step_selection: 'yes', draft: 'yes', margin: '35',
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('复制到抖店草稿箱需要先选择「1688 图搜」');
    expect(store.listJobs(undefined, 10, 0)).toHaveLength(4);
  });

  it('renders and submits shop top-offer settings for creation and continuation', async () => {
    await startServer({ mock: true });
    const html = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(html).toContain('value="shop_top_offers" checked');
    expect(html).toContain('name="top_n" min="1" max="100" step="1" value="30"');
    const jsRes = await dashboardFetch(`${baseUrl}/dashboard/assets/dashboard.js`);
    expect(jsRes.status).toBe(200);
    const jsText = await jsRes.text();
    expect(jsText).toContain("copyMode === 'shop_top_offers'");
    expect(jsText).toContain('topNField.hidden = !showTopN');
    expect(jsText).toContain("allowPublish: box.dataset.allowPublish !== 'false'");
    expect(jsText).toContain('ensureErrorEl');
    expect(jsText).toContain('revealErrorEl');
    const matchedErrRes = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(html), keyword: '链接款', limit: '2', sales_min: '0', sales_max: '100',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', margin: '150', draft: 'yes', copy_mode: 'matched_offers',
    });
    expect(matchedErrRes.status).toBe(400);
    expect(await matchedErrRes.text()).toContain('data-top-n-field hidden');
    for (const topN of ['0', '101']) {
      const requestId = extractRequestId(html);
      const invalid = await postForm('/dashboard/jobs', { request_id: requestId, keyword: '销量款', limit: '2', sales_min: '0', sales_max: '100', step_selection: 'yes', sourcing: 'yes', draft: 'yes', top_n: topN, copy_mode: 'shop_top_offers' });
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).toContain(`value="${topN}"`);
    }
    for (const [index, policy] of (['manual_review', 'auto'] as const).entries()) {
      const requestId = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
      const created = await postForm('/dashboard/jobs', { request_id: requestId, keyword: '销量款', limit: '2', sales_min: '0', sales_max: '100', step_selection: 'yes', sourcing: 'yes', draft: 'yes', top_n: '60', copy_mode: 'shop_top_offers', publish_policy: policy });
      expect(created.status).toBe(303);
      expect(store.getJob(`job_${requestId}`)?.pipeline.at(-1)?.params).toMatchObject({ copy_mode: 'shop_top_offers', top_n: 60 });
      expect(store.getJob(`job_${requestId}`)?.publish_policy).toBe(policy);
    }
    const completed = normalizePipeline([{ module: 'M1_Discover', params: { keyword: '续跑销量款', limit: 2 } }, { module: 'M3_Sourcing', params: {} }, { module: 'M4_Enrich', params: {} }]);
    for (const [index, policy] of (['manual_review', 'auto'] as const).entries()) {
      const jobId = `sales_top_continue_${index}`;
      store.createJob({ job_id: jobId, owner_id: browserOwner, raw_prompt: '续跑销量款', pipeline: completed });
      store.insertCandidateItem({ job_id: jobId, item_id: `${jobId}_item`, douyin_title: '续跑商品', douyin_price: 100, douyin_sales: 20, image_path: 'image.png' });
      store.updateItemEnrichDecision(`${jobId}_item`, 'qualified', 0.5);
      store.updateJobStatus(jobId, 'done', { current_step: completed.length });
      const continued = await postForm(`/dashboard/jobs/${jobId}/continue`, { draft: 'yes', top_n: '60', copy_mode: 'shop_top_offers', publish_policy: policy });
      expect(continued.status).toBe(303);
      expect(store.getJob(jobId)?.pipeline.at(-1)?.params).toMatchObject({ copy_mode: 'shop_top_offers', top_n: 60 });
      expect(store.getJob(jobId)?.publish_policy).toBe(policy);
    }
  });

  it('guards step screenshot paths against traversal and non-image files', async () => {
    const captchaPng = path.join(captureDir, 'captcha.png');
    const outsidePng = path.join(outsideDir, 'secret.png');
    const badExt = path.join(captureDir, 'notes.txt');
    fs.writeFileSync(captchaPng, ONE_PIXEL_PNG);
    fs.writeFileSync(outsidePng, ONE_PIXEL_PNG);
    fs.writeFileSync(badExt, 'not an image');

    await startServer({  });
    store.createJob({
      job_id: 'board_img_guard', owner_id: browserOwner, raw_prompt: '卫衣',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '卫衣', limit: 5, sales_min: 10, sales_max: 100 } }],
    });
    const okId = store.appendStepLog({ job_id: 'board_img_guard', step_index: 0, module_name: 'M1_Discover', status: 'paused_captcha', screenshot_path: captchaPng });
    const outsideId = store.appendStepLog({ job_id: 'board_img_guard', step_index: 0, module_name: 'M1_Discover', status: 'done', screenshot_path: outsidePng });
    const badExtId = store.appendStepLog({ job_id: 'board_img_guard', step_index: 0, module_name: 'M1_Discover', status: 'done', screenshot_path: badExt });

    const okRes = await dashboardFetch(`${baseUrl}/dashboard/jobs/board_img_guard/image/step/${okId}`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toContain('image/png');
    expect((await dashboardFetch(`${baseUrl}/dashboard/jobs/board_img_guard/image/step/${outsideId}`)).status).toBe(404);
    expect((await dashboardFetch(`${baseUrl}/dashboard/jobs/board_img_guard/image/step/${badExtId}`)).status).toBe(404);
  });

  it('shows the first 20 products and keeps all inline details available for filtering and paging', async () => {
    await startServer();
    const job = 'board_product_pages';
    store.createJob({ job_id: job, owner_id: browserOwner, raw_prompt: '短袖',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '短袖' } }] });
    for (let index = 0; index < 21; index++) {
      store.insertCandidateItem({ item_id: `shirt-${index}`, job_id: job, douyin_title: `短袖 ${index}`,
        douyin_price: 99, douyin_sales: 100, image_path: 'shirt.png' });
    }
    const html = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${job}`)).text();
    const rows = html.match(/<tr data-product-status=[^>]+>/g) ?? [];
    expect(rows).toHaveLength(21);
    expect(rows.filter(row => !row.endsWith(' hidden>'))).toHaveLength(20);
    expect(html.match(/class="product-detail" hidden/g)).toHaveLength(21);
    expect(html).toContain('第 1 / 2 页 · 共 21 件');
  });

  it('shows stage evidence and only serves screenshots recorded against the requested job and product', async () => {
    await startServer();
    const job = 'board_evidence';
    const other = 'board_other_evidence';
    const portrait = path.join(captureDir, 'product.png');
    const douyinShot = path.join(captureDir, job, 'douyin-detail.png');
    fs.writeFileSync(portrait, ONE_PIXEL_PNG);
    fs.mkdirSync(path.dirname(douyinShot), { recursive: true });
    fs.writeFileSync(douyinShot, ONE_PIXEL_PNG);
    for (const id of [job, other]) {
      store.createJob({ job_id: id, owner_id: browserOwner, raw_prompt: '连衣裙',
        pipeline: [{ module: 'M1_Discover', params: { keyword: '连衣裙' } }] });
      store.insertCandidateItem({ item_id: id + '_item', job_id: id, douyin_title: '灰色连衣裙', douyin_item_id: '3730797928516813184',
        douyin_price: 150, douyin_sales: 10, image_path: portrait,
        douyin_detail_screenshot_path: id === job ? douyinShot : undefined });
    }
    const itemId = job + '_item';
    const url = `/dashboard/jobs/${job}`;
    const originalUrl = `${url}/image/douyin-detail/${itemId}`;
    const discoveryHtml = await (await dashboardFetch(baseUrl + url)).text();
    expect(discoveryHtml).not.toContain('role="tablist"');
    expect(discoveryHtml).toContain('data-record-key="history"><summary id="logs-title">执行记录');
    expect(discoveryHtml).toContain(`aria-controls="product-${itemId}" aria-expanded="false"`);
    expect(discoveryHtml).toContain(`<tr id="product-${itemId}" class="product-detail" hidden>`);
    expect(discoveryHtml).not.toContain('异常与待核实事项');
    expect(discoveryHtml).toContain('商品链接与截图');
    expect(discoveryHtml).toContain('抖音手机原始截图');
    expect(discoveryHtml).toContain(`src="${originalUrl}"`);
    expect(discoveryHtml).toContain(`href="${originalUrl}"`);
    const original = await dashboardFetch(baseUrl + originalUrl);
    expect(original.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await original.arrayBuffer())).toEqual(ONE_PIXEL_PNG);
    const otherUrl = `/dashboard/jobs/${other}`;
    expect((await dashboardFetch(`${baseUrl}${otherUrl}/image/douyin-detail/${itemId}`)).status).toBe(404);
    expect(await (await dashboardFetch(baseUrl + otherUrl)).text()).toContain('未保存手机原始截图');
    const photo = [{ image: ONE_PIXEL_PNG, label: '拼多多现场截图' }];
    await writeItemEvidence(captureDir, job, itemId, {
      kind: 'pdd', acceptance: true, candidates: [
        { title: '图搜 <连衣裙>', price: 86.8, salesText: '已拼10件', goodsId: '1025677109545' },
        { title: '无直链报价', price: 89.9, goodsId: 'javascript:alert(1)' },
      ],
    }, photo);
    await writeItemEvidence(captureDir, job, itemId, {
      kind: '1688', selectedOfferId: '1101351378201', candidates: [{
        shopName: '待核对店铺', shopUrl: 'javascript:alert(1)', supportsDropshipping: true,
        repeatBuyerRate: null, ratingScore: null, unitPrice: 101.89, offerId: '1101351378201',
      }],
    }, [{ image: ONE_PIXEL_PNG, label: '1688 结果图' }]);
    const pdd = await readItemEvidence(captureDir, job, itemId, 'pdd');
    const image = pdd!.images[0].file;
    const screenshot = `${url}/evidence/pdd/${itemId}/${image}`;
    const html = await (await dashboardFetch(baseUrl + url)).text();
    expect(html).toContain('商品链接与截图');
    expect(html).toContain('拼多多列表报价 · 独立验收');
    expect(html).toContain('图搜 &lt;连衣裙&gt;');
    expect(html).toContain('https://haohuo.jinritemai.com/views/product/item2?id=3730797928516813184');
    expect(html).toContain('https://mobile.yangkeduo.com/goods.html?goods_id=1025677109545');
    expect(html).toContain('<span>无直链报价</span>');
    expect(html).toContain('https://detail.1688.com/offer/1101351378201.html');
    expect(html).toContain('已选货源');
    expect(html).not.toContain('javascript:');
    expect(html).toContain(screenshot);
    expect(html).toContain('/image/item/' + itemId);

    const available = await dashboardFetch(baseUrl + screenshot);
    expect(available.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await available.arrayBuffer())).toEqual(ONE_PIXEL_PNG);
    expect((await dashboardFetch(baseUrl + screenshot.replace(job, other))).status).toBe(404);
    expect((await dashboardFetch(baseUrl + screenshot.replace(image, 'unrecorded.png'))).status).toBe(404);

    const secret = path.join(outsideDir, 'external.png');
    fs.writeFileSync(secret, ONE_PIXEL_PNG);
    fs.unlinkSync(path.join(captureDir, job, image));
    fs.symlinkSync(secret, path.join(captureDir, job, image));
    expect((await dashboardFetch(baseUrl + screenshot)).status).toBe(404);
    fs.unlinkSync(douyinShot);
    fs.symlinkSync(secret, douyinShot);
    expect((await dashboardFetch(baseUrl + originalUrl)).status).toBe(404);
  });

  it('completes full pause/resume, reconcile, publish-disabled guard, publish reconciliation, and cancel flows without Feishu', async () => {
    const captchaPng = path.join(captureDir, 'captcha.png');
    const itemPng = path.join(captureDir, 'item1.png');
    const outsidePng = path.join(outsideDir, 'secret.png');
    fs.writeFileSync(captchaPng, ONE_PIXEL_PNG);
    fs.writeFileSync(itemPng, ONE_PIXEL_PNG);
    fs.writeFileSync(outsidePng, ONE_PIXEL_PNG);

    let m1Calls = 0;
    let draftCalls = 0;
    let offerSeq = 1016023091510;
    const supplierByJob = new Map<string, string>();

    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        async discoverDouyinItems() {
          m1Calls += 1;
          if (m1Calls === 1) {
            throw new CaptchaDetectedError('M1_Discover', captchaPng, '抖音需要安全验证', 'security_verification');
          }
          return {
            items: [
              { douyin_item_id: 'dy-1', title: '美式复古工装夹克男', price: 129, sales: 320, image_path: itemPng },
              { douyin_item_id: 'dy-2', title: '水洗纯棉长袖衬衫', price: 99, sales: 180, image_path: itemPng },
            ],
            stopReason: 'target_reached',
            searchRetries: 1,
            logoRejectedCount: 3,
          };
        },
        async searchPddByImage() { return []; },
      },
      web: {
        async search1688ByImage({ jobId }) {
          offerSeq += 1;
          const shopId = supplierByJob.get(jobId) ?? 'shop-' + 'abc'[supplierByJob.size];
          supplierByJob.set(jobId, shopId);
          return [{
            shopId, shopName: '源头男装厂', shopUrl: `https://${shopId}.1688.com`,
            offerId: String(offerSeq),
            unitPrice: 40, supportsDropshipping: true, repeatBuyerRate: 0.35, ratingScore: 4.8,
          }];
        },
        async draftTopProducts() { throw new Error('unexpected whole_shop'); },
        matchedOfferTarget: () => 'target-shop-1',
        async draftMatchedOffers({ sourceIds, beforeSave }) {
          draftCalls += 1;
          beforeSave();
          if (draftCalls === 1) throw new Error('ERP 页面响应超时');
          return [
            { source_id: sourceIds[0], status: 'draft', product_id: `dy-draft-${sourceIds[0]}` },
            ...(sourceIds[1] ? [{ source_id: sourceIds[1], status: 'off_shelf' as const, product_id: `dy-offshelf-${sourceIds[1]}` }] : []),
          ];
        },
        async checkMatchedOffersStatus({ items }) {
          return items.map((item, idx) => idx === 0
            ? { source_id: item.sourceId, status: 'draft' as const, product_id: 'dy-draft-1', actual_location: 'off_shelf' as const }
            : { source_id: item.sourceId, status: 'failed' as const, detail: '缺少水洗标' });
        },
        async publishDraftBatch({ beforeSubmit }) {
          beforeSubmit();
          return { published_ids: [] };
        },
        async verifyPublished({ draftIds }) {
          return draftIds;
        },
      },
    });

    await startServer({ publishEnabled: false, mock: false, executor });
    const listHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    const reqId1 = extractRequestId(listHtml);
    const rejected = await postForm('/dashboard/jobs', {
      request_id: reqId1, keyword: '工装夹克', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish: 'yes',
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('当前环境无法正式上架');

    const job1Url = (await postForm('/dashboard/jobs', {
      request_id: reqId1, keyword: '工装夹克', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
    })).headers.get('location')!;
    const job1Id = job1Url.split('/').pop()!;

    await expect.poll(() => store.getJob(job1Id)?.status).toBe('paused_captcha');

    const pausedHtml = await (await dashboardFetch(`${baseUrl}${job1Url}`)).text();
    const pauseId = store.currentPauseId(job1Id, 0)!;
    expect(pausedHtml).toContain('class="pause-shot"');
    expect((await dashboardFetch(`${baseUrl}${job1Url}/image/step/${pauseId}`)).status).toBe(200);

    await postForm(`${job1Url}/action`, { action: 'resume_captcha', step_index: '0', pause_id: String(pauseId) });
    await expect.poll(() => store.getJob(job1Id)?.status).toBe('awaiting_reconciliation');

    // Item image serves inside captureDir and rejects outside traversal.
    expect((await dashboardFetch(`${baseUrl}${job1Url}/image/item/${job1Id}_item_1`)).status).toBe(200);
    store.insertCandidateItem({
      item_id: 'outside-item', job_id: job1Id, douyin_title: '越界样本', douyin_price: 99, douyin_sales: 10, image_path: outsidePng,
    });
    expect((await dashboardFetch(`${baseUrl}${job1Url}/image/item/outside-item`)).status).toBe(404);

    // Manual draft ID entry route and UI form are completely removed in favor of readable report + actions.
    expect((await postForm(`${job1Url}/reconcile-draft`, { shop_id: 'shop-a' })).status).toBe(404);
    const awaitingHtml = await (await dashboardFetch(`${baseUrl}${job1Url}`)).text();
    expect(awaitingHtml).not.toContain('/reconcile-draft');
    expect(awaitingHtml).not.toContain('保存回执并继续');
    expect(awaitingHtml).toContain('复制进度清单');
    expect(awaitingHtml).toContain('立即同步复制结果');
    expect(awaitingHtml).not.toContain('直接生成最终报告并结束');
    expect(awaitingHtml).toContain('前往抖店全部商品查看');
    expect(awaitingHtml).toContain('前往店长搬家复制日志查看');
    store.clearCopyMonitor(job1Id);
    store.updateJobStatus(job1Id, 'awaiting_reconciliation', { error_msg: '请点击「核对复制结果」填写并继续' });
    const legacyHtml = await (await dashboardFetch(`${baseUrl}${job1Url}`)).text();
    expect(legacyHtml).toContain('重新同步并继续监测');
    expect(legacyHtml).not.toContain('填写并继续');
    expect(legacyHtml).toContain('直接生成最终报告并结束');

    // Read-only refresh resolves receipts and settles at awaiting_publish_confirm.
    const refreshReviewId = store.latestLogId(job1Id)!;
    const refreshRes = await postForm(`${job1Url}/action`, {
      action: 'refresh_draft_receipts',
      review_id: String(refreshReviewId),
    });
    expect(refreshRes.status).toBe(303);
    await expect.poll(() => store.getJob(job1Id)?.status).toBe('awaiting_publish_confirm');
    expect(draftCalls).toBe(1);

    const draftConfirmHtml = await (await dashboardFetch(`${baseUrl}${job1Url}`)).text();
    expect(draftConfirmHtml).toContain('实际草稿');
    expect(draftConfirmHtml).toContain('复制失败');
    expect(draftConfirmHtml).toContain('1016023091511');
    expect(draftConfirmHtml).toContain('缺少水洗标');
    expect(draftConfirmHtml).toContain('本环境仅保留草稿');

    expect((await postForm(`${job1Url}/action`, { action: 'confirm_publish', batch_ids: `${job1Id}_shop_shop-a` })).status).toBe(409);
    expect((await postForm(`${job1Url}/action`, { action: 'keep_draft_only', batch_ids: `${job1Id}_shop_shop-a` })).status).toBe(303);
    expect(store.getJob(job1Id)?.status).toBe('done');
    expect(store.nextStageResult()).toBeNull();

    const draftRequestId = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
    const draftCreated = await postForm('/dashboard/jobs', {
      request_id: draftRequestId, keyword: '短款夹克', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes',
    });
    expect(draftCreated.status).toBe(303);
    const draftJobId = `job_${draftRequestId}`;
    const draftUrl = `/dashboard/jobs/${draftJobId}`;
    await expect.poll(() => store.getJob(draftJobId)?.status).toBe('done');
    expect(store.getPublishBatch(`${draftJobId}_shop_shop-b`)?.status).toBe('drafted');
    const draftHtml = await (await dashboardFetch(`${baseUrl}${draftUrl}`)).text();
    expect(draftHtml).toContain('当前环境：真机运行');
    expect(draftHtml).toContain('草稿已保存，任务已完成。');
    expect(draftHtml).not.toContain('value="confirm_publish"');

    // Restart with publishEnabled: true to exercise confirm_publish -> M5b reconciliation -> done + cancel.
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    await startServer({ publishEnabled: true, mock: false, executor });
    const listHtml2 = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    const reqId2 = extractRequestId(listHtml2);
    const job2Url = (await postForm('/dashboard/jobs', {
      request_id: reqId2, keyword: '直筒牛仔裤', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish: 'yes',
    })).headers.get('location')!;
    const job2Id = job2Url.split('/').pop()!;

    const job3Id = 'board_cancel_test';
    store.createJob({
      job_id: job3Id, owner_id: browserOwner, raw_prompt: '短袖',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '短袖', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    await postForm(`/dashboard/jobs/${job3Id}/action`, { action: 'cancel_job' });
    expect(store.getJob(job3Id)?.status).toBe('cancelled');

    await expect.poll(() => store.getJob(job2Id)?.status).toBe('awaiting_publish_confirm');

    const batchId2 = `${job2Id}_shop_shop-c`;
    const expectedDraftId = store.getBatchDraft(store.getPublishBatch(batchId2)!)!.draftIds[0];
    expect((await postForm(`${job2Url}/action`, { action: 'confirm_publish', batch_ids: batchId2 })).status).toBe(409);
    expect(store.getJob(job2Id)?.status).toBe('awaiting_publish_confirm');
    expect((await postForm(`${job2Url}/action`, { action: 'confirm_publish', batch_ids: batchId2, ack: 'yes' })).status).toBe(303);
    await expect.poll(() => store.getJob(job2Id)?.status).toBe('awaiting_reconciliation');

    const reviewId = store.latestLogId(job2Id)!;
    expect((await postForm(`${job2Url}/action`, { action: 'reconcile_publish', review_id: String(reviewId) })).status).toBe(303);
    await expect.poll(() => store.getJob(job2Id)?.status).toBe('done');
    expect(store.getPublishBatch(batchId2)?.status).toBe('published');
    expect(store.verifiedIds(batchId2)).toEqual([expectedDraftId]);
  });

  it('cancels M1_Discover paused_captcha job from dashboard and dequeues waiting job', async () => {
    let queuedExecutions = 0;
    const captchaPng = path.join(captureDir, 'pause.png');
    fs.writeFileSync(captchaPng, ONE_PIXEL_PNG);
    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        async discoverDouyinItems({ jobId }) {
          if (jobId === 'board_paused') throw new CaptchaDetectedError('M1_Discover', captchaPng, '请先登录抖音', 'login_required');
          queuedExecutions += 1;
          return { items: [], stopReason: 'no_results', searchRetries: 0, logoRejectedCount: 0 };
        },
        async searchPddByImage() { return []; },
      },
      web: {
        async search1688ByImage() { return []; },
        async draftTopProducts() { throw new Error('unused'); },
        async publishDraftBatch() { throw new Error('unused'); },
        async verifyPublished() { return []; },
      },
    });
    await startServer({ executor });

    store.createJob({
      job_id: 'board_paused', owner_id: browserOwner, raw_prompt: '帽子',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '帽子', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    await postForm('/dashboard/jobs/board_paused/action', { action: 'confirm_job' });
    await expect.poll(() => store.getJob('board_paused')?.status).toBe('paused_captcha');

    const request_id = extractRequestId(await (await dashboardFetch(baseUrl + '/dashboard')).text());
    const form = { request_id, keyword: '围巾', sales_min: '10', sales_max: '500', limit: '5', step_selection: 'yes' };
    const queuedJob = 'job_' + request_id;
    const created = await postForm('/dashboard/jobs', form);
    expect(created.status).toBe(303);
    expect(created.headers.get('location')).toBe('/dashboard/jobs/' + queuedJob);
    expect((await postForm('/dashboard/jobs', form)).headers.get('location')).toBe(created.headers.get('location'));
    expect(store.getJob(queuedJob)?.status).toBe('queued');
    expect(queuedExecutions).toBe(0);

    const pauseId = store.currentPauseId('board_paused', 0)!;
    await postForm('/dashboard/jobs/board_paused/action', { action: 'cancel_job', step_index: '0', pause_id: String(pauseId) });
    expect(store.getJob('board_paused')?.status).toBe('cancelled');
    await expect.poll(() => store.getJob(queuedJob)?.status).toBe('done');
    expect(queuedExecutions).toBe(1);
  });

  it('keeps Feishu-originated jobs read-only in the dashboard', async () => {
    await startServer({ token: 'tok' });

    store.createJob({
      job_id: 'feishu_job_1', source: 'integration', owner_id: 'ou_alice', raw_prompt: '飞书运动鞋',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '运动鞋', limit: 10, sales_min: 10, sales_max: 1000 } }],
    });

    const listHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(listHtml).toContain('运动鞋');
    expect(listHtml).toContain('外部入口');

    const detailHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/feishu_job_1`)).text();
    expect(detailHtml).toContain('该任务由外部入口发起，请由发起人在原入口操作。');
    expect(detailHtml).not.toContain('/dashboard/jobs/feishu_job_1/action');

    expect((await postForm('/dashboard/jobs/feishu_job_1/action', { action: 'confirm_job' })).status).toBe(403);
    expect((await postForm('/dashboard/jobs/feishu_job_1/action', { action: 'refresh_draft_receipts', review_id: '1' })).status).toBe(403);
    expect((await postForm('/dashboard/jobs/feishu_job_1/action', { action: 'finalize_draft_report', review_id: '1' })).status).toBe(403);
    expect((await postForm('/dashboard/jobs/feishu_job_1/reconcile-draft', { shop_id: 's1' })).status).toBe(404);
  });

  it('supports scoped draft publish approvals, keep_draft_only, drift re-confirmation, and blocks external spoofing', async () => {
    let targetShop = 'target-shop-a';
    let round = 0;
    const submitted: Array<{ batchId: string; draftIds: string[]; targetShopId?: string }> = [];

    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        async discoverDouyinItems({ jobId }) {
          round += 1;
          const base = 10 + round * 10;
          return [
            { douyin_item_id: `${jobId}-dy-1`, title: `商品-${round}-1`, price: 100, sales: 50, image_path: `10160230915${base}` },
            { douyin_item_id: `${jobId}-dy-2`, title: `商品-${round}-2`, price: 100, sales: 50, image_path: `10160230915${base + 1}` },
          ];
        },
        async searchPddByImage() { return []; },
      },
      web: {
        async search1688ByImage({ localImagePath }) {
          const shopNum = Math.floor(Number(localImagePath.slice(-2)) / 10);
          return [{
            shopId: `shop-scope-${shopNum}`,
            shopName: `精选供应链-${shopNum}`,
            shopUrl: `https://shop-scope-${shopNum}.1688.com`,
            supportsDropshipping: true,
            repeatBuyerRate: 0.45,
            ratingScore: 4.9,
            unitPrice: 30,
            offerId: localImagePath,
          }];
        },
        matchedOfferTarget: () => targetShop,
        async draftTopProducts() { throw new Error('unused'); },
        async draftMatchedOffers({ sourceIds, targetShopId, beforeSave }) {
          beforeSave();
          return sourceIds.map((source_id, i) => ({
            source_id,
            status: 'draft' as const,
            product_id: `dy-draft-${targetShopId}-${source_id.slice(-2)}-${i}`,
          }));
        },
        async publishDraftBatch(input) {
          input.beforeSubmit();
          submitted.push({ batchId: input.batchId, draftIds: [...input.draftIds], targetShopId: input.targetShopId });
          return { published_ids: input.draftIds };
        },
        async verifyPublished(input) {
          return input.draftIds;
        },
      },
    });

    await startServer({ token: 'tok', publishEnabled: true, mock: false, executor });

    // 1. Target shop / batch / item display + keep_draft_only ends job without publishing.
    const req1 = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
    const job1Res = await postForm('/dashboard/jobs', {
      request_id: req1, keyword: '风衣草稿', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish: 'yes',
    });
    expect(job1Res.status).toBe(303);
    const job1Url = job1Res.headers.get('location')!;
    const job1Id = job1Url.split('/').pop()!;
    await expect.poll(() => store.getJob(job1Id)?.status).toBe('awaiting_publish_confirm');

    const batch1 = store.listJobPublishBatches(job1Id)[0]!;
    const draft1Ids = store.getBatchDraft(batch1)!.draftIds;
    const html1 = await (await dashboardFetch(`${baseUrl}${job1Url}`)).text();
    expect(html1).toContain('铺货批次');
    expect(html1).toContain('目标店铺');
    expect(html1).toContain(batch1.batch_id);
    expect(html1).toContain('target-shop-a');
    expect(html1).toContain(draft1Ids[0]);
    expect(html1).toContain(draft1Ids[1]);
    expect(html1).toContain('name="scope_selection" value="yes"');

    expect((await postForm(`${job1Url}/action`, { action: 'keep_draft_only', batch_ids: batch1.batch_id })).status).toBe(303);
    expect(store.getJob(job1Id)?.status).toBe('done');
    expect(store.getPublishBatch(batch1.batch_id)?.status).toBe('cancelled');
    expect(submitted).toEqual([]);

    // 2. Per-item subset approval + identity spoofing checks.
    const req2 = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
    const job2Res = await postForm('/dashboard/jobs', {
      request_id: req2, keyword: '卫衣子集', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish: 'yes',
    });
    const job2Url = job2Res.headers.get('location')!;
    const job2Id = job2Url.split('/').pop()!;
    await expect.poll(() => store.getJob(job2Id)?.status).toBe('awaiting_publish_confirm');

    const batch2 = store.listJobPublishBatches(job2Id)[0]!;
    const draft2Ids = store.getBatchDraft(batch2)!.draftIds;
    const pickedItemPayload = JSON.stringify({
      batch_id: batch2.batch_id,
      target_shop_id: 'target-shop-a',
      draft_id: draft2Ids[0],
    });

    // Another browser cannot approve this job.
    expect((await fetch(`${baseUrl}${job2Url}/action`, {
      method: 'POST',
      headers: {
        Cookie: 'shangjia_operator=' + 'cd'.repeat(32),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        action: 'confirm_publish',
        scope_selection: 'yes',
        approved_item: pickedItemPayload,
        ack: 'yes',
      }).toString(),
    })).status).toBe(403);

    // Spoofing source: 'dashboard' on POST /api/jobs does not grant dashboard control.
    const spoofRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Worker-Token': 'tok' },
      body: JSON.stringify({ source: 'dashboard', owner_id: browserOwner, keyword: '伪造权限' }),
    });
    expect(spoofRes.status).toBe(201);
    const spoofJob = await spoofRes.json();
    expect(spoofJob.source).toBe('integration');
    expect((await postForm(`/dashboard/jobs/${spoofJob.job_id}/action`, { action: 'confirm_job' })).status).toBe(403);

    // Spoofed operator form field is ignored; subset selection publishes only draft2Ids[0].
    expect((await postForm(`${job2Url}/action`, {
      action: 'confirm_publish',
      scope_selection: 'yes',
      approved_item: pickedItemPayload,
      ack: 'yes',
      operator: 'spoofed-operator',
    })).status).toBe(303);
    await expect.poll(() => store.getJob(job2Id)?.status).toBe('done');
    expect(submitted).toEqual([{
      batchId: batch2.batch_id,
      draftIds: [draft2Ids[0]],
      targetShopId: 'target-shop-a',
    }]);
    expect(store.listJobPublishAuthorizations(job2Id)[0]).toMatchObject({
      batch_id: batch2.batch_id,
      draft_ids: [draft2Ids[0]],
      authorized_by: browserOwner,
    });
    const html2Done = await (await dashboardFetch(`${baseUrl}${job2Url}`)).text();
    expect(html2Done).toContain('1 件');

    // 3. Scope drift returns to awaiting_publish_confirm with warning and completes after dashboard re-confirmation.
    submitted.length = 0;
    const req3 = extractRequestId(await (await dashboardFetch(`${baseUrl}/dashboard`)).text());
    const job3Res = await postForm('/dashboard/jobs', {
      request_id: req3, keyword: '衬衫漂移', limit: '2', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', publish: 'yes',
    });
    const job3Url = job3Res.headers.get('location')!;
    const job3Id = job3Url.split('/').pop()!;
    await expect.poll(() => store.getJob(job3Id)?.status).toBe('awaiting_publish_confirm');

    const batch3 = store.listJobPublishBatches(job3Id)[0]!;
    const draft3Ids = store.getBatchDraft(batch3)!.draftIds;
    targetShop = 'target-shop-b'; // drift detected during M5b execution!
    expect((await postForm(`${job3Url}/action`, {
      action: 'confirm_publish',
      scope_selection: 'yes',
      approved_item: JSON.stringify({
        batch_id: batch3.batch_id,
        target_shop_id: 'target-shop-a',
        draft_id: draft3Ids[0],
      }),
      ack: 'yes',
    })).status).toBe(303);
    await expect.poll(() => store.getJob(job3Id)?.status).toBe('awaiting_publish_confirm');
    expect(submitted).toEqual([]);

    const driftHtml = await (await dashboardFetch(`${baseUrl}${job3Url}`)).text();
    expect(driftHtml).toContain('检测到上架范围变化，需重新确认后才可继续上架');
    expect(driftHtml).toContain('重新确认上架范围');

    targetShop = 'target-shop-a';
    const reconfirmBody = new URLSearchParams({ action: 'confirm_publish', scope_selection: 'yes', ack: 'yes' });
    for (const draftId of draft3Ids) {
      reconfirmBody.append('approved_item', JSON.stringify({
        batch_id: batch3.batch_id,
        target_shop_id: 'target-shop-a',
        draft_id: draftId,
      }));
    }
    const reconfirmRes = await dashboardFetch(`${baseUrl}${job3Url}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: reconfirmBody.toString(),
    });
    expect(reconfirmRes.status).toBe(303);
    await expect.poll(() => store.getJob(job3Id)?.status).toBe('done');
    expect(submitted).toEqual([{
      batchId: batch3.batch_id,
      draftIds: draft3Ids,
      targetShopId: 'target-shop-a',
    }]);
  });

  it('reconciles remaining unverified publish items in dashboard, finalizes 20-item report with explicit failures, blocks spoofing, and persists across restart', async () => {
    const diskDbPath = path.join(tmpDir, 't07-disk.db');
    store.close();
    store = new TaskStore(diskDbPath);

    const targetShop = 'target-shop-20';
    const draftIds = Array.from({ length: 20 }, (_, i) => `draft-${String(i + 1).padStart(2, '0')}`);
    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        async discoverDouyinItems() { return []; },
        async searchPddByImage() { return []; },
      },
      web: {
        async search1688ByImage() { return []; },
        matchedOfferTarget: () => targetShop,
        async draftTopProducts() { throw new Error('unused'); },
        async publishDraftBatch(input) {
          input.beforeSubmit();
          return {
            published_ids: draftIds.slice(0, 12),
            items: [
              ...draftIds.slice(0, 12).map((draft_id, i) => ({
                draft_id,
                status: 'published' as const,
                douyin_product_id: `dy-live-${String(i + 1).padStart(2, '0')}`,
                evidence: `回执确认 ${draft_id} 已上架`,
              })),
              ...draftIds.slice(12, 17).map((draft_id, i) => ({
                draft_id,
                status: 'failed' as const,
                retryable: false,
                reason: `类目资质不足-${i + 1}`,
                evidence: `抖店退回原因-${i + 1}`,
              })),
              ...draftIds.slice(17, 20).map(draft_id => ({
                draft_id,
                status: 'unverified' as const,
                evidence: '单次列表未查到，等待人工对账',
              })),
            ],
          };
        },
        async verifyPublished() { return []; },
      },
    });

    await startServer({ token: 'tok', publishEnabled: true, mock: false, executor });

    const jobId = 'job_07111111-1111-4111-8111-000000000020';
    const batchId = 'batch_t07_20';
    const sourceIds = draftIds.map((_, i) => `1016023094${String(100 + i)}`);
    const items = sourceIds.map((source_id, i) => ({
      source_id, status: 'draft' as const, product_id: draftIds[i],
    }));

    store.createJob({
      job_id: jobId,
      source: 'dashboard',
      owner_id: browserOwner,
      raw_prompt: '二十件混合对账',
      pipeline: [
        { module: 'M1_Discover', params: {} },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M4_Enrich', params: {} },
        { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
      ],
      publish_policy: 'manual_review',
    });
    store.upsertSupplierShop({ shop_id: 'sup_20', shop_name: '二十件大促档口', shop_url: 'https://sup-20.1688.com' });
    store.beginMatchedDraft(jobId, 'sup_20', targetShop, sourceIds);
    store.finishDraft(jobId, 'sup_20', {
      erp: 'doudian', target_shop_id: targetShop, draft_ids: draftIds, draft_success_count: 20, draft_failed_count: 0, items,
    });
    store.createPublishBatch({
      batch_id: batchId, job_id: jobId, supplier_shop_id: 'sup_20', draft_success_count: 20, draft_failed_count: 0,
      report_json: { shop_name: '二十件大促档口', erp: 'doudian', draft_ids: draftIds, target_shop_id: targetShop, items },
    });
    store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 4 });

    // Create an external integration job to confirm dashboard reconciliation denies external spoofing.
    const extJobId = 'job_07222222-2222-4222-8222-000000000099';
    store.createJob({
      job_id: extJobId, source: 'integration', owner_id: 'ou_ext', raw_prompt: '外部对账隔离',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian' } }], publish_policy: 'manual_review',
    });
    store.updateJobStatus(extJobId, 'awaiting_reconciliation', { current_step: 1 });

    // Approve all 20 items via Dashboard -> runs M5b_Publish -> 12 published, 5 terminal failed, 3 unverified.
    const approveBody = new URLSearchParams({ action: 'confirm_publish', scope_selection: 'yes', ack: 'yes' });
    for (const draftId of draftIds) {
      approveBody.append('approved_item', JSON.stringify({ batch_id: batchId, target_shop_id: targetShop, draft_id: draftId }));
    }
    const approveRes = await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: approveBody.toString(),
    });
    expect(approveRes.status).toBe(303);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('awaiting_reconciliation');

    const progressData = store.describeJob(jobId)!;
    expect(progressData.publish_report).toMatchObject({
      status: 'in_progress',
      counts: { total: 20, published: 12, failed: 5, unverified: 3, pending: 0 },
    });

    const progressHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}`)).text();
    expect(progressHtml).toContain('过程结果');
    expect(progressHtml).toContain('已核实上架（12 件）');
    expect(progressHtml).toContain('明确失败（5 件）');
    expect(progressHtml).toContain('待核实（3 件）');
    expect(progressHtml).toContain('人工逐件对账');
    expect(progressHtml).toContain('draft-18');
    expect(progressHtml).toContain('draft-20');

    // Another browser and external-origin jobs (even with spoofed operator) cannot reconcile.
    expect((await fetch(`${baseUrl}/dashboard/jobs/${jobId}/reconcile-publish`, {
      method: 'POST',
      headers: { Cookie: 'shangjia_operator=' + 'cd'.repeat(32), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ batch_id: batchId, draft_id_0: 'draft-18', decision_0: 'published', product_id_0: 'dy-x', evidence_0: 'ok', operator: browserOwner }).toString(),
    })).status).toBe(403);
    expect((await postForm(`/dashboard/jobs/${extJobId}/reconcile-publish`, {
      batch_id: batchId, draft_id_0: 'draft-18', decision_0: 'published', product_id_0: 'dy-x', evidence_0: 'ok', operator: browserOwner,
    })).status).toBe(403);

    // Invalid submission (missing douyin_product_id) returns 400 and preserves input.
    const badRes = await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: batchId,
      draft_id_0: 'draft-18',
      decision_0: 'published',
      product_id_0: '',
      evidence_0: '后台列表人工查看',
    });
    expect(badRes.status).toBe(400);
    const badHtml = await badRes.text();
    expect(badHtml).toContain('必须填写实际抖店商品 ID');
    expect(badHtml).toContain('后台列表人工查看');

    // Reconcile final 3 items: 2 published (dy-live-18, dy-live-19) and 1 explicit terminal failed -> finalizes report!
    const okRes = await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: batchId,
      draft_id_0: 'draft-18', decision_0: 'published', product_id_0: 'dy-live-18', evidence_0: '人工查得商品 dy-live-18',
      draft_id_1: 'draft-19', decision_1: 'published', product_id_1: 'dy-live-19', evidence_1: '人工查得商品 dy-live-19',
      draft_id_2: 'draft-20', decision_2: 'failed', reason_2: '违禁词拦截未上架', evidence_2: '操作日志退回详情',
    });
    expect(okRes.status).toBe(303);
    expect(store.getJob(jobId)?.status).toBe('done');

    // Simulate full Worker restart on the same disk SQLite DB and verify persistence via API & Dashboard.
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    store.close();
    store = new TaskStore(diskDbPath);
    await startServer({ token: 'tok', publishEnabled: true, mock: false });

    const apiJobRes = await fetch(`${baseUrl}/api/jobs/${jobId}`, { headers: { 'X-Worker-Token': 'tok' } });
    expect(apiJobRes.status).toBe(200);
    const apiData = await apiJobRes.json();
    expect(apiData.job.status).toBe('done');
    expect(apiData.publish_report).toMatchObject({
      status: 'finalized',
      counts: { total: 20, published: 14, failed: 6, unverified: 0, pending: 0 },
      shops: [expect.objectContaining({ target_shop_id: targetShop, counts: { total: 20, published: 14, failed: 6, unverified: 0, pending: 0 } })],
    });
    expect(apiData.publish_items.find((row: { draft_id: string }) => row.draft_id === 'draft-18')).toMatchObject({
      status: 'published', douyin_product_id: 'dy-live-18', evidence_source: 'manual_reconciliation', evidence_detail: '人工查得商品 dy-live-18',
    });
    expect(apiData.publish_items.find((row: { draft_id: string }) => row.draft_id === 'draft-20')).toMatchObject({
      status: 'failed', failure_reason: '违禁词拦截未上架', retryable: false, evidence_detail: '操作日志退回详情',
    });

    const finalHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}`)).text();
    expect(finalHtml).toContain('已定稿');
    expect(finalHtml).toContain('已核实上架（14 件）');
    expect(finalHtml).toContain('明确失败（6 件）');
    expect(finalHtml).toContain('dy-live-18');
    expect(finalHtml).toContain('dy-live-19');
    expect(finalHtml).toContain('违禁词拦截未上架');
    expect(finalHtml).toContain('人工查得商品 dy-live-18');
  });

  it('continues ready batches across target shops and keeps unified dashboard report in progress until all batches reconcile', async () => {
    const jobId = 'job_08333333-3333-4333-8333-000000000003';
    const batch1 = `${jobId}_shop_sup_1`;
    const batch2 = `${jobId}_shop_sup_2`;
    const submitOrder: string[] = [];

    const executor = createPipelineStageExecutor({
      store,
      mobile: { discoverDouyinItems: async () => [], searchPddByImage: async () => [] },
      web: {
        search1688ByImage: async () => [],
        draftTopProducts: async () => ({ draft_success_count: 0, draft_failed_count: 0, warnings: [], draft_ids: [] }),
        verifyPublished: async () => [],
        publishDraftBatch: async input => {
          submitOrder.push(input.batchId);
          input.beforeSubmit();
          if (input.batchId === batch1) {
            return {
              published_ids: ['a1'],
              items: [
                { draft_id: 'a1', status: 'published', douyin_product_id: 'dy-a1', evidence: '店铺A已核实 a1' },
                { draft_id: 'a2', status: 'unverified', evidence: '店铺A回执丢失 a2' },
              ],
            };
          }
          return {
            published_ids: ['b1', 'b2'],
            items: [
              { draft_id: 'b1', status: 'published', douyin_product_id: 'dy-b1', evidence: '店铺B已上架 b1' },
              { draft_id: 'b2', status: 'published', douyin_product_id: 'dy-b2', evidence: '店铺B已上架 b2' },
            ],
          };
        },
      },
    });

    await startServer({ executor, publishEnabled: true, mock: false });
    store.createJob({
      job_id: jobId,
      source: 'dashboard',
      owner_id: browserOwner,
      raw_prompt: '多店协同上架',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } }],
      publish_policy: 'manual_review',
    });
    store.upsertSupplierShop({ shop_id: 'sup_1', shop_name: '货源甲', shop_url: 'https://sup-1.1688.com' });
    store.upsertSupplierShop({ shop_id: 'sup_2', shop_name: '货源乙', shop_url: 'https://sup-2.1688.com' });
    const itemsA = [
      { source_id: '101608330001', status: 'draft' as const, product_id: 'a1' },
      { source_id: '101608330002', status: 'draft' as const, product_id: 'a2' },
    ];
    const itemsB = [
      { source_id: '101608330003', status: 'draft' as const, product_id: 'b1' },
      { source_id: '101608330004', status: 'draft' as const, product_id: 'b2' },
    ];
    store.beginMatchedDraft(jobId, 'sup_1', 'shop-A', ['101608330001', '101608330002']);
    store.finishDraft(jobId, 'sup_1', {
      erp: 'doudian', target_shop_id: 'shop-A', draft_ids: ['a1', 'a2'], draft_success_count: 2, draft_failed_count: 0, items: itemsA,
    });
    store.beginMatchedDraft(jobId, 'sup_2', 'shop-B', ['101608330003', '101608330004']);
    store.finishDraft(jobId, 'sup_2', {
      erp: 'doudian', target_shop_id: 'shop-B', draft_ids: ['b1', 'b2'], draft_success_count: 2, draft_failed_count: 0, items: itemsB,
    });
    store.createPublishBatch({
      batch_id: batch1,
      job_id: jobId,
      supplier_shop_id: 'sup_1',
      draft_success_count: 2,
      draft_failed_count: 0,
      report_json: { shop_name: '货源甲', erp: 'doudian', target_shop_id: 'shop-A', draft_ids: ['a1', 'a2'], items: itemsA },
    });
    store.createPublishBatch({
      batch_id: batch2,
      job_id: jobId,
      supplier_shop_id: 'sup_2',
      draft_success_count: 2,
      draft_failed_count: 0,
      report_json: { shop_name: '货源乙', erp: 'doudian', target_shop_id: 'shop-B', draft_ids: ['b1', 'b2'], items: itemsB },
    });
    store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });

    const approveBody = new URLSearchParams({ action: 'confirm_publish', scope_selection: 'yes', ack: 'yes' });
    for (const entry of [
      { batch_id: batch1, target_shop_id: 'shop-A', draft_id: 'a1' },
      { batch_id: batch1, target_shop_id: 'shop-A', draft_id: 'a2' },
      { batch_id: batch2, target_shop_id: 'shop-B', draft_id: 'b1' },
      { batch_id: batch2, target_shop_id: 'shop-B', draft_id: 'b2' },
    ]) {
      approveBody.append('approved_item', JSON.stringify(entry));
    }
    const approveRes = await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: approveBody.toString(),
    });
    expect(approveRes.status).toBe(303);
    await expect.poll(() => store.getJob(jobId)?.status).toBe('awaiting_reconciliation');

    expect(submitOrder).toEqual([batch1, batch2]);
    expect(store.getPublishBatch(batch1)?.status).toBe('publishing');
    expect(store.getPublishBatch(batch2)?.status).toBe('published');

    const midHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}`)).text();
    expect(midHtml).toContain('过程结果');
    expect(midHtml).toContain('按目标店铺汇总');
    expect(midHtml).toContain('shop-A');
    expect(midHtml).toContain('shop-B');
    expect(midHtml).toContain(`批次 <span class="font-monospace">${batch1}</span>`);
    expect(midHtml).not.toContain(`人工逐件对账：批次 <span class="font-monospace">${batch2}</span>`);

    const recRes = await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: batch1,
      draft_id_0: 'a2',
      decision_0: 'failed',
      reason_0: '品牌授权缺失',
      evidence_0: '抖店发布驳回截图',
    });
    expect(recRes.status).toBe(303);
    expect(store.getJob(jobId)?.status).toBe('done');

    const finalData = store.describeJob(jobId)!;
    expect(finalData.publish_report).toMatchObject({
      status: 'finalized',
      counts: { total: 4, published: 3, failed: 1, unverified: 0, pending: 0 },
    });
    expect(finalData.publish_items.filter(item => item.batch_id === batch2)).toEqual([
      expect.objectContaining({ draft_id: 'b1', status: 'published', douyin_product_id: 'dy-b1', evidence_detail: '店铺B已上架 b1' }),
      expect.objectContaining({ draft_id: 'b2', status: 'published', douyin_product_id: 'dy-b2', evidence_detail: '店铺B已上架 b2' }),
    ]);

    const finalHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${jobId}`)).text();
    expect(finalHtml).toContain('已定稿');
    expect(finalHtml).toContain('已核实上架（3 件）');
    expect(finalHtml).toContain('明确失败（1 件）');
    expect(finalHtml).toContain('品牌授权缺失');
  });

  it('keeps job awaiting_reconciliation and report in_progress until every unresolved batch is reconciled independently', async () => {
    await startServer({ mock: false });
    const jobId = 'job_08444444-4444-4444-8444-000000000004';
    const b1 = `${jobId}_shop_s1`;
    const b2 = `${jobId}_shop_s2`;
    store.createJob({
      job_id: jobId,
      source: 'dashboard',
      owner_id: browserOwner,
      raw_prompt: '双批次依次对账',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } }],
      publish_policy: 'manual_review',
    });
    store.upsertSupplierShop({ shop_id: 's1', shop_name: '货源1', shop_url: 'https://s1.1688.com' });
    store.upsertSupplierShop({ shop_id: 's2', shop_name: '货源2', shop_url: 'https://s2.1688.com' });
    const itemsX = [{ source_id: '101608440001', status: 'draft' as const, product_id: 'x1' }];
    const itemsY = [{ source_id: '101608440002', status: 'draft' as const, product_id: 'y1' }];
    store.beginMatchedDraft(jobId, 's1', 'shop-X', ['101608440001']);
    store.finishDraft(jobId, 's1', {
      erp: 'doudian', target_shop_id: 'shop-X', draft_ids: ['x1'], draft_success_count: 1, draft_failed_count: 0, items: itemsX,
    });
    store.beginMatchedDraft(jobId, 's2', 'shop-Y', ['101608440002']);
    store.finishDraft(jobId, 's2', {
      erp: 'doudian', target_shop_id: 'shop-Y', draft_ids: ['y1'], draft_success_count: 1, draft_failed_count: 0, items: itemsY,
    });
    store.createPublishBatch({
      batch_id: b1, job_id: jobId, supplier_shop_id: 's1', draft_success_count: 1, draft_failed_count: 0,
      report_json: { shop_name: '货源1', erp: 'doudian', target_shop_id: 'shop-X', draft_ids: ['x1'], items: itemsX },
    });
    store.createPublishBatch({
      batch_id: b2, job_id: jobId, supplier_shop_id: 's2', draft_success_count: 1, draft_failed_count: 0,
      report_json: { shop_name: '货源2', erp: 'doudian', target_shop_id: 'shop-Y', draft_ids: ['y1'], items: itemsY },
    });
    store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });
    expect(store.resolveDraftApproval(jobId, [b1, b2], browserOwner, true, [
      { batch_id: b1, target_shop_id: 'shop-X', draft_ids: ['x1'] },
      { batch_id: b2, target_shop_id: 'shop-Y', draft_ids: ['y1'] },
    ])).toBe(true);
    store.recordPublishSubmitCheckpoint(jobId, b1, 'shop-X', ['x1']);
    store.recordPublishSubmitCheckpoint(jobId, b2, 'shop-Y', ['y1']);
    store.markSubmittedItemsUnverified(jobId, b1, ['x1'], '批次1待核实', 'erp_submit_receipt');
    store.markSubmittedItemsUnverified(jobId, b2, ['y1'], '批次2待核实', 'erp_submit_receipt');
    store.updateJobStatus(jobId, 'awaiting_reconciliation', { current_step: 1, error_msg: '双批次待核对' });
    store.refreshPublishReport(jobId);

    // Reconcile batch 1 only -> job remains awaiting_reconciliation, batch 2 untouched, report still in_progress.
    expect((await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: b1, draft_id_0: 'x1', decision_0: 'published', product_id_0: 'dy-x1', evidence_0: '人工查得 dy-x1',
    })).status).toBe(303);
    expect(store.getJob(jobId)?.status).toBe('awaiting_reconciliation');
    expect(store.getPublishBatch(b1)?.status).toBe('published');
    expect(store.getPublishBatch(b2)?.status).toBe('publishing');
    expect(store.getPublishReport(jobId)).toMatchObject({
      status: 'in_progress',
      counts: { total: 2, published: 1, failed: 0, unverified: 1, pending: 0 },
    });

    // Reconcile batch 2 -> job finishes and unified report finalizes.
    expect((await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: b2, draft_id_0: 'y1', decision_0: 'published', product_id_0: 'dy-y1', evidence_0: '人工查得 dy-y1',
    })).status).toBe(303);
    expect(store.getJob(jobId)?.status).toBe('done');
    expect(store.getPublishReport(jobId)).toMatchObject({
      status: 'finalized',
      counts: { total: 2, published: 2, failed: 0, unverified: 0, pending: 0 },
    });
  });

  it('disables auto-publish in dashboard when publishEnabled is false and rejects auto submissions with 400', async () => {
    await startServer({ publishEnabled: false, mock: false });
    const listHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(listHtml).toMatch(/id="publish-auto"[^>]*disabled/);
    const res = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(listHtml),
      keyword: '禁止自动上架',
      limit: '5',
      sales_min: '10',
      sales_max: '1000',
      margin: '35',
      step_selection: 'yes',
      sourcing: 'yes',
      enrich: 'yes',
      draft: 'yes',
      publish_policy: 'auto',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('当前环境无法正式上架');
  });

  it('creates an auto-publish job in dashboard, persists auto authorization after M5a, and supports process/finalized reconciliation', async () => {
    const targetShop = 'target-dash-auto-09';
    const pngPath = path.join(captureDir, 'auto-item.png');
    fs.mkdirSync(captureDir, { recursive: true });
    fs.writeFileSync(pngPath, ONE_PIXEL_PNG);

    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        discoverDouyinItems: async () => [
          { title: '自动上架测试夹克', price: 120, sales: 150, image_path: pngPath },
        ],
        searchPddByImage: async () => [],
      },
      web: {
        search1688ByImage: async () => [{
          shopId: 'sup_auto_09',
          shopName: '自动档口',
          shopUrl: 'https://sup-auto-09.1688.com',
          supportsDropshipping: true,
          repeatBuyerRate: 0.35,
          ratingScore: 4.8,
          unitPrice: 40,
          offerId: '101609330001',
        }],
        matchedOfferTarget: () => targetShop,
        draftTopProducts: async () => ({ draft_success_count: 0, draft_failed_count: 0, warnings: [], draft_ids: [] }),
        async draftMatchedOffers(input) {
          input.beforeSave();
          return [{ source_id: input.sourceIds[0], status: 'draft', product_id: 'auto_draft_1' }];
        },
        verifyPublished: async () => [],
        publishDraftBatch: async input => {
          input.beforeSubmit();
          return {
            published_ids: [],
            items: [{ draft_id: 'auto_draft_1', status: 'unverified', evidence: '提交超时待人工核实' }],
          };
        },
      },
      publishEnabled: true,
    });

    await startServer({ executor, publishEnabled: true, mock: false });
    const listHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    const created = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(listHtml),
      keyword: '自动上架夹克',
      limit: '1',
      sales_min: '10',
      sales_max: '1000',
      margin: '35',
      step_selection: 'yes',
      sourcing: 'yes',
      enrich: 'yes',
      draft: 'yes',
      publish_policy: 'auto',
    });
    expect(created.status).toBe(303);
    const jobUrlPath = created.headers.get('location')!;
    const jobId = decodeURIComponent(jobUrlPath.split('/').pop()!);

    await expect.poll(() => store.getJob(jobId)?.status).toBe('awaiting_reconciliation');
    const auths = store.listJobPublishAuthorizations(jobId);
    expect(auths).toEqual([
      expect.objectContaining({
        target_shop_id: targetShop,
        draft_ids: ['auto_draft_1'],
        authorization_source: 'auto',
        authorized_by: browserOwner,
      }),
    ]);

    const midHtml = await (await dashboardFetch(`${baseUrl}${jobUrlPath}`)).text();
    expect(midHtml).toContain('<dt>上架策略</dt><dd>自动上架</dd>');
    expect(midHtml).toContain('自动授权');
    expect(midHtml).toContain('过程结果');
    expect(midHtml).toContain('人工逐件对账');

    const batchId = `${jobId}_shop_sup-auto-09`;
    const recRes = await postForm(`/dashboard/jobs/${jobId}/reconcile-publish`, {
      batch_id: batchId,
      draft_id_0: 'auto_draft_1',
      decision_0: 'published',
      product_id_0: 'dy-auto-live-1',
      evidence_0: '后台已查到商品 dy-auto-live-1',
    });
    expect(recRes.status).toBe(303);
    expect(store.getJob(jobId)?.status).toBe('done');
    expect(store.getPublishReport(jobId)).toMatchObject({
      status: 'finalized',
      counts: { total: 1, published: 1, failed: 0, unverified: 0, pending: 0 },
    });

    const finalHtml = await (await dashboardFetch(`${baseUrl}${jobUrlPath}`)).text();
    expect(finalHtml).toContain('已定稿');
    expect(finalHtml).toContain('dy-auto-live-1');
  });

  it('terminates a running job from the dashboard, aborts its stage signal, and runs the next queued job', async () => {
    let runningStarted!: () => void;
    const started = new Promise<void>(resolve => { runningStarted = resolve; });
    let aborted = false;
    let secondRan = false;

    const executor = createPipelineStageExecutor({
      store,
      mobile: {
        async discoverDouyinItems({ jobId, signal }) {
          if (jobId === 'board_running_terminate') {
            runningStarted();
            await new Promise<void>((_, reject) => {
              signal?.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              }, { once: true });
            });
          }
          secondRan = true;
          return { items: [], stopReason: 'no_results', searchRetries: 0, logoRejectedCount: 0 };
        },
        async searchPddByImage() { return []; },
      },
      web: {
        async search1688ByImage() { return []; },
        async draftTopProducts() { throw new Error('unused'); },
        async publishDraftBatch() { throw new Error('unused'); },
        async verifyPublished() { return []; },
      },
    });
    await startServer({ executor });

    store.createJob({
      job_id: 'board_running_terminate',
      owner_id: browserOwner,
      raw_prompt: '羽绒服',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '羽绒服', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    await postForm('/dashboard/jobs/board_running_terminate/action', { action: 'confirm_job' });
    await started;

    const runningHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_running_terminate`)).text();
    expect(runningHtml).toContain('终止任务');
    expect(runningHtml).toContain('name="action" value="cancel_job"');

    const queuedId = 'board_queued_after_terminate';
    store.createJob({
      job_id: queuedId,
      owner_id: browserOwner,
      raw_prompt: '卫衣',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '卫衣', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    await postForm(`/dashboard/jobs/${queuedId}/action`, { action: 'confirm_job' });
    expect(store.getJob(queuedId)?.status).toBe('queued');

    const cancelRes = await postForm('/dashboard/jobs/board_running_terminate/action', { action: 'cancel_job' });
    expect(cancelRes.status).toBe(303);
    expect(aborted).toBe(true);
    expect(store.getJob('board_running_terminate')?.status).toBe('cancelled');

    await expect.poll(() => store.getJob(queuedId)?.status).toBe('done');
    expect(secondRan).toBe(true);
  });

  it('allows terminating paused non-M1 stages and failed jobs unless publish batches are confirmed', async () => {
    await startServer({ mock: true });

    store.createJob({
      job_id: 'board_paused_m2',
      owner_id: browserOwner,
      raw_prompt: '牛仔裤',
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '牛仔裤', limit: 5, sales_min: 10, sales_max: 500 } },
        { module: 'M2_PriceCheck', params: {} },
      ],
    });
    store.updateJobStatus('board_paused_m2', 'paused_captcha', { current_step: 1 });
    const pauseId = store.appendStepLog({
      job_id: 'board_paused_m2', step_index: 1, module_name: 'M2_PriceCheck', status: 'paused_captcha',
      summary: { message: '拼多多需要验证', reason: 'security_verification' },
    });
    const pausedHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_paused_m2`)).text();
    expect(pausedHtml).toContain('终止任务');
    const pausedCancel = await postForm('/dashboard/jobs/board_paused_m2/action', {
      action: 'cancel_job', step_index: '1', pause_id: String(pauseId),
    });
    expect(pausedCancel.status).toBe(303);
    expect(store.getJob('board_paused_m2')?.status).toBe('cancelled');

    store.createJob({
      job_id: 'board_failed_cancel',
      owner_id: browserOwner,
      raw_prompt: '衬衫',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '衬衫', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    store.updateJobStatus('board_failed_cancel', 'failed', { error_msg: '设备离线' });
    store.appendStepLog({ job_id: 'board_failed_cancel', step_index: 0, module_name: 'M1_Discover', status: 'failed' });
    const failedHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_failed_cancel`)).text();
    expect(failedHtml).toContain('终止任务');
    const failedCancel = await postForm('/dashboard/jobs/board_failed_cancel/action', { action: 'cancel_job' });
    expect(failedCancel.status).toBe(303);
    expect(store.getJob('board_failed_cancel')?.status).toBe('cancelled');
  });

  it('manages shops via /dashboard/shops, creates multi-shop jobs, and serves child item evidence safely', async () => {
    const { TargetShopStore } = await import('../../src/domain/target-shops.js');
    const shopStore = new TargetShopStore({ dataDir: tmpDir, envFallback: false });
    const identityByShop = new Map<string, { erp_shop_name: string; cjdz_shop_id: string }>([
      ['一店', { erp_shop_name: '抖店一店', cjdz_shop_id: 'cj-dash-1' }],
      ['二店', { erp_shop_name: '抖店二店', cjdz_shop_id: 'cj-dash-2' }],
    ]);

    const itemFile = 'pdd_shot.jpg';
    const executor: StageExecutor = async req => {
      if (req.module === 'M1_Discover') {
        const itemId = `${req.job_id}_item_1`;
        const itemDir = path.join(captureDir, req.job_id);
        fs.mkdirSync(itemDir, { recursive: true });
        fs.writeFileSync(path.join(itemDir, 'cover.jpg'), Buffer.from('jpg-cover'));
        fs.writeFileSync(path.join(itemDir, itemFile), Buffer.from('pdd-evidence'));
        store.insertCandidateItem({
          job_id: req.job_id,
          item_id: itemId,
          douyin_title: '共享选品牛仔外套',
          douyin_price: 160,
          douyin_sales: 60,
          image_path: path.join(itemDir, 'cover.jpg'),
        });
        store.updateItemPddPrice(itemId, [{ title: '同款', price: 80 }], 80);
        const { writeItemEvidence } = await import('../../src/store/item-evidence.js');
        await writeItemEvidence(captureDir, req.job_id, itemId, { kind: 'pdd', candidates: [{ title: '同款', price: 80 }] }, [{ image: Buffer.from('pdd-evidence'), label: '比价图', ext: 'jpg' }]);
        return { job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'done', summary: { discovered_count: 1 } };
      }
      if (req.module === 'M3_Sourcing') {
        const item = store.listJobItems(req.job_id)[0]!;
        store.upsertSupplierShop({ shop_id: 'sup-dash-ms', shop_name: '源头厂', shop_url: 'https://sup-dash-ms.1688.com' });
        store.updateItemSourcing(item.item_id, 'sup-dash-ms', 50, '1016023091513', [{
          shopId: 'sup-dash-ms', shopName: '源头厂', shopUrl: 'https://sup-dash-ms.1688.com',
          supportsDropshipping: true, repeatBuyerRate: 0.4, ratingScore: 4.8, offerId: '1016023091513', unitPrice: 50,
        }]);
        return { job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'done', summary: { sourced_count: 1 } };
      }
      if (req.module === 'M4_Enrich') {
        const item = store.listJobItems(req.job_id)[0]!;
        store.updateItemEnrichDecision(item.item_id, 'qualified', 0.68);
        return { job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'done', summary: { qualified_shop_ids: ['sup-dash-ms'] } };
      }
      if (req.module === 'M5a_Draft') {
        return { job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'awaiting_publish_confirm', summary: { mock: true } };
      }
      return { job_id: req.job_id, step_index: req.step_index, module: req.module, status: 'done', summary: {} };
    };

    await startServer({
      mock: false,
      publishEnabled: true,
      shopStore,
      executor,
      openBrowserLogin: async () => undefined,
      syncShopIdentity: async shop => {
        const mapped = identityByShop.get(shop.display_name);
        if (!mapped) throw new Error('未知测试店铺');
        return mapped;
      },
      checkBrowserAuth: async () => ({
        browserConnected: true,
        sites: {
          '1688': { site: '1688', label: '1688', loggedIn: true },
          doudian: { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: true },
        },
        shops: shopStore.listShops({ includePending: true }).map(shop => ({
          shopId: shop.id,
          displayName: shop.display_name,
          erpShopName: shop.erp_shop_name,
          status: shop.status,
          enabled: shop.enabled,
          browserConnected: true,
          doudianLoggedIn: shop.status === 'active',
          cjdzLoggedIn: shop.status === 'active',
          loggedIn: shop.status === 'active',
        })),
      }),
    });

    // Add and sync two shops in /dashboard/shops.
    const shopsHtmlBefore = await (await dashboardFetch(`${baseUrl}/dashboard/shops`)).text();
    expect(shopsHtmlBefore).toContain('目标店铺管理');
    expect((await postForm('/dashboard/shops/add', { display_name: '一店' })).status).toBe(303);
    expect((await postForm('/dashboard/shops/add', { display_name: '二店' })).status).toBe(303);
    const pendingShops = shopStore.listShops({ includePending: true });
    expect(pendingShops).toHaveLength(2);

    for (const pending of pendingShops) {
      expect((await postForm(`/dashboard/shops/${pending.id}/sync`, {})).status).toBe(303);
    }
    const activeShops = shopStore.listShops({ includePending: false });
    expect(activeShops).toHaveLength(2);
    // Active shop cannot be deleted.
    expect((await postForm(`/dashboard/shops/${activeShops[0]!.id}/delete`, {})).status).toBe(409);

    // /dashboard/shops includes live auth refresh hooks and enforces allow_auto => allow_publish with value preservation.
    const shopsHtmlAfter = await (await dashboardFetch(`${baseUrl}/dashboard/shops`)).text();
    expect(shopsHtmlAfter).toContain('data-refresh-browser-auth');
    expect(shopsHtmlAfter).toContain(`data-browser-auth-shop="${activeShops[0]!.id}"`);
    expect(shopsHtmlAfter).toContain('data-shop-settings-form');
    const invalidPermRes = await postForm(`/dashboard/shops/${activeShops[0]!.id}/update`, {
      display_name: '自动权限改名',
      enabled: 'yes',
      allow_auto: 'yes',
    });
    expect(invalidPermRes.status).toBe(409);
    const invalidPermHtml = await invalidPermRes.text();
    expect(invalidPermHtml).toContain('开启「自动上架」前必须先开启「正式上架」权限');
    expect(invalidPermHtml).toContain('value="自动权限改名"');

    // Selecting 0 shops when multiple active shops exist (and when sole enabled shop is unchecked in UI) returns 400.
    const homeHtml = await (await dashboardFetch(`${baseUrl}/dashboard`)).text();
    expect(homeHtml).toContain('上架目标店铺');
    const missingShopRes = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(homeHtml),
      keyword: '牛仔外套', limit: '1', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', copy_mode: 'matched_offers',
      publish_policy: 'draft_only',
    });
    expect(missingShopRes.status).toBe(400);

    await shopStore.updateShopSettings(activeShops[1]!.id, { enabled: false });
    const uncheckedSoleRes = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(homeHtml),
      keyword: '单店取消勾选', limit: '1', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', copy_mode: 'matched_offers',
      publish_policy: 'draft_only', target_shop_selection: 'yes',
    });
    expect(uncheckedSoleRes.status).toBe(400);
    expect(await uncheckedSoleRes.text()).toContain('请至少选择一个目标店铺');
    await shopStore.updateShopSettings(activeShops[1]!.id, { enabled: true });

    // Selecting both active shops creates parent -> fans out two children.
    const multiCreate = await postForm('/dashboard/jobs', {
      request_id: extractRequestId(homeHtml),
      keyword: '牛仔外套', limit: '1', sales_min: '10', sales_max: '1000', margin: '35',
      step_selection: 'yes', sourcing: 'yes', enrich: 'yes', draft: 'yes', copy_mode: 'matched_offers',
      publish_policy: 'draft_only',
      target_shop_ids: activeShops.map(s => s.id),
    });
    expect(multiCreate.status).toBe(303);
    const parentId = decodeURIComponent(multiCreate.headers.get('location')!.split('/').pop()!);

    await expect.poll(() => {
      const children = store.listChildJobs(parentId);
      return children.length === 2 && children.every(c => c.status === 'done');
    }).toBe(true);

    const parentHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${parentId}`)).text();
    expect(parentHtml).toContain('分店铺货子任务');
    expect(parentHtml).not.toContain('role="tabpanel"');
    expect(parentHtml.indexOf('id="children-title"')).toBeLessThan(parentHtml.indexOf('id="products-title"'));
    expect(parentHtml).not.toContain('继续执行后续阶段');

    const child = store.listChildJobs(parentId)[0]!;
    const childHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${child.job_id}`)).text();
    expect(childHtml).toContain('返回选品母任务');
    expect(childHtml).not.toContain('继续执行后续阶段');

    const childItem = store.listJobItems(child.job_id)[0]!;
    const childCoverRes = await dashboardFetch(`${baseUrl}/dashboard/jobs/${child.job_id}/image/item/${encodeURIComponent(childItem.item_id)}`);
    expect(childCoverRes.status).toBe(200);

    // Unrelated job ID must never access parent's item image.
    store.createJob({
      job_id: 'board_unrelated_job',
      owner_id: browserOwner,
      raw_prompt: '其他',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '其他', limit: 1, sales_min: 10, sales_max: 100 } }],
    });
    const deniedCover = await dashboardFetch(`${baseUrl}/dashboard/jobs/board_unrelated_job/image/item/${encodeURIComponent(childItem.item_id)}`);
    expect(deniedCover.status).toBe(404);

    // Continuing a completed M1/M3 job in multi-shop setup requires choosing one target_shop_id and rejects changing a bound shop.
    const m3Steps = normalizePipeline([
      { module: 'M1_Discover', params: { keyword: '续跑选店', limit: 1 } },
      { module: 'M3_Sourcing', params: {} },
    ]);
    store.createJob({ job_id: 'board_continue_pick_shop', owner_id: browserOwner, raw_prompt: '续跑选店', pipeline: m3Steps });
    store.insertCandidateItem({
      job_id: 'board_continue_pick_shop', item_id: 'pick_item_1',
      douyin_title: '候选款', douyin_price: 80, douyin_sales: 20, image_path: 'cover.png',
    });
    store.updateJobStatus('board_continue_pick_shop', 'done', { current_step: m3Steps.length });
    const contDetailHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/board_continue_pick_shop`)).text();
    expect(contDetailHtml).toContain('<select class="form-select" id="continue-target-shop" name="target_shop_id">');
    const missingContTarget = await postForm('/dashboard/jobs/board_continue_pick_shop/continue', {
      draft: 'yes', copy_mode: 'matched_offers', publish_policy: 'draft_only', target_shop_selection: 'yes',
    });
    expect(missingContTarget.status).toBe(400);
    expect(await missingContTarget.text()).toContain('请选择上架目标店铺');
    const pickedCont = await postForm('/dashboard/jobs/board_continue_pick_shop/continue', {
      draft: 'yes', copy_mode: 'matched_offers', publish_policy: 'draft_only',
      target_shop_selection: 'yes', target_shop_id: activeShops[0]!.id,
    });
    expect(pickedCont.status).toBe(303);
    expect(store.getJob('board_continue_pick_shop')?.target_shop_id).toBe(activeShops[0]!.id);
    expect(store.getJob('board_continue_pick_shop')?.pipeline.at(-1)?.params.target_shop_id).toBe(activeShops[0]!.id);

    store.createJob({
      job_id: 'board_continue_bound_shop', owner_id: browserOwner, raw_prompt: '已绑店续跑',
      pipeline: m3Steps, target_shop_id: activeShops[0]!.id,
    });
    store.insertCandidateItem({
      job_id: 'board_continue_bound_shop', item_id: 'bound_item_1',
      douyin_title: '已绑款', douyin_price: 80, douyin_sales: 20, image_path: 'cover.png',
    });
    store.updateJobStatus('board_continue_bound_shop', 'done', { current_step: m3Steps.length });
    const tamperRes = await postForm('/dashboard/jobs/board_continue_bound_shop/continue', {
      draft: 'yes', copy_mode: 'matched_offers', publish_policy: 'draft_only', target_shop_id: activeShops[1]!.id,
    });
    expect(tamperRes.status).toBe(400);
    expect(await tamperRes.text()).toContain('任务已绑定目标店铺，无法更改');

    // Drifted new draft item in confirm_publish is rendered unchecked by default.
    const driftJobId = 'board_drift_unchecked_new';
    store.upsertSupplierShop({ shop_id: 'sup-drift-new', shop_url: 'https://sup-drift-new.1688.com' });
    store.createJob({
      job_id: driftJobId,
      owner_id: browserOwner,
      raw_prompt: '漂移新增默认不勾',
      publish_policy: 'manual_review',
      target_shop_id: activeShops[0]!.id,
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: activeShops[0]!.id } }],
    });
    store.updateJobStatus(driftJobId, 'running', { current_step: 0 });
    const driftItems = [{ source_id: '1016023099901', status: 'draft' as const, product_id: 'd-old-1' }];
    store.beginMatchedDraft(driftJobId, 'sup-drift-new', activeShops[0]!.id, ['1016023099901']);
    store.finishDraft(driftJobId, 'sup-drift-new', {
      target_shop_id: activeShops[0]!.id,
      draft_ids: ['d-old-1'],
      items: driftItems,
    });
    store.createPublishBatch({
      batch_id: 'b-drift-new',
      job_id: driftJobId,
      supplier_shop_id: 'sup-drift-new',
      draft_success_count: 1,
      draft_failed_count: 0,
      report_json: { erp: 'doudian', target_shop_id: activeShops[0]!.id, draft_ids: ['d-old-1'], items: driftItems },
    });
    store.updateJobStatus(driftJobId, 'awaiting_publish_confirm', { current_step: 1 });
    expect(store.resolveDraftApproval(driftJobId, ['b-drift-new'], browserOwner, true, [
      { batch_id: 'b-drift-new', target_shop_id: activeShops[0]!.id, draft_ids: ['d-old-1'] },
    ])).toBe(true);
    store.updateJobStatus(driftJobId, 'awaiting_publish_confirm', { current_step: 1 });
    const driftData = store.describeJob(driftJobId)!;
    const { detailPage } = await import('../../src/dashboard/views.js');
    const driftConfirmHtml = detailPage({
      ...driftData,
      batches: [{
        ...driftData.batches[0]!,
        report_json: JSON.stringify({ erp: 'doudian', target_shop_id: activeShops[0]!.id, draft_ids: ['d-old-1', 'd-new-2'] }),
      }],
    }, {
      canAct: true,
      publishEnabled: true,
      mock: false,
    });
    expect(driftConfirmHtml).toContain('d-new-2</span>（新增待确认）');
    const oldCheckedMatch = driftConfirmHtml.match(/<input[^>]*approve-0-0[^>]*>/);
    const newCheckedMatch = driftConfirmHtml.match(/<input[^>]*approve-0-1[^>]*>/);
    expect(oldCheckedMatch?.[0]).toContain(' checked');
    expect(newCheckedMatch?.[0]).not.toContain(' checked');
  });

  it('finalizes awaiting copy reports via finalize_draft_report and allows read-only refresh from done state', async () => {
    vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', 'shop-rep');
    vi.stubEnv('DOUDIAN_TARGET_SHOP_ID', 'shop-rep');
    const copyFn = vi.fn<NonNullable<WebAutomationAdapter['draftMatchedOffers']>>(async ({ beforeSave }) => {
      beforeSave();
      throw new Error('日志抓取超时');
    });
    const checkFn = vi.fn<NonNullable<WebAutomationAdapter['checkMatchedOffersStatus']>>(async ({ items }) =>
      items.map(item => ({
        source_id: item.sourceId,
        status: 'audit_rejected' as const,
        product_id: 'dy-rej-999',
        detail: '抖店「全部商品」显示审核驳回（缺少资质）',
        actual_location: 'all_products' as const,
      })),
    );
    const executor = createPipelineStageExecutor({
      store,
      mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
      web: {
        matchedOfferTarget: () => 'shop-rep',
        draftMatchedOffers: copyFn,
        checkMatchedOffersStatus: checkFn,
        search1688ByImage: vi.fn(),
        draftTopProducts: vi.fn(),
        verifyPublished: vi.fn(),
        publishDraftBatch: vi.fn(),
      },
    });
    await startServer({ mock: false, publishEnabled: false, executor });

    const repJobId = 'board_finalize_and_refresh';
    const repOffer = '1093160364469';
    store.upsertSupplierShop({ shop_id: 'sup-rep', shop_url: 'https://sup-rep.1688.com', shop_name: '石狮市翰墨服饰有限公司' });
    store.createJob({
      job_id: repJobId,
      owner_id: browserOwner,
      raw_prompt: '直接生成报告',
      publish_policy: 'manual_review',
      target_shop_id: 'shop-rep',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-rep' } }],
    });
    store.insertCandidateItem({
      job_id: repJobId, item_id: 'rep-item-1', douyin_title: '夹克', douyin_price: 99, douyin_sales: 30, image_path: 'img.png',
    });
    store.updateItemSourcing('rep-item-1', 'sup-rep', 45, repOffer);
    store.updateItemEnrichDecision('rep-item-1', 'qualified', 0.55);
    await postForm(`/dashboard/jobs/${repJobId}/action`, { action: 'confirm_job' });

    await expect.poll(() => store.getJob(repJobId)?.status).toBe('awaiting_reconciliation');

    const finalizeReviewId = store.latestLogId(repJobId)!;
    const finalizedRes = await postForm(`/dashboard/jobs/${repJobId}/action`, {
      action: 'finalize_draft_report',
      review_id: String(finalizeReviewId),
    });
    expect(finalizedRes.status).toBe(303);
    expect(store.getJob(repJobId)?.status).toBe('done');

    const doneHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${repJobId}`)).text();
    expect(doneHtml).toContain('待核实');
    expect(doneHtml).toContain('石狮市翰墨服饰有限公司');
    expect(doneHtml).toContain(repOffer);
    expect(doneHtml).toContain('重新查询复制结果');

    const refreshDoneId = store.latestLogId(repJobId)!;
    const refreshDoneRes = await postForm(`/dashboard/jobs/${repJobId}/action`, {
      action: 'refresh_draft_receipts',
      review_id: String(refreshDoneId),
    });
    expect(refreshDoneRes.status).toBe(303);
    await expect.poll(() => checkFn.mock.calls.length).toBe(1);
    await expect.poll(() => store.describeJob(repJobId)?.draft_report?.copy_audit_rejected_count).toBe(1);
    const refreshedHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${repJobId}`)).text();
    expect(refreshedHtml).toContain('审核驳回');
    expect(refreshedHtml).toContain('dy-rej-999');
    expect(refreshedHtml).toContain('全部商品');
    expect(refreshedHtml).toContain('失败商品汇总（供货商沟通文案）');
    expect(refreshedHtml).toContain('全部失败（0 件入库）');
    expect(copyFn).toHaveBeenCalledTimes(1);
  });

  it('renders supplier-grouped failure summary with copyable dealer text and outcome badge when jobs have failed items', async () => {
    await startServer();
    const { detailPage } = await import('../../src/dashboard/views.js');

    // 1. Legacy/shop_top_offers job where step summary copy_items lack shop_id (resolved via draft_attempts).
    const failJobId = 'board_failure_summary_job';
    store.upsertSupplierShop({
      shop_id: 'shop013946j832l19',
      shop_name: '石狮市莱融贸易有限公司',
      shop_url: 'https://shop013946j832l19.1688.com',
    });
    store.upsertSupplierShop({
      shop_id: 'jiqifushi',
      shop_name: '揭阳市揭东区锡场镇机器服饰网店',
      shop_url: 'https://jiqifushi.1688.com',
    });
    store.createJob({
      job_id: failJobId,
      owner_id: browserOwner,
      raw_prompt: '男士外套',
      publish_policy: 'auto',
      target_shop_id: '亿恩男装',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'shop_top_offers', top_n: 1, target_shop_id: '亿恩男装' } }],
    });
    store.insertCandidateItem({
      job_id: failJobId, item_id: 'shop-seed', douyin_title: '店铺选款', douyin_price: 99, douyin_sales: 100, image_path: 'seed.png',
    });
    store.updateItemSourcing('shop-seed', 'shop013946j832l19', 30, '1015037584099');
    store.updateItemEnrichDecision('shop-seed', 'qualified', 0.5);
    store.updateJobStatus(failJobId, 'running', { current_step: 0 });
    store.beginMatchedDraft(failJobId, 'shop013946j832l19', '亿恩男装', ['1015037584070'], 'shop_top_offers');
    store.finishDraft(failJobId, 'shop013946j832l19', {
      target_shop_id: '亿恩男装',
      draft_ids: [],
      draft_success_count: 0,
      draft_failed_count: 1,
      items: [{
        source_id: '1015037584070',
        status: 'failed',
        detail: '商品属性[水洗标/吊牌图]必填,请先填写。可前往【搬家配置-属性预设】统一设置',
      }],
    }, 'shop_top_offers');
    store.beginMatchedDraft(failJobId, 'jiqifushi', '亿恩男装', ['712159628129'], 'shop_top_offers');
    store.finishDraft(failJobId, 'jiqifushi', {
      target_shop_id: '亿恩男装',
      draft_ids: [],
      draft_success_count: 0,
      draft_failed_count: 1,
      items: [{
        source_id: '712159628129',
        status: 'failed',
        detail: '110250142:【XL 臀围(cm) 102】需低于更高码数【XXL】',
      }],
    }, 'shop_top_offers');
    store.appendStepLog({
      job_id: failJobId,
      step_index: 0,
      module_name: 'M5a_Draft',
      status: 'done',
      summary: {
        batch_ids: [],
        shop_count: 2,
        draft_success_count: 0,
        draft_failed_count: 2,
        copy_failed_count: 2,
        // Intentionally omit shop_id to mimic pre-fix step logs.
        copy_items: [
          {
            source_id: '1015037584070',
            status: 'failed',
            detail: '商品属性[水洗标/吊牌图]必填,请先填写。可前往【搬家配置-属性预设】统一设置',
          },
          {
            source_id: '712159628129',
            status: 'failed',
            detail: '110250142:【XL 臀围(cm) 102】需低于更高码数【XXL】',
          },
        ],
      },
    });
    store.updateJobStatus(failJobId, 'done', { current_step: 1 });

    const failHtml = await (await dashboardFetch(`${baseUrl}/dashboard/jobs/${failJobId}`)).text();
    const shopDetail = failHtml.match(/<tr id="product-shop-seed"[\s\S]*?<\/tr>/)?.[0];
    expect(shopDetail).toContain('供货店铺货结果（含同店其他款）');
    expect(shopDetail).toContain('1015037584070');
    expect(shopDetail).not.toContain('712159628129');
    expect(failHtml.indexOf('id="failure-summary-title"')).toBeLessThan(failHtml.indexOf('id="products-title"'));
    expect(failHtml).toContain('供货商铺货结果');
    expect(failHtml).toContain('已完成');
    expect(failHtml).toContain('全部失败（0 件入库）');
    expect(failHtml).toContain('失败商品汇总（供货商沟通文案）');
    expect(failHtml).toContain('共 2 家供货店铺、2 款商品失败');
    expect(failHtml).toContain('石狮市莱融贸易有限公司');
    expect(failHtml).toContain('揭阳市揭东区锡场镇机器服饰网店');
    expect(failHtml).toContain('data-copy-target="failure-summary-all"');
    expect(failHtml).toContain('data-copy-target="failure-shop-0"');
    expect(failHtml).toContain('data-copy-target="failure-shop-1"');
    expect(failHtml).toContain('缺少水洗标/吊牌图');
    expect(failHtml).toContain('尺码表参数异常');
    expect(failHtml).toContain('https://detail.1688.com/offer/1015037584070.html');
    const textareaMatch = failHtml.match(/<textarea[^>]*id="failure-shop-0"[^>]*>([\s\S]*?)<\/textarea>/);
    expect(textareaMatch?.[1]).toContain('请补充提供「水洗标/吊牌图」');
    expect(textareaMatch?.[1]).not.toContain('搬家配置-属性预设');

    // 2. Job with M5b publish item failure shows failure summary alongside partial outcome badge.
    const pubFailJobId = 'board_publish_failure_summary_job';
    store.upsertSupplierShop({ shop_id: 'sup-pub-f', shop_name: '优质服饰厂', shop_url: 'https://sup-pub-f.1688.com' });
    store.createJob({
      job_id: pubFailJobId,
      owner_id: browserOwner,
      raw_prompt: '夹克上架失败',
      publish_policy: 'manual_review',
      target_shop_id: 'target-shop-pub',
      pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'target-shop-pub' } }],
    });
    store.insertCandidateItem({
      job_id: pubFailJobId, item_id: 'pub-f-1', douyin_title: '商务夹克', douyin_price: 199, douyin_sales: 50, image_path: 'img.png',
    });
    store.updateItemSourcing('pub-f-1', 'sup-pub-f', 80, '1088888888801');
    store.updateItemEnrichDecision('pub-f-1', 'qualified', 0.6);
    store.updateJobStatus(pubFailJobId, 'running', { current_step: 0 });
    const pubAttemptItems = [
      { source_id: '1088888888801', status: 'draft' as const, product_id: 'dy-pub-fail-1', actual_location: 'off_shelf' as const },
    ];
    store.beginMatchedDraft(pubFailJobId, 'sup-pub-f', 'target-shop-pub', ['1088888888801']);
    store.finishDraft(pubFailJobId, 'sup-pub-f', { target_shop_id: 'target-shop-pub', draft_ids: ['dy-pub-fail-1'], items: pubAttemptItems });
    store.createPublishBatch({
      batch_id: 'b-pub-fail-1',
      job_id: pubFailJobId,
      supplier_shop_id: 'sup-pub-f',
      draft_success_count: 1,
      draft_failed_count: 0,
      report_json: { erp: 'doudian', target_shop_id: 'target-shop-pub', shop_name: '优质服饰厂', draft_ids: ['dy-pub-fail-1'], items: pubAttemptItems },
    });
    store.updateJobStatus(pubFailJobId, 'awaiting_publish_confirm', { current_step: 1 });
    store.resolveDraftApproval(pubFailJobId, ['b-pub-fail-1'], browserOwner, true, [
      { batch_id: 'b-pub-fail-1', target_shop_id: 'target-shop-pub', draft_ids: ['dy-pub-fail-1'] },
    ]);
    store.recordPublishSubmitCheckpoint(pubFailJobId, 'b-pub-fail-1', 'target-shop-pub', ['dy-pub-fail-1']);
    store.updateJobStatus(pubFailJobId, 'awaiting_reconciliation', { current_step: 1 });
    expect(store.reconcilePublishItems(pubFailJobId, 'b-pub-fail-1', browserOwner, [
      { draft_id: 'dy-pub-fail-1', decision: 'failed', reason: '缺少质检报告', evidence: '上架核对失败' },
    ])).toMatchObject({ ok: true });
    store.updateJobStatus(pubFailJobId, 'done', { current_step: 1 });

    const pubFailHtml = detailPage(store.describeJob(pubFailJobId)!, { canAct: true, publishEnabled: true, mock: false });
    expect(pubFailHtml).toContain('data-product-status="上架失败"');
    const matchedDetail = pubFailHtml.match(/<tr id="product-pub-f-1"[\s\S]*?<\/tr>/)?.[0];
    expect(matchedDetail).toContain('匹配货源铺货结果');
    expect(matchedDetail).toContain('dy-pub-fail-1');
    expect(matchedDetail).toContain('缺少质检报告');
    expect(pubFailHtml.split('id="products-title"')[0]).toContain('缺少质检报告');
    expect(pubFailHtml).toContain('<td data-label="复制成功">1</td><td data-label="上架成功">0</td>');
    expect(pubFailHtml).toContain('<td data-label="失败">1</td><td data-label="待核实">0</td>');
    expect(pubFailHtml).toContain('含 1 件失败');
    expect(pubFailHtml).toContain('失败商品汇总（供货商沟通文案）');
    expect(pubFailHtml).toContain('优质服饰厂');
    expect(pubFailHtml).toContain('缺少质检报告');

    // 3. Clean job without any failures must not render failure summary panel.
    const cleanJobId = 'board_clean_no_failure_job';
    store.createJob({
      job_id: cleanJobId,
      owner_id: browserOwner,
      raw_prompt: '无失败任务',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '无失败任务', limit: 5, sales_min: 10, sales_max: 500 } }],
    });
    store.updateJobStatus(cleanJobId, 'done', { current_step: 1 });
    const cleanHtml = detailPage(store.describeJob(cleanJobId)!, { canAct: true, publishEnabled: false, mock: true });
    expect(cleanHtml).not.toContain('failure-summary-title');
    expect(cleanHtml).not.toContain('全部失败');
  });
});
