import type { Page, Route } from 'playwright';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AdaptiveConcurrencyController } from '../../src/adapters/adaptive-throttle.js';
import { build1688SameOfferUrl, MidsceneWebAdapter, parse1688ImageIdList } from '../../src/adapters/midscene-web-adapter.js';
import { selectBest1688Supplier, type Alibaba1688ShopCandidate } from '../../src/domain/sourcing-1688.js';
import { CaptchaDetectedError } from '../../src/runner/stage-adapters.js';
import { sourcingMetrics, type SourcingMetrics } from '../../src/runner/stage-metrics.js';
import { readItemEvidence, writeItemEvidence } from '../../src/store/item-evidence.js';
import sharp from 'sharp';
import { computeImageDHash } from '../../src/adapters/sourcing-image-prep.js';

const ids = ['123456', '123457', '123458'];
const offers = ids.map((id, index) => ({ id, price: 15 - index }));
const shop = { name: '同一家店', url: 'https://supplier.1688.com' };

function setup(issue?: '429' | 'challenge') {
  vi.stubEnv('SOURCING_1688_DETAIL_CONCURRENCY', '2');
  vi.stubEnv('SOURCING_1688_DETAIL_DELAY_MS', '0');
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    read1688Offers(session: { page: Page; challengePage?: Page },
      input: { jobId: string; itemId: string; metrics: SourcingMetrics }, offers: { id: string; price: number }[]):
      Promise<Alibaba1688ShopCandidate[]>;
    checkCaptcha(session: { page: Page }): Promise<void>;
    recordSourcing(): Promise<void>;
    detailThrottle: AdaptiveConcurrencyController;
  };
  vi.spyOn(internals, 'recordSourcing').mockResolvedValue(undefined);
  vi.spyOn(internals, 'checkCaptcha').mockImplementation(async ({ page }) => {
    if (page.url().includes('/_____tmd_____/')) {
      throw new CaptchaDetectedError('M3_Sourcing', '/manual.png', 'security check');
    }
  });
  const visits: string[] = [];
  const routes: Array<(route: Route) => Promise<void>> = [];
  function detail() {
    let url = 'about:blank';
    return {
      url: () => url, isClosed: () => false, waitForLoadState: vi.fn().mockResolvedValue(undefined),
      route: (_pattern: string, handler: (route: Route) => Promise<void>) => { routes.push(handler); },
      bringToFront: vi.fn().mockResolvedValue(undefined),
      goto: async (next: string) => {
        url = next;
        visits.push(next);
        if (issue === 'challenge' && next.includes(ids[0])) url = 'https://detail.1688.com/_____tmd_____/verify';
        return { status: () => issue === '429' && next.includes(ids[0]) ? 429 : 200, headers: () => ({}) };
      },
      locator: (selector: string) => ({
        first: () => selector.includes('company') ? { waitFor: vi.fn(), evaluate: () => shop }
          : { innerText: async () => '店铺回头率 70% 店铺服务分 4.9 分' },
      }),
      getByRole: () => ({ first: () => ({ isVisible: async () => !url.includes(ids[1]) }) }),
    };
  }
  const page = { context: () => ({ newPage: async () => detail() }) } as unknown as Page;
  const metrics = sourcingMetrics();
  const read = (jobId: string, rows = offers, session = { page }) =>
    internals.read1688Offers(session, { jobId, itemId: 'test', metrics }, rows);
  return { web, internals, page, visits, metrics, read, routes };
}

afterEach(() => vi.unstubAllEnvs());

it('parses the 1688 batch image list and builds a direct same-offer URL', () => {
  expect(parse1688ImageIdList('https://air.1688.com/kapp/1688-search/pc-image-search/?imageIdList=a%2C%20b%2C%2Cc')).toEqual(['a', 'b', 'c']);
  expect(parse1688ImageIdList('https://air.1688.com/?imageId=one')).toEqual(['one']);
  expect(parse1688ImageIdList('https://air.1688.com/')).toEqual([]);
  expect(build1688SameOfferUrl('a/b')).toBe('https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&imageId=a%2Fb&sortType=normal&scoreSortFilter=sameOffer');
});

it('writes and reads JPEG evidence manifests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'item-evidence-jpeg-'));
  try {
    await writeItemEvidence(root, 'job_1', 'item_1', { kind: '1688', candidates: [] }, [
      { image: Buffer.from('jpeg evidence'), label: '1688 图搜结果', ext: 'jpg' },
    ]);
    const data = await readItemEvidence(root, 'job_1', 'item_1', '1688');
    expect(data?.images[0].file).toMatch(/\.jpg$/);
    expect(await readdir(path.join(root, 'job_1'))).toContain(data!.images[0].file);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('returns cloned candidates from the in-job visual hash cache without browser work', async () => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  const root = await mkdtemp(path.join(os.tmpdir(), 'sourcing-visual-cache-'));
  try {
    const web = new MidsceneWebAdapter(root);
    const cached = [{ shopName: 'cached', shopUrl: 'https://supplier.1688.com', supportsDropshipping: true,
      repeatBuyerRate: 0.5, ratingScore: 4.8, offerId: '123456', unitPrice: 10 }];
    const internals = web as unknown as { sourcingCaches: Map<string, { offers: Map<string, unknown>; shops: Map<string, unknown>; visualHashes: Map<string, Alibaba1688ShopCandidate[]> }> };
    const source = path.join(root, 'image.png');
    await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toFile(source);
    const hash = await computeImageDHash(source);
    internals.sourcingCaches.set('visual-job', { offers: new Map(), shops: new Map(), visualHashes: new Map([[hash, cached]]) });
    const metrics = sourcingMetrics();
    const browserWork = vi.spyOn(web as unknown as { withPage: (...args: unknown[]) => unknown }, 'withPage');
    const result = await web.search1688ByImage({ jobId: 'visual-job', itemId: 'item_1', localImagePath: source, metrics });
    expect(result).toEqual(cached);
    expect(result).not.toBe(cached);
    expect(metrics.visual_dedup_hits).toBe(1);
    expect(metrics.cache_hits).toBe(1);
    expect(browserWork).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});

function batchBrowserFixture(imageIds: string[], multiple = true, uploadedCount = imageIds.length, dataDir?: string) {
  let resultUrl = `https://air.1688.com/kapp/1688-search/pc-image-search/?imageIdList=${imageIds.join(',')}`;
  const uploaded: string[] = [];
  const closedResults = vi.fn();
  const resultPage = {
    goto: vi.fn(async (url: string) => { resultUrl = url; }),
    url: () => resultUrl,
    waitForURL: vi.fn(async () => undefined),
    close: closedResults,
  } as unknown as Page;
  const searchButton = { click: vi.fn().mockResolvedValue(undefined) };
  const panel = { first: () => panel, innerText: vi.fn().mockResolvedValue(`已上传 ${uploadedCount} 张图`), getByRole: vi.fn().mockReturnValue(searchButton) };
  const homepage = {
    goto: vi.fn().mockResolvedValue(undefined),
    url: () => 'https://www.1688.com/',
    context: () => ({ cookies: async () => [{ name: '__cn_logon__', value: 'true', domain: '.1688.com' }] }),
    locator: vi.fn((selector: string) => selector.includes('input[type=file]') ? {
      getAttribute: async () => multiple ? '' : null,
      setInputFiles: async (files: string[]) => uploaded.push(...files),
    } : { filter: () => panel }),
    waitForEvent: vi.fn(async () => resultPage),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const context = { newPage: async () => homepage };
  const web = new MidsceneWebAdapter(dataDir);
  const internals = web as unknown as { browserContext: () => Promise<unknown>; search1688FromHomepage: (...args: unknown[]) => Promise<Alibaba1688ShopCandidate[]>; checkCaptcha: (...args: unknown[]) => Promise<void> };
  vi.spyOn(internals, 'browserContext').mockResolvedValue(context);
  vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
  return { web, internals, resultPage, homepage, uploaded, closedResults, panel, searchButton };
}

it('uploads six prepared images once and reuses the same result tab for direct same-offer searches', async () => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  vi.stubEnv('SOURCING_1688_BATCH_SIZE', '6');
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const fixture = batchBrowserFixture(ids);
  const candidate = { shopName: '工厂', shopUrl: 'https://supplier.1688.com', supportsDropshipping: true, repeatBuyerRate: 0.5, ratingScore: 4.8 };
  vi.spyOn(fixture.internals, 'search1688FromHomepage').mockResolvedValue([candidate]);
  const results = new Map<string, Alibaba1688ShopCandidate[]>();
  const metrics = sourcingMetrics();
  const result = await fixture.web.search1688ByImagesBatch!({
    jobId: 'batch-job', items: ids.map((_, index) => ({ itemId: `item_${index}`, localImagePath: `/mock/${index}.png` })), metrics,
    onItemResult: (itemId, candidates) => { results.set(itemId, candidates); },
  });
  expect(fixture.uploaded).toHaveLength(6);
  expect(fixture.searchButton.click).toHaveBeenCalledOnce();
  expect(result).toHaveLength(6);
  expect(results).toHaveLength(6);
  expect(metrics.batch_uploads).toBe(1);
  expect(fixture.internals.checkCaptcha).toHaveBeenCalledTimes(2);
  expect(fixture.internals.checkCaptcha).toHaveBeenNthCalledWith(1, { page: fixture.homepage }, 'batch-job', 'M3_Sourcing', false, false);
  expect(fixture.internals.checkCaptcha).toHaveBeenNthCalledWith(2, { page: fixture.resultPage }, 'batch-job', 'M3_Sourcing', false, false);
  expect(fixture.resultPage.goto).toHaveBeenCalledTimes(6);
  expect(fixture.resultPage.goto).toHaveBeenNthCalledWith(1, build1688SameOfferUrl('a'), expect.anything());
  expect(fixture.closedResults).toHaveBeenCalledOnce();
});

it.each([
  ['imageIdList mismatch', ['only-one'], true],
  ['multiple missing', ['a', 'b'], false],
] as const)('falls back to per-image search when batch upload cannot be confirmed (%s)', async (_reason, ids, multiple) => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  const fixture = batchBrowserFixture([...ids], multiple, 2);
  const sequential = vi.spyOn(fixture.web, 'search1688ByImage').mockResolvedValue([]);
  const items = [0, 1].map(index => ({ itemId: `fallback_${index}`, localImagePath: `/mock/fallback_${index}.png` }));
  await fixture.web.search1688ByImagesBatch!({ jobId: 'fallback-job', items });
  expect(sequential).toHaveBeenCalledTimes(2);
});

it('emits in-batch visual aliases with evidence and metrics after sequential fallback', async () => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  const root = await mkdtemp(path.join(os.tmpdir(), 'sourcing-alias-fallback-'));
  try {
    const fixture = batchBrowserFixture(['unused'], false, 2, root);
    const ascending = Buffer.alloc(64 * 32 * 3);
    const descending = Buffer.alloc(64 * 32 * 3);
    for (let y = 0; y < 32; y += 1) for (let x = 0; x < 64; x += 1) {
      const value = x * 4;
      ascending.fill(value, (y * 64 + x) * 3, (y * 64 + x + 1) * 3);
      descending.fill(255 - value, (y * 64 + x) * 3, (y * 64 + x + 1) * 3);
    }
    const a = path.join(root, 'a.png');
    const c = path.join(root, 'c.png');
    await sharp(ascending, { raw: { width: 64, height: 32, channels: 3 } }).png().toFile(a);
    await sharp(descending, { raw: { width: 64, height: 32, channels: 3 } }).png().toFile(c);
    const sequential = vi.spyOn(fixture.web, 'search1688ByImage').mockResolvedValue([]);
    const metrics = sourcingMetrics();
    const itemResults: string[] = [];
    const result = await fixture.web.search1688ByImagesBatch!({
      jobId: 'alias-job',
      items: [{ itemId: 'item_a', localImagePath: a }, { itemId: 'item_b', localImagePath: a }, { itemId: 'item_c', localImagePath: c }],
      metrics, onItemResult: itemId => { itemResults.push(itemId); },
    });
    expect(sequential).toHaveBeenCalledTimes(2);
    expect(itemResults).toEqual(['item_a', 'item_b', 'item_c']);
    expect(result.has('item_b')).toBe(true);
    expect(metrics.visual_dedup_hits).toBe(1);
    expect(metrics.cache_hits).toBe(1);
    expect(await readItemEvidence(root, 'alias-job', 'item_b', '1688')).toMatchObject({ kind: '1688', candidates: [], images: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('switches to an alternate subject crop when strict same-offer has no cards', async () => {
  vi.stubEnv('SOURCING_1688_READ_DETAIL', 'true');
  const web = new MidsceneWebAdapter();
  const metrics = sourcingMetrics();
  let clicked = false;
  const strict = { getAttribute: vi.fn().mockResolvedValue('true'), click: vi.fn().mockResolvedValue(undefined),
    waitFor: vi.fn().mockResolvedValue(undefined) };
  const end = { first: () => end };
  const cards = {
    first: () => ({ or: () => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) }) }),
    evaluateAll: vi.fn(async () => clicked ? [{ id: '123456', price: 19 }] : []),
  };
  const boxes = { count: vi.fn().mockResolvedValue(2), nth: (index: number) => ({ click: vi.fn(async () => { if (index === 1) clicked = true; }) }) };
  const page = {
    url: () => 'https://air.1688.com/kapp/1688-search/pc-image-search/?scoreSortFilter=sameOffer',
    waitForURL: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn((selector: string) => selector.includes('cropRegion') ? boxes : cards),
    getByRole: vi.fn((role: string, options: { name?: string } = {}) => options.name === '严格同款' ? strict : end),
    getByText: vi.fn(() => end),
  } as unknown as Page;
  const internals = web as unknown as {
    checkCaptcha: (...args: unknown[]) => Promise<void>;
    read1688Offers: (...args: unknown[]) => Promise<Alibaba1688ShopCandidate[]>;
    search1688FromHomepage: (...args: unknown[]) => Promise<Alibaba1688ShopCandidate[]>;
  };
  vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
  const read = vi.spyOn(internals, 'read1688Offers').mockResolvedValue([]);
  await internals.search1688FromHomepage({ page, imageSearchSubmitted: true }, {
    jobId: 'subject-recovery', itemId: 'item_1', localImagePath: '/item.png', metrics,
  });
  expect(clicked).toBe(true);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ page }), expect.objectContaining({ itemId: 'item_1' }), [{ id: '123456', price: 19 }]);
  expect(metrics.subject_switch_recoveries).toBe(1);
});

it('reuses offer detail by job, uses the current card price and keeps dropshipping at offer scope', async () => {
  const { read, visits, metrics, web } = setup();
  const initial = await read('a');
  expect(initial.map(candidate => candidate.supportsDropshipping)).toEqual([true, false, true]);
  const repriced = offers.map((offer, index) => ({ ...offer, price: 10 + index }));
  const cached = await read('a', repriced);
  expect(metrics.cache_hits).toBe(3);
  expect(visits).toHaveLength(3);
  const fresh = await read('b', repriced);
  expect(visits).toHaveLength(6);
  expect(cached).toEqual(fresh);
  expect(selectBest1688Supplier(cached, { requireDropshipping: true }))
    .toEqual(selectBest1688Supplier(fresh, { requireDropshipping: true }));
  expect(selectBest1688Supplier(cached)?.offerId).toBe(ids[0]);
  web.clearSourcingCache('a');
  await read('a');
  expect(visits).toHaveLength(9);
});

it.each(['429', 'challenge'] as const)('drops to one lane and suspends new detail visits on %s', async issue => {
  const { page, read, visits, metrics, internals } = setup(issue);
  const session: { page: Page; challengePage?: Page } = { page };
  await expect(read('a', offers, session)).rejects.toBeInstanceOf(CaptchaDetectedError);
  expect(internals.detailThrottle.concurrency).toBe(1);
  expect(session.challengePage?.url()).toContain(issue === '429' ? ids[0] : '/_____tmd_____/');
  expect(metrics.throttle_events).toBe(1);
  expect(visits.every(url => !url.includes(ids[2]))).toBe(true);
});

it('blocks detail images, media and fonts while preserving stylesheets and challenge resources', async () => {
  const ordinary = setup();
  const challenged = setup('challenge');
  await ordinary.read('a');
  await expect(challenged.read('a')).rejects.toBeInstanceOf(CaptchaDetectedError);
  for (const resourceType of ['image', 'media', 'font']) {
    const route = {
      request: () => ({ url: () => 'https://detail.1688.com/asset', resourceType: () => resourceType }),
      abort: vi.fn(), continue: vi.fn(),
    };
    await ordinary.routes[0](route as unknown as Route);
    expect(route.abort).toHaveBeenCalledOnce();
  }
  const stylesheetRoute = {
    request: () => ({ url: () => 'https://detail.1688.com/styles.css', resourceType: () => 'stylesheet' }),
    abort: vi.fn(), continue: vi.fn(),
  };
  await ordinary.routes[0](stylesheetRoute as unknown as Route);
  expect(stylesheetRoute.abort).not.toHaveBeenCalled();
  expect(stylesheetRoute.continue).toHaveBeenCalledOnce();
  const challengedRoute = {
    request: () => ({ url: () => 'https://detail.1688.com/asset', resourceType: () => 'image' }),
    abort: vi.fn(), continue: vi.fn(),
  };
  await challenged.routes[0](challengedRoute as unknown as Route);
  expect(challengedRoute.continue).toHaveBeenCalledOnce();
});

it('detects same-URL inline CAPTCHA before shop timeout, restores assets and focuses the challenge', async () => {
  vi.stubEnv('SOURCING_1688_DETAIL_CONCURRENCY', '1');
  vi.stubEnv('SOURCING_1688_DETAIL_DELAY_MS', '0');
  const web = new MidsceneWebAdapter();
  const routes: Array<(route: Route) => Promise<void> | void> = [];
  let url = 'about:blank';
  const detail = {
    url: () => url, isClosed: () => false,
    route: vi.fn((_pattern: string, handler: (route: Route) => Promise<void> | void) => { routes.push(handler); }),
    unroute: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn(async (next: string) => { url = next; return { status: () => 200, headers: () => ({}) }; }),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async () => url === 'about:blank'
      ? ({ title: '', bodyText: '', hasPunishFrame: false })
      : ({ title: 'CAPTCHA Verification', bodyText: 'Please drag the slider to verify', hasPunishFrame: false })),
    reload: vi.fn().mockResolvedValue(undefined),
    bringToFront: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn(() => ({ first: () => ({ waitFor: vi.fn().mockRejectedValue(new Error('shop selector timeout')) }) })),
  } as unknown as Page;
  const page = { context: () => ({ newPage: async () => detail }) } as unknown as Page;
  const internals = web as unknown as {
    read1688Offers(session: { page: Page }, input: { jobId: string; itemId: string; metrics: SourcingMetrics }, offers: { id: string; price: number }[]): Promise<unknown>;
    recordSourcing(): Promise<void>;
  };
  vi.spyOn(internals, 'recordSourcing').mockResolvedValue(undefined);
  await expect(internals.read1688Offers({ page }, { jobId: 'inline-captcha', itemId: 'item', metrics: sourcingMetrics() }, [offers[0]]))
    .rejects.toMatchObject({ stage: 'M3_Sourcing', reason: 'security_verification', message: '1688 以图搜款触发安全验证，请在任务 Chrome 完成验证后点击继续执行。' });
  expect(detail.locator).not.toHaveBeenCalled();
  expect(detail.unroute).toHaveBeenCalledWith('https://detail.1688.com/**', routes[0]);
  expect(detail.reload).toHaveBeenCalledOnce();
  expect(detail.bringToFront).toHaveBeenCalled();
});

it('recovers capacity additively after backoff and blocks queued work when throttled', async () => {
  const throttle = new AdaptiveConcurrencyController(2);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = [throttle.run(() => gate), throttle.run(() => gate)];
  const next = vi.fn(async () => undefined);
  const queued = throttle.run(next);
  const error = new Error('rate limit');
  expect(throttle.throttle(error, 0)).toBe(true);
  expect(throttle.throttle(error, 0)).toBe(false);
  await expect(queued).rejects.toThrow('rate limit');
  expect(next).not.toHaveBeenCalled();
  release();
  await Promise.all(active);
  throttle.resume();
  for (let index = 0; index < 3; index += 1) await throttle.run(next);
  expect(throttle.concurrency).toBe(1);
  await throttle.run(next);
  expect(throttle.concurrency).toBe(2);
});

it('pauses 1688 image upload before setInputFiles when its login cookies are missing', async () => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  const web = new MidsceneWebAdapter();
  const setInputFiles = vi.fn();
  const page = {
    url: () => 'https://www.1688.com/',
    context: () => ({ cookies: async () => [] }),
    locator: () => ({ setInputFiles }),
    screenshot: vi.fn().mockResolvedValue(undefined),
    bringToFront: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const internals = web as unknown as {
    search1688FromHomepage(session: { page: Page }, input: { jobId: string; localImagePath: string }): Promise<unknown>;
  };
  await expect(internals.search1688FromHomepage({ page }, { jobId: 'login-required', localImagePath: '/item.png' }))
    .rejects.toMatchObject({ stage: 'M3_Sourcing', reason: 'login_required' });
  expect(setInputFiles).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it('pauses the matched-offer draft preflight on an ERP login redirect', async () => {
  vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://fxg.jinritemai.com/ffa/g/list');
  vi.stubEnv('DOUDIAN_DRAFT_ROW_SELECTOR', '.row');
  vi.stubEnv('DOUDIAN_DRAFT_ID_ATTRIBUTE', 'data-id');
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '验收店铺');
  const web = new MidsceneWebAdapter();
  const page = {
    url: () => 'https://sso.jinritemai.com/login',
    screenshot: vi.fn().mockResolvedValue(undefined),
    bringToFront: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const internals = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
  };
  vi.spyOn(internals, 'withPage').mockImplementation(async (_jobId, _url, run) => run({ page }));
  await expect(web.draftMatchedOffers({ jobId: 'draft-login', sourceIds: ['123456'], targetShopId: 'shop', beforeSave: () => undefined }))
    .rejects.toMatchObject({ stage: 'M5a_Draft', reason: 'login_required' });
  vi.unstubAllEnvs();
});

it('pauses matched-offer drafting when the CJDZ page silently clears its session', async () => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', 'shop');
  vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://dywebs.cjdz.com/move/batch');
  const web = new MidsceneWebAdapter();
  const logout = { userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: '' } }), headerRightHidden: true, shopNameVisible: false };
  const page = {
    url: () => 'https://dywebs.cjdz.com/move/batch',
    evaluate: vi.fn().mockResolvedValue(logout),
    screenshot: vi.fn().mockResolvedValue(undefined), bringToFront: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const internals = web as unknown as { withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown> };
  vi.spyOn(internals, 'withPage').mockImplementation(async (_jobId, _url, run) => run({ page }));
  const draft = web.draftMatchedOffers({ jobId: 'silent-login', sourceIds: ['123456'], targetShopId: 'shop', beforeSave: () => undefined });
  await expect(draft).rejects.toBeInstanceOf(CaptchaDetectedError);
  await expect(draft).rejects.toMatchObject({ stage: 'M5a_Draft', reason: 'login_required', message: expect.stringContaining('超级店长搬家登录已过期') });
});

it('checks for a delayed CJDZ logout after the matched-shop locator times out', async () => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', 'shop');
  vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://dywebs.cjdz.com/move/batch');
  const web = new MidsceneWebAdapter();
  const logout = { userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: '' } }), headerRightHidden: true, shopNameVisible: false };
  const valid = { userInfoRaw: JSON.stringify({ userInfo: { sid: 'sid', loginName: 'user', shopId: 'shop' } }), headerRightHidden: false, shopNameVisible: true };
  const page = {
    url: () => 'https://dywebs.cjdz.com/move/batch', evaluate: vi.fn().mockResolvedValueOnce(valid).mockResolvedValueOnce(logout),
    locator: () => ({ waitFor: vi.fn().mockRejectedValue(new Error('locator.waitFor timeout')) }),
    screenshot: vi.fn().mockResolvedValue(undefined), bringToFront: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const internals = web as unknown as { withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown> };
  vi.spyOn(internals, 'withPage').mockImplementation(async (_jobId, _url, run) => run({ page }));
  const draft = web.draftMatchedOffers({ jobId: 'delayed-login', sourceIds: ['123456'], targetShopId: 'shop', beforeSave: () => undefined });
  await expect(draft).rejects.toBeInstanceOf(CaptchaDetectedError);
  await expect(draft).rejects.toMatchObject({ stage: 'M5a_Draft', reason: 'login_required', message: expect.stringContaining('超级店长搬家登录已过期') });
});

it('keeps the target-shop mismatch error when the shop selector is visible', async () => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', 'shop');
  vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://dywebs.cjdz.com/move/batch');
  const web = new MidsceneWebAdapter();
  const page = {
    url: () => 'https://dywebs.cjdz.com/move/batch',
    evaluate: vi.fn().mockResolvedValue({ userInfoRaw: JSON.stringify({ userInfo: { sid: 'sid', loginName: 'user', shopId: 'shop' } }), headerRightHidden: false, shopNameVisible: true }),
    locator: () => ({ waitFor: vi.fn().mockResolvedValue(undefined), innerText: vi.fn().mockResolvedValue('another-shop') }),
    screenshot: vi.fn().mockResolvedValue(undefined), bringToFront: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const internals = web as unknown as { withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown> };
  vi.spyOn(internals, 'withPage').mockImplementation(async (_jobId, _url, run) => run({ page }));
  await expect(web.draftMatchedOffers({ jobId: 'wrong-shop', sourceIds: ['123456'], targetShopId: 'shop', beforeSave: () => undefined }))
    .rejects.toThrow('当前 ERP 店铺与预期目标店铺不一致');
});

it('treats 1688 strict-match empty page (空空如也) as zero candidates without timing out', async () => {
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    search1688FromHomepage(session: { page: Page; imageSearchSubmitted?: boolean }, input: { jobId: string; itemId: string; localImagePath: string }): Promise<unknown>;
    read1688Offers: (...args: unknown[]) => Promise<unknown>;
  };
  const readOffers = vi.spyOn(internals, 'read1688Offers').mockResolvedValue([]);
  let matchedEmptyPattern: RegExp | undefined;
  const emptyLocator = { first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) };
  const page = {
    url: () => 'https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&scoreSortFilter=sameOffer',
    waitForURL: vi.fn().mockResolvedValue(undefined),
    getByRole: vi.fn().mockReturnValue({
      getAttribute: vi.fn().mockResolvedValue('true'),
      waitFor: vi.fn().mockResolvedValue(undefined),
    }),
    locator: vi.fn().mockReturnValue({
      first: () => ({ or: () => emptyLocator }),
      evaluateAll: vi.fn().mockResolvedValue([]),
    }),
    getByText: vi.fn((pattern: RegExp) => {
      matchedEmptyPattern = pattern;
      return emptyLocator;
    }),
  } as unknown as Page;
  await expect(internals.search1688FromHomepage(
    { page, imageSearchSubmitted: true },
    { jobId: 'empty-strict', itemId: 'item_1', localImagePath: '/item.png' },
  )).resolves.toEqual([]);
  expect(matchedEmptyPattern?.test('哎呦喂，这里空空如也～')).toBe(true);
  expect(matchedEmptyPattern?.test('已经到底了')).toBe(false);
  expect(readOffers).toHaveBeenCalledWith(expect.anything(), expect.anything(), []);
});

function searchResultsPage(evaluate?: (ids: string[]) => Promise<unknown[]>, visibleOffers = [{ id: '123456', price: 19 }]) {
  const cardRows = {
    first: () => ({ or: () => ({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) }) }),
    evaluateAll: vi.fn().mockResolvedValue(visibleOffers),
  };
  const page = {
    url: () => 'https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&scoreSortFilter=sameOffer',
    waitForURL: vi.fn().mockResolvedValue(undefined),
    getByRole: vi.fn().mockReturnValue({
      getAttribute: vi.fn().mockResolvedValue('true'),
      waitFor: vi.fn().mockResolvedValue(undefined),
    }),
    locator: vi.fn().mockReturnValue(cardRows),
    getByText: vi.fn().mockReturnValue({ first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }) }),
    ...(evaluate ? { evaluate: vi.fn((_callback: unknown, ids: string[]) => evaluate(ids)) } : {}),
    screenshot: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  return page;
}

it('resolves search candidates from window.offerList and records evidence without detail reads', async () => {
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    search1688FromHomepage(session: { page: Page; imageSearchSubmitted?: boolean }, input: { jobId: string; itemId: string; localImagePath: string }): Promise<Alibaba1688ShopCandidate[]>;
    read1688Offers: (...args: unknown[]) => Promise<unknown>;
    recordSourcing: (...args: unknown[]) => Promise<void>;
    checkCaptcha(session: { page: Page }): Promise<void>;
  };
  const readOffers = vi.spyOn(internals, 'read1688Offers').mockResolvedValue([]);
  const record = vi.spyOn(internals, 'recordSourcing').mockResolvedValue(undefined);
  vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
  const raw = { offerId: '123456', shopAddition: { text: '供应商', shopLinkUrl: 'https://supplier.1688.com', tradeService: { compositeNewScore: '4.5' } },
    offerRepurchaseRate: '60%', priceInfo: { price: '20' }, tags: ['一件代发'] };
  const page = searchResultsPage(async ids => ids.includes('123456') ? [raw] : []);
  const candidates = await internals.search1688FromHomepage({ page, imageSearchSubmitted: true },
    { jobId: 'list-fast-path', itemId: 'item_1', localImagePath: '/item.png' });
  expect(candidates).toMatchObject([{ offerId: '123456', shopName: '供应商', supportsDropshipping: true, unitPrice: 20 }]);
  expect(readOffers).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledWith(expect.anything(), page, candidates);
});

it('reads only unresolved window.offerList offers and merges results in DOM order', async () => {
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    search1688FromHomepage(session: { page: Page; imageSearchSubmitted?: boolean; detailResults?: Map<string, Alibaba1688ShopCandidate | null> }, input: { jobId: string; itemId: string; localImagePath: string; metrics: SourcingMetrics }): Promise<Alibaba1688ShopCandidate[]>;
    read1688Offers: (...args: unknown[]) => Promise<unknown>;
    recordSourcing: (...args: unknown[]) => Promise<void>;
    checkCaptcha(session: { page: Page }): Promise<void>;
  };
  vi.spyOn(internals, 'recordSourcing').mockResolvedValue(undefined);
  vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
  const first = { offerId: ids[0], shopAddition: { text: '列表一', shopLinkUrl: 'https://one.1688.com' }, tags: ['一件代发'] };
  const malformed = { offerId: ids[1], shopAddition: { text: '无效', shopLinkUrl: 'https://www.1688.com' } };
  const third = { offerId: ids[2], shopAddition: { text: '列表三', shopLinkUrl: 'https://three.1688.com' }, tags: ['一件代发'] };
  const page = searchResultsPage(async () => [first, malformed, third], offers);
  const metrics = sourcingMetrics();
  let session: { page: Page; imageSearchSubmitted?: boolean; detailResults?: Map<string, Alibaba1688ShopCandidate | null> } = { page, imageSearchSubmitted: true };
  const read = vi.spyOn(internals, 'read1688Offers').mockImplementation(async (passedSession, _input, missing) => {
    expect(missing).toEqual([{ id: ids[1], price: 14 }]);
    session.detailResults = new Map([[ids[1], { shopName: '详情二', shopUrl: 'https://two.1688.com', supportsDropshipping: false,
      repeatBuyerRate: null, ratingScore: null, offerId: ids[1] }]]);
    metrics.offers_checked += 1;
    return [];
  });
  const candidates = await internals.search1688FromHomepage(session, {
    jobId: 'partial-list', itemId: 'item_1', localImagePath: '/item.png', metrics,
  });
  expect(candidates.map(candidate => candidate.shopName)).toEqual(['列表一', '详情二', '列表三']);
  expect(read).toHaveBeenCalledOnce();
  expect(metrics).toMatchObject({ list_offers_parsed: 2, detail_fallback_count: 1, offers_checked: 1 });
});

it('drops out-of-range detail repeat rates and ratings before returning the candidate', async () => {
  vi.stubEnv('SOURCING_1688_DETAIL_DELAY_MS', '0');
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    read1688Offer(detail: Page, offer: { id: string; price: number }, checkGate: () => Promise<void>, rateLimited: () => Error,
      shops: Map<string, { shopName: string; shopUrl: string; repeatBuyerRate: number | null; ratingScore: number | null }>): Promise<Alibaba1688ShopCandidate | null>;
    pacedDetailGoto(detail: Page, url: string): Promise<unknown>;
  };
  let url = 'about:blank';
  const shopLink = { waitFor: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn().mockResolvedValue({ name: shop.name, url: shop.url }) };
  const detail = {
    url: () => url,
    route: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    bringToFront: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn((selector: string) => selector.includes('company') ? { first: () => shopLink } : { first: () => ({ innerText: async () => '店铺回头率 150% 店铺服务分 6.2 分' }) }),
    getByRole: vi.fn().mockReturnValue({ first: () => ({ isVisible: async () => true }) }),
  } as unknown as Page;
  vi.spyOn(internals, 'pacedDetailGoto').mockImplementation(async () => { url = `https://detail.1688.com/offer/${ids[0]}.html`; return null; });
  const candidate = await internals.read1688Offer(detail, offers[0], async () => undefined, () => new Error('rate limit'), new Map());
  expect(candidate).toMatchObject({ repeatBuyerRate: null, ratingScore: null });
});

it('captures bounded diagnostics on non-CAPTCHA image-search failures before closing the tab', async () => {
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://www.1688.com/');
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'm3-diagnostics-'));
  const web = new MidsceneWebAdapter(dataDir, { captureDiagnostics: true });
  let closed = false;
  const screenshot = vi.fn(async ({ path: screenshotPath }: { path: string }) => {
    await writeFile(screenshotPath, Buffer.from('jpeg'));
    expect(closed).toBe(false);
  });
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    url: () => 'https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&token=secret&scoreSortFilter=sameOffer',
    title: vi.fn().mockResolvedValue('  Search results  '),
    evaluate: vi.fn().mockResolvedValue('compact body excerpt'),
    screenshot,
    close: vi.fn(async () => { closed = true; }),
  } as unknown as Page;
  const internals = web as unknown as {
    browser: { isConnected(): boolean; contexts(): Array<{ newPage(): Promise<Page> }> };
    search1688FromHomepage: (...args: unknown[]) => Promise<unknown>;
  };
  internals.browser = { isConnected: () => true, contexts: () => [{ newPage: async () => page }] };
  vi.spyOn(internals, 'search1688FromHomepage').mockRejectedValue(new Error('original search failure'));
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await expect(web.search1688ByImage({ jobId: 'diagnostics', itemId: 'item/1', localImagePath: '/item.png', metrics: sourcingMetrics() }))
    .rejects.toThrow('original search failure（诊断:');
  expect(screenshot).toHaveBeenCalledWith(expect.objectContaining({ type: 'jpeg', quality: 70, timeout: 3_000 }));
  expect(closed).toBe(true);
  const files = await readdir(path.join(dataDir, 'diagnostics'));
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/^error_M3_Sourcing_item_1_.*\.jpg$/);
  const attachedMessage = warning.mock.calls[0]?.[1] as Record<string, unknown>;
  expect(attachedMessage.url).toBe('https://air.1688.com/kapp/1688-search/pc-image-search/?tab=imageSearch&scoreSortFilter=sameOffer');
  await rm(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it.each(['unavailable', 'opt-in'] as const)('falls back to detail reads when list data is %s', async mode => {
  if (mode === 'opt-in') vi.stubEnv('SOURCING_1688_READ_DETAIL', 'true');
  const web = new MidsceneWebAdapter();
  const internals = web as unknown as {
    search1688FromHomepage(session: { page: Page; imageSearchSubmitted?: boolean }, input: { jobId: string; itemId: string; localImagePath: string }): Promise<unknown>;
    read1688Offers: (...args: unknown[]) => Promise<unknown>;
    checkCaptcha(session: { page: Page }): Promise<void>;
  };
  const readOffers = vi.spyOn(internals, 'read1688Offers').mockResolvedValue([]);
  vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
  const page = mode === 'unavailable' ? searchResultsPage() : searchResultsPage(async () => []);
  await internals.search1688FromHomepage({ page, imageSearchSubmitted: true },
    { jobId: `list-fallback-${mode}`, itemId: 'item_1', localImagePath: '/item.png' });
  expect(readOffers).toHaveBeenCalledWith(expect.objectContaining({ page }), expect.anything(), [{ id: '123456', price: 19 }]);
});
