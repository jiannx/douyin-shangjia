import { createHash, randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { DEFAULT_DISCOVERY_MINUTES, describeDouyinDiscovery } from '../domain/discovery-progress.js';
import { matchesInternalToken } from '../internal-token.js';
import type { IntegrationJobStatus, JobRecord, WorkerNotification } from '../types.js';
import {
  buildCaptchaPauseCard, buildConfirmCard, buildDraftReportCard, buildProgressCard, buildReconciliationCard, buildStageFailureCard,
} from './card-builder.js';
import type { FeishuGatewayStore } from './gateway-store.js';
import type { FeishuImageUploader } from './image-uploader.js';

interface GatewayOptions {
  token: string;
  workerUrl: string;
  n8nUrl: string;
  allowedChats: string;
  resultUrl?: string;
  uploadImage?: FeishuImageUploader;
  forward?: (url: string, payload: unknown) => Promise<void>;
  pollMs?: number;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export function createFeishuGateway(store: FeishuGatewayStore, options: GatewayOptions) {
  const app = express();
  const expectedToken = Buffer.from(options.token);
  const allowed = new Set(options.allowedChats.split(',').map(chat => chat.trim()).filter(Boolean));
  const n8n = options.n8nUrl.replace(/\/$/, '');
  const worker = options.workerUrl.replace(/\/$/, '') + '/internal/integration';
  const resultUrl = options.resultUrl ?? `${n8n}/stage-result`;
  const headers = { 'X-Worker-Token': options.token, 'Content-Type': 'application/json' };
  const request = (route: string, init?: RequestInit) =>
    fetch(worker + route, { ...init, headers, signal: AbortSignal.timeout(5_000) });
  const forward = options.forward ?? (async (url: string, payload: unknown) => {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(40_000) });
    if (!response.ok) throw new Error(`n8n webhook HTTP ${response.status}`);
  });
  const run = (handler: (req: Request, res: Response) => Promise<unknown>): express.RequestHandler =>
    (req, res) => {
      void handler(req, res).catch(error => {
        console.error('[FeishuGateway]', error);
        if (!res.headersSent) res.status(502).json({ error: '飞书网关暂时无法完成请求' });
      });
    };

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/internal', (req, res, next) => {
    if (!matchesInternalToken(expectedToken, req.get('X-Worker-Token'))) return res.sendStatus(401);
    next();
  });
  app.use(express.json({ limit: '5mb' }));

  app.post('/internal/events/dedup', (req, res) => {
    const { event_id, chat_id, sender_open_id } = req.body ?? {};
    if (!isText(event_id) || !isText(chat_id) || !isText(sender_open_id)) return res.sendStatus(400);
    if (!allowed.has(chat_id)) return res.sendStatus(403);
    return res.json({ is_new: store.recordEvent(event_id, chat_id, sender_open_id) });
  });

  app.post('/internal/events/receive', (req, res) => {
    const { header, event } = req.body ?? {};
    if (header?.event_type !== 'im.message.receive_v1' || event?.message?.message_type !== 'text') return res.sendStatus(204);
    const chat = event.message.chat_id;
    if (!allowed.has(chat)) return res.sendStatus(204);
    const id = header.event_id;
    const owner = event.sender?.sender_id?.open_id;
    if (!isText(id) || !isText(owner)) return res.sendStatus(400);
    store.receiveEvent(id, chat, owner, req.body);
    return res.sendStatus(202);
  });

  app.get('/internal/events/:id', (req, res) => {
    const event = store.incomingEvent(req.params.id);
    if (!event) return res.sendStatus(404);
    return res.json({ completed: Boolean(event.completed), decided: Boolean(event.response_json) });
  });

  app.post('/internal/events/finish', (req, res) => {
    const { event_id, message_id } = req.body ?? {};
    if (!isText(event_id) || !isText(message_id)) return res.sendStatus(400);
    return res.sendStatus(store.finishEvent(event_id, message_id) ? 200 : 409);
  });

  app.post('/internal/jobs', run(async (req, res) => {
    const { feishu_chat_id, sender_open_id, event_id, raw_prompt, pipeline, missing_fields } = req.body ?? {};
    if (!allowed.has(feishu_chat_id) || !isText(sender_open_id)) return res.sendStatus(403);
    const event = typeof event_id === 'string' ? store.incomingEvent(event_id) : undefined;
    if (event_id !== undefined && (!event || event.chat_id !== feishu_chat_id || event.sender_open_id !== sender_open_id)) {
      return res.sendStatus(409);
    }
    const finish = (payload: Record<string, unknown>, status: number) => event
      ? res.json({ ...store.decideEvent(event_id, payload), uuid: createHash('sha256').update(event_id).digest('hex').slice(0, 40) })
      : res.status(status).json(payload);
    if (event?.response_json) return finish(JSON.parse(event.response_json), 200);

    const input = { raw_prompt, pipeline, missing_fields };
    const reserved = event ? store.reserveRequest(event_id, input) : { jobId: 'job_' + randomUUID(), request: input };
    const fail = (message: string) => finish(event
      ? { feedback: `任务信息需要补充，请重新发送完整指令。 ${message}` } : { error: message }, 400);
    if (!isText(reserved.request.raw_prompt)) return fail('缺少任务说明');
    if (Array.isArray(reserved.request.missing_fields) && reserved.request.missing_fields.length) {
      return fail('请补充 ' + reserved.request.missing_fields.join('、'));
    }
    const response = await request('/jobs', { method: 'POST', body: JSON.stringify({ job_id: reserved.jobId,
      owner_id: sender_open_id, raw_prompt: reserved.request.raw_prompt, pipeline: reserved.request.pipeline }) });
    if (response.status === 400) return fail((await response.json()).error);
    if (!response.ok) throw new Error(`Worker create job HTTP ${response.status}`);
    const job = await response.json() as JobRecord;
    store.bindJob(job.job_id, feishu_chat_id, sender_open_id);
    return finish({ job, confirm_card: buildConfirmCard(job) }, 201);
  }));

  app.patch('/internal/jobs/:id/message', (req, res) => {
    const { feishu_message_id } = req.body ?? {};
    if (!store.binding(req.params.id)) return res.sendStatus(404);
    if (!isText(feishu_message_id) || !store.bindMessage(req.params.id, feishu_message_id)) return res.sendStatus(400);
    return res.json({ ok: true });
  });

  app.get('/internal/jobs/:id/message', (req, res) => {
    const binding = store.binding(req.params.id);
    if (!binding) return res.sendStatus(404);
    return res.json({ message_id: binding.message_id });
  });

  app.post('/internal/feishu/action', run(async (req, res) => {
    const { job_id, action, operator_open_id, message_id, chat_id, ...args } = req.body ?? {};
    if (!isText(job_id)) return res.sendStatus(404);
    const binding = store.binding(job_id);
    if (!binding) return res.sendStatus(404);
    if (operator_open_id !== binding.sender_open_id || !binding.message_id || message_id !== binding.message_id ||
        (chat_id && chat_id !== binding.chat_id) || !allowed.has(binding.chat_id)) return res.sendStatus(403);

    const response = await request(`/jobs/${encodeURIComponent(job_id)}/action`, { method: 'POST', body: JSON.stringify({
      ...args, owner_id: operator_open_id, action,
      ...(action === 'extend_discovery' && { extra_minutes: DEFAULT_DISCOVERY_MINUTES }),
    }) });
    return res.status(response.status).type(response.headers.get('content-type') ?? 'text/plain').send(await response.text());
  }));

  app.post('/internal/stages/result', run(async (req, res) => {
    const result = req.body as WorkerNotification;
    if (!isText(result?.job_id)) return res.sendStatus(400);
    const binding = store.binding(result.job_id);
    if (!binding?.message_id || !allowed.has(binding.chat_id)) return res.json({ next_job_id: null });
    const jobPath = `/jobs/${encodeURIComponent(result.job_id)}`;
    const response = await request(jobPath);
    if (response.status === 404) return res.json({ next_job_id: null });
    if (!response.ok) throw new Error(`Worker read job HTTP ${response.status}`);
    const { job, publish_enabled, pause_id, failure_id, latest_log_id, discovery_summary } = await response.json() as IntegrationJobStatus;
    let card;
    if (result.status === 'job_action' && result.job_status === job.status && job.current_step === result.step_index) {
      card = buildProgressCard(job, [result.line], job.status === 'done');
    } else if (result.status === 'awaiting_reconciliation' && job.status === result.status && job.error_msg === result.error_msg) {
      card = buildReconciliationCard(job, result.module, latest_log_id);
    } else if (result.status === 'paused_captcha' && job.status === result.status && job.current_step === result.step_index &&
        result.pause_id !== undefined && pause_id === result.pause_id) {
      const reason = result.summary.reason;
      let key: string | null = null;
      if (options.uploadImage) {
        try {
          const image = await request(`${jobPath}/pause-image/${pause_id}`);
          if (image.ok) key = await options.uploadImage(await image.blob());
        } catch (error) { console.warn('[FeishuGateway] 暂停截图上传失败', error); }
      }
      card = buildCaptchaPauseCard(job, result.module, key ?? undefined, result.step_index, result.pause_id,
        reason === 'login_required' || reason === 'security_verification' || reason === 'android_unlock_required' ? reason : undefined);
    } else if (result.status === 'awaiting_publish_confirm' && job.status === result.status && result.draft_report) {
      card = buildDraftReportCard(job, result.draft_report, publish_enabled);
    } else if (result.status === 'failed' && job.status === 'failed' && job.current_step === result.step_index) {
      card = buildStageFailureCard(job, result.module, failure_id, result.summary);
    } else if (result.status === 'done' && ((job.current_step === result.step_index + 1 &&
        (job.status === 'running' || job.status === 'done')) || (result.module === 'M5b_Publish' && job.status === 'done'))) {
      if (result.module === 'M1_Discover') {
        card = buildProgressCard(job, [describeDouyinDiscovery(result.summary) ?? '抖音选品已完成。'], job.status === 'done');
      } else if (result.module === 'M5a_Draft' && result.draft_report?.copy_failed_count !== undefined) {
        card = buildDraftReportCard(job, result.draft_report, false);
      } else {
        const details = Object.entries(result.summary ?? {}).map(([key, value]) => `${key}：${JSON.stringify(value)}`);
        const line = result.module === 'M5b_Publish' ? '已正式上架。' : `${result.module} 执行完成。`;
        card = buildProgressCard(job, [line, ...details], job.status === 'done');
      }
    } else {
      return res.json({ next_job_id: null });
    }
    if (result.status !== 'job_action' && result.module !== 'M1_Discover') {
      const line = describeDouyinDiscovery(discovery_summary);
      if (line && Number(discovery_summary?.discovered_count) < Number(discovery_summary?.target_count)) {
        card.elements.unshift({ tag: 'div', text: { tag: 'plain_text', content: line } });
      }
    }
    return res.json({ message_id: binding.message_id, card });
  }));

  function start() {
    let stopped = false;
    let relaying = false;
    let delivering = false;
    async function relayInbox() {
      if (stopped || relaying) return;
      relaying = true;
      try {
        const event = store.nextIncomingEvent();
        if (event) await forward(`${n8n}/feishu-event`, event.payload);
      } catch (error) { if (!stopped) console.error('[FeishuInbox]', error); }
      finally { relaying = false; }
    }
    async function deliverNotifications() {
      if (stopped || delivering) return;
      delivering = true;
      try {
        let after = 0;
        while (!stopped) {
          const response = await request(`/notifications?after=${after}`);
          if (response.status === 204) return;
          if (!response.ok) throw new Error(`Worker read notifications HTTP ${response.status}`);
          const { id, result } = await response.json() as { id: number; result: WorkerNotification };
          if (stopped) return;
          try {
            await forward(resultUrl, result);
            const ack = await request(`/notifications/${id}`, { method: 'DELETE' });
            if (!ack.ok) throw new Error(`Worker acknowledge notification HTTP ${ack.status}`);
          } catch (error) { if (!stopped) console.error('[FeishuGateway] 阶段通知已保留', id, error); }
          after = id;
        }
      } catch (error) { if (!stopped) console.error('[FeishuGateway] 读取通知失败', error); }
      finally { delivering = false; }
    }
    const poll = () => { void relayInbox(); void deliverNotifications(); };
    const timer = setInterval(poll, options.pollMs ?? 1000);
    poll();
    return () => { stopped = true; clearInterval(timer); };
  }

  return { app, start };
}
