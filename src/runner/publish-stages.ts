import type { DraftReport, StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';
import type { DraftShopResult, WebAutomationAdapter } from './stage-adapters.js';
import { matchedDraftResult, type OfferCopyReceipt } from '../domain/offer-copy.js';
import { validatePublishScopes, type BatchDraftSnapshot } from '../domain/publish-authorization.js';

export async function runM5aDraft(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
): Promise<StageRunResult> {
  const topN = Number(req.params.top_n ?? 30);
  const erp = req.params.erp === 'doudian' ? 'doudian' : 'miaoshou';
  const useMatchedOffers = req.params.copy_mode === 'matched_offers';
  const qualifiedShops = store.listQualifiedShopsForJob(req.job_id);

  const batchIds: string[] = [];
  const shopNames: string[] = [];
  const warnings: string[] = [];
  const prices: number[] = [];
  const margins: number[] = [];
  let totalSuccess = 0;
  let totalFailed = 0;
  const copyItems: OfferCopyReceipt[] = [];

  const existingBatches = store.listJobPublishBatches(req.job_id);
  for (const shop of qualifiedShops) {
    const batchId = `${req.job_id}_shop_${shop.shop_id}`;
    const existing = existingBatches.find((batch) => batch.supplier_shop_id === shop.shop_id);
    const attempt = store.draftAttempt(req.job_id, shop.shop_id);
    if (!existing && !attempt && store.isShopAlreadyPublishedOrDrafted(shop.shop_id)) {
      store.rejectQualifiedItemsForProcessedShop(req.job_id, shop.shop_id);
      warnings.push(`店铺 ${shop.shop_id} 已由其他任务处理，跳过采集`);
      continue;
    }
    const pendingReview = (message: string): StageRunResult => ({
      job_id: req.job_id, module: req.module, step_index: req.step_index,
      status: 'awaiting_reconciliation', summary: { shop_id: shop.shop_id }, error_msg: message,
    });
    if (!existing && attempt && !attempt.receipt) {
      return pendingReview(`店铺 ${shop.shop_id} 已开始导入，请核对 ERP 回执。原始商品：${attempt.source_ids}`);
    }
    let draftRes: DraftShopResult;
    if (existing) {
      draftRes = { ...JSON.parse(existing.report_json ?? '{}'), draft_success_count: existing.draft_success_count,
        draft_failed_count: existing.draft_failed_count };
    } else if (attempt?.receipt) {
      draftRes = JSON.parse(String(attempt.receipt));
    } else {
      try {
        if (useMatchedOffers) {
          if (!web.matchedOfferTarget || !web.draftMatchedOffers) throw new Error('当前 ERP 未启用按商品链接复制');
          const targetShopId = web.matchedOfferTarget();
          const offers = [...new Set(store.listQualifiedOfferIds(req.job_id, shop.shop_id))];
          const available = offers.filter(id => !store.isOfferCopyBlocked(targetShopId, id));
          const sourceIds = available.slice(0, topN);
          if (available.length < offers.length) warnings.push(`店铺 ${shop.shop_id} 有商品已复制或提交待核对`);
          if (!sourceIds.length) {
            if (!offers.length) warnings.push(`店铺 ${shop.shop_id} 缺少可复制的 1688 商品 ID`);
            continue;
          }
          const items = await web.draftMatchedOffers({ jobId: req.job_id, sourceIds, targetShopId,
            beforeSave: () => store.beginMatchedDraft(req.job_id, shop.shop_id, targetShopId, sourceIds) });
          const receipt = matchedDraftResult(targetShopId, sourceIds, items);
          if (!receipt || !store.draftAttempt(req.job_id, shop.shop_id)) {
            throw new Error('ERP 未返回可核对的商品级回执或提交记录');
          }
          draftRes = receipt;
        } else {
          draftRes = await web.draftTopProducts({ jobId: req.job_id, shopId: shop.shop_id, shopUrl: shop.shop_url, topN, erp,
            beforeSave: ids => store.beginDraft(req.job_id, shop.shop_id, ids) });
        }
      } catch (error) {
        const pending = store.draftAttempt(req.job_id, shop.shop_id);
        if (pending) {
          return pendingReview(`店铺 ${shop.shop_id} 导入结果待核对。原始商品：${pending.source_ids}。${String(error)}`);
        }
        if (store.isShopAlreadyPublishedOrDrafted(shop.shop_id)) {
          store.rejectQualifiedItemsForProcessedShop(req.job_id, shop.shop_id);
          warnings.push(`店铺 ${shop.shop_id} 已由其他任务处理，跳过采集`);
          continue;
        }
        throw error;
      }
    }

    const draftIds: unknown = draftRes.draft_ids;
    if (!Array.isArray(draftIds) || !draftIds.every((id) => typeof id === 'string' && id.trim().length > 0) ||
        new Set(draftIds).size !== draftRes.draft_success_count || draftIds.length !== draftRes.draft_success_count) {
      return pendingReview(`无法核对店铺 ${shop.shop_id} 的草稿商品 ID，请在 ERP 检查本次采集结果`);
    }
    if (!existing && !attempt?.receipt) store.finishDraft(req.job_id, shop.shop_id, draftRes);
    if (draftIds.length && !existing) {
      store.createPublishBatch({
        batch_id: batchId,
        job_id: req.job_id,
        supplier_shop_id: shop.shop_id,
        target_top_n: topN,
        draft_success_count: draftRes.draft_success_count,
        draft_failed_count: draftRes.draft_failed_count,
        report_json: { shop_name: shop.shop_name, warnings: draftRes.warnings, erp, draft_ids: draftIds,
          target_shop_id: draftRes.target_shop_id, items: draftRes.items },
      });
    }

    if (draftIds.length) batchIds.push(existing?.batch_id ?? batchId);
    shopNames.push(shop.shop_name ?? shop.shop_id);
    totalSuccess += draftRes.draft_success_count;
    totalFailed += draftRes.draft_failed_count;
    warnings.push(...(draftRes.warnings ?? []));
    copyItems.push(...(draftRes.items ?? []));
    prices.push(shop.douyin_price);
    if (shop.estimated_margin !== null) {
      margins.push(shop.estimated_margin);
    }
  }

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const avgMarginPct =
    margins.length > 0
      ? Math.round((margins.reduce((a, b) => a + b, 0) / margins.length) * 100)
      : 0;
  const copyCounts = useMatchedOffers ? {
    copy_off_shelf_count: copyItems.filter(item => item.status === 'off_shelf').length,
    copy_failed_count: copyItems.filter(item => item.status === 'failed').length,
  } : {};

  const draftReport: DraftReport = {
    job_id: req.job_id,
    batch_ids: batchIds,
    shop_count: shopNames.length,
    shop_names: shopNames,
    draft_success_count: totalSuccess,
    draft_failed_count: totalFailed,
    price_range: prices.length ? `¥${minPrice} - ¥${maxPrice}` : '无样本',
    avg_margin_pct: avgMarginPct,
    warnings,
    ...copyCounts,
  };

  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: batchIds.length ? 'awaiting_publish_confirm' : 'done',
    summary: {
      batch_ids: batchIds,
      shop_count: shopNames.length,
      draft_success_count: totalSuccess,
      draft_failed_count: totalFailed,
      warnings,
      ...(!qualifiedShops.length && { message: '本次任务无达标新店铺需要进入草稿箱' }),
      ...copyCounts,
      ...(useMatchedOffers && { copy_items: copyItems }),
    },
    draft_report: draftReport,
  };
}

export async function runM5bPublish(
  req: StageRunRequest,
  store: TaskStore,
  web: WebAutomationAdapter,
): Promise<StageRunResult> {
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
  const activeTargetShopId = needsMatchedTarget && web.matchedOfferTarget ? web.matchedOfferTarget() : undefined;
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
  for (const { batch, authorization } of validation.scopes) {
    const approvedDraftIds = authorization.draft_ids;
    if (batch.status === 'published') {
      publishedProducts += approvedDraftIds.length;
      continue;
    }
    const input = {
      jobId: job.job_id,
      batchId: batch.batch_id,
      shopId: batch.supplier_shop_id,
      erp: batch.erp,
      draftIds: approvedDraftIds,
      ...(batch.target_shop_id ? { targetShopId: batch.target_shop_id } : {}),
    };
    const submitting = batch.status === 'confirmed';

    let detail = '';
    try {
      const ids = submitting ? (await web.publishDraftBatch({
        ...input, beforeSubmit: () => store.updatePublishBatchStatus(batch.batch_id, 'publishing'),
      })).published_ids : await web.verifyPublished(input);
      if (ids.some(id => !approvedDraftIds.includes(id))) throw new Error('ERP 核验结果含未审批商品');
      store.recordVerified(batch.batch_id, ids);
    } catch (error) {
      if (submitting && store.getPublishBatch(batch.batch_id)?.status === 'confirmed') {
        // No submission was attempted. Keep approval and allow a retry of this batch.
        throw error;
      }
      detail = String(error);
    }
    const verified = new Set(store.verifiedIds(batch.batch_id));
    const missing = approvedDraftIds.filter(id => !verified.has(id));
    if (missing.length) {
      return {
        job_id: req.job_id,
        module: req.module,
        step_index: req.step_index,
        status: 'awaiting_reconciliation',
        summary: { batch_id: batch.batch_id, missing_ids: missing },
        error_msg: `批次 ${batch.batch_id} 已核验 ${approvedDraftIds.length - missing.length}/${approvedDraftIds.length} 款。待核对：${missing.join('、')}。${detail}`,
      };
    }
    store.updatePublishBatchStatus(batch.batch_id, 'published');
    publishedProducts += approvedDraftIds.length;
  }
  return {
    job_id: req.job_id,
    step_index: req.step_index,
    module: req.module,
    status: 'done',
    summary: {
      confirmed_by: job.owner_id,
      published_batches: validation.scopes.length,
      published_products: publishedProducts,
    },
  };
}
