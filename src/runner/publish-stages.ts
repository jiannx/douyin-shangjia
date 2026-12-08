import type { DraftReport, StageRunRequest, StageRunResult } from '../types.js';
import type { TaskStore } from '../store/task-store.js';
import { CaptchaDetectedError, type DraftShopResult, type WebAutomationAdapter } from './stage-adapters.js';
import { matchedDraftResult, type OfferCopyReceipt } from '../domain/offer-copy.js';
import { validatePublishScopes, type BatchDraftSnapshot } from '../domain/publish-authorization.js';
import {
  isPublishItemTerminal,
  normalizePublishReceipts,
} from '../domain/publish-verification.js';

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
          const requestedTargetShop = typeof req.params.target_shop_id === 'string' && req.params.target_shop_id.trim()
            ? req.params.target_shop_id.trim()
            : undefined;
          const targetShopId = web.matchedOfferTarget();
          if (requestedTargetShop && targetShopId !== requestedTargetShop) {
            throw new Error(`当前 ERP 目标店铺（${targetShopId}）与任务授权目标店铺（${requestedTargetShop}）不一致`);
          }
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
  let publishedBatches = 0;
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

  for (const { batch, authorization } of validation.scopes) {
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

    if (batch.target_shop_id && web.matchedOfferTarget) {
      let currentTarget: string;
      try {
        currentTarget = web.matchedOfferTarget();
      } catch (error) {
        deviceBlockedReason = error instanceof Error ? error.message : String(error);
        break;
      }
      if (currentTarget !== batch.target_shop_id) {
        deviceBlockedReason = `当前 ERP 目标店铺已变化（预期 ${batch.target_shop_id}，当前 ${currentTarget}），停止后续批次提交`;
        break;
      }
    }

    let items = store.ensurePublishItemResults(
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

    const baseInput = {
      jobId: job.job_id,
      batchId: batch.batch_id,
      shopId: batch.supplier_shop_id,
      erp: batch.erp,
      ...(batch.target_shop_id ? { targetShopId: batch.target_shop_id } : {}),
    };

    let detail = '';
    let skippedBeforeSubmit = false;
    if (batch.status === 'publishing' || needsVerification.length > 0) {
      const toVerify = needsVerification.length > 0
        ? needsVerification
        : items.filter(item => !isPublishItemTerminal(item)).map(item => item.draft_id);
      let verifiedCleanly = false;
      if (toVerify.length > 0) {
        try {
          const rawVerify = await web.verifyPublished({ ...baseInput, draftIds: toVerify });
          const outcomes = normalizePublishReceipts(toVerify, rawVerify, 'verify');
          store.applyPublishItemReceipts(job.job_id, batch.batch_id, batch.target_shop_id, outcomes);
          verifiedCleanly = true;
        } catch (error) {
          if (error instanceof CaptchaDetectedError) throw error;
          detail = String(error);
          store.markSubmittedItemsUnverified(
            job.job_id,
            batch.batch_id,
            toVerify,
            `核验失败，保持待核实：${detail}`,
            'erp_verify_list',
          );
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        }
      } else {
        verifiedCleanly = true;
      }

      if (verifiedCleanly && !deviceBlockedReason) {
        items = store.listBatchPublishItemResults(batch.batch_id).filter(item => approvedSet.has(item.draft_id));
        const retryIds = items
          .filter(item => (item.status === 'pending' && item.retryable) || (item.status === 'failed' && item.retryable))
          .map(item => item.draft_id);
        if (retryIds.length > 0) {
          try {
            const rawSubmit = await web.publishDraftBatch({
              ...baseInput,
              draftIds: retryIds,
              beforeSubmit: () =>
                store.recordPublishSubmitCheckpoint(job.job_id, batch.batch_id, batch.target_shop_id, retryIds),
            });
            const outcomes = normalizePublishReceipts(retryIds, rawSubmit, 'submit');
            store.applyPublishItemReceipts(job.job_id, batch.batch_id, batch.target_shop_id, outcomes);
          } catch (error) {
            if (error instanceof CaptchaDetectedError) throw error;
            detail = String(error);
            store.markSubmittedItemsUnverified(
              job.job_id,
              batch.batch_id,
              retryIds,
              `重试提交未收到明确回执，等待核验：${detail}`,
              'erp_submit_receipt',
            );
            if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
          }
        }
      }
    } else if (eligibleToSubmit.length > 0) {
      try {
        const rawSubmit = await web.publishDraftBatch({
          ...baseInput,
          draftIds: eligibleToSubmit,
          beforeSubmit: () =>
            store.recordPublishSubmitCheckpoint(job.job_id, batch.batch_id, batch.target_shop_id, eligibleToSubmit),
        });
        const outcomes = normalizePublishReceipts(eligibleToSubmit, rawSubmit, 'submit');
        store.applyPublishItemReceipts(job.job_id, batch.batch_id, batch.target_shop_id, outcomes);
      } catch (error) {
        if (error instanceof CaptchaDetectedError) throw error;
        if (store.getPublishBatch(batch.batch_id)?.status === 'confirmed') {
          if (!processedAnyBatch && unresolvedBatches.length === 0) {
            // No submission was attempted on any batch yet. Keep approval and allow clean stage retry.
            throw error;
          }
          detail = String(error);
          skippedBeforeSubmit = true;
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        } else {
          detail = String(error);
          store.markSubmittedItemsUnverified(
            job.job_id,
            batch.batch_id,
            eligibleToSubmit,
            `点击上架后未收到明确回执，等待核验：${detail}`,
            'erp_submit_receipt',
          );
          if (isShopOrDeviceUnavailableError(error)) deviceBlockedReason = detail;
        }
      }
    }

    processedAnyBatch = true;
    items = store.listBatchPublishItemResults(batch.batch_id).filter(item => approvedSet.has(item.draft_id));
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
      if (deviceBlockedReason) break;
      continue;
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
    if (deviceBlockedReason) break;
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
        completed_batches: completedBatches,
        published_batches: publishedBatches,
        published_count: report?.counts.published ?? publishedProducts,
        failed_count: report?.counts.failed ?? 0,
        unverified_count: (report?.counts.unverified ?? 0) + (report?.counts.pending ?? 0),
        missing_ids: allMissingIds,
        publish_report_status: report?.status ?? 'in_progress',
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
      published_batches: validation.scopes.length,
      published_products: publishedProducts,
      ...(report && { publish_report_status: report.status }),
    },
  };
}
