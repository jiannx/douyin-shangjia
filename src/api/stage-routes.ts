import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { isJobId, parseJobId } from '../domain/ids.js';
import { normalizeTargetShopIdList, planMultiShopJob, type PlannedMultiShopJob } from '../domain/pipeline.js';
import { parseScopeGrantInput } from '../domain/publish-authorization.js';
import type { PublishPolicy } from '../domain/publish-policy.js';
import {
  authenticateExternalWebhookCaller,
  extractExternalWebhookToken,
  type ExternalWebhookClient,
} from '../domain/webhook-auth.js';
import type { TargetShopStore } from '../domain/target-shops.js';
import { resolveCaptureImage } from '../store/capture-image.js';
import type { TaskStore } from '../store/task-store.js';
import type { ErpConfigValidator } from '../domain/erp-config.js';
import type { PipelineStep, PublishReconciliationDecision } from '../types.js';

export interface StageApiRouterOptions {
  captureDir: string;
  mock?: boolean;
  publishEnabled: boolean;
  wakeJobs: () => void;
  cancelJob?: (jobId: string) => void;
  externalWebhookClients?: readonly ExternalWebhookClient[];
  internalToken?: string;
  validateErpConfig?: ErpConfigValidator;
  shopStore?: TargetShopStore;
}

function deterministicJobId(eventId: string): string {
  const hex = createHash('sha256').update(eventId).digest('hex');
  return `job_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function defaultFullPipeline(keyword: string): PipelineStep[] {
  return [
    { module: 'M1_Discover', params: { keyword } },
    { module: 'M2_PriceCheck', params: {} },
    { module: 'M3_Sourcing', params: {} },
    { module: 'M4_Enrich', params: {} },
    { module: 'M5a_Draft', params: {} },
  ];
}

function resolveRequestPlan(
  body: Record<string, unknown>,
  prompt: string,
  shopStore?: TargetShopStore,
): {
  planned: PlannedMultiShopJob;
  fullSteps: PipelineStep[];
  effectivePolicy: PublishPolicy | null;
  hasDoudianDraft: boolean;
  resolvedTargetsForAuth: string[];
} {
  const { keyword, pipeline, publish_policy, target_shop_id, target_shop_ids } = body;
  const rawPipeline =
    pipeline !== undefined
      ? pipeline
      : defaultFullPipeline(typeof keyword === 'string' && keyword.trim() ? keyword.trim() : prompt);

  let topShopIds: string[] | undefined;
  if (target_shop_ids !== undefined) {
    topShopIds = normalizeTargetShopIdList(target_shop_ids);
    if (topShopIds.length === 0) throw new Error('请至少选择一个目标店铺');
  }
  if (target_shop_id !== undefined && target_shop_id !== null) {
    if (typeof target_shop_id !== 'string' || !target_shop_id.trim()) {
      throw new Error('target_shop_id 必须是非空字符串');
    }
    const cleanSingle = target_shop_id.trim();
    if (topShopIds) {
      if (topShopIds.length !== 1 || topShopIds[0] !== cleanSingle) {
        throw new Error('target_shop_ids 与 target_shop_id 参数不一致');
      }
    } else {
      topShopIds = [cleanSingle];
    }
  }

  const planned = planMultiShopJob({
    pipeline: rawPipeline,
    targetShopIds: topShopIds,
    publishPolicy: publish_policy,
  });
  const fullSteps = planned.fanout_config
    ? [...planned.pipeline, ...planned.fanout_config.downstream_pipeline]
    : planned.pipeline;
  const draftStep = fullSteps.find(step => step.module === 'M5a_Draft');
  const hasDoudianDraft = Boolean(draftStep && draftStep.params.erp === 'doudian');
  let resolvedTargetsForAuth = [...planned.target_shop_ids];

  if (hasDoudianDraft && resolvedTargetsForAuth.length === 0 && shopStore) {
    const active = shopStore.listShops({ includePending: false });
    if (shopStore.hasPersistedConfig()) {
      if (active.length > 1) {
        throw new Error('已配置多个目标店铺，请明确指定 target_shop_ids');
      }
      if (active.length === 1 && draftStep?.params.copy_mode !== 'whole_shop') {
        const onlyId = active[0]!.id;
        draftStep!.params.target_shop_id = onlyId;
        planned.target_shop_id = onlyId;
        planned.target_shop_ids = [onlyId];
        resolvedTargetsForAuth = [onlyId];
      }
    } else if (active.length === 1) {
      resolvedTargetsForAuth = [active[0]!.id];
    }
  }

  const effectivePolicy = planned.fanout_config ? planned.fanout_config.publish_policy : planned.publish_policy;
  return { planned, fullSteps, effectivePolicy, hasDoudianDraft, resolvedTargetsForAuth };
}

export function createExternalJobHandler(store: TaskStore, options: StageApiRouterOptions, publicEndpoint = false) {
  return (req: express.Request, res: express.Response) => {
    const suppliedToken = extractExternalWebhookToken({
      webhookToken: req.get('X-External-Webhook-Token') ?? req.get('X-Webhook-Token'),
      authorization: req.get('X-External-Authorization') ?? req.get('Authorization'),
    });
    const caller = authenticateExternalWebhookCaller(
      options.externalWebhookClients ?? [],
      suppliedToken,
      options.internalToken,
    );
    if (!caller) {
      return res.status(401).json({ error: '外部 Webhook 凭证无效或未配置' });
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { event_id, raw_prompt, keyword } = body;
    const prompt =
      typeof raw_prompt === 'string' && raw_prompt.trim()
        ? raw_prompt.trim()
        : typeof keyword === 'string' && keyword.trim()
          ? keyword.trim()
          : '';
    if (!prompt) {
      return res.status(400).json({ error: '缺少 raw_prompt 或 keyword' });
    }

    let cleanEventId: string | undefined;
    if (event_id !== undefined) {
      if (typeof event_id !== 'string' || !event_id.trim()) {
        return res.status(400).json({ error: 'event_id 必须是非空字符串' });
      }
      cleanEventId = event_id.trim();
    }

    if (caller.allowed_target_shop_ids) {
      try {
        const rawIds: string[] = [];
        if (body.target_shop_ids !== undefined) rawIds.push(...normalizeTargetShopIdList(body.target_shop_ids));
        if (typeof body.target_shop_id === 'string' && body.target_shop_id.trim()) rawIds.push(body.target_shop_id.trim());
        if (Array.isArray(body.pipeline)) {
          for (const step of body.pipeline) {
            const target = step && typeof step === 'object' && !Array.isArray(step)
              ? (step as { params?: { target_shop_id?: unknown } }).params?.target_shop_id
              : undefined;
            if (typeof target === 'string' && target.trim()) rawIds.push(target.trim());
          }
        }
        if (rawIds.some(id => !caller.allowed_target_shop_ids!.includes(id))) {
          return res.status(403).json({ error: '当前外部调用方未获授权操作该目标店铺' });
        }
      } catch {
        // Defer structural parameter errors to resolveRequestPlan below.
      }
    }

    let planResult: ReturnType<typeof resolveRequestPlan>;
    try {
      planResult = resolveRequestPlan(body, prompt, options.shopStore);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
    const { planned, fullSteps, effectivePolicy, hasDoudianDraft, resolvedTargetsForAuth } = planResult;

    if (caller.allowed_target_shop_ids && resolvedTargetsForAuth.length > 0 &&
        resolvedTargetsForAuth.some(id => !caller.allowed_target_shop_ids!.includes(id))) {
      return res.status(403).json({ error: '当前外部调用方未获授权操作该目标店铺' });
    }

    if (effectivePolicy === 'auto') {
      if (!caller.allow_auto_publish) {
        return res.status(403).json({ error: '当前外部调用方未获授权使用自动上架策略' });
      }
      if (!options.publishEnabled) {
        return res.status(409).json({ error: '当前环境未开启正式上架，无法创建自动上架任务' });
      }
      if (!cleanEventId) {
        return res.status(400).json({ error: '自动上架请求必须提供稳定的 event_id' });
      }
    }

    if (hasDoudianDraft && caller.allowed_target_shop_ids && resolvedTargetsForAuth.length === 0) {
      return res.status(403).json({ error: '外部调用方受限于店铺白名单，请明确指定授权的目标店铺' });
    }

    const configError = options.validateErpConfig?.(fullSteps, {
      publishPolicy: effectivePolicy,
      targetShopIds: planned.target_shop_ids.length ? planned.target_shop_ids : undefined,
    });
    if (configError) return res.status(400).json({ error: configError });

    const outcome = store.createOrDeduplicateWebhookJob({
      caller_id: caller.caller_id,
      event_id: cleanEventId,
      raw_prompt: prompt,
      pipeline: planned.pipeline,
      publish_policy: planned.publish_policy,
      target_shop_id: planned.target_shop_id,
      target_shop_ids: planned.target_shop_ids,
      fanout_config: planned.fanout_config,
    }, options.publishEnabled);
    if (outcome.status === 'conflict') {
      return res.status(409).json({ error: outcome.error });
    }
    options.wakeJobs();
    if (publicEndpoint) {
      const deduplicated = outcome.status === 'deduplicated';
      return res.status(deduplicated ? 200 : 202).json({
        ok: true,
        job_id: outcome.job.job_id,
        caller_id: caller.caller_id,
        publish_policy: outcome.job.fanout_config?.publish_policy ?? outcome.job.publish_policy,
        target_shop_ids: planned.target_shop_ids,
        pipeline: outcome.job.pipeline.map(step => step.module),
        deduplicated,
      });
    }
    if (outcome.status === 'deduplicated') {
      return res.status(200).json({ ...outcome.job, caller_id: caller.caller_id, deduplicated: true });
    }
    return res.status(201).json({ ...outcome.job, caller_id: caller.caller_id, deduplicated: false });
  };
}

export function createStageApiRouter(
  store: TaskStore,
  options: StageApiRouterOptions,
) {
  const router = express.Router();
  router.use(express.json({ limit: '5mb' }));

  /**
   * 幂等建单：支持显式 job_id 或基于 event_id 生成确定性 job_id
   */
  router.post('/jobs', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { job_id, event_id, owner_id, raw_prompt, keyword } = body;
    const prompt =
      typeof raw_prompt === 'string' && raw_prompt.trim()
        ? raw_prompt.trim()
        : typeof keyword === 'string' && keyword.trim()
          ? keyword.trim()
          : '';
    if (!prompt) {
      return res.status(400).json({ error: '缺少 raw_prompt 或 keyword' });
    }

    let resolvedJobId: string;
    if (typeof job_id === 'string' && job_id.trim()) {
      if (!isJobId(job_id)) {
        return res.status(400).json({ error: 'job_id 格式无效' });
      }
      resolvedJobId = parseJobId(job_id);
    } else if (typeof event_id === 'string' && event_id.trim()) {
      resolvedJobId = deterministicJobId(event_id.trim());
    } else {
      resolvedJobId = `job_${randomUUID()}`;
    }

    let planResult: ReturnType<typeof resolveRequestPlan>;
    try {
      planResult = resolveRequestPlan(body, prompt, options.shopStore);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
    const { planned, fullSteps, effectivePolicy } = planResult;

    const configError = options.validateErpConfig?.(fullSteps, {
      publishPolicy: effectivePolicy,
      targetShopIds: planned.target_shop_ids.length ? planned.target_shop_ids : undefined,
    });
    if (configError) return res.status(400).json({ error: configError });

    const existing = store.getJob(resolvedJobId);
    const owner = typeof owner_id === 'string' && owner_id.trim() ? owner_id.trim()
      : existing?.source === 'integration' && existing.owner_id === 'n8n' ? existing.owner_id : 'worker';
    if (existing) {
      if (
        existing.owner_id !== owner ||
        existing.raw_prompt !== prompt ||
        existing.publish_policy !== planned.publish_policy ||
        existing.target_shop_id !== planned.target_shop_id ||
        JSON.stringify(existing.fanout_config) !== JSON.stringify(planned.fanout_config) ||
        JSON.stringify(existing.pipeline) !== JSON.stringify(planned.pipeline)
      ) {
        return res.status(409).json({ error: '相同 job_id 已存在但任务参数不一致' });
      }
      if (existing.source === 'integration' && existing.status === 'pending_confirm') {
        store.enqueueOrStartJob(resolvedJobId);
        options.wakeJobs();
      }
      return res.status(200).json(store.getJob(resolvedJobId));
    }

    const input = {
      job_id: resolvedJobId,
      source: 'integration' as const,
      owner_id: owner,
      raw_prompt: prompt,
      pipeline: planned.pipeline,
      publish_policy: planned.publish_policy ?? undefined,
      target_shop_id: planned.target_shop_id,
      fanout_config: planned.fanout_config,
    };
    const created = store.createAndStartJob(input);
    options.wakeJobs();
    return res.status(201).json(created);
  });

  router.post('/external/jobs', createExternalJobHandler(store, options));

  /**
   * 读取任务全量摘要、商品明细、货源店铺与草稿批次
   */
  router.get('/jobs/:jobId', (req, res) => {
    const details = store.describeJob(req.params.jobId);
    if (!details) return res.status(404).json({ error: 'Job not found' });
    return res.json({
      ...details,
      publish_enabled: options.publishEnabled,
      pause_id: details.job.status === 'paused_captcha' ? store.currentPauseId(details.job.job_id, details.job.current_step) : undefined,
    });
  });

  /** 保存草稿审批并唤醒上架阶段。 */
  router.post('/jobs/:jobId/approve-publish', (req, res) => {
    const job = store.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const { operator, batch_ids, scopes, publish = true } = req.body ?? {};
    const parsedScopes = scopes !== undefined ? parseScopeGrantInput(scopes) : undefined;
    if (parsedScopes === null) {
      return res.status(400).json({ error: '上架授权范围格式无效' });
    }
    const actor = typeof operator === 'string' && operator.trim()
      ? operator.trim()
      : job.source === 'dashboard'
        ? ''
        : job.owner_id;
    if (publish && !options.publishEnabled) {
      return res.status(409).json({ error: '当前环境停在草稿审批，未开启正式上架' });
    }
    if (publish) {
      const configError = options.validateErpConfig?.([
        ...job.pipeline,
        { module: 'M5b_Publish', params: {} },
      ], {
        publishPolicy: job.publish_policy,
        targetShopIds: job.target_shop_id ? [job.target_shop_id] : undefined,
      });
      if (configError) return res.status(409).json({ error: configError });
    }
    const targetBatchIds = parsedScopes
      ? Array.isArray(batch_ids)
        ? batch_ids.filter((id): id is string => typeof id === 'string')
        : parsedScopes.map(scope => scope.batch_id)
      : Array.isArray(batch_ids)
        ? batch_ids.filter((id): id is string => typeof id === 'string')
        : store
            .listJobPublishBatches(job.job_id)
            .filter(batch => batch.status === 'drafted' || batch.status === 'confirmed')
            .map(batch => batch.batch_id);
    if (!store.resolveDraftApproval(job.job_id, targetBatchIds, actor, Boolean(publish), parsedScopes)) {
      return res.status(409).json({ error: '当前任务状态或批次不符合审批条件' });
    }
    options.wakeJobs();
    return res.json({
      accepted: true,
      job_id: job.job_id,
      publish: Boolean(publish),
      batch_ids: targetBatchIds,
      authorizations: store.listJobPublishAuthorizations(job.job_id),
    });
  });

  /** 内部操作恢复接口：支持按原 owner_id 恢复集成任务或子任务（验证码、失败重试、取消、对账重查）。 */
  router.post('/jobs/:jobId/action', (req, res) => {
    const job = store.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const { action, operator, step_index, pause_id, review_id, extra_minutes, batch_ids } = req.body ?? {};
    if (typeof action !== 'string' || !action.trim()) {
      return res.status(400).json({ error: '缺少 action 参数' });
    }
    const actor = typeof operator === 'string' && operator.trim()
      ? operator.trim()
      : job.source === 'dashboard'
        ? ''
        : job.owner_id;
    if (actor !== job.owner_id) {
      return res.status(403).json({ error: '操作者与任务归属不一致' });
    }
    if (['resume_captcha', 'retry_failed', 'reconcile_publish'].includes(action) &&
        !options.publishEnabled && job.current_step === job.pipeline.length) {
      return res.status(409).json({ error: '此环境停在草稿阶段，未开启正式上架。' });
    }
    if (['resume_captcha', 'retry_failed', 'reconcile_publish'].includes(action)) {
      const remaining = job.current_step < job.pipeline.length
        ? job.pipeline.slice(job.current_step)
        : [
          ...job.pipeline.filter(step => step.module === 'M5a_Draft'),
          { module: 'M5b_Publish' as const, params: {} },
        ];
      const itemResults = store.listJobPublishItemResults(job.job_id);
      const hasPendingOrRetryable = itemResults.some(item => item.status === 'pending' || (item.status === 'failed' && item.retryable));
      const targetIds = job.target_shop_id ? [job.target_shop_id] : job.fanout_config?.target_shop_ids;
      const stepsToValidate = job.fanout_config
        ? [...remaining, ...job.fanout_config.downstream_pipeline]
        : remaining;
      const configError = options.validateErpConfig?.(stepsToValidate, {
        publishPolicy: job.fanout_config?.publish_policy ?? job.publish_policy,
        targetShopIds: targetIds?.length ? targetIds : undefined,
        allowDisabledForReadOnly: action === 'reconcile_publish' && !hasPendingOrRetryable,
      });
      if (configError) return res.status(409).json({ error: configError });
    }
    const applied = store.applyJobAction(job, action, {
      ...(step_index !== undefined && { step_index: Number(step_index) }),
      ...(pause_id !== undefined && { pause_id: Number(pause_id) }),
      ...(review_id !== undefined && { review_id: Number(review_id) }),
      ...(extra_minutes !== undefined && { extra_minutes: Number(extra_minutes) }),
      ...(Array.isArray(batch_ids) && { batch_ids: batch_ids.filter((id): id is string => typeof id === 'string') }),
    }, Boolean(options.mock));
    if (!applied) {
      return res.status(409).json({ error: '任务状态已变化或当前操作不可用' });
    }
    if (action === 'cancel_job') options.cancelJob?.(job.job_id);
    options.wakeJobs();
    return res.json({ accepted: true, job: store.getJob(job.job_id) });
  });

  /** 内部人工对账接口：支持集成/子任务提交人工最终上架结论。 */
  router.post('/jobs/:jobId/reconcile-publish', (req, res) => {
    const job = store.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const { batch_id, operator, items } = req.body ?? {};
    const actor = typeof operator === 'string' && operator.trim()
      ? operator.trim()
      : job.source === 'dashboard'
        ? ''
        : job.owner_id;
    if (actor !== job.owner_id) {
      return res.status(403).json({ error: '操作者与任务归属不一致' });
    }
    if (typeof batch_id !== 'string' || !batch_id.trim() || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: '缺少 batch_id 或 items 对账清单' });
    }
    const result = store.reconcilePublishItems(
      job.job_id,
      batch_id.trim(),
      actor,
      items as PublishReconciliationDecision[],
    );
    if (!result.ok) {
      return res.status(409).json({ error: result.error });
    }
    options.wakeJobs();
    return res.json({ ok: true, finalized: result.finalized, report: result.report });
  });

  /**
   * 读取暂停阶段的现场验证码/登录拦截截图
   */
  router.get('/jobs/:jobId/pause-image/:pauseId', async (req, res, next) => {
    try {
      const job = store.getJob(req.params.jobId);
      const pauseId = Number(req.params.pauseId);
      if (
        !job ||
        job.status !== 'paused_captcha' ||
        !Number.isSafeInteger(pauseId) ||
        store.currentPauseId(job.job_id, job.current_step) !== pauseId
      ) {
        return res.sendStatus(404);
      }
      const file = store.currentPauseScreenshot(job.job_id, job.current_step, pauseId);
      const image = typeof file === 'string' && (await resolveCaptureImage(options.captureDir, file, job.job_id));
      if (!image) return res.sendStatus(404);
      return res.sendFile(image, error => {
        if (error && !res.headersSent) res.sendStatus(404);
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
