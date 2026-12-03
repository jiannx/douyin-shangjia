import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { requireInternalToken } from '../src/internal-token.js';

const workerPort = process.env.WORKER_PORT ?? '3100';
const n8nPort = process.env.N8N_HOST_PORT ?? '5678';
const WORKER_BASE_URL = (process.env.WORKER_BASE_URL ?? `http://localhost:${workerPort}`).replace(/\/$/, '');
const N8N_WEBHOOK_BASE_URL = (process.env.N8N_WEBHOOK_BASE_URL ?? `http://localhost:${n8nPort}/webhook`).replace(/\/$/, '');
const N8N_HEALTH_URL = new URL('/healthz', N8N_WEBHOOK_BASE_URL).toString();
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 30_000);

interface JobDetail {
  job: {
    job_id: string;
    status: string;
    current_step: number;
    error_msg: string | null;
    pipeline: Array<{ module: string; params: Record<string, unknown> }>;
  };
  steps: Array<{ module_name: string; status: string }>;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // keep raw text
  }
  return { status: res.status, data: data as T };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`[E2E] 断言失败: ${message}`);
}

async function run() {
  const workerToken = requireInternalToken();
  const headers = { 'Content-Type': 'application/json', 'X-Worker-Token': workerToken };
  const stagesRun = (detail: JobDetail) => detail.steps.filter(step => step.status === 'started').map(step => step.module_name);

  const pollJob = async (jobId: string, predicate: (detail: JobDetail) => boolean, label: string): Promise<JobDetail> => {
    const deadline = Date.now() + TIMEOUT_MS;
    let lastStatus = 'unknown';
    while (Date.now() < deadline) {
      const res = await fetchJson<JobDetail>(`${WORKER_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}`, { headers });
      if (res.status === 200) {
        lastStatus = `${res.data.job.status} (step=${res.data.job.current_step})`;
        if (predicate(res.data)) return res.data;
      }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error(`[E2E] 等待 "${label}" 超时（job=${jobId}, 最后状态=${lastStatus}）`);
  };

  console.log('[E2E] 检查 Worker 与 n8n 健康状态...');
  const workerHealth = await fetchJson<{ ok: boolean; mode: string }>(`${WORKER_BASE_URL}/health`);
  assert(workerHealth.status === 200 && workerHealth.data.ok, `Worker 未就绪 (${workerHealth.status})`);
  assert(workerHealth.data.mode === 'mock', `L3 E2E 需在 EXECUTION_MODE=mock 下运行，当前为 ${workerHealth.data.mode}`);

  const n8nHealth = await fetch(N8N_HEALTH_URL, { signal: AbortSignal.timeout(5_000) });
  assert(n8nHealth.ok, `n8n 未就绪 (${n8nHealth.status})`);

  console.log('[E2E] 完整主调度流（M1 → M5a）...');
  const fullStart = await fetchJson<{ ok: boolean; job_id: string }>(`${N8N_WEBHOOK_BASE_URL}/start-pipeline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ event_id: `e2e-full-${randomUUID()}`, keyword: 'E2E男装夹克' }),
  });
  assert(fullStart.status === 202 && fullStart.data.ok, `start-pipeline 返回异常: HTTP ${fullStart.status}`);
  const fullJobId = fullStart.data.job_id;
  const fullDetail = await pollJob(
    fullJobId,
    d => d.job.status === 'awaiting_publish_confirm',
    '完整主调度流到达草稿审批',
  );
  assert(stagesRun(fullDetail).join() === 'M1_Discover,M2_PriceCheck,M3_Sourcing,M4_Enrich,M5a_Draft', '完整流按配置顺序各执行一次');
  console.log(`      ✓ 完整流通过 (job_id=${fullJobId}, status=${fullDetail.job.status})`);

  console.log('[E2E] 跳步组合流（M1 → M3 → M4）...');
  const skipStart = await fetchJson<{ ok: boolean; job_id: string }>(`${N8N_WEBHOOK_BASE_URL}/start-pipeline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      event_id: `e2e-skip-${randomUUID()}`,
      keyword: 'E2E跳步卫衣',
      pipeline: [
        { module: 'M1_Discover', params: { keyword: 'E2E跳步卫衣' } },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M4_Enrich', params: { min_margin: 0.35 } },
      ],
    }),
  });
  assert(skipStart.status === 202 && skipStart.data.ok, `跳步流触发失败: HTTP ${skipStart.status}`);
  const skipDetail = await pollJob(skipStart.data.job_id, d => d.job.status === 'done', '跳步流执行完成');
  assert(stagesRun(skipDetail).join() === 'M1_Discover,M3_Sourcing,M4_Enrich', '跳步流仅执行所选阶段');
  console.log(`      ✓ 跳步流通过 (job_id=${skipStart.data.job_id})`);

  console.log('[E2E] 从看板发起毛利零达标任务（M1 → M3 → M4 → M5a）...');
  const dashboard = await fetch(`${WORKER_BASE_URL}/dashboard`);
  const cookie = dashboard.headers.get('set-cookie')?.split(';')[0];
  assert(dashboard.ok && cookie, '看板无法发起任务');
  const boardRequest = await fetch(`${WORKER_BASE_URL}/dashboard/jobs`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookie },
    body: new URLSearchParams({
      request_id: randomUUID(),
      keyword: 'E2E毛利零达标',
      limit: '5',
      sales_min: '10',
      sales_max: '1000',
      step_selection: 'yes',
      sourcing: 'yes',
      enrich: 'yes',
      margin: '95',
      draft: 'yes',
    }),
  });
  const boardPath = boardRequest.headers.get('location');
  assert(boardRequest.status === 303 && boardPath, `看板建单失败: HTTP ${boardRequest.status}`);
  const boardUrl = new URL(boardPath, WORKER_BASE_URL);
  const boardJobId = decodeURIComponent(boardUrl.pathname.split('/').at(-1) ?? '');
  const boardDetail = await pollJob(boardJobId, d => d.job.status === 'done', 'M4 零达标后任务结束');
  assert(stagesRun(boardDetail).join() === 'M1_Discover,M3_Sourcing,M4_Enrich', 'M4 零达标后不执行 M5a');
  assert(boardDetail.job.pipeline.at(-1)?.module === 'M5a_Draft', '看板保存了所选的草稿阶段');
  assert(boardDetail.job.pipeline[2]?.params.min_margin === 0.95, '看板保存了所选的毛利参数');
  const reason = '毛利筛选后没有达标店铺。';
  assert(boardDetail.job.error_msg === reason, '任务读接口返回 M4 零达标原因');
  const boardPage = await fetch(boardUrl, { headers: { Cookie: cookie } });
  assert(boardPage.ok && (await boardPage.text()).includes(reason), '看板显示相同的 M4 零达标原因');
  console.log(`      ✓ 看板零达标提前结束 (job_id=${boardJobId})`);

  console.log('[E2E] 独立触发单阶段 Webhook（stage-m1-discover）...');
  const singleJobRes = await fetchJson<{ job_id: string }>(`${WORKER_BASE_URL}/api/jobs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      keyword: 'E2E单阶段验证',
      pipeline: [{ module: 'M1_Discover', params: { keyword: 'E2E单阶段验证' } }],
    }),
  });
  assert(singleJobRes.status === 201, `单阶段建单失败: HTTP ${singleJobRes.status}`);
  const singleStageRes = await fetchJson<{ ok: boolean }>(`${N8N_WEBHOOK_BASE_URL}/stage-m1-discover`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ job_id: singleJobRes.data.job_id }),
  });
  assert(singleStageRes.status === 202 && singleStageRes.data.ok, `独立阶段触发失败: HTTP ${singleStageRes.status}`);
  await pollJob(singleJobRes.data.job_id, d => d.job.status === 'done', '单阶段 M1 完成');
  console.log(`      ✓ 单阶段独立运行通过 (job_id=${singleJobRes.data.job_id})`);

  console.log('[E2E] 草稿审批入口（publish-approved）...');
  const approveRes = await fetchJson<{ ok: boolean }>(`${N8N_WEBHOOK_BASE_URL}/publish-approved`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ job_id: fullJobId, publish: true, batch_ids: [] }),
  });
  assert(approveRes.status === 202 && approveRes.data.ok, `publish-approved 返回异常: HTTP ${approveRes.status}`);
  const approvedDetail = await pollJob(fullJobId, d => d.job.status === 'done', '空草稿批次的模拟审批结束');
  console.log(`      ✓ 模拟草稿审批结束 (job_id=${approvedDetail.job.job_id})`);

  const recoveryPipeline = [
    { module: 'M1_Discover', params: { keyword: 'E2E恢复选品' } },
    { module: 'M3_Sourcing', params: {} },
  ];
  const postWorker = <T>(route: string, body: object) => fetchJson<T>(`${WORKER_BASE_URL}/api${route}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const provisionRecoveryJob = async () => {
    const created = await postWorker<{ job_id: string }>('/jobs', { keyword: 'E2E恢复任务', pipeline: recoveryPipeline });
    assert(created.status === 201, '创建恢复任务失败');
    return created.data.job_id;
  };

  console.log('[E2E] 模拟阶段回调丢失与状态提交后中断...');
  const lostCallbackJob = await provisionRecoveryJob();
  const lost = await postWorker('/stages/M1_Discover', {
    job_id: lostCallbackJob, orchestrated: true, step_index: 0,
    resume_url: `${N8N_WEBHOOK_BASE_URL}/missing-recovery-callback`,
  });
  assert(lost.status === 202, '模拟丢失回调的阶段受理失败');

  const lostDispatchJob = await provisionRecoveryJob();
  const finished = await postWorker<{ execution_id: number }>('/stages/M1_Discover', {
    job_id: lostDispatchJob, orchestrated: true, step_index: 0, sync: true,
  });
  assert(finished.status === 200, '模拟派发中断前的阶段失败');
  const decision = { module: 'M1_Discover', step_index: 0, execution_id: finished.data.execution_id, action: 'continue' };
  const committed = await postWorker(`/jobs/${lostDispatchJob}/transition`, decision);
  assert(committed.status === 200, '模拟阶段流转提交失败');

  const recovered = await Promise.all([lostCallbackJob, lostDispatchJob].map(jobId =>
    pollJob(jobId, d => d.job.status === 'done', '定期恢复补齐流转及派发')));
  for (const detail of recovered) {
    assert(stagesRun(detail).join() === 'M1_Discover,M3_Sourcing', '恢复时每个阶段只执行一次');
    const page = await fetch(`${WORKER_BASE_URL}/dashboard/jobs/${detail.job.job_id}`, { headers: { Cookie: cookie } });
    assert(page.ok && (await page.text()).includes('已完成'), '看板显示恢复后的完成状态');
  }
  const late = await postWorker(`/jobs/${lostDispatchJob}/transition`, decision);
  assert(late.status === 200 && JSON.stringify(late.data) === JSON.stringify(committed.data), '迟到回调复用原流转结果');
  console.log('      ✓ 已保存的结果与下一阶段均已恢复');

  console.log('\n[E2E] n8n + Mock Worker 编排场景全部通过！');
}

run().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
