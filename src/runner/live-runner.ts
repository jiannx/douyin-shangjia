import path from 'node:path';
import { FixtureMobileAdapter } from '../adapters/fixture-mobile-adapter.js';
import type { MobileAutomationAdapter } from './stage-adapters.js';
import { MidsceneWebAdapter } from '../adapters/midscene-web-adapter.js';
import type { ShopChromeManager } from '../adapters/shop-chrome-manager.js';
import { openRapidOcr } from '../adapters/rapid-ocr.js';
import { createVisionHttpClient } from '../adapters/vision-http.js';
import type { TargetShopConfig, TargetShopStore } from '../domain/target-shops.js';
import type { TaskStore } from '../store/task-store.js';
import { DeviceRunner } from './device-runner.js';
import { createPipelineStageExecutor } from './real-stage-executor.js';

export async function createLiveRunner(store: TaskStore, options: {
  mode?: 'web-live' | 'live';
  fixtureManifestPath?: string;
  acceptance?: boolean;
  publishEnabled?: boolean;
  captureDir?: string;
  shopStore?: TargetShopStore;
  chromeManager?: ShopChromeManager;
} = {}) {
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const ocrPython = process.env.DOUYIN_OCR_PYTHON?.trim();
  const mobile: MobileAutomationAdapter = options.mode === 'web-live'
    ? new FixtureMobileAdapter(captureDir, options.fixtureManifestPath)
    : new (await import('../adapters/midscene-android-adapter.js')).MidsceneAndroidAdapter(
        captureDir, process.env.ANDROID_DEVICE_ID?.trim() || undefined, options.acceptance,
        ocrPython ? () => openRapidOcr(ocrPython) : undefined,
        createVisionHttpClient(),
      );
  const web = new MidsceneWebAdapter(captureDir, {
    verifyTestShop: options.acceptance,
    recordEvidence: options.acceptance,
    captureDiagnostics: true,
    shopStore: options.shopStore,
    chromeManager: options.chromeManager,
  });
  const execute = createPipelineStageExecutor({ store, mobile, web, publishEnabled: options.publishEnabled });
  const runner = new DeviceRunner(store, async (stage, context) => {
    // Enforce the draft-only setting even for approved work recovered from SQLite.
    if (options.publishEnabled === false && stage.module === 'M5b_Publish') {
      return { ...stage, status: 'awaiting_reconciliation', summary: {},
        error_msg: '此验收环境停在草稿阶段。启用测试店铺发布后可继续核对。' };
    }
    return execute(stage, context);
  });
  return {
    runner,
    checkBrowserAuth: () => web.checkBrowserAuth(),
    openBrowserLogin: (site: import('../domain/browser-auth.js').BrowserAuthSite, jobId?: string, shopId?: string) =>
      web.openBrowserLogin(site, jobId, shopId),
    syncShopIdentity: (shop: TargetShopConfig) => web.syncShopIdentity(shop),
    openSourcingBrowser: (jobId: string) => web.openSourcingBrowser(jobId),
    disconnect: async () => {
      await Promise.allSettled([web.disconnect(), mobile.close?.()]);
    },
  };
}
