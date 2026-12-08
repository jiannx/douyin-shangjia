import { describe, expect, it } from 'vitest';
import {
  normalizeDraftIdList,
  parseScopeGrantInput,
  validatePublishScopes,
  type BatchDraftSnapshot,
  type PublishAuthorizationRecord,
} from '../../src/domain/publish-authorization.js';

function makeAuth(overrides: Partial<PublishAuthorizationRecord> = {}): PublishAuthorizationRecord {
  return {
    batch_id: 'batch-1',
    job_id: 'job-1',
    target_shop_id: 'shop-target-1',
    draft_ids: ['d1', 'd2'],
    snapshot_draft_ids: ['d1', 'd2'],
    authorized_by: 'owner-1',
    authorization_source: 'manual',
    authorized_at: '2026-12-03 00:00:00',
    updated_at: '2026-12-03 00:00:00',
    ...overrides,
  };
}

function makeBatch(overrides: Partial<BatchDraftSnapshot> = {}): BatchDraftSnapshot {
  return {
    batch_id: 'batch-1',
    supplier_shop_id: 'supplier-1',
    status: 'confirmed',
    erp: 'doudian',
    target_shop_id: 'shop-target-1',
    draft_ids: ['d1', 'd2'],
    ...overrides,
  };
}

describe('publish-authorization domain helpers', () => {
  it('validates and normalizes draft_ids lists', () => {
    expect(normalizeDraftIdList([' d1 ', 'd2'])).toEqual(['d1', 'd2']);
    expect(normalizeDraftIdList([])).toBeNull();
    expect(normalizeDraftIdList(['d1', 'd1'])).toBeNull();
    expect(normalizeDraftIdList(['d1', ''])).toBeNull();
    expect(normalizeDraftIdList([123])).toBeNull();
  });

  it('parses scoped approval grant payloads and rejects duplicates or invalid shapes', () => {
    expect(parseScopeGrantInput([
      { batch_id: ' batch-1 ', target_shop_id: ' target-a ', draft_ids: [' d1 ', 'd2'] },
      { batch_id: 'batch-2', target_shop_id: null },
    ])).toEqual([
      { batch_id: 'batch-1', target_shop_id: 'target-a', draft_ids: ['d1', 'd2'] },
      { batch_id: 'batch-2', target_shop_id: null },
    ]);

    expect(parseScopeGrantInput([])).toBeNull();
    expect(parseScopeGrantInput(null)).toBeNull();
    expect(parseScopeGrantInput([{ batch_id: 'b1' }, { batch_id: 'b1' }])).toBeNull();
    expect(parseScopeGrantInput([{ batch_id: 'b1', draft_ids: ['d1', 'd1'] }])).toBeNull();
    expect(parseScopeGrantInput([{ batch_id: 'b1', target_shop_id: '' }])).toBeNull();
  });

  it('allows full approval, subset approval without false drift, retries, and cancelled batches', () => {
    expect(validatePublishScopes({
      batches: [
        makeBatch({ status: 'confirmed' }),
        makeBatch({ batch_id: 'batch-cancelled', status: 'cancelled', draft_ids: ['c1'] }),
      ],
      authorizations: [
        makeAuth({ draft_ids: ['d1'], snapshot_draft_ids: ['d1', 'd2'] }),
      ],
      activeTargetShopId: 'shop-target-1',
    })).toEqual({
      ok: true,
      scopes: [
        {
          batch: makeBatch({ status: 'confirmed' }),
          authorization: makeAuth({ draft_ids: ['d1'], snapshot_draft_ids: ['d1', 'd2'] }),
        },
      ],
    });
  });

  it('detects added drafts after approval, target shop changes, unapproved batches, and missing authorized drafts', () => {
    expect(validatePublishScopes({
      batches: [makeBatch({ draft_ids: ['d1', 'd2', 'd3'] })],
      authorizations: [makeAuth({ draft_ids: ['d1'], snapshot_draft_ids: ['d1', 'd2'] })],
    })).toEqual({
      ok: false,
      drifts: [expect.objectContaining({
        batch_id: 'batch-1',
        reason: 'added_drafts',
        unapproved_draft_ids: ['d3'],
      })],
    });

    expect(validatePublishScopes({
      batches: [makeBatch({ target_shop_id: 'shop-target-2' })],
      authorizations: [makeAuth()],
    })).toEqual({
      ok: false,
      drifts: [expect.objectContaining({
        batch_id: 'batch-1',
        reason: 'target_shop_changed',
        expected_target_shop_id: 'shop-target-1',
        actual_target_shop_id: 'shop-target-2',
      })],
    });

    expect(validatePublishScopes({
      batches: [makeBatch()],
      authorizations: [makeAuth()],
      activeTargetShopId: 'shop-target-9',
    })).toEqual({
      ok: false,
      drifts: [expect.objectContaining({
        batch_id: 'batch-1',
        reason: 'target_shop_changed',
        expected_target_shop_id: 'shop-target-1',
        actual_target_shop_id: 'shop-target-9',
      })],
    });

    expect(validatePublishScopes({
      batches: [makeBatch({ batch_id: 'batch-2', status: 'drafted', draft_ids: ['x1'] })],
      authorizations: [makeAuth()],
    })).toEqual({
      ok: false,
      drifts: [expect.objectContaining({
        batch_id: 'batch-2',
        reason: 'unapproved_batch',
        unapproved_draft_ids: ['x1'],
      })],
    });

    expect(validatePublishScopes({
      batches: [makeBatch({ draft_ids: ['d1'] })],
      authorizations: [makeAuth({ draft_ids: ['d1', 'd2'], snapshot_draft_ids: ['d1', 'd2'] })],
    })).toEqual({
      ok: false,
      drifts: [expect.objectContaining({
        batch_id: 'batch-1',
        reason: 'missing_authorized_drafts',
        missing_draft_ids: ['d2'],
      })],
    });
  });
});
