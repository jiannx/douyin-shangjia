import type { JobRecord } from '../types.js';
import type { TaskStore } from '../store/task-store.js';
import type { DeviceRunner } from './device-runner.js';

export function createWorkerLoop(store: TaskStore, runner: DeviceRunner) {
  const activeJobs = new Set<string>();

  function dispatch(job: JobRecord) {
    const stage = store.currentStage(job);
    if (!stage) return;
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
  }

  function pump() {
    store.expireWaitingDiscovery(true);
    const job = store.getRunningJob() ?? store.dequeueNextJob();
    if (job) dispatch(job);
  }

  function start() {
    pump();
    const timer = setInterval(pump, 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  return { pump, start };
}
