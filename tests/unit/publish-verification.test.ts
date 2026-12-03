import { describe, expect, it } from 'vitest';
import {
  buildPublishReport,
  isPublishItemTerminal,
  normalizePublishReceipts,
} from '../../src/domain/publish-verification.js';
import type { PublishAuthorizationRecord, PublishBatchRecord, PublishItemRecord } from '../../src/types.js';

describe('publish-verification domain helpers', () => {
  it('normalizes legacy arrays and rich receipts, rejecting unauthorized or duplicate IDs', () => {
    expect(normalizePublishReceipts(['d1', 'd2'], ['d1'], 'verify')).toEqual([
      {
        draft_id: 'd1',
        status: 'published',
        douyin_product_id: 'd1',
        failure_reason: null,
        retryable: false,
        evidence_source: 'erp_verify_list',
        evidence_detail: '已上架列表核验匹配到抖店商品',
      },
      {
        draft_id: 'd2',
        status: 'unverified',
        douyin_product_id: null,
        failure_reason: null,
        retryable: false,
        evidence_source: 'erp_verify_list',
        evidence_detail: '单次已上架列表未查到该商品，无法确认上次提交是否生效，保持待核实。',
      },
    ]);

    expect(normalizePublishReceipts(['d1', 'd2', 'd3', 'd4'], {
      published_ids: ['d1'],
      items: [
        { draft_id: 'd1', status: 'published', douyin_product_id: 'dy-901', evidence: '列表命中 dy-901' },
        { draft_id: 'd2', status: 'failed', reason: '类目资质缺失', retryable: false, evidence: '明确失败' },
        { draft_id: 'd3', status: 'not_submitted', evidence: '仍在草稿箱' },
      ],
    }, 'verify')).toEqual([
      {
        draft_id: 'd1',
        status: 'published',
        douyin_product_id: 'dy-901',
        failure_reason: null,
        retryable: false,
        evidence_source: 'erp_verify_list',
        evidence_detail: '列表命中 dy-901',
      },
      {
        draft_id: 'd2',
        status: 'failed',
        douyin_product_id: null,
        failure_reason: '类目资质缺失',
        retryable: false,
        evidence_source: 'erp_explicit_failure',
        evidence_detail: '明确失败',
      },
      {
        draft_id: 'd3',
        status: 'pending',
        douyin_product_id: null,
        failure_reason: null,
        retryable: true,
        evidence_source: 'erp_verify_list',
        evidence_detail: '仍在草稿箱',
      },
      {
        draft_id: 'd4',
        status: 'unverified',
        douyin_product_id: null,
        failure_reason: null,
        retryable: false,
        evidence_source: 'erp_verify_list',
        evidence_detail: '单次已上架列表未查到该商品，无法确认上次提交是否生效，保持待核实。',
      },
    ]);

    expect(() => normalizePublishReceipts(['d1'], ['d1', 'd9'], 'verify')).toThrow('未审批商品');
    expect(() => normalizePublishReceipts(['d1'], {
      items: [
        { draft_id: 'd1', status: 'published' },
        { draft_id: 'd1', status: 'failed', reason: 'dup' },
      ],
    }, 'submit')).toThrow('重复商品记录');
  });

  it('builds in-progress and finalized reports including non-retryable failures', () => {
    const batch: PublishBatchRecord = {
      batch_id: 'b1',
      job_id: 'j1',
      supplier_shop_id: 'sup1',
      target_top_n: 10,
      draft_success_count: 3,
      draft_failed_count: 0,
      report_json: '{}',
      status: 'publishing',
      confirmed_by: 'owner',
      confirmed_at: '2026-12-03 00:00:00',
      published_at: null,
      error_msg: null,
    };
    const authorization: PublishAuthorizationRecord = {
      batch_id: 'b1',
      job_id: 'j1',
      target_shop_id: 'target-1',
      draft_ids: ['d1', 'd2', 'd3'],
      snapshot_draft_ids: ['d1', 'd2', 'd3'],
      authorized_by: 'owner',
      authorization_source: 'manual',
      authorized_at: '2026-12-03 00:00:00',
      updated_at: '2026-12-03 00:00:00',
    };
    const mkItem = (draft_id: string, overrides: Partial<PublishItemRecord>): PublishItemRecord => ({
      batch_id: 'b1',
      job_id: 'j1',
      draft_id,
      target_shop_id: 'target-1',
      status: 'pending',
      douyin_product_id: null,
      failure_reason: null,
      retryable: false,
      evidence_source: null,
      evidence_detail: null,
      reconciled_by: null,
      reconciled_at: null,
      updated_at: '2026-12-03 00:00:00',
      ...overrides,
    });

    const inProgress = buildPublishReport({
      job_id: 'j1',
      batches: [{
        batch,
        authorization,
        supplier_shop_name: '供货一店',
        items: [
          mkItem('d1', { status: 'published', douyin_product_id: 'dy-1' }),
          mkItem('d2', { status: 'failed', failure_reason: '违规', retryable: false }),
          mkItem('d3', { status: 'unverified' }),
        ],
      }],
    });
    expect(inProgress.status).toBe('in_progress');
    expect(inProgress.counts).toEqual({ total: 3, published: 1, failed: 1, unverified: 1, pending: 0 });
    expect(inProgress.finalized_at).toBeNull();
    expect(inProgress.shops[0]).toMatchObject({ target_shop_id: 'target-1', batch_ids: ['b1'] });

    expect(isPublishItemTerminal({ status: 'failed', retryable: true })).toBe(false);
    expect(isPublishItemTerminal({ status: 'failed', retryable: false })).toBe(true);

    const finalized = buildPublishReport({
      job_id: 'j1',
      batches: [{
        batch: { ...batch, status: 'published' },
        authorization,
        supplier_shop_name: '供货一店',
        items: [
          mkItem('d1', { status: 'published', douyin_product_id: 'dy-1' }),
          mkItem('d2', { status: 'failed', failure_reason: '违规', retryable: false }),
          mkItem('d3', { status: 'published', douyin_product_id: 'dy-3' }),
        ],
      }],
      now: '2026-12-03T12:00:00.000Z',
    });
    expect(finalized.status).toBe('finalized');
    expect(finalized.finalized_at).toBe('2026-12-03T12:00:00.000Z');
    expect(finalized.counts).toEqual({ total: 3, published: 2, failed: 1, unverified: 0, pending: 0 });
  });
});
