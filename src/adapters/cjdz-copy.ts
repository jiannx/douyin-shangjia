import type { Page } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import type { OfferCopyReceipt } from '../domain/offer-copy.js';

interface CopyLogRow {
  key: string;
  sourceId: string;
  status: 'failed' | 'off_shelf' | 'online' | 'copied' | 'pending';
  productId?: string;
  detail?: string;
}

export function parseCopyLogRow(text: string, targetShopName: string): CopyLogRow | undefined {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const sourceId = lines.map(line => line.match(/^上家ID[：:]\s*(\d+)$/)?.[1]).find(Boolean);
  if (!sourceId || !lines.some(line => line.match(/^店铺[：:]\s*(.+)$/)?.[1] === targetShopName)) return;
  const timestampIndex = lines.findIndex(line => /^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d$/.test(line));
  const batch = lines.find(line => /^\d{8}_\d+$/.test(line));
  const key = `${sourceId}/${batch ?? ''}/${lines[timestampIndex] ?? ''}`;
  if (timestampIndex < 0) return { key, sourceId, status: 'pending' };
  const productId = timestampIndex >= 0 && /^\d{6,}$/.test(lines[timestampIndex + 1] ?? '') ? lines[timestampIndex + 1] : undefined;
  const failure = lines.indexOf('复制失败');
  if (failure >= 0 && lines[failure + 1] && !productId) return { key, sourceId, status: 'failed', detail: lines[failure + 1] };
  if (productId && lines.includes('复制成功')) {
    if (lines.includes('已上架')) return { key, sourceId, productId, status: 'online' };
    return { key, sourceId, productId, status: lines.includes('已下架') ? 'off_shelf' : 'copied' };
  }
  return { key, sourceId, status: 'pending' };
}

async function readLog(page: Page, targetShopName: string, sourceIds: string[]): Promise<CopyLogRow[]> {
  const rows = page.locator('tbody tr').filter({ hasText: '上家ID' });
  const empty = page.getByText(/^(暂无数据|没有数据)$/).first();
  await rows.first().or(empty).first().waitFor({ timeout: 10_000 });
  return (await rows.allInnerTexts()).map(text => parseCopyLogRow(text, targetShopName))
    .filter((row): row is CopyLogRow => !!row && sourceIds.includes(row.sourceId));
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
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await delay(300);
    await targetOption.scrollIntoViewIfNeeded?.(timeout).catch(() => undefined);
    if (!await targetRadio.isChecked()) {
      await targetOption.click(timeout);
    }
    for (let tick = 0; tick < 10 && !await targetRadio.isChecked(); tick += 1) {
      await delay(100);
    }
    if (await targetRadio.isChecked()) {
      await delay(300);
      if (await targetRadio.isChecked()) return targetRadio;
    }
  }
  throw new Error(`搬家配置未选中${labelText}`);
}

export async function ensureDraftOptionChecked(page: Page, timeout: { timeout: number }): Promise<import('playwright').Locator> {
  return ensureMoveTargetOptionChecked(page, 'draft', timeout);
}

export async function copyCjdzOffers(options: {
  page: Page;
  sourceIds: string[];
  targetShopName: string;
  targetStatus?: 'draft' | 'off_shelf';
  verifyShop: (page: Page) => Promise<void>;
  verifyDrafts: (ids: string[]) => Promise<string[]>;
  beforeSave: () => void;
}): Promise<OfferCopyReceipt[]> {
  const { page, sourceIds, targetShopName, targetStatus = 'draft', verifyShop, verifyDrafts, beforeSave } = options;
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
    const oldRows = new Set(baseline.map(row => row.key));

    await page.bringToFront?.().catch(() => undefined);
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
    await page.getByText(new RegExp(`抓取成功[：:]\\s*${links.length}(?!\\d)`)).waitFor(timeout);
    const previewRows = page.locator('tbody tr:visible').filter({ hasText: '上家类目' });
    const previewIds = await previewRows.locator('input').evaluateAll(inputs => inputs
      .map(input => (input as HTMLInputElement).value.match(/^A(\d+)$/)?.[1]).filter(Boolean));
    if (previewIds.length !== sourceIds.length || sourceIds.some(id => !previewIds.includes(id))) throw new Error('复制预览无法核对全部来源商品 ID');
    const preflight = page.getByText(/请上传水洗标\/吊牌图|商品属性有必填项未设置/).first();
    if (await preflight.isVisible()) throw new Error('复制预览有未填写的必填商品资料');
    await verifyShop(page);
    if (!await targetRadio.isChecked()) {
      throw new Error(targetStatus === 'off_shelf' ? '提交前的下架商品设置发生变化' : '提交前的草稿箱设置发生变化');
    }
    beforeSave();
    await page.getByRole('button', { name: '提交复制', exact: true }).click(timeout);
    await page.getByText(/已提交商品复制/).first().waitFor(timeout);

    const maxProbes = 5;
    for (let probe = 0; probe < maxProbes; probe += 1) {
      if (probe) await delay(2_000);
      await log.bringToFront?.().catch(() => undefined);
      await log.reload({ waitUntil: 'domcontentloaded', ...timeout });
      await verifyShop(log);
      const fresh = (await readLog(log, targetShopName, sourceIds)).filter(row => !oldRows.has(row.key));
      if (new Set(fresh.map(row => row.sourceId)).size !== fresh.length) throw new Error('复制日志存在重复来源记录');
      const unexpectedOnline = fresh.find(row => row.status === 'online');
      if (unexpectedOnline) throw new Error(`来源商品 ${unexpectedOnline.sourceId} 的复制日志显示已上架（${unexpectedOnline.productId}），请核对目标店铺`);
      const lastProbe = probe === maxProbes - 1;
      if (!lastProbe && (fresh.length !== sourceIds.length || fresh.some(row => row.status === 'pending'))) continue;
      const expectedLogStatus = targetStatus === 'off_shelf' ? 'off_shelf' : 'copied';
      const draftsToVerify = fresh.filter(row => row.status === expectedLogStatus && row.productId).map(row => row.productId!);
      const verified = new Set(draftsToVerify.length ? await verifyDrafts(draftsToVerify) : []);
      if (!lastProbe && draftsToVerify.some(id => !verified.has(id))) continue;
      return fresh.flatMap(row => {
        if (row.status === 'pending' || row.status === 'online') return [];
        if (row.status === expectedLogStatus) {
          if (!row.productId || !verified.has(row.productId)) return [];
          return [{ source_id: row.sourceId, status: 'draft' as const, product_id: row.productId, detail: row.detail }];
        }
        if (targetStatus === 'off_shelf' && row.status === 'copied') return [];
        return [{ source_id: row.sourceId, status: row.status === 'copied' ? 'draft' : row.status,
          product_id: row.productId, detail: row.detail }];
      });
    }
    throw new Error('未能从复制日志和草稿列表核实本批次的全部商品');
  } finally {
    await log.close().catch(() => undefined);
  }
}
