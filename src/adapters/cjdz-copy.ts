import type { Locator, Page } from 'playwright';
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

export async function copyCjdzOffers(options: {
  page: Page;
  sourceIds: string[];
  targetShopName: string;
  verifyShop: (page: Page) => Promise<void>;
  verifyDrafts: (ids: string[]) => Promise<string[]>;
  beforeSave: () => void;
}): Promise<OfferCopyReceipt[]> {
  const { page, sourceIds, targetShopName, verifyShop, verifyDrafts, beforeSave } = options;
  const timeout = { timeout: 10_000 };
  const log = await page.context().newPage();
  try {
    await verifyShop(page);
    await log.goto(new URL('/move/batchLog', page.url()).href, { waitUntil: 'domcontentloaded', ...timeout });
    await verifyShop(log);
    const baseline = await readLog(log, targetShopName, sourceIds);
    if (baseline.some(row => row.status !== 'failed')) throw new Error('复制日志已有相同来源商品的记录，请先核对');
    const oldRows = new Set(baseline.map(row => row.key));

    await page.getByRole('tab', { name: '预览复制', exact: true }).click(timeout);
    const panel = page.getByRole('tabpanel', { name: '预览复制' });
    const editor = panel.locator('.ProseMirror[contenteditable=true]');
    const links = sourceIds.map(id => `https://detail.1688.com/offer/${id}.html`);
    await editor.fill(links[0], timeout);
    for (const link of links.slice(1)) {
      await editor.press('End', timeout);
      await editor.press('Enter', timeout);
      await page.keyboard.insertText(link);
    }
    const entered = (await editor.innerText(timeout)).split('\n').map(line => line.trim()).filter(Boolean);
    if (entered.length !== links.length || entered.some((link, index) => link !== links[index])) throw new Error('预览复制输入的链接与来源不一致');
    await panel.getByText(new RegExp(`一共提交\\s*${links.length}\\s*条链接，其中\\s*0\\s*条不合规`)).waitFor(timeout);

    const draftOption = page.locator('label').filter({ has: page.getByText('放至草稿箱', { exact: true }) });
    await draftOption.click(timeout);
    const draftRadio = draftOption.locator('input[type=radio]');
    if (!await draftRadio.isChecked()) throw new Error('搬家配置未选中放至草稿箱');
    await panel.getByRole('button', { name: '开始批量复制', exact: true }).click(timeout);
    await page.getByText(new RegExp(`抓取成功[：:]\\s*${links.length}(?!\\d)`)).waitFor(timeout);
    const previewRows = page.locator('tbody tr:visible').filter({ hasText: '上家类目' });
    const previewIds = await previewRows.locator('input').evaluateAll(inputs => inputs
      .map(input => (input as HTMLInputElement).value.match(/^A(\d+)$/)?.[1]).filter(Boolean));
    if (previewIds.length !== sourceIds.length || sourceIds.some(id => !previewIds.includes(id))) throw new Error('复制预览无法核对全部来源商品 ID');
    const preflight = page.getByText(/请上传水洗标\/吊牌图|商品属性有必填项未设置/).first();
    if (await preflight.isVisible()) throw new Error('复制预览有未填写的必填商品资料');
    await verifyShop(page);
    if (!await draftRadio.isChecked()) throw new Error('提交前的草稿箱设置发生变化');
    beforeSave();
    await page.getByRole('button', { name: '提交复制', exact: true }).click(timeout);
    await page.getByText(/已提交商品复制/).first().waitFor(timeout);

    for (let probe = 0; probe < 5; probe += 1) {
      if (probe) await delay(2_000);
      await log.reload({ waitUntil: 'domcontentloaded', ...timeout });
      await verifyShop(log);
      const fresh = (await readLog(log, targetShopName, sourceIds)).filter(row => !oldRows.has(row.key));
      if (new Set(fresh.map(row => row.sourceId)).size !== fresh.length) throw new Error('复制日志存在重复来源记录');
      const unexpectedOnline = fresh.find(row => row.status === 'online');
      if (unexpectedOnline) throw new Error(`来源商品 ${unexpectedOnline.sourceId} 的复制日志显示已上架（${unexpectedOnline.productId}），请核对目标店铺`);
      if (fresh.length !== sourceIds.length || fresh.some(row => row.status === 'pending')) continue;
      const draftsToVerify = fresh.filter(row => row.status === 'copied').map(row => row.productId!);
      const verified = draftsToVerify.length ? await verifyDrafts(draftsToVerify) : [];
      if (draftsToVerify.some(id => !verified.includes(id))) continue;
      return fresh.flatMap(row => row.status === 'pending' || row.status === 'online' ? [] : [{ source_id: row.sourceId,
        status: row.status === 'copied' ? 'draft' : row.status, product_id: row.productId, detail: row.detail }]);
    }
    throw new Error('未能从复制日志和草稿列表核实本批次的全部商品');
  } finally {
    await log.close().catch(() => undefined);
  }
}
