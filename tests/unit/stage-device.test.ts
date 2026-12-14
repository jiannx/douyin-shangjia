import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageDevice, stageDeviceLabel, stageResourceKey } from '../../src/domain/stage-device.js';
import { TaskStore } from '../../src/store/task-store.js';

describe('Stage device mapping and device-scoped captcha pause', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('maps pipeline modules to their execution devices', () => {
    expect(stageDevice('M1_Discover')).toBe('android');
    expect(stageDevice('M2_PriceCheck')).toBe('android');
    expect(stageDevice('M3_Sourcing')).toBe('chrome');
    expect(stageDevice('M5a_Draft')).toBe('chrome');
    expect(stageDevice('M5b_Publish')).toBe('chrome');
    expect(stageDevice('M4_Enrich')).toBeNull();
    expect(stageDeviceLabel('android')).toBe('Android 真机');
    expect(stageDeviceLabel('chrome')).toBe('Chrome 浏览器');
  });

  it('keeps same-device work queued during a captcha pause while allowing ready work on the other device', () => {
    store.createJob({
      job_id: 'job_android_paused',
      source: 'integration',
      owner_id: 'n8n',
      raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: {} }],
    });
    store.enqueueOrStartJob('job_android_paused');
    const { attempt } = store.startStage({ job_id: 'job_android_paused', step_index: 0, module: 'M1_Discover', params: {} });
    store.completeStage({
      job_id: 'job_android_paused',
      step_index: 0,
      module: 'M1_Discover',
      status: 'paused_captcha',
      summary: { message: '需要滑块验证', reason: 'security_verification' },
    }, false, attempt);

    store.createJob({
      job_id: 'job_android_waiting',
      source: 'integration',
      owner_id: 'n8n',
      raw_prompt: '夹克',
      pipeline: [{ module: 'M1_Discover', params: {} }],
    });
    store.createJob({
      job_id: 'job_chrome_ready',
      source: 'integration',
      owner_id: 'n8n',
      raw_prompt: '寻源',
      pipeline: [{ module: 'M1_Discover', params: {} }, { module: 'M3_Sourcing', params: {} }],
    });
    store.updateJobStatus('job_chrome_ready', 'pending_confirm', { current_step: 1 });

    expect(store.enqueueOrStartJob('job_android_waiting')).toBe('queued');
    store.updateJobStatus('job_android_waiting', 'running');
    expect(() => store.startStage({
      job_id: 'job_android_waiting', step_index: 0, module: 'M1_Discover', params: {},
    })).toThrow('设备处于验证码暂停');
    store.updateJobStatus('job_android_waiting', 'queued');
    expect(store.enqueueOrStartJob('job_chrome_ready')).toBe('running');
    expect(store.dequeueNextJob()).toBeNull();

    // When Chrome becomes paused too, queued Chrome work waits for Chrome pause to clear.
    const chromeAttempt = store.startStage({ job_id: 'job_chrome_ready', step_index: 1, module: 'M3_Sourcing', params: {} }).attempt;
    store.completeStage({
      job_id: 'job_chrome_ready',
      step_index: 1,
      module: 'M3_Sourcing',
      status: 'paused_captcha',
      summary: { message: '1688 需要验证', reason: 'login_required' },
    }, false, chromeAttempt);
    expect(store.dequeueNextJob()).toBeNull();

    const pauseId = store.currentPauseId('job_android_paused', 0)!;
    expect(store.applyJobAction(store.getJob('job_android_paused')!, 'resume_captcha', { step_index: 0, pause_id: pauseId }, true)).toBe(true);
    const resumedAttempt = store.startStage({ job_id: 'job_android_paused', step_index: 0, module: 'M1_Discover', params: {} }).attempt;
    store.completeStage({
      job_id: 'job_android_paused',
      step_index: 0,
      module: 'M1_Discover',
      status: 'done',
      summary: {},
    }, false, resumedAttempt);

    const dequeued = store.dequeueNextJob();
    expect(dequeued?.job_id).toBe('job_android_waiting');
  });

  it('isolates Chrome captcha pauses per target shop CDP while protecting shared 1688 dependency', () => {
    const cdpByShop = new Map([
      ['shop-a', 'http://127.0.0.1:9225'],
      ['shop-b', 'http://127.0.0.1:9226'],
    ]);
    const isolatedStore = new TaskStore(':memory:', {
      resolveShopCdpUrl: id => cdpByShop.get(id),
    });
    try {
      expect(stageResourceKey('M5a_Draft', { shopCdpUrl: 'http://localhost:9225' })).toBe('chrome:cdp:http://127.0.0.1:9225');

      isolatedStore.createAndStartJob({
        job_id: 'job_shop_a_paused',
        owner_id: 'op',
        raw_prompt: '夹克',
        target_shop_id: 'shop-a',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-a' } }],
      });
      const sA = isolatedStore.startStage({ job_id: 'job_shop_a_paused', step_index: 0, module: 'M5a_Draft', params: {} });
      isolatedStore.completeStage({
        job_id: 'job_shop_a_paused',
        step_index: 0,
        module: 'M5a_Draft',
        status: 'paused_captcha',
        summary: { reason: 'login_required' },
      }, false, sA.attempt);

      // Shop B on port 9226 must start immediately without being blocked by Shop A's Chrome pause!
      expect(isolatedStore.createAndStartJob({
        job_id: 'job_shop_b_ready',
        owner_id: 'op',
        raw_prompt: '夹克',
        target_shop_id: 'shop-b',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-b' } }],
      }).status).toBe('running');

      // Another job on Shop A must remain queued.
      expect(isolatedStore.createAndStartJob({
        job_id: 'job_shop_a_queued',
        owner_id: 'op',
        raw_prompt: '夹克',
        target_shop_id: 'shop-a',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-a' } }],
      }).status).toBe('queued');
    } finally {
      isolatedStore.close();
    }
  });
});
