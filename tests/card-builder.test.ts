import { describe, expect, it } from 'vitest';
import {
  buildCaptchaPauseCard,
  buildConfirmCard,
  buildDraftReportCard,
  buildProgressCard,
} from '../src/feishu/card-builder.js';
import type { JobRecord } from '../src/types.js';

const sampleJob: JobRecord = {
  job_id: 'job_20261201_01',
  feishu_chat_id: 'oc_1',
  feishu_message_id: 'om_1',
  sender_open_id: 'ou_1',
  raw_prompt: '去抖音搜男装，销量 10 到 1000',
  pipeline: [
    { module: 'M1_Discover', params: { keyword: '男装', sales_min: 10, sales_max: 1000 } },
    { module: 'M5a_Draft', params: { top_n: 30, draft_only: true } },
  ],
  current_step: 0,
  status: 'pending_confirm',
  resume_url: null,
  error_msg: null,
  created_at: '2026-12-01 11:00:00',
  updated_at: '2026-12-01 11:00:00',
};

describe('FeishuCardBuilder', () => {
  it('always sets update_multi: true for in-place PATCH updates', () => {
    expect(buildConfirmCard(sampleJob).config.update_multi).toBe(true);
    expect(buildProgressCard(sampleJob, ['M1 ✅']).config.update_multi).toBe(true);
    expect(
      buildCaptchaPauseCard(sampleJob, 'M2_PriceCheck', 'img_v2_xxx', 1, 2).config
        .update_multi,
    ).toBe(true);
    expect(
      buildDraftReportCard(sampleJob, {
        job_id: sampleJob.job_id,
        batch_ids: ['batch_1'],
        shop_count: 1,
        shop_names: ['广州源头厂'],
        draft_success_count: 30,
        draft_failed_count: 0,
        price_range: '¥39 - ¥129',
        avg_margin_pct: 42,
        warnings: [],
      }).config.update_multi,
    ).toBe(true);
  });

  it('embeds confirm_publish button payload in DraftReport card', () => {
    const card = buildDraftReportCard(sampleJob, {
      job_id: sampleJob.job_id,
      batch_ids: ['batch_1', 'batch_2'],
      shop_count: 2,
      shop_names: ['工厂A', '工厂B'],
      draft_success_count: 58,
      draft_failed_count: 2,
      price_range: '¥49 - ¥159',
      avg_margin_pct: 38,
      warnings: ['2 款商品缺少尺码图，已自动跳过'],
    });

    const json = JSON.stringify(card);
    expect(json).toContain('confirm_publish');
    expect(json).toContain('batch_1');
    expect(json).toContain('2 款商品缺少尺码图');
  });
});

it('labels estimated prices and margins with the selection sample size on an approval card', () => {
  const card = buildDraftReportCard(sampleJob, { job_id: sampleJob.job_id, batch_ids: ['a'], shop_count: 1,
    shop_names: ['工厂'], draft_success_count: 29, draft_failed_count: 1, price_range: '¥99 - ¥99', avg_margin_pct: 50, warnings: [] });
  const text = JSON.stringify(card.elements);
  expect(text).toContain('成功 29 款');
  expect(text).toContain('每店一款，共 1 款');
  expect(text).toContain('选店样本平均预估毛利率');
});
