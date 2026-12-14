import { sourcingResourceKey, stageDevice } from '../domain/stage-device.js';
import { normalizeParams } from '../domain/pipeline.js';
import type { StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';

export interface StageExecutionContext {
  signal: AbortSignal;
  tryBorrowChrome: (work: () => Promise<void>) => Promise<void> | undefined;
  with1688Lock?: <T>(work: () => Promise<T>) => Promise<T>;
  withErpWriteSlot?: <T>(work: () => Promise<T>) => Promise<T>;
}

export type StageExecutor = (req: StageRunRequest, context?: StageExecutionContext) => Promise<StageRunResult>;

export const mockStageExecutor: StageExecutor = async (req) => {
  await new Promise((resolve) => setTimeout(resolve, 50));

  if (req.module === 'M5a_Draft') {
    return {
      job_id: req.job_id,
      step_index: req.step_index,
      module: req.module,
      status: 'awaiting_publish_confirm',
      summary: { mock: true },
      draft_report: {
        job_id: req.job_id,
        batch_ids: [],
        shop_count: 1,
        shop_names: ['模拟供货店铺'],
        draft_success_count: Number(req.params.top_n ?? 30),
        draft_failed_count: 0,
        price_range: '¥39 - ¥129',
        avg_margin_pct: 42,
        warnings: ['模拟报告，不含可发布的真实商品'],
      },
    };
  }

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      mock: true,
      module: req.module,
      ...(req.module === 'M4_Enrich' && {
        qualified_shop_ids: Number(req.params.min_margin) <= 0.42 ? ['mock-qualified-shop'] : [],
      }),
    },
  };
};

export class DeviceRunner {
  private readonly chains = new Map<string, Promise<void>>();
  private erpWriteChain: Promise<void> = Promise.resolve();
  private readonly activeControllers = new Map<string, Set<AbortController>>();

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor = mockStageExecutor,
  ) {}

  cancelJob(jobId: string): void {
    const controllers = this.activeControllers.get(jobId);
    if (!controllers) return;
    for (const controller of controllers) controller.abort();
  }

  abortAll(): void {
    for (const controllers of this.activeControllers.values()) {
      for (const controller of controllers) controller.abort();
    }
  }

  private trackController(jobId: string, controller: AbortController): () => void {
    let set = this.activeControllers.get(jobId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(jobId, set);
    }
    set.add(controller);
    return () => {
      set.delete(controller);
      if (set.size === 0) this.activeControllers.delete(jobId);
    };
  }

  private queue<T>(resourceKey: string, run: () => Promise<T>): Promise<T> {
    const result = (this.chains.get(resourceKey) ?? Promise.resolve()).then(run);
    const settled = result.then(() => undefined, () => undefined).finally(() => {
      if (this.chains.get(resourceKey) === settled) this.chains.delete(resourceKey);
    });
    this.chains.set(resourceKey, settled);
    return result;
  }

  private withErpWriteSlot<T>(run: () => Promise<T>): Promise<T> {
    const result = this.erpWriteChain.then(run, run);
    this.erpWriteChain = result.then(() => undefined, () => undefined);
    return result;
  }

  private tryBorrowChrome(work: () => Promise<void>): Promise<void> | undefined {
    const key = sourcingResourceKey();
    if (this.chains.has(key) || this.store.hasReservedDeviceStage('chrome', key)) return;
    return this.queue(key, work);
  }

  submitStage(req: StageRunRequest, notify = false, publishEnabled?: boolean): Promise<StageRunResult> {
    const device = stageDevice(req.module);
    const resourceKey = device ? (this.store.resourceKeyForStage(req.job_id, req.module) ?? device) : null;
    const submittedAt = performance.now();
    const lifetime = new AbortController();
    const untrack = this.trackController(req.job_id, lifetime);
    const cancelledResult = (): StageRunResult => ({
      job_id: req.job_id,
      step_index: req.step_index,
      module: req.module,
      status: 'failed',
      summary: { cancelled: true },
      error_msg: '任务已手动终止。',
    });
    const isCancelled = () => this.store.getJob(req.job_id)?.status === 'cancelled';

    const run = async (): Promise<StageRunResult> => {
      const startedAt = performance.now();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (lifetime.signal.aborted || isCancelled()) return cancelledResult();
        const { stage, attempt } = this.store.startStage(req);
        const complete = (result: StageRunResult) => {
          result.summary = { ...result.summary, device_queue_ms: device ? Math.round(startedAt - submittedAt) : 0,
            stage_ms: Math.round(performance.now() - startedAt) };
          this.store.completeStage(result, notify, attempt, publishEnabled);
          return result;
        };
        let deadline: number | undefined;
        let timedOut: StageRunResult | undefined;
        let result: StageRunResult;
        try {
          const params = stage.module === 'M5b_Publish' ? {} : normalizeParams(stage.module, stage.params);
          if (stage.module === 'M1_Discover') {
            deadline = this.store.beginDiscoveryProgress(stage.job_id, Number(params.time_limit_minutes));
            if (Date.now() >= deadline) return complete(this.store.discoveryTimeout(stage));
            // Keep the device locked until the pending operation settles, even if the job has timed out.
            timeout = setTimeout(() => {
              lifetime.abort();
              if (isCancelled()) return;
              try {
                timedOut = complete(this.store.discoveryTimeout(stage));
              } catch (error) {
                console.error('[DeviceRunner] 保存抖音选品超时状态失败', error);
              }
            }, deadline - Date.now());
          }
          result = await this.executor({ ...stage, params }, {
            signal: lifetime.signal,
            tryBorrowChrome: work => this.tryBorrowChrome(work),
            with1688Lock: work => {
              const key = sourcingResourceKey();
              return resourceKey === key ? work() : this.queue(key, work);
            },
            withErpWriteSlot: work => this.withErpWriteSlot(work),
          });
          if (result.job_id !== stage.job_id || result.step_index !== stage.step_index || result.module !== stage.module) {
            throw new Error('执行结果与领取的阶段不一致');
          }
        } catch (err) {
          if (isCancelled()) return cancelledResult();
          const errorMsg = err instanceof Error ? err.message : String(err);
          result = {
            job_id: req.job_id,
            step_index: req.step_index,
            module: req.module,
            status: 'failed',
            summary: {},
            error_msg: errorMsg,
          };
        } finally {
          clearTimeout(timeout);
          lifetime.abort();
        }
        if (timedOut) return timedOut;
        if (isCancelled()) return cancelledResult();
        return complete(deadline !== undefined && Date.now() >= deadline ? this.store.discoveryTimeout(stage) : result);
      } finally {
        clearTimeout(timeout);
        lifetime.abort();
        untrack();
      }
    };

    if (!resourceKey) return run();
    return this.queue(resourceKey, run);
  }
}
