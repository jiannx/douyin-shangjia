import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detect1688InlineGate, detectCjdzSilentLogout, evaluateBrowserAuthCookies, erpLoginGate, formatMissingBrowserAuthError, requiredBrowserAuthSites, type BrowserAuthStatus, type BrowserCookie } from '../../src/domain/browser-auth.js';
import { MidsceneWebAdapter } from '../../src/adapters/midscene-web-adapter.js';
import type { PipelineStep } from '../../src/types.js';

const step = (module: PipelineStep['module'], params: Record<string, unknown> = {}): PipelineStep => ({ module, params });
const cookie = (name: string, domain: string, value = 'x', expires?: number): BrowserCookie => ({ name, domain, value, ...(expires ? { expires } : {}) });
const env = {} as NodeJS.ProcessEnv;

afterEach(() => vi.unstubAllEnvs());

describe('浏览器登录检查', () => {
  it('识别超级店长静默掉线，保留未初始化和有效会话', () => {
    const message = '超级店长搬家登录已过期，请在任务 Chrome 重新登录后点击继续执行。';
    expect(detectCjdzSilentLogout({ userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: '' } }), headerRightHidden: true }))
      .toBe(message);
    expect(detectCjdzSilentLogout({ headerRightHidden: true, shopNameVisible: false })).toBe(message);
    expect(detectCjdzSilentLogout({ userInfoRaw: JSON.stringify({ userInfo: { sid: 's', loginName: '', shopId: '' } }) })).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: JSON.stringify({ sid: '', loginName: 'user', shopId: '' }) })).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: '' } }), shopNameVisible: true })).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: 194825227 } }) })).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: '{}' })).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: '[]' })).toBeUndefined();
    expect(detectCjdzSilentLogout({})).toBeUndefined();
    expect(detectCjdzSilentLogout({ userInfoRaw: '{bad json' })).toBeUndefined();
  });
  it('识别 1688 同 URL 内嵌安全验证与登录页', () => {
    expect(detect1688InlineGate({ title: 'CAPTCHA Verification', bodyText: 'Please drag the slider to verify...' }))
      .toMatchObject({ reason: 'security_verification' });
    expect(detect1688InlineGate({ title: '安全验证', bodyText: '请拖动滑块' }))
      .toMatchObject({ reason: 'security_verification' });
    expect(detect1688InlineGate({ hasPunishFrame: true })).toMatchObject({ reason: 'security_verification' });
    expect(detect1688InlineGate({ title: '会员登录' })).toMatchObject({ reason: 'login_required' });
    expect(detect1688InlineGate({ title: '1688', bodyText: '密码登录 短信登录' })).toMatchObject({ reason: 'login_required' });
    expect(detect1688InlineGate({ title: '1688', bodyText: '密码登录 短信登录 店铺回头率 代发下单' })).toBeUndefined();
    expect(detect1688InlineGate({ title: '1688 商品详情', bodyText: '代发下单 店铺回头率' })).toBeUndefined();
  });

  it.each([
    [[], []], [[step('M1_Discover')], []], [[step('M1_Discover'), step('M2_PriceCheck')], []],
    [[step('M3_Sourcing')], ['1688']], [[step('M3_Sourcing'), step('M4_Enrich')], ['1688']],
    [[step('M3_Sourcing'), step('M5a_Draft', { erp: 'doudian' })], ['1688', 'doudian']],
    [[step('M5a_Draft', { erp: 'doudian', copy_mode: 'shop_top_offers' })], ['1688', 'doudian']],
    [[step('M5a_Draft', { erp: 'doudian' })], ['doudian']], [[step('M5b_Publish')], ['doudian']],
  ] as [PipelineStep[], string[]][])('根据阶段确定必需站点', (steps, expected) => {
    expect(requiredBrowserAuthSites(steps)).toEqual(expected);
  });

  it('只承认有效 1688 会话 Cookie，并分别检查抖店与店长搬家', () => {
    expect(evaluateBrowserAuthCookies([cookie('_tb_token_', '.1688.com')], env)['1688'].loggedIn).toBe(false);
    expect(evaluateBrowserAuthCookies([cookie('lid', '.1688.com', 'x', 1)], env, 2000)['1688'].loggedIn).toBe(false);
    for (const name of ['cookie2', 'lid', '__cn_logon__']) {
      const value = name === '__cn_logon__' ? 'true' : 'x';
      expect(evaluateBrowserAuthCookies([cookie(name, '.1688.com', value)], env)['1688'].loggedIn).toBe(true);
    }
    const neither = evaluateBrowserAuthCookies([], env).doudian;
    expect(neither.reason).toBe('未检测到抖店后台与店长搬家登录态');
    expect(evaluateBrowserAuthCookies([cookie('sessionid', '.jinritemai.com')], env).doudian.reason).toBe('未检测到超级店长搬家登录态');
    expect(evaluateBrowserAuthCookies([cookie('sid_tt', '.cjdz.com')], env).doudian.reason).toBe('未检测到抖店后台登录态');
    expect(evaluateBrowserAuthCookies([cookie('sid_tt', '.jinritemai.com'), cookie('sid', '.cjdz.com')], env).doudian.loggedIn).toBe(true);
  });

  it('检测 ERP 登录跳转且放行正常业务页面', () => {
    const expected = new URL('https://fxg.jinritemai.com/ffa/g/list');
    for (const url of ['https://login.1688.com/', 'https://sso.jinritemai.com/', 'https://erp.example/login', 'https://erp.example/oauth']) {
      expect(erpLoginGate(new URL(url), expected)).toBeTruthy();
    }
    expect(erpLoginGate(new URL('https://dywebs.cjdz.com/move/batch'), new URL('https://dywebs.cjdz.com/move/batch'))).toBeUndefined();
    expect(erpLoginGate(expected, expected)).toBeUndefined();
  });

  it('格式化缺失登录态提示', () => {
    const status = { browserConnected: true, sites: evaluateBrowserAuthCookies([], env) };
    expect(formatMissingBrowserAuthError({ ...status, browserConnected: false }, ['1688'])).toContain('任务 Chrome 未连接');
    expect(formatMissingBrowserAuthError(status, ['1688'])).toContain('1688');
    expect(formatMissingBrowserAuthError(status, ['doudian'])).toContain('抖店 / 店长搬家');
    expect(formatMissingBrowserAuthError({ browserConnected: true, sites: {
      '1688': { site: '1688', label: '1688', loggedIn: true }, doudian: { site: 'doudian', label: '抖店 / 店长搬家', loggedIn: true },
    } satisfies BrowserAuthStatus['sites'] }, ['1688', 'doudian'])).toBeUndefined();
    expect(formatMissingBrowserAuthError(status, [])).toBeUndefined();
  });

  it('浏览器登录按钮具备 fetch 处理器，已登录抖店时仍聚焦店长搬家页面', async () => {
    const script = readFileSync(new URL('../../src/dashboard/dashboard.js', import.meta.url), 'utf8');
    expect(script).toContain("closest('[data-refresh-browser-auth]')");
    expect(script).toContain("matches('form[data-open-browser-auth-form]')");
    expect(script).toContain("fetch('/dashboard/browser-auth'");
    expect(script).toContain('new URLSearchParams(new FormData(form))');

    vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://fxg.jinritemai.com/');
    vi.stubEnv('DOUDIAN_ENTRY_URL', 'https://fxg.jinritemai.com/');
    vi.stubEnv('DOUDIAN_MATCHED_COPY_URL', 'https://dywebs.cjdz.com/move/batch');
    const copyTab = {
      url: () => 'https://dywebs.cjdz.com/move/batch',
      bringToFront: vi.fn().mockResolvedValue(undefined),
      goto: vi.fn().mockResolvedValue(undefined),
    };
    const context = {
      cookies: async () => [cookie('sid_tt', '.jinritemai.com'), cookie('sid', '.cjdz.com')],
      pages: () => [copyTab],
      newPage: vi.fn(),
    };
    const adapter = new MidsceneWebAdapter();
    const internals = adapter as unknown as { browserContext: () => Promise<typeof context> };
    vi.spyOn(internals, 'browserContext').mockResolvedValue(context);
    await adapter.openBrowserLogin('doudian');
    expect(copyTab.bringToFront).toHaveBeenCalledOnce();
    expect(copyTab.goto).not.toHaveBeenCalled();
  });

  it('Cookie 仍有效但已打开的店长搬家页静默掉线时标记未登录并可聚焦该页', async () => {
    vi.stubEnv('DOUDIAN_DRAFT_URL', 'https://fxg.jinritemai.com/ffa/g/list');
    vi.stubEnv('DOUDIAN_ENTRY_URL', 'https://fxg.jinritemai.com/ffa/g/list');
    vi.stubEnv('DOUDIAN_MATCHED_COPY_URL', 'https://dywebs.cjdz.com/move/batch');
    const page = {
      url: () => 'https://dywebs.cjdz.com/move/batch', isClosed: () => false,
      evaluate: vi.fn().mockResolvedValue({ userInfoRaw: JSON.stringify({ userInfo: { sid: '', loginName: '', shopId: '' } }), headerRightHidden: true, shopNameVisible: false }),
      bringToFront: vi.fn().mockResolvedValue(undefined), goto: vi.fn().mockResolvedValue(undefined),
    };
    const context = { cookies: async () => [cookie('sid_tt', '.jinritemai.com'), cookie('sid', '.cjdz.com')], pages: () => [page], newPage: vi.fn() };
    const adapter = new MidsceneWebAdapter();
    vi.spyOn(adapter as unknown as { browserContext: () => Promise<typeof context> }, 'browserContext').mockResolvedValue(context);
    const status = await adapter.checkBrowserAuth();
    expect(status.sites.doudian).toMatchObject({ loggedIn: false, reason: expect.stringContaining('超级店长搬家登录已过期') });
    await adapter.openBrowserLogin('doudian');
    expect(page.bringToFront).toHaveBeenCalledOnce();
    expect(page.goto).not.toHaveBeenCalled();
  });
});
