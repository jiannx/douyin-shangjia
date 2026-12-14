import type { ErpConfigValidator } from '../domain/erp-config.js';
import type { TaskStore } from '../store/task-store.js';
import type { DeviceRunner } from './device-runner.js';

export function createJobOrchestrator(store: TaskStore, runner: DeviceRunner, options: {
  publishEnabled: boolean;
  validateErpConfig?: ErpConfigValidator;
}) {
  const { publishEnabled, validateErpConfig } = options;
  const active = new Set<string>();
  let scheduled = false;
  let stopped = true;

  function wake(): void {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (stopped) return;
      try {
        recover();
      } catch (error) {
        console.error('[JobOrchestrator] 恢复任务失败', error);
      }
    });
  }

  function recover(): void {
    store.expireWaitingDiscovery(false);
    store.enqueueDueCopyChecks();
    for (const { job_id, module, step_index } of store.listRecoverableStages(publishEnabled)) {
      if (active.has(job_id)) continue;
      try {
        if (store.recoverStageTransition(job_id, step_index, module, publishEnabled)) {
          wake();
          continue;
        }
        if (module === 'M5b_Publish') {
          if (!publishEnabled) continue;
          const job = store.getJob(job_id)!;
          const activeBatches = store.listJobPublishBatches(job_id).filter(b => b.status !== 'cancelled');
          const itemResults = store.listJobPublishItemResults(job_id);
          const hasPendingOrRetryable = activeBatches.some(batch => {
            if (batch.status === 'confirmed') return true;
            const batchItems = itemResults.filter(i => i.batch_id === batch.batch_id);
            return batchItems.some(i => i.status === 'pending' || (i.status === 'failed' && i.retryable));
          });
          const error = validateErpConfig?.([...job.pipeline, { module, params: {} }], {
            publishPolicy: job.publish_policy,
            targetShopIds: job.target_shop_id ? [job.target_shop_id] : undefined,
            allowDisabledForReadOnly: !hasPendingOrRetryable,
          });
          if (error) throw new Error(error);
        }
        const stage = store.reserveStage({ job_id, module, step_index }, publishEnabled);
        if (stage.saved_result || stage.blocked_by_device || stage.claimed) continue;
        active.add(job_id);
        void runner.submitStage(stage, false, publishEnabled).then(() => {
          active.delete(job_id);
          wake();
        }, error => {
          active.delete(job_id);
          if (stage.execution_id !== undefined) {
            try { store.releaseExecutionClaim(stage.execution_id); } catch { /* ignore release error */ }
          }
          console.error(`[JobOrchestrator] ${job_id} ${module} 执行失败`, error);
          wake();
        });
      } catch (error) {
        console.error(`[JobOrchestrator] ${job_id} ${module} 派发失败`, error);
      }
    }
  }

  return {
    wake,
    cancelJob(jobId: string) {
      runner.cancelJob(jobId);
      wake();
    },
    start() {
      stopped = false;
      const timer = setInterval(wake, 2_000);
      timer.unref();
      wake();
      return () => {
        stopped = true;
        clearInterval(timer);
        runner.abortAll();
      };
    },
  };
}
