import type {
  PublishAuthorizationRecord,
  PublishBatchRecord,
  PublishBatchStatus,
} from '../types.js';

export type PublishItemStatus = 'pending' | 'submitted' | 'published' | 'failed' | 'unverified';

export type PublishItemEvidenceSource =
  | 'pre_submit_checkpoint'
  | 'erp_submit_receipt'
  | 'erp_verify_list'
  | 'erp_explicit_failure'
  | 'manual_reconciliation'
  | 'legacy_verified';

export interface PublishCheckpointRecord {
  batch_id: string;
  job_id: string;
  target_shop_id: string | null;
  draft_ids: string[];
  attempt_no: number;
  created_at: string;
  updated_at: string;
}

export interface PublishItemRecord {
  batch_id: string;
  job_id: string;
  draft_id: string;
  target_shop_id: string | null;
  status: PublishItemStatus;
  douyin_product_id: string | null;
  failure_reason: string | null;
  retryable: boolean;
  evidence_source: PublishItemEvidenceSource | null;
  evidence_detail: string | null;
  reconciled_by: string | null;
  reconciled_at: string | null;
  updated_at: string;
}

export interface PublishItemReceipt {
  draft_id: string;
  status: 'published' | 'failed' | 'unverified' | 'not_submitted';
  douyin_product_id?: string;
  reason?: string;
  retryable?: boolean;
  evidence?: string;
}

export interface PublishBatchExecutionResult {
  published_ids: string[];
  items?: PublishItemReceipt[];
}

export type VerifyPublishedResult =
  | string[]
  | {
      published_ids?: string[];
      items: PublishItemReceipt[];
    };

export interface NormalizedPublishItemOutcome {
  draft_id: string;
  status: 'published' | 'failed' | 'unverified' | 'pending';
  douyin_product_id: string | null;
  failure_reason: string | null;
  retryable: boolean;
  evidence_source: PublishItemEvidenceSource;
  evidence_detail: string;
}

export interface PublishReconciliationDecision {
  draft_id: string;
  decision: 'published' | 'failed' | 'failed_retryable' | 'not_submitted';
  douyin_product_id?: string;
  reason?: string;
  evidence: string;
}

export interface PublishReportItem {
  batch_id: string;
  supplier_shop_id: string;
  target_shop_id: string | null;
  draft_id: string;
  status: PublishItemStatus;
  douyin_product_id: string | null;
  failure_reason: string | null;
  retryable: boolean;
  evidence_source: PublishItemEvidenceSource | null;
  evidence_detail: string | null;
  reconciled_by: string | null;
  reconciled_at: string | null;
}

export interface PublishReportCounts {
  total: number;
  published: number;
  failed: number;
  unverified: number;
  pending: number;
}

export interface PublishReportBatchSummary {
  batch_id: string;
  supplier_shop_id: string;
  supplier_shop_name: string;
  target_shop_id: string | null;
  status: PublishBatchStatus;
  counts: PublishReportCounts;
  items: PublishReportItem[];
}

export interface PublishReportShopSummary {
  target_shop_id: string | null;
  batch_ids: string[];
  counts: PublishReportCounts;
  batches: PublishReportBatchSummary[];
}

export interface PublishReport {
  job_id: string;
  status: 'in_progress' | 'finalized';
  counts: PublishReportCounts;
  shops: PublishReportShopSummary[];
  batches: PublishReportBatchSummary[];
  items: PublishReportItem[];
  finalized_at: string | null;
}

/**
 * Validates ERP publish/verification responses and normalizes every authorized draft ID.
 */
export function normalizePublishReceipts(
  expectedDraftIds: readonly string[],
  raw: PublishBatchExecutionResult | VerifyPublishedResult,
  phase: 'submit' | 'verify',
): NormalizedPublishItemOutcome[] {
  const expectedSet = new Set(expectedDraftIds);
  const items = Array.isArray(raw) ? [] : raw.items ?? [];
  const publishedIds = Array.isArray(raw) ? raw : raw.published_ids ?? [];

  for (const id of publishedIds) {
    if (!expectedSet.has(id)) {
      throw new Error('ERP 核验结果含未审批商品');
    }
  }

  const itemMap = new Map<string, PublishItemReceipt>();
  for (const item of items) {
    if (!expectedSet.has(item.draft_id)) {
      throw new Error('ERP 核验结果含未审批商品');
    }
    if (itemMap.has(item.draft_id)) {
      throw new Error('ERP 核验结果含重复商品记录');
    }
    itemMap.set(item.draft_id, item);
  }

  const publishedSet = new Set(publishedIds);
  const phaseSource: PublishItemEvidenceSource = phase === 'submit' ? 'erp_submit_receipt' : 'erp_verify_list';
  const defaultPublishedDetail = phase === 'submit' ? '抖店提交回执确认已上架' : '已上架列表核验匹配到抖店商品';
  const defaultUnverifiedDetail = phase === 'verify'
    ? '单次已上架列表未查到该商品，无法确认上次提交是否生效，保持待核实。'
    : '提交回执未包含该商品，保持待核实。';

  return expectedDraftIds.map(draftId => {
    const receipt = itemMap.get(draftId);
    if (receipt) {
      switch (receipt.status) {
        case 'published':
          return {
            draft_id: draftId,
            status: 'published',
            douyin_product_id: receipt.douyin_product_id?.trim() || draftId,
            failure_reason: null,
            retryable: false,
            evidence_source: phaseSource,
            evidence_detail: receipt.evidence?.trim() || defaultPublishedDetail,
          };
        case 'failed': {
          const reason = receipt.reason?.trim() || '抖店返回发布失败';
          return {
            draft_id: draftId,
            status: 'failed',
            douyin_product_id: null,
            failure_reason: reason,
            retryable: Boolean(receipt.retryable),
            evidence_source: 'erp_explicit_failure',
            evidence_detail: receipt.evidence?.trim() || reason,
          };
        }
        case 'not_submitted':
          return {
            draft_id: draftId,
            status: 'pending',
            douyin_product_id: null,
            failure_reason: null,
            retryable: true,
            evidence_source: phaseSource,
            evidence_detail: receipt.evidence?.trim() || '核验确认上次未提交，可在原授权范围内重试',
          };
        case 'unverified':
          return {
            draft_id: draftId,
            status: 'unverified',
            douyin_product_id: null,
            failure_reason: null,
            retryable: false,
            evidence_source: phaseSource,
            evidence_detail: receipt.evidence?.trim() || defaultUnverifiedDetail,
          };
      }
    }

    if (publishedSet.has(draftId)) {
      return {
        draft_id: draftId,
        status: 'published',
        douyin_product_id: draftId,
        failure_reason: null,
        retryable: false,
        evidence_source: phaseSource,
        evidence_detail: defaultPublishedDetail,
      };
    }

    return {
      draft_id: draftId,
      status: 'unverified',
      douyin_product_id: null,
      failure_reason: null,
      retryable: false,
      evidence_source: phaseSource,
      evidence_detail: defaultUnverifiedDetail,
    };
  });
}

/**
 * Returns true when an item no longer needs verification, retry, or reconciliation.
 */
export function isPublishItemTerminal(item: Pick<PublishItemRecord, 'status' | 'retryable'>): boolean {
  return item.status === 'published' || (item.status === 'failed' && !item.retryable);
}

function summarizeReportItems(items: readonly PublishReportItem[]): PublishReportCounts {
  const counts: PublishReportCounts = { total: items.length, published: 0, failed: 0, unverified: 0, pending: 0 };
  for (const item of items) {
    if (item.status === 'published') counts.published += 1;
    else if (item.status === 'failed') counts.failed += 1;
    else if (item.status === 'unverified' || item.status === 'submitted') counts.unverified += 1;
    else counts.pending += 1;
  }
  return counts;
}

/**
 * Builds an in-progress or finalized publish report grouped by target shop and batch.
 */
export function buildPublishReport(input: {
  job_id: string;
  batches: Array<{
    batch: PublishBatchRecord;
    authorization: PublishAuthorizationRecord;
    supplier_shop_name: string;
    items: PublishItemRecord[];
  }>;
  existingFinalizedAt?: string | null;
  now?: string;
}): PublishReport {
  const batchSummaries: PublishReportBatchSummary[] = [];
  const allItems: PublishReportItem[] = [];
  const shopMap = new Map<string | null, PublishReportBatchSummary[]>();

  for (const entry of input.batches) {
    const byDraftId = new Map(entry.items.map(item => [item.draft_id, item]));
    const reportItems: PublishReportItem[] = entry.authorization.draft_ids.map(draftId => {
      const record = byDraftId.get(draftId);
      return {
        batch_id: entry.batch.batch_id,
        supplier_shop_id: entry.batch.supplier_shop_id,
        target_shop_id: entry.authorization.target_shop_id,
        draft_id: draftId,
        status: record?.status ?? 'pending',
        douyin_product_id: record?.douyin_product_id ?? null,
        failure_reason: record?.failure_reason ?? null,
        retryable: record?.retryable ?? false,
        evidence_source: record?.evidence_source ?? null,
        evidence_detail: record?.evidence_detail ?? null,
        reconciled_by: record?.reconciled_by ?? null,
        reconciled_at: record?.reconciled_at ?? null,
      };
    });
    const summary: PublishReportBatchSummary = {
      batch_id: entry.batch.batch_id,
      supplier_shop_id: entry.batch.supplier_shop_id,
      supplier_shop_name: entry.supplier_shop_name,
      target_shop_id: entry.authorization.target_shop_id,
      status: entry.batch.status,
      counts: summarizeReportItems(reportItems),
      items: reportItems,
    };
    batchSummaries.push(summary);
    allItems.push(...reportItems);
    const list = shopMap.get(entry.authorization.target_shop_id) ?? [];
    list.push(summary);
    shopMap.set(entry.authorization.target_shop_id, list);
  }

  const shops: PublishReportShopSummary[] = [...shopMap.entries()].map(([target_shop_id, batches]) => ({
    target_shop_id,
    batch_ids: batches.map(batch => batch.batch_id),
    counts: summarizeReportItems(batches.flatMap(batch => batch.items)),
    batches,
  }));

  const status: PublishReport['status'] =
    allItems.length > 0 && allItems.every(isPublishItemTerminal) ? 'finalized' : 'in_progress';
  const finalized_at = status === 'finalized'
    ? (input.existingFinalizedAt ?? input.now ?? new Date().toISOString())
    : null;

  return {
    job_id: input.job_id,
    status,
    counts: summarizeReportItems(allItems),
    shops,
    batches: batchSummaries,
    items: allItems,
    finalized_at,
  };
}
