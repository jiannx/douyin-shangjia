import { normalizeParams } from '../domain/pipeline.js';
import type { StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';

export type StageExecutor = (req: StageRunRequest) => Promise<StageRunResult>;
export type CallbackPoster = (url: string, payload: unknown) => Promise<void>;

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
    summary: { mock: true, module: req.module },
  };
};

export const postStageResult: CallbackPoster = async (url, payload) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Token': process.env.INTERNAL_API_TOKEN ?? '' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Stage callback failed (${res.status})`);
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
};

/**
 * 深模块：封装单台真机串行锁、阶段执行与异步 resumeUrl 回调
 */
export class DeviceRunner {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor = mockStageExecutor,
    private readonly postCallback: CallbackPoster = postStageResult,
  ) {}

  /**
   * 异步提交一个阶段任务：严格串行排队执行，跑完后回调 n8n resumeUrl
   */
  submitStage(req: StageRunRequest, notify = false): Promise<StageRunResult> {
    const run = async (): Promise<StageRunResult> => {
      const { stage, attempt } = this.store.startStage(req);
      let result: StageRunResult;
      try {
        const params = stage.module === 'M5b_Publish' ? {} : normalizeParams(stage.module, stage.params);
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
      }

      this.store.completeStage(result, notify, attempt);
      return result;
    };

    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next.then(async (result) => {
      if (req.resume_url) await this.postCallback(req.resume_url, result);
      return result;
    });
  }
}
