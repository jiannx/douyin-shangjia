import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { TaskStore } from '../src/store/task-store.js';

describe('DeviceRunner', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
    store.createJob({
      job_id: 'job_1',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
      raw_prompt: '男装',
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '男装' } },
        { module: 'M5a_Draft', params: { top_n: 30 } },
      ],
    });
  });

  afterEach(() => {
    store.close();
  });

  it('serializes concurrent stage submissions and posts async resumeUrl callbacks', async () => {
    const order: string[] = [];
    const callbacks: Array<{ url: string; payload: unknown }> = [];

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
          status: req.module === 'M5a_Draft' ? 'awaiting_publish_confirm' : 'done',
          summary: { ok: true },
        };
      },
      async (url, payload) => {
        callbacks.push({ url, payload });
      },
    );

    store.enqueueOrStartJob('job_1');
    const p1 = runner.submitStage({
      job_id: 'job_1',
      step_index: 0,
      module: 'M1_Discover',
      params: {},
      resume_url: 'http://localhost:5678/webhook-waiting/1',
    });
    const p2 = runner.submitStage({
      job_id: 'job_1',
      step_index: 1,
      module: 'M5a_Draft',
      params: { top_n: 30 },
      resume_url: 'http://localhost:5678/webhook-waiting/2',
    });

    await Promise.all([p1, p2]);

    expect(order).toEqual([
      'start:M1_Discover',
      'end:M1_Discover',
      'start:M5a_Draft',
      'end:M5a_Draft',
    ]);
    expect(callbacks).toHaveLength(2);
    expect(store.getJob('job_1')?.status).toBe('awaiting_publish_confirm');
  });
});
