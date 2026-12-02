import type { DraftReport, JobRecord, StageName } from '../types.js';
import { DEFAULT_DISCOVERY_MINUTES, describeDouyinDiscovery } from '../domain/discovery-progress.js';
import type { ManualPauseReason } from '../runner/stage-adapters.js';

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
  reason?: ManualPauseReason,
): FeishuCardPayload {
  const needsUnlock = reason === 'android_unlock_required';
  const actionLabel = needsUnlock ? '解锁 Android 设备' : reason === 'login_required' ? '登录' : '安全验证';
  const instructions = needsUnlock ? '请唤醒并解锁 Android 设备，随后点击继续执行。'
    : stage === 'M3_Sourcing' ? '请在 Worker 所在电脑的项目专用 Chrome 中完成 1688 登录或验证，随后点击继续执行。'
    : '请先在设备端完成，随后点击继续执行。';
  return {
    config: BASE_CONFIG,
    header: {
      title: { tag: 'plain_text', content: `需要人工${actionLabel} · ${stage}` },
      template: 'orange',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `任务 \`${job.job_id}\` 在 **${stage}** 等待${actionLabel}。${instructions}`,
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
            text: { tag: 'plain_text', content: needsUnlock ? '已解锁，继续执行' : '已处理，继续执行' },
            type: 'primary',
            value: { action: 'resume_captcha', job_id: job.job_id, step_index: stepIndex, pause_id: pauseId },
          },
          ...(stage === 'M1_Discover' ? [{
            tag: 'button',
            text: { tag: 'plain_text', content: '取消本次选品' },
            type: 'danger',
            value: { action: 'cancel_job', job_id: job.job_id, step_index: stepIndex, pause_id: pauseId },
          }] : []),
        ],
      },
    ],
  };
}

/**
 * 4. M5a 草稿箱汇总报告卡片（人工确认后异步触发 M5b 正式上架）
 */
export function buildDraftReportCard(job: JobRecord, report: DraftReport, publishEnabled = true): FeishuCardPayload {
  const hasDrafts = report.draft_success_count > 0;
  const outcome = report.copy_failed_count === undefined
    ? `**进草稿箱结果**：成功 ${report.draft_success_count} 款 / 失败 ${report.draft_failed_count} 款`
    : `**商品复制结果**：已核实草稿 ${report.draft_success_count} 款 / 已下架 ${report.copy_off_shelf_count ?? 0} 款 / 复制失败 ${report.copy_failed_count} 款`;
  const warningText =
    report.warnings.length > 0
      ? `\n\n**需人工留意**：\n${report.warnings.map((w) => `- ${w}`).join('\n')}`
      : '';

  return {
    config: BASE_CONFIG,
    header: {
      title: { tag: 'plain_text', content: !hasDrafts ? `复制结果 · 无已核实草稿 (${job.job_id})`
        : publishEnabled ? `草稿箱已就绪 · 待确认上架 (${job.job_id})` : `草稿箱已就绪 · 验收止于草稿 (${job.job_id})` },
      template: 'orange',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `**命中源头店铺**：${report.shop_count} 家（${report.shop_names.join('、')}）`,
            outcome,
            `**选店样本（每店一款，共 ${report.shop_count} 款）的抖音售价带**：${report.price_range}　|　**选店样本平均预估毛利率**：${report.avg_margin_pct}%`,
          ].join('\n') + warningText,
        },
      },
      ...(hasDrafts ? [{
        tag: 'action' as const,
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
      }] : []),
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

export function buildStageFailureCard(job: JobRecord, module: StageName, reviewId?: number, summary?: Record<string, unknown>): FeishuCardPayload {
  const card = buildProgressCard(job, [`${module} 执行失败`, job.error_msg ?? '原因未知']);
  const discovery = module === 'M1_Discover' ? describeDouyinDiscovery(summary) : undefined;
  if (discovery) card.elements.push({ tag: 'div', text: { tag: 'plain_text', content: discovery } });
  if (reviewId !== undefined) {
    const timedOut = module === 'M1_Discover' && summary?.stop_reason === 'time_limit_reached';
    card.elements.push({
      tag: 'action', actions: [{ tag: 'button',
        text: { tag: 'plain_text', content: timedOut ? `延长 ${DEFAULT_DISCOVERY_MINUTES} 分钟并继续选品` : '已处理，继续执行' },
        type: 'primary', value: { action: timedOut ? 'extend_discovery' : 'retry_failed', job_id: job.job_id, review_id: reviewId } }],
    });
  }
  return card;
}
