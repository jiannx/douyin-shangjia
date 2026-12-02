import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import { createAgyOpenAiBridge } from './adapters/agy-openai-bridge.js';
import { DeviceRunner, mockStageExecutor } from './runner/device-runner.js';
import { createLiveRunner } from './runner/live-runner.js';
import { TaskStore } from './store/task-store.js';
import { normalizePipeline } from './domain/pipeline.js';
import { createWorkerLoop } from './runner/worker-loop.js';
import { matchesInternalToken, requireInternalToken } from './internal-token.js';
import { createDashboard } from './dashboard/router.js';
import { resolveCaptureImage } from './store/capture-image.js';
import type { IntegrationJobStatus } from './types.js';

const PORT = Number(process.env.WORKER_PORT ?? 3100);
const DB_PATH = process.env.DB_PATH ?? './data/shangjia.db';
const EXECUTION_MODE = process.env.EXECUTION_MODE === 'live' ? 'live' : 'mock';

interface WorkerOptions {
  token?: string;
  mock?: boolean;
  runScheduler?: boolean;
  publishEnabled?: boolean;
  dashboardEnabled?: boolean;
  captureDir?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  agyBridgeEnabled?: boolean;
  agyBridgeToken?: string;
  agyBin?: string;
  agyDefaultModel?: string;
}

export function createApp(store: TaskStore, runner: DeviceRunner, options: WorkerOptions = {}) {
  const app = express();
  const token = Buffer.from(options.token ?? process.env.INTERNAL_API_TOKEN ?? '');
  const mock = options.mock ?? EXECUTION_MODE === 'mock';
  const publishEnabled = options.publishEnabled ?? true;
  const dashboardEnabled = options.dashboardEnabled ?? process.env.DASHBOARD_ENABLED !== 'false';
  const agyBridgeEnabled = options.agyBridgeEnabled ?? process.env.AGY_BRIDGE_ENABLED !== 'false';
  const agyBridgeToken = options.agyBridgeToken ?? process.env.AGY_BRIDGE_TOKEN ?? options.token ?? process.env.INTERNAL_API_TOKEN ?? '';
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const { pump, start } = createWorkerLoop(store, runner);
  if (options.runScheduler) app.locals.stopWorker = start();

  app.get('/health', (_req, res) => res.json({
    ok: true,
    mode: mock ? 'mock' : 'live',
    dashboard: dashboardEnabled,
  }));
  if (dashboardEnabled) {
    app.get('/', (_req, res) => res.redirect(302, '/dashboard'));
    app.use('/dashboard', createDashboard(store, {
      pump,
      mock,
      publishEnabled,
      captureDir: options.captureDir,
      openSourcingBrowser: options.openSourcingBrowser,
    }));
  }
  if (agyBridgeEnabled && agyBridgeToken) {
    const agyBridge = createAgyOpenAiBridge({
      token: agyBridgeToken,
      agyBin: options.agyBin ?? process.env.AGY_BIN,
      defaultModel: options.agyDefaultModel ?? process.env.AGY_MODEL_NAME,
    });
    app.use('/agy/v1', agyBridge.router);
    app.locals.stopAgyBridge = () => agyBridge.close();
  }
  app.use('/internal', (req, res, next) => {
    if (!matchesInternalToken(token, req.get('X-Worker-Token'))) return res.sendStatus(401);
    next();
  });
  app.use(express.json({ limit: '5mb' }));

  app.get('/internal/jobs/:jobId', (req, res) => {
    const details = store.describeJob(req.params.jobId);
    if (!details) return res.status(404).json({ error: 'Job not found' });
    return res.json(details);
  });

  app.post('/internal/jobs/:jobId/reconcile-draft', (req, res) => {
    const { shop_id, source_ids, draft_ids, target_shop_id, items } = req.body ?? {};
    const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) &&
      ids.every(id => typeof id === 'string' && id.trim()) && new Set(ids).size === ids.length;
    if (typeof shop_id !== 'string') return res.sendStatus(400);
    if (target_shop_id !== undefined || items !== undefined) {
      if (typeof target_shop_id !== 'string' || !Array.isArray(items)) return res.sendStatus(400);
      if (!store.reconcileMatchedDraftReceipt(req.params.jobId, shop_id, target_shop_id, items)) return res.sendStatus(409);
    } else {
      if (!validIds(source_ids) || !validIds(draft_ids)) return res.sendStatus(400);
      if (!store.reconcileDraftReceipt(req.params.jobId, shop_id, source_ids, draft_ids)) return res.sendStatus(409);
    }
    pump();
    return res.sendStatus(202);
  });

  app.post('/internal/integration/jobs', (req, res) => {
    const { job_id, owner_id, raw_prompt, pipeline } = req.body ?? {};
    if (typeof job_id !== 'string' || !/^job_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(job_id) ||
        typeof owner_id !== 'string' || !owner_id.trim() || typeof raw_prompt !== 'string' || !raw_prompt.trim()) {
      return res.status(400).json({ error: '任务标识、发起人或说明无效' });
    }
    let plan;
    try {
      plan = normalizePipeline(pipeline);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
    const existing = store.getJob(job_id);
    if (existing) {
      if (existing.source !== 'integration' || existing.owner_id !== owner_id || existing.raw_prompt !== raw_prompt ||
          JSON.stringify(existing.pipeline) !== JSON.stringify(plan)) return res.sendStatus(409);
      return res.json(existing);
    }
    return res.status(201).json(store.createJob({ job_id, source: 'integration', owner_id, raw_prompt, pipeline: plan }));
  });

  app.get('/internal/integration/jobs/:id', (req, res) => {
    const job = store.getJob(req.params.id);
    if (job?.source !== 'integration') return res.sendStatus(404);
    const status: IntegrationJobStatus = {
      job, publish_enabled: publishEnabled, pause_id: store.currentPauseId(job.job_id, job.current_step),
      failure_id: store.currentFailureId(job), latest_log_id: store.latestLogId(job.job_id),
      discovery_summary: store.latestDiscoverySummary(job.job_id),
    };
    return res.json(status);
  });

  app.post('/internal/integration/jobs/:id/action', (req, res) => {
    const job = store.getJob(req.params.id);
    if (job?.source !== 'integration') return res.sendStatus(404);
    const { action, owner_id, ...args } = req.body ?? {};
    if (job.owner_id !== owner_id) return res.sendStatus(403);
    if (!publishEnabled && action === 'confirm_publish') return res.status(409).json({ error: '当前环境停在草稿审批' });
    if (!store.applyJobAction(job, action, args, mock)) {
      return res.status(409).json({ error: '操作与当前任务状态不符' });
    }
    pump();
    return res.json({ accepted: true });
  });

  app.get('/internal/integration/jobs/:id/pause-image/:pauseId', async (req, res, next) => {
    try {
      const job = store.getJob(req.params.id);
      const pauseId = Number(req.params.pauseId);
      if (job?.source !== 'integration' || job.status !== 'paused_captcha') return res.sendStatus(404);
      const file = store.currentPauseScreenshot(job.job_id, job.current_step, pauseId);
      const image = typeof file === 'string' && await resolveCaptureImage(captureDir, file, job.job_id);
      if (!image) return res.sendStatus(404);
      return res.sendFile(image, error => { if (error && !res.headersSent) res.sendStatus(404); });
    } catch (error) {
      next(error);
    }
  });

  app.get('/internal/integration/notifications', (req, res) => {
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return res.sendStatus(400);
    const notice = store.nextStageResult(after);
    if (!notice) return res.sendStatus(204);
    // File locations stay local to the Worker.
    if ('screenshot_path' in notice.result) delete notice.result.screenshot_path;
    return res.json(notice);
  });

  app.delete('/internal/integration/notifications/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(400);
    store.acknowledgeStageResult(id);
    return res.sendStatus(204);
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dashboardEnabled = process.env.DASHBOARD_ENABLED !== 'false';
  if (process.env.INTERNAL_API_TOKEN) requireInternalToken();
  const store = TaskStore.openWorker(DB_PATH, EXECUTION_MODE);
  const acceptance = process.env.ACCEPTANCE_STACK === 'true';
  const publishEnabled = EXECUTION_MODE === 'mock' || !acceptance || process.env.ACCEPTANCE_PUBLISH === 'true';
  const live = EXECUTION_MODE === 'live'
    ? createLiveRunner(store, {
        acceptance, publishEnabled,
      })
    : undefined;
  const runner = live?.runner ?? new DeviceRunner(store, mockStageExecutor);
  const app = createApp(store, runner, { runScheduler: true, publishEnabled, openSourcingBrowser: live?.openSourcingBrowser });
  const server = app.listen(PORT, () => {
    console.log(
      `[douyin-shangjia] Worker listening on port ${PORT} (mode=${EXECUTION_MODE}, dashboard=${dashboardEnabled ? '/dashboard' : 'off'})`,
    );
  });
  const shutdown = () => {
    app.locals.stopAgyBridge?.();
    app.locals.stopWorker?.();
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
