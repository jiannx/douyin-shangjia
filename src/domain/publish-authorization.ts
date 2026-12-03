import type { PublishBatchStatus } from '../types.js';

export type PublishAuthorizationSource = 'manual' | 'auto';

export interface PublishScopeGrant {
  batch_id: string;
  target_shop_id?: string | null;
  draft_ids?: string[];
}

export interface PublishAuthorizationRecord {
  batch_id: string;
  job_id: string;
  target_shop_id: string | null;
  draft_ids: string[];
  snapshot_draft_ids: string[];
  authorized_by: string;
  authorization_source: PublishAuthorizationSource;
  authorized_at: string;
  updated_at: string;
}

export interface BatchDraftSnapshot {
  batch_id: string;
  supplier_shop_id: string;
  status: PublishBatchStatus;
  erp: 'miaoshou' | 'doudian';
  target_shop_id: string | null;
  draft_ids: string[];
}

export type ScopeDriftReason =
  | 'unapproved_batch'
  | 'added_drafts'
  | 'target_shop_changed'
  | 'missing_authorized_drafts';

export interface ScopeDrift {
  batch_id: string;
  reason: ScopeDriftReason;
  message: string;
  expected_target_shop_id?: string | null;
  actual_target_shop_id?: string | null;
  unapproved_draft_ids?: string[];
  missing_draft_ids?: string[];
}

/**
 * Validates and trims a non-empty list of unique non-empty draft IDs.
 */
export function normalizeDraftIdList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const trimmed: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const id = item.trim();
    if (!id) return null;
    trimmed.push(id);
  }
  if (new Set(trimmed).size !== trimmed.length) return null;
  return trimmed;
}

/**
 * Parses and validates external scoped publish grant payloads.
 */
export function parseScopeGrantInput(raw: unknown): PublishScopeGrant[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seenBatches = new Set<string>();
  const grants: PublishScopeGrant[] = [];

  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.batch_id !== 'string') return null;
    const batchId = record.batch_id.trim();
    if (!batchId || seenBatches.has(batchId)) return null;
    seenBatches.add(batchId);

    let targetShopId: string | null | undefined;
    if (Object.hasOwn(record, 'target_shop_id') && record.target_shop_id !== undefined) {
      if (record.target_shop_id === null) {
        targetShopId = null;
      } else if (typeof record.target_shop_id === 'string' && record.target_shop_id.trim()) {
        targetShopId = record.target_shop_id.trim();
      } else {
        return null;
      }
    }

    let draftIds: string[] | undefined;
    if (Object.hasOwn(record, 'draft_ids') && record.draft_ids !== undefined) {
      const normalized = normalizeDraftIdList(record.draft_ids);
      if (!normalized) return null;
      draftIds = normalized;
    }

    grants.push({
      batch_id: batchId,
      ...(targetShopId !== undefined && { target_shop_id: targetShopId }),
      ...(draftIds !== undefined && { draft_ids: draftIds }),
    });
  }

  return grants;
}

/**
 * Checks whether current active publish batches and target shop match saved authorizations.
 */
export function validatePublishScopes(input: {
  batches: readonly BatchDraftSnapshot[];
  authorizations: readonly PublishAuthorizationRecord[];
  activeTargetShopId?: string | null;
}):
  | { ok: true; scopes: Array<{ batch: BatchDraftSnapshot; authorization: PublishAuthorizationRecord }> }
  | { ok: false; drifts: ScopeDrift[] } {
  const activeBatches = input.batches.filter(batch => batch.status !== 'cancelled');
  const authByBatch = new Map(input.authorizations.map(auth => [auth.batch_id, auth]));
  const drifts: ScopeDrift[] = [];

  for (const batch of activeBatches) {
    const auth = authByBatch.get(batch.batch_id);
    if (!auth) {
      drifts.push({
        batch_id: batch.batch_id,
        reason: 'unapproved_batch',
        message: `检测到未获授权的铺货批次 ${batch.batch_id}，请重新确认。`,
        actual_target_shop_id: batch.target_shop_id,
        unapproved_draft_ids: [...batch.draft_ids],
      });
      continue;
    }

    if (batch.target_shop_id !== auth.target_shop_id) {
      drifts.push({
        batch_id: batch.batch_id,
        reason: 'target_shop_changed',
        message: `铺货批次 ${batch.batch_id} 的目标店铺已由 ${auth.target_shop_id ?? '未指定'} 变更为 ${batch.target_shop_id ?? '未指定'}，请重新确认。`,
        expected_target_shop_id: auth.target_shop_id,
        actual_target_shop_id: batch.target_shop_id,
      });
    } else if (
      input.activeTargetShopId !== undefined &&
      input.activeTargetShopId !== null &&
      (auth.target_shop_id !== null || batch.target_shop_id !== null) &&
      input.activeTargetShopId !== auth.target_shop_id
    ) {
      drifts.push({
        batch_id: batch.batch_id,
        reason: 'target_shop_changed',
        message: `当前目标店铺已由 ${auth.target_shop_id ?? '未指定'} 变更为 ${input.activeTargetShopId}，请重新确认。`,
        expected_target_shop_id: auth.target_shop_id,
        actual_target_shop_id: input.activeTargetShopId,
      });
    }

    const known = new Set(auth.snapshot_draft_ids);
    const added = batch.draft_ids.filter(id => !known.has(id));
    if (added.length) {
      drifts.push({
        batch_id: batch.batch_id,
        reason: 'added_drafts',
        message: `铺货批次 ${batch.batch_id} 新增未获授权商品（${added.join('、')}），请重新确认。`,
        unapproved_draft_ids: added,
      });
    }

    const current = new Set(batch.draft_ids);
    const missing = auth.draft_ids.filter(id => !current.has(id));
    if (missing.length) {
      drifts.push({
        batch_id: batch.batch_id,
        reason: 'missing_authorized_drafts',
        message: `铺货批次 ${batch.batch_id} 已授权商品缺失（${missing.join('、')}），请重新确认。`,
        missing_draft_ids: missing,
      });
    }
  }

  if (drifts.length > 0) {
    return { ok: false, drifts };
  }
  if (activeBatches.length === 0) {
    return {
      ok: false,
      drifts: [{
        batch_id: '',
        reason: 'unapproved_batch',
        message: '当前没有可执行的已授权铺货批次，请重新确认。',
      }],
    };
  }
  return {
    ok: true,
    scopes: activeBatches.map(batch => ({ batch, authorization: authByBatch.get(batch.batch_id)! })),
  };
}
