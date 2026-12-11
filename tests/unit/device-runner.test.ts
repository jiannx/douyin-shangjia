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
    const android = store.prepareAtomicStage('job_1', 'M1_Discover');
    const pending = runner.submitStage(android);
    try {
      for (const module of ['M3_Sourcing', 'M4_Enrich'] as const) {
        store.createJob({ job_id: module, owner_id: 'test', raw_prompt: '', pipeline: [{ module, params: {} }] });
        const result = await runner.submitStage(store.prepareAtomicStage(module, module));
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
});
