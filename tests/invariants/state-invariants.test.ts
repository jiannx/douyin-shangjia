import { describe, expect, it } from 'vitest';
import { parseBatchId, parseDraftId, parseJobId, parseOfferId, parseSupplierShopId } from '../../src/domain/ids.js';
import { TaskStore } from '../../src/store/task-store.js';

/**
 * Deterministic PRNG (Mulberry32) so randomized state-machine runs are 100% reproducible.
 */
function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('P0: Branded ID boundary parsers', () => {
  it('validates and brands job/shop/offer/batch/draft IDs strictly at system boundaries', () => {
    expect(parseJobId('job_11111111-2222-3333-4444-555555555555')).toBe('job_11111111-2222-3333-4444-555555555555');
    expect(() => parseJobId('board_11111111-2222-3333-4444-555555555555')).toThrow();
    expect(() => parseJobId('not-a-job-id')).toThrow();

    expect(parseSupplierShopId(' shop_abc ')).toBe('shop_abc');
    expect(() => parseSupplierShopId('   ')).toThrow();

    expect(parseOfferId('1016023091513')).toBe('1016023091513');
    expect(() => parseOfferId('shop_abc')).toThrow();
    expect(() => parseOfferId('12345')).toThrow();

    expect(parseBatchId('batch-1')).toBe('batch-1');
    expect(() => parseBatchId('')).toThrow();

    expect(parseDraftId('draft-99')).toBe('draft-99');
    expect(() => parseDraftId('')).toThrow();
  });
});

describe('P0: State-machine invariants (seeded randomized property tests)', () => {
  it.each([
    ['M1_Discover', 'M3_Sourcing'],
    ['M3_Sourcing', 'M1_Discover'],
  ] as const)('admits %s independently of %s and serves each device in creation order', (module, otherModule) => {
    const store = new TaskStore(':memory:');
    try {
      const create = (jobId: string, stage: typeof module | typeof otherModule | 'M4_Enrich') =>
        store.createAndStartJob({ job_id: jobId, owner_id: 'test', raw_prompt: '', pipeline: [{ module: stage, params: {} }] });
      expect(create('device-owner', module).status).toBe('running');
      expect(create('other-owner', otherModule).status).toBe('running');
      expect(create('first-waiting', module).status).toBe('queued');
      expect(create('second-waiting', module).status).toBe('queued');
      store.updateJobStatus('device-owner', 'paused_captcha');
      expect(create('compute', 'M4_Enrich').status).toBe('running');
      expect(store.dequeueNextJob()).toBeNull();
      expect(store.listRecoverableStages(true).map(stage => stage.job_id)).toEqual(['other-owner', 'compute']);
      store.updateJobStatus('device-owner', 'done');
      expect(store.listRecoverableStages(true).map(stage => stage.job_id)).toEqual(['other-owner', 'first-waiting', 'compute']);
      expect(store.reserveStage({ job_id: 'second-waiting', module, step_index: 0 }).blocked_by_device)
        .toBeDefined();
      expect(store.dequeueNextJob()?.job_id).toBe('first-waiting');
      expect(store.getJob('second-waiting')?.status).toBe('queued');
      store.updateJobStatus('first-waiting', 'done');
      expect(store.dequeueNextJob()?.job_id).toBe('second-waiting');
    } finally {
      store.close();
    }
  });

  it('Invariant 1: never allows duplicate draft imports for an unresolved or already-drafted shop across randomized sequences', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const rand = createRng(seed);
      const store = new TaskStore(':memory:');
      try {
        const shops = ['shop_a', 'shop_b', 'shop_c'];
        const targetShop = 'doudian_target_1';
        const offers = ['1016023091511', '1016023091512', '1016023091513', '1016023091514'];

        for (const s of shops) {
          store.upsertSupplierShop({ shop_id: s, shop_url: `https://${s}.1688.com` });
        }

        const unresolvedShop = new Set<string>();
        const committedWholeShop = new Set<string>();
        const committedMatchedShop = new Set<string>();
        const attemptByKey = new Map<string, { mode: 'whole' | 'matched'; sourceIds: string[] }>();

        for (let step = 0; step < 30; step += 1) {
          const jobId = `job_00000000-0000-4000-8000-${String(seed * 100 + step).padStart(12, '0')}`;
          store.createJob({
            job_id: jobId,
            source: 'integration',
            owner_id: 'n8n',
            raw_prompt: '男装',
            pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian' } }],
          });
          store.updateJobStatus(jobId, 'running');

          const shopId = shops[Math.floor(rand() * shops.length)];
          const op = rand();

          if (op < 0.45) {
            const useMatched = rand() < 0.5;
            const picked = [offers[Math.floor(rand() * offers.length)]];
            const blockedForMatched = unresolvedShop.has(shopId) || committedWholeShop.has(shopId);
            const blockedForWhole = blockedForMatched || committedMatchedShop.has(shopId);

            if (useMatched) {
              expect(store.isShopAlreadyPublishedOrDrafted(shopId, targetShop, 'matched_offers')).toBe(blockedForMatched);
              if (blockedForMatched || store.isOfferCopyBlocked(targetShop, picked[0])) {
                expect(() => store.beginMatchedDraft(jobId, shopId, targetShop, picked)).toThrow();
              } else {
                store.beginMatchedDraft(jobId, shopId, targetShop, picked);
                unresolvedShop.add(shopId);
                attemptByKey.set(`${jobId}:${shopId}`, { mode: 'matched', sourceIds: picked });
                expect(store.isShopAlreadyPublishedOrDrafted(shopId, targetShop, 'matched_offers')).toBe(true);
                expect(store.isOfferCopyBlocked(targetShop, picked[0])).toBe(true);
                expect(store.isOfferCopyBlocked('doudian_target_2', picked[0])).toBe(false);
              }
            } else {
              expect(store.isShopAlreadyPublishedOrDrafted(shopId)).toBe(blockedForWhole);
              if (blockedForWhole) {
                expect(() => store.beginDraft(jobId, shopId, picked)).toThrow();
              } else {
                store.beginDraft(jobId, shopId, picked);
                unresolvedShop.add(shopId);
                attemptByKey.set(`${jobId}:${shopId}`, { mode: 'whole', sourceIds: picked });
                expect(store.isShopAlreadyPublishedOrDrafted(shopId)).toBe(true);
                expect(store.isShopAlreadyPublishedOrDrafted(shopId, targetShop, 'matched_offers')).toBe(true);
              }
            }
          } else if (attemptByKey.size > 0) {
            const entries = [...attemptByKey.entries()];
            const [key, info] = entries[Math.floor(rand() * entries.length)];
            const [attemptJobId, attemptShopId] = key.split(':');
            store.updateJobStatus(attemptJobId, 'awaiting_reconciliation', { current_step: 0 });
            const allFailed = rand() < 0.5;

            if (info.mode === 'matched') {
              const items = info.sourceIds.map(id =>
                allFailed
                  ? { source_id: id, status: 'failed', detail: '缺图' }
                  : { source_id: id, status: 'draft', product_id: `draft_${id}` },
              );
              const ok = store.reconcileMatchedDraftReceipt(attemptJobId, attemptShopId, targetShop, items);
              expect(ok).toBe(true);
            } else {
              const ok = store.reconcileDraftReceipt(
                attemptJobId,
                attemptShopId,
                info.sourceIds,
                allFailed ? [] : [`draft_${info.sourceIds[0]}`],
              );
              expect(ok).toBe(true);
            }
            attemptByKey.delete(key);
            unresolvedShop.delete(attemptShopId);
            if (!allFailed) {
              if (info.mode === 'whole') committedWholeShop.add(attemptShopId);
              else committedMatchedShop.add(attemptShopId);
            }

            // Invariant check immediately after reconciliation
            expect(store.isShopAlreadyPublishedOrDrafted(attemptShopId)).toBe(
              unresolvedShop.has(attemptShopId) || committedWholeShop.has(attemptShopId) || committedMatchedShop.has(attemptShopId),
            );
            expect(store.isShopAlreadyPublishedOrDrafted(attemptShopId, targetShop, 'matched_offers')).toBe(
              unresolvedShop.has(attemptShopId) || committedWholeShop.has(attemptShopId),
            );
            // Completed matched_offers attempts on targetShop never leak to an unrelated target shop.
            if (!unresolvedShop.has(attemptShopId) && !committedWholeShop.has(attemptShopId)) {
              expect(store.isShopAlreadyPublishedOrDrafted(attemptShopId, 'doudian_target_2', 'matched_offers')).toBe(false);
            }
          }
        }
      } finally {
        store.close();
      }
    }
  });

  it('Invariant 2: never marks an M5b_Publish job done while any publish batch remains unverified/unpublished', () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const rand = createRng(seed + 1000);
      const store = new TaskStore(':memory:');
      try {
        const jobId = `job_10000000-0000-4000-8000-${String(seed).padStart(12, '0')}`;
        store.createJob({
          job_id: jobId,
          source: 'integration',
          owner_id: 'n8n',
          raw_prompt: '夹克',
          pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian' } }],
        });

        const batchCount = 1 + Math.floor(rand() * 3);
        const batchIds: string[] = [];
        for (let i = 0; i < batchCount; i += 1) {
          const shopId = `shop_${seed}_${i}`;
          const batchId = `batch_${seed}_${i}`;
          batchIds.push(batchId);
          store.upsertSupplierShop({ shop_id: shopId, shop_url: `https://${shopId}.1688.com` });
          store.createPublishBatch({
            batch_id: batchId,
            job_id: jobId,
            supplier_shop_id: shopId,
            draft_success_count: 1,
            draft_failed_count: 0,
            report_json: { erp: 'doudian', draft_ids: [`d_${i}`] },
          });
        }

        store.updateJobStatus(jobId, 'awaiting_publish_confirm', { current_step: 1 });
        expect(store.resolveDraftApproval(jobId, batchIds, 'n8n', true)).toBe(true);

        const req = store.reserveStage({ job_id: jobId, module: 'M5b_Publish', step_index: 1 });
        const { attempt } = store.startStage(req);

        // Publish a strict subset first -> completing M5b_Publish MUST throw!
        const publishSubset = Math.floor(rand() * batchCount);
        for (let i = 0; i < publishSubset; i += 1) {
          store.recordVerified(batchIds[i], [`d_${i}`]);
          store.updatePublishBatchStatus(batchIds[i], 'published');
        }

        expect(() =>
          store.completeStage(
            { job_id: jobId, step_index: req.step_index, module: 'M5b_Publish', status: 'done', summary: {} },
            false,
            attempt,
          ),
        ).toThrow('存在未核验的发布批次');
        expect(store.getJob(jobId)?.status).not.toBe('done');

        // Publish remaining batches -> now completing M5b_Publish MUST succeed
        for (let i = publishSubset; i < batchCount; i += 1) {
          store.recordVerified(batchIds[i], [`d_${i}`]);
          store.updatePublishBatchStatus(batchIds[i], 'published');
        }
        store.completeStage(
          { job_id: jobId, step_index: req.step_index, module: 'M5b_Publish', status: 'done', summary: {} },
          false,
          attempt,
        );
        expect(store.getJob(jobId)?.status).toBe('done');
      } finally {
        store.close();
      }
    }
  });

  it('Invariant 4: M1 discovery timeout and cancelled jobs never leave stale running/paused locks', () => {
    const store = new TaskStore(':memory:');
    try {
      const jobId = 'job_30000000-0000-4000-8000-000000000001';
      store.createJob({
        job_id: jobId,
        source: 'integration',
        owner_id: 'n8n',
        raw_prompt: '夹克',
        pipeline: [{ module: 'M1_Discover', params: { keyword: '夹克', time_limit_minutes: 1 } }],
      });
      store.enqueueOrStartJob(jobId);
      const req = store.reserveStage({ job_id: jobId, module: 'M1_Discover', step_index: 0 });
      const { attempt } = store.startStage(req);
      store.beginDiscoveryProgress(jobId, 0); // immediately expired deadline

      store.completeStage(
        {
          job_id: jobId,
          step_index: 0,
          module: 'M1_Discover',
          status: 'paused_captcha',
          summary: { reason: 'security_verification' },
        },
        false,
        attempt,
      );
      expect(store.getJob(jobId)?.status).toBe('paused_captcha');

      store.expireWaitingDiscovery(false);
      expect(store.getJob(jobId)?.status).toBe('failed');
      expect(store.getDiscoveryProgress(jobId)?.finished_at_ms).not.toBeNull();

      // Cancelled job must never be re-entered via stage reservation
      const cancelledId = 'job_30000000-0000-4000-8000-000000000002';
      store.createJob({
        job_id: cancelledId,
        source: 'integration',
        owner_id: 'n8n',
        raw_prompt: '衬衫',
        pipeline: [{ module: 'M1_Discover', params: { keyword: '衬衫' } }],
      });
      store.updateJobStatus(cancelledId, 'cancelled');
      expect(() => store.reserveStage({ job_id: cancelledId, module: 'M1_Discover', step_index: 0 })).toThrow('任务已取消');
    } finally {
      store.close();
    }
  });
});
