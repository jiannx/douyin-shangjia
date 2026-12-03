import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import { createAgyOpenAiBridge } from './adapters/agy-openai-bridge.js';
import { createCallbackDispatcher, type CallbackDispatcherOptions } from './api/callback-dispatcher.js';
import { createStageApiRouter } from './api/stage-routes.js';
import { createDashboard, type DashboardN8nOptions } from './dashboard/router.js';
import {
  authenticateExternalWebhookCaller,
  extractExternalWebhookToken,
  parseExternalWebhookClients,
  type ExternalWebhookClient,
} from './domain/webhook-auth.js';
import { matchesInternalToken, requireInternalToken } from './internal-token.js';
import { DeviceRunner, mockStageExecutor } from './runner/device-runner.js';
import { createLiveRunner } from './runner/live-runner.js';
import { TaskStore } from './store/task-store.js';

const PORT = Number(process.env.WORKER_PORT ?? 3100);
const DB_PATH = process.env.DB_PATH ?? './data/shangjia.db';
const EXECUTION_MODE = process.env.EXECUTION_MODE === 'live' ? 'live' : 'mock';

interface WorkerOptions {
  token?: string;
  mock?: boolean;
  runScheduler?: boolean;
  n8nWebhookBaseUrl?: string;
  n8nTrigger?: DashboardN8nOptions['trigger'];
  publishEnabled?: boolean;
  dashboardEnabled?: boolean;
  captureDir?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  agyBridgeEnabled?: boolean;
  agyBridgeToken?: string;
  agyBin?: string;
  agyDefaultModel?: string;
  callbackSend?: CallbackDispatcherOptions['send'];
  externalWebhookClients?: ExternalWebhookClient[];
}

export function createApp(store: TaskStore, runner: DeviceRunner, options: WorkerOptions = {}) {
  const app = express();
  const rawToken = options.token ?? process.env.INTERNAL_API_TOKEN ?? '';
  const token = Buffer.from(rawToken);
  const externalWebhookClients = options.externalWebhookClients ??
    parseExternalWebhookClients(process.env.EXTERNAL_WEBHOOK_CLIENTS_JSON, rawToken);
  const mock = options.mock ?? EXECUTION_MODE === 'mock';
  const publishEnabled = options.publishEnabled ?? true;
  store.releaseInterruptedPublishExecutions();
  const dashboardEnabled = options.dashboardEnabled ?? process.env.DASHBOARD_ENABLED !== 'false';
  const agyBridgeEnabled = options.agyBridgeEnabled ?? process.env.AGY_BRIDGE_ENABLED !== 'false';
  const agyBridgeToken = options.agyBridgeToken ?? process.env.AGY_BRIDGE_TOKEN ?? options.token ?? process.env.INTERNAL_API_TOKEN ?? '';
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const callbackDispatcher = createCallbackDispatcher(store, {
    token: rawToken || undefined,
    send: options.callbackSend,
  });
  app.locals.flushCallbacks = () => callbackDispatcher.flush();
  if (options.runScheduler) {
    app.locals.stopWorker = callbackDispatcher.start();
  }

  app.get('/health', (_req, res) => res.json({
    ok: true,
    mode: mock ? 'mock' : 'live',
    dashboard: dashboardEnabled,
  }));
  if (dashboardEnabled) {
    const n8nWebhookBaseUrl = options.n8nWebhookBaseUrl ?? process.env.N8N_WEBHOOK_BASE_URL ?? 'http://localhost:5678/webhook';
    app.get('/', (_req, res) => res.redirect(302, '/dashboard'));
    app.use('/dashboard', createDashboard(store, {
      mock,
      publishEnabled,
      captureDir: options.captureDir,
      openSourcingBrowser: options.openSourcingBrowser,
      n8n: { webhookBaseUrl: n8nWebhookBaseUrl, token: rawToken, trigger: options.n8nTrigger },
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
  app.use('/api', (req, res, next) => {
    if (!matchesInternalToken(token, req.get('X-Worker-Token'))) return res.sendStatus(401);
    next();
  });
  app.use('/api', createStageApiRouter(store, runner, {
    captureDir,
    publishEnabled,
    onCallbackEnqueued: () => { void callbackDispatcher.flush(); },
    externalWebhookClients,
    internalToken: rawToken,
  }));
  app.get('/webhooks/jobs/:jobId', (req, res) => {
    const supplied = extractExternalWebhookToken({
      webhookToken: req.get('X-Webhook-Token'),
      authorization: req.get('Authorization'),
    });
    const caller = authenticateExternalWebhookCaller(externalWebhookClients, supplied, rawToken);
    if (!caller) {
      return res.status(401).json({ error: '外部 Webhook 凭证无效或未配置' });
    }
    const details = store.describeJob(req.params.jobId);
    if (!details || details.job.owner_id !== `webhook:${caller.caller_id}`) {
      return res.status(404).json({ error: 'Job not found' });
    }
    return res.status(200).json({
      ...details,
      caller_id: caller.caller_id,
      publish_enabled: publishEnabled,
    });
  });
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
    return res.sendStatus(202);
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
  const app = createApp(store, runner, {
    runScheduler: true,
    publishEnabled,
    openSourcingBrowser: live?.openSourcingBrowser,
  });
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
