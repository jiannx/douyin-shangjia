import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceRunner } from '../../src/runner/device-runner.js';
import { TaskStore } from '../../src/store/task-store.js';

describe('DeviceRunner', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
    store.createJob({
      job_id: 'job_1',
      source: 'integration', owner_id: 'ou_1',
      raw_prompt: '男装',
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '男装' } },
        { module: 'M2_PriceCheck', params: {} },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
  });

  it('serializes concurrent submissions on the Android lane', async () => {
    const order: string[] = [];

    const runner = new DeviceRunner(
      store,
      async (req) => {
        order.push(`start:${req.module}`);
        await new Promise((r) => setTimeout(r, 20));
        order.push(`end:${req.module}`);
        return {
          job_id: req.job_id,
          step_index: req.step_index,
          module: req.module,
          status: 'done',
          summary: { ok: true },
        };
      },
    );

    store.enqueueOrStartJob('job_1');
    const p1 = runner.submitStage({
      job_id: 'job_1',
      step_index: 0,
      module: 'M1_Discover',
      params: {},
    });
    const p2 = runner.submitStage({
      job_id: 'job_1',
      step_index: 1,
      module: 'M2_PriceCheck',
      params: {},
    });

    await Promise.all([p1, p2]);

    expect(order).toEqual([
      'start:M1_Discover',
      'end:M1_Discover',
      'start:M2_PriceCheck',
      'end:M2_PriceCheck',
    ]);
    expect(store.getJob('job_1')?.status).toBe('done');
  });

  it('starts Chrome and compute while Android is still executing', async () => {
    let resolve!: () => void;
    const gate = new Promise<void>(release => { resolve = release; });
    const executor = vi.fn(async req => {
      if (req.module === 'M1_Discover') await gate;
      return { ...req, status: 'done' as const, summary: {} };
    });
    const runner = new DeviceRunner(store, executor);
    store.enqueueOrStartJob('job_1');
    const android = store.reserveStage({ job_id: 'job_1', module: 'M1_Discover', step_index: 0 });
    const pending = runner.submitStage(android);
    try {
      for (const module of ['M3_Sourcing', 'M4_Enrich'] as const) {
        store.createAndStartJob({ job_id: module, owner_id: 'test', raw_prompt: '', pipeline: [{ module, params: {} }] });
        const result = await runner.submitStage(store.reserveStage({ job_id: module, module, step_index: 0 }));
        expect(result).toMatchObject({ status: 'done', summary: { device_queue_ms: expect.any(Number) } });
        expect(store.getJob('job_1')?.status).toBe('running');
      }
      expect(executor.mock.calls.map(([stage]) => stage.module)).toEqual(['M1_Discover', 'M3_Sourcing', 'M4_Enrich']);
    } finally {
      resolve();
      await pending;
    }
  });

  it('marks timeout while a command settles and keeps the device locked until it returns', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const executor = vi.fn(async (req) => {
      if (!executor.mock.calls[1]) await gate;
      return { ...req, status: 'done' as const, summary: {} };
    });
    const runner = new DeviceRunner(store, executor);
    store.enqueueOrStartJob('job_1');
    const first = runner.submitStage(store.currentStage(store.getJob('job_1')!)!);
    await vi.advanceTimersByTimeAsync(0);
    const progress = store.getDiscoveryProgress('job_1')!;
    expect(progress.deadline_ms - progress.started_at_ms).toBe(600_000);
    await vi.advanceTimersByTimeAsync(600_000);
    const failed = store.getJob('job_1')!;
    expect(failed).toMatchObject({ status: 'failed', current_step: 0, error_msg: '抖音选品超时' });
    const review_id = store.currentFailureId(failed);
    expect(store.applyJobAction(failed, 'retry_failed', { review_id }, false)).toBe(false);
    expect(store.applyJobAction(failed, 'extend_discovery', { review_id, extra_minutes: 1 }, false)).toBe(true);
    const second = runner.submitStage(store.currentStage(store.getJob('job_1')!)!);
    await vi.advanceTimersByTimeAsync(0);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(store.getDiscoveryProgress('job_1')).toMatchObject({
      started_at_ms: progress.started_at_ms, deadline_ms: Date.now() + 60_000,
    });
    release();
    expect(await first).toMatchObject({ status: 'failed', summary: { stop_reason: 'time_limit_reached' } });
    expect(await second).toMatchObject({ status: 'done' });
    expect(store.getJob('job_1')).toMatchObject({ status: 'running', current_step: 1 });
  });

  it('expires at the original deadline while waiting for verification', async () => {
    vi.useFakeTimers();
    const runner = new DeviceRunner(store, async req => ({
      ...req, status: 'paused_captcha', summary: { reason: 'security_verification' },
    }));
    store.enqueueOrStartJob('job_1');
    await runner.submitStage(store.currentStage(store.getJob('job_1')!)!);
    expect(store.getJob('job_1')?.status).toBe('paused_captcha');
    await vi.advanceTimersByTimeAsync(600_000);
    store.expireWaitingDiscovery(true);
    expect(store.getJob('job_1')).toMatchObject({ status: 'failed', current_step: 0, error_msg: '抖音选品超时' });
    expect(store.nextStageResult()?.result).toMatchObject({ status: 'failed', summary: { stop_reason: 'time_limit_reached' } });
  });

  it('aborts a running stage on cancelJob, preserves cancelled status, and lets queued work run after cleanup', async () => {
    let signalAborted = false;
    let releaseFirst!: () => void;
    const firstCleanup = new Promise<void>(resolve => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const executed: string[] = [];

    const runner = new DeviceRunner(store, async (req, context) => {
      executed.push(req.job_id);
      if (req.job_id === 'job_1') {
        firstStarted();
        context?.signal.addEventListener('abort', () => {
          signalAborted = true;
        }, { once: true });
        await firstCleanup;
        return { ...req, status: 'done', summary: {} };
      }
      return { ...req, status: 'done', summary: {} };
    });

    store.enqueueOrStartJob('job_1');
    const firstStage = store.reserveStage({ job_id: 'job_1', module: 'M1_Discover', step_index: 0 });
    const firstRun = runner.submitStage(firstStage);
    await started;

    store.createAndStartJob({
      job_id: 'job_2',
      owner_id: 'test',
      raw_prompt: '夹克',
      pipeline: [{ module: 'M1_Discover', params: { keyword: '夹克' } }],
    });
    expect(store.getJob('job_2')?.status).toBe('queued');

    expect(store.applyJobAction(store.getJob('job_1')!, 'cancel_job', {}, false)).toBe(true);
    runner.cancelJob('job_1');
    expect(signalAborted).toBe(true);
    expect(store.getJob('job_1')?.status).toBe('cancelled');

    const secondStage = store.reserveStage({ job_id: 'job_2', module: 'M1_Discover', step_index: 0 });
    const secondRun = runner.submitStage(secondStage);
    await Promise.resolve();
    expect(executed).toEqual(['job_1']);

    releaseFirst();
    await Promise.all([firstRun, secondRun]);
    expect(store.getJob('job_1')?.status).toBe('cancelled');
    expect(store.getJob('job_2')?.status).toBe('done');
    expect(executed).toEqual(['job_1', 'job_2']);
  });

  it('serializes ERP writes via withErpWriteSlot across shops and releases write slot immediately on captcha pause', async () => {
    const events: string[] = [];
    let releaseAWrite!: () => void;
    const aWriteStarted = new Promise<void>(resolve => { releaseAWrite = resolve; });
    let finishAWrite!: () => void;
    const aWriteHold = new Promise<void>(resolve => { finishAWrite = resolve; });

    const isolatedStore = new TaskStore(':memory:', {
      resolveShopCdpUrl: id => id === 'shop-a' ? 'http://127.0.0.1:9231' : 'http://127.0.0.1:9232',
    });
    try {
      const runner = new DeviceRunner(isolatedStore, async (req, ctx) => {
        if (req.job_id === 'job_a') {
          await ctx!.withErpWriteSlot!(async () => {
            events.push('a-write-start');
            releaseAWrite();
            await aWriteHold;
            events.push('a-write-captcha');
          });
          return { ...req, status: 'paused_captcha', summary: { reason: 'login_required' } };
        }
        await ctx!.withErpWriteSlot!(async () => {
          events.push('b-write');
        });
        return { ...req, status: 'done', summary: {} };
      });

      isolatedStore.createAndStartJob({
        job_id: 'job_a', owner_id: 'op', raw_prompt: 'a', target_shop_id: 'shop-a',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-a' } }],
      });
      isolatedStore.createAndStartJob({
        job_id: 'job_b', owner_id: 'op', raw_prompt: 'b', target_shop_id: 'shop-b',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-b' } }],
      });

      const runA = runner.submitStage(isolatedStore.currentStage(isolatedStore.getJob('job_a')!)!);
      await aWriteStarted;
      const runB = runner.submitStage(isolatedStore.currentStage(isolatedStore.getJob('job_b')!)!);
      await Promise.resolve();
      await Promise.resolve();
      // Shop B waits while Shop A holds the single ERP write slot.
      expect(events).toEqual(['a-write-start']);

      finishAWrite();
      const [resA, resB] = await Promise.all([runA, runB]);
      expect(resA.status).toBe('paused_captcha');
      expect(resB.status).toBe('done');
      expect(events).toEqual(['a-write-start', 'a-write-captcha', 'b-write']);
    } finally {
      isolatedStore.close();
    }
  });
});
