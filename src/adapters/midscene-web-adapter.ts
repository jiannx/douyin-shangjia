import fs from 'node:fs';
import path from 'node:path';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { is1688OfferId, parse1688ShopId, type Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';
import type { OfferCopyReceipt } from '../domain/offer-copy.js';
import { copyCjdzOffers } from './cjdz-copy.js';
import { CaptchaDetectedError } from '../runner/stage-adapters.js';
import type { DraftShopResult, PublishInput, WebAutomationAdapter } from '../runner/stage-adapters.js';
import type { StageName } from '../types.js';
import { writeItemEvidence } from '../store/item-evidence.js';

function requireEnv(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`请配置 ${key}`);
  return value;
}

type Erp = 'miaoshou' | 'doudian';

interface BrowserSession {
  page: Page;
  agent?: PlaywrightAgent;
  detailPages?: Page[];
  detailResults?: Map<string, SourcingCandidate | null>;
  detailOffers?: SourcingOffer[];
  challengePage?: Page;
  imageSearchSubmitted?: boolean;
}

type SourcingCandidate = Alibaba1688ShopCandidate & { offerUrl: string };
type SourcingOffer = { id: string; price: number | null };
const imageSearchPath = '/kapp/1688-search/pc-image-search/';
const imageSearchCards = '.major-offer[data-tracker="offer"]';

function sourcingGate(url: URL): string | undefined {
  if (['login.1688.com', 'login.taobao.com', 'passport.taobao.com'].includes(url.hostname)) {
    return '1688 以图搜款需要登录，请登录后继续';
  }
  if (url.hostname.endsWith('.1688.com') && url.pathname.includes('/_____tmd_____/')) {
    return '1688 以图搜款触发安全验证，请在浏览器完成后继续';
  }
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
  private connecting?: Promise<Browser>;
  private sourcingLoginPage?: Page;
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

  private async browserContext(): Promise<BrowserContext> {
    if (!this.browser?.isConnected()) {
      this.connecting ??= chromium.connectOverCDP(requireEnv('CHROME_CDP_URL'), { timeout: 15_000, noDefaults: true })
        .finally(() => { this.connecting = undefined; });
      this.browser = await this.connecting;
    }
    const context = this.browser.contexts()[0];
    if (!context) throw new Error('持久化 Chrome 没有可用的浏览器上下文');
    return context;
  }

  async openSourcingBrowser(jobId: string): Promise<void> {
    const target = requireEnv('ALIBABA_1688_ENTRY_URL');
    const context = await this.browserContext();
    const paused = [...this.pausedPages.entries()].find(([key, { page }]) => {
      const [pausedJob, pausedUrl] = JSON.parse(key);
      return pausedJob === jobId && pausedUrl === target && !page.isClosed();
    })?.[1];
    const loginPage = this.sourcingLoginPage;
    const existing = paused?.page ?? (loginPage && !loginPage.isClosed() &&
      (loginPage.url() === target || sourcingGate(new URL(loginPage.url()))) ? loginPage : undefined);
    const page = paused?.challengePage && !paused.challengePage.isClosed()
      ? paused.challengePage : existing ?? await context.newPage();
    try {
      if (!existing) {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        this.sourcingLoginPage = page;
      }
      await page.bringToFront();
    } catch (error) {
      if (!existing) await page.close().catch(() => undefined);
      throw error;
    }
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

  matchedOfferTarget(): string {
    const target = requireEnv('DOUDIAN_TARGET_SHOP_ID');
    if (this.options.verifyTestShop && target !== requireEnv('DOUDIAN_TEST_SHOP_ID')) {
      throw new Error('按商品链接复制的目标店铺必须和验收店铺一致');
    }
    return target;
  }

  private async verifyMatchedShop(page: Page, url: string, targetShopId: string): Promise<void> {
    if (this.matchedOfferTarget() !== targetShopId || new URL(page.url()).origin !== new URL(url).origin) {
      throw new Error('当前 ERP 页面或配置与已记录的目标店铺不一致');
    }
    const shop = page.locator(requireEnv('DOUDIAN_TARGET_SHOP_SELECTOR'));
    const idAttribute = process.env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE?.trim();
    await shop.waitFor({ state: 'visible', timeout: 5_000 });
    const actual = idAttribute ? await shop.getAttribute(idAttribute, { timeout: 5_000 }) : await shop.innerText({ timeout: 5_000 });
    if (actual?.trim() !== targetShopId) throw new Error('当前 ERP 店铺与预期目标店铺不一致');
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

  private async recordSourcing(input: { jobId: string; itemId: string }, page: Page, candidates: Alibaba1688ShopCandidate[]): Promise<void> {
    const image = await page.screenshot({ timeout: 5000 }).catch(() => undefined);
    await writeItemEvidence(this.dataDir, input.jobId, input.itemId, { kind: '1688', candidates },
      image ? [{ image, label: '1688 图搜结果' }] : [])
      .catch(error => console.warn('[Evidence] 1688 货源资料未保存', error));
  }

  private async withPage<T>(jobId: string, targetUrl: string, run: (session: BrowserSession) => Promise<T>,
    options: { itemId?: string; keepPopup?: boolean } = {},
  ): Promise<T> {
    const key = JSON.stringify([jobId, targetUrl, options.itemId]);
    let session = this.pausedPages.get(key);
    this.pausedPages.delete(key);
    if (!session || session.page.isClosed()) {
      if (session) await Promise.allSettled([session.agent?.destroy(), ...(session.detailPages ?? []).map(page => page.close())]);
      const context = await this.browserContext();
      const page = await context.newPage();
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        session = { page, agent: options.keepPopup ? undefined : new PlaywrightAgent(page) };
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
        await Promise.allSettled([session.agent?.destroy(), session.page.close(), ...(session.detailPages ?? []).map(page => page.close())]);
      }
    }
  }

  private async checkCaptcha(
    { page, agent }: BrowserSession, jobId: string, stage: StageName, mutationAttempted = false, checkWithVision = true,
  ): Promise<void> {
    const reason = stage === 'M3_Sourcing' ? sourcingGate(new URL(page.url())) : undefined;
    if (!reason) {
      if (!checkWithVision) return;
      const checker = agent ?? new PlaywrightAgent(page, { forceSameTabNavigation: false });
      try {
        if (!await checker.aiBoolean('页面是否出现滑块验证码、安全验证、登录过期或强制登录')) return;
      } finally {
        if (!agent) await checker.destroy().catch(() => undefined);
      }
    }
    const screenshot = path.join(this.dataDir, jobId, `captcha_${stage}_${Date.now()}.png`);
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot });
    if (mutationAttempted) throw new Error(`ERP 操作已开始但结果待核对，请人工核对后处理。截图 ${screenshot}`);
    throw new CaptchaDetectedError(stage, screenshot, reason);
  }

  async search1688ByImage(input: { jobId: string; itemId: string; localImagePath: string }): Promise<Alibaba1688ShopCandidate[]> {
    const entryUrl = requireEnv('ALIBABA_1688_ENTRY_URL');
    const entry = new URL(entryUrl);
    const useHomepage = entry.origin === 'https://www.1688.com' && entry.pathname === '/';
    return this.withPage(input.jobId, entryUrl, async (session) => {
      if (useHomepage) {
        return this.search1688FromHomepage(session, input);
      }
      const { page } = session;
      const agent = session.agent ??= new PlaywrightAgent(page);
      await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
      if (!session.imageSearchSubmitted) {
        try {
          const [chooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 15_000 }),
            agent.aiAct('点击以图搜款的本地图片上传按钮，打开文件选择器。'),
          ]);
          await chooser.setFiles(input.localImagePath);
          session.imageSearchSubmitted = true;
          await agent.aiWaitFor('以图搜结果已加载，或者出现验证码、登录拦截。', { timeoutMs: 20_000 });
        } catch (error) {
          await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
          throw error;
        }
      }
      await this.checkCaptcha(session, input.jobId, 'M3_Sourcing');
      const offers = session.detailOffers ??= await page.locator('a[href]:visible').evaluateAll(anchors => {
        const byId = new Map<string, number | null>();
        for (const anchor of anchors) {
          const address = (anchor as HTMLAnchorElement).href;
          if (!address.startsWith('https://detail.1688.com/offer/')) continue;
          const href = new URL(address);
          const id = href.pathname.match(/^\/offer\/([1-9]\d{5,24})\.html$/)?.[1];
          if (!id || href.origin !== 'https://detail.1688.com' || href.username || href.password || byId.has(id)) continue;
          const card = anchor.closest<HTMLElement>('article, li, [data-tracker="offer"]') ?? anchor as HTMLElement;
          const price = card.innerText.match(/[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/)?.[1];
          byId.set(id, price ? Number(price.replace(/\s/g, '')) : null);
          if (byId.size >= 8) break;
        }
        return [...byId].map(([id, price]) => ({ id, price }));
      });
      if (offers.length) return this.read1688Offers(session, input, offers);
      const shops = await agent.aiQuery<Alibaba1688ShopCandidate[]>(
        '提取前 8 个同款货源店铺，返回 JSON 数组：{ shopName, shopUrl, supportsDropshipping, repeatBuyerRate, ratingScore, unitPrice }',
      );
      // The vision-only fallback cannot establish provenance for an offer ID.
      const candidates = Array.isArray(shops) ? shops.map(shop => ({ ...shop, offerId: undefined })) : [];
      await this.recordSourcing(input, page, candidates);
      return candidates;
    }, { itemId: input.itemId, keepPopup: useHomepage });
  }

  private async search1688FromHomepage(session: BrowserSession, input: {
    jobId: string; itemId: string; localImagePath: string;
  }): Promise<Alibaba1688ShopCandidate[]> {
    const checkGate = (page = session.page, checkWithVision = false) =>
      this.checkCaptcha({ page }, input.jobId, 'M3_Sourcing', false, checkWithVision);
    const onResultsPage = (url: URL) => url.hostname === 'air.1688.com' && url.pathname === imageSearchPath;
    await checkGate();
    if (!session.imageSearchSubmitted) {
      const { page } = session;
      try {
        await page.locator('input[type=file][aria-label="以图搜款"]').setInputFiles(input.localImagePath, { timeout: 15_000 });
        const panel = page.locator('div[class^="panel--"]').filter({ hasText: /已上传\s*1\s*张图/ });
        const [results] = await Promise.all([
          page.waitForEvent('popup', { timeout: 20_000 }),
          panel.getByRole('button', { name: '搜索', exact: true }).click({ timeout: 15_000 }),
        ]);
        session.page = results;
        session.imageSearchSubmitted = true;
        await page.close();
      } catch (error) {
        await checkGate(session.page, true);
        throw error;
      }
    }

    const { page } = session;
    let offers: SourcingOffer[];
    try {
      await page.waitForURL(url => onResultsPage(url) || !!sourcingGate(url), { timeout: 20_000 });
      await checkGate();
      const strictMatches = page.getByRole('button', { name: '严格同款', exact: true });
      if (await strictMatches.getAttribute('aria-pressed', { timeout: 15_000 }) !== 'true') {
        await strictMatches.click({ timeout: 10_000 });
      }
      await page.waitForURL(url => onResultsPage(url) && url.searchParams.get('scoreSortFilter') === 'sameOffer', { timeout: 15_000 });
      await page.getByRole('button', { name: '严格同款', exact: true, pressed: true }).waitFor({ timeout: 10_000 });
      const cards = page.locator(imageSearchCards);
      const endOfResults = page.getByText(/已经到底了|未找到|暂无相关/, { exact: false });
      await cards.first().or(endOfResults.first()).first().waitFor({ timeout: 15_000 });
      offers = session.detailOffers ??= await cards.evaluateAll(rows => {
        const offers = new Map<string, number | null>();
        for (const row of rows) {
          const id = row.getAttribute('data-renderkey')?.match(/_(\d+)$/)?.[1];
          if (!id || offers.has(id)) continue;
          const price = (row as HTMLElement).innerText.match(/[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/)?.[1];
          offers.set(id, price ? Number(price.replace(/\s/g, '')) : null);
          if (offers.size >= 8) break;
        }
        return [...offers].map(([id, price]) => ({ id, price }));
      });
    } catch (error) {
      if (!(error instanceof CaptchaDetectedError)) await checkGate(page, true);
      throw error;
    }

    return this.read1688Offers(session, input, offers);
  }

  private async read1688Offers(session: BrowserSession, input: { jobId: string; itemId: string },
    offers: SourcingOffer[],
  ): Promise<SourcingCandidate[]> {
    const { page } = session;
    const checkGate = (detail: Page, checkWithVision = false) =>
      this.checkCaptcha({ page: detail }, input.jobId, 'M3_Sourcing', false, checkWithVision);
    if (session.challengePage && !session.challengePage.isClosed()) await checkGate(session.challengePage);
    session.challengePage = undefined;
    const details = session.detailPages ??= [];
    const checked = session.detailResults ??= new Map();
    // Check two detail pages at a time while retaining result order and completed checks on resume.
    for (let start = 0; start < offers.length; start += 2) {
      const pair = offers.slice(start, start + 2);
      const results = await Promise.allSettled(pair.map(async (offer, lane) => {
        if (checked.has(offer.id)) return;
        if (!details[lane] || details[lane].isClosed()) details[lane] = await page.context().newPage();
        const detail = details[lane];
        await checkGate(detail);
        checked.set(offer.id, await this.read1688Offer(detail, offer, checkGate));
      }));
      const failed = results.filter(result => result.status === 'rejected');
      const error = failed.find(result => result.reason instanceof CaptchaDetectedError) ?? failed[0];
      if (error) {
        if (error.reason instanceof CaptchaDetectedError) {
          session.challengePage = details[results.indexOf(error)];
          await session.challengePage?.bringToFront().catch(() => undefined);
        }
        throw error.reason;
      }
    }
    const shops = offers.map(offer => checked.get(offer.id)).filter(shop => shop != null);
    await this.recordSourcing(input, page, shops);
    return shops;
  }

  private async read1688Offer(detail: Page, offer: SourcingOffer,
    checkGate: (page: Page, checkWithVision?: boolean) => Promise<void>,
  ): Promise<SourcingCandidate | null> {
    const offerUrl = `https://detail.1688.com/offer/${offer.id}.html`;
    const current = new URL(detail.url());
    if (current.origin + current.pathname !== offerUrl) {
      await detail.goto(offerUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    }
    await checkGate(detail);
    const opened = new URL(detail.url());
    if (opened.origin + opened.pathname !== offerUrl) throw new Error('1688 详情页未显示预期的商品 ID');
    const shopLink = detail.locator('a.shop-company-name[href]').first();
    try {
      await shopLink.waitFor({ timeout: 10_000 });
    } catch (error) {
      await checkGate(detail, true);
      throw error;
    }
    const shop = await shopLink.evaluate(link => ({ name: (link as HTMLElement).innerText.trim(), url: (link as HTMLAnchorElement).href }));
    if (!shop.name || !parse1688ShopId(shop.url)) return null;
    const shopStats = await detail.locator('a.shop-container').first().innerText({ timeout: 5_000 }).catch(() => '');
    const repeatRate = shopStats.match(/店铺回头率\s*(\d+(?:\.\d+)?)%/);
    const rating = shopStats.match(/店铺服务分\s*(\d+(?:\.\d+)?)\s*分/);
    return { shopName: shop.name, shopUrl: shop.url, offerId: offer.id, offerUrl,
      supportsDropshipping: await detail.getByRole('button', { name: '代发下单', exact: true }).first().isVisible(),
      repeatBuyerRate: repeatRate ? Number(repeatRate[1]) / 100 : null,
      ratingScore: rating ? Number(rating[1]) : null, unitPrice: offer.price };
  }

  async draftMatchedOffers(input: {
    jobId: string; sourceIds: string[]; targetShopId: string; beforeSave: () => void;
  }): Promise<OfferCopyReceipt[]> {
    if (!input.sourceIds.length || !input.sourceIds.every(is1688OfferId)) throw new Error('缺少有效的 1688 来源商品 ID');
    const entry = process.env.DOUDIAN_MATCHED_COPY_URL?.trim() || 'https://dywebs.cjdz.com/move/batch';
    const draftUrl = requireEnv('DOUDIAN_DRAFT_URL');
    const draftRows = requireEnv('DOUDIAN_DRAFT_ROW_SELECTOR');
    const draftIdAttribute = requireEnv('DOUDIAN_DRAFT_ID_ATTRIBUTE');
    const targetShopName = requireEnv('DOUDIAN_TARGET_SHOP_NAME');
    const verifyDrafts = (ids: string[]) => this.withPage(input.jobId, draftUrl, async ({ page }) => {
      await this.verifyMatchedShop(page, draftUrl, input.targetShopId);
      const rows = page.locator(draftRows);
      if (ids.length) {
        await rows.first().waitFor({ timeout: 5_000 }).catch(() => undefined);
      }
      const present = new Set(await readRowIds(rows, draftIdAttribute));
      return ids.filter(id => present.has(id));
    });
    await verifyDrafts([]);
    return this.withPage(input.jobId, entry, async session => {
      let submitted = false;
      try {
        const items = await copyCjdzOffers({ ...input, page: session.page,
          targetShopName,
          verifyShop: page => this.verifyMatchedShop(page, entry, input.targetShopId), verifyDrafts,
          beforeSave: () => { input.beforeSave(); submitted = true; },
        });
        await this.record(input.jobId, 'erp_matched_draft', session.page, { target_shop_id: input.targetShopId, items });
        return items;
      } catch (error) {
        if (!submitted) await this.checkCaptcha(session, input.jobId, 'M5a_Draft');
        throw error;
      }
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
      if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId);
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
      if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId);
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
      if (input.targetShopId) await this.verifyMatchedShop(page, url, input.targetShopId);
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
