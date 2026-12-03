import { normalizeParams } from '../domain/pipeline.js';
import type { StageCallback, StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';

export type StageExecutor = (req: StageRunRequest) => Promise<StageRunResult>;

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
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor = mockStageExecutor,
  ) {}

  submitStage(req: StageRunRequest, notify = false, options?: {
    callback: StageCallback;
    onCallbackEnqueued?: () => void;
  }): Promise<StageRunResult> {
    const submittedAt = performance.now();
    const run = async (): Promise<StageRunResult> => {
      const startedAt = performance.now();
      const { stage, attempt } = this.store.startStage(req);
      const complete = (result: StageRunResult) => {
        result.summary = { ...result.summary, device_queue_ms: Math.round(startedAt - submittedAt),
          stage_ms: Math.round(performance.now() - startedAt) };
        this.store.completeStage(result, notify, attempt, options?.callback);
        options?.onCallbackEnqueued?.();
        return result;
      };
      let deadline: number | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let timedOut: StageRunResult | undefined;
      let result: StageRunResult;
      try {
        const params = stage.module === 'M5b_Publish' ? {} : normalizeParams(stage.module, stage.params);
        if (stage.module === 'M1_Discover') {
          deadline = this.store.beginDiscoveryProgress(stage.job_id, Number(params.time_limit_minutes));
          if (Date.now() >= deadline) return complete(this.store.discoveryTimeout(stage));
          // Keep the device locked until the pending operation settles, even if the job has timed out.
          timeout = setTimeout(() => {
            try {
              timedOut = complete(this.store.discoveryTimeout(stage));
            } catch (error) {
              console.error('[DeviceRunner] 保存抖音选品超时状态失败', error);
            }
          }, deadline - Date.now());
        }
        result = await this.executor({ ...stage, params });
        if (result.job_id !== stage.job_id || result.step_index !== stage.step_index || result.module !== stage.module) {
          throw new Error('执行结果与领取的阶段不一致');
        }
      } catch (err) {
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
      }
      if (timedOut) return timedOut;
      return complete(deadline !== undefined && Date.now() >= deadline ? this.store.discoveryTimeout(stage) : result);
    };

    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
