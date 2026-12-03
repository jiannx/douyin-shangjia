import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES } from '../domain/discovery-progress.js';
import { normalizePipeline } from '../domain/pipeline.js';
import { resolvePublishPolicy } from '../domain/publish-policy.js';
import type { TaskStore } from '../store/task-store.js';
import { resolveCaptureImage } from '../store/capture-image.js';
import { readItemEvidence, type ItemEvidence } from '../store/item-evidence.js';
import type { JobRecord, PublishReconciliationDecision, PublishScopeGrant } from '../types.js';
import { detailPage, listPage, page, statuses } from './views.js';

const require = createRequire(import.meta.url);
const base = '/dashboard';
const operatorCookie = 'shangjia_operator';
const pageSize = 25;
const faviconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#126255"/><path d="M8 11h16v3H8zm0 7h10v3H8z" fill="#fff"/></svg>';

export interface DashboardN8nOptions {
  webhookBaseUrl: string;
  token: string;
  trigger?: (url: string, payload: unknown, headers: Record<string, string>) => Promise<void>;
}

interface DashboardOptions {
  mock: boolean;
  publishEnabled: boolean;
  captureDir?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  n8n: DashboardN8nOptions;
}

const STAGE_WEBHOOK_PATH: Record<string, string> = {
  M1_Discover: 'stage-m1-discover',
  M2_PriceCheck: 'stage-m2-price-check',
  M3_Sourcing: 'stage-m3-sourcing',
  M4_Enrich: 'stage-m4-enrich',
  M5a_Draft: 'stage-m5a-draft',
  M5b_Publish: 'stage-m5b-publish',
};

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

function newJobPlan(body: Record<string, unknown>, publishEnabled: boolean) {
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
  if (draft && !enrich) throw new Error('复制到抖店草稿箱需要先选择「核算毛利」。');
  if (enrich && !sourcing) throw new Error('核算毛利需要先选择「1688 图搜」。');
  const steps = [{ module: 'M1_Discover', params: {
    keyword, limit, sales_min: salesMin, sales_max: salesMax,
    time_limit_minutes: body.time_limit_minutes === undefined ? DEFAULT_DISCOVERY_MINUTES
      : parseFieldNumber(field(body.time_limit_minutes), '抖音选品总时限', 1, MAX_DISCOVERY_MINUTES, true, '分钟'),
  } }];
  const pipeline = normalizePipeline([
    ...steps,
    ...(body.price_check === 'yes' ? [{ module: 'M2_PriceCheck', params: {} }] : []),
    ...(sourcing ? [{ module: 'M3_Sourcing', params: {} }] : []),
    ...(enrich ? [{ module: 'M4_Enrich', params: {
      min_margin: parseFieldNumber(field(body.margin), '最低预估毛利率', 0, 100, false, '%') / 100,
    } }] : []),
    ...(draft ? [{ module: 'M5a_Draft', params: {
      erp: 'doudian', copy_mode: 'matched_offers', top_n: Math.min(limit, 30),
    } }] : []),
  ]);
  const policy = resolvePublishPolicy(pipeline, draft || requestedPolicy !== 'draft_only' ? requestedPolicy : undefined);
  return { pipeline, publish_policy: policy ?? undefined };
}

export function createDashboard(store: TaskStore, options: DashboardOptions) {
  const router = express.Router();
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const canOpen1688 = (job: JobRecord, operator: string) => !options.mock && !!options.openSourcingBrowser && ownsJob(job, operator) &&
    job.pipeline.some(step => step.module === 'M3_Sourcing');

  const triggerN8n = async (webhookPath: string, payload: unknown) => {
    const n8n = options.n8n;
    const url = `${n8n.webhookBaseUrl.replace(/\/$/, '')}/${webhookPath.replace(/^\//, '')}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(n8n.token ? { 'X-Worker-Token': n8n.token } : {}),
    };
    if (n8n.trigger) {
      await n8n.trigger(url, payload, headers);
      return;
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`n8n webhook ${webhookPath} HTTP ${response.status}`);
    }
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
    if (!validCookie && req.method === 'GET' && (req.path === '/' || /^\/jobs\/[^/]+\/?$/.test(req.path))) {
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

  function renderList(req: Request, error?: string) {
    const status = statuses.find(([value]) => req.query.status === value)?.[0];
    const offset = Math.max(0, Math.min(10_000_000, Math.trunc(Number(req.query.offset)) || 0));
    const rows = store.listJobs(status, pageSize + 1, offset);
    return listPage({
      jobs: rows.slice(0, pageSize), status, offset, pageSize, more: rows.length > pageSize,
      mock: options.mock, publishEnabled: options.publishEnabled,
      requestId: randomUUID(), error, values: error ? req.body : undefined,
    });
  }

  router.get('/', (req, res) => res.send(renderList(req)));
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
      plan = newJobPlan(body, options.publishEnabled);
    } catch (error) {
      return res.status(400).send(renderList(req, (error as Error).message));
    }
    const rawPrompt = String(plan.pipeline[0].params.keyword);
    const job = store.createJob({
      job_id: jobId, source: 'dashboard', owner_id: operator,
      raw_prompt: rawPrompt, ...plan,
    });
    try {
      await triggerN8n('start-pipeline', {
        job_id: job.job_id, source: job.source, owner_id: job.owner_id,
        raw_prompt: job.raw_prompt, pipeline: job.pipeline, publish_policy: job.publish_policy ?? undefined,
      });
    } catch (error) {
      store.updateJobStatus(job.job_id, 'failed', {
        error_msg: `触发 n8n 主调度流失败：${error instanceof Error ? error.message : String(error)}`,
      });
      return res.status(502).send(renderList(req, '无法触发 n8n 编排流（start-pipeline），请确认 n8n 已启动且工作流已激活。'));
    }
    return res.redirect(303, jobUrl(job));
  });

  async function renderDetail(id: string, operator: string, extra?: {
    error?: string;
    reconcileErrorShopId?: string;
    reconcileValues?: Record<string, unknown>;
    reconcilePublishErrorBatchId?: string;
    reconcilePublishValues?: Record<string, unknown>;
    sourcingBrowserOpened?: boolean;
  }) {
    const data = store.describeJob(id);
    if (!data) return null;
    const evidence = new Map<string, ItemEvidence[]>(await Promise.all(data.items.map(async item => {
      const entries = await Promise.all([
        readItemEvidence(captureDir, id, item.item_id, 'pdd'),
        readItemEvidence(captureDir, id, item.item_id, '1688'),
      ]);
      return [item.item_id, entries.filter(entry => entry !== null)] as const;
    })));
    return detailPage(data, {
      canAct: ownsJob(data.job, operator), mock: options.mock, publishEnabled: options.publishEnabled,
      error: extra?.error, reconcileErrorShopId: extra?.reconcileErrorShopId, reconcileValues: extra?.reconcileValues,
      reconcilePublishErrorBatchId: extra?.reconcilePublishErrorBatchId,
      reconcilePublishValues: extra?.reconcilePublishValues,
      canOpen1688: canOpen1688(data.job, operator), sourcingBrowserOpened: extra?.sourcingBrowserOpened,
      evidence,
    });
  }
  router.get('/jobs/:id', (req, res, next) => {
    void renderDetail(req.params.id, res.locals.operator, { sourcingBrowserOpened: req.query.opened === '1688' }).then(html =>
      html ? res.send(html) : res.status(404).send(page('找不到任务', '<a href="/dashboard">返回任务列表</a>'))).catch(next);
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
    const item = data.items.find(item => item.item_id === imageId);
    const file = kind === 'item' ? item?.image_path
      : kind === 'douyin-detail' ? item?.douyin_detail_screenshot_path
        : kind === 'step' ? data.steps.find(step => step.id === Number(imageId))?.screenshot_path
          : null;
    if (typeof file !== 'string') return res.sendStatus(404);
    void sendImage(res, file, kind === 'douyin-detail' ? data.job.job_id : undefined).catch(next);
  });

  router.get('/jobs/:id/evidence/:kind/:itemId/:file', (req, res, next) => {
    const { id, itemId, kind, file } = req.params;
    if ((kind !== 'pdd' && kind !== '1688') || !store.listJobItems(id).some(item => item.item_id === itemId)) {
      return res.sendStatus(404);
    }
    void readItemEvidence(captureDir, id, itemId, kind).then(record =>
      record?.images.some(image => image.file === file)
        ? sendImage(res, path.join(captureDir, id, file), id)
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
    if (action === 'confirm_publish') {
      if (!options.publishEnabled) return fail('此环境停在草稿阶段。');
      if (job.status !== 'awaiting_publish_confirm' || job.publish_policy === 'draft_only') {
        return fail('当前任务状态或上架策略不支持审批正式上架。');
      }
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
      try {
        await triggerN8n('publish-approved', {
          job_id: job.job_id,
          operator: res.locals.operator,
          batch_ids: targetBatchIds,
          ...(scopes ? { scopes } : {}),
          publish: true,
        });
        return res.redirect(303, jobUrl(job));
      } catch {
        return fail('无法触发 n8n 正式上架流（publish-approved），请确认 n8n 已启动且工作流已激活。', 502);
      }
    }
    if (['resume_captcha', 'retry_failed', 'reconcile_publish'].includes(action) &&
        !options.publishEnabled && job.current_step === job.pipeline.length) {
      return fail('此环境停在草稿阶段，未开启正式上架。');
    }
    if (!store.applyJobAction(job, action, {
      ...(body.step_index !== undefined && { step_index: Number(field(body.step_index)) }),
      ...(body.pause_id !== undefined && { pause_id: Number(field(body.pause_id)) }),
      ...(body.review_id !== undefined && { review_id: Number(field(body.review_id)) }),
      ...(body.extra_minutes !== undefined && { extra_minutes: Number(field(body.extra_minutes)) }),
      ...(body.batch_ids !== undefined && { batch_ids: ids(body.batch_ids) }),
    }, options.mock)) return fail('任务状态已变化，或当前操作不可用。请核对最新状态。');
    if (['resume_captcha', 'retry_failed', 'extend_discovery', 'reconcile_publish'].includes(action)) {
      const updated = store.getJob(job.job_id) ?? job;
      const step = updated.pipeline[updated.current_step];
      const moduleName = step?.module ?? (updated.current_step === updated.pipeline.length ? 'M5b_Publish' : undefined);
      const webhookPath = moduleName ? STAGE_WEBHOOK_PATH[moduleName] : undefined;
      if (webhookPath) {
        try {
          await triggerN8n(webhookPath, {
            job_id: updated.job_id,
            step_index: updated.current_step,
            ...(step ? { params: step.params } : {}),
          });
        } catch {
          return fail(`无法触发 n8n 阶段恢复流（${webhookPath}），请确认 n8n 已启动且工作流已激活。`, 502);
        }
      }
    }
    return res.redirect(303, jobUrl(job));
  });

  router.post('/jobs/:id/reconcile-draft', async (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.sendStatus(404);
    if (!ownsJob(job, res.locals.operator)) return res.sendStatus(403);
    const body = req.body;
    const shopId = field(body.shop_id);
    const attempt = store.draftAttempt(job.job_id, shopId);
    let accepted = false;
    if (attempt?.target_shop_id) {
      const sources: string[] = JSON.parse(String(attempt.source_ids));
      const items = sources.map((source_id, i) => ({
        source_id, status: field(body['status_' + i]),
        product_id: field(body['product_' + i]) || undefined, detail: field(body['detail_' + i]) || undefined,
      }));
      accepted = store.reconcileMatchedDraftReceipt(job.job_id, shopId, String(attempt.target_shop_id), items);
    } else if (attempt) {
      accepted = store.reconcileDraftReceipt(job.job_id, shopId, ids(body.source_ids), ids(body.draft_ids));
    }
    if (!accepted) {
      void renderDetail(job.job_id, res.locals.operator, {
        error: '回执字段与记录不符，或这次导入已经核对。',
        reconcileErrorShopId: shopId,
        reconcileValues: body,
      }).then(html => res.status(409).send(html)).catch(next);
      return;
    }
    try {
      await triggerN8n('stage-m5a-draft', { job_id: job.job_id });
    } catch {
      void renderDetail(job.job_id, res.locals.operator, {
        error: '回执已保存，但触发 n8n 草稿汇总流（stage-m5a-draft）失败，请确认 n8n 已启动。',
      }).then(html => res.status(502).send(html)).catch(next);
      return;
    }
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
