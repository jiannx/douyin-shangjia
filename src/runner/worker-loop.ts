import type { JobRecord, WorkerNotification } from '../types.js';
import type { TaskStore } from '../store/task-store.js';
import type { DeviceRunner } from './device-runner.js';

export function createWorkerLoop(store: TaskStore, runner: DeviceRunner,
  deliverResult: (notice: WorkerNotification) => Promise<void>, relayEvent: (event: unknown) => Promise<void>) {
  const activeJobs = new Set<string>();
  let deliveringResults = false;
  let relayingEvent = false;
  async function flushStageResults() {
    if (deliveringResults) return;
    deliveringResults = true;
    try {
      let notification = store.nextStageResult();
      while (notification) {
        try {
          await deliverResult(notification.result);
          store.acknowledgeStageResult(notification.id);
        } catch (error) {
          console.error('[StageResult] 阶段结果已保留，将重试转发', notification.id, error);
        }
        notification = store.nextStageResult(notification.id);
      }
    } catch (error) {
      console.error('[StageResult] 读取待转发阶段结果失败', error);
    } finally {
      deliveringResults = false;
    }
  }
  function dispatch(job: JobRecord, stepIndex?: number): boolean {
    const stage = store.currentStage(job);
    if (!stage || (stepIndex !== undefined && stage.step_index !== stepIndex)) return false;
    if (!activeJobs.has(job.job_id)) {
      activeJobs.add(job.job_id);
      void runner.submitStage(stage, true).then(() => {
        activeJobs.delete(job.job_id);
        pump();
      }).catch(error => {
        activeJobs.delete(job.job_id);
        console.error('[DeviceRunner]', error);
      });
    }
    return true;
  }

  function pump() {
    const job = store.getRunningJob() ?? store.dequeueNextJob();
    if (job) dispatch(job);
    void flushStageResults();
  }

  async function relayEvents() {
    if (relayingEvent) return;
    relayingEvent = true;
    try {
      const event = store.nextIncomingEvent();
      if (event) await relayEvent(event.payload);
    } catch (error) {
      console.error('[FeishuInbox]', error);
    } finally {
      relayingEvent = false;
    }
  }

  function start() {
    pump();
    const timer = setInterval(() => { pump(); void relayEvents(); }, 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  return { pump, dispatch, start };
}
