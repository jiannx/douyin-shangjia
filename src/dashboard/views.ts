import type { ExecutionMode } from '../domain/execution-mode.js';
import { is1688OfferId } from '../domain/sourcing-1688.js';
import type { PublishPolicy } from '../domain/publish-policy.js';
import { stageDeviceLabel } from '../domain/stage-device.js';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES, type DiscoveryEvent } from '../domain/discovery-progress.js';
import { douyinProductUrl, pddProductUrl } from '../domain/product-links.js';
import { describeDouyinDiscovery } from '../domain/discovery-progress.js';
import type { TaskStore } from '../store/task-store.js';
import type { ItemEvidence } from '../store/item-evidence.js';
import { ANDROID_SCREEN_ASLEEP_MESSAGE } from '../runner/stage-adapters.js';
import type { BrowserAuthSite, BrowserAuthStatus } from '../domain/browser-auth.js';
import type { CandidateItemRecord, JobRecord, JobStatus, StageName } from '../types.js';

export const statuses: ReadonlyArray<[JobStatus, string, string]> = [
  ['pending_confirm', '待确认', 'warning'], ['queued', '排队中', 'secondary'],
  ['running', '执行中', 'primary'], ['paused_captcha', '等待人工处理', 'warning'],
  ['awaiting_reconciliation', '等待核对回执', 'warning'], ['awaiting_publish_confirm', '等待上架审批', 'warning'],
  ['done', '已完成', 'success'], ['failed', '失败', 'danger'], ['cancelled', '已取消', 'secondary'],
];

const modules: Record<StageName, string> = {
  M1_Discover: '抖音选品', M2_PriceCheck: '拼多多比价', M3_Sourcing: '1688 图搜',
  M4_Enrich: '核算毛利', M5a_Draft: '复制到抖店', M5b_Publish: '正式上架',
};

const logStatuses: Record<string, string> = {
  started: '开始', done: '完成', failed: '失败或待核对', resumed: '人工恢复', paused_captcha: '等待人工处理',
};

const itemStatuses: Record<string, string> = {
  pending: '待筛选', qualified: '达标', rejected_margin: '毛利不足', rejected_duplicate_shop: '重复或超出店铺上限', failed: '未达标',
};

const batchStatuses: Record<string, string> = {
  drafted: '已入草稿箱', confirmed: '已审批', publishing: '发布中', published: '已上架', cancelled: '保留草稿', failed: '失败',
};

const publishPolicyLabels: Record<PublishPolicy, string> = {
  draft_only: '仅保留草稿',
  manual_review: '人工审批后上架',
  auto: '自动上架',
};

const summaryLabels: Record<string, string> = {
  keyword: '关键词', target_count: '首轮目标', discovered_count: '通过首轮筛选',
  logo_rejected_count: '因 Logo 剔除', search_retries: '搜索重试次数', stop_reason: '停止原因',
  total_items: '候选数', sourced_count: '图搜匹配数', qualified: '达标数', checked_count: '参与比价数',
  fallback_checked_count: '缺少货源价补采数', qualified_checked_count: '达标商品补采数', skipped_count: '未采集拼多多报价数',
  matched_floor_price_count: '取得底价', draft_success_count: '草稿数', draft_failed_count: '未入草稿箱数',
  copy_off_shelf_count: '已复制为下架商品数', copy_failed_count: '复制失败数',
  published_products: '已核验上架数', message: '说明', detail: '详情',
};

const stopReasons: Record<string, string> = {
  target_reached: '达到目标',
  no_results: '抖音商品页没有搜索结果',
  no_qualified_items: '筛选后没有合格商品',
  search_exhausted: '已到商品结果末尾',
  search_limit: '达到翻页或详情打开次数上限',
  budget_exhausted: '达到搜索预算上限',
  time_limit_reached: '抖音选品超时',
  search_interrupted: '搜索中断',
  rate_limited: '视觉模型 API 限流',
  model_payment_required: '视觉模型 API 计费异常',
  missing_deferred_price_evidence: '供货店铺历史变化，需补采拼多多报价',
};

const actionableStatuses = new Set<JobStatus>([
  'pending_confirm', 'queued', 'paused_captcha', 'awaiting_reconciliation', 'awaiting_publish_confirm',
]);

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const e = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => entities[character]);
const stageName = (name: string) => modules[name as StageName] ?? name;
const detailUrl = (id: string) => '/dashboard/jobs/' + encodeURIComponent(id);
const titleFor = (job: JobRecord) => String(job.pipeline.find(step => step.module === 'M1_Discover')?.params.keyword ?? job.raw_prompt);
const hidden = (name: string, value: unknown) => `<input type="hidden" name="${name}" value="${e(value)}">`;
const environmentLabels: Record<ExecutionMode, string> = {
  mock: '当前环境：模拟运行',
  'web-live': '当前环境：网页实跑（预制图，无手机）',
  live: '当前环境：真机运行',
};
const badge = (status: JobStatus) => {
  const [, label, tone] = statuses.find(([value]) => status === value) ?? ['', status, 'secondary'];
  return `<span class="badge text-bg-${tone === 'warning' ? 'warning' : tone}">${e(label)}</span>`;
};
const alert = (message?: string) => message
  ? `<div class="alert alert-danger" role="alert">${e(message)}</div>`
  : '';

function currentStageLabel(job: JobRecord): string {
  if (job.status === 'done' || job.status === 'cancelled') return '—';
  if (job.status === 'awaiting_publish_confirm') return '草稿审批';
  if (job.current_step === job.pipeline.length) return '正式上架';
  return job.pipeline[job.current_step] ? stageName(job.pipeline[job.current_step].module) : '—';
}

const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
function time(value: unknown) {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const date = new Date(iso);
  return Number.isNaN(date.valueOf())
    ? e(raw)
    : `<time datetime="${e(date.toISOString())}">${e(formatTime.format(date))}</time>`;
}

function duration(value: unknown) {
  return typeof value === 'number'
    ? (value >= 1000 ? `<span class="num">${(value / 1000).toFixed(1)} 秒</span>` : `<span class="num">${value} 毫秒</span>`)
    : '—';
}

function parseRecord(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function shopLink(url: string | undefined, name: string) {
  try {
    const parsed = new URL(url ?? '');
    if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.1688.com') && !parsed.username && !parsed.password) {
      return `<a href="${e(parsed.href)}" target="_blank" rel="noopener noreferrer">${e(name)}</a>`;
    }
  } catch {
    // Older rows may have a text-only shop identifier.
  }
  return e(name);
}

function productLink(url: string | undefined, label: string) {
  return url ? `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(label)}</a>` : e(label);
}

function offerLink(offerId: unknown, label: string) {
  return is1688OfferId(offerId) ? productLink(`https://detail.1688.com/offer/${offerId}.html`, label) : '';
}

function legacyPddQuotes(raw: string | null): PddPriceCandidate[] | undefined {
  if (!raw) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // A damaged legacy record won't hide the rest of the job.
  }
}

const douyinDetailImageUrl = (link: string, item: CandidateItemRecord) =>
  `${link}/image/douyin-detail/${encodeURIComponent(item.item_id)}`;

function itemEvidence(item: CandidateItemRecord, entries: ItemEvidence[], link: string) {
  const pdd = entries.find(entry => entry.kind === 'pdd');
  const sourcing = entries.find(entry => entry.kind === '1688');
  const pddQuotes = pdd?.candidates ?? legacyPddQuotes(item.pdd_raw_prices_json);
  if (!item.douyin_detail_screenshot_path && !pddQuotes && !sourcing) return '';
  const itemId = encodeURIComponent(item.item_id);
  const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? '¥' + e(value) : '—';
  const figure = (url: string, label: string, portrait = false) => `<figure class="evidence-figure${portrait ? ' evidence-figure--phone' : ''}">
    <a href="${url}" target="_blank" rel="noopener" aria-label="打开${e(label)}">
      <img width="320" height="${portrait ? 710 : 240}" loading="lazy" alt="" src="${url}"></a><figcaption>${e(label)}</figcaption>
  </figure>`;
  const figures = [
    figure(`${link}/image/item/${itemId}`, '抖音图搜用图'),
    ...(item.douyin_detail_screenshot_path ? [figure(douyinDetailImageUrl(link, item), '抖音手机原始截图', true)] : []),
    ...entries.flatMap(entry => entry.images.map(image =>
      figure(`${link}/evidence/${entry.kind}/${itemId}/${encodeURIComponent(image.file)}`, image.label))),
  ].join('');
  const prices = pddQuotes?.filter(candidate => candidate && typeof candidate.title === 'string').map(candidate => `
    <li><span>${productLink(pddProductUrl(candidate.goodsId), candidate.title)}${candidate.salesText ? ` <small class="text-body-secondary">${e(candidate.salesText)}</small>` : ''}</span>
      <span class="num text-nowrap">${money(candidate.price)}</span></li>`).join('');
  const selected = item.source_1688_offer_id ?? sourcing?.selectedOfferId;
  const offers = sourcing?.candidates.filter(candidate => candidate && typeof candidate.shopName === 'string').map(candidate => `
    <li><span>${shopLink(candidate.shopUrl, candidate.shopName)}
      ${candidate.offerId && candidate.offerId === selected ? '<small class="text-body-secondary">已选货源</small>' : ''}
      ${offerLink(candidate.offerId, '查看商品')}
      <small class="text-body-secondary">${candidate.supportsDropshipping ? '支持代发' : '代发未确认'}</small></span>
      <span class="num text-nowrap">${money(candidate.unitPrice)}</span></li>`).join('');
  return `<details class="item-evidence">
    <summary>${e(item.douyin_title)}</summary>
    <div class="evidence-images">${figures}</div>
    ${pddQuotes ? `<h3 class="evidence-title">拼多多列表报价${pdd?.acceptance ? ' · 独立验收' : ''}</h3>
      ${prices ? `<ul class="evidence-list">${prices}</ul>` : '<p class="empty">暂无可展示的报价。</p>'}` : ''}
    ${sourcing ? `<h3 class="evidence-title">1688 图搜候选${sourcing.acceptance ? ' · 独立验收' : ''}</h3>
      ${offers ? `<ul class="evidence-list">${offers}</ul>` : '<p class="empty">暂无可展示的货源。</p>'}` : ''}
  </details>`;
}

export function page(title: string, content: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${e(title)} · 抖店选品</title>
  <link rel="icon" type="image/svg+xml" href="/dashboard/assets/favicon.svg">
  <link rel="stylesheet" href="/dashboard/assets/bootstrap.css">
  <link rel="stylesheet" href="/dashboard/assets/dashboard.css">
  <script defer src="/dashboard/assets/dashboard.js"></script>
</head>
<body>
  <a class="visually-hidden-focusable skip-link" href="#main">跳到主要内容</a>
  <header class="topbar"><div class="container-xl d-flex align-items-center justify-content-between">
    <a class="brand" href="/dashboard">抖店选品</a>
  </div></header>
  <main class="container-xl workspace" id="main">${content}</main>
</body></html>`;
}

function table(label: string, headers: string[], rows: string[]) {
  return `<div class="table-responsive" role="region" aria-label="${e(label)}" tabindex="0">
    <table class="table align-middle table-hover mb-0">
      <caption class="visually-hidden">${e(label)}</caption>
      <thead><tr>${headers.map(name => `<th scope="col">${e(name)}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table>
  </div>`;
}

export function listPage(options: {
  jobs: JobRecord[]; status?: JobStatus; offset: number; pageSize: number; more: boolean;
  executionMode?: ExecutionMode;
  mock: boolean; publishEnabled: boolean; requestId: string; error?: string; values?: Record<string, unknown>; browserAuth?: BrowserAuthStatus;
}) {
  const url = (offset: number) => '/dashboard?' + new URLSearchParams({
    ...(options.status && { status: options.status }), offset: String(offset),
  });
  const value = (key: string, fallback: string | number) => e(options.values?.[key] ?? fallback);
  const checkbox = (name: string, label: string) => `<div class="form-check">
    <input class="form-check-input" type="checkbox" id="${name}" name="${name}" value="yes"${options.values?.[name] === 'yes' ? ' checked' : ''}>
    <label class="form-check-label" for="${name}">${e(label)}</label>
  </div>`;
  const chosenPolicy: PublishPolicy = !options.publishEnabled
    ? 'draft_only'
    : options.values?.publish_policy === 'auto'
      ? 'auto'
      : options.values?.publish_policy === 'manual_review' || options.values?.publish === 'yes'
        ? 'manual_review'
        : 'draft_only';
  const rows = options.jobs.map(job => {
    const targetLimit = job.pipeline.find(step => step.module === 'M1_Discover')?.params.limit;
    const shortId = job.job_id.startsWith('board_') ? job.job_id.slice(0, 14) : job.job_id;
    return `<tr>
      <th scope="row">
        <a class="task-link" href="${detailUrl(job.job_id)}">${e(titleFor(job))}</a>
        <div class="task-meta">首轮目标 <span class="num">${e(targetLimit ?? '—')}</span> 款 · <span class="font-monospace">${e(shortId)}</span></div>
      </th>
      <td>${badge(job.status)}</td>
      <td class="text-nowrap">${e(currentStageLabel(job))}</td>
      <td class="text-nowrap">${job.source === 'integration' ? '外部入口' : '看板'}</td>
      <td class="text-nowrap">${time(job.updated_at)}</td>
    </tr>`;
  });
  const authBox = options.browserAuth ? browserAuthBox(options.browserAuth) : '';
  return page('任务列表', `
    <div class="page-heading">
      <h1>选品任务</h1>
      <div class="d-flex gap-2 flex-wrap">
        <button hidden type="button" class="btn btn-primary" id="open-create" aria-haspopup="dialog">新建选品任务</button>
        <span class="mode">${environmentLabels[options.executionMode ?? (options.mock ? 'mock' : 'live')]}</span>
      </div>
    </div>
    <div class="list-layout">
      ${authBox}
      <section class="panel create-panel" id="create-panel"${options.error ? ' data-show-error' : ''}>
        <div class="panel-header"><h2 id="create-title">新建选品任务</h2>
          <button hidden type="button" class="btn btn-outline-secondary" data-close-create>关闭</button>
        </div>
        <div class="create-body">
        ${alert(options.error)}
        <form method="post" action="/dashboard/jobs" aria-labelledby="create-title" data-create-job-form data-submit-lock>
          ${hidden('request_id', options.requestId)}
          ${hidden('step_selection', 'yes')}
          <div class="field mb-3">
            <label class="form-label" for="keyword">商品关键词</label>
            <input class="form-control" id="keyword" name="keyword" required maxlength="100" enterkeyhint="next" value="${value('keyword', '')}" placeholder="例如 男士夹克" data-error="keyword-error">
            <div id="keyword-error" class="error-msg">请输入 1 至 100 个字符的商品关键词。</div>
          </div>
          <div class="field mb-3">
            <label class="form-label" for="limit">首轮候选目标</label>
            <input class="form-control" id="limit" type="number" inputmode="numeric" name="limit" min="1" max="100" step="1" required enterkeyhint="next" value="${value('limit', 10)}" aria-describedby="limit-help" data-error="limit-error">
            <div class="form-text" id="limit-help">抖音选品按销量和主图 Logo 筛选候选商品。</div>
            <div id="limit-error" class="error-msg">请填写 1 至 100 之间的整数。</div>
          </div>
          <div class="field mb-3">
            <label class="form-label" for="discovery-minutes">抖音选品总时限（分钟）</label>
            <input class="form-control" id="discovery-minutes" type="number" inputmode="numeric" name="time_limit_minutes"
              min="1" max="${MAX_DISCOVERY_MINUTES}" step="1" required value="${value('time_limit_minutes', DEFAULT_DISCOVERY_MINUTES)}"
              aria-describedby="discovery-minutes-help" data-error="discovery-minutes-error">
            <div class="form-text" id="discovery-minutes-help">从实际开始选品计时，包含重试和等待验证。到期未完成会报选品超时。</div>
            <div id="discovery-minutes-error" class="error-msg">请填写 1 至 ${MAX_DISCOVERY_MINUTES} 之间的整数。</div>
          </div>
          <fieldset class="mb-3">
            <legend class="form-label">销量范围</legend>
            <div class="row g-2">
              <div class="col field">
                <label class="form-label-sm d-block" for="sales-min">最低销量</label>
                <input class="form-control mt-1" id="sales-min" type="number" inputmode="numeric" name="sales_min" min="0" step="1" required enterkeyhint="next" value="${value('sales_min', 10)}" data-error="sales-min-error">
                <div id="sales-min-error" class="error-msg">请填写不小于 0 的整数。</div>
              </div>
              <div class="col field">
                <label class="form-label-sm d-block" for="sales-max">最高销量</label>
                <input class="form-control mt-1" id="sales-max" type="number" inputmode="numeric" name="sales_max" min="0" step="1" required enterkeyhint="next" value="${value('sales_max', 1000)}" data-error="sales-max-error">
                <div id="sales-max-error" class="error-msg">请填写不低于最低销量的整数。</div>
              </div>
            </div>
          </fieldset>
          <fieldset class="mb-3">
            <legend class="form-label">执行步骤</legend>
            <div class="form-check">
              <input class="form-check-input" type="checkbox" id="discover" checked disabled>
              <label class="form-check-label" for="discover">抖音选品（必选）</label>
            </div>
            ${checkbox('price_check', '拼多多比价')}
            ${checkbox('sourcing', '1688 图搜')}
            ${checkbox('enrich', '核算毛利')}
            <details class="step-settings" data-step-settings="enrich" open>
              <summary>毛利设置</summary>
              <div class="field" data-margin-field>
                <label class="form-label" for="margin">最低预估毛利率</label>
                <div class="input-group">
                  <input class="form-control" id="margin" type="number" inputmode="decimal" name="margin" min="0" max="100" step="0.1" enterkeyhint="done" value="${value('margin', 35)}" data-error="margin-error">
                  <span class="input-group-text">%</span>
                </div>
                <div id="margin-error" class="error-msg">请填写 0 至 100 之间的数值。</div>
              </div>
            </details>
            ${checkbox('draft', '复制到抖店草稿箱')}
            <details class="step-settings" data-step-settings="draft" open>
              <summary>草稿复制与上架</summary>
              <fieldset class="mb-3" data-copy-settings>
                <legend class="form-label">复制方式</legend>
                <div class="form-check"><input class="form-check-input" type="radio" id="copy-shop-top" name="copy_mode" value="shop_top_offers"${options.values?.copy_mode !== 'matched_offers' ? ' checked' : ''}><label class="form-check-label" for="copy-shop-top">供货店销量前 N 款</label></div>
                <div class="form-check"><input class="form-check-input" type="radio" id="copy-matched" name="copy_mode" value="matched_offers"${options.values?.copy_mode === 'matched_offers' ? ' checked' : ''}><label class="form-check-label" for="copy-matched">仅复制匹配到的 1688 商品</label></div>
              </fieldset>
              <div class="field mb-3" data-top-n-field><label class="form-label" for="top-n">每家供货店复制数量（N）</label>
                <input class="form-control" id="top-n" type="number" name="top_n" min="1" max="100" step="1" value="${value('top_n', 30)}" data-error="top-n-error">
                <div id="top-n-error" class="error-msg">请填写 1 至 100 之间的整数。</div></div>
              <h3 class="h6">上架策略</h3>
              <fieldset data-publish-policy>
                <legend class="visually-hidden">上架策略</legend>
                ${Object.entries(publishPolicyLabels).map(([policy, label]) => `<div class="form-check">
                  <input class="form-check-input" type="radio" id="publish-${policy}" name="publish_policy" value="${policy}"${chosenPolicy === policy ? ' checked' : ''}${policy !== 'draft_only' && !options.publishEnabled ? ' disabled' : ''}>
                  <label class="form-check-label" for="publish-${policy}">${e(policy === 'manual_review' && options.mock ? '人工审批后模拟上架' : policy === 'auto' && options.mock ? '自动模拟上架' : label)}</label>
                </div>`).join('')}
                ${options.publishEnabled ? '' : '<div class="form-text">当前环境仅支持保留草稿。</div>'}
              </fieldset>
            </details>
          </fieldset>
          <div hidden data-create-gate><p role="status" class="mb-2"></p><button type="button" class="btn btn-outline-primary" data-check-login>去检查登录</button></div>
          <button class="btn btn-primary w-100" type="submit">创建任务并执行</button>
        </form>
        </div>
      </section>
      <section class="panel queue-panel" aria-labelledby="list-title">
        <div class="panel-header">
          <h2 id="list-title">任务列表</h2>
          <search>
            <form method="get" action="/dashboard" aria-label="筛选任务" class="d-flex gap-2 align-items-center">
              <label for="status" class="visually-hidden">任务状态</label>
              <select id="status" name="status" class="form-select form-select-sm">
                <option value="">全部状态</option>
                ${statuses.map(([status, label]) => `<option value="${status}"${status === options.status ? ' selected' : ''}>${label}</option>`).join('')}
              </select>
              <button type="submit" class="btn btn-sm btn-outline-secondary text-nowrap">筛选</button>
              ${options.status ? '<a class="text-nowrap" href="/dashboard">清除筛选</a>' : ''}
            </form>
          </search>
        </div>
        <div data-auto-refresh="queue">
        ${rows.length ? table('任务', ['任务', '状态', '当前阶段', '来源', '更新时间'], rows)
          : options.status ? '<p class="empty mb-0">当前状态下没有任务。</p>' : '<p class="empty mb-0">本页暂无任务。</p>'}
        ${options.offset || options.more ? `<nav class="page-links" aria-label="任务分页">
          ${options.offset ? `<a class="btn btn-sm btn-outline-secondary" href="${e(url(Math.max(0, options.offset - options.pageSize)))}">上一页</a>` : ''}
          ${options.more ? `<a class="btn btn-sm btn-outline-secondary" href="${e(url(options.offset + options.pageSize))}">下一页</a>` : ''}
        </nav>` : ''}
        </div>
      </section>
    </div>`);
}

function browserAuthBox(status: BrowserAuthStatus, jobId?: string): string {
  const site: BrowserAuthSite[] = ['1688', 'doudian'];
  const badges = site.map(key => {
    const entry = status.sites[key];
    const label = entry?.label ?? key;
    return `<div class="d-flex align-items-center gap-2"><span>${e(label)}</span><span class="badge text-bg-${entry?.loggedIn ? 'success' : 'warning'}" data-logged-in="${entry?.loggedIn === true}" data-browser-auth-badge="${key}">${entry?.loggedIn ? '已登录' : '未登录'}</span><small class="text-body-secondary" data-browser-auth-reason="${key}">${e(entry?.reason ?? '')}</small></div>`;
  }).join('');
  const buttons = site.map(key => `<form method="post" action="/dashboard/browser-auth/open" data-open-browser-auth-form>
    <input type="hidden" name="site" value="${key}">${jobId ? hidden('job_id', jobId) : ''}<input type="hidden" name="return_to" value="${jobId ? detailUrl(jobId) : '/dashboard'}">
    <button class="btn btn-sm btn-outline-secondary" type="submit">打开 ${key === '1688' ? '1688' : '抖店'} 登录</button></form>`).join('');
  return `<section class="border rounded p-3 mb-3" data-browser-connected="${status.browserConnected}" data-browser-auth-box aria-label="浏览器登录检查">
    <div class="d-flex flex-wrap justify-content-between align-items-start gap-2"><div><h3 class="h6 mb-2">浏览器登录检查</h3><div class="d-flex flex-column gap-1" data-browser-auth-sites>${badges}</div></div>
      <div class="d-flex gap-2 flex-wrap">${buttons}<button type="button" class="btn btn-sm btn-outline-primary" data-refresh-browser-auth>重新检测</button></div></div>
  </section>`;
}

type Detail = NonNullable<ReturnType<TaskStore['describeJob']>>;

const discoveryEventLabels: Record<DiscoveryEvent['kind'], string> = {
  searching: '正在搜索抖音商品',
  checking: '正在检查商品详情',
  turning_page: '正在翻页查找',
  search_retry: '搜索暂时中断，正在重试',
  rate_limit_wait: '等待模型限流恢复',
  accepted: '已入选',
  rejected_logo: '已剔除，主图含 Logo',
  rejected_price: '已剔除，无法确认普通售价',
  rejected_sales: '已剔除，销量不符合要求',
  rejected_duplicate: '已剔除，商品重复',
  unavailable_detail: '已跳过，无法取得商品详情',
};

function discoveryPanel(data: Detail) {
  const { job, items, discovery_progress: progress } = data;
  const index = job.pipeline.findIndex(step => step.module === 'M1_Discover');
  if (index < 0) return '';
  const step = job.pipeline[index];
  const now = Date.now();
  const action = progress?.recent.at(-1)?.kind;
  const activity = action && ['searching', 'checking', 'turning_page', 'search_retry', 'rate_limit_wait'].includes(action)
    ? discoveryEventLabels[action] : '正在继续查找';
  const currentState: Partial<Record<JobStatus, string>> = {
    running: !progress || progress.finished_at_ms !== null ? '正在启动或等待设备' : activity,
    failed: job.error_msg === stopReasons.time_limit_reached ? stopReasons.time_limit_reached : '选品已停止',
    paused_captcha: '已暂停，等待登录、验证或解锁',
    queued: '等待设备',
    cancelled: '已取消',
  };
  const state = job.current_step > index || job.status === 'done' ? '选品已结束' : currentState[job.status] ?? '等待开始';
  const hasLegacySelection = !progress && data.steps.some(log => log.module_name === 'M1_Discover');
  const maxMs = progress ? progress.deadline_ms - progress.started_at_ms : Number(step.params.time_limit_minutes ?? DEFAULT_DISCOVERY_MINUTES) * 60_000;
  const usedMs = progress ? Math.max(0, Math.min(progress.finished_at_ms ?? now, progress.deadline_ms) - progress.started_at_ms) : 0;
  const clock = (ms: number) => {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  };
  return `<section class="panel detail-summary" aria-labelledby="discovery-title">
    <h2 id="discovery-title">抖音选品进度</h2>
    <p class="mb-2" role="status" data-auto-refresh="discovery-state">${e(state)} · 已入选 ${items.length}/${e(step.params.limit ?? 10)}${progress ? ` · 剔除 ${progress.rejected_count} 次` : ''}</p>
    <div data-auto-refresh="discovery-events">
      <p class="small text-body-secondary mb-2">${hasLegacySelection ? '此记录无选品计时数据' : `已用 ${clock(usedMs)} / 总时限 ${clock(maxMs)}`}</p>
      ${progress?.recent.length ? `<ol class="evidence-list mb-0" aria-label="最近选品记录">
        ${[...progress.recent].reverse().map(event => `<li><span>${e(discoveryEventLabels[event.kind])}${event.title ? ` · ${e(event.title)}` : ''}</span>
          <time class="small text-body-secondary text-nowrap" datetime="${new Date(event.at_ms).toISOString()}">${new Date(event.at_ms).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</time></li>`).join('')}
      </ol>` : ''}
    </div>
  </section>`;
}

function parseBatchScopeInfo(batch: Detail['batches'][number], data: Detail) {
  const report = parseRecord(batch.report_json);
  const draftIds = Array.isArray(report.draft_ids)
    ? report.draft_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
    : [];
  const attempt = data.draft_attempts.find(row => row.shop_id === batch.supplier_shop_id);
  const reportTarget = typeof report.target_shop_id === 'string' && report.target_shop_id.trim()
    ? report.target_shop_id.trim()
    : null;
  const attemptTarget = typeof attempt?.target_shop_id === 'string' && attempt.target_shop_id.trim()
    ? attempt.target_shop_id.trim()
    : null;
  const targetShopId = reportTarget ?? attemptTarget;
  const shopName = typeof report.shop_name === 'string' && report.shop_name.trim()
    ? report.shop_name.trim()
    : data.shops.find(shop => shop?.shop_id === batch.supplier_shop_id)?.shop_name ?? batch.supplier_shop_id;
  const itemLabels = new Map<string, string>();
  if (Array.isArray(report.items)) {
    for (const item of report.items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const productId = typeof rec.product_id === 'string' ? rec.product_id.trim() : '';
      const sourceId = typeof rec.source_id === 'string' ? rec.source_id.trim() : '';
      if (productId && sourceId) {
        itemLabels.set(productId, `货源 ${sourceId}`);
      }
    }
  }
  return { draftIds, targetShopId, shopName, itemLabels };
}

const evidenceSourceLabels: Record<string, string> = {
  pre_submit_checkpoint: '提交检查点',
  erp_submit_receipt: 'ERP 提交回执',
  erp_verify_list: '抖店已上架列表',
  erp_explicit_failure: '抖店明确失败回执',
  manual_reconciliation: '看板人工对账',
  legacy_verified: '历史核验记录',
};

function formatItemEvidence(item: Detail['publish_items'][number] | NonNullable<Detail['publish_report']>['items'][number]) {
  const sourceLabel = item.evidence_source ? evidenceSourceLabels[item.evidence_source] ?? item.evidence_source : '';
  const detail = item.evidence_detail ?? '';
  const pieces = [sourceLabel, detail].filter(Boolean).map(text => e(text));
  if (!pieces.length) return '—';
  return pieces.join('：');
}

function publishReportPanel(data: Detail) {
  const publishReport = data.publish_report;
  if (!publishReport) return '';
  const badgeHtml = publishReport.status === 'finalized'
    ? '<span class="badge text-bg-success">已定稿</span>'
    : '<span class="badge text-bg-warning">过程结果</span>';
  const shopSummaryRows = publishReport.shops.map(shop => `<tr>
    <th scope="row" class="text-nowrap font-monospace">${e(shop.target_shop_id ?? '未指定店铺')}</th>
    <td class="num">${shop.batch_ids.length}</td>
    <td class="num">${shop.counts.total}</td>
    <td class="num">${shop.counts.published}</td>
    <td class="num">${shop.counts.failed}</td>
    <td class="num">${shop.counts.unverified + shop.counts.pending}</td>
  </tr>`);
  const batchSummaryRows = publishReport.batches.map(batch => `<tr>
    <td class="text-nowrap font-monospace">${e(batch.target_shop_id ?? '—')}</td>
    <th scope="row" class="text-nowrap font-monospace">${e(batch.batch_id)}</th>
    <td class="text-nowrap">${e(batch.supplier_shop_name)}</td>
    <td class="text-nowrap">${e(batchStatuses[batch.status] ?? batch.status)}</td>
    <td class="num">${batch.counts.total}</td>
    <td class="num">${batch.counts.published}</td>
    <td class="num">${batch.counts.failed}</td>
    <td class="num">${batch.counts.unverified + batch.counts.pending}</td>
  </tr>`);

  const publishedItems = publishReport.items.filter(item => item.status === 'published');
  const failedItems = publishReport.items.filter(item => item.status === 'failed');
  const unverifiedItems = publishReport.items.filter(
    item => item.status === 'unverified' || item.status === 'submitted' || item.status === 'pending',
  );

  const publishedRows = publishedItems.map(item => `<tr>
    <th scope="row" class="text-nowrap font-monospace">${e(item.draft_id)}</th>
    <td class="text-nowrap font-monospace">${e(item.target_shop_id ?? '—')}</td>
    <td class="text-nowrap font-monospace">${e(item.batch_id)}</td>
    <td class="text-nowrap font-monospace">${e(item.douyin_product_id ?? item.draft_id)}</td>
    <td>${formatItemEvidence(item)}</td>
  </tr>`);
  const failedRows = failedItems.map(item => `<tr>
    <th scope="row" class="text-nowrap font-monospace">${e(item.draft_id)}</th>
    <td class="text-nowrap font-monospace">${e(item.target_shop_id ?? '—')}</td>
    <td class="text-nowrap font-monospace">${e(item.batch_id)}</td>
    <td>${e(item.failure_reason ?? '未知原因')}</td>
    <td class="text-nowrap">${item.retryable ? '允许重试' : '不可重提'}</td>
    <td>${formatItemEvidence(item)}</td>
  </tr>`);
  const pendingStatusLabels: Record<string, string> = {
    pending: '待提交',
    submitted: '已提交待核验',
    unverified: '待核实',
  };
  const unverifiedRows = unverifiedItems.map(item => `<tr>
    <th scope="row" class="text-nowrap font-monospace">${e(item.draft_id)}</th>
    <td class="text-nowrap font-monospace">${e(item.target_shop_id ?? '—')}</td>
    <td class="text-nowrap font-monospace">${e(item.batch_id)}</td>
    <td class="text-nowrap">${e(pendingStatusLabels[item.status] ?? item.status)}</td>
    <td>${formatItemEvidence(item)}</td>
  </tr>`);

  const groupSection = (title: string, headers: string[], rows: string[]) => rows.length
    ? `<div class="mt-3"><h3 class="px-3 mb-2">${e(title)}</h3>${table(title, headers, rows)}</div>`
    : '';

  return `<section class="panel" aria-labelledby="publish-report-title">
    <div class="panel-header">
      <h2 id="publish-report-title">上架结果报表</h2>
      ${badgeHtml}
    </div>
    <div class="px-3 pb-3">
      <dl class="metadata mb-0">
        <div><dt>授权商品总数</dt><dd class="num">${publishReport.counts.total}</dd></div>
        <div><dt>已核实上架</dt><dd class="num">${publishReport.counts.published}</dd></div>
        <div><dt>明确失败</dt><dd class="num">${publishReport.counts.failed}</dd></div>
        <div><dt>待核实</dt><dd class="num">${publishReport.counts.unverified + publishReport.counts.pending}</dd></div>
        ${publishReport.counts.pending > 0 ? `<div><dt>其中待提交</dt><dd class="num">${publishReport.counts.pending}</dd></div>` : ''}
        ${publishReport.finalized_at ? `<div><dt>定稿时间</dt><dd>${time(publishReport.finalized_at)}</dd></div>` : ''}
      </dl>
    </div>
    ${shopSummaryRows.length ? table('按目标店铺汇总', ['目标店铺', '铺货批次数', '授权总数', '已上架', '明确失败', '待核实'], shopSummaryRows) : ''}
    ${batchSummaryRows.length ? table('按目标店铺和铺货批次汇总', ['目标店铺', '铺货批次', '供货店铺', '批次状态', '授权总数', '已上架', '明确失败', '待核实'], batchSummaryRows) : ''}
    ${groupSection(`已核实上架（${publishedItems.length} 件）`, ['草稿商品 ID', '目标店铺', '铺货批次', '实际抖店商品 ID', '核验依据'], publishedRows)}
    ${groupSection(`明确失败（${failedItems.length} 件）`, ['草稿商品 ID', '目标店铺', '铺货批次', '未上架原因', '重提状态', '核验依据'], failedRows)}
    ${groupSection(`待核实（${unverifiedItems.length} 件）`, ['草稿商品 ID', '目标店铺', '铺货批次', '当前状态', '核验依据'], unverifiedRows)}
  </section>`;
}

function actionForm(job: JobRecord, action: string, label: string, params: Record<string, unknown> = {},
  { secondary = false, confirmation = '' } = {}) {
  return `<form method="post" action="${detailUrl(job.job_id)}/action" aria-label="${e(label)}" data-submit-lock>
    ${hidden('action', action)}${Object.entries(params).map(([key, value]) => hidden(key, value)).join('')}
    ${confirmation ? `<label class="form-check mb-2"><input class="form-check-input" type="checkbox" name="ack" value="yes" required>
      <span class="form-check-label">${e(confirmation)}</span></label>` : ''}
    <button class="btn ${secondary ? 'btn-outline-secondary' : 'btn-primary'}" type="submit">${e(label)}</button>
  </form>`;
}

function discoveryExtensionForm(job: JobRecord, reviewId: number) {
  return `<form method="post" action="${detailUrl(job.job_id)}/action" aria-label="延长并继续选品" data-submit-lock>
    ${hidden('action', 'extend_discovery')}${hidden('review_id', reviewId)}
    <label class="form-label" for="discovery-extension">延长选品（分钟）</label>
    <div class="d-flex flex-wrap gap-2 align-items-end">
      <input class="form-control w-auto" id="discovery-extension" name="extra_minutes" type="number" inputmode="numeric"
        min="1" max="${MAX_DISCOVERY_MINUTES}" step="1" value="${DEFAULT_DISCOVERY_MINUTES}" required>
      <button type="submit" class="btn btn-outline-secondary">延长并继续选品</button>
    </div>
  </form>`;
}

function reconcileForms(data: Detail, errorShopId?: string, values?: Record<string, unknown>) {
  return data.draft_attempts.filter(attempt => !attempt.receipt).map(attempt => {
    const sourceIds = JSON.parse(String(attempt.source_ids)) as string[];
    const shop = data.shops.find(shop => shop?.shop_id === attempt.shop_id);
    const keepOpen = errorShopId === attempt.shop_id;
    const val = (key: string, fallback = '') => e(keepOpen && values?.[key] !== undefined ? values[key] : fallback);
    const statusSelected = (index: number, option: string) => keepOpen && values?.['status_' + index] === option ? ' selected' : '';
    return `<details class="receipt-form"${keepOpen ? ' open' : ''}>
      <summary>核对 ${e(shop?.shop_name ?? attempt.shop_id)} 的复制回执</summary>
      <form class="mt-3" method="post" action="${detailUrl(data.job.job_id)}/reconcile-draft" aria-label="提交复制回执" data-reconcile-mode="${attempt.target_shop_id ? 'matched' : 'legacy'}" data-submit-lock>
        ${hidden('shop_id', attempt.shop_id)}
        ${attempt.target_shop_id ? `<p>目标店铺 ID <span class="font-monospace">${e(attempt.target_shop_id)}</span>。请按 ERP 记录填写每件商品的状态。</p>
          ${sourceIds.map((id, i) => `<fieldset class="receipt-item" data-reconcile-row="${i}">
            <legend>1688 商品 <span class="font-monospace">${e(id)}</span></legend>
            <div class="row g-2">
              <div class="col-md-4 field">
                <label class="form-label-sm d-block" for="status-${e(attempt.shop_id)}-${i}">复制状态</label>
                <select id="status-${e(attempt.shop_id)}-${i}" name="status_${i}" class="form-select mt-1" required data-reconcile-status="${i}">
                  <option value="">请选择</option>
                  <option value="draft"${statusSelected(i, 'draft')}>已入草稿箱</option>
                  <option value="off_shelf"${statusSelected(i, 'off_shelf')}>已复制为下架商品</option>
                  <option value="failed"${statusSelected(i, 'failed')}>复制失败</option>
                </select>
              </div>
              <div class="col-md-4 field">
                <label class="form-label-sm d-block" for="product-${e(attempt.shop_id)}-${i}">抖店商品 ID</label>
                <input id="product-${e(attempt.shop_id)}-${i}" name="product_${i}" class="form-control mt-1" value="${val('product_' + i)}" data-reconcile-product="${i}">
              </div>
              <div class="col-md-4 field">
                <label class="form-label-sm d-block" for="detail-${e(attempt.shop_id)}-${i}">失败原因</label>
                <input id="detail-${e(attempt.shop_id)}-${i}" name="detail_${i}" class="form-control mt-1" value="${val('detail_' + i)}" data-reconcile-detail="${i}">
              </div>
            </div>
          </fieldset>`).join('')}
          <p class="form-text">选择草稿或下架时填写抖店商品 ID；选择复制失败时填写失败原因并留空商品 ID。</p>`
          : `<label class="d-block mb-3">来源商品 ID（每行一个）
              <textarea class="form-control mt-1" name="source_ids" rows="3" required>${val('source_ids', sourceIds.join('\n'))}</textarea></label>
            <label class="d-block mb-3">已核实的草稿 ID（每行一个，整批未导入时留空）
              <textarea class="form-control mt-1" name="draft_ids" rows="3">${val('draft_ids', '')}</textarea></label>`}
        <button class="btn btn-primary" type="submit">保存回执并继续</button>
      </form>
    </details>`;
  }).join('');
}

function reconcilePublishForms(
  data: Detail,
  errorBatchId?: string,
  values?: Record<string, unknown>,
) {
  const authByBatch = new Map(data.publish_authorizations.map(auth => [auth.batch_id, auth]));
  return data.batches.filter(batch => batch.status !== 'cancelled').map(batch => {
    const auth = authByBatch.get(batch.batch_id);
    if (!auth) return '';
    const items = data.publish_items.filter(item =>
      item.batch_id === batch.batch_id &&
      (item.status === 'unverified' || item.status === 'submitted' || (item.status === 'failed' && item.retryable)),
    );
    if (!items.length) return '';
    const keepOpen = errorBatchId === batch.batch_id;
    const val = (key: string, fallback = '') => e(keepOpen && values?.[key] !== undefined ? values[key] : fallback);
    const decisionSelected = (index: number, option: string) =>
      keepOpen && values?.['decision_' + index] === option ? ' selected' : '';
    return `<details class="receipt-form"${keepOpen ? ' open' : ''}>
      <summary>人工逐件对账：批次 <span class="font-monospace">${e(batch.batch_id)}</span>（目标店铺 ${e(auth.target_shop_id ?? '未指定')} · 待核实 ${items.length} 件）</summary>
      <form class="mt-3" method="post" action="${detailUrl(data.job.job_id)}/reconcile-publish" aria-label="提交上架对账结果" data-submit-lock>
        ${hidden('batch_id', batch.batch_id)}
        ${items.map((item, i) => `<fieldset class="receipt-item">
          ${hidden('draft_id_' + i, item.draft_id)}
          <legend>草稿商品 <span class="font-monospace">${e(item.draft_id)}</span>（${e(item.status === 'failed' ? '待重提失败' : '待核实')}）</legend>
          <p class="small text-body-secondary mb-2">当前依据：${formatItemEvidence(item)}</p>
          <div class="row g-2">
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-decision-${e(batch.batch_id)}-${i}">对账结论</label>
              <select id="pub-decision-${e(batch.batch_id)}-${i}" name="decision_${i}" class="form-select mt-1">
                <option value="">暂不处理</option>
                <option value="published"${decisionSelected(i, 'published')}>确认已上架</option>
                <option value="failed"${decisionSelected(i, 'failed')}>明确失败（不可重提）</option>
                <option value="failed_retryable"${decisionSelected(i, 'failed_retryable')}>明确失败（允许重试）</option>
                <option value="not_submitted"${decisionSelected(i, 'not_submitted')}>确认未提交（可重试）</option>
              </select>
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-product-${e(batch.batch_id)}-${i}">实际抖店商品 ID</label>
              <input id="pub-product-${e(batch.batch_id)}-${i}" name="product_id_${i}" class="form-control mt-1" value="${val('product_id_' + i)}">
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-reason-${e(batch.batch_id)}-${i}">未上架原因</label>
              <input id="pub-reason-${e(batch.batch_id)}-${i}" name="reason_${i}" class="form-control mt-1" value="${val('reason_' + i)}">
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-evidence-${e(batch.batch_id)}-${i}">核验依据</label>
              <input id="pub-evidence-${e(batch.batch_id)}-${i}" name="evidence_${i}" class="form-control mt-1" value="${val('evidence_' + i)}">
            </div>
          </div>
        </fieldset>`).join('')}
        <p class="form-text">确认为已上架时填写实际抖店商品 ID 和核验依据；确认为失败时填写未上架原因和核验依据。</p>
        <button class="btn btn-primary" type="submit">保存逐件对账结果</button>
      </form>
    </details>`;
  }).join('');
}

function availableActions(
  data: Detail,
  publishEnabled: boolean,
  mock: boolean,
  reconcileErrorShopId?: string,
  reconcileValues?: Record<string, unknown>,
  reconcilePublishErrorBatchId?: string,
  reconcilePublishValues?: Record<string, unknown>,
) {
  const { job, steps, batches, items } = data;
  const latest = steps.at(-1);
  const action = (name: string, label: string, params?: Record<string, unknown>, secondary = false) =>
    actionForm(job, name, label, params, { secondary });
  switch (job.status) {
    case 'pending_confirm':
      return action('confirm_job', '确认并开始') + action('cancel_job', '取消任务', {}, true);
    case 'queued':
      return batches.some(batch => batch.confirmed_at) ? '' : action('cancel_job', '取消排队', {}, true);
    case 'failed':
      if (data.failure_id !== undefined && job.pipeline[job.current_step]?.module === 'M1_Discover' && items.length > 0) {
        const partialLabel = job.current_step + 1 < job.pipeline.length
          ? `按现有 ${items.length} 款继续后续阶段`
          : `按现有 ${items.length} 款结束选品`;
        const partial = action('proceed_partial_discovery', partialLabel, { review_id: data.failure_id });
        if (data.discovery_progress && Date.now() >= data.discovery_progress.deadline_ms) {
          return `<div class="d-flex flex-wrap align-items-end gap-3">${discoveryExtensionForm(job, data.failure_id)}${partial}</div>`;
        }
        return partial + action('retry_failed', '继续补足选品', { review_id: data.failure_id }, true);
      }
      if (data.failure_id !== undefined && data.discovery_progress && Date.now() >= data.discovery_progress.deadline_ms &&
          (job.pipeline[job.current_step]?.module === 'M1_Discover' || data.retry_discovery)) {
        return discoveryExtensionForm(job, data.failure_id);
      }
      return data.failure_id === undefined ? '' : action('retry_failed',
        data.retry_discovery ? '继续补足选品' : job.error_msg === ANDROID_SCREEN_ASLEEP_MESSAGE ? '已解锁，继续执行' : '已处理，继续执行',
        { review_id: data.failure_id });
    case 'paused_captcha': {
      const pause = data.pause;
      if (!pause && latest?.status !== 'paused_captcha') return '';
      const params = { step_index: pause?.step_index ?? job.current_step, pause_id: pause?.pause_id ?? latest!.id };
      const reason = pause?.reason ?? parseRecord(latest?.summary_json).reason;
      const label = reason === 'android_unlock_required' ? '已解锁，继续执行' : '已处理，继续执行';
      return action('resume_captcha', label, params) +
        (job.pipeline[job.current_step]?.module === 'M1_Discover' ? action('cancel_job', '取消任务', params, true) : '');
    }
    case 'awaiting_publish_confirm': {
      const eligible = batches.filter(batch => batch.status === 'drafted' || batch.status === 'confirmed');
      const params = { batch_ids: eligible.map(batch => batch.batch_id).join(' ') };
      const drifts = data.publish_scope_drifts;
      const authByBatch = new Map(data.publish_authorizations.map(auth => [auth.batch_id, auth]));
      const confirmationText = '我已核对目标店铺、批次与勾选商品范围，确认正式发布至店铺。';
      const publishForm = eligible.length > 0
        ? `<form method="post" action="${detailUrl(job.job_id)}/action" aria-label="${e(mock ? '确认模拟上架' : '确认正式上架')}" data-submit-lock>
            ${hidden('action', 'confirm_publish')}
            ${hidden('scope_selection', 'yes')}
            ${eligible.map((batch, batchIndex) => {
              const info = parseBatchScopeInfo(batch, data);
              const existingAuth = authByBatch.get(batch.batch_id);
              const knownSet = existingAuth ? new Set(existingAuth.snapshot_draft_ids) : null;
              const checkedSet = existingAuth ? new Set(existingAuth.draft_ids) : null;
              return `<fieldset class="receipt-item">
                <legend>批次 <span class="font-monospace">${e(batch.batch_id)}</span> · 目标店铺 ${e(info.targetShopId ?? '未指定')} · 供货店铺 ${e(info.shopName)}${!existingAuth && drifts.length ? '（未授权批次）' : ''}</legend>
                ${info.draftIds.length ? info.draftIds.map((draftId, itemIndex) => {
                  const checkboxId = `approve-${batchIndex}-${itemIndex}`;
                  const itemMeta = info.itemLabels.get(draftId);
                  const isNew = knownSet ? !knownSet.has(draftId) : false;
                  const checked = checkedSet ? checkedSet.has(draftId) || isNew : true;
                  const payload = JSON.stringify({
                    batch_id: batch.batch_id,
                    target_shop_id: info.targetShopId,
                    draft_id: draftId,
                  });
                  return `<div class="form-check mb-1">
                    <input class="form-check-input" type="checkbox" id="${e(checkboxId)}" name="approved_item" value="${e(payload)}"${checked ? ' checked' : ''}>
                    <label class="form-check-label" for="${e(checkboxId)}"><span class="font-monospace">${e(draftId)}</span>${itemMeta ? ` · ${e(itemMeta)}` : ''}${isNew ? '（新增待确认）' : ''}</label>
                  </div>`;
                }).join('') : '<p class="text-body-secondary mb-1">该批次暂无可勾选的草稿商品 ID。</p>'}
              </fieldset>`;
            }).join('')}
            ${mock ? '' : `<div class="form-check mb-2">
              <input class="form-check-input" type="checkbox" id="publish-ack-${e(job.job_id)}" name="ack" value="yes" required>
              <label class="form-check-label" for="publish-ack-${e(job.job_id)}">${e(confirmationText)}</label>
            </div>`}
            <button class="btn btn-outline-secondary" type="submit">${mock ? '确认模拟上架' : '确认正式上架'}</button>
          </form>`
        : actionForm(job, 'confirm_publish', mock ? '确认模拟上架' : '确认正式上架', params, {
          secondary: true, confirmation: mock ? '' : confirmationText,
        });
      return action('keep_draft_only', '保留草稿', params) +
        (job.publish_policy !== 'draft_only' && publishEnabled && (mock || eligible.length) ? `<details class="publish-form"${drifts.length ? ' open' : ''}>
          <summary>${drifts.length ? '重新确认上架范围' : (mock ? '模拟上架' : '正式上架')}</summary>
          ${publishForm}
        </details>` : '');
    }
    case 'awaiting_reconciliation':
      if (job.current_step === job.pipeline.length && latest) {
        return action('reconcile_publish', '核对已上架商品并继续', { review_id: latest.id }) +
          reconcilePublishForms(data, reconcilePublishErrorBatchId, reconcilePublishValues);
      }
      return reconcileForms(data, reconcileErrorShopId, reconcileValues);
    default:
      return '';
  }
}

export function detailPage(data: Detail, options: {
  canAct: boolean;
  publishEnabled: boolean;
  executionMode?: ExecutionMode;
  mock: boolean;
  error?: string;
  reconcileErrorShopId?: string;
  reconcileValues?: Record<string, unknown>;
  reconcilePublishErrorBatchId?: string;
  reconcilePublishValues?: Record<string, unknown>;
  continueValues?: Record<string, unknown>;
  browserAuth?: BrowserAuthStatus;
  canOpen1688?: boolean;
  sourcingBrowserOpened?: boolean;
  evidence?: ReadonlyMap<string, ItemEvidence[]>;
}) {
  const { job, steps, items, batches, shops, draft_report: report } = data;
  const title = titleFor(job);
  const link = detailUrl(job.job_id);
  const sourcingBrowser = options.canOpen1688 ? `<form method="post" action="${link}/open-1688" aria-label="打开 1688 登录" data-submit-lock>
    <button type="submit" class="btn btn-outline-secondary">在任务 Chrome 中打开 1688</button>
  </form>` : '';
  const actions = options.canAct
    ? availableActions(
      data,
      options.publishEnabled,
      options.mock,
      options.reconcileErrorShopId,
      options.reconcileValues,
      options.reconcilePublishErrorBatchId,
      options.reconcilePublishValues,
    )
    : '';
  const latest = steps.at(-1);
  const latestSummary = parseRecord(latest?.summary_json);
  const lastStep = (moduleName: StageName, status: string) =>
    [...steps].reverse().find(step => step.module_name === moduleName && step.status === status);
  const reason = job.error_msg ?? (job.status === 'paused_captcha' ? (latestSummary.message ?? '任务暂停，等待人工处理。') : '');
  const doneModules = new Set(job.pipeline.map(step => step.module));
  const canContinue = job.status === 'done' && job.current_step === job.pipeline.length && !doneModules.has('M5a_Draft');
  const noQualifiedForDraft = doneModules.has('M4_Enrich') && !items.some(item => item.filter_decision === 'qualified');
  const continuationHint = canContinue && items.length > 0 && !noQualifiedForDraft && !options.canAct
    ? (job.source === 'integration' ? '该任务由外部入口发起，请由发起人在原入口操作。'
      : job.owner_id === 'dashboard' ? '旧任务没有可核验的发起浏览器，可在此查看记录。' : '请在发起此任务的浏览器中操作。')
    : '';
  const continuationForm = canContinue && items.length > 0
    ? noQualifiedForDraft
      ? '<p class="small text-body-secondary mb-0">当前没有毛利达标商品，无法继续复制到抖店草稿箱。</p>'
      : options.canAct ? (() => {
        const values = options.continueValues ?? {};
        const checked = (name: string) => values[name] === 'yes' || values[name] === true;
        const completed = (name: 'price_check' | 'sourcing' | 'enrich' | 'draft', moduleName: StageName, label: string) => {
          const alreadyDone = doneModules.has(moduleName);
          const skippedPrice = name === 'price_check' && doneModules.has('M4_Enrich') && !doneModules.has('M2_PriceCheck');
          const requiresEnrich = name === 'price_check' && doneModules.has('M3_Sourcing') ? ' data-requires-enrich="yes"' : '';
          return `<div class="form-check"><input class="form-check-input" type="checkbox" id="continue-${name}" name="${name}" value="yes"${alreadyDone ? ' checked disabled' : skippedPrice ? ' disabled' : checked(name) ? ' checked' : ''}${requiresEnrich}>
            <label class="form-check-label" for="continue-${name}">${e(label)}${alreadyDone ? '（已完成）' : skippedPrice ? '（已跳过）' : ''}</label></div>`;
        };
        const chosenPolicy: PublishPolicy = !options.publishEnabled ? 'draft_only'
          : (values.publish_policy === 'auto' || values.publish_policy === 'manual_review' || values.publish_policy === 'draft_only')
            ? values.publish_policy : job.publish_policy ?? 'draft_only';
        const deferredPriceHint = doneModules.has('M3_Sourcing') && !doneModules.has('M2_PriceCheck') && !doneModules.has('M4_Enrich');
        const chosenCopyMode = values.copy_mode === 'matched_offers' ? 'matched_offers' : 'shop_top_offers';
        const continueTopN = values.top_n ?? 30;
        return `<form method="post" action="${link}/continue" aria-labelledby="continue-title" data-continue-job-form data-submit-lock>
        <h2 id="continue-title">继续执行后续阶段</h2>
          <fieldset class="mb-3"${deferredPriceHint ? ' aria-describedby="continue-help"' : ''}><legend class="form-label">执行步骤</legend>
            ${completed('price_check', 'M2_PriceCheck', '拼多多比价')}
            ${completed('sourcing', 'M3_Sourcing', '1688 图搜')}
            ${completed('enrich', 'M4_Enrich', '核算毛利')}
            ${completed('draft', 'M5a_Draft', '复制到抖店草稿箱')}
            ${deferredPriceHint ? '<div class="form-text" id="continue-help">1688 图搜后的拼多多比价会与毛利核算一并执行。</div>' : ''}
          </fieldset>
          ${!doneModules.has('M4_Enrich') ? `<div class="field mb-3" data-margin-field>
            <label class="form-label" for="continue-margin">最低预估毛利率</label><div class="input-group">
              <input class="form-control" id="continue-margin" type="number" inputmode="decimal" name="margin" min="0" max="100" step="0.1" value="${e(values.margin ?? 35)}" data-error="continue-margin-error">
              <span class="input-group-text">%</span></div><div id="continue-margin-error" class="error-msg">请填写 0 至 100 之间的数值。</div></div>` : ''}
          <fieldset class="mb-3" data-copy-settings><legend class="form-label">复制方式</legend>
            <div class="form-check"><input class="form-check-input" type="radio" id="continue-copy-shop-top" name="copy_mode" value="shop_top_offers"${chosenCopyMode === 'shop_top_offers' ? ' checked' : ''}><label class="form-check-label" for="continue-copy-shop-top">供货店销量前 N 款</label></div>
            <div class="form-check"><input class="form-check-input" type="radio" id="continue-copy-matched" name="copy_mode" value="matched_offers"${chosenCopyMode === 'matched_offers' ? ' checked' : ''}><label class="form-check-label" for="continue-copy-matched">仅复制匹配到的 1688 商品</label></div></fieldset>
          <div class="field mb-3" data-top-n-field><label class="form-label" for="continue-top-n">每家供货店复制数量（N）</label><input class="form-control" id="continue-top-n" type="number" name="top_n" min="1" max="100" step="1" value="${e(continueTopN)}" data-error="continue-top-n-error"><div id="continue-top-n-error" class="error-msg">请填写 1 至 100 之间的整数。</div></div>
          <fieldset class="mb-3" data-publish-policy><legend class="form-label">上架策略</legend>
            ${Object.entries(publishPolicyLabels).map(([policy, label]) => `<div class="form-check"><input class="form-check-input" type="radio" id="continue-publish-${policy}" name="publish_policy" value="${policy}"${chosenPolicy === policy ? ' checked' : ''}${policy !== 'draft_only' && !options.publishEnabled ? ' disabled' : ''}>
              <label class="form-check-label" for="continue-publish-${policy}">${e(policy === 'manual_review' && options.mock ? '人工审批后模拟上架' : policy === 'auto' && options.mock ? '自动模拟上架' : label)}</label></div>`).join('')}
            ${options.publishEnabled ? '' : '<div class="form-text">当前环境仅支持保留草稿。</div>'}</fieldset>
          <button class="btn btn-primary" type="submit">继续执行所选阶段</button></form>`;
      })() : ''
    : '';
  const continuationAuth = options.browserAuth && options.canAct &&
    ((canContinue && !noQualifiedForDraft && items.length > 0) || !!options.error)
    ? browserAuthBox(options.browserAuth, job.job_id) : '';
  const discovery = [...steps].reverse().map(step => step.module_name === 'M1_Discover' ? parseRecord(step.summary_json) : {})
    .find(summary => typeof summary.target_count === 'number') ?? {};
  const copy = parseRecord(lastStep('M5a_Draft', 'done')?.summary_json);
  const discoveryNotice = typeof discovery.target_count === 'number' &&
    typeof discovery.discovered_count === 'number' &&
    discovery.discovered_count < discovery.target_count
    ? `${describeDouyinDiscovery(discovery) ?? ''}${discovery.accepted_partial === true ? '已人工确认按现有候选商品继续。' : ''}`
    : undefined;
  const knownCopyCount = report || typeof copy.draft_success_count === 'number' || batches.length > 0;
  const draftCount = report?.draft_success_count ?? copy.draft_success_count ?? batches.reduce((sum, batch) => sum + batch.draft_success_count, 0);
  const copyWarnings = !report && Array.isArray(copy.warnings)
    ? copy.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : [];
  const targetLimit = discovery.target_count ?? job.pipeline.find(step => step.module === 'M1_Discover')?.params.limit;
  const firstRoundCount = items.length;
  const pipeline = [...job.pipeline];
  const published = lastStep('M5b_Publish', 'done');
  if (job.publish_policy !== 'draft_only' && (job.publish_policy === 'manual_review' || job.publish_policy === 'auto' ||
      job.status === 'awaiting_publish_confirm' || batches.some(batch => batch.confirmed_at))) {
    pipeline.push({ module: 'M5b_Publish', params: {} });
  }
  const activeWorkflow = !['done', 'cancelled', 'failed'].includes(job.status);
  const workflowItems = pipeline.map((step, i) => {
    const isCurrent = activeWorkflow && i === job.current_step;
    const isDone = i < job.current_step || (step.module === 'M5b_Publish' && published);
    const isFailed = job.status === 'failed' && i === job.current_step;
    const cls = isDone ? ' class="step-done"' : isFailed ? ' class="step-failed"' : '';
    const currentAttr = isCurrent ? ' aria-current="step"' : '';
    return `<li${cls}${currentAttr}>${e(stageName(step.module))}</li>`;
  }).join('');

  const pauseShot = job.status === 'paused_captcha'
    ? (data.pause?.has_screenshot
      ? `<div class="mt-2"><a href="${link}/image/step/${e(data.pause.pause_id)}" target="_blank" rel="noopener">
          <img class="pause-shot" src="${link}/image/step/${e(data.pause.pause_id)}" alt="现场截图">
        </a></div>`
      : data.pause ? '<div class="small text-body-secondary mt-1">当前暂停未附带截图，请在对应设备查看现场。</div>' : '')
    : '';
  const pauseMeta = job.status === 'paused_captcha' && data.pause
    ? `<div class="small mt-1">暂停阶段：${e(stageName(data.pause.module))} · 受影响设备：${e(data.pause.device ? stageDeviceLabel(data.pause.device) : '—')}</div>`
    : '';

  const stageRows = steps.map(step => {
    const summary = parseRecord(step.summary_json);
    return `<tr>
      <th scope="row" class="text-nowrap">${e(stageName(String(step.module_name)))}</th>
      <td class="text-nowrap">${e(logStatuses[String(step.status)] ?? step.status)}</td>
      <td class="text-nowrap">${time(step.created_at)}</td>
      <td class="text-nowrap">${duration(summary.stage_ms)}</td>
      <td class="text-nowrap">${duration(summary.device_queue_ms)}</td>
      <td>${Object.keys(summary).length || step.screenshot_path ? `<details>
        <summary>查看记录</summary>
        ${Object.entries(summaryLabels).filter(([key]) => summary[key] !== undefined).map(([key, label]) => {
          const value = String(summary[key]);
          return `<div>${label}：${e(key === 'stop_reason' ? stopReasons[value] ?? value : value)}</div>`;
        }).join('')}
        ${step.screenshot_path ? `<a href="${link}/image/step/${e(step.id)}" target="_blank" rel="noopener">打开现场截图</a>` : ''}
        <details><summary>原始记录</summary><pre>${e(JSON.stringify(summary, null, 2))}</pre></details>
      </details>` : '—'}</td>
    </tr>`;
  });
  const itemRows = items.map(item => {
    const shop = shops.find(shop => shop?.shop_id === item.supplier_shop_id);
    const offerId = item.source_1688_offer_id;
    return `<tr>
      <th scope="row"><div class="product"><a href="${link}/image/item/${encodeURIComponent(item.item_id)}" target="_blank" rel="noopener" aria-label="打开图搜用图">
        <img width="48" height="48" loading="lazy" src="${link}/image/item/${encodeURIComponent(item.item_id)}" alt=""></a>
        <div>${productLink(douyinProductUrl(item.douyin_item_id), item.douyin_title)}
          <div class="small">${item.douyin_detail_screenshot_path
            ? `<a href="${douyinDetailImageUrl(link, item)}" target="_blank" rel="noopener">手机原始截图</a>`
            : '<span class="text-body-secondary">未保存手机原始截图</span>'}</div></div></div></th>
      <td class="text-nowrap num">${e(item.douyin_sales)}</td>
      <td class="text-nowrap num">¥${e(item.douyin_price)}${item.pdd_floor_price !== null ? `<div class="small text-body-secondary">拼多多底价 ¥${e(item.pdd_floor_price)}</div>` : ''}</td>
      <td><div class="supplier-cell">${shop ? shopLink(shop.shop_url, shop.shop_name ?? shop.shop_id) : '—'}
        ${item.source_1688_price !== null ? `<div class="small text-body-secondary num">货源 ¥${e(item.source_1688_price)}</div>` : ''}
        ${is1688OfferId(offerId) ? `<div class="small">${offerLink(offerId, '查看货源商品')}</div>` : ''}</div></td>
      <td class="text-nowrap num">${item.estimated_margin === null ? '—' : (100 * item.estimated_margin).toFixed(1) + '%'}</td>
      <td>${e(itemStatuses[item.filter_decision] ?? item.filter_decision)}
        ${item.error_msg ? `<div class="small text-body-secondary">${e(item.error_msg)}</div>` : ''}</td>
    </tr>`;
  });
  const evidenceItems = items.map(item => itemEvidence(item, options.evidence?.get(item.item_id) ?? [], link)).join('');
  const authByBatch = new Map(data.publish_authorizations.map(auth => [auth.batch_id, auth]));
  const drifts = data.publish_scope_drifts;
  const driftAlert = drifts.length
    ? `<div class="alert alert-warning" role="status"><strong>检测到上架范围变化，需重新确认后才可继续上架</strong><ul class="mb-0 mt-1">${drifts.map(drift => `<li>${e(drift.message)}</li>`).join('')}</ul></div>`
    : '';
  const batchRows = batches.map(batch => {
    const info = parseBatchScopeInfo(batch, data);
    const auth = authByBatch.get(batch.batch_id);
    const draftCell = info.draftIds.length
      ? `<div class="num">${batch.draft_success_count} 件草稿 / ${batch.draft_failed_count} 件未入草稿箱</div><div class="small font-monospace">${info.draftIds.map(id => e(id)).join('、')}</div>`
      : `<span class="num">${batch.draft_success_count} / ${batch.draft_failed_count}</span>`;
    const authCell = auth
      ? `<div class="num">${auth.authorization_source === 'auto' ? '自动授权' : '人工审批'} · ${auth.draft_ids.length} 件</div><div class="small font-monospace">${auth.draft_ids.map(id => e(id)).join('、')}</div>`
      : '—';
    return `<tr>
      <th scope="row" class="text-nowrap font-monospace">${e(batch.batch_id)}</th>
      <td class="text-nowrap font-monospace">${e(auth?.target_shop_id ?? info.targetShopId ?? '—')}</td>
      <td class="text-nowrap">${e(info.shopName)}</td>
      <td class="text-nowrap">${e(batchStatuses[batch.status] ?? batch.status)}</td>
      <td>${draftCell}</td>
      <td>${authCell}</td>
      <td class="num">${e(data.verified_publications.find(row => row.batch_id === batch.batch_id)?.draft_ids.length ?? 0)}</td>
    </tr>`;
  });
  const copiedItems = Array.isArray(copy.copy_items) ? copy.copy_items : [];
  const copyRows = copiedItems.filter(item => item && typeof item === 'object').map(item => `<tr>
    <th scope="row" class="font-monospace">${e(item.source_id)}</th><td class="text-nowrap">${e(({ draft: '已入草稿箱', off_shelf: '已复制为下架商品', failed: '复制失败' })[item.status as 'draft' | 'off_shelf' | 'failed'] ?? item.status)}</td>
    <td class="font-monospace">${e(item.product_id ?? '—')}</td><td>${e(item.detail ?? '—')}</td>
  </tr>`);

  return page(title, `
    <nav aria-label="所在位置"><a class="back-link" href="/dashboard">返回任务列表</a></nav>
    <div class="page-heading">
      <div class="d-flex gap-3 align-items-center flex-wrap"><h1>${e(title)}</h1><span data-auto-refresh="status" role="status">${badge(job.status)}</span></div>
      <div class="d-flex gap-2 flex-wrap align-items-center">
        <span class="mode">${environmentLabels[options.executionMode ?? (options.mock ? 'mock' : 'live')]}</span>
        <a class="btn btn-outline-secondary" href="${link}">刷新状态</a>
      </div>
    </div>
    <section class="panel detail-summary" aria-label="任务概况" data-auto-refresh="summary">
      ${alert(options.error)}
      <dl class="metadata">
        <div><dt>来源</dt><dd>${job.source === 'integration' ? '外部入口' : '看板'}</dd></div>
        ${job.publish_policy ? `<div><dt>上架策略</dt><dd>${e(publishPolicyLabels[job.publish_policy])}</dd></div>` : ''}
        <div><dt>最近更新</dt><dd>${time(job.updated_at)}</dd></div>
        <div><dt>首轮筛选 / 目标</dt><dd class="num">${e(firstRoundCount)}${targetLimit !== undefined ? ' / ' + e(targetLimit) : ''}</dd></div>
        <div><dt>实际草稿</dt><dd class="num">${knownCopyCount ? e(draftCount) : '—'}</dd></div>
        <div><dt>已复制为下架商品</dt><dd class="num">${e(copy.copy_off_shelf_count ?? '—')}</dd></div>
        <div><dt>复制失败</dt><dd class="num">${e(copy.copy_failed_count ?? '—')}</dd></div>
      </dl>
      <ol class="workflow" aria-label="执行流程">${workflowItems}</ol>
      ${discoveryNotice ? `<div class="discovery-note" role="status">${e(discoveryNotice)}</div>` : ''}
      ${reason ? `<div class="alert ${job.status === 'failed' ? 'alert-danger' : 'alert-warning'}" role="status">${e(reason)}${pauseMeta}${pauseShot}</div>` : ''}
      ${driftAlert}
      ${copyWarnings.length ? `<div class="alert alert-warning" role="status"><strong>需人工留意</strong><ul class="mb-0 mt-1">${copyWarnings.map(w => `<li>${e(w)}</li>`).join('')}</ul></div>` : ''}
      ${job.status === 'awaiting_publish_confirm' && options.mock ? '<p class="text-body-secondary">模拟审批没有实际草稿商品。</p>' : ''}
      ${job.status === 'awaiting_publish_confirm' && !options.publishEnabled ? '<p class="text-body-secondary">本环境仅保留草稿。</p>' : ''}
      ${!options.canAct && (actionableStatuses.has(job.status) || data.failure_id !== undefined) ? `<p class="text-body-secondary mb-2">${job.source === 'integration'
        ? '该任务由外部入口发起，请由发起人在原入口操作。'
        : job.owner_id === 'dashboard' ? '旧任务没有可核验的发起浏览器，可在此查看记录。' : '请在发起此任务的浏览器中操作。'}</p>` : ''}
      ${continuationHint ? `<p class="text-body-secondary mb-2">${e(continuationHint)}</p>` : ''}
      ${continuationAuth}
      ${continuationForm ? `<div class="mt-3">${continuationForm}</div>` : ''}
      ${options.canOpen1688 && options.sourcingBrowserOpened ? '<p role="status">已在 Worker 使用的 Chrome 中打开 1688。请在 Worker 所在电脑的这个 Chrome 窗口登录或完成验证。</p>' : ''}
      ${actions || sourcingBrowser ? `<div class="actions">${actions}${sourcingBrowser}</div>` : ''}
      <details class="parameters"><summary>执行参数</summary>
        ${job.pipeline.map(step => `<h3>${e(stageName(step.module))}</h3><pre>${e(JSON.stringify(step.params, null, 2))}</pre>`).join('')}
      </details>
    </section>
    ${discoveryPanel(data)}
    <div class="detail-records" data-auto-refresh="records">
    <nav class="record-links" aria-label="任务详情目录">
      ${report ? '<a href="#draft-report-title">草稿汇总</a>' : ''}
      ${itemRows.length ? '<a href="#products-title">候选商品</a>' : ''}
      ${evidenceItems ? '<a href="#evidence-title">链接与截图</a>' : ''}
      ${copyRows.length ? '<a href="#copy-title">复制回执</a>' : ''}
      ${batchRows.length ? '<a href="#batch-title">铺货批次</a>' : ''}
      ${data.publish_report ? '<a href="#publish-report-title">上架结果</a>' : ''}
      <a href="#logs-title">阶段记录</a>
    </nav>
    ${report ? `<section class="panel" aria-labelledby="draft-report-title"><h2 class="section-title" id="draft-report-title">草稿汇总报告</h2>
      <dl class="metadata">
        <div><dt>供货店铺</dt><dd>${e(report.shop_names.join('、') || '—')}</dd></div>
        <div><dt>草稿数</dt><dd class="num">${e(report.draft_success_count)}</dd></div>
        <div><dt>未入草稿箱</dt><dd class="num">${e(report.draft_failed_count)}</dd></div>
        <div><dt>价格带</dt><dd class="num">${e(report.price_range)}</dd></div>
        <div><dt>平均预估毛利率</dt><dd class="num">${report.shop_count ? e(report.avg_margin_pct) + '%' : '—'}</dd></div>
      </dl>
      ${report.warnings.length ? `<ul class="mb-0">${report.warnings.map(warning => `<li>${e(warning)}</li>`).join('')}</ul>` : ''}
    </section>` : ''}
    ${itemRows.length ? `<section class="panel" aria-labelledby="products-title"><h2 class="section-title" id="products-title">候选商品与 1688 货源</h2>
      ${table('候选商品与 1688 货源', ['抖音商品', '销量', '抖音售价', '1688 货源', '预估毛利', '筛选结果'], itemRows)}</section>` : ''}
    ${evidenceItems ? `<section class="panel" aria-labelledby="evidence-title"><h2 class="section-title" id="evidence-title">商品链接与截图</h2>
      ${evidenceItems}</section>` : ''}
    ${copyRows.length ? `<section class="panel" aria-labelledby="copy-title"><h2 class="section-title" id="copy-title">逐商品复制回执</h2>
      ${table('逐商品复制回执', ['1688 商品 ID', '复制结果', '抖店商品 ID', '说明'], copyRows)}</section>` : ''}
    ${batchRows.length ? `<section class="panel" aria-labelledby="batch-title"><h2 class="section-title" id="batch-title">草稿与上架批次</h2>
      ${table('草稿与上架批次', ['铺货批次', '目标店铺', '供货店铺', '状态', '草稿商品', '已授权商品', '核验上架'], batchRows)}</section>` : ''}
    ${publishReportPanel(data)}
    <section class="panel" aria-labelledby="logs-title"><h2 class="section-title" id="logs-title">阶段记录</h2>
      ${stageRows.length ? table('阶段记录', ['阶段', '状态', '时间', '执行用时', '设备等待', '记录'], stageRows)
        : '<p class="empty mb-0">任务启动后会在这里记录阶段结果与用时。</p>'}
    </section>
    </div>`);
}
