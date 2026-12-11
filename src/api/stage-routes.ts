import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { isJobId, parseJobId } from '../domain/ids.js';
import { normalizePipeline } from '../domain/pipeline.js';
import { parseScopeGrantInput } from '../domain/publish-authorization.js';
import { resolvePublishPolicy, type PublishPolicy } from '../domain/publish-policy.js';
import {
  authenticateExternalWebhookCaller,
  extractExternalWebhookToken,
  type ExternalWebhookClient,
} from '../domain/webhook-auth.js';
import { stageDevice, stageDeviceLabel } from '../domain/stage-device.js';
import type { DeviceRunner } from '../runner/device-runner.js';
import { resolveCaptureImage } from '../store/capture-image.js';
import type { TaskStore } from '../store/task-store.js';
import type { ErpConfigValidator } from '../domain/erp-config.js';
import type { JobTransition, PipelineStep, StageName, StageRunResult } from '../types.js';

const VALID_STAGES = new Set<StageName>([
  'M1_Discover',
  'M2_PriceCheck',
  'M3_Sourcing',
  'M4_Enrich',
  'M5a_Draft',
  'M5b_Publish',
]);
const TRANSITION_ACTIONS = new Set<JobTransition['action']>([
  'continue', 'done', 'paused_captcha', 'awaiting_reconciliation', 'awaiting_publish_confirm', 'failed',
]);

export interface StageApiRouterOptions {
  captureDir: string;
  publishEnabled: boolean;
  onCallbackEnqueued?: () => void;
  externalWebhookClients?: readonly ExternalWebhookClient[];
  internalToken?: string;
  validateErpConfig?: ErpConfigValidator;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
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

function sanitizeStageResult(result: StageRunResult) {
  const { screenshot_path: _localPath, ...rest } = result;
  return {
    ...rest,
    ...(result.status === 'paused_captcha' && { device: result.device ?? stageDevice(result.module) }),
    ...(result.status === 'paused_captcha' && result.pause_id !== undefined
      ? { pause_image_path: `/api/jobs/${encodeURIComponent(result.job_id)}/pause-image/${result.pause_id}` }
      : {}),
  };
}

export function createStageApiRouter(
  store: TaskStore,
  runner: DeviceRunner,
  options: StageApiRouterOptions,
) {
  const router = express.Router();
  const activeExecutions = new Map<number, Promise<StageRunResult>>();
  router.use(express.json({ limit: '5mb' }));

  /**
   * 幂等建单：支持显式 job_id 或基于 event_id 生成确定性 job_id
   */
  router.post('/jobs', (req, res) => {
    const { job_id, event_id, owner_id, raw_prompt, keyword, pipeline, publish_policy } = req.body ?? {};
    const owner = typeof owner_id === 'string' && owner_id.trim() ? owner_id.trim() : 'n8n';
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

    let plan: PipelineStep[];
    let policy: PublishPolicy | null;
    try {
      const rawPipeline =
        pipeline !== undefined
          ? pipeline
          : defaultFullPipeline(typeof keyword === 'string' && keyword.trim() ? keyword.trim() : prompt);
      plan = normalizePipeline(rawPipeline);
      policy = resolvePublishPolicy(plan, publish_policy);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }

    const configError = options.validateErpConfig?.(plan, { publishPolicy: policy });
    if (configError) return res.status(400).json({ error: configError });

    const existing = store.getJob(resolvedJobId);
    if (existing) {
      if (
        existing.owner_id !== owner ||
        existing.raw_prompt !== prompt ||
        existing.publish_policy !== policy ||
        JSON.stringify(existing.pipeline) !== JSON.stringify(plan)
      ) {
        return res.status(409).json({ error: '相同 job_id 已存在但任务参数不一致' });
      }
      return res.status(200).json(existing);
    }

    const created = store.createJob({
      job_id: resolvedJobId,
      source: 'integration',
      owner_id: owner,
      raw_prompt: prompt,
      pipeline: plan,
      publish_policy: policy ?? undefined,
    });
    return res.status(201).json(created);
  });

  /**
   * 外部 Webhook 建单：使用独立外部凭证识别调用方，强校验自动上架权限、环境开关与 (caller_id, event_id) 去重
   */
  router.post('/external/jobs', (req, res) => {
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

    const { event_id, raw_prompt, keyword, pipeline, publish_policy, target_shop_id } = req.body ?? {};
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

    let topTarget: string | undefined;
    if (target_shop_id !== undefined && target_shop_id !== null) {
      if (typeof target_shop_id !== 'string' || !target_shop_id.trim()) {
        return res.status(400).json({ error: 'target_shop_id 必须是非空字符串' });
      }
      topTarget = target_shop_id.trim();
    }

    let plan: PipelineStep[];
    let policy: PublishPolicy | null;
    try {
      const rawPipeline =
        pipeline !== undefined
          ? pipeline
          : defaultFullPipeline(typeof keyword === 'string' && keyword.trim() ? keyword.trim() : prompt);
      plan = normalizePipeline(rawPipeline);
      policy = resolvePublishPolicy(plan, publish_policy);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }

    const draftStep = plan.find(step => step.module === 'M5a_Draft');
    const stepTarget = typeof draftStep?.params.target_shop_id === 'string' ? draftStep.params.target_shop_id : undefined;
    if (topTarget !== undefined) {
      if (!draftStep) {
        return res.status(400).json({ error: '指定 target_shop_id 需要先选择草稿阶段' });
      }
      if (stepTarget && stepTarget !== topTarget) {
        return res.status(400).json({ error: 'target_shop_id 与草稿阶段参数不一致' });
      }
      draftStep.params.target_shop_id = topTarget;
    }

    const effectiveTargetShopId = topTarget ?? stepTarget ?? null;
    if (
      effectiveTargetShopId &&
      caller.allowed_target_shop_ids &&
      !caller.allowed_target_shop_ids.includes(effectiveTargetShopId)
    ) {
      return res.status(403).json({ error: '当前外部调用方未获授权操作该目标店铺' });
    }

    if (policy === 'auto') {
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

    const configError = options.validateErpConfig?.(plan, { publishPolicy: policy });
    if (configError) return res.status(400).json({ error: configError });

    const outcome = store.createOrDeduplicateWebhookJob({
      caller_id: caller.caller_id,
      event_id: cleanEventId,
      raw_prompt: prompt,
      pipeline: plan,
      publish_policy: policy,
      target_shop_id: effectiveTargetShopId,
    });
    if (outcome.status === 'conflict') {
      return res.status(409).json({ error: outcome.error });
    }
    if (outcome.status === 'deduplicated') {
      return res.status(200).json({ ...outcome.job, caller_id: caller.caller_id, deduplicated: true });
    }
    return res.status(201).json({ ...outcome.job, caller_id: caller.caller_id, deduplicated: false });
  });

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

  router.get('/stage-recovery', (_req, res) => {
    return res.json({ stages: store.listRecoverableStages(options.publishEnabled) });
  });

  router.post('/jobs/:jobId/transition', (req, res) => {
    const { step_index, module, execution_id, action, reason } = req.body ?? {};
    if (!Number.isSafeInteger(step_index) || step_index < 0 || !VALID_STAGES.has(module) ||
        !Number.isSafeInteger(execution_id) || execution_id < 1 || !TRANSITION_ACTIONS.has(action) ||
        (reason !== undefined && (typeof reason !== 'string' || !reason.trim()))) {
      return res.status(400).json({ error: '任务流转请求无效' });
    }
    if (!store.getJob(req.params.jobId)) return res.status(404).json({ error: 'Job not found' });
    const job = store.commitJobTransition(
      req.params.jobId,
      { step_index, module, execution_id, action, reason },
      { publishEnabled: options.publishEnabled },
    );
    if (!job) return res.status(409).json({ error: '流转与当前任务阶段、执行记录或结果不符' });
    return res.json({ job, action });
  });

  /**
   * 审批草稿批次（支持 n8n M5b 上架流先审批再调用 /api/stages/M5b_Publish）
   */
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
      ], { publishPolicy: job.publish_policy });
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
    return res.json({
      accepted: true,
      job_id: job.job_id,
      publish: Boolean(publish),
      batch_ids: targetBatchIds,
      authorizations: store.listJobPublishAuthorizations(job.job_id),
    });
  });

  /**
   * 原子阶段执行接口：由 n8n 主编排流或 M5b 流按阶段调用
   * - sync=true: 同步等待阶段执行完毕并返回 200（适合快速阶段或本地调试）
   * - sync=false（默认）: 立即返回 202 Accepted，后台经 DeviceRunner 串行锁执行完毕后回调 resume_url
   */
  router.post('/stages/:module', async (req, res, next) => {
    const moduleName = req.params.module as StageName;
    if (!VALID_STAGES.has(moduleName)) {
      return res.status(400).json({ error: `不支持的阶段模块: ${req.params.module}` });
    }
    const { job_id, params, resume_url, sync = false, orchestrated = false, step_index } = req.body ?? {};
    if (typeof job_id !== 'string' || !job_id.trim()) {
      return res.status(400).json({ error: '缺少 job_id' });
    }
    if (resume_url !== undefined && !isHttpUrl(resume_url)) {
      return res.status(400).json({ error: 'resume_url 必须是合法的 http/https URL' });
    }
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      return res.status(400).json({ error: 'params 必须是对象' });
    }
    if (typeof orchestrated !== 'boolean' ||
        (step_index !== undefined && (!orchestrated || !Number.isSafeInteger(step_index) || step_index < 0))) {
      return res.status(400).json({ error: '阶段调度参数无效' });
    }
    if (moduleName === 'M5b_Publish' && !options.publishEnabled) {
      return res.status(409).json({ error: '当前环境未开启正式上架' });
    }

    const job = store.getJob(job_id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (moduleName === 'M5b_Publish') {
      const configError = options.validateErpConfig?.([
        ...job.pipeline,
        { module: 'M5b_Publish', params: {} },
      ], { publishPolicy: job.publish_policy });
      if (configError) return res.status(409).json({ error: configError });
    }

    let stageReq;
    try {
      stageReq = store.prepareAtomicStage(
        job_id,
        moduleName,
        params as Record<string, unknown> | undefined,
        orchestrated ? { stepIndex: step_index, callbackUrl: resume_url } : undefined,
        options.publishEnabled,
      );
    } catch (error) {
      return res.status(409).json({ error: (error as Error).message });
    }

    const resultPayload = (result: StageRunResult) => ({
      ...sanitizeStageResult(result),
      ...(stageReq.execution_id !== undefined && {
        execution_id: stageReq.execution_id,
        has_next_stage: stageReq.step_index + 1 < job.pipeline.length,
        ...(moduleName === 'M5a_Draft' && {
          ...(job.publish_policy && { publish_policy: job.publish_policy }),
          publish_after_review: job.publish_policy === 'manual_review',
          publish_enabled: options.publishEnabled,
        }),
      }),
    });
    if (stageReq.saved_result) return res.json(resultPayload(stageReq.saved_result));
    if (stageReq.blocked_by_device) {
      if (sync) {
        return res.status(409).json({
          error: `${stageDeviceLabel(stageReq.blocked_by_device)}当前不可用，等待设备队列继续`,
          blocked_by_device: stageReq.blocked_by_device,
        });
      }
      return res.status(202).json({
        accepted: true,
        queued: true,
        job_id,
        step_index: stageReq.step_index,
        module: moduleName,
        callback_configured: false,
        blocked_by_device: stageReq.blocked_by_device,
      });
    }

    const executionId = stageReq.execution_id;
    const callbackUrl = orchestrated ? stageReq.callback_url : resume_url;

    let execution = executionId === undefined ? undefined : activeExecutions.get(executionId);
    if (!execution && !stageReq.claimed) {
      execution = runner.submitStage(stageReq, false, callbackUrl ? {
        callback: { url: callbackUrl, payload: resultPayload },
        onCallbackEnqueued: options.onCallbackEnqueued,
      } : undefined);
      if (executionId !== undefined) {
        activeExecutions.set(executionId, execution);
        const forget = () => activeExecutions.delete(executionId);
        void execution.then(forget, forget);
      }
      if (!sync) void execution.catch(error => console.error('[StageApi]', error));
    }
    if (sync && execution) {
      try {
        return res.json(resultPayload(await execution));
      } catch (error) {
        return next(error);
      }
    }

    return res.status(202).json({
      accepted: true,
      job_id,
      step_index: stageReq.step_index,
      module: moduleName,
      callback_configured: Boolean(resume_url && resume_url === callbackUrl && execution),
      ...(executionId !== undefined && { execution_id: executionId }),
    });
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
