import path from 'node:path';
import { MidsceneAndroidAdapter } from '../adapters/midscene-android-adapter.js';
import { MidsceneWebAdapter } from '../adapters/midscene-web-adapter.js';
import type { FeishuImageUploader } from '../feishu/image-uploader.js';
import type { TaskStore } from '../store/task-store.js';
import { DeviceRunner } from './device-runner.js';
import { createPipelineStageExecutor } from './real-stage-executor.js';

export function createLiveRunner(store: TaskStore, options: {
  acceptance?: boolean;
  publishEnabled?: boolean;
  captureDir?: string;
  uploadCaptchaImage?: FeishuImageUploader;
} = {}) {
  const captureDir = path.resolve(options.captureDir ?? process.env.CAPTURE_DIR ?? 'data/captures');
  const mobile = new MidsceneAndroidAdapter(captureDir, process.env.ANDROID_DEVICE_ID?.trim() || undefined, options.acceptance);
  const web = new MidsceneWebAdapter(captureDir, { verifyTestShop: options.acceptance, recordEvidence: options.acceptance });
  const execute = createPipelineStageExecutor({ store, mobile, web, uploadCaptchaImage: options.uploadCaptchaImage });
  const runner = new DeviceRunner(store, async stage => {
    // Enforce the draft-only setting even for approved work recovered from SQLite.
    if (options.publishEnabled === false && stage.module === 'M5b_Publish') {
      return { ...stage, status: 'awaiting_reconciliation', summary: {},
        error_msg: '此验收环境停在草稿阶段。启用测试店铺发布后可继续核对。' };
    }
    return execute(stage);
  });
  return {
    runner,
    disconnect: async () => {
      await Promise.allSettled([web.disconnect(), mobile.releaseMobileSession()]);
    },
  };
}
