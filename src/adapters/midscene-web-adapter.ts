import fs from 'node:fs';
import path from 'node:path';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';
import type { Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';
import { CaptchaDetectedError } from '../runner/stage-adapters.js';
import type { DraftShopResult, PublishInput, WebAutomationAdapter } from '../runner/stage-adapters.js';
import type { StageName } from '../types.js';

function requireEnv(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`请配置 ${key}`);
  return value;
}

type Erp = 'miaoshou' | 'doudian';

interface BrowserSession {
  page: Page;
  agent: PlaywrightAgent;
}

async function readRowIds(rows: Locator, attribute: string): Promise<string[]> {
  const ids = await rows.evaluateAll((elements, attr) => elements.map((element) => element.getAttribute(attr)), attribute);
  if (ids.some((id) => !id?.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('ERP 商品行包含空白或重复的标识');
  }
  return ids as string[];
}

async function selectExactRows(
  rows: Locator, rowIds: string[], selected: Set<string>, idAttribute: string, checkboxSelector: string, count: Locator,
): Promise<void> {
  for (const [index, id] of rowIds.entries()) {
    const row = rows.nth(index);
    if (await row.getAttribute(idAttribute) !== id) throw new Error('ERP 商品列表发生变化');
    await row.locator(checkboxSelector).setChecked(selected.has(id), { timeout: 5000 });
  }
  if (await rows.count() !== rowIds.length) throw new Error('ERP 商品列表发生变化');
  for (const [index, id] of rowIds.entries()) {
    const row = rows.nth(index);
    if (await row.getAttribute(idAttribute) !== id || await row.locator(checkboxSelector).isChecked() !== selected.has(id)) {
      throw new Error('ERP 选中项与目标商品不一致');
    }
  }
  if ((await count.innerText({ timeout: 5000 })).trim() !== String(selected.size)) {
    throw new Error('ERP 全局选中数与目标商品数量不一致');
  }
}

export class MidsceneWebAdapter implements WebAutomationAdapter {
  private browser: Browser | undefined;
  private readonly pausedPages = new Map<string, BrowserSession>();

  constructor(
    private readonly dataDir = path.resolve(process.cwd(), 'data/captures'),
    private readonly options: { verifyTestShop?: boolean; recordEvidence?: boolean } = {},
  ) {}

  async disconnect(): Promise<void> {
    // Playwright disconnects from the external Chrome without terminating it.
    await this.browser?.close();
    this.browser = undefined;
  }

  private async verifyShop(page: Page, prefix: string, url: string): Promise<void> {
    if (!this.options.verifyTestShop) return;
    const selector = requireEnv(`${prefix}_TEST_SHOP_SELECTOR`);
    const expected = requireEnv(`${prefix}_TEST_SHOP_ID`);
    if (new URL(page.url()).origin !== new URL(url).origin) throw new Error('ERP 页面已跳转，无法核验测试店铺');
    const shop = page.locator(selector);
    await shop.waitFor({ state: 'visible', timeout: 5000 });
    if ((await shop.innerText({ timeout: 5000 })).trim() !== expected) {
      throw new Error('当前 ERP 店铺与配置的测试店铺不符');
    }
  }

  private async record(jobId: string, label: string, page: Page, data?: unknown): Promise<void> {
    if (!this.options.recordEvidence) return;
    const base = path.join(this.dataDir, jobId, `${label}_${Date.now()}`);
    try {
      await fs.promises.mkdir(path.dirname(base), { recursive: true });
      if (data !== undefined) await fs.promises.writeFile(base + '.json', JSON.stringify(data, null, 2));
      await page.screenshot({ path: base + '.png', timeout: 5000 });
    } catch (error) {
      console.warn('[Evidence] ERP 或 1688 页面记录未保存', error);
    }
  }

  private async withPage<T>(jobId: string, targetUrl: string, run: (session: BrowserSession) => Promise<T>): Promise<T> {
    const key = `${jobId}:${targetUrl}`;
    let session = this.pausedPages.get(key);
    this.pausedPages.delete(key);
    if (!session || session.page.isClosed()) {
      if (session) await session.agent.destroy();
      if (!this.browser?.isConnected()) {
        this.browser = await chromium.connectOverCDP(requireEnv('CHROME_CDP_URL'), { timeout: 15_000 });
      }
      const context = this.browser.contexts()[0];
      if (!context) throw new Error('持久化 Chrome 没有可用的浏览器上下文');
      const page = await context.newPage();
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        session = { page, agent: new PlaywrightAgent(page) };
      } catch (error) {
        await page.close();
        throw error;
      }
    }
    try {
      return await run(session);
    } catch (error) {
      if (error instanceof CaptchaDetectedError) this.pausedPages.set(key, session);
      throw error;
    } finally {
      if (!this.pausedPages.has(key)) {
        await Promise.allSettled([session.agent.destroy(), session.page.close()]);
      }
    }
  }

  private async checkCaptcha(
    { page, agent }: BrowserSession, jobId: string, stage: StageName, mutationAttempted = false,
  ): Promise<void> {
    if (!await agent.aiBoolean('页面是否出现滑块验证码、安全验证、登录过期或强制登录')) return;
    const screenshot = path.join(this.dataDir, jobId, `captcha_${stage}_${Date.now()}.png`);
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot });
    if (mutationAttempted) throw new Error(`ERP 操作已开始但结果待核对，请人工核对后处理。截图 ${screenshot}`);
    throw new CaptchaDetectedError(stage, screenshot);
  }

  async search1688ByImage(input: { jobId: string; itemId: string; localImagePath: string }): Promise<Alibaba1688ShopCandidate[]> {
    return this.withPage(input.jobId, requireEnv('ALIBABA_1688_ENTRY_URL'), async (session) => {
      const { page, agent } = session;
      await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 15_000 }),
          agent.aiAct('点击以图搜款的本地图片上传按钮，打开文件选择器。'),
        ]);
        await chooser.setFiles(input.localImagePath);
        await agent.aiWaitFor('以图搜结果已加载，或者出现验证码、登录拦截。', { timeoutMs: 20_000 });
      } catch (error) {
        await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
        throw error;
      }
      await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
      const shops = await agent.aiQuery<Alibaba1688ShopCandidate[]>(
        '提取前 8 个同款货源店铺，返回 JSON 数组：{ shopName, shopUrl, supportsDropshipping, repeatBuyerRate, ratingScore, unitPrice }',
      );
      await this.record(input.jobId, `1688_${input.itemId}`, page, shops);
      return Array.isArray(shops) ? shops : [];
    });
  }

  async draftTopProducts(input: { jobId: string; shopId: string; shopUrl: string; topN: number; beforeSave: (ids: string[]) => void; erp: Erp }): Promise<DraftShopResult> {
    const prefix = input.erp.toUpperCase();
    const entryUrl = requireEnv(`${prefix}_ENTRY_URL`);
    const shopInput = requireEnv(`${prefix}_SOURCE_SHOP_INPUT_SELECTOR`);
    const searchButton = requireEnv(`${prefix}_SOURCE_SEARCH_BUTTON_SELECTOR`);
    const sourceRows = requireEnv(`${prefix}_SOURCE_SALES_DESC_ROW_SELECTOR`);
    const sourceAttribute = requireEnv(`${prefix}_SOURCE_ID_ATTRIBUTE`);
    const sourceCheckbox = requireEnv(`${prefix}_SOURCE_CHECKBOX_SELECTOR`);
    const selectedCount = requireEnv(`${prefix}_SOURCE_SELECTED_COUNT_SELECTOR`);
    const saveDraft = requireEnv(`${prefix}_SAVE_DRAFT_BUTTON_SELECTOR`);
    const receiptReady = requireEnv(`${prefix}_DRAFT_RECEIPT_READY_SELECTOR`);
    const receiptSelector = requireEnv(`${prefix}_DRAFT_RECEIPT_ROW_SELECTOR`);
    const idAttribute = requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    return this.withPage(input.jobId, entryUrl, async (session) => {
      const { page } = session;
      await this.checkCaptcha(session, input.jobId, 'M5a_Draft');
      await this.verifyShop(page, prefix, entryUrl);
      const receiptRows = page.locator(receiptSelector);
      const ready = page.locator(receiptReady);
      const products = page.locator(sourceRows);
      if (await ready.isVisible() || await receiptRows.count() > 0) throw new Error('导入前已存在草稿回执');
      if (await products.count() === 0) {
        await page.locator(shopInput).fill(input.shopUrl, { timeout: 5000 });
        await page.locator(searchButton).click({ timeout: 5000 });
      } else {
        if (await page.locator(shopInput).inputValue({ timeout: 5000 }) !== input.shopUrl) {
          throw new Error('采集页的店铺与当前任务不一致');
        }
      }
      try {
        await products.first().waitFor({ timeout: 15_000 });
      } catch (error) {
        await this.checkCaptcha(session, input.jobId, 'M5a_Draft');
        throw error;
      }
      const sourceIds = await readRowIds(products, sourceAttribute);
      const selected = new Set(sourceIds.slice(0, input.topN));
      if (!selected.size) throw new Error('采集页没有可选商品');
      await this.checkCaptcha(session, input.jobId, 'M5a_Draft');
      await selectExactRows(products, sourceIds, selected, sourceAttribute, sourceCheckbox, page.locator(selectedCount));
      await this.verifyShop(page, prefix, entryUrl);
      input.beforeSave([...selected]);
      await page.locator(saveDraft).click({ timeout: 5000 });
      try {
        await ready.waitFor({ timeout: 20_000 });
      } catch (error) {
        await this.checkCaptcha(session, input.jobId, 'M5a_Draft', true);
        throw error;
      }
      const draftIds = await readRowIds(receiptRows, idAttribute);
      await this.record(input.jobId, 'erp_draft', page, { shop_id: input.shopId, source_ids: [...selected], draft_ids: draftIds });
      if (draftIds.length > selected.size) throw new Error('草稿导入回执超过本次选择数量，请核对 ERP');
      const failed = selected.size - draftIds.length;
      return { draft_success_count: draftIds.length, draft_failed_count: failed,
        warnings: failed ? [`${failed} 款商品未出现在成功回执中，请检查 ERP 导入记录`] : [], draft_ids: draftIds };
    });
  }

  async publishDraftBatch(input: PublishInput & { beforeSubmit(): void }): Promise<{ published_ids: string[] }> {
    const prefix = input.erp.toUpperCase();
    const draftUrl = requireEnv(`${prefix}_DRAFT_URL`);

    const rowSelector = requireEnv(`${prefix}_DRAFT_ROW_SELECTOR`);
    const idAttribute = requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    const checkboxSelector = requireEnv(`${prefix}_DRAFT_CHECKBOX_SELECTOR`);
    const selectedCountSelector = requireEnv(`${prefix}_SELECTED_COUNT_SELECTOR`);
    const publishSelector = requireEnv(`${prefix}_PUBLISH_BUTTON_SELECTOR`);

    await this.withPage(input.jobId, draftUrl, async (session) => {
      const { page } = session;
      await this.checkCaptcha(session, input.jobId, 'M5b_Publish');
      await this.verifyShop(page, prefix, draftUrl);
      const rows = page.locator(rowSelector);
      await rows.first().waitFor({ timeout: 15_000 });
      const rowIds = await readRowIds(rows, idAttribute);
      const approved = new Set(input.draftIds);
      if (approved.size === 0 || approved.size !== input.draftIds.length || input.draftIds.some((id) => !rowIds.includes(id))) {
        throw new Error(`草稿列表缺少批次 ${input.batchId} 的已审批商品`);
      }
      await this.checkCaptcha(session, input.jobId, 'M5b_Publish');
      await selectExactRows(rows, rowIds, approved, idAttribute, checkboxSelector, page.locator(selectedCountSelector));
      await this.verifyShop(page, prefix, draftUrl);
      input.beforeSubmit();
      await page.locator(publishSelector).click({ timeout: 5000 });
      await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true);
    });
    return { published_ids: await this.verifyPublished(input) };
  }

  async verifyPublished(input: PublishInput): Promise<string[]> {
    const prefix = input.erp.toUpperCase();
    const url = requireEnv(`${prefix}_PUBLISHED_URL`);
    return this.withPage(input.jobId, url, async (session) => {
      const { page } = session;
      await this.verifyShop(page, prefix, url);
      const rows = page.locator(requireEnv(`${prefix}_PUBLISHED_ROW_SELECTOR`));
      try {
        await rows.first().waitFor({ timeout: 15_000 });
      } catch (error) {
        await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true);
        throw error;
      }
      const ids = new Set(await readRowIds(rows, requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`)));
      const verified = input.draftIds.filter(id => ids.has(id));
      await this.record(input.jobId, 'erp_published', page, { batch_id: input.batchId, approved_ids: input.draftIds, verified_ids: verified });
      return verified;
    });
  }
}
