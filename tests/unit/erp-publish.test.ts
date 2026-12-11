import type { Page } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';
import { MidsceneWebAdapter } from '../../src/adapters/midscene-web-adapter.js';
import { detectErpInlineGate } from '../../src/domain/browser-auth.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('detectErpInlineGate 快速识别 ERP 验证码与登录门禁而不误判正常页面', () => {
  expect(detectErpInlineGate({ title: '抖店商品管理', bodyText: '已下架 批量上架', hasCaptchaDom: false })).toBeUndefined();
  expect(detectErpInlineGate({ title: '抖店商品管理', bodyText: '请完成安全验证', hasCaptchaDom: false }))
    .toMatchObject({ reason: 'security_verification' });
  expect(detectErpInlineGate({ title: '抖店商品管理', bodyText: '商品列表', hasCaptchaDom: true }))
    .toMatchObject({ reason: 'security_verification' });
  expect(detectErpInlineGate({ title: '商家登录', bodyText: '扫码登录', hasCaptchaDom: false }))
    .toMatchObject({ reason: 'login_required' });
});

it('点击抖店批量上架后确认二次弹窗', async () => {
  class Input { type = 'checkbox'; checked = true; }
  vi.stubGlobal('HTMLInputElement', Input);
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '测试店');
  const row = { getAttribute: () => 'draft-1', querySelectorAll: () => [new Input()] };
  const rows = {
    first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }),
    evaluateAll: (fn: (els: unknown[], attr: unknown) => unknown, args: unknown) => fn([row], args),
    nth: () => ({ getAttribute: () => 'draft-1', locator: () => ({ isChecked: async () => true }) }),
  };
  const publishClick = vi.fn();
  const confirmClick = vi.fn();
  const dialog = {
    waitFor: vi.fn().mockResolvedValue(undefined),
    getByRole: () => ({ waitFor: vi.fn().mockResolvedValue(undefined), click: confirmClick }),
  };
  const page = { locator: (selector: string) => {
    if (selector === 'tbody tr.ecom-g-table-row[data-row-key]') return rows;
    if (selector === '#selectedNum') return { innerText: async () => '已选1条' };
    if (selector === 'button:has-text("批量上架")') return { click: publishClick };
    return { first: () => dialog };
  } } as unknown as Page;
  const web = new MidsceneWebAdapter();
  const internal = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
    checkErpLoginGate: () => Promise<void>;
    checkCaptcha: () => Promise<void>;
    verifyShop: () => Promise<void>;
    record: () => Promise<void>;
  };
  vi.spyOn(internal, 'withPage').mockImplementation(async (_job, _url, run) => run({ page }));
  vi.spyOn(internal, 'checkErpLoginGate').mockResolvedValue(undefined);
  vi.spyOn(internal, 'checkCaptcha').mockResolvedValue(undefined);
  vi.spyOn(internal, 'verifyShop').mockResolvedValue(undefined);
  vi.spyOn(internal, 'record').mockResolvedValue(undefined);
  vi.spyOn(web, 'verifyPublished').mockResolvedValue(['draft-1']);

  await web.publishDraftBatch({ jobId: 'job', batchId: 'batch', shopId: 'shop', draftIds: ['draft-1'], erp: 'doudian', beforeSubmit: () => undefined });
  expect(publishClick).toHaveBeenCalledOnce();
  expect(confirmClick).toHaveBeenCalledOnce();
  expect(internal.checkCaptcha).toHaveBeenCalledWith(expect.anything(), 'job', 'M5b_Publish', false, false);
  expect(internal.checkCaptcha).toHaveBeenCalledWith(expect.anything(), 'job', 'M5b_Publish', true, false);
});

it('抖店已上架列表跨页扫描第 2 页核验商品 ID', async () => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '测试店');
  let pageIndex = 0;
  const pages = [['other-1', 'draft-1'], ['draft-2', 'other-2']];
  const rows = {
    first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }),
    evaluateAll: (fn: (els: unknown[], attr: unknown) => unknown, attr: unknown) =>
      fn(pages[pageIndex]!.map(id => ({ getAttribute: () => id })), attr),
  };
  const nextBtn = {
    isVisible: vi.fn(async () => true),
    getAttribute: vi.fn(async (name: string) => name === 'aria-disabled' ? (pageIndex >= pages.length - 1 ? 'true' : 'false') : ''),
    click: vi.fn(async () => { pageIndex += 1; }),
  };
  const page = {
    locator: (selector: string) => {
      if (selector === 'tbody tr.ecom-g-table-row[data-row-key]') return rows;
      if (selector.includes('pagination-next')) return { first: () => nextBtn };
      return { first: () => ({ isVisible: async () => false }) };
    },
  } as unknown as Page;
  const web = new MidsceneWebAdapter();
  const internal = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
    verifyShop: () => Promise<void>;
    record: () => Promise<void>;
  };
  vi.spyOn(internal, 'withPage').mockImplementation(async (_job, _url, run) => run({ page }));
  vi.spyOn(internal, 'verifyShop').mockResolvedValue(undefined);
  vi.spyOn(internal, 'record').mockResolvedValue(undefined);

  await expect(web.verifyPublished({ jobId: 'job', batchId: 'batch', shopId: 'shop', draftIds: ['draft-1', 'draft-2'], erp: 'doudian' }))
    .resolves.toEqual(['draft-1', 'draft-2']);
  expect(nextBtn.click).toHaveBeenCalledOnce();
});

it('抖店已上架列表延迟出现时 reload 后复查 ID', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '测试店');
  let rowIds: string[] = [];
  const rows = { evaluateAll: (fn: (els: unknown[], attr: unknown) => unknown, attr: unknown) =>
    fn(rowIds.map(id => ({ getAttribute: () => id })), attr) };
  const page = {
    locator: () => rows,
    reload: vi.fn(async () => { rowIds = ['draft-1', 'draft-2']; }),
  } as unknown as Page;
  const web = new MidsceneWebAdapter();
  const internal = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
    verifyShop: () => Promise<void>;
    record: () => Promise<void>;
  };
  vi.spyOn(internal, 'withPage').mockImplementation(async (_job, _url, run) => run({ page }));
  const verifyShop = vi.spyOn(internal, 'verifyShop').mockResolvedValue(undefined);
  vi.spyOn(internal, 'record').mockResolvedValue(undefined);

  const result = web.verifyPublished({ jobId: 'job', batchId: 'batch', shopId: 'shop', draftIds: ['draft-1', 'draft-2'], erp: 'doudian' });
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(result).resolves.toEqual(['draft-1', 'draft-2']);
  expect(page.reload).toHaveBeenCalledOnce();
  expect(verifyShop).toHaveBeenCalledTimes(2);
});

it('开启诊断时 M5b_Publish 失败会附带页面和可见弹窗摘要', async () => {
  const web = new MidsceneWebAdapter('/tmp/erp-publish-diagnostics', { captureDiagnostics: true });
  const page = {
    isClosed: () => false,
    bringToFront: vi.fn().mockResolvedValue(undefined),
    url: () => 'https://fxg.jinritemai.com/ffa/g/list?tab=offline&token=secret',
    evaluate: vi.fn().mockResolvedValue({ bodyExcerpt: '上架失败', visibleDialogs: '上架提醒 | buttons: 上架' }),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
  const jobId = 'publish-diagnostics';
  const url = 'https://fxg.jinritemai.com/ffa/g/list?tab=offline';
  const internal = web as unknown as {
    pausedPages: Map<string, { page: Page }>;
    withPage<T>(job: string, target: string, run: (session: { page: Page }) => Promise<T>, options: { stage: 'M5b_Publish' }): Promise<T>;
  };
  internal.pausedPages.set(JSON.stringify([jobId, url, undefined]), { page });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const original = new Error('publish timeout');

  await expect(internal.withPage(jobId, url, async () => { throw original; }, { stage: 'M5b_Publish' }))
    .rejects.toThrow('publish timeout（诊断: url=https://fxg.jinritemai.com/ffa/g/list?tab=offline, title=unavailable, dialogs=上架提醒 | buttons: 上架');
  expect(warning).toHaveBeenCalledWith('[M5b_Publish Diagnostics]', expect.objectContaining({
    url: 'https://fxg.jinritemai.com/ffa/g/list?tab=offline', visibleDialogs: '上架提醒 | buttons: 上架',
  }));
  expect(page.close).toHaveBeenCalledOnce();
});
