import type { DraftReport, StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';
import type { StageExecutionContext } from './device-runner.js';
import { CaptchaDetectedError, StageCancelledError, type DraftShopResult, type WebAutomationAdapter } from './stage-adapters.js';
import { measureErpBatch, type ErpBatchTiming } from './stage-metrics.js';
import {
  buildDraftReportSummary,
  MatchedDraftPreSubmitConflictError, matchedDraftResult, planMatchedOfferChunks, splitMatchedOfferReceipts,
  type DraftReportShopEntry,
  type OfferCopyReceipt,
} from '../domain/offer-copy.js';
import { validatePublishScopes, type BatchDraftSnapshot } from '../domain/publish-authorization.js';
import {
  isPublishItemTerminal,
  normalizePublishReceipts,
} from '../domain/publish-verification.js';

export async function runM5aDraft(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
  contextOrSignal?: AbortSignal | Partial<StageExecutionContext>,
): Promise<StageRunResult> {
  const signal = contextOrSignal && 'aborted' in contextOrSignal ? contextOrSignal : contextOrSignal?.signal;
  const context = contextOrSignal && !('aborted' in contextOrSignal) ? contextOrSignal : undefined;
  const run1688 = context?.with1688Lock ?? (<T>(fn: () => Promise<T>) => fn());
  const runErpWrite = context?.withErpWriteSlot ?? (<T>(fn: () => Promise<T>) => fn());

  const topN = Number(req.params.top_n ?? 30);
  const erp = req.params.erp === 'doudian' ? 'doudian' : 'miaoshou';
  const copyMode = req.params.copy_mode;
  const useShopTopOffers = erp === 'doudian' && copyMode === 'shop_top_offers';
  const useMatchedOffers = copyMode === 'matched_offers';
  const useOfferCopy = useMatchedOffers || useShopTopOffers;
  const resolvedCopyMode: 'matched_offers' | 'shop_top_offers' | 'whole_shop' =
    copyMode === 'matched_offers' || copyMode === 'shop_top_offers' || copyMode === 'whole_shop'
      ? copyMode
      : 'whole_shop';
  const job = store.getJob(req.job_id);
  const jobTargetShop = job?.target_shop_id?.trim() || '';
  const paramTargetShop = typeof req.params.target_shop_id === 'string' ? req.params.target_shop_id.trim() : '';
  if (jobTargetShop && paramTargetShop && jobTargetShop !== paramTargetShop) {
    throw new Error(`任务目标店铺（${jobTargetShop}）与草稿阶段参数（${paramTargetShop}）不一致`);
  }
  const requestedTargetShop = jobTargetShop || paramTargetShop || undefined;
  const expectedLocation: 'draft' | 'off_shelf' =
    job?.publish_policy === 'manual_review' || job?.publish_policy === 'auto' ? 'off_shelf' : 'draft';
  const qualifiedShops = store.listQualifiedShopsForJob(req.job_id);

  const warnings: string[] = [];
  const canMonitor = erp === 'doudian' && useOfferCopy && Boolean(web.checkMatchedOffersStatus);
  const finalizeUnknown = !canMonitor && job?.publish_policy === 'draft_only';
  const monitor = canMonitor ? store.copyMonitor(req.job_id) : undefined;
  let progress = monitor?.items ?? [];
  let checkedLog = false;

  type Shop = (typeof qualifiedShops)[number];
  type Batch = ReturnType<TaskStore['listJobPublishBatches']>[number];
  const results = new Map<string, { draft: DraftShopResult; batchId: string; batchCancelled: boolean }>();
  const newShops: Shop[] = [];
  let mergedChunksCount = 0;
  let batchedShopsCount = 0;
  const copyTimings: ErpBatchTiming[] = [];
  const batchingSummary = () => ({
    merged_chunks_count: mergedChunksCount, batched_shops_count: batchedShopsCount,
    erp_batches: copyTimings,
  });

  const formatShopLabel = (shopId: string) => {
    const name = store.getSupplierShop(shopId)?.shop_name?.trim();
    return name ? `${name}（${shopId}）` : shopId;
  };

  const pendingMatchedReview = (kind: 'existing' | 'incomplete' | 'error', detail = ''): StageRunResult | undefined => {
    const pending = store.listPendingDraftAttempts(req.job_id);
    if (!pending.length) {
      if (canMonitor) store.clearCopyMonitor(req.job_id);
      return;
    }
    const shops = pending.map(({ shopId, sourceIds }) => ({ shop_id: shopId, source_ids: sourceIds }));
    const itemDesc = pending.map(({ shopId, sourceIds }) =>
      `${formatShopLabel(shopId)} 的 1688 商品 ${sourceIds.join('、')}`).join('；');
    const pendingIds = new Set(pending.flatMap(entry => entry.sourceIds));
    const conflict = /已被直接上架|意外上架|重复|不一致|不匹配|冲突/.test(detail);
    const next = canMonitor ? store.updateCopyMonitor(req.job_id,
      progress.filter(item => pendingIds.has(item.source_id)), checkedLog, conflict) : undefined;
    let errorMsg = `已提交复制到店长搬家（${itemDesc}），结果待同步。可查看「批量复制日志」。${detail}`;
    if (conflict) errorMsg = `复制结果异常，请核对店长搬家批量复制日志。${detail}`;
    else if (next === null) errorMsg = '已停止自动监测，重新同步后可继续。';
    else if (next) errorMsg = kind === 'error'
      ? `同步暂时失败，将自动重试。${detail}`
      : '已提交复制到店长搬家，正在自动同步复制结果。';
    return {
      job_id: req.job_id, module: req.module, step_index: req.step_index, status: 'awaiting_reconciliation',
      summary: { shop_id: shops[0].shop_id, pending_shops: shops, warnings, ...batchingSummary(),
        ...(next !== undefined && { copy_monitoring: Boolean(next), message: errorMsg }) },
      error_msg: errorMsg,
    };
  };

  const buildUnverifiedItems = (sourceIds: readonly string[], detail: string): OfferCopyReceipt[] =>
    sourceIds.map(source_id => ({ source_id, status: 'unverified', detail }));

  const saveDraft = (shop: Shop, draft: DraftShopResult, existing?: Batch, hasReceipt = false, updatedByRefresh = false) => {
    const draftIds: unknown = draft.draft_ids;
    if (!Array.isArray(draftIds) || !draftIds.every(id => typeof id === 'string' && id.trim().length > 0) ||
        new Set(draftIds).size !== draft.draft_success_count || draftIds.length !== draft.draft_success_count) return false;

    const batchId = existing?.batch_id ?? `${req.job_id}_shop_${shop.shop_id}`;
    const reportJson = {
      shop_name: shop.shop_name,
      warnings: draft.warnings,
      erp,
      draft_ids: draftIds,
      target_shop_id: draft.target_shop_id,
      ...(useOfferCopy && { expected_location: expectedLocation }),
      items: draft.items,
    };
    if (!existing && !hasReceipt) store.finishDraft(req.job_id, shop.shop_id, draft, resolvedCopyMode);
    if (draftIds.length && !existing) {
      store.createPublishBatch({
        batch_id: batchId,
        job_id: req.job_id,
        supplier_shop_id: shop.shop_id,
        target_top_n: topN,
        draft_success_count: draft.draft_success_count,
        draft_failed_count: draft.draft_failed_count,
        report_json: reportJson,
      });
    } else if (existing && updatedByRefresh && existing.status === 'drafted' && !existing.confirmed_at) {
      store.updateDraftPublishBatch(existing.batch_id, {
        draft_success_count: draft.draft_success_count,
        draft_failed_count: draft.draft_failed_count,
        report_json: reportJson,
      });
    }
    results.set(shop.shop_id, { draft, batchId, batchCancelled: existing?.status === 'cancelled' });
    warnings.push(...(draft.warnings ?? []));
    return true;
  };

  const skipProcessedShop = (shopId: string) => {
    store.rejectQualifiedItemsForProcessedShop(req.job_id, shopId);
    warnings.push(`店铺 ${shopId} 已由其他任务处理，跳过采集`);
  };

  const refreshIntent = useOfferCopy ? store.latestDraftRefreshIntent(req.job_id, req.step_index) : { refresh: false, fromDone: false };
  const refreshedShops = new Set<string>();
  if (useOfferCopy && (refreshIntent.refresh || monitor) && web.checkMatchedOffersStatus) {
    const pendingAttempts = store.listPendingDraftAttempts(req.job_id);
    if (pendingAttempts.length) {
      const firstAttempt = store.draftAttempt(req.job_id, pendingAttempts[0]!.shopId);
      const attemptTarget = typeof firstAttempt?.target_shop_id === 'string' ? firstAttempt.target_shop_id.trim() : '';
      const targetShopId =
        attemptTarget ||
        requestedTargetShop ||
        web.matchedOfferTarget?.(requestedTargetShop) ||
        '';
      if (!targetShopId) throw new Error('缺少待核实复制任务的目标店铺');
      if (requestedTargetShop && targetShopId !== requestedTargetShop) {
        throw new Error(`当前 ERP 目标店铺（${targetShopId}）与任务授权目标店铺（${requestedTargetShop}）不一致`);
      }
      const previous = new Map(progress.map(item => [item.source_id, item]));
      const toCheck: Array<{ sourceId: string; productId?: string }> = [];
      for (const entry of pendingAttempts) {
        const attempt = store.draftAttempt(req.job_id, entry.shopId);
        if (attempt?.target_shop_id && attempt.target_shop_id !== targetShopId) throw new Error('待同步的目标店铺不一致');
        for (const sourceId of entry.sourceIds) {
          const saved = previous.get(sourceId);
          if (!saved || saved.status === 'unverified') {
            toCheck.push({ sourceId, ...(saved?.product_id && { productId: saved.product_id }) });
          }
        }
      }
      try {
        checkedLog = true;
        const checked = !toCheck.length ? [] : await runErpWrite(() =>
          web.checkMatchedOffersStatus!({
            jobId: req.job_id,
            targetShopId,
            targetStatus: expectedLocation,
            items: toCheck,
            baseline: monitor?.baseline,
          }),
        );
        const requested = new Set(toCheck.map(item => item.sourceId));
        for (const item of checked) {
          const knownId = previous.get(item.source_id)?.product_id;
          if (!requested.has(item.source_id) || (knownId && item.product_id && knownId !== item.product_id)) {
            throw new Error(`1688 商品 ${item.source_id} 的复制记录与上次查询不一致`);
          }
        }
        const returned = new Set(checked.map(item => item.source_id));
        const pendingIds = new Set(pendingAttempts.flatMap(entry => entry.sourceIds));
        const merged = [...progress.filter(item => pendingIds.has(item.source_id) && !returned.has(item.source_id)), ...checked];
        const byShop = splitMatchedOfferReceipts(pendingAttempts, merged);
        const productIds = merged.flatMap(item => item.product_id ? [item.product_id] : []);
        if (new Set(productIds).size !== productIds.length) throw new Error('复制日志存在重复抖店商品 ID');
        progress = merged;
        for (const { shopId, sourceIds } of pendingAttempts) {
          const shopItems = byShop.get(shopId) ?? [];
          if (shopItems.some(item => item.status === 'unverified')) continue;
          const receipt = matchedDraftResult(targetShopId, sourceIds, shopItems, { expectedLocation });
          if (receipt) {
            store.finishDraft(req.job_id, shopId, receipt, resolvedCopyMode);
            refreshedShops.add(shopId);
          }
        }
      } catch (error) {
        if (error instanceof CaptchaDetectedError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        const pending = pendingMatchedReview('error', reason);
        if (pending) return pending;
        throw error;
      }
    } else if (refreshIntent.fromDone) {
      const attempts = store.listJobDraftAttempts(req.job_id);
      const checkCandidates: Array<{
        shopId: string;
        targetShopId: string;
        sourceIds: string[];
        existingItems: OfferCopyReceipt[];
      }> = [];
      const toCheck: Array<{ sourceId: string; productId?: string }> = [];
      for (const attempt of attempts) {
        if (!attempt.receipt) continue;
        const targetShopId =
          attempt.target_shop_id?.trim() ||
          requestedTargetShop ||
          web.matchedOfferTarget?.(requestedTargetShop) ||
          '';
        if (!targetShopId) continue;
        const sourceIds = JSON.parse(attempt.source_ids) as string[];
        const parsed = JSON.parse(attempt.receipt) as { items?: OfferCopyReceipt[] };
        const existingItems = Array.isArray(parsed.items) ? parsed.items : [];
        const needCheck = existingItems.filter(item => item.status === 'under_review' || item.status === 'unverified');
        if (!needCheck.length) continue;
        checkCandidates.push({ shopId: attempt.shop_id, targetShopId, sourceIds, existingItems });
        for (const item of needCheck) {
          toCheck.push({ sourceId: item.source_id, ...(item.product_id && { productId: item.product_id }) });
        }
      }
      if (toCheck.length && checkCandidates.length) {
        const targetShopId = checkCandidates[0]!.targetShopId;
        const checked = await runErpWrite(() =>
          web.checkMatchedOffersStatus!({
            jobId: req.job_id,
            targetShopId,
            targetStatus: expectedLocation,
            items: toCheck,
          }),
        );
        const checkedBySource = new Map(checked.map(item => [item.source_id, item]));
        for (const candidate of checkCandidates) {
          const mergedItems = candidate.existingItems.map(item =>
            item.status === 'under_review' || item.status === 'unverified'
              ? (checkedBySource.get(item.source_id) ?? item)
              : item,
          );
          const updatedReceipt = matchedDraftResult(candidate.targetShopId, candidate.sourceIds, mergedItems, {
            expectedLocation,
          });
          if (updatedReceipt) {
            store.finishDraft(req.job_id, candidate.shopId, updatedReceipt, resolvedCopyMode);
            refreshedShops.add(candidate.shopId);
          }
        }
      }
    }
  }

  if (useOfferCopy) {
    const pending = pendingMatchedReview(refreshIntent.refresh ? 'incomplete' : 'existing');
    if (pending) return pending;
  }
  const existingBatches = store.listJobPublishBatches(req.job_id);
  for (const shop of qualifiedShops) {
    if (signal?.aborted) throw new StageCancelledError();
    const existing = existingBatches.find(batch => batch.supplier_shop_id === shop.shop_id);
    const attempt = store.draftAttempt(req.job_id, shop.shop_id);
    if (!existing && !attempt && store.isShopAlreadyPublishedOrDrafted(shop.shop_id, requestedTargetShop, resolvedCopyMode)) {
      skipProcessedShop(shop.shop_id);
      continue;
    }
    const pendingReview = (message: string): StageRunResult => ({
      job_id: req.job_id, module: req.module, step_index: req.step_index,
      status: 'awaiting_reconciliation',
      summary: { shop_id: shop.shop_id, ...(useOfferCopy && batchingSummary()) }, error_msg: message,
    });
    if (!existing && attempt && !attempt.receipt) {
      const sourceList = (JSON.parse(String(attempt.source_ids)) as string[]).join('、');
      return (useOfferCopy && pendingMatchedReview('existing')) ||
        pendingReview(`供货店 ${formatShopLabel(shop.shop_id)} 上次已提交复制（1688 商品 ${sourceList}），但尚未确认结果。可到店长搬家「批量复制日志」或抖店「全部商品」查看，或点击「直接生成最终报告并结束」。`);
    }
    let draft: DraftShopResult;
    if (existing && !(refreshedShops.has(shop.shop_id) && attempt?.receipt)) {
      draft = { ...JSON.parse(existing.report_json ?? '{}'), draft_success_count: existing.draft_success_count,
        draft_failed_count: existing.draft_failed_count };
    } else if (attempt?.receipt) {
      draft = JSON.parse(String(attempt.receipt));
    } else if (useOfferCopy) {
      newShops.push(shop);
      continue;
    } else {
      try {
        draft = await runErpWrite(() => web.draftTopProducts({ jobId: req.job_id, shopId: shop.shop_id, shopUrl: shop.shop_url, topN, erp,
          beforeSave: ids => store.beginDraft(req.job_id, shop.shop_id, ids) }));
      } catch (error) {
        const pending = store.draftAttempt(req.job_id, shop.shop_id);
        if (pending) {
          const sourceList = (JSON.parse(String(pending.source_ids)) as string[]).join('、');
          const reason = error instanceof Error ? error.message : String(error);
          return pendingReview(`供货店 ${formatShopLabel(shop.shop_id)} 已提交复制（1688 商品 ${sourceList}），但查询结果时中断（${reason}）。可到店长搬家「批量复制日志」或抖店「全部商品」查看，或点击「直接生成最终报告并结束」。`);
        }
        if (store.isShopAlreadyPublishedOrDrafted(shop.shop_id, requestedTargetShop, resolvedCopyMode)) {
          skipProcessedShop(shop.shop_id);
          continue;
        }
        throw error;
      }
    }
    if (!saveDraft(shop, draft, existing, Boolean(attempt?.receipt), refreshedShops.has(shop.shop_id))) {
      return pendingReview(`供货店 ${formatShopLabel(shop.shop_id)} 返回的草稿商品 ID 核对不一致，请到抖店「全部商品」确认实际复制结果，或点击「直接生成最终报告并结束」。`);
    }
  }

  if (newShops.length) {
    if (!web.matchedOfferTarget || !web.draftMatchedOffers) throw new Error('当前 ERP 未启用按商品链接复制');
    const targetShopId = requestedTargetShop
      ? web.matchedOfferTarget(requestedTargetShop)
      : web.matchedOfferTarget();
    if (requestedTargetShop && targetShopId !== requestedTargetShop) {
      throw new Error(`当前 ERP 目标店铺（${targetShopId}）与任务授权目标店铺（${requestedTargetShop}）不一致`);
    }
    const rawSize = process.env.DOUDIAN_MATCHED_COPY_BATCH_SIZE?.trim() ?? '';
    const size = /^\d+$/.test(rawSize) ? Number(rawSize) : 0;
    const maxChunkOffers = size >= 1 && size <= 50 ? size : 20;
    const mergeShops = process.env.DOUDIAN_MATCHED_COPY_MERGE_SHOPS !== 'false';
    const shopsById = new Map(newShops.map(shop => [shop.shop_id, shop]));
    const assigned = new Set<string>();
    const backupOffersByShop = new Map<string, string[]>();
    const backfillRounds = new Map<string, number>();
    let remaining: Array<{ shopId: string; sourceIds: string[] }> = [];
    for (const shop of newShops) {
      if (signal?.aborted) throw new StageCancelledError();
      let offers: string[];
      let matchedFallback: string[] = [];
      if (useShopTopOffers) {
        if (!web.list1688ShopTopOffers) throw new Error('当前浏览器适配器不支持读取 1688 供货店销量商品');
        if (!shop.shop_url) throw new Error(`供货店 ${shop.shop_id} 缺少有效的 1688 店铺链接`);
        const fetchLimit = Math.min(100, topN + 4);
        offers = await run1688(() =>
          web.list1688ShopTopOffers!({ jobId: req.job_id, shopId: shop.shop_id, shopUrl: shop.shop_url, topN: fetchLimit }),
        );
        matchedFallback = store.listQualifiedOfferIds(req.job_id, shop.shop_id);
      } else {
        offers = store.listQualifiedOfferIds(req.job_id, shop.shop_id);
      }
      offers = [...new Set(offers)];
      const available = offers.filter(id => !assigned.has(id) && !store.isOfferCopyBlocked(targetShopId, id));
      const sourceIds = available.slice(0, topN);
      if (useShopTopOffers) {
        const chosen = new Set(sourceIds);
        const backups = [...new Set([...matchedFallback, ...available.slice(topN)])]
          .filter(id => !chosen.has(id) && !assigned.has(id) && !store.isOfferCopyBlocked(targetShopId, id));
        if (backups.length) backupOffersByShop.set(shop.shop_id, backups);
      }
      if (offers.length !== available.length) {
        warnings.push(`店铺 ${shop.shop_id} 有重复、已复制或提交待核对的商品`);
      }
      if (!offers.length) warnings.push(`店铺 ${shop.shop_id} 缺少可复制的 1688 商品 ID`);
      sourceIds.forEach(id => assigned.add(id));
      if (sourceIds.length) remaining.push({ shopId: shop.shop_id, sourceIds });
    }

    const targetStatus: 'draft' | 'off_shelf' = expectedLocation;
    // Every iteration removes a submitted chunk or at least one conflicting shop or source.
    while (remaining.length) {
      if (signal?.aborted) throw new StageCancelledError();
      const pending = pendingMatchedReview('existing');
      if (pending) return pending;
      const [chunk] = planMatchedOfferChunks(remaining, maxChunkOffers, mergeShops);
      let reserved = false;
      try {
        const sourceIds = chunk.flatMap(entry => entry.sourceIds);
        const items = await runErpWrite(() => measureErpBatch(copyTimings, {
          operation: 'copy', target_shop_id: targetShopId, shop_count: chunk.length, item_count: sourceIds.length,
        }, checkpoint => web.draftMatchedOffers!({
          jobId: req.job_id, targetShopId, sourceIds,
          ...(targetStatus === 'off_shelf' && { targetStatus }),
          beforeSave: (baseline, skipped) => {
            progress = skipped ?? [];
            checkedLog = false;
            store.beginMatchedDraftBatch(req.job_id, targetShopId, chunk, resolvedCopyMode,
              canMonitor ? { baseline, skipped } : undefined);
            checkpoint();
            reserved = true;
            if (chunk.length > 1) {
              mergedChunksCount += 1;
              batchedShopsCount += chunk.length;
            }
          },
        })));
        if (!reserved) {
          if (items.length !== sourceIds.length || !items.every(item => item.status === 'failed')) {
            throw new Error('店长搬家未返回提交确认记录');
          }
          const byShop = splitMatchedOfferReceipts(chunk, items);
          const nextEntries: Array<{ shopId: string; sourceIds: string[] }> = [];
          for (const { shopId, sourceIds: chunkSources } of chunk) {
            const shopItems = byShop.get(shopId) ?? [];
            const round = backfillRounds.get(shopId) ?? 0;
            const pool = useShopTopOffers ? (backupOffersByShop.get(shopId) ?? []) : [];
            const nextOffers: string[] = [];
            if (useShopTopOffers && round < 3) {
              while (pool.length && nextOffers.length < chunkSources.length) {
                const candidateId = pool.shift()!;
                if (assigned.has(candidateId) || store.isOfferCopyBlocked(targetShopId, candidateId)) continue;
                assigned.add(candidateId);
                nextOffers.push(candidateId);
              }
            }
            if (nextOffers.length) {
              backfillRounds.set(shopId, round + 1);
              for (const failedItem of shopItems) {
                warnings.push(`1688 商品 ${failedItem.source_id} 已被跳过或无法复制（${failedItem.detail ?? '未知原因'}），已自动改试本店其他热销商品`);
              }
              nextEntries.push({ shopId, sourceIds: nextOffers });
            } else {
              const receipt = matchedDraftResult(targetShopId, chunkSources, shopItems, {
                expectedLocation,
              });
              if (receipt) saveDraft(shopsById.get(shopId)!, receipt, undefined, true);
            }
          }
          remaining = [...nextEntries, ...remaining.slice(chunk.length)];
          continue;
        }
        const byShop = splitMatchedOfferReceipts(chunk, items);
        progress = items;
        for (const { shopId, sourceIds } of chunk) {
          let shopItems = byShop.get(shopId);
          if (canMonitor && shopItems?.some(item => item.status === 'unverified')) continue;
          if (finalizeUnknown && (!shopItems || shopItems.length < sourceIds.length)) {
            const existingItems = shopItems ?? [];
            const presentSources = new Set(existingItems.map(item => item.source_id));
            shopItems = [
              ...existingItems,
              ...buildUnverifiedItems(
                sourceIds.filter(sourceId => !presentSources.has(sourceId)),
                '暂未从复制日志和草稿箱核实，可点击「重新查询复制结果」再次核实',
              ),
            ];
          }
          const receipt = matchedDraftResult(targetShopId, sourceIds, shopItems, {
            expectedLocation,
          });
          if (receipt) saveDraft(shopsById.get(shopId)!, receipt);
        }
        const incomplete = pendingMatchedReview('incomplete');
        if (incomplete) return incomplete;
        remaining = remaining.slice(chunk.length);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const isOnlineViolation = reason.includes('已被直接上架') || reason.includes('意外上架');
        if (error instanceof CaptchaDetectedError) throw error;
        if (reserved && finalizeUnknown && !isOnlineViolation) {
          for (const { shopId, sourceIds: chunkSources } of chunk) {
            if (store.draftAttempt(req.job_id, shopId)?.receipt) continue;
            const unverifiedItems = buildUnverifiedItems(
              chunkSources,
              `已提交复制但查询结果出错（${reason}），可点击「重新查询复制结果」再次核实`,
            );
            const receipt = matchedDraftResult(targetShopId, chunkSources, unverifiedItems, { expectedLocation });
            if (receipt) saveDraft(shopsById.get(shopId)!, receipt);
          }
          remaining = remaining.slice(chunk.length);
          continue;
        }
        const pending = pendingMatchedReview('error', reason);
        if (pending) return pending;
        if (reserved || !(error instanceof MatchedDraftPreSubmitConflictError)) throw error;
        warnings.push(error.message);
        if (error.kind === 'shop' && chunk.some(entry => entry.shopId === error.id)) {
          const shop = shopsById.get(error.id)!;
          const attempt = store.draftAttempt(req.job_id, error.id);
          if (attempt?.receipt) {
            const existing = store.listJobPublishBatches(req.job_id).find(batch => batch.supplier_shop_id === error.id);
            if (!saveDraft(shop, JSON.parse(String(attempt.receipt)), existing, true)) throw new Error('无法核对并发导入的草稿回执');
          } else {
            skipProcessedShop(error.id);
          }
          remaining = remaining.filter(entry => entry.shopId !== error.id);
        } else if (error.kind === 'source' && chunk.some(entry => entry.sourceIds.includes(error.id))) {
          remaining = remaining.map(entry => ({ ...entry, sourceIds: entry.sourceIds.filter(id => id !== error.id) }))
            .filter(entry => entry.sourceIds.length > 0);
        } else {
          throw error;
        }
      }
    }
  }

  const reportEntries: DraftReportShopEntry[] = [];
  let hasActionableConfirm = false;
  for (const shop of qualifiedShops) {
    const result = results.get(shop.shop_id);
    if (!result) continue;
    const { draft, batchId, batchCancelled } = result;
    if (draft.draft_success_count > 0 && !batchCancelled) hasActionableConfirm = true;
    reportEntries.push({
      shopId: shop.shop_id,
      shopName: shop.shop_name,
      batchId,
      draft,
      douyinPrice: shop.douyin_price,
      estimatedMargin: shop.estimated_margin,
    });
  }

  const built = buildDraftReportSummary({
    jobId: req.job_id,
    useOfferCopy,
    entries: reportEntries,
    extraWarnings: warnings,
  });

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: hasActionableConfirm ? 'awaiting_publish_confirm' : 'done',
    summary: {
      batch_ids: built.batchIds,
      shop_count: built.shopNames.length,
      draft_success_count: built.totalSuccess,
      draft_failed_count: built.totalFailed,
      warnings: built.warnings,
      ...(!qualifiedShops.length && { message: '本次任务无达标新店铺需要进入草稿箱' }),
      ...built.copyCounts,
      ...(useOfferCopy && { copy_items: built.copyItems, ...batchingSummary() }),
    },
    draft_report: built.draftReport,
  };
}

function isShopOrDeviceUnavailableError(error: unknown): boolean {
  if (error instanceof CaptchaDetectedError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return (
    /ERP 操作已开始但结果待核对/.test(message) ||
    /当前 ERP 店铺与.*不一致|当前 ERP 店铺与配置的测试店铺不符|当前 ERP 页面或配置与已记录的目标店铺不一致|ERP 页面已跳转|按商品链接复制的目标店铺必须和验收店铺一致/.test(
      message,
    ) ||
    /Target page, context or browser has been closed|browser has been closed|设备.*不可用/i.test(message)
  );
}

export async function runM5bPublish(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
  context?: Partial<StageExecutionContext>,
): Promise<StageRunResult> {
  const runErpWrite = context?.withErpWriteSlot ?? (<T>(fn: () => Promise<T>) => fn());
  const job = store.getJob(req.job_id);
  const batches = store.listJobPublishBatches(req.job_id);
  const authorizations = store.listJobPublishAuthorizations(req.job_id);
  const authByBatch = new Map(authorizations.map(auth => [auth.batch_id, auth]));
  const activeBatches = batches.filter(batch => batch.status !== 'cancelled');
  if (!job || job.status !== 'running' || job.current_step !== job.pipeline.length ||
      job.publish_policy === 'draft_only' || !batches.length || !authorizations.length ||
      authorizations.some(auth => auth.authorized_by !== job.owner_id) ||
      activeBatches.some(batch => authByBatch.has(batch.batch_id) &&
        (batch.confirmed_by !== job.owner_id || !batch.confirmed_at))) {
    throw new Error('任务没有有效的正式上架审批');
  }

  const snapshots: BatchDraftSnapshot[] = activeBatches.map(batch => {
    const draft = store.getBatchDraft(batch);
    if (!draft) throw new Error('草稿批次缺少可核验的商品 ID 或 ERP 来源');
    return {
      batch_id: batch.batch_id,
      supplier_shop_id: batch.supplier_shop_id,
      status: batch.status,
      erp: draft.erp,
      target_shop_id: draft.targetShopId ?? null,
      draft_ids: draft.draftIds,
    };
  });

  const needsMatchedTarget = snapshots.some(snapshot => snapshot.target_shop_id !== null) ||
    authorizations.some(auth => auth.target_shop_id !== null);
  const distinctTargets = [...new Set(
    [...snapshots.map(snapshot => snapshot.target_shop_id), ...authorizations.map(auth => auth.target_shop_id)]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0),
  )];
  const targetHint = distinctTargets.length === 1 ? distinctTargets[0] : job.target_shop_id ?? undefined;
  const activeTargetShopId = needsMatchedTarget && web.matchedOfferTarget ? web.matchedOfferTarget(targetHint) : undefined;
  const validation = validatePublishScopes({
    batches: snapshots,
    authorizations,
    activeTargetShopId,
  });
  if (!validation.ok) {
    const summaryText = validation.drifts.map(drift => drift.message).join('；');
    return {
      job_id: req.job_id,
      step_index: req.step_index,
      module: req.module,
      status: 'awaiting_publish_confirm',
      summary: {
        scope_drifts: validation.drifts,
        message: summaryText,
      },
      error_msg: `上架范围已变化，请重新核对并确认：${summaryText}`,
    };
  }

  let publishedProducts = 0;
  let publishedBatches = 0;
  let mergedPublishChunks = 0;
  let mergedVerifyChunks = 0;
  const publishTimings: ErpBatchTiming[] = [];
  const completedBatches: string[] = [];
  const unresolvedBatches: Array<{
    batch_id: string;
    target_shop_id: string | null;
    published_count: number;
    failed_count: number;
    unverified_count: number;
    missing_ids: string[];
    detail?: string;
  }> = [];
  let deviceBlockedReason = '';
  let processedAnyBatch = false;

  const mergePublishBatches = process.env.DOUDIAN_PUBLISH_MERGE_BATCHES !== 'false';
  const rawPublishSize = process.env.DOUDIAN_PUBLISH_BATCH_SIZE?.trim() ?? '';
  const parsedPublishSize = /^\d+$/.test(rawPublishSize) ? Number(rawPublishSize) : 0;
  const maxPublishChunkSize = parsedPublishSize >= 1 && parsedPublishSize <= 100 ? parsedPublishSize : 50;

  type ScopeEntry = (typeof validation.scopes)[number];
  type PreparedScope = ScopeEntry & {
    approvedDraftIds: string[];
    approvedSet: Set<string>;
    mode: 'verify' | 'submit' | 'skip';
    toVerify: string[];
    eligibleToSubmit: string[];
  };

  const pendingScopes: PreparedScope[] = [];
  for (const scope of validation.scopes) {
    const { batch, authorization } = scope;
    const approvedDraftIds = authorization.draft_ids;
    const approvedSet = new Set(approvedDraftIds);
    if (batch.status === 'published') {
      const existingItems = store.ensurePublishItemResults(
        job.job_id,
        batch.batch_id,
        batch.target_shop_id,
        approvedDraftIds,
      ).filter(item => approvedSet.has(item.draft_id));
      const count = existingItems.filter(item => item.status === 'published').length;
      publishedProducts += count;
      if (count > 0) publishedBatches += 1;
      completedBatches.push(batch.batch_id);
      continue;
    }
    if (batch.status === 'failed') {
      const existingItems = store.listBatchPublishItemResults(batch.batch_id).filter(item => approvedSet.has(item.draft_id));
      const allTerminal = existingItems.length >= approvedDraftIds.length && approvedDraftIds.every(id => {
        const row = existingItems.find(item => item.draft_id === id);
        return Boolean(row && isPublishItemTerminal(row));
      });
      if (allTerminal) {
        completedBatches.push(batch.batch_id);
        continue;
      }
    }
    const items = store.ensurePublishItemResults(
      job.job_id,
      batch.batch_id,
      batch.target_shop_id,
      approvedDraftIds,
    ).filter(item => approvedSet.has(item.draft_id));
    const needsVerification = items
      .filter(item => item.status === 'submitted' || item.status === 'unverified')
      .map(item => item.draft_id);
    const eligibleToSubmit = items
      .filter(item => item.status === 'pending' || (item.status === 'failed' && item.retryable))
      .map(item => item.draft_id);
    if (batch.status === 'publishing' || needsVerification.length > 0) {
      const toVerify = needsVerification.length > 0
        ? needsVerification
        : items.filter(item => !isPublishItemTerminal(item)).map(item => item.draft_id);
      pendingScopes.push({ ...scope, approvedDraftIds, approvedSet, mode: 'verify', toVerify, eligibleToSubmit });
    } else if (eligibleToSubmit.length > 0) {
      pendingScopes.push({ ...scope, approvedDraftIds, approvedSet, mode: 'submit', toVerify: [], eligibleToSubmit });
    } else {
      pendingScopes.push({ ...scope, approvedDraftIds, approvedSet, mode: 'skip', toVerify: [], eligibleToSubmit: [] });
    }
  }

  const checkTargetShopMatches = (targetShopId: string | null): boolean => {
    if (!targetShopId || !web.matchedOfferTarget) return true;
    let currentTarget: string;
    try {
      currentTarget = web.matchedOfferTarget(targetShopId);
    } catch (error) {
      deviceBlockedReason = error instanceof Error ? error.message : String(error);
      return false;
    }
    if (currentTarget !== targetShopId) {
      deviceBlockedReason = `当前 ERP 目标店铺已变化（预期 ${targetShopId}，当前 ${currentTarget}），停止后续批次提交`;
      return false;
    }
    return true;
  };

  const finalizeScope = (entry: PreparedScope, detail: string, skippedBeforeSubmit: boolean) => {
    processedAnyBatch = true;
    const { batch, approvedSet } = entry;
    const items = store.listBatchPublishItemResults(batch.batch_id).filter(item => approvedSet.has(item.draft_id));
    const published = items.filter(item => item.status === 'published');
    const terminalFailed = items.filter(item => item.status === 'failed' && !item.retryable);
    const retryableFailed = items.filter(item => item.status === 'failed' && item.retryable);
    const unverified = items.filter(item => item.status === 'unverified' || item.status === 'submitted');
    const pending = items.filter(item => item.status === 'pending');

    if (unverified.length > 0 || pending.length > 0 || retryableFailed.length > 0 || skippedBeforeSubmit) {
      store.refreshPublishReport(job.job_id);
      const missingIds = [...unverified, ...pending, ...retryableFailed].map(item => item.draft_id);
      unresolvedBatches.push({
        batch_id: batch.batch_id,
        target_shop_id: batch.target_shop_id ?? null,
        published_count: published.length,
        failed_count: terminalFailed.length + retryableFailed.length,
        unverified_count: unverified.length + pending.length,
        missing_ids: missingIds,
        ...(detail && { detail }),
      });
      return;
    }

    store.updatePublishBatchStatus(
      batch.batch_id,
      published.length > 0 ? 'published' : 'failed',
      published.length === 0 ? { error_msg: '批次商品全部明确失败' } : undefined,
    );
    store.refreshPublishReport(job.job_id);
    publishedProducts += published.length;
    if (published.length > 0) publishedBatches += 1;
    completedBatches.push(batch.batch_id);
  };

  // Group compatible consecutive Doudian scopes sharing the same target shop and phase.
  type ExecutionGroup = {
    mode: PreparedScope['mode'];
    erp: PreparedScope['batch']['erp'];
    targetShopId: string | null;
    entries: PreparedScope[];
  };
  const groups: ExecutionGroup[] = [];
  for (const entry of pendingScopes) {
    const entryIds = entry.mode === 'verify' ? entry.toVerify : entry.eligibleToSubmit;
    const canMerge = mergePublishBatches &&
      entry.batch.erp === 'doudian' &&
      Boolean(entry.batch.target_shop_id) &&
      (entry.mode === 'submit' || (entry.mode === 'verify' && entry.toVerify.length > 0));
    const last = groups.at(-1);
    const lastIds = last ? last.entries.flatMap(e => e.mode === 'verify' ? e.toVerify : e.eligibleToSubmit) : [];
    const lastIdSet = new Set(lastIds);
    const hasOverlap = entryIds.some(id => lastIdSet.has(id));
    if (
      canMerge &&
      last &&
      last.mode === entry.mode &&
      last.erp === entry.batch.erp &&
      last.targetShopId === entry.batch.target_shop_id &&
      !hasOverlap &&
      (entry.mode === 'verify' || lastIds.length + entryIds.length <= maxPublishChunkSize)
    ) {
      last.entries.push(entry);
    } else {
      groups.push({ mode: entry.mode, erp: entry.batch.erp, targetShopId: entry.batch.target_shop_id, entries: [entry] });
    }
  }

  for (const group of groups) {
    if (deviceBlockedReason) break;
    if (!checkTargetShopMatches(group.targetShopId)) break;

    const first = group.entries[0]!;
    const groupBatchId = group.entries.map(e => e.batch.batch_id).join(',');
    const groupShopId = group.entries.length === 1 ? first.batch.supplier_shop_id : `${first.batch.supplier_shop_id}+${group.entries.length - 1}`;
    const baseInput = {
      jobId: job.job_id,
      batchId: groupBatchId,
      shopId: groupShopId,
      erp: group.erp,
      ...(group.targetShopId ? { targetShopId: group.targetShopId } : {}),
    };

    const details = new Map<string, string>();
    const skippedBeforeSubmit = new Set<string>();

    if (group.mode === 'verify') {
      const verifyEntries = group.entries.filter(e => e.toVerify.length > 0);
      const allToVerify = verifyEntries.flatMap(e => e.toVerify);
      let verifiedCleanly = false;
      if (allToVerify.length > 0) {
        if (verifyEntries.length > 1) mergedVerifyChunks += 1;
        try {
          const rawVerify = await runErpWrite(() => measureErpBatch(publishTimings, {
            operation: 'verify', target_shop_id: group.targetShopId, shop_count: verifyEntries.length, item_count: allToVerify.length,
          }, () => web.verifyPublished({ ...baseInput, draftIds: allToVerify })));
          const allOutcomes = normalizePublishReceipts(allToVerify, rawVerify, 'verify');
          const byId = new Map(allOutcomes.map(outcome => [outcome.draft_id, outcome]));
          for (const entry of verifyEntries) {
            const batchOutcomes = entry.toVerify.map(id => byId.get(id)!);
            store.applyPublishItemReceipts(job.job_id, entry.batch.batch_id, entry.batch.target_shop_id, batchOutcomes);
          }
          verifiedCleanly = true;
        } catch (error) {
          if (error instanceof CaptchaDetectedError) throw error;
          const detail = String(error);
          for (const entry of verifyEntries) {
            details.set(entry.batch.batch_id, detail);
            store.markSubmittedItemsUnverified(
              job.job_id,
              entry.batch.batch_id,
              entry.toVerify,
              `核验失败，保持待核实：${detail}`,
              'erp_verify_list',
            );
          }
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        }
      } else {
        verifiedCleanly = true;
      }

      if (verifiedCleanly && !deviceBlockedReason) {
        const retryEntries = group.entries.map(entry => {
          const freshItems = store.listBatchPublishItemResults(entry.batch.batch_id).filter(item => entry.approvedSet.has(item.draft_id));
          const retryIds = freshItems
            .filter(item => item.status === 'pending' || (item.status === 'failed' && item.retryable))
            .map(item => item.draft_id);
          return { entry, retryIds };
        }).filter(item => item.retryIds.length > 0);
        if (retryEntries.length > 0) {
          const allRetryIds = retryEntries.flatMap(item => item.retryIds);
          if (retryEntries.length > 1) mergedPublishChunks += 1;
          try {
            const rawSubmit = await runErpWrite(() => measureErpBatch(publishTimings, {
              operation: 'publish', target_shop_id: group.targetShopId, shop_count: retryEntries.length, item_count: allRetryIds.length,
            }, checkpoint => web.publishDraftBatch({
              ...baseInput,
              batchId: retryEntries.map(item => item.entry.batch.batch_id).join(','),
              draftIds: allRetryIds,
              beforeSubmit: (submittedIds?: string[]) => {
                const idSet = Array.isArray(submittedIds) && submittedIds.length ? new Set(submittedIds) : null;
                let recorded = false;
                for (const { entry, retryIds } of retryEntries) {
                  const pageIds = idSet ? retryIds.filter(id => idSet.has(id)) : retryIds;
                  if (!pageIds.length) continue;
                  store.recordPublishSubmitCheckpoint(job.job_id, entry.batch.batch_id, entry.batch.target_shop_id, pageIds);
                  recorded = true;
                }
                if (recorded) checkpoint();
              },
            })));
            const allOutcomes = normalizePublishReceipts(allRetryIds, rawSubmit, 'submit');
            const byId = new Map(allOutcomes.map(outcome => [outcome.draft_id, outcome]));
            for (const { entry, retryIds } of retryEntries) {
              store.applyPublishItemReceipts(job.job_id, entry.batch.batch_id, entry.batch.target_shop_id, retryIds.map(id => byId.get(id)!));
            }
          } catch (error) {
            if (error instanceof CaptchaDetectedError) throw error;
            const detail = String(error);
            for (const { entry, retryIds } of retryEntries) {
              details.set(entry.batch.batch_id, detail);
              store.markSubmittedItemsUnverified(
                job.job_id,
                entry.batch.batch_id,
                retryIds,
                `重试提交未收到明确回执，等待核验：${detail}`,
                'erp_submit_receipt',
              );
            }
            if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
          }
        }
      }
    } else if (group.mode === 'submit') {
      const allEligible = group.entries.flatMap(entry => entry.eligibleToSubmit);
      if (group.entries.length > 1) mergedPublishChunks += 1;
      try {
        const rawSubmit = await runErpWrite(() => measureErpBatch(publishTimings, {
          operation: 'publish', target_shop_id: group.targetShopId, shop_count: group.entries.length, item_count: allEligible.length,
        }, checkpoint => web.publishDraftBatch({
          ...baseInput,
          draftIds: allEligible,
          beforeSubmit: (submittedIds?: string[]) => {
            const idSet = Array.isArray(submittedIds) && submittedIds.length ? new Set(submittedIds) : null;
            let recorded = false;
            for (const entry of group.entries) {
              const pageIds = idSet ? entry.eligibleToSubmit.filter(id => idSet.has(id)) : entry.eligibleToSubmit;
              if (!pageIds.length) continue;
              store.recordPublishSubmitCheckpoint(job.job_id, entry.batch.batch_id, entry.batch.target_shop_id, pageIds);
              recorded = true;
            }
            if (recorded) checkpoint();
          },
        })));
        const allOutcomes = normalizePublishReceipts(allEligible, rawSubmit, 'submit');
        const byId = new Map(allOutcomes.map(outcome => [outcome.draft_id, outcome]));
        for (const entry of group.entries) {
          store.applyPublishItemReceipts(job.job_id, entry.batch.batch_id, entry.batch.target_shop_id, entry.eligibleToSubmit.map(id => byId.get(id)!));
        }
      } catch (error) {
        if (error instanceof CaptchaDetectedError) throw error;
        const allStillConfirmed = group.entries.every(entry => store.getPublishBatch(entry.batch.batch_id)?.status === 'confirmed');
        if (allStillConfirmed) {
          if (!processedAnyBatch && unresolvedBatches.length === 0) {
            // No submission was attempted on any batch yet. Keep approval and allow clean stage retry.
            throw error;
          }
          const detail = String(error);
          for (const entry of group.entries) {
            details.set(entry.batch.batch_id, detail);
            skippedBeforeSubmit.add(entry.batch.batch_id);
          }
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        } else {
          const detail = String(error);
          for (const entry of group.entries) {
            details.set(entry.batch.batch_id, detail);
            store.markSubmittedItemsUnverified(
              job.job_id,
              entry.batch.batch_id,
              entry.eligibleToSubmit,
              `点击上架后未收到明确回执，等待核验：${detail}`,
              'erp_submit_receipt',
            );
          }
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        }
      }
    }

    for (const entry of group.entries) {
      finalizeScope(entry, details.get(entry.batch.batch_id) ?? '', skippedBeforeSubmit.has(entry.batch.batch_id));
    }
  }

  const report = store.refreshPublishReport(job.job_id);
  if (unresolvedBatches.length > 0 || deviceBlockedReason) {
    const allMissingIds = unresolvedBatches.flatMap(entry => entry.missing_ids);
    const batchMessages = unresolvedBatches.map(entry => {
      const total = entry.published_count + entry.failed_count + entry.unverified_count;
      return `批次 ${entry.batch_id} 已核验 ${entry.published_count}/${total} 款（明确失败 ${entry.failed_count} 款，待核实 ${entry.unverified_count} 款）${entry.missing_ids.length ? `。待核对：${entry.missing_ids.join('、')}` : ''}${entry.detail ? `。${entry.detail}` : ''}`;
    });
    const errorMsg = [
      ...batchMessages,
      ...(deviceBlockedReason ? [`设备和目标店铺异常停止后续批次：${deviceBlockedReason}`] : []),
    ].join('；');
    return {
      job_id: req.job_id,
      module: req.module,
      step_index: req.step_index,
      status: 'awaiting_reconciliation',
      summary: {
        ...(unresolvedBatches[0] && { batch_id: unresolvedBatches[0].batch_id }),
        unresolved_batches: unresolvedBatches,
        erp_batches: publishTimings,
        completed_batches: completedBatches,
        published_batches: publishedBatches,
        published_count: report?.counts.published ?? publishedProducts,
        failed_count: report?.counts.failed ?? 0,
        unverified_count: (report?.counts.unverified ?? 0) + (report?.counts.pending ?? 0),
        missing_ids: allMissingIds,
        publish_report_status: report?.status ?? 'in_progress',
        ...(mergedPublishChunks > 0 && { merged_publish_chunks: mergedPublishChunks }),
        ...(mergedVerifyChunks > 0 && { merged_verify_chunks: mergedVerifyChunks }),
        ...(deviceBlockedReason && { device_blocked_reason: deviceBlockedReason }),
      },
      error_msg: errorMsg,
    };
  }

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      confirmed_by: job.owner_id,
      erp_batches: publishTimings,
      published_batches: validation.scopes.length,
      published_products: publishedProducts,
      ...(mergedPublishChunks > 0 && { merged_publish_chunks: mergedPublishChunks }),
      ...(mergedVerifyChunks > 0 && { merged_verify_chunks: mergedVerifyChunks }),
      ...(report && { publish_report_status: report.status }),
    },
  };
}
