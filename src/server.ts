import 'dotenv/config';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { buildCaptchaPauseCard, buildConfirmCard, buildDraftReportCard, buildProgressCard, buildReconciliationCard } from './feishu/card-builder.js';
import { createFeishuImageUploader } from './feishu/image-uploader.js';
import { DeviceRunner, mockStageExecutor, postStageResult } from './runner/device-runner.js';
import { createLiveRunner } from './runner/live-runner.js';
import { TaskStore } from './store/task-store.js';
import { normalizePipeline } from './domain/pipeline.js';
import { createWorkerLoop } from './runner/worker-loop.js';
import type { WorkerNotification } from './types.js';

const PORT = Number(process.env.WORKER_PORT ?? 3100);
const DB_PATH = process.env.DB_PATH ?? './data/shangjia.db';
const EXECUTION_MODE = process.env.EXECUTION_MODE === 'live' ? 'live' : 'mock';

function includedInAllowlist(value: string, list: string | undefined): boolean {
  const entries = list?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
  return entries.length > 0 && entries.includes(value);
}

interface WorkerOptions {
  token?: string;
  callbackUrl?: string;
  deliverResult?: typeof postStageResult;
  allowedChats?: string;
  mock?: boolean;
  pollResults?: boolean;
  publishEnabled?: boolean;
}

export function createApp(store: TaskStore, runner: DeviceRunner, options: WorkerOptions = {}) {
  const app = express();
  const token = Buffer.from(options.token ?? process.env.INTERNAL_API_TOKEN ?? '');
  const callbackUrl = options.callbackUrl ?? process.env.N8N_STAGE_RESULT_URL ?? 'http://localhost:5678/webhook/stage-result';
  const deliverResult = options.deliverResult ?? postStageResult;
  const allowedChats = options.allowedChats ?? process.env.FEISHU_ALLOWED_CHAT_IDS;
  const mock = options.mock ?? EXECUTION_MODE === 'mock';
  const publishEnabled = options.publishEnabled ?? true;
  const entryUrl = (process.env.N8N_WEBHOOK_BASE_URL ?? 'http://localhost:5678/webhook') + '/feishu-event';
  const { pump, dispatch, start } = createWorkerLoop(store, runner,
    notice => deliverResult(callbackUrl, notice), event => postStageResult(entryUrl, event));
  if (options.pollResults) app.locals.stopWorker = start();

  app.get('/health', (_req, res) => res.json({ ok: true, mode: mock ? 'mock' : 'live' }));
  app.use(['/internal', '/worker'], (req, res, next) => {
    const supplied = Buffer.from(req.get('X-Worker-Token') ?? '');
    if (token.length === 0 || supplied.length !== token.length || !timingSafeEqual(token, supplied)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  });
  app.use(express.json({ limit: '5mb' }));

  app.post('/internal/events/dedup', (req, res) => {
    const { event_id, chat_id, sender_open_id } = req.body ?? {};
    if (typeof event_id !== 'string' || !event_id || typeof chat_id !== 'string' ||
        typeof sender_open_id !== 'string' || !sender_open_id.trim()) {
      return res.status(400).json({ error: 'Invalid Feishu event' });
    }
    if (!includedInAllowlist(chat_id, allowedChats)) {
      return res.status(403).json({ error: 'Feishu chat is not allowed' });
    }
    return res.json({ is_new: store.recordFeishuEventIfNew(event_id, chat_id, sender_open_id) });
  });

  app.post('/internal/events/receive', (req, res) => {
    const { header, event } = req.body ?? {};
    if (header?.event_type !== 'im.message.receive_v1' || event?.message?.message_type !== 'text') return res.sendStatus(204);
    const id = header.event_id;
    const chat = event.message.chat_id;
    const sender = event.sender?.sender_id?.open_id;
    if (typeof chat !== 'string' || !includedInAllowlist(chat, allowedChats)) return res.sendStatus(204);
    if (typeof id !== 'string' || !id || typeof sender !== 'string' || !sender.trim()) return res.sendStatus(400);
    store.receiveEvent(id, chat, sender, req.body);
    return res.sendStatus(202);
  });

  app.post('/internal/events/finish', (req, res) => {
    const { event_id, message_id } = req.body ?? {};
    if (typeof event_id !== 'string' || typeof message_id !== 'string' || !message_id) return res.sendStatus(400);
    return res.sendStatus(store.finishEvent(event_id, message_id) ? 200 : 409);
  });

  app.post('/internal/jobs', (req, res) => {
    const { feishu_chat_id, sender_open_id, raw_prompt, pipeline, event_id, missing_fields } = req.body ?? {};
    if (typeof feishu_chat_id !== 'string' || !includedInAllowlist(feishu_chat_id, allowedChats) ||
        typeof sender_open_id !== 'string' || !sender_open_id.trim()) return res.sendStatus(403);
    const event = typeof event_id === 'string' ? store.incomingEvent(event_id) : null;
    if (event_id !== undefined && (!event || event.chat_id !== feishu_chat_id || event.sender_open_id !== sender_open_id)) return res.sendStatus(409);
    const decide = () => {
      let plan;
      try {
        if (typeof raw_prompt !== 'string' || !raw_prompt.trim()) throw new Error('缺少任务说明');
        if (Array.isArray(missing_fields) && missing_fields.length) throw new Error('请补充 ' + missing_fields.join('、'));
        plan = normalizePipeline(pipeline);
      } catch (error) {
        if (!event) return { error: error instanceof Error ? error.message : '步骤格式无效' };
        return { feedback: `任务信息需要补充，请重新发送完整指令。 ${error instanceof Error ? error.message : '步骤格式无效'}` };
      }
      const job = store.createJob({ job_id: `job_${randomUUID()}`, feishu_chat_id, sender_open_id, raw_prompt, pipeline: plan });
      return { job, confirm_card: buildConfirmCard(job) };
    };
    if (event) {
      const response = store.decideEvent(event_id, decide);
      return res.json({ ...response, uuid: createHash('sha256').update(event_id).digest('hex').slice(0, 40) });
    }
    const response = decide();
    return res.status('error' in response ? 400 : 201).json(response);
  });

  app.get('/internal/events/:id', (req, res) => {
    const event = store.incomingEvent(req.params.id);
    if (!event) return res.sendStatus(404);
    return res.json({ completed: Boolean(event.completed), decided: Boolean(event.response_json) });
  });

  app.get('/internal/jobs/:jobId', (req, res) => {
    const details = store.describeJob(req.params.jobId);
    if (!details) return res.status(404).json({ error: 'Job not found' });
    return res.json(details);
  });

  app.post('/internal/jobs/:jobId/reconcile-draft', (req, res) => {
    const { shop_id, source_ids, draft_ids } = req.body ?? {};
    const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) &&
      ids.every(id => typeof id === 'string' && id.trim()) && new Set(ids).size === ids.length;
    if (typeof shop_id !== 'string' || !validIds(source_ids) || !validIds(draft_ids)) return res.sendStatus(400);
    if (!store.reconcileDraftReceipt(req.params.jobId, shop_id, source_ids, draft_ids)) return res.sendStatus(409);
    pump();
    return res.sendStatus(202);
  });

  app.patch('/internal/jobs/:jobId/message', (req, res) => {
    const { feishu_message_id } = req.body ?? {};
    const job = store.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (typeof feishu_message_id !== 'string' || !feishu_message_id ||
        (job.feishu_message_id && job.feishu_message_id !== feishu_message_id)) {
      return res.status(400).json({ error: 'Invalid Feishu message ID' });
    }
    store.setJobMessageId(job.job_id, feishu_message_id);
    return res.json({ ok: true });
  });

  app.post('/internal/feishu/action', (req, res) => {
    const { action, job_id, operator_open_id, message_id, chat_id } = req.body ?? {};
    const job = typeof job_id === 'string' ? store.getJob(job_id) : null;
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (operator_open_id !== job.sender_open_id || !job.feishu_message_id || message_id !== job.feishu_message_id ||
        (chat_id && chat_id !== job.feishu_chat_id) || !includedInAllowlist(job.feishu_chat_id, allowedChats)) {
      return res.status(403).json({ error: 'Feishu action does not belong to this job' });
    }

    if (!publishEnabled && action === 'confirm_publish') return res.status(409).json({ error: '当前环境停在草稿审批' });
    if (!store.applyCardAction(job, action, req.body, mock)) return res.status(409).json({ error: '卡片操作与当前任务状态不符' });
    pump();
    return res.json({ accepted: true });
  });

  app.post('/worker/run-stage', (req, res) => {
    const { job_id, step_index } = req.body ?? {};
    const job = typeof job_id === 'string' ? store.getJob(job_id) : null;
    if (!job) return res.sendStatus(404);
    const accepted = dispatch(job, step_index);
    return res.status(accepted ? 202 : 200).json({ accepted });
  });

  app.post('/internal/stages/result', (req, res) => {
    const result = req.body as WorkerNotification;
    const job = typeof result?.job_id === 'string' ? store.getJob(result.job_id) : null;
    if (!job) return res.status(404).json({ error: 'Job not found' });
    let card;
    if (result.status === 'card_action' && result.job_status === job.status && job.current_step === result.step_index) {
      card = buildProgressCard(job, [result.line], job.status === 'done');
    } else if (result.status === 'awaiting_reconciliation' && job.status === result.status && job.error_msg === result.error_msg) {
      card = buildReconciliationCard(job, result.module, store.latestLogId(job.job_id));
    } else if (result.status === 'paused_captcha' && job.status === 'paused_captcha' && job.current_step === result.step_index &&
        result.pause_id === store.currentPauseId(job.job_id, result.step_index) && result.pause_id !== undefined) {
      card = buildCaptchaPauseCard(job, result.module, result.feishu_image_key, result.step_index, result.pause_id);
    } else if (result.status === 'awaiting_publish_confirm' && job.status === 'awaiting_publish_confirm' && result.draft_report) {
      card = buildDraftReportCard(job, result.draft_report, publishEnabled);
    } else if (result.status === 'failed' && job.status === 'failed') {
      card = buildProgressCard(job, [`${result.module} 执行失败`, job.error_msg ?? '原因未知']);
    } else if (result.status === 'done' && ((job.current_step === result.step_index + 1 &&
        (job.status === 'running' || job.status === 'done')) || (result.module === 'M5b_Publish' && job.status === 'done'))) {
      const details = Object.entries(result.summary ?? {}).map(([key, value]) => `${key}：${JSON.stringify(value)}`);
      const line = result.module === 'M5b_Publish' ? '已正式上架。' : `${result.module} 执行完成。`;
      card = buildProgressCard(job, [line, ...details], job.status === 'done');
    } else {
      return res.json({ next_job_id: null });
    }
    return res.json({ message_id: job.feishu_message_id, card });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.INTERNAL_API_TOKEN) throw new Error('请配置 INTERNAL_API_TOKEN');
  const store = TaskStore.openWorker(DB_PATH, EXECUTION_MODE);
  const acceptance = process.env.ACCEPTANCE_STACK === 'true';
  const publishEnabled = EXECUTION_MODE === 'mock' || !acceptance || process.env.ACCEPTANCE_PUBLISH === 'true';
  const runner = EXECUTION_MODE === 'live'
    ? createLiveRunner(store, {
        acceptance, publishEnabled, uploadCaptchaImage: createFeishuImageUploader(),
      }).runner
    : new DeviceRunner(store, mockStageExecutor);
  createApp(store, runner, { pollResults: true, publishEnabled }).listen(PORT, () => {
    console.log(`[douyin-shangjia] Worker listening on port ${PORT} (mode=${EXECUTION_MODE})`);
  });
}
