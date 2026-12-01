import type { DraftReport, JobRecord, StageName } from '../types.js';

export interface FeishuCardPayload {
  config: {
    wide_screen_mode: true;
    update_multi: true;
  };
  header: {
    title: { tag: 'plain_text'; content: string };
    template: 'blue' | 'orange' | 'green' | 'red';
  };
  elements: Array<Record<string, unknown>>;
}

const BASE_CONFIG = {
  wide_screen_mode: true as const,
  update_multi: true as const,
};

/**
 * 1. 参数确认卡片（防语义误解直接开跑）
 */
export function buildConfirmCard(job: JobRecord): FeishuCardPayload {
  const stepLines = job.pipeline
    .map((step, idx) => `${idx + 1}. **${step.module}**：\`${JSON.stringify(step.params)}\``)
    .join('\n');

  return {
    config: BASE_CONFIG,
    header: {
      title: { tag: 'plain_text', content: `选品任务确认 · ${job.job_id}` },
      template: 'blue',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `**原始指令**：${job.raw_prompt}\n\n**解析后的执行步骤**：\n${stepLines}`,
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '确认开跑' },
            type: 'primary',
            value: { action: 'confirm_job', job_id: job.job_id },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '取消任务' },
            type: 'danger',
            value: { action: 'cancel_job', job_id: job.job_id },
          },
        ],
      },
    ],
  };
}

/**
 * 2. 原地刷新的实时进度卡片
 */
export function buildProgressCard(
  job: JobRecord,
  progressLines: string[],
  isDone = false,
): FeishuCardPayload {
  const template = job.status === 'failed' || job.status === 'cancelled' ? 'red' : isDone ? 'green' : 'blue';
  const title = job.status === 'awaiting_reconciliation' ? 'ERP 结果待核对' : job.status === 'failed' ? '任务失败' : job.status === 'cancelled' ? '任务已取消'
    : isDone ? '任务已完成' : job.status === 'queued' ? '任务排队中' : '任务执行中';

  return {
    config: BASE_CONFIG,
    header: {
      title: {
        tag: 'plain_text',
        content: `${title} · ${job.job_id}`,
      },
      template,
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: progressLines.join('\n'),
        },
      },
    ],
  };
}

/**
 * 3. 验证码挂起卡片
 */
export function buildCaptchaPauseCard(
  job: JobRecord,
  stage: StageName,
  imageKey: string | undefined,
  stepIndex: number,
  pauseId: number,
): FeishuCardPayload {
  return {
    config: BASE_CONFIG,
    header: {
      title: { tag: 'plain_text', content: `需要人工处理验证码 · ${stage}` },
      template: 'orange',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `任务 \`${job.job_id}\` 在 **${stage}** 触发验证，请先在设备端手动完成，随后点击下方按钮继续执行。`,
        },
      },
      ...(imageKey ? [{
        tag: 'img',
        img_key: imageKey,
        alt: { tag: 'plain_text', content: '验证码现场截图' },
      }] : []),
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '已处理，继续执行' },
            type: 'primary',
            value: { action: 'resume_captcha', job_id: job.job_id, step_index: stepIndex, pause_id: pauseId },
          },
        ],
      },
    ],
  };
}

/**
 * 4. M5a 草稿箱汇总报告卡片（人工确认后异步触发 M5b 正式上架）
 */
export function buildDraftReportCard(job: JobRecord, report: DraftReport, publishEnabled = true): FeishuCardPayload {
  const warningText =
    report.warnings.length > 0
      ? `\n\n**需人工留意**：\n${report.warnings.map((w) => `- ${w}`).join('\n')}`
      : '';

  return {
    config: BASE_CONFIG,
    header: {
      title: { tag: 'plain_text', content: publishEnabled
        ? `草稿箱已就绪 · 待确认上架 (${job.job_id})`
        : `草稿箱已就绪 · 验收止于草稿 (${job.job_id})` },
      template: 'orange',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `**命中源头店铺**：${report.shop_count} 家（${report.shop_names.join('、')}）`,
            `**进草稿箱结果**：成功 ${report.draft_success_count} 款 / 失败 ${report.draft_failed_count} 款`,
            `**选店样本（每店一款，共 ${report.shop_count} 款）的抖音售价带**：${report.price_range}　|　**选店样本平均预估毛利率**：${report.avg_margin_pct}%`,
          ].join('\n') + warningText,
        },
      },
      {
        tag: 'action',
        actions: [
          ...(publishEnabled ? [{
            tag: 'button',
            text: { tag: 'plain_text', content: '确认全部正式上架' },
            type: 'primary',
            value: {
              action: 'confirm_publish',
              job_id: job.job_id,
              batch_ids: report.batch_ids,
            },
          }] : []),
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '仅保留草稿箱' },
            type: 'default',
            value: {
              action: 'keep_draft_only',
              job_id: job.job_id,
              batch_ids: report.batch_ids,
            },
          },
        ],
      },
    ],
  };
}

export function buildReconciliationCard(job: JobRecord, module: StageName, reviewId?: number): FeishuCardPayload {
  const card = buildProgressCard(job, [job.error_msg ?? '请核对 ERP 回执']);
  if (module === 'M5b_Publish' && reviewId !== undefined) {
    card.elements.push({
      tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '核对结果并继续获批批次' },
        value: { action: 'reconcile_publish', job_id: job.job_id, review_id: reviewId } }],
    });
  }
  return card;
}
