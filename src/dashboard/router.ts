import type { ExecutionMode } from '../domain/execution-mode.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES } from '../domain/discovery-progress.js';
import { continueJobPlan, normalizeTargetShopIdList, planMultiShopJob } from '../domain/pipeline.js';
import {
  formatMissingMultiShopAuthError,
  requiredBrowserAuthSites,
  type BrowserAuthSite,
  type BrowserAuthStatus,
} from '../domain/browser-auth.js';
import { resolvePublishPolicy } from '../domain/publish-policy.js';
import type { ErpConfigValidator } from '../domain/erp-config.js';
import type { SyncedShopIdentity, TargetShopConfig, TargetShopStore } from '../domain/target-shops.js';
import type { ShopChromeManager } from '../adapters/shop-chrome-manager.js';
import type { TaskStore } from '../store/task-store.js';
import { resolveCaptureImage } from '../store/capture-image.js';
import { readItemEvidence, type ItemEvidence } from '../store/item-evidence.js';
import type { JobRecord, PublishReconciliationDecision, PublishScopeGrant } from '../types.js';
import { detailPage, listPage, page, shopsPage, statuses, type ChildJobListSummary } from './views.js';

const require = createRequire(import.meta.url);
const base = '/dashboard';
const operatorCookie = 'shangjia_operator';
const pageSize = 25;
const faviconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#126255"/><path d="M8 11h16v3H8zm0 7h10v3H8z" fill="#fff"/></svg>';

interface DashboardOptions {
  executionMode?: ExecutionMode;
  mock: boolean;
  publishEnabled: boolean;
  captureDir?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  checkBrowserAuth?: () => Promise<BrowserAuthStatus>;
  openBrowserLogin?: (site: BrowserAuthSite, jobId?: string, shopId?: string) => Promise<void>;
  syncShopIdentity?: (shop: TargetShopConfig) => Promise<SyncedShopIdentity>;
  shopStore?: TargetShopStore;
  chromeManager?: ShopChromeManager;
  validateErpConfig?: ErpConfigValidator;
  wakeJobs: () => void;
  cancelJob?: (jobId: string) => void;
}

const ownsJob = (job: JobRecord, operator: string) => job.source === 'dashboard' && job.owner_id === operator;
const operatorId = (token: string) => 'dashboard:' + createHash('sha256').update(token).digest('hex');
const localAddress = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const field = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const ids = (value: unknown) => field(value).split(/\s+/).filter(Boolean);
const jobUrl = (job: JobRecord) => base + '/jobs/' + encodeURIComponent(job.job_id);

function parseDashboardApprovedItems(
  raw: unknown,
): { batchIds: string[]; scopes: PublishScopeGrant[] } | 'empty' | 'invalid' {
  if (raw === undefined) return 'empty';
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length === 0) return 'empty';
  const grouped = new Map<string, { targetShopId: string | null; draftIds: string[] }>();

  for (const item of values) {
    if (typeof item !== 'string') return 'invalid';
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(item);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'invalid';
      parsed = value as Record<string, unknown>;
    } catch {
      return 'invalid';
    }
    const batchId = typeof parsed.batch_id === 'string' ? parsed.batch_id.trim() : '';
    const draftId = typeof parsed.draft_id === 'string' ? parsed.draft_id.trim() : '';
    if (!batchId || !draftId) return 'invalid';
    let targetShopId: string | null;
    if (parsed.target_shop_id === undefined || parsed.target_shop_id === null) {
      targetShopId = null;
    } else if (typeof parsed.target_shop_id === 'string' && parsed.target_shop_id.trim()) {
      targetShopId = parsed.target_shop_id.trim();
    } else {
      return 'invalid';
    }
    const group = grouped.get(batchId);
    if (!group) {
      grouped.set(batchId, { targetShopId, draftIds: [draftId] });
    } else {
      if (group.targetShopId !== targetShopId) return 'invalid';
      if (!group.draftIds.includes(draftId)) group.draftIds.push(draftId);
    }
  }

  const scopes: PublishScopeGrant[] = [...grouped.entries()].map(([batch_id, group]) => ({
    batch_id,
    target_shop_id: group.targetShopId,
    draft_ids: group.draftIds,
  }));
  return { batchIds: scopes.map(scope => scope.batch_id), scopes };
}

function parseFieldNumber(raw: string, label: string, min: number, max: number, integer = false, unit = ''): number {
  const rangeError = () => {
    if (max === Number.MAX_SAFE_INTEGER) {
      return `${label}必须是${integer ? `不小于 ${min}${unit} 的整数` : `不小于 ${min}${unit} 的数字`}。`;
    }
    return `${label}必须是 ${min}${unit} 至 ${max}${unit} ${integer ? '之间的整数' : '之间的数字'}。`;
  };
  if (!raw) throw new Error(rangeError());
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max || (integer && !Number.isSafeInteger(num))) {
    throw new Error(rangeError());
  }
  return num;
}

function newJobPlan(body: Record<string, unknown>, publishEnabled: boolean, shopStore?: TargetShopStore) {
  const keyword = field(body.keyword);
  if (!keyword || keyword.length > 100) throw new Error('请输入 1 至 100 个字符的商品关键词。');
  const limit = parseFieldNumber(field(body.limit), '首轮候选目标', 1, 100, true);
  const salesMin = parseFieldNumber(field(body.sales_min), '最低销量', 0, Number.MAX_SAFE_INTEGER, true);
  const salesMax = parseFieldNumber(field(body.sales_max), '最高销量', 0, Number.MAX_SAFE_INTEGER, true);
  if (salesMax < salesMin) throw new Error('最高销量不能低于最低销量。');
  const legacy = body.step_selection !== 'yes';
  const sourcing = legacy || body.sourcing === 'yes';
  const enrich = legacy || body.enrich === 'yes';
  const draft = legacy || body.draft === 'yes';
  const explicitPublish =
    body.publish_policy === 'manual_review' ||
    body.publish_policy === 'auto' ||
    (body.publish_policy === undefined && body.publish === 'yes');
  const requestedPolicy = body.publish_policy ??
    (explicitPublish || legacy ? 'manual_review' : 'draft_only');
  if (explicitPublish && !publishEnabled) throw new Error('当前环境无法正式上架。');
  if ((requestedPolicy === 'manual_review' || requestedPolicy === 'auto') && !draft) {
    throw new Error('正式上架需要先选择「复制到抖店草稿箱」。');
  }
  if (draft && !sourcing) throw new Error('复制到抖店草稿箱需要先选择「1688 图搜」。');
  if (enrich && !sourcing) throw new Error('核算毛利需要先选择「1688 图搜」。');
  let copyMode: 'shop_top_offers' | 'matched_offers' = 'matched_offers';
  let topN = Math.min(limit, 30);
  if (draft) {
    if (body.copy_mode !== undefined) {
      if (body.copy_mode !== 'shop_top_offers' && body.copy_mode !== 'matched_offers') throw new Error('复制方式必须选择「供货店销量前 N 款」或「仅复制匹配到的 1688 商品」。');
      copyMode = body.copy_mode;
    }
    if (body.top_n !== undefined) topN = parseFieldNumber(field(body.top_n), '每家供货店复制数量', 1, 100, true);
  }
  const steps = [{ module: 'M1_Discover', params: {
    keyword, limit, sales_min: salesMin, sales_max: salesMax,
    time_limit_minutes: body.time_limit_minutes === undefined ? DEFAULT_DISCOVERY_MINUTES
      : parseFieldNumber(field(body.time_limit_minutes), '抖音选品总时限', 1, MAX_DISCOVERY_MINUTES, true, '分钟'),
  } }];
  const priceCheck = body.price_check === 'yes' ? [{ module: 'M2_PriceCheck', params: {} }] : [];
  const rawSteps = [
    ...steps,
    ...(!enrich ? priceCheck : []),
    ...(sourcing ? [{ module: 'M3_Sourcing', params: {} }] : []),
    ...(enrich ? priceCheck : []),
    ...(enrich ? [{ module: 'M4_Enrich', params: {
      min_margin: parseFieldNumber(field(body.margin), '最低预估毛利率', 0, 100, false, '%') / 100,
    } }] : []),
    ...(draft ? [{ module: 'M5a_Draft', params: {
      erp: 'doudian', copy_mode: body.copy_mode === undefined ? 'matched_offers' : copyMode, top_n: topN,
    } }] : []),
  ];

  let requestedShopIds: string[] | undefined;
  if (body.target_shop_ids !== undefined) {
    requestedShopIds = normalizeTargetShopIdList(body.target_shop_ids);
  } else if (body.target_shop_id !== undefined && field(body.target_shop_id)) {
    requestedShopIds = [field(body.target_shop_id)];
  }
  if (draft && requestedShopIds === undefined && shopStore?.hasPersistedConfig()) {
    const enabledShops = shopStore.listShops({ includePending: false, onlyEnabled: true });
    if (enabledShops.length === 0) {
      throw new Error('当前没有已启用且完成扫码绑定的目标店铺，请先在「店铺管理」添加并绑定店铺。');
    }
    if (body.target_shop_selection === 'yes' || enabledShops.length > 1) {
      throw new Error('请至少选择一个目标店铺。');
    }
    requestedShopIds = [enabledShops[0]!.id];
  }

  const planned = planMultiShopJob({
    pipeline: rawSteps,
    targetShopIds: requestedShopIds,
    publishPolicy: draft || requestedPolicy !== 'draft_only' ? requestedPolicy : undefined,
  });
  return planned;
}

function jobTargetIds(job: JobRecord): string[] | undefined {
  if (job.target_shop_id) return [job.target_shop_id];
  if (job.fanout_config?.target_shop_ids.length) return job.fanout_config.target_shop_ids;
  return undefined;
}

function jobAllSteps(job: JobRecord) {
  return job.fanout_config ? [...job.pipeline, ...job.fanout_config.downstream_pipeline] : job.pipeline;
}

export function createDashboard(store: TaskStore, options: DashboardOptions) {
  const router = express.Router();
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const canOpen1688 = (job: JobRecord, operator: string) => !options.mock && !!options.openSourcingBrowser && ownsJob(job, operator) &&
    requiredBrowserAuthSites(jobAllSteps(job)).includes('1688');
  const browserAuthForError = async () => {
    if (options.mock || !options.checkBrowserAuth) return undefined;
    try { return await options.checkBrowserAuth(); } catch { return undefined; }
  };

  router.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    });
    const host = req.get('Host') ?? '';
    if (!localAddress.test(req.socket.remoteAddress ?? '') || !localHost.test(host)) return res.sendStatus(403);
    const cookie = (req.get('Cookie') ?? '').split(';').map(value => value.trim())
      .find(value => value.startsWith(operatorCookie + '='))?.slice(operatorCookie.length + 1);
    const validCookie = cookie && /^[a-f0-9]{64}$/.test(cookie);
    if (req.method === 'POST') {
      const site = req.get('Sec-Fetch-Site');
      const origin = req.get('Origin');
      if ((site && !['same-origin', 'none'].includes(site)) ||
          (origin && origin !== `${req.protocol}://${host}`) || !validCookie) {
        return res.status(403).send(page('请求已拒绝', '<p>请从看板页面重新提交。</p>'));
      }
    }
    const token = validCookie ? cookie : randomBytes(32).toString('hex');
    res.locals.operator = operatorId(token);
    if (!validCookie && req.method === 'GET' && (req.path === '/' || req.path === '/shops' || /^\/jobs\/[^/]+\/?$/.test(req.path))) {
      res.cookie(operatorCookie, token, { httpOnly: true, sameSite: 'lax', secure: req.secure, path: base, maxAge: 365 * 24 * 60 * 60 * 1000 });
    }
    next();
  });

  router.get('/assets/bootstrap.css', (_req, res) =>
    res.sendFile(require.resolve('bootstrap/dist/css/bootstrap.min.css')));
  router.get('/assets/dashboard.css', (_req, res) =>
    res.sendFile(fileURLToPath(new URL('./dashboard.css', import.meta.url))));
  router.get('/assets/dashboard.js', (_req, res) =>
    res.sendFile(fileURLToPath(new URL('./dashboard.js', import.meta.url))));
  router.get('/assets/favicon.svg', (_req, res) => {
    res.type('image/svg+xml').send(faviconSvg);
  });
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));

  function renderList(req: Request, error?: string, browserAuth?: BrowserAuthStatus) {
    const status = statuses.find(([value]) => req.query.status === value)?.[0];
    const offset = Math.max(0, Math.min(10_000_000, Math.trunc(Number(req.query.offset)) || 0));
    const rows = store.listJobs(status, pageSize + 1, offset);
    const jobs = rows.slice(0, pageSize);
    const allShops = options.shopStore?.listShops({ includePending: true }) ?? [];
    const shopNames = new Map(allShops.map(shop => [shop.id, shop.display_name]));
    const childSummaryByParent = new Map<string, ChildJobListSummary>();
    for (const job of jobs) {
      if (!job.fanout_config) continue;
      const children = store.listChildJobs(job.job_id);
      if (!children.length) continue;
      childSummaryByParent.set(job.job_id, {
        total: children.length,
        done: children.filter(c => c.status === 'done').length,
        attention: children.filter(c => !c.copy_monitoring && ['paused_captcha', 'awaiting_reconciliation', 'awaiting_publish_confirm', 'failed'].includes(c.status)).length,
        active: children.filter(c => c.copy_monitoring || c.status === 'queued' || c.status === 'running').length,
      });
    }
    return listPage({
      jobs, status, offset, pageSize, more: rows.length > pageSize,
      mock: options.mock, executionMode: options.executionMode, publishEnabled: options.publishEnabled,
      requestId: randomUUID(), error, values: error ? req.body : undefined,
      browserAuth: !options.mock ? browserAuth : undefined,
      shops: allShops.filter(s => s.status === 'active' && s.enabled),
      hasPersistedShops: options.shopStore?.hasPersistedConfig() ?? false,
      shopNames,
      childSummaryByParent,
    });
  }

  async function renderShops(extra?: {
    error?: string;
    notice?: string;
    browserAuth?: BrowserAuthStatus;
    addValues?: Record<string, unknown>;
    editShopId?: string;
    editValues?: Record<string, unknown>;
  }) {
    const shopStore = options.shopStore;
    if (!shopStore) return null;
    const shops = shopStore.listShops({ includePending: true });
    const browserAuth = extra?.browserAuth ?? (!options.mock && options.checkBrowserAuth ? await options.checkBrowserAuth().catch(() => undefined) : undefined);
    return shopsPage({
      shops,
      mock: options.mock,
      executionMode: options.executionMode,
      browserAuth,
      canPersist: Boolean(shopStore.configPath),
      canSync: Boolean(options.syncShopIdentity),
      error: extra?.error,
      notice: extra?.notice,
      addValues: extra?.addValues,
      editShopId: extra?.editShopId,
      editValues: extra?.editValues,
    });
  }

  router.get('/', async (req, res, next) => {
    try {
      const authStatus = !options.mock && options.checkBrowserAuth ? await options.checkBrowserAuth() : undefined;
      return res.send(renderList(req, undefined, authStatus));
    } catch (error) { return next(error); }
  });
  router.get('/shops', async (req, res, next) => {
    try {
      const added = field(req.query.added);
      const synced = field(req.query.synced);
      const opened = field(req.query.opened);
      const updated = field(req.query.updated);
      const deleted = field(req.query.deleted);
      const notice = added ? '已创建待扫码店铺并准备浏览器窗口，请先完成抖店后台与超级店长搬家登录，再点击「同步店铺信息」。'
        : synced ? '已完成店铺身份校验与绑定。'
          : opened ? '已在店铺专用 Chrome 中打开登录页面。'
            : updated ? '已更新店铺配置。'
              : deleted ? '已删除未完成绑定的临时店铺。'
                : undefined;
      const html = await renderShops({ notice });
      return html ? res.send(html) : res.sendStatus(404);
    } catch (error) {
      return next(error);
    }
  });
  router.post('/shops/add', async (req, res, next) => {
    const shopStore = options.shopStore;
    if (!shopStore || !shopStore.configPath) {
      return res.status(409).send(page('店铺管理不可用', '<p>当前内存或无配置文件模式不支持持久化管理多店铺。</p><a href="/dashboard">返回任务列表</a>'));
    }
    let created: TargetShopConfig | undefined;
    try {
      created = await shopStore.createPendingShop(field(req.body?.display_name) || undefined);
      if (!options.mock) {
        if (options.chromeManager) {
          await options.chromeManager.ensureShopChromeRunning(created, { expectFreshPort: true });
        }
        await options.openBrowserLogin?.('doudian', undefined, created.id);
      }
      return res.redirect(303, `/dashboard/shops?added=${encodeURIComponent(created.id)}`);
    } catch (error) {
      if (created && !options.chromeManager?.isManagedRunning(created.id)) {
        await shopStore.deletePendingShop(created.id).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : String(error);
      try {
        const html = await renderShops({ error: message, addValues: req.body as Record<string, unknown> });
        return html ? res.status(503).send(html) : res.sendStatus(404);
      } catch (renderErr) {
        return next(renderErr);
      }
    }
  });
  router.post('/shops/:id/open', async (req, res, next) => {
    const shopStore = options.shopStore;
    const shop = shopStore?.getShop(req.params.id);
    if (!shopStore || !shop) return res.sendStatus(404);
    try {
      if (!options.mock) {
        if (options.chromeManager) {
          await options.chromeManager.ensureShopChromeRunning(shop);
        }
        await options.openBrowserLogin?.('doudian', undefined, shop.id);
      }
      return res.redirect(303, `/dashboard/shops?opened=${encodeURIComponent(shop.id)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const html = await renderShops({ error: `打开店铺浏览器失败：${message}` });
        return html ? res.status(503).send(html) : res.sendStatus(404);
      } catch (renderErr) {
        return next(renderErr);
      }
    }
  });
  router.post('/shops/:id/sync', async (req, res, next) => {
    const shopStore = options.shopStore;
    const shop = shopStore?.getShop(req.params.id);
    if (!shopStore || !shop) return res.sendStatus(404);
    try {
      if (!options.syncShopIdentity) {
        throw new Error('当前环境不支持在线同步店铺信息。');
      }
      const identity = await options.syncShopIdentity(shop);
      await shopStore.completeShopSync(shop.id, identity);
      return res.redirect(303, `/dashboard/shops?synced=${encodeURIComponent(shop.id)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const html = await renderShops({
          error: message,
          editShopId: shop.id,
          editValues: req.body as Record<string, unknown>,
        });
        return html ? res.status(409).send(html) : res.sendStatus(404);
      } catch (renderErr) {
        return next(renderErr);
      }
    }
  });
  router.post('/shops/:id/update', async (req, res, next) => {
    const shopStore = options.shopStore;
    const shop = shopStore?.getShop(req.params.id);
    if (!shopStore || !shop) return res.sendStatus(404);
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      await shopStore.updateShopSettings(shop.id, {
        display_name: field(body.display_name) || shop.display_name,
        enabled: body.enabled === 'yes',
        allow_publish: body.allow_publish === 'yes',
        allow_auto: body.allow_auto === 'yes',
      });
      return res.redirect(303, `/dashboard/shops?updated=${encodeURIComponent(shop.id)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const html = await renderShops({
          error: message,
          editShopId: shop.id,
          editValues: req.body as Record<string, unknown>,
        });
        return html ? res.status(409).send(html) : res.sendStatus(404);
      } catch (renderErr) {
        return next(renderErr);
      }
    }
  });
  router.post('/shops/:id/delete', async (req, res, next) => {
    const shopStore = options.shopStore;
    const shop = shopStore?.getShop(req.params.id);
    if (!shopStore || !shop) return res.sendStatus(404);
    try {
      const deleted = await shopStore.deletePendingShop(shop.id);
      await options.chromeManager?.stopAndCleanupPendingShop(deleted);
      return res.redirect(303, `/dashboard/shops?deleted=${encodeURIComponent(shop.id)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const html = await renderShops({
          error: message,
          editShopId: shop.id,
          editValues: req.body as Record<string, unknown>,
        });
        return html ? res.status(409).send(html) : res.sendStatus(404);
      } catch (renderErr) {
        return next(renderErr);
      }
    }
  });
  router.get('/browser-auth', async (_req, res) => {
    if (options.mock || !options.checkBrowserAuth) return res.sendStatus(404);
    try { return res.json(await options.checkBrowserAuth()); }
    catch { return res.status(503).json({ error: '无法检测任务 Chrome 登录状态。' }); }
  });
  router.post('/browser-auth/open', async (req, res, next) => {
    const site = field(req.body?.site);
    if (site !== '1688' && site !== 'doudian') return res.status(400).json({ error: '无效的登录站点。' });
    if (options.mock || !options.openBrowserLogin) return res.sendStatus(404);
    const wantsJson = req.get('Accept')?.includes('application/json') ?? false;
    try {
      await options.openBrowserLogin(site, field(req.body?.job_id) || undefined, field(req.body?.shop_id) || undefined);
      if (wantsJson) return res.json({ ok: true });
      const returnTo = field(req.body?.return_to);
      return res.redirect(303, returnTo.startsWith('/dashboard') && !returnTo.startsWith('//') ? returnTo : '/dashboard');
    } catch (error) {
      const message = `无法在任务 Chrome 中打开登录页面。${error instanceof Error ? ` ${error.message}` : ''}`;
      if (wantsJson) return res.status(503).json({ error: message });
      if (req.body?.job_id) {
        const html = await renderDetail(field(req.body.job_id), res.locals.operator, { error: message });
        if (html) return res.status(503).send(html);
      }
      return res.status(503).send(renderList(req, message));
    }
  });
  router.post('/jobs', async (req, res) => {
    const body = req.body ?? {};
    const requestId = field(body.request_id);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) return res.sendStatus(400);
    const jobId = 'job_' + requestId;
    const existing = store.getJob(jobId);
    const operator: string = res.locals.operator;
    if (existing) return ownsJob(existing, operator) ? res.redirect(303, jobUrl(existing)) : res.sendStatus(409);
    let plan: ReturnType<typeof newJobPlan>;
    try {
      plan = newJobPlan(body, options.publishEnabled, options.shopStore);
    } catch (error) {
      return res.status(400).send(renderList(req, (error as Error).message, await browserAuthForError()));
    }
    const fullSteps = plan.fanout_config
      ? [...plan.pipeline, ...plan.fanout_config.downstream_pipeline]
      : plan.pipeline;
    const effectivePolicy = plan.fanout_config ? plan.fanout_config.publish_policy : plan.publish_policy;
    const configError = options.mock ? undefined : options.validateErpConfig?.(fullSteps, {
      publishPolicy: effectivePolicy,
      targetShopIds: plan.target_shop_ids.length ? plan.target_shop_ids : undefined,
    });
    if (configError) return res.status(400).send(renderList(req, configError, await browserAuthForError()));
    const requiredSites = requiredBrowserAuthSites(fullSteps);
    if (!options.mock && options.checkBrowserAuth && requiredSites.length) {
      const authStatus = await options.checkBrowserAuth();
      const missingMessage = formatMissingMultiShopAuthError(authStatus, requiredSites, plan.target_shop_ids);
      if (missingMessage) return res.status(409).send(renderList(req, missingMessage, authStatus));
    }
    const replay = store.getJob(jobId);
    if (replay) return ownsJob(replay, operator) ? res.redirect(303, jobUrl(replay)) : res.sendStatus(409);
    const job = store.createAndStartJob({
      job_id: jobId, source: 'dashboard', owner_id: operator,
      raw_prompt: String(plan.pipeline[0].params.keyword),
      pipeline: plan.pipeline,
      publish_policy: plan.publish_policy ?? undefined,
      target_shop_id: plan.target_shop_id,
      fanout_config: plan.fanout_config,
    });
    options.wakeJobs();
    return res.redirect(303, jobUrl(job));
  });

  async function renderDetail(id: string, operator: string, extra?: {
    error?: string;
    reconcilePublishErrorBatchId?: string;
    reconcilePublishValues?: Record<string, unknown>;
    sourcingBrowserOpened?: boolean;
    continueValues?: Record<string, unknown>;
    browserAuth?: BrowserAuthStatus;
  }) {
    const data = store.describeJob(id);
    if (!data) return null;
    const evidence = new Map<string, ItemEvidence[]>(await Promise.all(data.items.map(async item => {
      const resolved = store.resolveItemEvidenceSource(id, item.item_id) ?? { jobId: id, itemId: item.item_id, item };
      const entries = await Promise.all([
        readItemEvidence(captureDir, resolved.jobId, resolved.itemId, 'pdd'),
        readItemEvidence(captureDir, resolved.jobId, resolved.itemId, '1688'),
      ]);
      return [item.item_id, entries.filter(entry => entry !== null)] as const;
    })));
    const allShops = options.shopStore?.listShops({ includePending: true }) ?? [];
    const shopNames = new Map(allShops.map(s => [s.id, s.display_name]));
    return detailPage(data, {
      canAct: ownsJob(data.job, operator), mock: options.mock, executionMode: options.executionMode, publishEnabled: options.publishEnabled,
      error: extra?.error,
      reconcilePublishErrorBatchId: extra?.reconcilePublishErrorBatchId,
      reconcilePublishValues: extra?.reconcilePublishValues,
      canOpen1688: canOpen1688(data.job, operator), sourcingBrowserOpened: extra?.sourcingBrowserOpened,
      browserAuth: !options.mock ? extra?.browserAuth : undefined,
      continueValues: extra?.continueValues,
      evidence,
      shopNames,
      shops: allShops.filter(s => s.status === 'active' && s.enabled),
      hasPersistedShops: options.shopStore?.hasPersistedConfig() ?? false,
    });
  }
  router.get('/jobs/:id', async (req, res, next) => {
    try {
      const authStatus = !options.mock && options.checkBrowserAuth ? await options.checkBrowserAuth() : undefined;
      const html = await renderDetail(req.params.id, res.locals.operator, { sourcingBrowserOpened: req.query.opened === '1688', browserAuth: authStatus });
      return html ? res.send(html) : res.status(404).send(page('找不到任务', '<a href="/dashboard">返回任务列表</a>'));
    } catch (error) { return next(error); }
  });

  router.post('/jobs/:id/continue', async (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.sendStatus(404);
    if (!ownsJob(job, res.locals.operator)) return res.sendStatus(403);
    const continueValues = req.body as Record<string, unknown>;
    const draftRequested = continueValues.draft === 'yes' || continueValues.draft === true;
    const submittedTarget = field(continueValues.target_shop_id);
    if (job.target_shop_id && submittedTarget && submittedTarget !== job.target_shop_id) {
      const html = await renderDetail(job.job_id, res.locals.operator, {
        error: '任务已绑定目标店铺，无法更改。', continueValues, browserAuth: await browserAuthForError(),
      });
      return html ? res.status(400).send(html) : res.sendStatus(404);
    }
    let effectiveTargetId = job.target_shop_id ?? (submittedTarget || undefined);
    if (draftRequested && !effectiveTargetId && options.shopStore?.hasPersistedConfig()) {
      const enabledShops = options.shopStore.listShops({ includePending: false, onlyEnabled: true });
      let targetError: string | undefined;
      if (enabledShops.length === 0) {
        targetError = '当前没有已启用且完成扫码绑定的目标店铺，请先在「店铺管理」添加并绑定店铺。';
      } else if (continueValues.target_shop_selection === 'yes' || enabledShops.length > 1) {
        targetError = '请选择上架目标店铺。';
      } else {
        effectiveTargetId = enabledShops[0]!.id;
      }
      if (targetError) {
        const html = await renderDetail(job.job_id, res.locals.operator, {
          error: targetError, continueValues, browserAuth: await browserAuthForError(),
        });
        return html ? res.status(400).send(html) : res.sendStatus(404);
      }
    }
    let plan: ReturnType<typeof continueJobPlan>;
    try {
      plan = continueJobPlan(
        job,
        { ...continueValues, ...(effectiveTargetId ? { target_shop_id: effectiveTargetId } : {}) },
        options.publishEnabled,
      );
    } catch (error) {
      const html = await renderDetail(job.job_id, res.locals.operator, {
        error: (error as Error).message, continueValues, browserAuth: await browserAuthForError(),
      });
      return html ? res.status(400).send(html) : res.sendStatus(404);
    }
    const effectiveTargetIds = effectiveTargetId ? [effectiveTargetId] : jobTargetIds(job);
    const configError = options.mock ? undefined : options.validateErpConfig?.(plan.addedSteps, {
      publishPolicy: plan.publish_policy,
      targetShopIds: effectiveTargetIds,
    });
    if (configError) {
      const html = await renderDetail(job.job_id, res.locals.operator, {
        error: configError, continueValues, browserAuth: await browserAuthForError(),
      });
      return html ? res.status(400).send(html) : res.sendStatus(404);
    }
    const requiredSites = requiredBrowserAuthSites(plan.addedSteps);
    if (!options.mock && options.checkBrowserAuth && requiredSites.length) {
      const authStatus = await options.checkBrowserAuth();
      const missingMessage = formatMissingMultiShopAuthError(authStatus, requiredSites, effectiveTargetIds ?? []);
      if (missingMessage) {
        const html = await renderDetail(job.job_id, res.locals.operator, { error: missingMessage, continueValues, browserAuth: authStatus });
        return html ? res.status(409).send(html) : res.sendStatus(404);
      }
    }
    const result = store.continueCompletedJob(job.job_id, plan.addedSteps, plan.publish_policy ?? undefined, options.publishEnabled);
    if (result.status === 'conflict') {
      const html = await renderDetail(job.job_id, res.locals.operator, { error: result.reason, continueValues, browserAuth: await browserAuthForError() });
      return html ? res.status(409).send(html) : res.sendStatus(404);
    }
    options.wakeJobs();
    return res.redirect(303, jobUrl(result.job));
  });

  router.post('/jobs/:id/open-1688', async (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.sendStatus(404);
    if (!canOpen1688(job, res.locals.operator)) return res.sendStatus(403);
    try {
      await options.openSourcingBrowser!(job.job_id);
      return res.redirect(303, `${jobUrl(job)}?opened=1688`);
    } catch {
      void renderDetail(job.job_id, res.locals.operator, { error: '无法在 Worker 的 Chrome 中打开 1688。请确认项目专用 Chrome 已启动且 1688 可访问。' })
        .then(html => res.status(503).send(html)).catch(next);
    }
  });

  async function sendImage(res: Response, file: string, jobId?: string) {
    const filename = await resolveCaptureImage(captureDir, file, jobId);
    if (filename) return res.sendFile(filename, error => { if (error && !res.headersSent) res.sendStatus(404); });
    return res.sendStatus(404);
  }

  router.get('/jobs/:id/image/:kind/:imageId', (req, res, next) => {
    const data = store.describeJob(req.params.id);
    if (!data) return res.sendStatus(404);
    const { kind, imageId } = req.params;
    if (kind === 'step') {
      const file = data.steps.find(step => step.id === Number(imageId))?.screenshot_path;
      if (typeof file !== 'string') return res.sendStatus(404);
      void sendImage(res, file, undefined).catch(next);
      return;
    }
    if (kind !== 'item' && kind !== 'douyin-detail') return res.sendStatus(404);
    const resolved = store.resolveItemEvidenceSource(req.params.id, imageId);
    if (!resolved) return res.sendStatus(404);
    const file = kind === 'item' ? resolved.item.image_path : resolved.item.douyin_detail_screenshot_path;
    if (typeof file !== 'string') return res.sendStatus(404);
    void sendImage(res, file, kind === 'douyin-detail' ? resolved.jobId : undefined).catch(next);
  });

  router.get('/jobs/:id/evidence/:kind/:itemId/:file', (req, res, next) => {
    const { id, itemId, kind, file } = req.params;
    const resolved = store.resolveItemEvidenceSource(id, itemId);
    if ((kind !== 'pdd' && kind !== '1688') || !resolved) {
      return res.sendStatus(404);
    }
    void readItemEvidence(captureDir, resolved.jobId, resolved.itemId, kind).then(record =>
      record?.images.some(image => image.file === file)
        ? sendImage(res, path.join(captureDir, resolved.jobId, file), resolved.jobId)
        : res.sendStatus(404)).catch(next);
  });

  router.post('/jobs/:id/action', async (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.sendStatus(404);
    if (!ownsJob(job, res.locals.operator)) return res.sendStatus(403);
    const body = req.body;
    const action = field(body.action);
    const fail = (message: string, status = 409) => {
      void renderDetail(job.job_id, res.locals.operator, { error: message }).then(html => res.status(status).send(html)).catch(next);
    };
    if (action === 'proceed_partial_discovery' && job.status === 'failed' &&
        job.pipeline[job.current_step]?.module === 'M1_Discover' && job.current_step + 1 < job.pipeline.length) {
      const remainingSteps = [
        ...job.pipeline.slice(job.current_step + 1),
        ...(job.fanout_config?.downstream_pipeline ?? []),
      ];
      const effectivePolicy = job.fanout_config?.publish_policy ?? job.publish_policy;
      const targetIds = jobTargetIds(job);
      const configError = options.mock ? undefined : options.validateErpConfig?.(remainingSteps, {
        publishPolicy: effectivePolicy,
        targetShopIds: targetIds,
      });
      if (configError) return fail(configError, 409);
      const requiredSites = requiredBrowserAuthSites(remainingSteps);
      if (!options.mock && options.checkBrowserAuth && requiredSites.length) {
        const authStatus = await options.checkBrowserAuth();
        const missingMessage = formatMissingMultiShopAuthError(authStatus, requiredSites, targetIds ?? []);
        if (missingMessage) {
          const html = await renderDetail(job.job_id, res.locals.operator, { error: missingMessage, browserAuth: authStatus });
          return html ? res.status(409).send(html) : res.sendStatus(404);
        }
      }
    }
    if (action === 'confirm_publish') {
      if (!options.publishEnabled) return fail('此环境停在草稿阶段。');
      if (job.status !== 'awaiting_publish_confirm' || job.publish_policy === 'draft_only') {
        return fail('当前任务状态或上架策略不支持审批正式上架。');
      }
      const configError = options.mock ? undefined : options.validateErpConfig?.([
        ...job.pipeline.filter(step => step.module === 'M5a_Draft'),
        { module: 'M5b_Publish', params: {} },
      ], { publishPolicy: job.publish_policy, targetShopIds: jobTargetIds(job) });
      if (configError) return fail(configError, 409);
      if (!options.mock && body.ack !== 'yes') return fail('请核对草稿并勾选正式上架确认。');
      let targetBatchIds: string[] | undefined;
      let scopes: PublishScopeGrant[] | undefined;
      if (body.scope_selection === 'yes') {
        const parsed = parseDashboardApprovedItems(body.approved_item);
        if (parsed === 'empty') return fail('请至少勾选一件要上架的草稿商品。');
        if (parsed === 'invalid') return fail('上架商品范围参数无效，请刷新页面后重新选择。', 400);
        targetBatchIds = parsed.batchIds;
        scopes = parsed.scopes;
        if (!store.validateApprovalRequest(job.job_id, targetBatchIds, res.locals.operator, true, scopes)) {
          return fail('草稿批次、目标店铺或商品范围已变化，请刷新后重新核对。');
        }
      } else {
        targetBatchIds = body.batch_ids !== undefined ? ids(body.batch_ids) : undefined;
        if (targetBatchIds !== undefined &&
            !store.validateApprovalRequest(job.job_id, targetBatchIds, res.locals.operator, true)) {
          return fail('当前任务状态或批次不符合审批条件。');
        }
      }
      const pendingBatchIds = targetBatchIds ?? store.listJobPublishBatches(job.job_id)
        .filter(batch => batch.status === 'drafted' || batch.status === 'confirmed').map(batch => batch.batch_id);
      if (!store.resolveDraftApproval(job.job_id, pendingBatchIds, res.locals.operator, true, scopes)) {
        return fail('当前任务状态或批次不符合审批条件。');
      }
      options.wakeJobs();
      return res.redirect(303, jobUrl(job));
    }
    if (action === 'refresh_draft_receipts') {
      const m5aSteps = job.pipeline.filter(step => step.module === 'M5a_Draft');
      const configError = options.mock ? undefined : options.validateErpConfig?.(m5aSteps, {
        publishPolicy: job.fanout_config?.publish_policy ?? job.publish_policy,
        targetShopIds: jobTargetIds(job),
        allowDisabledForReadOnly: true,
      });
      if (configError) return fail(configError, 409);
    }
    if (['resume_captcha', 'retry_failed', 'reconcile_publish'].includes(action) &&
        !options.publishEnabled && job.current_step === job.pipeline.length) {
      return fail('此环境停在草稿阶段，未开启正式上架。');
    }
    if (['resume_captcha', 'retry_failed', 'reconcile_publish'].includes(action)) {
      const remaining = job.current_step < job.pipeline.length
        ? [...job.pipeline.slice(job.current_step), ...(job.fanout_config?.downstream_pipeline ?? [])]
        : [
          ...job.pipeline.filter(step => step.module === 'M5a_Draft'),
          { module: 'M5b_Publish' as const, params: {} },
        ];
      const itemResults = store.listJobPublishItemResults(job.job_id);
      const hasPendingOrRetryable = itemResults.some(item => item.status === 'pending' || (item.status === 'failed' && item.retryable));
      const configError = options.mock ? undefined : options.validateErpConfig?.(remaining, {
        publishPolicy: job.fanout_config?.publish_policy ?? job.publish_policy,
        targetShopIds: jobTargetIds(job),
        allowDisabledForReadOnly: action === 'reconcile_publish' && !hasPendingOrRetryable,
      });
      if (configError) return fail(configError, 409);
    }
    if (!store.applyJobAction(job, action, {
      ...(body.step_index !== undefined && { step_index: Number(field(body.step_index)) }),
      ...(body.pause_id !== undefined && { pause_id: Number(field(body.pause_id)) }),
      ...(body.review_id !== undefined && { review_id: Number(field(body.review_id)) }),
      ...(body.extra_minutes !== undefined && { extra_minutes: Number(field(body.extra_minutes)) }),
      ...(body.batch_ids !== undefined && { batch_ids: ids(body.batch_ids) }),
    }, options.mock)) return fail('任务状态已变化，或当前操作不可用。请核对最新状态。');
    if (action === 'cancel_job') options.cancelJob?.(job.job_id);
    options.wakeJobs();
    return res.redirect(303, jobUrl(job));
  });

  router.post('/jobs/:id/reconcile-publish', (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.sendStatus(404);
    if (!ownsJob(job, res.locals.operator)) return res.sendStatus(403);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const batchId = field(body.batch_id);
    const renderErr = (error: string, status: number) => {
      void renderDetail(job.job_id, res.locals.operator, {
        error,
        reconcilePublishErrorBatchId: batchId,
        reconcilePublishValues: body,
      }).then(html => res.status(status).send(html)).catch(next);
    };

    if (job.status !== 'awaiting_reconciliation' || job.current_step !== job.pipeline.length) {
      return renderErr('当前任务状态不支持人工上架对账。', 409);
    }

    const decisions: PublishReconciliationDecision[] = [];
    for (let i = 0; body['draft_id_' + i] !== undefined; i += 1) {
      const draftId = field(body['draft_id_' + i]);
      const decision = field(body['decision_' + i]);
      if (!decision) continue;
      const productId = field(body['product_id_' + i]);
      const reason = field(body['reason_' + i]);
      const evidence = field(body['evidence_' + i]);

      if (!['published', 'failed', 'failed_retryable', 'not_submitted'].includes(decision)) {
        return renderErr(`商品 ${draftId || '#' + i} 的对账结论无效。`, 400);
      }
      if (!evidence) {
        return renderErr(`请填写商品 ${draftId} 的核验依据。`, 400);
      }
      if (decision === 'published' && !productId) {
        return renderErr(`商品 ${draftId} 确认为已上架时必须填写实际抖店商品 ID。`, 400);
      }
      if ((decision === 'failed' || decision === 'failed_retryable') && !reason) {
        return renderErr(`商品 ${draftId} 确认为失败时必须填写未上架原因。`, 400);
      }

      decisions.push({
        draft_id: draftId,
        decision: decision as PublishReconciliationDecision['decision'],
        ...(productId ? { douyin_product_id: productId } : {}),
        ...(reason ? { reason } : {}),
        evidence,
      });
    }

    if (!decisions.length) {
      return renderErr('请至少为一件待核实商品选择对账结论并填写核验依据。', 400);
    }

    const outcome = store.reconcilePublishItems(job.job_id, batchId, res.locals.operator, decisions);
    if (!outcome.ok) {
      return renderErr(outcome.error, 409);
    }
    return res.redirect(303, jobUrl(job));
  });
  return router;
}
