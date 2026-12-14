import fs from 'node:fs';
import path from 'node:path';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { build1688ShopOfferListUrl, extract1688ShopOfferIds, is1688OfferId, parse1688SearchOffer, parse1688ShopId, type Alibaba1688ShopCandidate, type Raw1688SearchOffer } from '../domain/sourcing-1688.js';
import { MatchedDraftPreSubmitConflictError, type OfferCopyReceipt } from '../domain/offer-copy.js';
import { checkCjdzCopyStatus, classifyDoudianAllProductsRow, copyCjdzOffers } from './cjdz-copy.js';
import { AdaptiveConcurrencyController } from './adaptive-throttle.js';
import { CaptchaDetectedError, StageCancelledError } from '../runner/stage-adapters.js';
import type { DraftShopResult, PublishInput, WebAutomationAdapter } from '../runner/stage-adapters.js';
import type { StageName } from '../types.js';
import { writeItemEvidence } from '../store/item-evidence.js';
import { detect1688InlineGate, detectCjdzSilentLogout, detectErpInlineGate, erpLoginGate, evaluateBrowserAuthCookies, type BrowserAuthSite, type BrowserAuthStatus, type CjdzSessionSignal, type ShopBrowserAuthStatus } from '../domain/browser-auth.js';
import { resolveDoudianConfig, type DoudianConfig } from '../domain/erp-config.js';
import { sourcingResourceKey, stageResourceKey } from '../domain/stage-device.js';
import { assertShopAllowedForEnvironment, isLoopbackCdpUrl, normalizeCdpUrl, resolveDoudianConfigForShop, type SyncedShopIdentity, type TargetShopConfig, type TargetShopStore } from '../domain/target-shops.js';
import type { ShopChromeManager } from './shop-chrome-manager.js';
import { hammingDistanceHex64, prepareSourcingImage } from './sourcing-image-prep.js';

function requireEnv(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`请配置 ${key}`);
  return value;
}

export function parseSelectedCount(text: string): number | null {
  const value = text.trim();
  if (/^\d+$/.test(value)) return Number(value);
  const match = value.match(/^(?:已选|选中)\s*(\d+)\s*(?:条|件|个|项)?$/);
  return match ? Number(match[1]) : null;
}

function parseCjdzUserInfoIdentity(raw: string | null | undefined): { shopId?: string; cjdzName?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const root = parsed as Record<string, unknown>;
    const nested = root.userInfo;
    const info = nested && typeof nested === 'object' && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : root;
    const rawShopId = info.shopId ?? root.shopId;
    const shopId = typeof rawShopId === 'string' && rawShopId.trim()
      ? rawShopId.trim()
      : typeof rawShopId === 'number' && Number.isFinite(rawShopId)
        ? String(rawShopId)
        : undefined;
    const rawName = info.shopName ?? root.shopName ?? info.nick ?? info.loginName;
    const cjdzName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined;
    return { ...(shopId && { shopId }), ...(cjdzName && { cjdzName }) };
  } catch {
    return {};
  }
}

async function probeCdpReachable(cdpUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return false;
    const body = await res.json() as { webSocketDebuggerUrl?: unknown };
    return typeof body?.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl.length > 0;
  } catch {
    return false;
  }
}

type Erp = 'miaoshou' | 'doudian';

interface BrowserSession {
  page: Page;
  agent?: PlaywrightAgent;
  cdpUrl?: string;
  detailPages?: Page[];
  detailResults?: Map<string, SourcingCandidate | null>;
  detailOffers?: SourcingOffer[];
  listResults?: Map<string, SourcingCandidate>;
  listEvaluated?: boolean;
  listMetricsCounted?: boolean;
  fallbackMetricsCounted?: boolean;
  challengePage?: Page;
  failedPage?: Page;
  imageSearchSubmitted?: boolean;
}

type SourcingCandidate = Alibaba1688ShopCandidate & { offerUrl: string };
type SourcingOffer = { id: string; price: number | null };
type ShopStats = Pick<SourcingCandidate, 'shopName' | 'shopUrl' | 'repeatBuyerRate' | 'ratingScore'>;
type SourcingCache = { offers: Map<string, SourcingCandidate | null>; shops: Map<string, ShopStats>; visualHashes: Map<string, Alibaba1688ShopCandidate[]> };
const detailAssets = new Set(['image', 'media', 'font']);
const imageSearchPath = '/kapp/1688-search/pc-image-search/';
const imageSearchCards = '.major-offer[data-tracker="offer"]';

export function parse1688ImageIdList(rawUrl: string): string[] {
  try {
    const url = new URL(rawUrl);
    const list = url.searchParams.get('imageIdList');
    if (list !== null) return list.split(',').map(id => id.trim()).filter(Boolean);
    const imageId = url.searchParams.get('imageId')?.trim();
    return imageId ? [imageId] : [];
  } catch { return []; }
}

export function build1688SameOfferUrl(imageId: string): string {
  return `https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&imageId=${encodeURIComponent(imageId)}&sortType=normal&scoreSortFilter=sameOffer`;
}

function bounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('diagnostic timeout')), timeoutMs);
  })]).finally(() => clearTimeout(timer!));
}

function sourcingGate(url: URL): string | undefined {
  if (['login.1688.com', 'login.taobao.com', 'passport.taobao.com'].includes(url.hostname)) {
    return '1688 以图搜款需要登录，请登录后继续';
  }
  if (url.hostname.endsWith('.1688.com') && url.pathname.includes('/_____tmd_____/')) {
    return '1688 以图搜款触发安全验证，请在浏览器完成后继续';
  }
}

const MAX_ERP_LIST_PAGES = 20;

async function readRowIds(rows: Locator, attribute: string): Promise<string[]> {
  const ids = await rows.evaluateAll((elements, attr) => elements.map((element) => {
    const raw = element.getAttribute(attr)?.trim();
    if (raw && !/^\d{1,5}$/.test(raw)) return raw;
    // Doudian's /ffa/g/draft table sets data-row-key to the 1-based row index; the product ID is in "ID:<digits>".
    const text = typeof element.textContent === 'string' ? element.textContent : '';
    const matched = text.match(/\bID\s*[:：]\s*(\d{6,})\b/i)?.[1];
    return matched ?? raw ?? null;
  }), attribute);
  if (ids.some((id) => !id?.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('ERP 商品行包含空白或重复的标识');
  }
  return ids as string[];
}

async function tryExpandDoudianPageSize(page: Page, rows: Locator, idAttribute: string, currentIds: string[]): Promise<string[]> {
  if (typeof page.locator !== 'function') return currentIds;
  const changerLocator = page.locator('.ecom-g-pagination-options-size-changer, .auxo-pagination-options-size-changer');
  if (typeof changerLocator?.first !== 'function') return currentIds;
  const changer = changerLocator.first();
  if (typeof changer.isVisible !== 'function' || !await changer.isVisible().catch(() => false)) return currentIds;
  const currentText = (await changer.innerText?.({ timeout: 1_000 }).catch(() => '')) ?? '';
  if (/(?:100|50)\s*条\/页/.test(currentText)) return currentIds;
  try {
    await changer.click({ timeout: 2_000 });
    const option = page.locator('.ecom-g-select-item-option:visible, .auxo-select-item-option:visible')
      .filter({ hasText: /^(?:100|50)\s*条\/页$/ }).last();
    if (!await option.isVisible({ timeout: 1_500 }).catch(() => false)) return currentIds;
    await option.click({ timeout: 2_000 });
    const prevKey = currentIds.join(',');
    for (let tick = 0; tick < 15; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 200));
      const nextIds = await readRowIds(rows, idAttribute).catch(() => currentIds);
      if (nextIds.length > currentIds.length || nextIds.join(',') !== prevKey) return nextIds;
    }
    return await readRowIds(rows, idAttribute).catch(() => currentIds);
  } catch {
    return currentIds;
  }
}

async function hasEnabledDoudianNextPage(page: Page): Promise<boolean> {
  if (typeof page.locator !== 'function') return false;
  const nextLocator = page.locator('.ecom-g-pagination-next, .auxo-pagination-next');
  if (typeof nextLocator?.first !== 'function') return false;
  const next = nextLocator.first();
  if (typeof next.isVisible !== 'function' || !await next.isVisible().catch(() => false)) return false;
  const disabled = await next.getAttribute('aria-disabled', { timeout: 1_000 }).catch(() => null);
  const cls = (await next.getAttribute('class', { timeout: 1_000 }).catch(() => '')) ?? '';
  return disabled !== 'true' && !/\b(?:ecom-g|auxo)-pagination-disabled\b/.test(cls);
}

async function advanceDoudianNextPage(page: Page, rows: Locator, idAttribute: string, previousIds: string[]): Promise<string[] | null> {
  if (!await hasEnabledDoudianNextPage(page)) return null;
  const next = page.locator('.ecom-g-pagination-next, .auxo-pagination-next').first();
  await next.click({ timeout: 5_000 });
  const prevKey = previousIds.join(',');
  for (let tick = 0; tick < 25; tick += 1) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const nextIds = await readRowIds(rows, idAttribute).catch(() => previousIds);
    if (nextIds.length > 0 && nextIds.join(',') !== prevKey) return nextIds;
  }
  return null;
}

async function readRowIdTexts(rows: Locator, attribute: string): Promise<Map<string, string>> {
  const entries = await rows.evaluateAll((elements, attr) => elements.map((element) => {
    const raw = element.getAttribute(attr)?.trim();
    const text = element instanceof HTMLElement ? (element.innerText || element.textContent || '') : (element.textContent ?? '');
    const id = raw && !/^\d{1,5}$/.test(raw)
      ? raw
      : (text.match(/\bID\s*[:：]\s*(\d{6,})\b/i)?.[1] ?? raw ?? '');
    return [id, text] as const;
  }), attribute);
  const result = new Map<string, string>();
  for (const [id, text] of entries) {
    if (id.trim()) result.set(id, text);
  }
  return result;
}

async function doudianProductFilter(page: Page, targetIds: readonly string[]) {
  if (!targetIds.length || !targetIds.every(id => /^\d{6,}$/.test(id))) return;
  const buffer = page.locator('tbody tr[class*="bufferTr"]');
  if (typeof buffer?.count !== 'function' || !await buffer.count()) return;
  const field = page.locator('input[placeholder*="商品ID"][placeholder*="逗号"]');
  if (!await field.isVisible()) return;
  const groups: string[][] = [];
  for (let start = 0; start < targetIds.length; start += 5) groups.push(targetIds.slice(start, start + 5));
  return { field, groups };
}

async function queryDoudianProducts(
  page: Page, field: Locator, rows: Locator, idAttribute: string, ids: string[],
): Promise<string[]> {
  await field.fill(ids.join(','), { timeout: 5_000 });
  await field.press('Enter', { timeout: 5_000 });
  let found: string[] = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    await page.waitForTimeout(200);
    const current = await readRowIds(rows, idAttribute);
    found = current.filter(id => ids.includes(id));
    if (current.length === ids.length && found.length === ids.length) return current;
  }
  return found.length === ids.length ? [] : found;
}

async function scanDoudianRowIds(
  page: Page,
  rows: Locator,
  idAttribute: string,
  targetIds: readonly string[],
): Promise<Set<string>> {
  let pageIds = await readRowIds(rows, idAttribute);
  const found = new Set(pageIds);
  const missing = () => targetIds.some(id => !found.has(id));
  if (missing()) {
    const filter = await doudianProductFilter(page, targetIds.filter(id => !found.has(id)));
    if (filter) {
      for (const group of filter.groups) {
        for (const id of await queryDoudianProducts(page, filter.field, rows, idAttribute, group)) found.add(id);
      }
      return found;
    }
  }
  if (!missing() || !await hasEnabledDoudianNextPage(page)) return found;
  const expanded = await tryExpandDoudianPageSize(page, rows, idAttribute, pageIds);
  if (expanded !== pageIds) {
    pageIds = expanded;
    for (const id of pageIds) found.add(id);
    if (!missing()) return found;
  }
  for (let pageNo = 1; pageNo < MAX_ERP_LIST_PAGES && missing(); pageNo += 1) {
    const nextIds = await advanceDoudianNextPage(page, rows, idAttribute, pageIds);
    if (!nextIds) break;
    pageIds = nextIds;
    for (const id of pageIds) found.add(id);
  }
  return found;
}

async function scanDoudianRowTexts(
  page: Page,
  rows: Locator,
  idAttribute: string,
  targetIds: readonly string[],
): Promise<Map<string, string>> {
  const found = new Map(await readRowIdTexts(rows, idAttribute));
  let pageIds = [...found.keys()];
  const missing = () => targetIds.some(id => !found.has(id));
  if (!missing() || !await hasEnabledDoudianNextPage(page)) return found;
  const expanded = await tryExpandDoudianPageSize(page, rows, idAttribute, pageIds);
  if (expanded !== pageIds) {
    pageIds = expanded;
    for (const [id, text] of await readRowIdTexts(rows, idAttribute)) found.set(id, text);
    if (!missing()) return found;
  }
  for (let pageNo = 1; pageNo < MAX_ERP_LIST_PAGES && missing(); pageNo += 1) {
    const nextIds = await advanceDoudianNextPage(page, rows, idAttribute, pageIds);
    if (!nextIds) break;
    pageIds = nextIds;
    for (const [id, text] of await readRowIdTexts(rows, idAttribute)) found.set(id, text);
  }
  return found;
}

export async function selectExactRows(
  rows: Locator, rowIds: string[], selected: Set<string>, idAttribute: string, checkboxSelector: string, count: Locator,
): Promise<void> {
  const snapshot = () => rows.evaluateAll((elements, { idAttribute, checkboxSelector }) => {
    return elements.map(element => {
      const id = element.getAttribute(idAttribute);
      let checked: boolean | undefined;
      try {
        const boxes = element.querySelectorAll(checkboxSelector.replace(/^css=/, ''));
        const box = boxes.length === 1 ? boxes[0] : undefined;
        if (box instanceof HTMLInputElement && (box.type === 'checkbox' || box.type === 'radio')) {
          checked = box.checked;
        } else if (box) {
          const inputs = box.querySelectorAll('input[type="checkbox"], input[type="radio"]');
          if (inputs.length === 1) checked = (inputs[0] as HTMLInputElement).checked;
        }
      } catch {
        // Playwright selectors that extend CSS are resolved by the locator below.
      }
      return { id, checked };
    });
  }, { idAttribute, checkboxSelector });
  const before = await snapshot();
  if (before.length !== rowIds.length || before.some(({ id }, index) => id !== rowIds[index])) {
    throw new Error('ERP 商品列表发生变化');
  }
  for (const [index, id] of rowIds.entries()) {
    const desired = selected.has(id);
    if (before[index].checked === desired) continue;
    const row = rows.nth(index);
    const checkbox = row.locator(checkboxSelector);
    if (await row.getAttribute(idAttribute) !== id) throw new Error('ERP 商品列表发生变化');
    let isContainer = false;
    if (typeof checkbox.evaluate === 'function') {
      isContainer = await checkbox.evaluate(element => element.tagName !== 'INPUT');
    }
    if (isContainer) {
      const innerInput = checkbox.locator('input[type="checkbox"], input[type="radio"]');
      if (await innerInput.isChecked() !== desired) await checkbox.click({ timeout: 5000 });
    } else if (typeof checkbox.setChecked === 'function') {
      if (before[index].checked === undefined && await checkbox.isChecked() === desired) continue;
      await checkbox.setChecked(desired, { timeout: 5000 });
    } else if (before[index].checked === undefined && await checkbox.isChecked() !== desired) {
      await checkbox.click({ timeout: 5000 });
    }
  }
  const after = await snapshot();
  if (after.length !== rowIds.length) throw new Error('ERP 商品列表发生变化');
  for (const [index, id] of rowIds.entries()) {
    const actual = after[index];
    const checkbox = rows.nth(index).locator(checkboxSelector);
    let checked = actual.checked;
    if (checked === undefined) {
      const isContainer = typeof checkbox.evaluate === 'function' && await checkbox.evaluate(element => element.tagName !== 'INPUT');
      checked = isContainer
        ? await checkbox.locator('input[type="checkbox"], input[type="radio"]').isChecked()
        : await checkbox.isChecked();
    }
    if (actual.id !== id || checked !== selected.has(id)) {
      throw new Error('ERP 选中项与目标商品不一致');
    }
  }
  if (parseSelectedCount(await count.innerText({ timeout: 5000 })) !== selected.size) {
    throw new Error('ERP 全局选中数与目标商品数量不一致');
  }
}

export class MidsceneWebAdapter implements WebAutomationAdapter {
  private readonly browsers = new Map<string, Browser>();
  private readonly connecting = new Map<string, Promise<Browser>>();
  private sourcingLoginPage?: Page;
  private readonly pausedPages = new Map<string, BrowserSession>();
  private readonly sourcingCaches = new Map<string, SourcingCache>();
  private readonly detailThrottle = new AdaptiveConcurrencyController();
  private readonly lightPageRoutes = new WeakMap<Page, (route: import('playwright').Route) => Promise<void> | void>();
  private readonly limitedPages = new WeakSet<Page>();
  private lastDetailNavAt = 0;
  private detailNavPacing: Promise<void> = Promise.resolve();
  private throttleOwner?: { jobId: string; itemId: string };

  constructor(
    private readonly dataDir = path.resolve(process.cwd(), 'data/captures'),
    private readonly options: {
      verifyTestShop?: boolean;
      recordEvidence?: boolean;
      captureDiagnostics?: boolean;
      shopStore?: TargetShopStore;
      chromeManager?: ShopChromeManager;
    } = {},
  ) {}

  private normalizeCdp(raw: string): string {
    return isLoopbackCdpUrl(raw) ? normalizeCdpUrl(raw) : raw.trim();
  }

  private get browser(): Browser | undefined {
    return this.browsers.get(this.normalizeCdp(process.env.CHROME_CDP_URL?.trim() || 'http://127.0.0.1:9222'));
  }

  private set browser(value: Browser | undefined) {
    const defaultCdp = this.normalizeCdp(process.env.CHROME_CDP_URL?.trim() || 'http://127.0.0.1:9222');
    if (value) this.browsers.set(defaultCdp, value);
    else this.browsers.delete(defaultCdp);
  }

  async disconnect(): Promise<void> {
    // Playwright disconnects from external Chrome instances without terminating them.
    const browsers = [...this.browsers.values()];
    this.browsers.clear();
    this.connecting.clear();
    await Promise.allSettled(browsers.map(browser => browser.close()));
    this.clearBrowserState();
  }

  private clearBrowserState(cdpUrl?: string): void {
    if (!cdpUrl) {
      this.sourcingLoginPage = undefined;
      this.pausedPages.clear();
      this.sourcingCaches.clear();
      this.throttleOwner = undefined;
      this.detailThrottle.resume();
      return;
    }
    const defaultCdp = this.normalizeCdp(process.env.CHROME_CDP_URL?.trim() || 'http://127.0.0.1:9222');
    if (cdpUrl === defaultCdp) {
      this.sourcingLoginPage = undefined;
      this.sourcingCaches.clear();
      this.throttleOwner = undefined;
      this.detailThrottle.resume();
    }
    for (const [key, session] of this.pausedPages) {
      if ((session.cdpUrl ?? defaultCdp) === cdpUrl) {
        this.pausedPages.delete(key);
      }
    }
  }

  clearSourcingCache(jobId: string): void {
    this.sourcingCaches.delete(jobId);
  }

  private sourcingCache(jobId: string): SourcingCache {
    let cache = this.sourcingCaches.get(jobId);
    if (!cache) {
      cache = { offers: new Map(), shops: new Map(), visualHashes: new Map() };
      this.sourcingCaches.set(jobId, cache);
    }
    return cache;
  }

  private async visualDedupHit(jobId: string, itemId: string, dhash: string, metrics?: Parameters<WebAutomationAdapter['search1688ByImage']>[0]['metrics']): Promise<Alibaba1688ShopCandidate[] | undefined> {
    if (!dhash) return undefined;
    const threshold = Number(process.env.SOURCING_1688_VISUAL_DEDUP_THRESHOLD ?? 4);
    if (!Number.isFinite(threshold) || threshold <= 0) return undefined;
    const cache = this.sourcingCache(jobId);
    for (const [hash, candidates] of cache.visualHashes) {
      if (hammingDistanceHex64(dhash, hash) <= threshold) {
        if (metrics) { metrics.visual_dedup_hits += 1; metrics.cache_hits += 1; }
        await writeItemEvidence(this.dataDir, jobId, itemId, { kind: '1688', candidates: [...candidates] }, []).catch(() => undefined);
        return candidates.map(candidate => ({ ...candidate }));
      }
    }
    return undefined;
  }

  async abandonSourcing(jobId: string): Promise<void> {
    this.clearSourcingCache(jobId);
    for (const [key, session] of this.pausedPages) {
      const [pausedJobId, , itemId] = JSON.parse(key);
      if (pausedJobId !== jobId || !itemId) continue;
      this.pausedPages.delete(key);
      await Promise.allSettled([session.agent?.destroy(), session.page.close(),
        ...(session.detailPages ?? []).map(page => page.close())]);
    }
    if (this.throttleOwner?.jobId === jobId) {
      this.throttleOwner = undefined;
      this.detailThrottle.resume();
    }
  }

  canPrefetchSourcing(): boolean {
    return ![...this.pausedPages.keys()].some(key => JSON.parse(key)[2] !== null);
  }

  private async browserContext(cdpUrl?: string, shop?: TargetShopConfig): Promise<BrowserContext> {
    if (!cdpUrl && !shop) {
      const existingDefault = this.browser;
      if (existingDefault?.isConnected()) {
        const ctx = existingDefault.contexts()[0];
        if (!ctx) throw new Error('持久化 Chrome 没有可用的浏览器上下文');
        return ctx;
      }
    }
    const targetCdp = this.normalizeCdp(cdpUrl?.trim() || requireEnv('CHROME_CDP_URL'));
    if (shop && this.options.chromeManager) {
      await this.options.chromeManager.ensureShopChromeRunning(shop);
    }
    let browser = this.browsers.get(targetCdp);
    if (!browser?.isConnected()) {
      let pending = this.connecting.get(targetCdp);
      if (!pending) {
        pending = chromium.connectOverCDP(targetCdp, { timeout: 15_000, noDefaults: true })
          .then(connected => {
            connected.once('disconnected', () => {
              if (this.browsers.get(targetCdp) === connected) {
                this.browsers.delete(targetCdp);
                this.clearBrowserState(targetCdp);
              }
            });
            return connected;
          })
          .finally(() => {
            this.connecting.delete(targetCdp);
          });
        this.connecting.set(targetCdp, pending);
      }
      browser = await pending;
      this.browsers.set(targetCdp, browser);
    }
    const context = browser.contexts()[0];
    if (!context) throw new Error('持久化 Chrome 没有可用的浏览器上下文');
    return context;
  }

  private async readCjdzSessionSignal(page: Page, timeoutMs: number, shopSelector = resolveDoudianConfig().targetShopSelector): Promise<CjdzSessionSignal | undefined> {
    const evaluate = (page as Page & { evaluate?: Page['evaluate'] }).evaluate;
    if (typeof evaluate !== 'function') return undefined;
    const evaluateSignal = evaluate as unknown as (
      fn: (arg: { shopSelector: string }) => CjdzSessionSignal,
      arg: { shopSelector: string },
    ) => Promise<CjdzSessionSignal>;
    return bounded(evaluateSignal.call(page, ({ shopSelector }) => {
      const header = document.querySelector<HTMLElement>('.header-right');
      const shop = document.querySelector<HTMLElement>(shopSelector);
      const style = header ? getComputedStyle(header) : undefined;
      return {
        userInfoRaw: localStorage.getItem('userInfo'),
        headerRightHidden: Boolean(header && style && (style.display === 'none' || style.visibility === 'hidden')),
        shopNameVisible: Boolean(shop && shop.getClientRects().length && getComputedStyle(shop).visibility !== 'hidden' && getComputedStyle(shop).display !== 'none'),
      };
    }, { shopSelector }) as Promise<CjdzSessionSignal>, timeoutMs).catch(() => undefined);
  }

  private async inspectBrowserAuth(context: BrowserContext, doudianConfig: DoudianConfig = resolveDoudianConfig()): Promise<BrowserAuthStatus['sites']> {
    const sites = evaluateBrowserAuthCookies(await context.cookies(), process.env, Date.now(), doudianConfig);
    if (sites.doudian.loggedIn) {
      const matchedUrl = new URL(doudianConfig.matchedCopyUrl);
      const pages = context.pages().filter(page => {
        if (typeof page.isClosed === 'function' && page.isClosed()) return false;
        try { return new URL(page.url()).host === matchedUrl.host; } catch { return false; }
      });
      const signals = await Promise.all(pages.map(page => this.readCjdzSessionSignal(page, 1_500, doudianConfig.targetShopSelector)));
      const parsed = signals.map(signal => signal ? detectCjdzSilentLogout(signal) : undefined);
      const hasVisibleLoggedInShop = signals.some(signal => signal?.shopNameVisible === true);
      if (!hasVisibleLoggedInShop && parsed.some(Boolean)) {
        sites.doudian = { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: false, reason: '超级店长搬家登录已过期，请重新登录' };
      }
    }
    return sites;
  }

  private async inspectConfiguredShopAuth(shop: TargetShopConfig): Promise<ShopBrowserAuthStatus> {
    const cdp = this.normalizeCdp(shop.chrome_cdp_url);
    const connected = Boolean(this.browsers.get(cdp)?.isConnected()) ||
      (await probeCdpReachable(cdp)) ||
      Boolean(this.options.chromeManager?.isManagedRunning(shop.id));
    if (!connected) {
      return {
        shopId: shop.id,
        displayName: shop.display_name,
        erpShopName: shop.erp_shop_name,
        status: shop.status,
        enabled: shop.enabled,
        browserConnected: false,
        doudianLoggedIn: false,
        cjdzLoggedIn: false,
        loggedIn: false,
        reason: '店铺浏览器未连接',
      };
    }
    try {
      const context = await this.browserContext(cdp);
      const doudianConfig = resolveDoudianConfigForShop(shop, process.env);
      const sites = await this.inspectBrowserAuth(context, doudianConfig);
      const reason = sites.doudian.reason;
      const loggedIn = sites.doudian.loggedIn;
      return {
        shopId: shop.id,
        displayName: shop.display_name,
        erpShopName: shop.erp_shop_name,
        status: shop.status,
        enabled: shop.enabled,
        browserConnected: true,
        doudianLoggedIn: reason !== '未检测到抖店后台与店长搬家登录态' && reason !== '未检测到抖店后台登录态',
        cjdzLoggedIn: reason !== '未检测到抖店后台与店长搬家登录态' && !reason?.includes('店长搬家'),
        loggedIn,
        ...(reason ? { reason } : {}),
      };
    } catch {
      return {
        shopId: shop.id,
        displayName: shop.display_name,
        erpShopName: shop.erp_shop_name,
        status: shop.status,
        enabled: shop.enabled,
        browserConnected: false,
        doudianLoggedIn: false,
        cjdzLoggedIn: false,
        loggedIn: false,
        reason: '店铺浏览器未连接',
      };
    }
  }

  async checkBrowserAuth(): Promise<BrowserAuthStatus> {
    let shops: ShopBrowserAuthStatus[] | undefined;
    if (this.options.shopStore) {
      const configured = this.options.shopStore.listShops({ includePending: true });
      if (configured.length > 0 && (this.options.shopStore.hasPersistedConfig() || configured.length > 0)) {
        shops = await Promise.all(configured.map(shop => this.inspectConfiguredShopAuth(shop)));
      }
    }
    try {
      const context = await this.browserContext();
      return {
        browserConnected: true,
        sites: await this.inspectBrowserAuth(context),
        ...(shops ? { shops } : {}),
      };
    } catch {
      return {
        browserConnected: false,
        sites: {
          '1688': { site: '1688', label: '1688', loggedIn: false, reason: '任务 Chrome 未连接' },
          doudian: { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: false, reason: '任务 Chrome 未连接' },
        },
        ...(shops ? { shops } : {}),
      };
    }
  }

  async openBrowserLogin(site: BrowserAuthSite, jobId?: string, shopId?: string): Promise<void> {
    if (site === '1688') {
      const target = process.env.ALIBABA_1688_ENTRY_URL?.trim() || 'https://www.1688.com/';
      const context = await this.browserContext();
      const paused = jobId ? [...this.pausedPages.entries()].find(([key, { page }]) => {
        const [pausedJob, pausedUrl] = JSON.parse(key);
        return pausedJob === jobId && pausedUrl === target && !page.isClosed();
      })?.[1] : undefined;
      const loginPage = this.sourcingLoginPage;
      const existing = paused?.page ?? (loginPage && !loginPage.isClosed() &&
        (loginPage.url() === target || sourcingGate(new URL(loginPage.url()))) ? loginPage : undefined);
      const page = paused?.challengePage && !paused.challengePage.isClosed()
        ? paused.challengePage : existing ?? await context.newPage();
      try {
        if (!existing) { await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15_000 }); this.sourcingLoginPage = page; }
        await page.bringToFront();
      } catch (error) {
        if (!existing) await page.close().catch(() => undefined);
        throw error;
      }
      return;
    }
    let shop: TargetShopConfig | undefined;
    if (shopId && this.options.shopStore) {
      shop = this.options.shopStore.getShop(shopId) ?? undefined;
      if (!shop) throw new Error(`找不到目标店铺 ${shopId}`);
    } else if (this.options.shopStore) {
      const active = this.options.shopStore.listShops({ includePending: false });
      if (active.length === 1) shop = active[0];
    }
    const doudianConfig = shop ? resolveDoudianConfigForShop(shop, process.env) : resolveDoudianConfig();
    const context = await this.browserContext(shop?.chrome_cdp_url, shop);
    const auth = await this.inspectBrowserAuth(context, doudianConfig);
    const missingBoth = auth.doudian.reason === '未检测到抖店后台与店长搬家登录态';
    const cjdzExpired = auth.doudian.reason?.includes('超级店长搬家登录已过期') === true;
    const urls = [
      { url: doudianConfig.draftUrl, missing: Boolean(shop?.status === 'pending') || (!cjdzExpired && (missingBoth || auth.doudian.reason === '未检测到抖店后台登录态')) },
      { url: doudianConfig.matchedCopyUrl, missing: Boolean(shop?.status === 'pending') || cjdzExpired || missingBoth || auth.doudian.reason === '未检测到超级店长搬家登录态' },
    ].filter(target => target.missing);
    const targets = urls.length ? urls : [{ url: doudianConfig.matchedCopyUrl, missing: true }];
    for (const target of targets) {
      const url = new URL(target.url);
      const page = context.pages().find(candidate => {
        try { return new URL(candidate.url()).origin === url.origin; } catch { return false; }
      }) ?? await context.newPage();
      if (page.url() === 'about:blank' || new URL(page.url()).origin !== url.origin) {
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      }
      await page.bringToFront();
    }
  }

  async syncShopIdentity(shop: TargetShopConfig): Promise<SyncedShopIdentity> {
    const context = await this.browserContext(shop.chrome_cdp_url, shop);
    const doudian = resolveDoudianConfigForShop(shop, process.env);
    const openAndVerifyOrigin = async (targetHref: string, label: string): Promise<Page> => {
      const expected = new URL(targetHref);
      const page = context.pages().find(candidate => {
        try { return !candidate.isClosed() && new URL(candidate.url()).origin === expected.origin; } catch { return false; }
      }) ?? await context.newPage();
      await page.goto(expected.href, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      const current = new URL(page.url());
      if (erpLoginGate(current, expected)) {
        throw new Error(`${label}登录已过期，请先在店铺 Chrome 扫码登录后再点击「同步店铺信息」`);
      }
      if (current.origin !== expected.origin) {
        throw new Error(`${label}页面跳转到非预期域名（${current.origin}），拒绝绑定店铺`);
      }
      return page;
    };

    const erpPage = await openAndVerifyOrigin(doudian.draftUrl, '抖店后台');
    const erpGate = await erpPage.evaluate(() => ({
      title: document.title,
      bodyText: (document.body?.innerText ?? '').slice(0, 1000),
      hasCaptchaDom: Boolean(document.querySelector('iframe[src*="captcha"], iframe[src*="verify"], .captcha_verify_container')),
    })).catch(() => undefined);
    const detectedErpGate = erpGate ? detectErpInlineGate(erpGate) : undefined;
    if (detectedErpGate) {
      throw new Error(`抖店后台处于${detectedErpGate.reason === 'login_required' ? '未登录' : '验证'}状态，请完成登录后再同步`);
    }
    const erpShopLocator = erpPage.locator(doudian.targetShopSelector).first();
    await erpShopLocator.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {
      throw new Error('未在抖店后台读取到当前登录店铺名称，请确认已登录商家后台');
    });
    const erpShopName = (await erpShopLocator.innerText({ timeout: 5_000 })).trim();
    if (!erpShopName) {
      throw new Error('抖店后台可见店铺名称为空，请确认登录状态后重试');
    }
    const idAttr = shop.erp_shop_id_attribute?.trim() || process.env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE?.trim();
    const erpShopId = idAttr ? (await erpShopLocator.getAttribute(idAttr, { timeout: 3_000 }).catch(() => null))?.trim() || undefined : undefined;

    const cjdzPage = await openAndVerifyOrigin(doudian.matchedCopyUrl, '超级店长搬家');
    const cjdzSignal = await this.readCjdzSessionSignal(cjdzPage, 4_000, doudian.targetShopSelector);
    const silentLogout = cjdzSignal ? detectCjdzSilentLogout(cjdzSignal) : undefined;
    if (silentLogout) throw new Error(silentLogout);
    const parsedUserInfo = parseCjdzUserInfoIdentity(cjdzSignal?.userInfoRaw);
    const cjdzHeaderLocator = cjdzPage.locator(doudian.targetShopSelector).first();
    const cjdzHeaderVisible = await cjdzHeaderLocator.isVisible().catch(() => false);
    const cjdzHeaderName = cjdzHeaderVisible
      ? (await cjdzHeaderLocator.innerText({ timeout: 3_000 }).catch(() => '')).trim() || undefined
      : undefined;
    if (!parsedUserInfo.shopId && !cjdzSignal?.shopNameVisible && !cjdzHeaderName) {
      throw new Error('未在超级店长搬家检测到有效登录态，请先在店铺 Chrome 登录超级店长后再同步');
    }
    if (cjdzHeaderName && cjdzHeaderName !== erpShopName) {
      throw new Error(`抖店后台店铺（${erpShopName}）与超级店长当前显示店铺（${cjdzHeaderName}）不一致，请检查后重试`);
    }

    return {
      erp_shop_name: erpShopName,
      ...(erpShopId && { erp_shop_id: erpShopId }),
      ...(parsedUserInfo.shopId && { cjdz_shop_id: parsedUserInfo.shopId }),
      ...((cjdzHeaderName || parsedUserInfo.cjdzName) && { cjdz_shop_name: cjdzHeaderName ?? parsedUserInfo.cjdzName }),
    };
  }

  openSourcingBrowser(jobId: string): Promise<void> {
    return this.openBrowserLogin('1688', jobId);
  }

  private resolveTargetShopContext(
    targetShopId?: string,
    opts: { forPublish?: boolean; allowDisabledForReadOnly?: boolean } = {},
  ): {
    shop: TargetShopConfig | null;
    doudian: DoudianConfig;
    expectedPlatformTarget: string;
    idAttribute?: string;
    cdpUrl?: string;
    logicalTargetId: string;
  } {
    const requested = targetShopId?.trim() || undefined;
    const shopStore = this.options.shopStore;
    const shop = shopStore && (shopStore.hasPersistedConfig() || requested)
      ? (requested
        ? shopStore.getShop(requested)
        : (() => {
            const active = shopStore.listShops({ includePending: false });
            if (active.length === 1) return active[0]!;
            if (active.length > 1) throw new Error('已配置多个目标店铺，请指定目标店铺');
            return null;
          })())
      : null;

    if (shop) {
      assertShopAllowedForEnvironment(shop, process.env, {
        verifyTestShop: this.options.verifyTestShop,
        forWrite: !opts.allowDisabledForReadOnly,
      });
      if (!opts.allowDisabledForReadOnly && opts.forPublish && !shop.allow_publish) {
        throw new Error(`目标店铺 ${shop.display_name || shop.id} 未开启正式上架权限`);
      }
      const doudian = resolveDoudianConfigForShop(shop, process.env);
      const idAttribute = shop.erp_shop_id_attribute?.trim() || process.env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE?.trim() || undefined;
      if (shop.erp_shop_id && shop.erp_shop_name && shop.erp_shop_id !== shop.erp_shop_name && !idAttribute) {
        throw new Error('同时配置不同的 DOUDIAN_TARGET_SHOP_ID 与 DOUDIAN_TARGET_SHOP_NAME 时，请配套配置 DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE。');
      }
      const expectedPlatformTarget = idAttribute ? (shop.erp_shop_id || shop.erp_shop_name) : shop.erp_shop_name;
      return {
        shop,
        doudian,
        expectedPlatformTarget,
        idAttribute,
        cdpUrl: this.normalizeCdp(shop.chrome_cdp_url),
        logicalTargetId: shop.id,
      };
    }

    if (requested && shopStore?.hasPersistedConfig()) {
      throw new Error(`找不到目标店铺 ${requested}，请先在看板「店铺管理」添加并绑定该店铺`);
    }

    const doudian = resolveDoudianConfig();
    const target = doudian.targetShopId;
    if (!target) throw new Error('请配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）');
    const id = process.env.DOUDIAN_TARGET_SHOP_ID?.trim();
    const name = process.env.DOUDIAN_TARGET_SHOP_NAME?.trim();
    const idAttribute = process.env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE?.trim() || undefined;
    if (id && name && id !== name && !idAttribute) {
      throw new Error('同时配置不同的 DOUDIAN_TARGET_SHOP_ID 与 DOUDIAN_TARGET_SHOP_NAME 时，请配套配置 DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE。');
    }
    if (this.options.verifyTestShop) {
      const allowedList = [
        ...(process.env.DOUDIAN_TEST_SHOP_IDS?.split(',') ?? []),
        process.env.DOUDIAN_TEST_SHOP_ID ?? '',
      ].map(v => v.trim()).filter(Boolean);
      if (allowedList.length === 0) throw new Error(`请配置 DOUDIAN_TEST_SHOP_ID`);
      if (!allowedList.includes(target)) {
        throw new Error('按商品链接复制的目标店铺必须和验收店铺一致');
      }
    }
    return {
      shop: null,
      doudian,
      expectedPlatformTarget: target,
      idAttribute,
      logicalTargetId: target,
    };
  }

  private async verifyShop(page: Page, prefix: string, url: string, expectedPlatformOverride?: string): Promise<void> {
    if (!this.options.verifyTestShop) return;
    const selector = requireEnv(`${prefix}_TEST_SHOP_SELECTOR`);
    const allowed = prefix === 'DOUDIAN' && process.env.DOUDIAN_TEST_SHOP_IDS?.trim()
      ? process.env.DOUDIAN_TEST_SHOP_IDS.split(',').map(v => v.trim()).filter(Boolean)
      : [requireEnv(`${prefix}_TEST_SHOP_ID`)];
    if (new URL(page.url()).origin !== new URL(url).origin) throw new Error('ERP 页面已跳转，无法核验测试店铺');
    const shop = page.locator(selector);
    await shop.waitFor({ state: 'visible', timeout: 5000 });
    const actual = (await shop.innerText({ timeout: 5000 })).trim();
    if (!allowed.includes(actual) || (expectedPlatformOverride && actual !== expectedPlatformOverride)) {
      throw new Error('当前 ERP 店铺与配置的测试店铺不符');
    }
  }

  matchedOfferTarget(targetShopId?: string): string {
    return this.resolveTargetShopContext(targetShopId).logicalTargetId;
  }

  private async verifyMatchedShop(
    page: Page,
    url: string,
    targetShopId: string,
    context?: { jobId: string; stage: StageName },
    opts: { allowDisabledForReadOnly?: boolean; forPublish?: boolean } = {},
  ): Promise<void> {
    const resolved = this.resolveTargetShopContext(targetShopId, opts);
    if (resolved.logicalTargetId !== targetShopId || new URL(page.url()).origin !== new URL(url).origin) {
      throw new Error('当前 ERP 页面或配置与已记录的目标店铺不一致');
    }
    const shop = page.locator(resolved.doudian.targetShopSelector);
    try {
      await shop.waitFor({ state: 'visible', timeout: 5_000 });
    } catch (error) {
      if (context) await this.checkErpLoginGate(page, url, context.jobId, context.stage, resolved.cdpUrl);
      throw error;
    }
    const actual = resolved.idAttribute
      ? await shop.getAttribute(resolved.idAttribute, { timeout: 5_000 })
      : await shop.innerText({ timeout: 5_000 });
    if (actual?.trim() !== resolved.expectedPlatformTarget) {
      throw new Error('当前 ERP 店铺与预期目标店铺不一致');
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

  private async recordSourcing(input: { jobId: string; itemId: string }, page: Page, candidates: Alibaba1688ShopCandidate[]): Promise<void> {
    const image = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 5_000 }).catch(() => undefined);
    await writeItemEvidence(this.dataDir, input.jobId, input.itemId, { kind: '1688', candidates },
      image ? [{ image, label: '1688 图搜结果', ext: 'jpg' }] : [])
      .catch(error => console.warn('[Evidence] 1688 货源资料未保存', error));
  }

  private async captureFailureDiagnostics(jobId: string, stage: StageName, page: Page, itemId: string | undefined,
    error: unknown): Promise<void> {
    const summary: { url?: string; title?: string; screenshot?: string; bodyExcerpt?: string; visibleDialogs?: string } = {};
    try {
      if (typeof page.url === 'function') {
        try {
          const parsed = new URL(page.url());
          const safeParams = new URLSearchParams();
          for (const key of ['tab', 'scoreSortFilter', 'sortType', 'imageId']) {
            const value = parsed.searchParams.get(key);
            if (value) safeParams.set(key, value.slice(0, 120));
          }
          summary.url = parsed.origin + parsed.pathname + (safeParams.size ? `?${safeParams}` : '');
        } catch { /* malformed or inaccessible URL */ }
      }
      if (typeof page.title === 'function') {
        try { summary.title = (await bounded(Promise.resolve().then(() => page.title()), 2_500)).trim().slice(0, 120); } catch { /* best effort */ }
      }
      if (typeof page.evaluate === 'function') {
        try {
          const details: unknown = await bounded(page.evaluate(() => {
            const visible = (element: Element) => {
              const style = window.getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
            };
            const dialogs = [...document.querySelectorAll('.ecom-g-modal, .auxo-modal, .el-dialog, [role="dialog"]')]
              .filter(visible)
              .map(dialog => {
                const text = (dialog as HTMLElement).innerText ?? '';
                const buttons = [...dialog.querySelectorAll('button')].filter(visible)
                  .map(button => (button as HTMLElement).innerText?.trim()).filter(Boolean);
                return [text.replace(/\s+/g, ' ').trim(), buttons.length ? `buttons: ${buttons.join(' / ')}` : '']
                  .filter(Boolean).join(' | ');
              }).filter(Boolean);
            return {
              bodyExcerpt: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
              visibleDialogs: [...new Set(dialogs)].join(' || ').slice(0, 200),
            };
          }), 2_500);
          if (typeof details === 'string') summary.bodyExcerpt = details.slice(0, 400);
          else if (details && typeof details === 'object') {
            const result = details as Record<string, unknown>;
            summary.bodyExcerpt = typeof result.bodyExcerpt === 'string' ? result.bodyExcerpt.slice(0, 400) : undefined;
            if (typeof result.visibleDialogs === 'string' && result.visibleDialogs) summary.visibleDialogs = result.visibleDialogs.slice(0, 200);
          }
        } catch { /* best effort */ }
      }
      if (typeof page.screenshot === 'function') {
        const safeItemId = (itemId ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        const screenshot = path.join(this.dataDir, jobId, `error_${stage}_${safeItemId}_${Date.now()}.jpg`);
        try {
          await fs.promises.mkdir(path.dirname(screenshot), { recursive: true });
          await bounded(page.screenshot({ path: screenshot, type: 'jpeg', quality: 70, timeout: 3_000 }), 3_000);
          summary.screenshot = screenshot;
        } catch { /* best effort */ }
      }
    } catch { /* diagnostics must never mask the original failure */ }
    console.warn(`[${stage} Diagnostics]`, { jobId, stage, itemId, ...summary });
    if (error instanceof Error) {
      const details = [`url=${summary.url ?? 'unavailable'}`, `title=${summary.title ?? 'unavailable'}`,
        ...(summary.visibleDialogs ? [`dialogs=${summary.visibleDialogs}`] : []),
        `screenshot=${summary.screenshot ?? 'unavailable'}`].join(', ');
      const original = error.message;
      error.message = `${original}（诊断: ${details}）`;
      Object.assign(error, { diagnostics: summary });
    }
  }

  private async withPage<T>(jobId: string, targetUrl: string, run: (session: BrowserSession) => Promise<T>,
    options: {
      itemId?: string;
      keepPopup?: boolean;
      stage?: StageName;
      beforeNavigate?: (page: Page) => void;
      cdpUrl?: string;
      shop?: TargetShopConfig;
    } = {},
  ): Promise<T> {
    const key = JSON.stringify([jobId, targetUrl, options.itemId]);
    const resolvedCdp = options.cdpUrl ? this.normalizeCdp(options.cdpUrl) : undefined;
    let session = this.pausedPages.get(key);
    this.pausedPages.delete(key);
    if (!session || session.page.isClosed()) {
      if (session) await Promise.allSettled([session.agent?.destroy(), ...(session.detailPages ?? []).map(page => page.close())]);
      const context = await this.browserContext(resolvedCdp, options.shop);
      const page = await context.newPage();
      try {
        options.beforeNavigate?.(page);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        session = { page, ...(resolvedCdp ? { cdpUrl: resolvedCdp } : {}) };
      } catch (error) {
        await page.close();
        throw error;
      }
    }
    try {
      await session.page.bringToFront?.().catch(() => undefined);
      return await run(session);
    } catch (error) {
      if (error instanceof CaptchaDetectedError) this.pausedPages.set(key, session);
      else if (this.options.captureDiagnostics && (options.stage === 'M3_Sourcing' || options.stage === 'M5a_Draft' || options.stage === 'M5b_Publish')) {
        await this.captureFailureDiagnostics(jobId, options.stage, session.failedPage ?? session.page, options.itemId, error);
      }
      throw error;
    } finally {
      if (!this.pausedPages.has(key)) {
        await Promise.allSettled([session.agent?.destroy(), session.page.close(), ...(session.detailPages ?? []).map(page => page.close())]);
      }
    }
  }

  async list1688ShopTopOffers(input: { jobId: string; shopId: string; shopUrl: string; topN: number }): Promise<string[]> {
    const collected: string[] = [];
    const seen = new Set<string>();
    const pendingResponses = new Set<Promise<void>>();
    let listenerPage: Page | undefined;
    const handleResponse = (response: Awaited<ReturnType<Page['waitForResponse']>>) => {
      if (!response.url().includes('mtop.alibaba.alisite.cbu.server.moduleasyncservice')) return;
      const pending = response.text().then(text => {
        for (const id of extract1688ShopOfferIds(text)) if (!seen.has(id)) { seen.add(id); collected.push(id); }
      }).catch(() => undefined).finally(() => { pendingResponses.delete(pending); });
      pendingResponses.add(pending);
    };
    const flushPending = async () => {
      while (pendingResponses.size) await Promise.allSettled([...pendingResponses]);
    };
    const waitForNewOffers = async (page: Page, before: number, timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await flushPending();
        if (collected.length > before) return;
        await page.waitForTimeout(Math.min(200, Math.max(50, deadline - Date.now())));
      }
      await flushPending();
    };
    const collectFallbackLinks = async (page: Page) => {
      const hrefs = await page.locator('a[href*="detail.1688.com/offer/"]').evaluateAll(links =>
        links.map(link => (link as HTMLAnchorElement).href)).catch(() => [] as string[]);
      for (const href of hrefs) {
        const match = href.match(/\/offer\/(\d{10,14})(?:\.html)?/);
        if (match && is1688OfferId(match[1]) && !seen.has(match[1])) { seen.add(match[1]); collected.push(match[1]); }
      }
    };
    const checkShopGate = async (page: Page) => {
      const url = new URL(page.url());
      let gate = sourcingGate(url);
      const signal = await page.evaluate(() => ({
        title: document.title,
        bodyText: (document.body?.innerText ?? '').slice(0, 1500),
        hasPunishFrame: Boolean(document.querySelector('iframe[src*="punish"], iframe[src*="_____tmd_____"], .baxia-dialog, #nc_1_n1z, #baxia-punish')),
      })).catch(() => undefined);
      if (!gate && signal) gate = detect1688InlineGate(signal)?.message;
      if (!gate) return;
      const screenshot = path.join(this.dataDir, input.jobId, `captcha_M5a_Draft_${Date.now()}.png`);
      fs.mkdirSync(path.dirname(screenshot), { recursive: true });
      const saved = await page.screenshot({ path: screenshot, timeout: 5_000 }).then(() => screenshot, () => undefined);
      const reason = sourcingGate(url) ? (url.pathname.includes('/_____tmd_____/') ? 'security_verification' : 'login_required') : detect1688InlineGate(signal ?? {})?.reason;
      throw new CaptchaDetectedError('M5a_Draft', saved, gate, reason, sourcingResourceKey());
    };
    await this.withPage(input.jobId, build1688ShopOfferListUrl(input.shopUrl, 1), async ({ page }) => {
      if (listenerPage !== page) {
        page.on('response', handleResponse);
        listenerPage = page;
      }
      try {
        await checkShopGate(page);
        await waitForNewOffers(page, 0, 8_000);
        await collectFallbackLinks(page);
        if (collected.length === 0) {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
          await checkShopGate(page);
          await waitForNewOffers(page, 0, 6_000);
          await collectFallbackLinks(page);
        }
        const maxPages = Math.min(6, Math.ceil(input.topN / 20) + 1);
        const nextBtn = page.locator('button:has-text("下一页"), a:has-text("下一页"), .next-pagination-item.next-next').first();
        for (let pageNum = 2; collected.length < input.topN && pageNum <= maxPages; pageNum++) {
          const before = collected.length;
          const hasNextBtn = await nextBtn.isVisible().catch(() => false);
          if (hasNextBtn) {
            const disabled = await nextBtn.isDisabled().catch(() => false) ||
              await nextBtn.getAttribute('aria-disabled').catch(() => null) === 'true';
            if (disabled) break;
            await nextBtn.scrollIntoViewIfNeeded().catch(() => undefined);
            await nextBtn.click({ timeout: 5_000 });
          } else {
            await page.goto(build1688ShopOfferListUrl(input.shopUrl, pageNum), { waitUntil: 'domcontentloaded', timeout: 30_000 });
          }
          await checkShopGate(page);
          await waitForNewOffers(page, before, 6_000);
          await collectFallbackLinks(page);
          if (collected.length === before) break;
        }
        return collected.slice(0, input.topN);
      } finally {
        listenerPage?.off?.('response', handleResponse);
        listenerPage = undefined;
      }
    }, { stage: 'M5a_Draft', beforeNavigate: page => { page.on('response', handleResponse); listenerPage = page; } });
    return collected.slice(0, input.topN);
  }

  private async checkCaptcha(
    { page, agent, cdpUrl }: BrowserSession, jobId: string, stage: StageName, mutationAttempted = false, checkWithVision = true,
  ): Promise<void> {
    const reason = stage === 'M3_Sourcing' ? sourcingGate(new URL(page.url())) : undefined;
    let gate: { reason: 'security_verification' | 'login_required'; message: string } | undefined;
    let hadDetailRoute = false;
    if (stage === 'M3_Sourcing' && !reason) {
      const evaluate = (page as Page & { evaluate?: Page['evaluate'] }).evaluate;
      const signal = typeof evaluate === 'function' ? await evaluate.call(page, () => ({
        title: document.title,
        bodyText: (document.body?.innerText ?? '').slice(0, 1000),
        hasPunishFrame: Boolean(document.querySelector('iframe[src*="punish"], iframe[src*="_____tmd_____"], .baxia-dialog, #nc_1_n1z, #baxia-punish')),
      })).catch(() => undefined) : undefined;
      if (signal) gate = detect1688InlineGate(signal);
    } else if ((stage === 'M5a_Draft' || stage === 'M5b_Publish') && !reason) {
      const evaluate = (page as Page & { evaluate?: Page['evaluate'] }).evaluate;
      const signal = typeof evaluate === 'function' ? await evaluate.call(page, () => {
        const visible = (el: Element | null) => {
          if (!el) return false;
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const captchaSelectors = 'iframe[src*="captcha"], iframe[src*="verify"], .captcha_verify_container, #captcha_container, .secsdk-captcha-drag-wrapper, .baxia-dialog, #nc_1_n1z';
        return {
          title: document.title,
          bodyText: (document.body?.innerText ?? '').slice(0, 1000),
          hasCaptchaDom: [...document.querySelectorAll(captchaSelectors)].some(visible),
        };
      }).catch(() => undefined) : undefined;
      if (signal) gate = detectErpInlineGate(signal);
    }
    if (reason || gate) {
      hadDetailRoute = this.lightPageRoutes.has(page);
      await this.restoreDetailAssets(page);
      if (gate && hadDetailRoute) await page.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => undefined);
      await page.bringToFront().catch(() => undefined);
    }
    if (!reason) {
      if (gate) { /* Pause below with the DOM-confirmed reason. */ }
      else if (!checkWithVision) return;
      else {
      const checker = agent ?? new PlaywrightAgent(page, { forceSameTabNavigation: false });
      try {
        if (!await checker.aiBoolean('页面是否出现滑块验证码、安全验证、登录过期或强制登录')) return;
      } finally {
        if (!agent) await checker.destroy().catch(() => undefined);
      }
      }
    }
    const screenshot = path.join(this.dataDir, jobId, `captcha_${stage}_${Date.now()}.png`);
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    let saved: string | undefined = screenshot;
    if (stage === 'M3_Sourcing') {
      saved = await page.screenshot({ path: screenshot, timeout: 5_000 }).then(() => screenshot, () => undefined);
    } else {
      await page.screenshot({ path: screenshot });
    }
    if (mutationAttempted) throw new Error(`ERP 操作已开始但结果待核对，请人工核对后处理。截图 ${screenshot}`);
    const resourceKey = stage === 'M3_Sourcing'
      ? sourcingResourceKey()
      : stageResourceKey(stage, { shopCdpUrl: cdpUrl }) ?? undefined;
    throw new CaptchaDetectedError(stage, saved, gate?.message ?? reason,
      gate?.reason ?? (reason ? (new URL(page.url()).pathname.includes('/_____tmd_____/') ? 'security_verification' : 'login_required') : undefined),
      resourceKey);
  }

  private async restoreDetailAssets(page: Page): Promise<void> {
    const handler = this.lightPageRoutes.get(page);
    if (!handler) return;
    await page.unroute('https://detail.1688.com/**', handler).catch(() => undefined);
    this.lightPageRoutes.delete(page);
  }

  private async pacedDetailGoto(detail: Page, offerUrl: string): Promise<import('playwright').Response | null> {
    const task = this.detailNavPacing.then(async () => {
      const configured = Number(process.env.SOURCING_1688_DETAIL_DELAY_MS ?? 600);
      const delayMs = Number.isFinite(configured) ? Math.max(0, Math.min(10_000, configured)) : 600;
      if (delayMs && this.lastDetailNavAt) {
        const remaining = delayMs - (Date.now() - this.lastDetailNavAt);
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      }
      const navigation = detail.goto(offerUrl, { waitUntil: 'commit', timeout: 20_000 });
      this.lastDetailNavAt = Date.now();
      return navigation;
    });
    this.detailNavPacing = task.then(() => undefined, () => undefined);
    return task;
  }

  private async checkErpLoginGate(page: Page, expectedUrl: string, jobId: string, stage: StageName, cdpUrl?: string): Promise<void> {
    let reason = erpLoginGate(new URL(page.url()), new URL(expectedUrl));
    const cjdzUrl = new URL(resolveDoudianConfig().matchedCopyUrl);
    if (!reason && new URL(page.url()).host === cjdzUrl.host) {
      const signal = await this.readCjdzSessionSignal(page, 2_000);
      if (signal) reason = detectCjdzSilentLogout(signal);
    }
    if (!reason) return;
    await page.bringToFront().catch(() => undefined);
    const screenshot = path.join(this.dataDir, jobId, `captcha_${stage}_${Date.now()}.png`);
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    const saved = await page.screenshot({ path: screenshot, timeout: 5_000 }).then(() => screenshot, () => undefined);
    const resourceKey = stageResourceKey(stage, { shopCdpUrl: cdpUrl }) ?? undefined;
    throw new CaptchaDetectedError(stage, saved, reason, 'login_required', resourceKey);
  }

  async search1688ByImage(input: Parameters<WebAutomationAdapter['search1688ByImage']>[0]): Promise<Alibaba1688ShopCandidate[]> {
    const prepared = await prepareSourcingImage(input.localImagePath, path.join(this.dataDir, input.jobId, '.prep'), input.itemId);
    const dedup = await this.visualDedupHit(input.jobId, input.itemId, prepared.dhash, input.metrics);
    if (dedup) return dedup;
    if (!this.throttleOwner && !this.detailThrottle.resume()) {
      throw new Error('1688 详情请求仍在限流退避中');
    }
    if (this.throttleOwner && (this.throttleOwner.jobId !== input.jobId || this.throttleOwner.itemId !== input.itemId)) {
      throw new Error('1688 详情页暂停，等待原商品完成验证');
    }
    this.detailThrottle.checkBackoff();
    const entryUrl = requireEnv('ALIBABA_1688_ENTRY_URL');
    const entry = new URL(entryUrl);
    const useHomepage = entry.origin === 'https://www.1688.com' && entry.pathname === '/';
    const preparedInput = { ...input, localImagePath: prepared.uploadPath };
    const candidates = await this.withPage(input.jobId, entryUrl, async (session) => {
      if (useHomepage) {
        return this.search1688FromHomepage(session, preparedInput);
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
          await chooser.setFiles(preparedInput.localImagePath);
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
      if (!Array.isArray(shops)) throw new Error('1688 图搜结果未能解析');
      const candidates = shops.map(shop => ({ ...shop, offerId: undefined }));
      await this.recordSourcing(input, page, candidates);
      return candidates;
    }, { itemId: input.itemId, keepPopup: useHomepage, stage: 'M3_Sourcing' }).then(candidates => {
      if (this.throttleOwner?.jobId === input.jobId && this.throttleOwner.itemId === input.itemId &&
          this.detailThrottle.resume()) this.throttleOwner = undefined;
      return candidates;
    }).catch(error => {
      if (error instanceof CaptchaDetectedError) {
        this.clearSourcingCache(input.jobId);
        if (error.reason === 'security_verification') {
          if (this.detailThrottle.throttle(error, 0) && input.metrics) input.metrics.throttle_events += 1;
          this.throttleOwner = { jobId: input.jobId, itemId: input.itemId };
        }
      }
      throw error;
    });
    if (prepared.dhash && candidates.length) this.sourcingCache(input.jobId).visualHashes.set(prepared.dhash, candidates.map(candidate => ({ ...candidate })));
    return candidates;
  }

  async search1688ByImagesBatch(input: NonNullable<WebAutomationAdapter['search1688ByImagesBatch']> extends (arg: infer T) => unknown ? T : never): Promise<Map<string, Alibaba1688ShopCandidate[]>> {
    const results = new Map<string, Alibaba1688ShopCandidate[]>();
    const entryUrl = requireEnv('ALIBABA_1688_ENTRY_URL');
    const batchSize = Math.max(1, Math.min(6, Number.parseInt(process.env.SOURCING_1688_BATCH_SIZE ?? '6', 10) || 6));
    const fallback = async (items: typeof input.items) => {
      for (const item of items) {
        if (input.signal?.aborted) throw new StageCancelledError();
        try {
          const candidates = await this.search1688ByImage({ jobId: input.jobId, itemId: item.itemId, localImagePath: item.localImagePath, signal: input.signal, metrics: input.metrics });
          results.set(item.itemId, candidates);
          await input.onItemResult?.(item.itemId, candidates);
        } catch (error) {
          await input.onItemError?.(item.itemId, error);
          throw error;
        }
      }
    };
    if (new URL(entryUrl).origin !== 'https://www.1688.com' || new URL(entryUrl).pathname !== '/' || batchSize <= 1 || input.items.length <= 1) {
      await fallback(input.items);
      return results;
    }
    if (!this.throttleOwner && !this.detailThrottle.resume()) throw new Error('1688 详情请求仍在限流退避中');
    if (this.throttleOwner) throw new Error('1688 详情页暂停，等待原商品完成验证');
    this.detailThrottle.checkBackoff();
    const prepared = await Promise.all(input.items.map(async item => ({ ...item,
      prepared: await prepareSourcingImage(item.localImagePath, path.join(this.dataDir, input.jobId, '.prep'), item.itemId),
    })));
    const pending = new Map<string, typeof prepared[number]>();
    const aliases = new Map<string, string>();
    const emitAliases = async (targetId: string, candidates: Alibaba1688ShopCandidate[]) => {
      for (const [aliasId, sourceId] of aliases) {
        if (sourceId !== targetId) continue;
        const clones = candidates.map(candidate => ({ ...candidate }));
        if (input.metrics) { input.metrics.visual_dedup_hits += 1; input.metrics.cache_hits += 1; }
        await writeItemEvidence(this.dataDir, input.jobId, aliasId, { kind: '1688', candidates: clones }, []).catch(() => undefined);
        results.set(aliasId, clones);
        await input.onItemResult?.(aliasId, clones);
      }
    };
    const fallbackWithAliases = async (items: typeof prepared) => {
      for (const item of items) {
        if (input.signal?.aborted) throw new StageCancelledError();
        try {
          const candidates = await this.search1688ByImage({ jobId: input.jobId, itemId: item.itemId,
            localImagePath: item.localImagePath, signal: input.signal, metrics: input.metrics });
          results.set(item.itemId, candidates);
          await input.onItemResult?.(item.itemId, candidates);
          await emitAliases(item.itemId, candidates);
        } catch (error) {
          await input.onItemError?.(item.itemId, error);
          throw error;
        }
      }
    };
    const hashes: Array<{ itemId: string; hash: string }> = [];
    for (const item of prepared) {
      const cached = await this.visualDedupHit(input.jobId, item.itemId, item.prepared.dhash, input.metrics);
      if (cached) {
        results.set(item.itemId, cached);
        await input.onItemResult?.(item.itemId, cached);
        continue;
      }
      const threshold = Number(process.env.SOURCING_1688_VISUAL_DEDUP_THRESHOLD ?? 4);
      const duplicate = item.prepared.dhash && threshold > 0 ? hashes.find(entry => hammingDistanceHex64(item.prepared.dhash, entry.hash) <= threshold) : undefined;
      if (duplicate) { aliases.set(item.itemId, duplicate.itemId); continue; }
      if (item.prepared.dhash) hashes.push({ itemId: item.itemId, hash: item.prepared.dhash });
      pending.set(item.itemId, item);
    }
    const representatives = [...pending.values()];
    for (let offset = 0; offset < representatives.length; offset += batchSize) {
      if (input.signal?.aborted) throw new StageCancelledError();
      const chunk = representatives.slice(offset, offset + batchSize);
      if (chunk.length === 1) {
        await fallbackWithAliases(chunk);
        continue;
      }
      const context = await this.browserContext();
      let homepage: Page | undefined;
      let resultPage: Page | undefined;
      let currentItem: typeof chunk[number] | undefined;
      let currentSession: BrowserSession | undefined;
      let parked = false;
      let delegatingFallback = false;
      const sequentialChunk = async () => {
        await Promise.allSettled([homepage?.close(), resultPage?.close()]);
        homepage = undefined; resultPage = undefined;
        delegatingFallback = true;
        await fallbackWithAliases(chunk);
        delegatingFallback = false;
      };
      try {
        currentItem = chunk[0];
        homepage = await context.newPage();
        await homepage.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await this.checkCaptcha({ page: homepage }, input.jobId, 'M3_Sourcing', false, false);
        const cookies = await homepage.context().cookies().catch(() => []);
        if (!evaluateBrowserAuthCookies(cookies, process.env)['1688'].loggedIn) {
          const screenshot = path.join(this.dataDir, input.jobId, `captcha_M3_Sourcing_${Date.now()}.png`);
          fs.mkdirSync(path.dirname(screenshot), { recursive: true });
          const saved = await homepage.screenshot({ path: screenshot, timeout: 5_000 }).then(() => screenshot, () => undefined);
          await homepage.bringToFront().catch(() => undefined);
          throw new CaptchaDetectedError('M3_Sourcing', saved, '1688 未登录，请先在任务 Chrome 中登录 1688 后点击继续执行。', 'login_required');
        }
        const fileInput = homepage.locator('input[type=file][aria-label="以图搜款"]');
        const multiple = await fileInput.getAttribute('multiple', { timeout: 10_000 }).catch(() => null);
        if (multiple === null) { await sequentialChunk(); continue; }
        await fileInput.setInputFiles(chunk.map(item => item.prepared.uploadPath), { timeout: 20_000 });
        const panel = homepage.locator('div[class^="panel--"]').filter({ hasText: new RegExp(`已上传\\s*${chunk.length}\\s*张图`) });
        const panelText = await panel.first().innerText({ timeout: 15_000 }).catch(() => '');
        if (!new RegExp(`已上传\\s*${chunk.length}\\s*张图`).test(panelText)) { await sequentialChunk(); continue; }
        const [popup] = await Promise.all([
          homepage.waitForEvent('popup', { timeout: 20_000 }),
          panel.getByRole('button', { name: '搜索', exact: true }).click({ timeout: 15_000 }),
        ]);
        resultPage = popup;
        await homepage.close(); homepage = undefined;
        await resultPage.waitForURL(url => url.hostname === 'air.1688.com' && url.pathname === imageSearchPath || !!sourcingGate(url), { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await this.checkCaptcha({ page: resultPage }, input.jobId, 'M3_Sourcing', false, false);
        const imageIds = parse1688ImageIdList(resultPage.url());
        if (imageIds.length !== chunk.length) { await sequentialChunk(); continue; }
        if (input.metrics) input.metrics.batch_uploads += 1;
        for (let i = 0; i < chunk.length; i += 1) {
          currentItem = chunk[i];
          const session: BrowserSession = { page: resultPage, imageSearchSubmitted: true };
          currentSession = session;
          const itemInput = { jobId: input.jobId, itemId: currentItem.itemId, localImagePath: currentItem.prepared.uploadPath, metrics: input.metrics };
          await resultPage.goto(build1688SameOfferUrl(imageIds[i]), { waitUntil: 'domcontentloaded', timeout: 20_000 });
          const candidates = await this.search1688FromHomepage(session, itemInput);
          results.set(currentItem.itemId, candidates);
          if (currentItem.prepared.dhash && candidates.length) this.sourcingCache(input.jobId).visualHashes.set(currentItem.prepared.dhash, candidates.map(candidate => ({ ...candidate })));
          await input.onItemResult?.(currentItem.itemId, candidates);
          await emitAliases(currentItem.itemId, candidates);
          await Promise.allSettled((session.detailPages ?? []).map(page => page.close()));
        }
      } catch (error) {
        if (delegatingFallback) throw error;
        if (currentItem && error instanceof CaptchaDetectedError) {
          this.clearSourcingCache(input.jobId);
          if (error.reason === 'security_verification') {
            if (this.detailThrottle.throttle(error, 0) && input.metrics) input.metrics.throttle_events += 1;
            this.throttleOwner = { jobId: input.jobId, itemId: currentItem.itemId };
          }
          const pausedPage = resultPage ?? homepage;
          if (pausedPage) {
            this.pausedPages.set(JSON.stringify([input.jobId, entryUrl, currentItem.itemId]), resultPage
              ? (currentSession ?? { page: resultPage, imageSearchSubmitted: true })
              : { page: pausedPage, imageSearchSubmitted: false });
            if (resultPage) resultPage = undefined;
            else homepage = undefined;
            parked = true;
          }
          await input.onItemError?.(currentItem.itemId, error);
          throw error;
        }
        if (currentItem && !delegatingFallback) {
          const diagPage = currentSession?.failedPage ?? resultPage ?? homepage;
          if (this.options.captureDiagnostics && diagPage) {
            await this.captureFailureDiagnostics(input.jobId, 'M3_Sourcing', diagPage, currentItem.itemId, error);
          }
          if (currentSession?.detailPages) await Promise.allSettled(currentSession.detailPages.map(page => page.close()));
          await input.onItemError?.(currentItem.itemId, error);
        }
        throw error;
      } finally {
        await Promise.allSettled([homepage?.close(), ...(!parked && resultPage ? [resultPage.close()] : []),
          ...(!parked && currentSession?.detailPages ? currentSession.detailPages.map(page => page.close()) : [])]);
      }
    }
    return results;
  }

  private async search1688FromHomepage(session: BrowserSession, input: Parameters<WebAutomationAdapter['search1688ByImage']>[0]): Promise<Alibaba1688ShopCandidate[]> {
    const checkGate = (page = session.page, checkWithVision = false) =>
      this.checkCaptcha({ page }, input.jobId, 'M3_Sourcing', false, checkWithVision);
    const onResultsPage = (url: URL) => url.hostname === 'air.1688.com' && url.pathname === imageSearchPath;
    await checkGate();
    if (!session.imageSearchSubmitted) {
      const { page } = session;
      if (typeof page.context === 'function') {
        const cookies = await page.context().cookies().catch(() => []);
        if (!evaluateBrowserAuthCookies(cookies, process.env)['1688'].loggedIn) {
          const screenshot = path.join(this.dataDir, input.jobId, `captcha_M3_Sourcing_${Date.now()}.png`);
          fs.mkdirSync(path.dirname(screenshot), { recursive: true });
          const saved = await page.screenshot({ path: screenshot, timeout: 5_000 }).then(() => screenshot, () => undefined);
          await page.bringToFront().catch(() => undefined);
          throw new CaptchaDetectedError('M3_Sourcing', saved, '1688 未登录，请先在任务 Chrome 中登录 1688 后点击继续执行。', 'login_required');
        }
      }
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
      await page.waitForURL(url => onResultsPage(url) || !!sourcingGate(url), { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await checkGate();
      const strictMatches = page.getByRole('button', { name: '严格同款', exact: true });
      if (await strictMatches.getAttribute('aria-pressed', { timeout: 15_000 }) !== 'true') {
        await strictMatches.click({ timeout: 10_000 });
      }
      await page.waitForURL(url => onResultsPage(url) && url.searchParams.get('scoreSortFilter') === 'sameOffer', { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.getByRole('button', { name: '严格同款', exact: true, pressed: true }).waitFor({ timeout: 10_000 });
      const cards = page.locator(imageSearchCards);
      const endOfResults = page.getByText(/未找到|暂无相关|空空如也|没有找到|发布询价单/, { exact: false });
      const extractOffers = async (timeout = 15_000) => {
        await cards.first().or(endOfResults.first()).first().waitFor({ timeout });
        return await cards.evaluateAll(rows => {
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
      };
      offers = session.detailOffers ??= await extractOffers();
      if (offers.length === 0 && typeof page.locator === 'function') {
        const boxes = page.locator('[class*="cropRegion--"]') as Locator & { count?: () => Promise<number> };
        const boxCount = typeof boxes.count === 'function' ? await boxes.count().catch(() => 0) : 0;
        if (boxCount >= 2) {
          for (const index of [1, 2].filter(value => value < boxCount).slice(0, 2)) {
            try {
              await boxes.nth(index).click({ timeout: 5_000 });
              if (await strictMatches.getAttribute('aria-pressed', { timeout: 5_000 }) !== 'true') await strictMatches.click({ timeout: 5_000 });
              await page.waitForURL(url => url.searchParams.get('scoreSortFilter') === 'sameOffer', { timeout: 8_000 }).catch(() => undefined);
              await strictMatches.waitFor({ state: 'visible', timeout: 8_000 });
              if (await strictMatches.getAttribute('aria-pressed', { timeout: 8_000 }) !== 'true') await strictMatches.click({ timeout: 5_000 });
              session.detailOffers = undefined;
              const recovered = await extractOffers(8_000);
              if (recovered.length) {
                offers = recovered;
                session.detailOffers = recovered;
                if (input.metrics) input.metrics.subject_switch_recoveries += 1;
                break;
              }
            } catch { /* Try the next subject box if this crop is unavailable. */ }
          }
        }
      }
    } catch (error) {
      if (!(error instanceof CaptchaDetectedError)) await checkGate(page, true);
      throw error;
    }

    if (offers.length === 0) return this.read1688Offers(session, input, []);

    if (process.env.SOURCING_1688_READ_DETAIL !== 'true' && typeof page.evaluate === 'function') {
      try {
        if (!session.listEvaluated) {
          const rawOffers = await page.evaluate<Raw1688SearchOffer[], string[]>((offerIds) => {
          const list = (window as Window & { offerList?: unknown[] }).offerList;
          if (!Array.isArray(list)) return [];
          const wanted = new Set(offerIds);
          const byId = new Map<string, unknown>();
          for (const raw of list) {
            if (!raw || typeof raw !== 'object') continue;
            const id = String((raw as { offerId?: unknown }).offerId ?? '').trim();
            if (wanted.has(id) && !byId.has(id)) byId.set(id, raw as Raw1688SearchOffer);
          }
          return offerIds.map(id => byId.get(id)).filter((offer): offer is Raw1688SearchOffer => !!offer);
          }, offers.map(offer => offer.id));
          const rawById = new Map(rawOffers.map(raw => [String(raw.offerId ?? '').trim(), raw]));
          const parsedById = new Map<string, SourcingCandidate>();
          for (const offer of offers) {
            const raw = rawById.get(offer.id);
            if (!raw) continue;
            const candidate = parse1688SearchOffer(raw, offer.price);
            if (candidate) parsedById.set(offer.id, { ...candidate, offerUrl: candidate.offerUrl });
          }
          session.listResults = parsedById;
          session.listEvaluated = true;
          if (!session.listMetricsCounted && input.metrics) {
            input.metrics.list_offers_parsed += parsedById.size;
            session.listMetricsCounted = true;
          }
        }
        const parsedById = session.listResults ?? new Map<string, SourcingCandidate>();
        const resolvedInDomOrder = offers.flatMap(offer => parsedById.has(offer.id) ? [parsedById.get(offer.id)!] : []);
        const missingOffers = offers.filter(offer => !parsedById.has(offer.id));
        if (missingOffers.length === 0) {
          await this.recordSourcing(input, page, resolvedInDomOrder);
          return resolvedInDomOrder;
        }
        if (!session.listMetricsCounted && input.metrics) {
          input.metrics.list_offers_parsed += parsedById.size;
          session.listMetricsCounted = true;
        }
        if (!session.fallbackMetricsCounted && input.metrics) {
          input.metrics.detail_fallback_count += missingOffers.length;
          session.fallbackMetricsCounted = true;
        }
        await this.read1688Offers(session, input, missingOffers, { recordEvidence: false });
        const details = session.detailResults ?? new Map<string, SourcingCandidate | null>();
        const merged = offers.flatMap(offer => {
          const fromList = parsedById.get(offer.id);
          if (fromList) return [fromList];
          const fromDetail = details.get(offer.id);
          return fromDetail ? [{ ...fromDetail, unitPrice: offer.price }] : [];
        });
        await this.recordSourcing(input, page, merged);
        return merged;
      } catch (error) {
        if (session.listEvaluated || error instanceof CaptchaDetectedError) throw error;
        // If the page's embedded result data is unavailable, preserve the existing detail-page fallback.
      }
    }

    return this.read1688Offers(session, input, offers);
  }

  private async read1688Offers(session: BrowserSession, input: Parameters<WebAutomationAdapter['search1688ByImage']>[0],
    offers: SourcingOffer[], options: { recordEvidence?: boolean } = {},
  ): Promise<SourcingCandidate[]> {
    const { page } = session;
    const cache = this.sourcingCache(input.jobId);
    const markChallenge = (detail: Page, error: CaptchaDetectedError, backoffMs = 0) => {
      session.challengePage ??= detail;
      if (this.detailThrottle.throttle(error, backoffMs) && input.metrics) input.metrics.throttle_events += 1;
      this.throttleOwner = { jobId: input.jobId, itemId: input.itemId };
    };
    const checkGate = async (detail: Page, checkWithVision = false) => {
      const reason = sourcingGate(new URL(detail.url()));
      if (reason) {
        const error = new CaptchaDetectedError('M3_Sourcing', undefined, reason);
        markChallenge(detail, error);
      }
      try {
        await this.checkCaptcha({ page: detail }, input.jobId, 'M3_Sourcing', false, checkWithVision);
      } catch (error) {
        if (error instanceof CaptchaDetectedError) markChallenge(detail, error);
        throw error;
      }
    };
    const challengePage = session.challengePage;
    if (challengePage && !challengePage.isClosed()) {
      await checkGate(challengePage, !this.limitedPages.has(challengePage));
      session.challengePage = undefined;
      for (const detail of session.detailPages ?? []) {
        if (detail !== challengePage && !detail.isClosed()) await checkGate(detail);
      }
    }
    this.detailThrottle.resume();
    this.detailThrottle.check();
    this.throttleOwner = undefined;
    const bringChallengeToFront = () => session.challengePage?.bringToFront().catch(() => undefined);
    session.challengePage = undefined;
    const details = session.detailPages ??= [];
    const checked = session.detailResults ??= new Map();
    // Keep detail tabs reusable and drain the current batch before returning a pause.
    for (let start = 0; start < offers.length;) {
      const batch = offers.slice(start, start + this.detailThrottle.concurrency);
      start += batch.length;
      const started = performance.now();
      const results = await Promise.allSettled(batch.map(async (offer, lane) => {
        if (checked.has(offer.id) || cache.offers.has(offer.id)) {
          if (input.metrics) input.metrics.cache_hits += 1;
          const found = checked.has(offer.id) ? checked.get(offer.id) : cache.offers.get(offer.id);
          checked.set(offer.id, found ? { ...found, unitPrice: offer.price } : null);
          return;
        }
        try { await this.detailThrottle.run(async () => {
          if (!details[lane] || details[lane].isClosed()) details[lane] = await page.context().newPage();
          const detail = details[lane];
          await checkGate(detail);
          this.detailThrottle.check();
          if (input.metrics) input.metrics.offers_checked += 1;
          const found = await this.read1688Offer(detail, offer, checkGate, (reason, backoffMs) => {
            const error = new CaptchaDetectedError('M3_Sourcing', undefined, reason);
            markChallenge(detail, error, backoffMs);
            return error;
          }, cache.shops);
          checked.set(offer.id, found);
          cache.offers.set(offer.id, found);
        }); } catch (error) {
          if (!(error instanceof CaptchaDetectedError)) session.failedPage ??= details[lane];
          throw error;
        }
      }));
      if (input.metrics) input.metrics.detail_ms += performance.now() - started;
      const failed = results.filter(result => result.status === 'rejected');
      const error = failed.find(result => result.reason instanceof CaptchaDetectedError && result.reason.screenshotPath)
        ?? failed.find(result => result.reason instanceof CaptchaDetectedError) ?? failed[0];
      if (error) {
        if (error.reason instanceof CaptchaDetectedError) {
          await bringChallengeToFront();
        }
        throw error.reason;
      }
    }
    const shops = offers.map(offer => checked.get(offer.id)).filter(shop => shop != null);
    if (options.recordEvidence !== false) await this.recordSourcing(input, page, shops);
    return shops;
  }

  private async read1688Offer(detail: Page, offer: SourcingOffer,
    checkGate: (page: Page, checkWithVision?: boolean) => Promise<void>,
    rateLimited: (reason: string, backoffMs: number) => CaptchaDetectedError,
    shops: Map<string, ShopStats>,
  ): Promise<SourcingCandidate | null> {
    if (!this.lightPageRoutes.has(detail)) {
      const handler = (route: import('playwright').Route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (detailAssets.has(request.resourceType()) && !sourcingGate(url) && !sourcingGate(new URL(detail.url()))) {
          return route.abort();
        }
        return route.continue();
      };
      await detail.route('https://detail.1688.com/**', handler);
      this.lightPageRoutes.set(detail, handler);
    }
    const offerUrl = `https://detail.1688.com/offer/${offer.id}.html`;
    const current = new URL(detail.url());
    if (this.limitedPages.has(detail) || current.origin + current.pathname !== offerUrl) {
      this.detailThrottle.check();
      const response = await this.pacedDetailGoto(detail, offerUrl).catch(async error => {
        await checkGate(detail);
        throw error;
      });
      if (response?.status() === 429) {
        this.limitedPages.add(detail);
        const retryAfter = response.headers()['retry-after'];
        const delay = !retryAfter ? 0 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        throw rateLimited('1688 返回 HTTP 429，请等待限流解除后继续', Math.max(30_000, delay || 0));
      }
      this.limitedPages.delete(detail);
      await checkGate(detail);
      await detail.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(async error => {
        await checkGate(detail);
        throw error;
      });
    }
    await checkGate(detail);
    const opened = new URL(detail.url());
    if (opened.origin + opened.pathname !== offerUrl) throw new Error('1688 详情页未显示预期的商品 ID');
    const shopLink = detail.locator('a.shop-company-name[href]').first();
    try {
      if (this.detailThrottle.concurrency === 1) {
        await detail.bringToFront().catch(() => undefined);
        await shopLink.waitFor({ timeout: 10_000 });
      } else {
        try {
          await shopLink.waitFor({ timeout: 5_000 });
        } catch {
          await detail.bringToFront().catch(() => undefined);
          await shopLink.waitFor({ timeout: 8_000 });
        }
      }
    } catch (error) {
      await checkGate(detail, true);
      throw error;
    }
    const shop = await shopLink.evaluate(link => ({ name: (link as HTMLElement).innerText.trim(), url: (link as HTMLAnchorElement).href }));
    const shopId = parse1688ShopId(shop.url);
    if (!shop.name || !shopId) return null;
    const shopStats = await detail.locator('a.shop-container').first().innerText({ timeout: 5_000 }).catch(() => '');
    const repeatRate = shopStats.match(/店铺回头率\s*(\d+(?:\.\d+)?)%/);
    const rating = shopStats.match(/店铺服务分\s*(\d+(?:\.\d+)?)\s*分/);
    const rawRepeatBuyerRate = repeatRate ? Number(repeatRate[1]) / 100 : NaN;
    const rawRatingScore = rating ? Number(rating[1]) : NaN;
    const stats = { shopName: shop.name, shopUrl: shop.url,
      repeatBuyerRate: Number.isFinite(rawRepeatBuyerRate) && rawRepeatBuyerRate >= 0 && rawRepeatBuyerRate <= 1 ? rawRepeatBuyerRate : null,
      ratingScore: Number.isFinite(rawRatingScore) && rawRatingScore >= 0 && rawRatingScore <= 5 ? rawRatingScore : null };
    const prior = shops.get(shopId);
    // Reuse corroborated stats without filling unknown ranking inputs with values from a different offer.
    const corroborated = prior && prior.shopName === stats.shopName && prior.shopUrl === stats.shopUrl &&
      prior.repeatBuyerRate === stats.repeatBuyerRate && prior.ratingScore === stats.ratingScore;
    if (stats.repeatBuyerRate !== null && stats.repeatBuyerRate <= 1 &&
        stats.ratingScore !== null && stats.ratingScore <= 5) shops.set(shopId, corroborated ? prior : stats);
    return { ...(corroborated ? prior : stats), offerId: offer.id, offerUrl,
      supportsDropshipping: await detail.getByRole('button', { name: '代发下单', exact: true }).first().isVisible(),
      unitPrice: offer.price };
  }

  private createDoudianCopyVerifiers(
    input: { jobId: string; targetShopId: string; targetStatus: 'draft' | 'off_shelf' },
    options: { allowDisabledForReadOnly?: boolean } = {},
  ) {
    const targetCtx = this.resolveTargetShopContext(input.targetShopId, options);
    const doudian = targetCtx.doudian;
    const targetShopName = doudian.targetShopName;
    if (!targetShopName) throw new Error('请配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）');
    const verifyUrl = input.targetStatus === 'off_shelf' ? doudian.publishSourceUrl : doudian.draftUrl;
    const draftRows = doudian.draftRowSelector;
    const allProductsRows = doudian.publishedRowSelector;
    const draftIdAttribute = doudian.draftIdAttribute;
    const pageOpts = { stage: 'M5a_Draft' as const, cdpUrl: targetCtx.cdpUrl, shop: targetCtx.shop ?? undefined };
    const shopCheckOpts = options.allowDisabledForReadOnly ? { allowDisabledForReadOnly: true } : undefined;
    const verifyDrafts = (ids: string[]) => this.withPage(input.jobId, verifyUrl, async ({ page }) => {
      await this.checkErpLoginGate(page, verifyUrl, input.jobId, 'M5a_Draft', targetCtx.cdpUrl);
      await this.verifyMatchedShop(page, verifyUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5a_Draft' }, shopCheckOpts);
      const rows = page.locator(draftRows);
      if (ids.length) {
        await rows.first().waitFor({ timeout: 5_000 }).catch(() => undefined);
      }
      const present = ids.length ? await scanDoudianRowIds(page, rows, draftIdAttribute, ids) : new Set(await readRowIds(rows, draftIdAttribute));
      return ids.filter(id => present.has(id));
    }, pageOpts);
    const inspectProducts = (ids: string[]) => {
      if (!ids.length) return Promise.resolve([]);
      return this.withPage(input.jobId, doudian.entryUrl, async ({ page }) => {
        await this.checkErpLoginGate(page, doudian.entryUrl, input.jobId, 'M5a_Draft', targetCtx.cdpUrl);
        await this.verifyMatchedShop(page, doudian.entryUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5a_Draft' }, shopCheckOpts);
        const rows = page.locator(allProductsRows);
        await rows.first().waitFor({ timeout: 5_000 }).catch(() => undefined);
        const rowTexts = await scanDoudianRowTexts(page, rows, draftIdAttribute, ids);
        return ids.flatMap(id => {
          const text = rowTexts.get(id);
          return text === undefined ? [] : [{ productId: id, ...classifyDoudianAllProductsRow(text) }];
        });
      }, pageOpts);
    };
    return { targetCtx, doudian, targetShopName, pageOpts, shopCheckOpts, verifyDrafts, inspectProducts };
  }

  async draftMatchedOffers(input: {
    jobId: string; sourceIds: string[]; targetShopId: string; targetStatus?: 'draft' | 'off_shelf';
    beforeSave: (baseline?: string[], skipped?: OfferCopyReceipt[]) => void;
  }): Promise<OfferCopyReceipt[]> {
    if (!input.sourceIds.length || !input.sourceIds.every(is1688OfferId)) throw new Error('缺少有效的 1688 来源商品 ID');
    const targetStatus = input.targetStatus ?? 'draft';
    const { targetCtx, doudian, targetShopName, pageOpts, verifyDrafts } =
      this.createDoudianCopyVerifiers({ jobId: input.jobId, targetShopId: input.targetShopId, targetStatus });
    const entry = doudian.matchedCopyUrl;
    await verifyDrafts([]);
    return this.withPage(input.jobId, entry, async session => {
      await this.checkErpLoginGate(session.page, entry, input.jobId, 'M5a_Draft', targetCtx.cdpUrl);
      let submitted = false;
      try {
        const items = await copyCjdzOffers({ ...input, page: session.page,
          targetShopName, targetStatus,
          verifyShop: page => this.verifyMatchedShop(page, entry, input.targetShopId, { jobId: input.jobId, stage: 'M5a_Draft' }),
          beforeSave: (baseline, skipped) => { input.beforeSave(baseline, skipped); submitted = true; },
        });
        await this.record(input.jobId, 'erp_matched_draft', session.page, { target_shop_id: input.targetShopId, target_status: targetStatus, items });
        return items;
      } catch (error) {
        if (error instanceof CaptchaDetectedError) throw error;
        if (!submitted && !(error instanceof MatchedDraftPreSubmitConflictError)) {
          await this.checkCaptcha(session, input.jobId, 'M5a_Draft');
        }
        throw error;
      }
    }, pageOpts);
  }

  async checkMatchedOffersStatus(input: {
    baseline?: string[];
    jobId: string;
    targetShopId: string;
    targetStatus?: 'draft' | 'off_shelf';
    items: Array<{ sourceId: string; productId?: string }>;
  }): Promise<OfferCopyReceipt[]> {
    if (!input.items.length || !input.items.every(item => is1688OfferId(item.sourceId))) {
      throw new Error('缺少有效的 1688 来源商品 ID');
    }
    const targetStatus = input.targetStatus ?? 'draft';
    const { targetCtx, doudian, targetShopName, pageOpts, shopCheckOpts, verifyDrafts, inspectProducts } =
      this.createDoudianCopyVerifiers(
        { jobId: input.jobId, targetShopId: input.targetShopId, targetStatus },
        { allowDisabledForReadOnly: true },
      );
    const logUrl = new URL('/move/batchLog', doudian.matchedCopyUrl).href;
    return this.withPage(input.jobId, logUrl, async session => {
      await this.checkErpLoginGate(session.page, logUrl, input.jobId, 'M5a_Draft', targetCtx.cdpUrl);
      const receipts = await checkCjdzCopyStatus({
        baseline: input.baseline,
        includeUnverifiedFallback: Boolean(input.baseline),
        page: session.page,
        items: input.items,
        targetShopName,
        targetStatus,
        verifyShop: page => this.verifyMatchedShop(page, logUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5a_Draft' }, shopCheckOpts),
        verifyDrafts,
        inspectProducts,
      });
      await this.record(input.jobId, 'erp_matched_draft_check', session.page, {
        target_shop_id: input.targetShopId,
        target_status: targetStatus,
        items: receipts,
      });
      return receipts;
    }, pageOpts);
  }

  async draftTopProducts(input: { jobId: string; shopId: string; shopUrl: string; topN: number; beforeSave: (ids: string[]) => void; erp: Erp }): Promise<DraftShopResult> {
    const prefix = input.erp.toUpperCase();
    const entryUrl = input.erp === 'doudian' ? resolveDoudianConfig().entryUrl : requireEnv(`${prefix}_ENTRY_URL`);
    const shopInput = requireEnv(`${prefix}_SOURCE_SHOP_INPUT_SELECTOR`);
    const searchButton = requireEnv(`${prefix}_SOURCE_SEARCH_BUTTON_SELECTOR`);
    const sourceRows = requireEnv(`${prefix}_SOURCE_SALES_DESC_ROW_SELECTOR`);
    const sourceAttribute = requireEnv(`${prefix}_SOURCE_ID_ATTRIBUTE`);
    const sourceCheckbox = requireEnv(`${prefix}_SOURCE_CHECKBOX_SELECTOR`);
    const selectedCount = requireEnv(`${prefix}_SOURCE_SELECTED_COUNT_SELECTOR`);
    const saveDraft = requireEnv(`${prefix}_SAVE_DRAFT_BUTTON_SELECTOR`);
    const receiptReady = requireEnv(`${prefix}_DRAFT_RECEIPT_READY_SELECTOR`);
    const receiptSelector = requireEnv(`${prefix}_DRAFT_RECEIPT_ROW_SELECTOR`);
    const idAttribute = input.erp === 'doudian' ? resolveDoudianConfig().draftIdAttribute : requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    return this.withPage(input.jobId, entryUrl, async (session) => {
      const { page } = session;
      await this.checkErpLoginGate(page, entryUrl, input.jobId, 'M5a_Draft');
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
    }, { stage: 'M5a_Draft' });
  }

  async publishDraftBatch(input: PublishInput & { beforeSubmit(submittedIds?: string[]): void }): Promise<{ published_ids: string[] }> {
    const prefix = input.erp.toUpperCase();
    const targetCtx = input.erp === 'doudian' && (input.targetShopId || this.options.shopStore?.hasPersistedConfig())
      ? this.resolveTargetShopContext(input.targetShopId, { forPublish: true })
      : undefined;
    const doudian = input.erp === 'doudian' ? (targetCtx?.doudian ?? resolveDoudianConfig()) : undefined;
    const draftUrl = doudian?.publishSourceUrl ?? requireEnv(`${prefix}_DRAFT_URL`);
    const rowSelector = doudian?.draftRowSelector ?? requireEnv(`${prefix}_DRAFT_ROW_SELECTOR`);
    const idAttribute = doudian?.draftIdAttribute ?? requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    const checkboxSelector = doudian?.draftCheckboxSelector ?? requireEnv(`${prefix}_DRAFT_CHECKBOX_SELECTOR`);
    const selectedCountSelector = doudian?.selectedCountSelector ?? requireEnv(`${prefix}_SELECTED_COUNT_SELECTOR`);
    const publishSelector = doudian?.publishButtonSelector ?? requireEnv(`${prefix}_PUBLISH_BUTTON_SELECTOR`);

    await this.withPage(input.jobId, draftUrl, async (session) => {
      const { page } = session;
      const visionGateOnHappyPath = input.erp !== 'doudian';
      let submitted = false;
      const assertWritableBeforeClick = () => {
        if (input.erp === 'doudian' && (input.targetShopId || this.options.shopStore?.hasPersistedConfig())) {
          this.resolveTargetShopContext(input.targetShopId, { forPublish: true });
        }
      };
      const confirmDoudianDialog = async () => {
        if (input.erp !== 'doudian') return;
        const dialog = page.locator('.ecom-g-modal:visible, .auxo-modal:visible, [role="dialog"]:visible').first();
        let dialogVisible = false;
        try {
          await dialog.waitFor({ state: 'visible', timeout: 1500 });
          dialogVisible = true;
        } catch {
          // Some pages submit directly without a confirmation dialog.
        }
        if (dialogVisible) {
          const confirm = dialog.getByRole('button', { name: /^(?:确定|确认|确认上架|立即上架|上架)$/ });
          await confirm.waitFor({ state: 'visible', timeout: 1500 });
          await confirm.click({ timeout: 5000 });
          await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
        }
      };
      try {
        await this.checkErpLoginGate(page, draftUrl, input.jobId, 'M5b_Publish', targetCtx?.cdpUrl);
        await this.checkCaptcha(session, input.jobId, 'M5b_Publish', false, visionGateOnHappyPath);
        await this.verifyShop(page, prefix, draftUrl, targetCtx?.expectedPlatformTarget);
        if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5b_Publish' }, { forPublish: true });
        const rows = page.locator(rowSelector);
        await rows.first().waitFor({ timeout: 15_000 });
        let rowIds = await readRowIds(rows, idAttribute);
        const approved = new Set(input.draftIds);
        if (approved.size === 0 || approved.size !== input.draftIds.length) {
          throw new Error(`草稿列表缺少批次 ${input.batchId} 的已审批商品`);
        }
        const submitSelection = async (visible: string[], targets: string[]) => {
          await this.checkCaptcha(session, input.jobId, 'M5b_Publish', submitted, visionGateOnHappyPath);
          await selectExactRows(rows, visible, new Set(targets), idAttribute, checkboxSelector, page.locator(selectedCountSelector));
          await this.verifyShop(page, prefix, draftUrl, targetCtx?.expectedPlatformTarget);
          if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5b_Publish' }, { forPublish: true });
          assertWritableBeforeClick();
          input.beforeSubmit(targets);
          submitted = true;
          await page.locator(publishSelector).click({ timeout: 5000 });
          await confirmDoudianDialog();
        };
        const filter = doudian && await doudianProductFilter(page, input.draftIds);
        if (filter) {
          const locate = async (group: string[]) => {
            const visible = await queryDoudianProducts(page, filter.field, rows, idAttribute, group);
            if (visible.length !== group.length) throw new Error(`草稿列表缺少批次 ${input.batchId} 的已审批商品`);
            return visible;
          };
          for (const group of [...filter.groups].reverse()) rowIds = await locate(group);
          for (const group of filter.groups) {
            if (submitted) {
              await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
              await this.checkErpLoginGate(page, draftUrl, input.jobId, 'M5b_Publish', targetCtx?.cdpUrl);
              await this.verifyShop(page, prefix, draftUrl, targetCtx?.expectedPlatformTarget);
              if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5b_Publish' }, { forPublish: true });
              await rows.first().waitFor({ timeout: 15_000 });
              rowIds = await locate(group);
            }
            await submitSelection(rowIds, group);
          }
          await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true, false);
          return;
        }
        let allOnCurrentPage = input.draftIds.every((id) => rowIds.includes(id));
        if (!allOnCurrentPage && input.erp === 'doudian' && await hasEnabledDoudianNextPage(page)) {
          const expanded = await tryExpandDoudianPageSize(page, rows, idAttribute, rowIds);
          if (expanded !== rowIds) {
            rowIds = expanded;
            allOnCurrentPage = input.draftIds.every((id) => rowIds.includes(id));
          }
        }
        if (allOnCurrentPage) {
          await submitSelection(rowIds, input.draftIds);
          await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true, visionGateOnHappyPath);
          return;
        }
        if (input.erp !== 'doudian') {
          throw new Error(`草稿列表缺少批次 ${input.batchId} 的已审批商品`);
        }
        // Scan remaining pages read-only to confirm all approved IDs exist before mutating.
        const presentAcrossPages = new Set(rowIds);
        let scanIds = rowIds;
        for (let pageNo = 1; pageNo < MAX_ERP_LIST_PAGES && input.draftIds.some(id => !presentAcrossPages.has(id)); pageNo += 1) {
          const nextIds = await advanceDoudianNextPage(page, rows, idAttribute, scanIds);
          if (!nextIds) break;
          scanIds = nextIds;
          for (const id of scanIds) presentAcrossPages.add(id);
        }
        if (input.draftIds.some(id => !presentAcrossPages.has(id))) {
          throw new Error(`草稿列表缺少批次 ${input.batchId} 的已审批商品`);
        }
        const remaining = new Set(input.draftIds);
        for (let round = 0; round < MAX_ERP_LIST_PAGES && remaining.size > 0; round += 1) {
          await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
          await this.verifyShop(page, prefix, draftUrl, targetCtx?.expectedPlatformTarget);
          if (input.targetShopId) await this.verifyMatchedShop(page, draftUrl, input.targetShopId, { jobId: input.jobId, stage: 'M5b_Publish' }, { forPublish: true });
          await rows.first().waitFor({ timeout: 15_000 });
          let pageIds = await tryExpandDoudianPageSize(page, rows, idAttribute, await readRowIds(rows, idAttribute));
          let matchedOnPage = pageIds.filter(id => remaining.has(id));
          for (let pageNo = 1; pageNo < MAX_ERP_LIST_PAGES && matchedOnPage.length === 0; pageNo += 1) {
            const nextIds = await advanceDoudianNextPage(page, rows, idAttribute, pageIds);
            if (!nextIds) break;
            pageIds = nextIds;
            matchedOnPage = pageIds.filter(id => remaining.has(id));
          }
          if (matchedOnPage.length === 0) break;
          await submitSelection(pageIds, matchedOnPage);
          for (const id of matchedOnPage) remaining.delete(id);
        }
        await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true, false);
      } catch (error) {
        if (!(error instanceof CaptchaDetectedError) && !visionGateOnHappyPath && typeof page.url === 'function') {
          await this.checkCaptcha(session, input.jobId, 'M5b_Publish', submitted, true).catch(gateErr => {
            if (gateErr instanceof CaptchaDetectedError) throw gateErr;
          });
        }
        throw error;
      }
    }, { stage: 'M5b_Publish', cdpUrl: targetCtx?.cdpUrl, shop: targetCtx?.shop ?? undefined });
    return { published_ids: await this.verifyPublished(input) };
  }

  async verifyPublished(input: PublishInput): Promise<string[]> {
    const prefix = input.erp.toUpperCase();
    const targetCtx = input.erp === 'doudian' && (input.targetShopId || this.options.shopStore?.hasPersistedConfig())
      ? this.resolveTargetShopContext(input.targetShopId, { allowDisabledForReadOnly: true })
      : undefined;
    const doudian = input.erp === 'doudian' ? (targetCtx?.doudian ?? resolveDoudianConfig()) : undefined;
    const url = doudian?.publishedUrl ?? requireEnv(`${prefix}_PUBLISHED_URL`);
    const rowSelector = doudian?.publishedRowSelector ?? requireEnv(`${prefix}_PUBLISHED_ROW_SELECTOR`);
    const idAttribute = doudian?.draftIdAttribute ?? requireEnv(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    return this.withPage(input.jobId, url, async (session) => {
      const { page } = session;
      const rows = page.locator(rowSelector);
      let verified: string[] = [];
      const retryDelaysMs = [4_000, 6_000, 8_000];
      for (let attempt = 0; attempt <= (typeof page.reload === 'function' ? retryDelaysMs.length : 0); attempt += 1) {
        if (attempt > 0) {
          await new Promise(resolve => setTimeout(resolve, retryDelaysMs[attempt - 1]!));
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        }
        await this.verifyShop(page, prefix, url, targetCtx?.expectedPlatformTarget);
        if (input.targetShopId) await this.verifyMatchedShop(page, url, input.targetShopId, { jobId: input.jobId, stage: 'M5b_Publish' }, { allowDisabledForReadOnly: true });
        if (typeof rows.first === 'function') {
          await rows.first().waitFor({ timeout: attempt === 0 ? 15_000 : 8_000 }).catch(() => undefined);
        }
        try {
          const ids = input.erp === 'doudian'
            ? await scanDoudianRowIds(page, rows, idAttribute, input.draftIds)
            : new Set(await readRowIds(rows, idAttribute));
          verified = input.draftIds.filter(id => ids.has(id));
        } catch (error) {
          if (attempt === 0) await this.checkCaptcha(session, input.jobId, 'M5b_Publish', true);
          throw error;
        }
        if (verified.length === input.draftIds.length) break;
      }
      await this.record(input.jobId, 'erp_published', page, { batch_id: input.batchId, approved_ids: input.draftIds, verified_ids: verified });
      return verified;
    }, { stage: 'M5b_Publish', cdpUrl: targetCtx?.cdpUrl, shop: targetCtx?.shop ?? undefined });
  }
}
