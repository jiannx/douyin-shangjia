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
  job: { job_id: string; status: string; current_step: number; pipeline: Array<{ module: string }> };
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

  console.log('[E2E] 1/5 检查 Worker 与 n8n 健康状态...');
  const workerHealth = await fetchJson<{ ok: boolean; mode: string }>(`${WORKER_BASE_URL}/health`);
  assert(workerHealth.status === 200 && workerHealth.data.ok, `Worker 未就绪 (${workerHealth.status})`);
  assert(workerHealth.data.mode === 'mock', `L3 E2E 需在 EXECUTION_MODE=mock 下运行，当前为 ${workerHealth.data.mode}`);

  const n8nHealth = await fetch(N8N_HEALTH_URL, { signal: AbortSignal.timeout(5_000) });
  assert(n8nHealth.ok, `n8n 未就绪 (${n8nHealth.status})`);

  console.log('[E2E] 2/5 场景一：触发完整主调度流（M1 → M5a）...');
  const fullStart = await fetchJson<{ ok: boolean; job_id: string }>(`${N8N_WEBHOOK_BASE_URL}/start-pipeline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ event_id: `e2e-full-${randomUUID()}`, keyword: 'E2E男装夹克' }),
  });
  assert(fullStart.status === 202 && fullStart.data.ok, `start-pipeline 返回异常: HTTP ${fullStart.status}`);
  const fullJobId = fullStart.data.job_id;
  const fullDetail = await pollJob(
    fullJobId,
    d => d.job.status === 'awaiting_publish_confirm' || d.job.status === 'done',
    '完整主调度流到达草稿审批',
  );
  const doneModules = new Set(fullDetail.steps.filter(s => s.status === 'done').map(s => s.module_name));
  for (const mod of ['M1_Discover', 'M2_PriceCheck', 'M3_Sourcing', 'M4_Enrich', 'M5a_Draft']) {
    assert(doneModules.has(mod), `完整流缺少已完成阶段 ${mod}`);
  }
  console.log(`      ✓ 完整流通过 (job_id=${fullJobId}, status=${fullDetail.job.status})`);

  console.log('[E2E] 3/5 场景二：触发跳步组合流（M1 → M3 → M4，跳过 M2 与 M5a）...');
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
  const skipModules = new Set(skipDetail.steps.filter(s => s.status === 'done').map(s => s.module_name));
  assert(skipModules.has('M1_Discover') && skipModules.has('M3_Sourcing') && skipModules.has('M4_Enrich'), '跳步流缺少预期阶段');
  assert(!skipModules.has('M2_PriceCheck') && !skipModules.has('M5a_Draft'), '跳步流不应执行未选中的 M2/M5a');
  console.log(`      ✓ 跳步流通过 (job_id=${skipStart.data.job_id})`);

  console.log('[E2E] 4/5 场景三：独立触发单阶段 Webhook（stage-m1-discover）...');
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

  console.log('[E2E] 5/5 场景四：触发草稿审批与 M5b 正式上架流（publish-approved）...');
  const approveRes = await fetchJson<{ ok: boolean }>(`${N8N_WEBHOOK_BASE_URL}/publish-approved`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ job_id: fullJobId, publish: true, batch_ids: [] }),
  });
  assert(approveRes.status === 202 && approveRes.data.ok, `publish-approved 返回异常: HTTP ${approveRes.status}`);
  const publishedDetail = await pollJob(fullJobId, d => d.job.status === 'done', 'M5b 审批上架完成');
  console.log(`      ✓ 审批上架闭环通过 (job_id=${fullJobId}, status=${publishedDetail.job.status})`);

  console.log('\n[E2E] 全部 4 个 n8n + Mock Worker 编排场景通过！');
}

run().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
