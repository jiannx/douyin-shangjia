import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { isJobId, parseJobId } from '../domain/ids.js';
import { normalizePipeline } from '../domain/pipeline.js';
import type { DeviceRunner } from '../runner/device-runner.js';
import { resolveCaptureImage } from '../store/capture-image.js';
import type { TaskStore } from '../store/task-store.js';
import type { PipelineStep, StageName, StageRunResult } from '../types.js';

const VALID_STAGES = new Set<StageName>([
  'M1_Discover',
  'M2_PriceCheck',
  'M3_Sourcing',
  'M4_Enrich',
  'M5a_Draft',
  'M5b_Publish',
]);

export interface StageApiRouterOptions {
  captureDir: string;
  publishEnabled: boolean;
  onCallbackEnqueued?: () => void;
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
  router.use(express.json({ limit: '5mb' }));

  /**
   * 幂等建单：支持显式 job_id 或基于 event_id 生成确定性 job_id
   */
  router.post('/jobs', (req, res) => {
    const { job_id, event_id, owner_id, raw_prompt, keyword, pipeline } = req.body ?? {};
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
    try {
      const rawPipeline =
        pipeline !== undefined
          ? pipeline
          : defaultFullPipeline(typeof keyword === 'string' && keyword.trim() ? keyword.trim() : prompt);
      plan = normalizePipeline(rawPipeline);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }

    const existing = store.getJob(resolvedJobId);
    if (existing) {
      if (
        existing.owner_id !== owner ||
        existing.raw_prompt !== prompt ||
        JSON.stringify(existing.pipeline) !== JSON.stringify(plan)
      ) {
        return res.status(409).json({ error: '相同 job_id 已存在但任务参数不一致' });
      }
      return res.status(200).json(existing);
    }

    const jobSource = req.body?.source === 'dashboard' ? 'dashboard' : 'integration';
    const created = store.createJob({
      job_id: resolvedJobId,
      source: jobSource,
      owner_id: owner,
      raw_prompt: prompt,
      pipeline: plan,
    });
    return res.status(201).json(created);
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
      pause_id: store.currentPauseId(details.job.job_id, details.job.current_step),
    });
  });

  /**
   * 审批草稿批次（支持 n8n M5b 上架流先审批再调用 /api/stages/M5b_Publish）
   */
  router.post('/jobs/:jobId/approve-publish', (req, res) => {
    const job = store.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const { operator, batch_ids, publish = true } = req.body ?? {};
    const actor = typeof operator === 'string' && operator.trim() ? operator.trim() : job.owner_id;
    if (publish && !options.publishEnabled) {
      return res.status(409).json({ error: '当前环境停在草稿审批，未开启正式上架' });
    }
    const targetBatchIds = Array.isArray(batch_ids)
      ? batch_ids.filter((id): id is string => typeof id === 'string')
      : store
          .listJobPublishBatches(job.job_id)
          .filter(batch => batch.status === 'drafted')
          .map(batch => batch.batch_id);
    if (!store.resolveDraftApproval(job.job_id, targetBatchIds, actor, Boolean(publish))) {
      return res.status(409).json({ error: '当前任务状态或批次不符合审批条件' });
    }
    return res.json({
      accepted: true,
      job_id: job.job_id,
      publish: Boolean(publish),
      batch_ids: targetBatchIds,
    });
  });

  /**
   * 原子阶段执行接口：由 n8n 主编排流或 M5b 流按阶段调用
   * - sync=true: 同步等待阶段执行完毕并返回 200（适合快速阶段或本地调试）
   * - sync=false（默认）: 立即返回 202 Accepted，后台经 DeviceRunner 串行锁执行完毕后回调 resume_url
   */
  router.post('/stages/:module', async (req, res) => {
    const moduleName = req.params.module as StageName;
    if (!VALID_STAGES.has(moduleName)) {
      return res.status(400).json({ error: `不支持的阶段模块: ${req.params.module}` });
    }
    const { job_id, params, resume_url, sync = false } = req.body ?? {};
    if (typeof job_id !== 'string' || !job_id.trim()) {
      return res.status(400).json({ error: '缺少 job_id' });
    }
    if (resume_url !== undefined && !isHttpUrl(resume_url)) {
      return res.status(400).json({ error: 'resume_url 必须是合法的 http/https URL' });
    }
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      return res.status(400).json({ error: 'params 必须是对象' });
    }
    if (moduleName === 'M5b_Publish' && !options.publishEnabled) {
      return res.status(409).json({ error: '当前环境未开启正式上架' });
    }

    const job = store.getJob(job_id);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    let stageReq;
    try {
      stageReq = store.prepareAtomicStage(
        job_id,
        moduleName,
        params as Record<string, unknown> | undefined,
      );
    } catch (error) {
      return res.status(409).json({ error: (error as Error).message });
    }

    if (sync) {
      const result = await runner.submitStage(stageReq, false);
      const payload = sanitizeStageResult(result);
      if (resume_url) {
        store.enqueueCallback(job_id, moduleName, resume_url, payload);
        options.onCallbackEnqueued?.();
      }
      return res.status(200).json(payload);
    }

    void runner
      .submitStage(stageReq, false)
      .then(result => {
        if (resume_url) {
          store.enqueueCallback(job_id, moduleName, resume_url, sanitizeStageResult(result));
          options.onCallbackEnqueued?.();
        }
      })
      .catch(error => {
        console.error('[StageApi]', error);
        if (resume_url) {
          store.enqueueCallback(job_id, moduleName, resume_url, {
            job_id,
            step_index: stageReq.step_index,
            module: moduleName,
            status: 'failed',
            summary: {},
            error_msg: error instanceof Error ? error.message : String(error),
          });
          options.onCallbackEnqueued?.();
        }
      });

    return res.status(202).json({
      accepted: true,
      job_id,
      step_index: stageReq.step_index,
      module: moduleName,
      callback_configured: Boolean(resume_url),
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
