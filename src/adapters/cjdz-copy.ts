import type { Page } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import type { OfferCopyReceipt } from '../domain/offer-copy.js';

export interface CopyLogRow {
  key: string;
  sourceId: string;
  status: 'failed' | 'off_shelf' | 'online' | 'copied' | 'audit_rejected' | 'under_review' | 'pending';
  productId?: string;
  detail?: string;
  timestamp?: string;
  copying?: boolean;
}

export interface DoudianProductCheck {
  productId: string;
  status: 'draft' | 'off_shelf' | 'online' | 'audit_rejected' | 'under_review' | 'unverified';
  detail?: string;
}

export function classifyDoudianAllProductsRow(text: string): Omit<DoudianProductCheck, 'productId'> {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return { status: 'unverified', detail: '抖店「全部商品」行内容为空' };
  }
  if (/审核驳回|审核未通过|驳回原因/.test(normalized)) {
    const reasonLine = text
      .split('\n')
      .map(line => line.trim())
      .find(line => /驳回原因|未通过原因/.test(line))
      ?.slice(0, 60);
    return {
      status: 'audit_rejected',
      detail: reasonLine ? `抖店「全部商品」显示审核驳回（${reasonLine}）` : '抖店「全部商品」显示审核驳回',
    };
  }
  if (/审核中/.test(normalized)) {
    return { status: 'under_review', detail: '抖店「全部商品」显示审核中' };
  }
  if (/(?:售卖中|已上架)/.test(normalized)) {
    return { status: 'online', detail: '抖店「全部商品」显示已上架' };
  }
  if (/已下架/.test(normalized)) {
    return { status: 'off_shelf' };
  }
  if (/草稿/.test(normalized)) {
    return { status: 'draft' };
  }
  return { status: 'unverified', detail: '已在抖店「全部商品」查到商品，当前状态暂无法识别' };
}

export function parseCopyLogRow(text: string, targetShopName: string): CopyLogRow | undefined {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const sourceId = lines.map(line => line.match(/^上家ID[：:]\s*(\d+)$/)?.[1]).find(Boolean);
  if (!sourceId || !lines.some(line => line.match(/^店铺[：:]\s*(.+)$/)?.[1] === targetShopName)) return;
  const timestampIndex = lines.findIndex(line => /^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d$/.test(line));
  const batch = lines.find(line => /^\d{8}_\d+$/.test(line));
  const timestamp = timestampIndex >= 0 ? lines[timestampIndex] : undefined;
  const key = `${sourceId}/${batch ?? ''}/${timestamp ?? ''}`;
  const copying = lines.includes('复制中');
  if (timestampIndex < 0) return { key, sourceId, status: 'pending', copying };
  const productId = timestampIndex >= 0 && /^\d{6,}$/.test(lines[timestampIndex + 1] ?? '') ? lines[timestampIndex + 1] : undefined;
  const failure = lines.indexOf('复制失败');
  if (failure >= 0 && !productId) return { key, sourceId, status: 'failed', detail: lines[failure + 1] ?? '店长搬家复制失败', timestamp };
  if (lines.some(line => /审核驳回|审核未通过/.test(line))) {
    return { key, sourceId, productId, status: 'audit_rejected', detail: '复制日志显示审核驳回', timestamp };
  }
  if (lines.some(line => line.includes('审核中'))) {
    return { key, sourceId, productId, status: 'under_review', detail: '复制日志显示审核中', timestamp };
  }
  if (productId && lines.includes('复制成功')) {
    if (lines.includes('已上架')) return { key, sourceId, productId, status: 'online', timestamp };
    return { key, sourceId, productId, status: lines.includes('已下架') ? 'off_shelf' : 'copied', timestamp };
  }
  return { key, sourceId, status: 'pending', timestamp, copying };
}

function latestRowsBySource(rows: readonly CopyLogRow[]): Map<string, CopyLogRow> {
  const map = new Map<string, CopyLogRow>();
  for (const row of rows) {
    const existing = map.get(row.sourceId);
    if (!existing) {
      map.set(row.sourceId, row);
      continue;
    }
    if ((row.timestamp ?? '') > (existing.timestamp ?? '')) {
      map.set(row.sourceId, row);
    }
  }
  return map;
}

async function resolveCopyReceipts(options: {
  sourceIds: readonly string[];
  rows: readonly CopyLogRow[];
  targetStatus: 'draft' | 'off_shelf';
  verifyDrafts: (ids: string[]) => Promise<string[]>;
  inspectProducts?: (ids: string[]) => Promise<DoudianProductCheck[]>;
  fallbackProducts?: ReadonlyMap<string, string>;
  includeUnverifiedFallback?: boolean;
}): Promise<OfferCopyReceipt[]> {
  const { sourceIds, rows, targetStatus, verifyDrafts, inspectProducts, fallbackProducts, includeUnverifiedFallback = false } = options;
  const rowBySource = latestRowsBySource(rows);
  const unexpectedOnline = [...rowBySource.values()].find(row => row.status === 'online');
  if (unexpectedOnline) {
    throw new Error(`1688 商品 ${unexpectedOnline.sourceId} 已被直接上架（抖店商品 ID：${unexpectedOnline.productId}），请立即核对目标店铺`);
  }
  const expectedLogStatus = targetStatus === 'off_shelf' ? 'off_shelf' : 'copied';
  const draftsToVerify: string[] = [];
  for (const sourceId of sourceIds) {
    const row = rowBySource.get(sourceId);
    const productId = row?.productId ?? fallbackProducts?.get(sourceId);
    if (productId && (!row || row.status === expectedLogStatus)) {
      draftsToVerify.push(productId);
    }
  }
  const verified = new Set(draftsToVerify.length ? await verifyDrafts([...new Set(draftsToVerify)]) : []);
  const idsToInspect: string[] = [];
  for (const sourceId of sourceIds) {
    const row = rowBySource.get(sourceId);
    const productId = row?.productId ?? fallbackProducts?.get(sourceId);
    if (productId && !verified.has(productId) && row?.status !== 'failed') {
      idsToInspect.push(productId);
    }
  }
  const inspectedById = new Map<string, DoudianProductCheck>();
  if (idsToInspect.length > 0 && inspectProducts) {
    const inspected = await inspectProducts([...new Set(idsToInspect)]);
    for (const item of inspected) inspectedById.set(item.productId, item);
    const onlineInspected = inspected.find(item => item.status === 'online');
    if (onlineInspected) {
      const onlineSource = sourceIds.find(id =>
        (rowBySource.get(id)?.productId ?? fallbackProducts?.get(id)) === onlineInspected.productId,
      ) ?? onlineInspected.productId;
      throw new Error(`1688 商品 ${onlineSource} 已被直接上架（抖店商品 ID：${onlineInspected.productId}），请立即核对目标店铺`);
    }
  }

  const receipts: OfferCopyReceipt[] = [];
  for (const sourceId of sourceIds) {
    const row = rowBySource.get(sourceId);
    const productId = row?.productId ?? fallbackProducts?.get(sourceId);
    if (row?.status === 'failed') {
      receipts.push({ source_id: sourceId, status: 'failed', detail: row.detail ?? '店长搬家复制失败' });
      continue;
    }
    if (productId && verified.has(productId)) {
      receipts.push({
        source_id: sourceId,
        status: 'draft',
        product_id: productId,
        detail: row?.detail,
        actual_location: targetStatus,
      });
      continue;
    }
    const inspected = productId ? inspectedById.get(productId) : undefined;
    if (productId && inspected) {
      if (inspected.status === 'audit_rejected') {
        receipts.push({
          source_id: sourceId,
          status: 'audit_rejected',
          product_id: productId,
          detail: inspected.detail ?? row?.detail ?? '抖店「全部商品」显示审核驳回',
          actual_location: 'all_products',
        });
        continue;
      }
      if (inspected.status === 'under_review') {
        receipts.push({
          source_id: sourceId,
          status: 'under_review',
          product_id: productId,
          detail: inspected.detail ?? row?.detail ?? '抖店「全部商品」显示审核中',
          actual_location: 'all_products',
        });
        continue;
      }
      if (inspected.status === 'off_shelf') {
        if (targetStatus === 'off_shelf') {
          receipts.push({
            source_id: sourceId,
            status: 'draft',
            product_id: productId,
            detail: row?.detail,
            actual_location: 'off_shelf',
          });
        } else {
          receipts.push({
            source_id: sourceId,
            status: 'off_shelf',
            product_id: productId,
            detail: row?.detail ?? '实际位于抖店已下架列表',
            actual_location: 'off_shelf',
          });
        }
        continue;
      }
      if (inspected.status === 'draft') {
        if (targetStatus === 'draft') {
          receipts.push({
            source_id: sourceId,
            status: 'draft',
            product_id: productId,
            detail: row?.detail,
            actual_location: 'draft',
          });
        } else {
          receipts.push({
            source_id: sourceId,
            status: 'unverified',
            product_id: productId,
            detail: '商品实际位于草稿箱（不在已下架待上架列表）',
            actual_location: 'draft',
          });
        }
        continue;
      }
      if (includeUnverifiedFallback) {
        receipts.push({
          source_id: sourceId,
          status: 'unverified',
          product_id: productId,
          detail: inspected.detail ?? '已在抖店「全部商品」查到商品但状态暂无法识别',
          actual_location: 'all_products',
        });
      }
      continue;
    }
    if (row?.status === 'audit_rejected') {
      receipts.push({
        source_id: sourceId,
        status: 'audit_rejected',
        ...(productId && { product_id: productId }),
        detail: row.detail ?? '复制日志显示审核驳回',
        actual_location: 'all_products',
      });
      continue;
    }
    if (row?.status === 'under_review') {
      receipts.push({
        source_id: sourceId,
        status: 'under_review',
        ...(productId && { product_id: productId }),
        detail: row.detail ?? '复制日志显示审核中',
        actual_location: 'all_products',
      });
      continue;
    }
    if (!inspectProducts && row?.status === 'off_shelf' && targetStatus === 'draft' && productId) {
      receipts.push({
        source_id: sourceId,
        status: 'off_shelf',
        product_id: productId,
        detail: row.detail,
        actual_location: 'off_shelf',
      });
      continue;
    }
    if (includeUnverifiedFallback) {
      receipts.push({
        source_id: sourceId,
        status: 'unverified',
        ...(productId && { product_id: productId }),
        copying: row?.copying === true,
        detail: row?.copying
          ? '店长搬家仍显示复制中，抖店列表暂未查到'
          : '店长搬家日志和抖店列表暂未查到该商品',
      });
    }
  }
  return receipts;
}

async function readLog(page: Page, targetShopName: string, sourceIds: string[]): Promise<CopyLogRow[]> {
  const rows = page.locator('tbody tr').filter({ hasText: '上家ID' });
  const empty = page.getByText(/^(暂无数据|没有数据)$/).first();
  await rows.first().or(empty).first().waitFor({ timeout: 10_000 });
  return (await rows.allInnerTexts()).map(text => parseCopyLogRow(text, targetShopName))
    .filter((row): row is CopyLogRow => !!row && sourceIds.includes(row.sourceId));
}

async function saveMoveTemplate(page: Page, labelText: string, timeout: { timeout: number }): Promise<void> {
  if (typeof page.getByRole !== 'function') return;
  const saveButton = page.getByRole('button', { name: '保存', exact: true }).first();
  await saveButton.scrollIntoViewIfNeeded?.(timeout).catch(() => undefined);
  const saveResponse = typeof page.waitForResponse === 'function'
    ? page.waitForResponse(
      res => res.url().includes('/dc-template/add') && res.request().method() === 'POST',
      { timeout: Math.max(timeout.timeout, 10_000) },
    )
    : undefined;
  await saveButton.click(timeout);
  if (!saveResponse) return;
  let response;
  try {
    response = await saveResponse;
  } catch (error) {
    throw new Error(`搬家配置未成功保存为「${labelText}」，请先在超级店长搬家页面检查并手动保存搬家配置后重试`, { cause: error });
  }
  const body = await response.json().catch(() => null) as { retCode?: string; retMsg?: string } | null;
  if (!response.ok() || !body || body.retCode !== '0000') {
    const detail = body?.retMsg ? `（${body.retMsg}）` : '';
    throw new Error(`保存搬家配置「${labelText}」失败${detail}，请先在超级店长搬家页面保存配置后重试`);
  }
  // Wait briefly for the post-save dc-template/get refresh to settle.
  await delay(500);
}

export async function ensureMoveTargetOptionChecked(
  page: Page,
  targetStatus: 'draft' | 'off_shelf',
  timeout: { timeout: number },
): Promise<import('playwright').Locator> {
  const labelText = targetStatus === 'off_shelf' ? '下架商品' : '放至草稿箱';
  const targetOption = page.locator('label').filter({ has: page.getByText(labelText, { exact: true }) });
  const targetRadio = targetOption.locator('input[type=radio]');
  const radioGroup = page.locator('[role=radiogroup], .el-radio-group').filter({ has: targetOption }).first();
  // Wait for the async move-template fetch to populate the default radio state before changing it.
  await radioGroup.locator('input[type=radio]:checked').first().waitFor({ state: 'attached', timeout: 5_000 }).catch(() => undefined);
  let switched = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await delay(300);
    await targetOption.scrollIntoViewIfNeeded?.(timeout).catch(() => undefined);
    if (!await targetRadio.isChecked()) {
      await targetOption.click(timeout);
      switched = true;
    }
    for (let tick = 0; tick < 10 && !await targetRadio.isChecked(); tick += 1) {
      await delay(100);
    }
    if (await targetRadio.isChecked()) {
      await delay(300);
      if (await targetRadio.isChecked()) {
        if (switched) {
          await saveMoveTemplate(page, labelText, timeout);
          if (!await targetRadio.isChecked()) continue;
        }
        return targetRadio;
      }
    }
  }
  throw new Error(`搬家配置未选中${labelText}`);
}

export async function ensureDraftOptionChecked(page: Page, timeout: { timeout: number }): Promise<import('playwright').Locator> {
  return ensureMoveTargetOptionChecked(page, 'draft', timeout);
}


interface PreviewStatus {
  successCount: number;
  skipCount: number;
  failCount: number;
  allSkipped: boolean;
}

export function parsePreviewStatus(text: string): PreviewStatus | undefined {
  const successMatch = text.match(/抓取成功[：:]\s*(\d+)/);
  const skipMatch = text.match(/跳过复制[：:]\s*(\d+)/);
  const failMatch = text.match(/抓取失败[：:]\s*(\d+)/);
  const allSkipped = /待复制商品已全部被跳过或抓取失败/.test(text);
  if (!successMatch && !skipMatch && !failMatch && !allSkipped) return undefined;
  return {
    successCount: successMatch ? Number(successMatch[1]) : 0,
    skipCount: skipMatch ? Number(skipMatch[1]) : 0,
    failCount: failMatch ? Number(failMatch[1]) : 0,
    allSkipped,
  };
}

async function dismissUnfinishedPreviewModal(page: Page): Promise<void> {
  const modal = page.getByText('检测到您上次有未提交复制数据', { exact: false }).first();
  if (!await modal.isVisible().catch(() => false)) return;
  const cancelBtn = page.locator('.el-message-box__btns button').filter({ hasText: '取消' }).first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click({ timeout: 3_000 }).catch(() => undefined);
    await delay(300);
  }
}

async function readSkipFailReasons(
  page: Page,
  timeout: { timeout: number },
  hasFailTab: boolean,
): Promise<string[]> {
  const reasons: string[] = [];
  const detailBtn = page.getByRole('button', { name: '查看详情', exact: true }).first();
  if (!await detailBtn.isVisible().catch(() => false)) return reasons;
  try {
    await detailBtn.click(timeout);
    const dialog = page.locator('.el-dialog:visible').filter({ hasText: '查看详情' }).first();
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    const collectTableReasons = async () => {
      const rows = await dialog.locator('tbody tr').allInnerTexts().catch(() => [] as string[]);
      for (const row of rows) {
        const cols = row.split('\t').map(part => part.trim()).filter(Boolean);
        // Columns: [checkbox?, 序号, 图片?, 标题, 原因, 操作?]
        const reason = cols.find(col => /跳过|复制过|违规|不支持|过滤|下架|失败|黑名单|限流|无权|属性|类目|品牌|重复|库存|价格/.test(col))
          ?? cols[cols.length - 2]
          ?? cols[cols.length - 1];
        if (reason && !/^(?:重新复制|删除|导出链接|查看详情)$/.test(reason)) {
          reasons.push(reason.replace(/[，,。]\s*如需修改(?:设置)?请?前往.*$/, '').trim());
        }
      }
    };
    await delay(250);
    await collectTableReasons();
    if (hasFailTab) {
      const failTab = dialog.getByRole('tab', { name: /抓取失败/ }).first();
      if (await failTab.isVisible().catch(() => false)) {
        await failTab.click({ timeout: 3_000 }).catch(() => undefined);
        await delay(250);
        await collectTableReasons();
      }
    }
    const closeBtn = dialog.locator('button.el-dialog__headerbtn').first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: 3_000 }).catch(() => undefined);
    } else {
      await page.keyboard.press('Escape').catch(() => undefined);
    }
    await delay(200);
  } catch {
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  return [...new Set(reasons.filter(Boolean))];
}

async function waitForPreviewSettled(
  page: Page,
  expectedTotal: number,
  timeoutMs: number,
): Promise<PreviewStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: PreviewStatus | undefined;
  while (Date.now() < deadline) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const status = parsePreviewStatus(text);
    if (status) {
      lastStatus = status;
      const done = status.allSkipped || (status.successCount + status.skipCount + status.failCount >= expectedTotal);
      if (done) {
        if (status.successCount === 0) return status;
        const visibleRows = await page.locator('tbody tr:visible').filter({ hasText: '上家类目' }).count().catch(() => 0);
        if (visibleRows >= status.successCount) return status;
      }
    }
    await delay(400);
  }
  if (lastStatus && (lastStatus.allSkipped || lastStatus.skipCount > 0 || lastStatus.failCount > 0)) {
    return lastStatus;
  }
  throw new Error(`店长搬家预览抓取超时（等待 ${expectedTotal} 件商品预览结果未完成）`);
}

export async function copyCjdzOffers(options: {
  page: Page;
  sourceIds: string[];
  targetShopName: string;
  targetStatus?: 'draft' | 'off_shelf';
  verifyShop: (page: Page) => Promise<void>;
  beforeSave: (baseline: string[], skipped: OfferCopyReceipt[]) => void;
}): Promise<OfferCopyReceipt[]> {
  const { page, sourceIds, targetShopName, targetStatus = 'draft', verifyShop, beforeSave } = options;
  if (!sourceIds.length || new Set(sourceIds).size !== sourceIds.length) throw new Error('缺少来源商品或来源商品重复');
  const timeout = { timeout: 10_000 };
  const log = await page.context().newPage();
  try {
    await page.bringToFront?.().catch(() => undefined);
    await verifyShop(page);
    await log.bringToFront?.().catch(() => undefined);
    await log.goto(new URL('/move/batchLog', page.url()).href, { waitUntil: 'domcontentloaded', ...timeout });
    await verifyShop(log);
    const baseline = await readLog(log, targetShopName, sourceIds);
    if (baseline.some(row => row.status !== 'failed')) throw new Error('复制日志已有相同来源商品的记录，请先核对');

    await page.bringToFront?.().catch(() => undefined);
    await dismissUnfinishedPreviewModal(page);
    const previewTab = page.getByRole('tab', { name: '预览复制', exact: true });
    if (await previewTab.getAttribute('aria-selected', timeout).catch(() => null) !== 'true') {
      await previewTab.click(timeout);
    }
    const panel = page.getByRole('tabpanel', { name: '预览复制' });
    const editor = panel.locator('.ProseMirror[contenteditable=true]');
    const links = sourceIds.map(id => `https://detail.1688.com/offer/${id}.html`);
    const validLinkCount = panel.getByText(new RegExp(`一共提交\\s*${links.length}\\s*条链接，其中\\s*0\\s*条不合规`));
    const matchesLinks = async () => {
      const entered = (await editor.innerText(timeout)).split('\n').map(line => line.trim()).filter(Boolean);
      return entered.length === links.length && entered.every((link, index) => link === links[index]);
    };
    await editor.fill(links.join('\n'), timeout);
    // The editor may display newlines before the app recognizes separate links.
    const bulkAccepted = await matchesLinks() && await validLinkCount.waitFor({ timeout: 1_000 })
      .then(() => true, error => {
        if (error instanceof Error && error.name === 'TimeoutError') return false;
        throw error;
      });
    if (!bulkAccepted) {
      await editor.fill('', timeout);
      await editor.fill(links[0], timeout);
      for (const link of links.slice(1)) {
        await editor.press('End', timeout);
        await editor.press('Enter', timeout);
        await page.keyboard.insertText(link);
      }
      if (!await matchesLinks()) throw new Error('预览复制输入的链接与来源不一致');
      await validLinkCount.waitFor(timeout);
    }

    const targetRadio = await ensureMoveTargetOptionChecked(page, targetStatus, timeout);
    await panel.getByRole('button', { name: '开始批量复制', exact: true }).click(timeout);
    const previewStatus = await waitForPreviewSettled(page, links.length, 25_000);
    const previewRows = page.locator('tbody tr:visible').filter({ hasText: '上家类目' });
    const previewIds = previewStatus.successCount > 0
      ? await previewRows.locator('input').evaluateAll(inputs => inputs
        .map(input => (input as HTMLInputElement).value.match(/^A(\d+)$/)?.[1]).filter((id): id is string => Boolean(id)))
      : [];
    if (previewIds.some(id => !sourceIds.includes(id))) {
      throw new Error('复制预览包含非本次请求的来源商品 ID');
    }
    const missingIds = sourceIds.filter(id => !previewIds.includes(id));
    let skippedReasons: string[] = [];
    if (missingIds.length > 0 && (previewStatus.skipCount > 0 || previewStatus.failCount > 0 || previewStatus.allSkipped)) {
      skippedReasons = await readSkipFailReasons(page, timeout, previewStatus.failCount > 0);
    } else if (missingIds.length > 0) {
      throw new Error('复制预览无法核对全部来源商品 ID');
    }
    const defaultSkipDetail = skippedReasons.length
      ? `店长搬家已跳过：${skippedReasons.join('；')}`
      : previewStatus.failCount > 0 && previewStatus.skipCount === 0
        ? '店长搬家抓取商品失败'
        : '店长搬家已跳过复制（可能已复制过或命中搬家跳过规则）';
    const preSubmitFailures: OfferCopyReceipt[] = missingIds.map(id => ({
      source_id: id,
      status: 'failed',
      detail: defaultSkipDetail,
    }));

    if (previewIds.length === 0) {
      const backBtn = page.getByRole('button', { name: '上一步', exact: true }).first();
      if (await backBtn.isVisible().catch(() => false)) {
        await backBtn.click({ timeout: 3_000 }).catch(() => undefined);
      }
      return preSubmitFailures;
    }

    const preflight = page.getByText(/请上传水洗标\/吊牌图|商品属性有必填项未设置/).first();
    if (await preflight.isVisible()) {
      const reason = (await preflight.innerText().catch(() => '')).trim() || '复制预览有未填写的必填商品资料';
      const backBtn = page.getByRole('button', { name: '上一步', exact: true }).first();
      if (await backBtn.isVisible().catch(() => false)) {
        await backBtn.click({ timeout: 3_000 }).catch(() => undefined);
      }
      return sourceIds.map(id => {
        const preFailed = preSubmitFailures.find(item => item.source_id === id);
        return preFailed ?? { source_id: id, status: 'failed' as const, detail: `缺少必填资料：${reason}` };
      });
    }
    await verifyShop(page);
    if (!await targetRadio.isChecked()) {
      throw new Error(targetStatus === 'off_shelf' ? '提交前的下架商品设置发生变化' : '提交前的草稿箱设置发生变化');
    }
    beforeSave(baseline.map(row => row.key), preSubmitFailures);
    await page.getByRole('button', { name: '提交复制', exact: true }).click(timeout);
    await page.getByText(/已提交商品复制/).first().waitFor(timeout);

    return preSubmitFailures;
  } finally {
    await log.close().catch(() => undefined);
  }
}

export async function checkCjdzCopyStatus(options: {
  baseline?: string[];
  page: Page;
  items: ReadonlyArray<{ sourceId: string; productId?: string }>;
  targetShopName: string;
  targetStatus?: 'draft' | 'off_shelf';
  verifyShop: (page: Page) => Promise<void>;
  verifyDrafts: (ids: string[]) => Promise<string[]>;
  inspectProducts?: (ids: string[]) => Promise<DoudianProductCheck[]>;
  includeUnverifiedFallback?: boolean;
}): Promise<OfferCopyReceipt[]> {
  const { page, items, targetShopName, targetStatus = 'draft', verifyShop, verifyDrafts, inspectProducts, includeUnverifiedFallback = false } = options;
  const sourceIds = items.map(item => item.sourceId);
  if (!sourceIds.length || new Set(sourceIds).size !== sourceIds.length) return [];
  await page.bringToFront?.().catch(() => undefined);
  await verifyShop(page);
  const rows = (await readLog(page, targetShopName, sourceIds)).filter(row => !options.baseline?.includes(row.key));
  if (options.baseline && new Set(rows.map(row => row.sourceId)).size !== rows.length) {
    throw new Error('复制日志存在重复来源记录，请到店长搬家核对');
  }
  const fallbackProducts = new Map(
    items.filter(item => item.productId?.trim()).map(item => [item.sourceId, item.productId!.trim()]),
  );
  return resolveCopyReceipts({
    sourceIds,
    rows,
    targetStatus,
    verifyDrafts,
    inspectProducts,
    fallbackProducts,
    includeUnverifiedFallback,
  });
}
