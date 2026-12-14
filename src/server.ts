import { config } from 'dotenv';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { createAgyOpenAiBridge } from './adapters/agy-openai-bridge.js';
import { createExternalJobHandler, createStageApiRouter } from './api/stage-routes.js';
import { createDashboard } from './dashboard/router.js';
import {
  authenticateExternalWebhookCaller,
  extractExternalWebhookToken,
  parseExternalWebhookClients,
  type ExternalWebhookClient,
} from './domain/webhook-auth.js';
import { parseExecutionMode, type ExecutionMode } from './domain/execution-mode.js';
import type { ErpConfigValidator, ErpConfigValidationOptions } from './domain/erp-config.js';
import { validateErpConfigForSteps } from './domain/erp-config.js';
import { TargetShopStore, type SyncedShopIdentity, type TargetShopConfig } from './domain/target-shops.js';
import { ShopChromeManager } from './adapters/shop-chrome-manager.js';
import type { BrowserAuthSite, BrowserAuthStatus } from './domain/browser-auth.js';
import { matchesInternalToken, requireInternalToken } from './internal-token.js';
import { DeviceRunner, mockStageExecutor } from './runner/device-runner.js';
import { createLiveRunner } from './runner/live-runner.js';
import { createJobOrchestrator } from './runner/job-orchestrator.js';
import { TaskStore, WorkerDatabaseInUseError } from './store/task-store.js';

config({ path: process.env.DOTENV_CONFIG_PATH || '.env', override: false });

const PORT = Number(process.env.WORKER_PORT ?? 3100);
const DB_PATH = process.env.DB_PATH ?? './data/shangjia.db';
function isAcceptanceRun() {
  return process.env.TEST_STACK === 'true' || process.env.ACCEPTANCE_STACK === 'true';
}

function canPublish(mode: ExecutionMode) {
  return mode === 'mock' || !isAcceptanceRun() ||
    process.env.TEST_PUBLISH === 'true' || process.env.ACCEPTANCE_PUBLISH === 'true';
}

interface WorkerOptions {
  token?: string;
  mock?: boolean;
  executionMode?: ExecutionMode;
  runScheduler?: boolean;
  publishEnabled?: boolean;
  dashboardEnabled?: boolean;
  captureDir?: string;
  openSourcingBrowser?: (jobId: string) => Promise<void>;
  checkBrowserAuth?: () => Promise<BrowserAuthStatus>;
  openBrowserLogin?: (site: BrowserAuthSite, jobId?: string, shopId?: string) => Promise<void>;
  syncShopIdentity?: (shop: TargetShopConfig) => Promise<SyncedShopIdentity>;
  shopStore?: TargetShopStore;
  chromeManager?: ShopChromeManager;
  agyBridgeEnabled?: boolean;
  agyBridgeToken?: string;
  agyBin?: string;
  agyDefaultModel?: string;
  startupId?: string;
  externalWebhookClients?: ExternalWebhookClient[];
  verifyTestShop?: boolean;
}

export function createApp(store: TaskStore, runner: DeviceRunner, options: WorkerOptions = {}) {
  const app = express();
  const rawToken = options.token ?? process.env.INTERNAL_API_TOKEN ?? '';
  const token = Buffer.from(rawToken);
  const externalWebhookClients = options.externalWebhookClients ??
    parseExternalWebhookClients(process.env.EXTERNAL_WEBHOOK_CLIENTS_JSON, rawToken);
  const executionMode = options.mock !== undefined ? (options.mock ? 'mock' : 'live')
    : options.executionMode ?? parseExecutionMode(process.env.EXECUTION_MODE);
  const mock = executionMode === 'mock';
  const publishEnabled = options.publishEnabled ?? canPublish(executionMode);
  const shopStore = options.shopStore ?? (
    store.dbPath && store.dbPath !== ':memory:'
      ? new TargetShopStore({ dataDir: path.dirname(path.resolve(store.dbPath)) })
      : process.env.SHOPS_CONFIG_PATH?.trim()
        ? new TargetShopStore({ configPath: process.env.SHOPS_CONFIG_PATH.trim() })
        : new TargetShopStore({ configPath: '', envFallback: true })
  );
  store.setShopCdpResolver(id => shopStore.getShop(id)?.chrome_cdp_url);
  store.setShopPermissionChecker((id, policy) => {
    if (!shopStore.hasPersistedConfig() && !shopStore.getShop(id)) return { ok: true };
    return shopStore.canWriteToShop(id, policy, publishEnabled);
  });
  const validateErpConfig: ErpConfigValidator = (steps, validationOptions?: ErpConfigValidationOptions) => mock ? undefined :
    validateErpConfigForSteps(steps, process.env, {
      shopStore,
      ...validationOptions,
      verifyTestShop: options.verifyTestShop ?? isAcceptanceRun(),
    });
  const dashboardEnabled = options.dashboardEnabled ?? process.env.DASHBOARD_ENABLED !== 'false';
  const agyBridgeEnabled = options.agyBridgeEnabled ?? process.env.AGY_BRIDGE_ENABLED !== 'false';
  const agyBridgeToken = options.agyBridgeToken ?? process.env.AGY_BRIDGE_TOKEN ?? options.token ?? process.env.INTERNAL_API_TOKEN ?? '';
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const orchestrator = createJobOrchestrator(store, runner, { publishEnabled, validateErpConfig });
  if (options.runScheduler !== false) app.locals.stopWorker = orchestrator.start();

  app.get('/health', (_req, res) => res.json({
    ok: true,
    mode: executionMode,
    job_orchestrator: 'worker',
    dashboard: dashboardEnabled,
    ...(options.startupId && { startup_id: options.startupId }),
  }));
  if (dashboardEnabled) {
    app.get('/', (_req, res) => res.redirect(302, '/dashboard'));
    app.use('/dashboard', createDashboard(store, {
      mock,
      executionMode,
      publishEnabled,
      captureDir: options.captureDir,
      openSourcingBrowser: options.openSourcingBrowser,
      checkBrowserAuth: options.checkBrowserAuth,
      openBrowserLogin: options.openBrowserLogin,
      syncShopIdentity: options.syncShopIdentity,
      shopStore,
      chromeManager: options.chromeManager,
      validateErpConfig,
      wakeJobs: orchestrator.wake,
      cancelJob: orchestrator.cancelJob,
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
  const stageApiOptions = {
    captureDir,
    mock,
    publishEnabled,
    wakeJobs: orchestrator.wake,
    cancelJob: orchestrator.cancelJob,
    externalWebhookClients,
    internalToken: rawToken,
    validateErpConfig,
    shopStore,
  };
  app.use('/api', createStageApiRouter(store, stageApiOptions));
  app.post(['/webhooks/start-pipeline', '/webhook/external/start-pipeline'], express.json({ limit: '5mb' }),
    createExternalJobHandler(store, stageApiOptions, true));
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
    const ownerId = `webhook:${caller.caller_id}`;
    return res.status(200).json({
      ...details,
      child_jobs: details.child_jobs.filter(child => child.job.owner_id === ownerId),
      effective_publish_policy: details.job.fanout_config?.publish_policy ?? details.job.publish_policy,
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
    orchestrator.wake();
    return res.sendStatus(202);
  });

  return app;
}

async function startServer() {
  const dashboardEnabled = process.env.DASHBOARD_ENABLED !== 'false';
  if (process.env.INTERNAL_API_TOKEN) requireInternalToken();
  const executionMode = parseExecutionMode(process.env.EXECUTION_MODE, isAcceptanceRun() ? 'mock' : 'live');
  const shopStore = new TargetShopStore({ dataDir: path.dirname(path.resolve(DB_PATH)) });
  const chromeManager = new ShopChromeManager();
  const store = TaskStore.openWorker(DB_PATH, executionMode, {
    legacyDefaultTargetShopId: shopStore.getDefaultLegacyTargetShopId(),
  });
  const publishEnabled = canPublish(executionMode);
  const live = executionMode === 'mock' ? undefined : await createLiveRunner(store, {
    mode: executionMode, acceptance: isAcceptanceRun(), publishEnabled, shopStore, chromeManager,
  });
  const runner = live?.runner ?? new DeviceRunner(store, mockStageExecutor);
  const app = createApp(store, runner, {
    executionMode,
    publishEnabled,
    startupId: process.env.WORKER_START_ID,
    shopStore,
    chromeManager,
    openSourcingBrowser: live?.openSourcingBrowser,
    checkBrowserAuth: live?.checkBrowserAuth,
    openBrowserLogin: live?.openBrowserLogin,
    syncShopIdentity: live?.syncShopIdentity,
  });
  const server = app.listen(PORT, () => {
    console.log(
      `[douyin-shangjia] Worker listening on port ${PORT} (mode=${executionMode}, dashboard=${dashboardEnabled ? '/dashboard' : 'off'})`,
    );
  });
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    const forceCode = signal === 'SIGINT' ? 130 : 143;
    if (shuttingDown) {
      process.exit(forceCode);
    }
    shuttingDown = true;
    const forceTimer = setTimeout(() => {
      process.exit(forceCode);
    }, 5_000);
    app.locals.stopAgyBridge?.();
    app.locals.stopWorker?.();
    const wait = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
    });
    const closeServer = new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    void (async () => {
      try {
        await Promise.race([closeServer, wait(1_500)]);
        if (live) await Promise.race([live.disconnect().catch(() => undefined), wait(2_500)]);
        await Promise.race([chromeManager.stopAll().catch(() => undefined), wait(2_000)]);
      } finally {
        try {
          store.close();
        } catch {
          // Ignore close errors if database is already closing.
        }
        clearTimeout(forceTimer);
        process.exit(0);
      }
    })();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  const parentPid = Number(process.env.WORKER_PARENT_PID);
  if (Number.isInteger(parentPid) && parentPid > 1) {
    const parentWatch = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          clearInterval(parentWatch);
          shutdown('SIGTERM');
        }
      }
    }, 1_000);
    parentWatch.unref();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await startServer().catch(error => {
    if (!(error instanceof WorkerDatabaseInUseError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  });
}
