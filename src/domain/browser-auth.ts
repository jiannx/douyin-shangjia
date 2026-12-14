import type { PipelineStep } from '../types.js';
import { DOUDIAN_DEFAULTS, resolveDoudianConfig, type DoudianConfig } from './erp-config.js';

export type BrowserAuthSite = '1688' | 'doudian';
export type BrowserCookie = { name: string; value: string; domain: string; expires?: number };
export type BrowserSiteAuthStatus = { site: BrowserAuthSite; label: string; loggedIn: boolean; reason?: string };
export interface ShopBrowserAuthStatus {
  shopId: string;
  displayName: string;
  erpShopName: string;
  status: 'active' | 'pending';
  enabled: boolean;
  browserConnected: boolean;
  doudianLoggedIn: boolean;
  cjdzLoggedIn: boolean;
  loggedIn: boolean;
  reason?: string;
}
export type BrowserAuthStatus = {
  browserConnected: boolean;
  sites: Record<BrowserAuthSite, BrowserSiteAuthStatus>;
  shops?: ShopBrowserAuthStatus[];
};

export interface Inline1688GateSignal {
  title?: string;
  bodyText?: string;
  hasPunishFrame?: boolean;
}

export function detect1688InlineGate(
  signal: Inline1688GateSignal,
): { reason: 'security_verification' | 'login_required'; message: string } | undefined {
  if (signal.hasPunishFrame === true ||
    /captcha\s*verification|安全验证|人机验证|访问验证|滑动验证|验证中心/i.test(signal.title ?? '') ||
    /please\s+(?:drag\s+the\s+slider|slide)\s+to\s+verify|拖动滑块|滑动验证|请完成安全验证|向右滑动验证|访问受限/i.test(signal.bodyText ?? '')) {
    return { reason: 'security_verification', message: '1688 以图搜款触发安全验证，请在任务 Chrome 完成验证后点击继续执行。' };
  }
  const title = signal.title ?? '';
  const bodyText = signal.bodyText ?? '';
  if (/^(?:登录|会员登录|阿里巴巴登录)/i.test(title) || /login\s*-\s*(?:1688|alibaba)/i.test(title) ||
    (bodyText.includes('密码登录') && (bodyText.includes('短信登录') || bodyText.includes('扫码登录')) &&
      !/代发下单|店铺回头率/.test(bodyText))) {
    return { reason: 'login_required', message: '1688 登录已过期，请在任务 Chrome 重新登录后点击继续执行。' };
  }
}

export interface InlineErpGateSignal {
  title?: string;
  bodyText?: string;
  hasCaptchaDom?: boolean;
}

export function detectErpInlineGate(
  signal: InlineErpGateSignal,
): { reason: 'security_verification' | 'login_required'; message: string } | undefined {
  const title = signal.title ?? '';
  const bodyText = signal.bodyText ?? '';
  if (signal.hasCaptchaDom === true ||
    /captcha|安全验证|人机验证|滑动验证|验证中心/i.test(title) ||
    /拖动滑块|滑动验证|请完成安全验证|向右滑动验证|请完成验证/.test(bodyText)) {
    return { reason: 'security_verification', message: 'ERP 页面触发安全验证，请在任务 Chrome 完成验证后点击继续执行。' };
  }
  if (/^(?:登录|商家登录|抖店登录)/i.test(title) ||
    ((bodyText.includes('扫码登录') || bodyText.includes('密码登录')) && bodyText.includes('验证码登录'))) {
    return { reason: 'login_required', message: 'ERP 页面登录已过期，请在任务 Chrome 重新登录后点击继续执行。' };
  }
}

export interface CjdzSessionSignal {
  userInfoRaw?: string | null;
  headerRightHidden?: boolean;
  shopNameVisible?: boolean;
}

const cjdzExpiredMessage = '超级店长搬家登录已过期，请在任务 Chrome 重新登录后点击继续执行。';

export function detectCjdzSilentLogout(signal: CjdzSessionSignal): string | undefined {
  if (signal.shopNameVisible === true) return undefined;
  if (typeof signal.userInfoRaw === 'string') {
    try {
      const parsed: unknown = JSON.parse(signal.userInfoRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const root = parsed as Record<string, unknown>;
        const nested = root.userInfo;
        const userInfo = nested && typeof nested === 'object' && !Array.isArray(nested)
          ? nested as Record<string, unknown> : root;
        const fields = ['sid', 'loginName', 'shopId'] as const;
        if (fields.some(field => Object.hasOwn(userInfo, field))) {
          const hasValue = fields.some(field => {
            const value = userInfo[field];
            return (typeof value === 'string' && value.trim() !== '') ||
              (typeof value === 'number' && Number.isFinite(value));
          });
          if (hasValue) return undefined;
          const allEmpty = fields.every(field => {
            const value = userInfo[field];
            return value === undefined || value === null ||
              (typeof value === 'string' && value.trim() === '');
          });
          if (allEmpty) return cjdzExpiredMessage;
        }
      }
    } catch { /* An absent or malformed session blob alone is not enough to call this a logout. */ }
  }
  if (signal.headerRightHidden === true) return cjdzExpiredMessage;
  return undefined;
}

const doudianLabel = '抖店 / 店长搬家';

export function requiredBrowserAuthSites(steps: readonly PipelineStep[]): BrowserAuthSite[] {
  const needs1688 = steps.some(step => step.module === 'M3_Sourcing' ||
    (step.module === 'M5a_Draft' && step.params.copy_mode === 'shop_top_offers'));
  const needsDoudian = steps.some(step => step.module === 'M5b_Publish' ||
    (step.module === 'M5a_Draft' && step.params.erp === 'doudian'));
  return [...(needs1688 ? ['1688' as const] : []), ...(needsDoudian ? ['doudian' as const] : [])];
}

function domainMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.replace(/^\.+/, '').toLowerCase();
  const target = host.toLowerCase();
  return !!domain && !!target && (target === domain || target.endsWith(`.${domain}`));
}

function hostFrom(value: string | undefined, fallback: string): string {
  try { return new URL(value?.trim() || fallback).hostname; } catch { return new URL(fallback).hostname; }
}

function validCookies(cookies: readonly BrowserCookie[], nowMs: number) {
  return cookies.filter(cookie => cookie.value !== '' && !(typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires * 1000 <= nowMs));
}

const alibabaNames = new Set(['cookie2', 'lid', 'unb', 'last_mid']);
const doudianNames = new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard', 'uid_tt', 'passport_auth_status']);
const trackingCookie = /^(?:_ga|_gid|_gat|hm_|aliyungf_tc|acw_tc|csrf|xsrf)/i;
const genuine1688 = (cookie: BrowserCookie) => (cookie.name === '__cn_logon__' && ['true', '1'].includes(cookie.value)) || alibabaNames.has(cookie.name);
const genuineSession = (cookie: BrowserCookie) => !trackingCookie.test(cookie.name);

export function evaluateBrowserAuthCookies(
  cookies: readonly BrowserCookie[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
  doudianOverride?: DoudianConfig,
): BrowserAuthStatus['sites'] {
  const usable = validCookies(cookies, nowMs);
  const entry1688 = hostFrom(env.ALIBABA_1688_ENTRY_URL, 'https://www.1688.com/');
  const auth1688 = usable.some(cookie => (domainMatches(cookie.domain, '1688.com') || domainMatches(cookie.domain, entry1688)) && genuine1688(cookie));
  const doudian = doudianOverride ?? resolveDoudianConfig(env);
  const cjdzHost = hostFrom(doudian.matchedCopyUrl, DOUDIAN_DEFAULTS.MATCHED_COPY_URL);
  const backendUrl = doudian.draftUrl || doudian.entryUrl;
  const backendHost = hostFrom(backendUrl, DOUDIAN_DEFAULTS.DRAFT_URL);
  const cjdzCookies = usable.filter(cookie => domainMatches(cookie.domain, cjdzHost));
  const backendCookies = usable.filter(cookie => domainMatches(cookie.domain, backendHost));
  const hasCjdz = cjdzCookies.some(genuineSession);
  const isJinritemai = domainMatches(backendHost, 'jinritemai.com');
  const hasBackend = backendCookies.some(cookie => isJinritemai ? doudianNames.has(cookie.name) : genuineSession(cookie));
  const reason = !hasCjdz && !hasBackend ? '未检测到抖店后台与店长搬家登录态'
    : !hasCjdz ? '未检测到超级店长搬家登录态'
      : !hasBackend ? '未检测到抖店后台登录态' : undefined;
  return {
    '1688': { site: '1688', label: '1688', loggedIn: auth1688, ...(!auth1688 ? { reason: '未检测到 1688 登录态' } : {}) },
    doudian: { site: 'doudian', label: doudianLabel, loggedIn: hasCjdz && hasBackend, ...(reason ? { reason } : {}) },
  };
}

function rootDomain(host: string): string {
  const labels = host.toLowerCase().split('.');
  return labels.length > 2 ? labels.slice(-2).join('.') : host.toLowerCase();
}

export function erpLoginGate(currentUrl: URL, expectedUrl: URL): string | undefined {
  const host = currentUrl.hostname;
  const path = currentUrl.pathname;
  const loginHost = /^(?:login|passport|sso|auth)\./i.test(host) ||
    ['login.taobao.com', 'passport.taobao.com', 'sso.jinritemai.com'].includes(host.toLowerCase());
  const loginPath = /(?:^|\/)(?:login|signin|passport|oauth|authorize)(?:\/|$)/i.test(path);
  const changedLoginOrigin = currentUrl.origin !== expectedUrl.origin && rootDomain(host) !== rootDomain(expectedUrl.hostname) && /login|passport|oauth/i.test(currentUrl.href);
  if (loginHost || loginPath || changedLoginOrigin) return 'ERP 页面需要登录，请先在任务 Chrome 中登录后点击继续执行。';
}

export function formatMissingBrowserAuthError(status: BrowserAuthStatus, required: readonly BrowserAuthSite[]): string | undefined {
  if (!required.length || (status.browserConnected && required.every(site => status.sites[site]?.loggedIn))) return undefined;
  if (!status.browserConnected) return '任务 Chrome 未连接，请确认专用 Chrome 已启动并登录所需网站后再执行。';
  const missing = required.filter(site => !status.sites[site]?.loggedIn).map(site => status.sites[site]?.label ?? (site === '1688' ? '1688' : doudianLabel));
  if (!missing.length) return undefined;
  return `继续执行前请先在任务 Chrome 中登录：${missing.join('、')}（登录后点击「重新检测」再执行）。`;
}

export function formatMissingMultiShopAuthError(
  status: BrowserAuthStatus,
  required: readonly BrowserAuthSite[],
  selectedShopIds: readonly string[],
): string | undefined {
  if (!required.length) return undefined;
  const needs1688 = required.includes('1688');
  const needsDoudian = required.includes('doudian');
  if (needsDoudian && selectedShopIds.length > 0 && status.shops?.length) {
    const missingLabels: string[] = [];
    if (needs1688 && (!status.browserConnected || !status.sites['1688']?.loggedIn)) {
      missingLabels.push(status.sites['1688']?.label ?? '1688');
    }
    for (const id of selectedShopIds) {
      const shop = status.shops.find(s => s.shopId === id);
      if (!shop || !shop.browserConnected || !shop.loggedIn) {
        missingLabels.push(shop ? `店铺「${shop.displayName}」` : `店铺 ${id}`);
      }
    }
    if (!missingLabels.length) return undefined;
    return `继续执行前请先在对应 Chrome 中登录：${missingLabels.join('、')}（登录后点击「重新检测」再执行）。`;
  }
  return formatMissingBrowserAuthError(status, required);
}
