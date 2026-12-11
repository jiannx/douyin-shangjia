import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceRunner } from '../../src/runner/device-runner.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { SourcingPrefetcher } from '../../src/runner/sourcing-prefetch.js';
import { CaptchaDetectedError, type MobileAutomationAdapter, type WebAutomationAdapter } from '../../src/runner/stage-adapters.js';
import { TaskStore } from '../../src/store/task-store.js';

let store: TaskStore;
const jobId = 'prefetch';

beforeEach(() => {
  store = new TaskStore(':memory:');
  store.createJob({ job_id: jobId, owner_id: 'test', raw_prompt: '', pipeline: [
    { module: 'M1_Discover', params: { limit: 3 } },
    { module: 'M3_Sourcing', params: {} },
    { module: 'M4_Enrich', params: {} },
  ] });
  store.enqueueOrStartJob(jobId);
});

afterEach(() => {
  store.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

function item(index: number) {
  return { title: `上衣${index}`, price: 30, sales: 20, image_path: `/${index}.png` };
}

function harness(discoverDouyinItems: MobileAutomationAdapter['discoverDouyinItems'],
  search1688ByImage: WebAutomationAdapter['search1688ByImage'], sourcingPrefetchEnabled = true,
  search1688ByImagesBatch?: WebAutomationAdapter['search1688ByImagesBatch']) {
  const search = vi.fn(search1688ByImage);
  const execute = createPipelineStageExecutor({
    store, sourcingPrefetchEnabled,
    mobile: { discoverDouyinItems, searchPddByImage: vi.fn() },
    web: { search1688ByImage: search, search1688ByImagesBatch, draftTopProducts: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch: vi.fn() },
  });
  const runner = new DeviceRunner(store, execute);
  return { search, runner, run: () => runner.submitStage(store.currentStage(store.getJob(jobId)!)!) };
}

it('resumes a paused item individually before sending the remaining M3 tail to batch search', async () => {
  for (let index = 1; index <= 4; index += 1) store.insertCandidateItem({
    job_id: jobId, item_id: `resume_item_${index}`, douyin_title: `item ${index}`,
    image_path: `/item/${index}.png`, douyin_price: 30, douyin_sales: 20,
  });
  const single = vi.fn(async (_input: Parameters<WebAutomationAdapter['search1688ByImage']>[0]) => []);
  const batch = vi.fn(async (input: Parameters<NonNullable<WebAutomationAdapter['search1688ByImagesBatch']>>[0]) => {
    const output = new Map();
    for (const item of input.items) {
      output.set(item.itemId, []);
      await input.onItemResult?.(item.itemId, []);
    }
    return output;
  });
  const takeOver = vi.spyOn(SourcingPrefetcher.prototype, 'takeOver').mockResolvedValue('resume_item_2');
  const executor = createPipelineStageExecutor({ store,
    mobile: { discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn() },
    web: { search1688ByImage: single, search1688ByImagesBatch: batch,
      draftTopProducts: vi.fn(), verifyPublished: vi.fn(), publishDraftBatch: vi.fn() },
  });
  expect(await executor({ job_id: jobId, step_index: 1, module: 'M3_Sourcing', params: {} })).toMatchObject({ status: 'done' });
  expect(takeOver).toHaveBeenCalledOnce();
  expect(single).toHaveBeenCalledOnce();
  expect(single.mock.calls[0][0].itemId).toBe('resume_item_2');
  expect(batch).toHaveBeenCalledOnce();
  expect(batch.mock.calls[0][0].items.map(item => item.itemId)).toEqual(['resume_item_1', 'resume_item_3', 'resume_item_4']);
});

it('starts Chrome after the first SQLite checkpoint while Android discovers later items', async () => {
  const started = gate();
  const firstResult = gate();
  const { runner, search } = harness(async ({ onItem }) => {
    onItem?.(item(1));
    await started.ready;
    expect(store.getJob(jobId)).toMatchObject({ current_step: 0, status: 'running' });
    expect(store.listJobItems(jobId)).toHaveLength(1);
    expect(store['db'].prepare('SELECT count(*) AS n FROM stage_executions').get()).toMatchObject({ n: 1 });
    onItem?.(item(2));
    onItem?.(item(3));
    return [];
  }, async ({ itemId }) => {
    if (itemId.endsWith('_1')) {
      started.release();
      await firstResult.ready;
    }
    return [];
  });
  const m1 = store.prepareAtomicStage(jobId, 'M1_Discover', undefined, { stepIndex: 0 });
  const discovery = runner.submitStage(m1);
  await started.ready;
  expect(store.listJobItems(jobId)[0].sourcing_status).toBe('pending');
  firstResult.release();
  expect(await discovery).toMatchObject({ status: 'done' });
  expect(search).toHaveBeenCalledTimes(1);
  expect(store.getJob(jobId)?.current_step).toBe(0);
  const advance = { ...m1, execution_id: m1.execution_id!, action: 'continue' } as const;
  expect(store.commitJobTransition(jobId, advance)?.current_step).toBe(1);
  expect(store.commitJobTransition(jobId, advance)?.current_step).toBe(1);
  const m3 = store.prepareAtomicStage(jobId, 'M3_Sourcing', undefined, { stepIndex: 1 });
  expect(await runner.submitStage(m3)).toMatchObject({ status: 'done', summary: { prefetched_count: 1, tail_count: 2 } });
  expect(store.getJob(jobId)?.current_step).toBe(1);
  expect(store['db'].prepare('SELECT count(*) AS n FROM stage_executions').get()).toMatchObject({ n: 2 });
  expect(store.commitJobTransition(jobId, { ...m3, execution_id: m3.execution_id!, action: 'continue' })?.current_step).toBe(2);
  expect(search).toHaveBeenCalledTimes(3);
});

it.each(['failed', 'timeout'] as const)('drains in-flight Chrome work without a late write after M1 %s', async mode => {
  vi.useFakeTimers();
  const started = gate();
  const finishDiscovery = gate();
  const finishSearch = gate();
  const { run, search } = harness(async ({ onItem }) => {
    onItem?.(item(1));
    await started.ready;
    onItem?.(item(2));
    await finishDiscovery.ready;
    throw new Error('discovery stopped');
  }, async () => {
    started.release();
    await finishSearch.ready;
    return [];
  });
  const discovery = run();
  await started.ready;
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(600_000);
  finishDiscovery.release();
  await vi.advanceTimersByTimeAsync(0);
  finishSearch.release();
  expect(await discovery).toMatchObject({ status: 'failed' });
  expect(store.getJob(jobId)).toMatchObject({ current_step: 0 });
  expect(store.listJobItems(jobId).map(row => row.sourcing_status)).toEqual(['pending', 'pending']);
  expect(search).toHaveBeenCalledTimes(1);
});

it('does not borrow Chrome when M1 finds zero candidates', async () => {
  const { run, search } = harness(async () => [], async () => []);
  expect(await run()).toMatchObject({ summary: { discovered_count: 0 } });
  expect(search).not.toHaveBeenCalled();
  expect(store.getJob(jobId)?.current_step).toBeLessThan(2);
});

it('keeps a prefetch captcha out of M1 and hands it to formal M3 before it retries', async () => {
  const challenge = gate();
  let solved = false;
  const { run, search } = harness(async ({ onItem }) => {
    onItem?.(item(1));
    await vi.waitFor(() => expect(store.listJobItems(jobId)[0]?.sourcing_status).toBe('no_supplier'));
    onItem?.(item(2));
    await challenge.ready;
    onItem?.(item(3));
    return [];
  }, async ({ itemId }) => {
    if (itemId.endsWith('_2') && !solved) {
      challenge.release();
      throw new CaptchaDetectedError('M3_Sourcing', '/captcha.png');
    }
    return [];
  });
  expect(await run()).toMatchObject({ status: 'done' });
  expect(search).toHaveBeenCalledTimes(2);
  expect(await run()).toMatchObject({ status: 'paused_captcha', screenshot_path: '/captcha.png',
    summary: { prefetched_count: 1, tail_count: 0 } });
  expect(search).toHaveBeenCalledTimes(2);
  solved = true;
  const job = store.getJob(jobId)!;
  expect(store.applyJobAction(job, 'resume_captcha', { step_index: 1, pause_id: store.currentPauseId(jobId, 1) }, false)).toBe(true);
  expect(await run()).toMatchObject({ status: 'done', summary: { prefetched_count: 1, tail_count: 2 } });
  expect(search.mock.calls.map(([input]) => input.itemId)).toEqual(
    ['prefetch_item_1', 'prefetch_item_2', 'prefetch_item_2', 'prefetch_item_3']);
});

it('leaves Chrome to a different job paused on captcha', async () => {
  store.createJob({ job_id: 'paused', owner_id: 'test', raw_prompt: '',
    pipeline: [{ module: 'M3_Sourcing', params: {} }] });
  store.updateJobStatus('paused', 'paused_captcha');
  const { run, search } = harness(async ({ onItem }) => {
    for (let index = 1; index <= 3; index += 1) onItem?.(item(index));
    await new Promise(resolve => setTimeout(resolve, 120));
    return [];
  }, async () => []);
  expect(await run()).toMatchObject({ status: 'done' });
  expect(search).not.toHaveBeenCalled();
});

it('can disable prefetch while keeping formal sourcing', async () => {
  const { run, search } = harness(async ({ onItem }) => {
    for (let index = 1; index <= 3; index += 1) onItem?.(item(index));
    await Promise.resolve();
    return [];
  }, async () => [], false);
  expect(await run()).toMatchObject({ status: 'done' });
  expect(search).not.toHaveBeenCalled();
  expect(await run()).toMatchObject({ status: 'done', summary: { prefetched_count: 0, tail_count: 3 } });
});
