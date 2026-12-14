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
import type { TargetShopConfig } from '../domain/target-shops.js';
import { DOUDIAN_DEFAULTS } from '../domain/erp-config.js';
import { buildSupplierFailureSummary, type FailureSummaryEntry } from '../domain/failure-summary.js';
import type { CandidateItemRecord, DraftReportCopyItem, JobRecord, JobStatus, StageName } from '../types.js';

export interface ChildJobListSummary {
  total: number;
  done: number;
  attention: number;
  active: number;
}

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
  copy_off_shelf_count: '已复制为下架商品数', copy_audit_rejected_count: '审核驳回数',
  copy_under_review_count: '审核中数', copy_unverified_count: '待核实数', copy_failed_count: '复制失败数',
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
  'pending_confirm', 'queued', 'running', 'paused_captcha', 'awaiting_reconciliation', 'awaiting_publish_confirm',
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
const badge = (status: JobStatus, monitoring?: boolean) => {
  if (monitoring !== undefined) return monitoring
    ? '<span class="badge text-bg-info">正在同步复制结果</span>'
    : '<span class="badge text-bg-warning">等待同步复制结果</span>';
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
  return `<div class="item-evidence">
    <h3>商品链接与截图</h3>
    <div class="evidence-images">${figures}</div>
    ${pddQuotes ? `<h3 class="evidence-title">拼多多列表报价${pdd?.acceptance ? ' · 独立验收' : ''}</h3>
      ${prices ? `<ul class="evidence-list">${prices}</ul>` : '<p class="empty">暂无可展示的报价。</p>'}` : ''}
    ${sourcing ? `<h3 class="evidence-title">1688 图搜候选${sourcing.acceptance ? ' · 独立验收' : ''}</h3>
      ${offers ? `<ul class="evidence-list">${offers}</ul>` : '<p class="empty">暂无可展示的货源。</p>'}` : ''}
  </div>`;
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
    <nav aria-label="主导航" class="top-nav d-flex gap-3">
      <a href="/dashboard">任务列表</a>
      <a href="/dashboard/shops">店铺管理</a>
    </nav>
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
  shops?: TargetShopConfig[];
  hasPersistedShops?: boolean;
  shopNames?: ReadonlyMap<string, string>;
  childSummaryByParent?: ReadonlyMap<string, ChildJobListSummary>;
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
  const rawSelectedShops = options.values?.target_shop_ids;
  const selectedShopIds = new Set(
    Array.isArray(rawSelectedShops)
      ? rawSelectedShops.map(v => String(v))
      : typeof rawSelectedShops === 'string' && rawSelectedShops.trim()
        ? [rawSelectedShops.trim()]
        : (options.shops?.length === 1 ? [options.shops[0]!.id] : []),
  );
  const activeShops = options.shops ?? [];
  const rows = options.jobs.map(job => {
    const targetLimit = job.pipeline.find(step => step.module === 'M1_Discover')?.params.limit;
    const shortId = job.job_id.startsWith('board_') ? job.job_id.slice(0, 14) : job.job_id;
    const targetLabel = job.target_shop_id
      ? `<span class="badge text-bg-light border">${e(options.shopNames?.get(job.target_shop_id) ?? job.target_shop_id)}</span>`
      : job.fanout_config
        ? (() => {
            const summary = options.childSummaryByParent?.get(job.job_id);
            const count = job.fanout_config.target_shop_ids.length;
            if (!summary) return `<span class="badge text-bg-info">多店 ${e(count)} 家（共享选品中）</span>`;
            const parts = [
              `${summary.done} 完成`,
              ...(summary.attention ? [`${summary.attention} 待处理`] : []),
              ...(summary.active ? [`${summary.active} 进行中`] : []),
            ];
            return `<span class="badge text-bg-info">多店 ${e(count)} 家：${e(parts.join(' · '))}</span>`;
          })()
        : '';
    return `<tr>
      <th scope="row">
        <a class="task-link" href="${detailUrl(job.job_id)}">${e(titleFor(job))}</a> ${targetLabel}
        <div class="task-meta">首轮目标 <span class="num">${e(targetLimit ?? '—')}</span> 款 · <span class="font-monospace">${e(shortId)}</span></div>
      </th>
      <td>${badge(job.status, job.copy_monitoring)}</td>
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
          <fieldset class="steps-fieldset mb-3">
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
              <div class="field mb-3" data-top-n-field${options.values?.copy_mode === 'matched_offers' ? ' hidden' : ''}><label class="form-label" for="top-n">每家供货店复制数量（N）</label>
                <input class="form-control" id="top-n" type="number" name="top_n" min="1" max="100" step="1" value="${value('top_n', 30)}" data-error="top-n-error">
                <div id="top-n-error" class="error-msg">请填写 1 至 100 之间的整数。</div></div>
              ${(options.hasPersistedShops || activeShops.length > 0) ? `<fieldset class="mb-3" data-target-shops data-has-persisted-shops="${options.hasPersistedShops ? 'true' : 'false'}">
                <legend class="form-label">上架目标店铺</legend>
                ${hidden('target_shop_selection', 'yes')}
                ${activeShops.length ? activeShops.map(shop => {
                  const shopPermHint = !shop.allow_publish ? '仅草稿' : shop.allow_auto ? '可自动上架' : '可正式上架';
                  return `<div class="form-check">
                  <input class="form-check-input" type="checkbox" id="shop-${e(shop.id)}" name="target_shop_ids" value="${e(shop.id)}" data-allow-publish="${shop.allow_publish}" data-allow-auto="${shop.allow_auto}" data-shop-label="${e(shop.display_name)}"${selectedShopIds.has(shop.id) ? ' checked' : ''}>
                  <label class="form-check-label" for="shop-${e(shop.id)}">${e(shop.display_name)}${shop.erp_shop_name && shop.erp_shop_name !== shop.display_name ? ` <small class="text-body-secondary">（${e(shop.erp_shop_name)}）</small>` : ''} <small class="text-body-secondary">· ${e(shopPermHint)}</small></label>
                </div>`;
                }).join('') : '<p class="small text-danger mb-1">暂无可用目标店铺，请先在「店铺管理」添加并扫码绑定。</p>'}
                <div id="target-shops-error" class="error-msg" aria-live="polite" data-target-shops-error></div>
                <div class="form-text"><a href="/dashboard/shops">前往店铺管理</a></div>
              </fieldset>` : ''}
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
  const site: BrowserAuthSite[] = status.shops?.length ? ['1688'] : ['1688', 'doudian'];
  const badges = [
    ...site.map(key => {
      const entry = status.sites[key];
      const label = entry?.label ?? key;
      return `<div class="d-flex align-items-center gap-2"><span>${e(label)}</span><span class="badge text-bg-${entry?.loggedIn ? 'success' : 'warning'}" data-logged-in="${entry?.loggedIn === true}" data-browser-auth-badge="${key}">${entry?.loggedIn ? '已登录' : '未登录'}</span><small class="text-body-secondary" data-browser-auth-reason="${key}">${e(entry?.reason ?? '')}</small></div>`;
    }),
    ...(status.shops ?? []).map(shop => `<div class="d-flex align-items-center gap-2"><span>店铺「${e(shop.displayName)}」${!shop.enabled ? '<small class="text-body-secondary">（已停用）</small>' : ''}</span><span class="badge text-bg-${shop.loggedIn && shop.browserConnected ? 'success' : 'warning'}" data-shop-connected="${shop.browserConnected}" data-shop-logged-in="${shop.loggedIn === true}" data-browser-auth-shop="${e(shop.shopId)}">${shop.browserConnected ? (shop.loggedIn ? '已登录' : '未登录') : '未启动'}</span><small class="text-body-secondary" data-browser-auth-shop-reason="${e(shop.shopId)}">${e(shop.reason ?? '')}</small></div>`),
  ].join('');
  const buttons = [
    ...site.map(key => `<form method="post" action="/dashboard/browser-auth/open" data-open-browser-auth-form>
      <input type="hidden" name="site" value="${key}">${jobId ? hidden('job_id', jobId) : ''}<input type="hidden" name="return_to" value="${jobId ? detailUrl(jobId) : '/dashboard'}">
      <button class="btn btn-sm btn-outline-secondary" type="submit">打开 ${key === '1688' ? '1688' : '抖店'} 登录</button></form>`),
    ...(status.shops ?? []).map(shop => `<form method="post" action="/dashboard/browser-auth/open" data-open-browser-auth-form>
      <input type="hidden" name="site" value="doudian"><input type="hidden" name="shop_id" value="${e(shop.shopId)}">${jobId ? hidden('job_id', jobId) : ''}<input type="hidden" name="return_to" value="${jobId ? detailUrl(jobId) : '/dashboard'}">
      <button class="btn btn-sm btn-outline-secondary" type="submit">打开 ${e(shop.displayName)} 登录</button></form>`),
  ].join('');
  return `<section class="border rounded p-3 mb-3" data-browser-connected="${status.browserConnected}" data-browser-auth-box aria-label="浏览器登录检查">
    <div class="d-flex flex-wrap justify-content-between align-items-start gap-2"><div><h3 class="h6 mb-2">浏览器登录检查</h3><div class="d-flex flex-column gap-1" data-browser-auth-sites>${badges}</div></div>
      <div class="d-flex gap-2 flex-wrap">${buttons}<button type="button" class="btn btn-sm btn-outline-primary" data-refresh-browser-auth>重新检测</button></div></div>
  </section>`;
}

export function shopsPage(options: {
  shops: TargetShopConfig[];
  mock: boolean;
  executionMode?: ExecutionMode;
  browserAuth?: BrowserAuthStatus;
  canPersist: boolean;
  canSync: boolean;
  error?: string;
  notice?: string;
  addValues?: Record<string, unknown>;
  editShopId?: string;
  editValues?: Record<string, unknown>;
}) {
  const authByShopId = new Map((options.browserAuth?.shops ?? []).map(entry => [entry.shopId, entry]));
  const pending = options.shops.filter(shop => shop.status === 'pending');
  const active = options.shops.filter(shop => shop.status === 'active');

  const pendingCards = pending.map(shop => `<div class="border rounded p-3 mb-2 d-flex flex-wrap justify-content-between align-items-center gap-3">
    <div>
      <div class="fw-semibold">${e(shop.display_name)} <span class="badge text-bg-warning">待扫码绑定</span></div>
      <div class="small text-body-secondary">端口 <span class="font-monospace">${e(shop.chrome_cdp_url)}</span> · 目录 <span class="font-monospace">${e(shop.chrome_profile_dir)}</span></div>
      <div class="small text-body-secondary mt-1">1. 在打开的 Chrome 窗口登录抖店商家后台与超级店长搬家；2. 点击「同步店铺信息」完成绑定。</div>
    </div>
    <div class="d-flex gap-2 flex-wrap">
      <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/open" data-submit-lock>
        <button class="btn btn-sm btn-outline-secondary" type="submit">打开登录页</button>
      </form>
      <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/sync" data-submit-lock>
        <button class="btn btn-sm btn-primary" type="submit"${!options.canSync && !options.mock ? ' disabled' : ''}>同步店铺信息</button>
      </form>
      <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/delete" data-submit-lock>
        <button class="btn btn-sm btn-outline-danger" type="submit">删除</button>
      </form>
    </div>
  </div>`).join('');

  const activeRows = active.map(shop => {
    const auth = authByShopId.get(shop.id);
    const editing = options.editShopId === shop.id ? options.editValues : undefined;
    const editDisplayName = editing?.display_name !== undefined ? String(editing.display_name) : shop.display_name;
    const editEnabled = editing ? editing.enabled === 'yes' : shop.enabled;
    const editAllowPublish = editing ? editing.allow_publish === 'yes' : shop.allow_publish;
    const editAllowAuto = editing ? editing.allow_auto === 'yes' : shop.allow_auto;
    const authBadge = auth
      ? `<span class="badge text-bg-${auth.loggedIn && auth.browserConnected ? 'success' : 'warning'}" data-shop-connected="${auth.browserConnected}" data-shop-logged-in="${auth.loggedIn === true}" data-browser-auth-shop="${e(shop.id)}">${auth.browserConnected ? (auth.loggedIn ? '已登录' : '未登录') : '未启动'}</span>`
      : `<span class="badge text-bg-secondary" data-shop-connected="false" data-shop-logged-in="false" data-browser-auth-shop="${e(shop.id)}">—</span>`;
    return `<tr>
      <th scope="row">
        <div class="fw-semibold">${e(shop.erp_shop_name)}</div>
        <div class="small font-monospace text-body-secondary">${e(shop.id)}${shop.cjdz_shop_id ? ` · 搬家ID ${e(shop.cjdz_shop_id)}` : ''}</div>
      </th>
      <td>
        <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/update" class="d-flex flex-wrap gap-2 align-items-center" data-shop-settings-form data-submit-lock>
          <input class="form-control form-control-sm" style="max-width:11rem" name="display_name" value="${e(editDisplayName)}" required aria-label="店铺备注名称">
          <div class="form-check form-check-inline mb-0">
            <input class="form-check-input" type="checkbox" id="en-${e(shop.id)}" name="enabled" value="yes"${editEnabled ? ' checked' : ''}>
            <label class="form-check-label small" for="en-${e(shop.id)}">启用</label>
          </div>
          <div class="form-check form-check-inline mb-0">
            <input class="form-check-input" type="checkbox" id="pub-${e(shop.id)}" name="allow_publish" value="yes"${editAllowPublish ? ' checked' : ''}>
            <label class="form-check-label small" for="pub-${e(shop.id)}">正式上架</label>
          </div>
          <div class="form-check form-check-inline mb-0">
            <input class="form-check-input" type="checkbox" id="auto-${e(shop.id)}" name="allow_auto" value="yes"${editAllowAuto ? ' checked' : ''}>
            <label class="form-check-label small" for="auto-${e(shop.id)}">自动上架</label>
          </div>
          <button class="btn btn-sm btn-outline-primary" type="submit">保存</button>
        </form>
      </td>
      <td class="text-nowrap small font-monospace">${e(shop.chrome_cdp_url)}</td>
      <td class="text-nowrap">${authBadge}<div class="small text-body-secondary" data-browser-auth-shop-reason="${e(shop.id)}">${e(auth?.reason ?? '')}</div></td>
      <td class="text-nowrap">
        <div class="d-flex gap-2 flex-wrap">
          <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/open" data-submit-lock>
            <button class="btn btn-sm btn-outline-secondary" type="submit">打开登录页</button>
          </form>
          <form method="post" action="/dashboard/shops/${encodeURIComponent(shop.id)}/sync" data-submit-lock>
            <button class="btn btn-sm btn-outline-secondary" type="submit"${!options.canSync && !options.mock ? ' disabled' : ''}>重新同步</button>
          </form>
        </div>
      </td>
    </tr>`;
  });

  return page('店铺管理', `
    <nav aria-label="所在位置"><a class="back-link" href="/dashboard">返回任务列表</a></nav>
    <div class="page-heading">
      <h1>目标店铺管理</h1>
      <span class="mode">${environmentLabels[options.executionMode ?? (options.mock ? 'mock' : 'live')]}</span>
    </div>
    ${options.error ? alert(options.error) : ''}
    ${options.notice ? `<div class="alert alert-success" role="status">${e(options.notice)}</div>` : ''}
    <section class="panel detail-summary" aria-labelledby="add-shop-title">
      <h2 id="add-shop-title" class="mb-2">新增目标店铺</h2>
      <p class="small text-body-secondary mb-3">系统为每个店铺分配独立的本机 Chrome Profile 与端口。添加后在打开的窗口完成抖店后台与超级店长搬家扫码登录，再点击同步绑定真实店铺身份。</p>
      <form method="post" action="/dashboard/shops/add" class="d-flex flex-wrap gap-2 align-items-end" data-submit-lock>
        <div class="field">
          <label class="form-label" for="new-shop-name">备注名称（可选）</label>
          <input class="form-control" id="new-shop-name" name="display_name" maxlength="64" placeholder="例如 男装二店" value="${e(options.addValues?.display_name ?? '')}">
        </div>
        <button class="btn btn-primary" type="submit"${!options.canPersist ? ' disabled' : ''}>添加店铺并打开登录浏览器</button>
      </form>
      ${!options.canPersist ? '<p class="small text-body-secondary mt-2 mb-0">当前运行模式未指定 shops.json 持久化文件，仅使用环境变量配置。</p>' : ''}
    </section>
    ${pending.length ? `<section class="panel detail-summary" aria-labelledby="pending-shops-title">
      <h2 id="pending-shops-title" class="mb-3">待扫码绑定店铺</h2>
      ${pendingCards}
    </section>` : ''}
    <section class="panel" aria-labelledby="active-shops-title" data-browser-auth-box data-browser-connected="${options.browserAuth?.browserConnected ?? false}">
      <div class="panel-header">
        <h2 id="active-shops-title">已绑定店铺（${e(active.length)}）</h2>
        ${!options.mock && options.browserAuth ? '<button type="button" class="btn btn-sm btn-outline-primary" data-refresh-browser-auth>重新检测登录状态</button>' : ''}
      </div>
      ${activeRows.length
        ? table('已绑定店铺', ['平台店铺身份', '备注与权限设置', 'Chrome CDP', '登录状态', '操作'], activeRows)
        : '<p class="empty mb-0">暂未绑定活跃店铺。上方添加店铺并同步后，新建任务即可勾选多店上架。</p>'}
    </section>
  `);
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
  { secondary = false, danger = false, confirmation = '' } = {}) {
  const variant = danger ? 'btn-outline-danger' : secondary ? 'btn-outline-secondary' : 'btn-primary';
  return `<form method="post" action="${detailUrl(job.job_id)}/action" aria-label="${e(label)}" data-submit-lock>
    ${hidden('action', action)}${Object.entries(params).map(([key, value]) => hidden(key, value)).join('')}
    ${confirmation ? `<label class="form-check mb-2"><input class="form-check-input" type="checkbox" name="ack" value="yes" required>
      <span class="form-check-label">${e(confirmation)}</span></label>` : ''}
    <button class="btn ${variant}" type="submit">${e(label)}</button>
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
      <form class="mt-3" method="post" action="${detailUrl(data.job.job_id)}/reconcile-publish" aria-label="提交上架对账结果" data-reconcile-publish-form data-submit-lock>
        ${hidden('batch_id', batch.batch_id)}
        ${items.map((item, i) => `<fieldset class="receipt-item" data-pub-row="${i}">
          ${hidden('draft_id_' + i, item.draft_id)}
          <legend>草稿商品 <span class="font-monospace">${e(item.draft_id)}</span>（${e(item.status === 'failed' ? '待重提失败' : '待核实')}）</legend>
          <p class="small text-body-secondary mb-2">当前依据：${formatItemEvidence(item)}</p>
          <div class="row g-2">
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-decision-${e(batch.batch_id)}-${i}">对账结论</label>
              <select id="pub-decision-${e(batch.batch_id)}-${i}" name="decision_${i}" class="form-select mt-1" data-pub-decision="${i}">
                <option value="">暂不处理</option>
                <option value="published"${decisionSelected(i, 'published')}>确认已上架</option>
                <option value="failed"${decisionSelected(i, 'failed')}>明确失败（不可重提）</option>
                <option value="failed_retryable"${decisionSelected(i, 'failed_retryable')}>明确失败（允许重试）</option>
                <option value="not_submitted"${decisionSelected(i, 'not_submitted')}>确认未提交（可重试）</option>
              </select>
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-product-${e(batch.batch_id)}-${i}">实际抖店商品 ID</label>
              <input id="pub-product-${e(batch.batch_id)}-${i}" name="product_id_${i}" class="form-control mt-1" value="${val('product_id_' + i)}" data-pub-product="${i}">
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-reason-${e(batch.batch_id)}-${i}">未上架原因</label>
              <input id="pub-reason-${e(batch.batch_id)}-${i}" name="reason_${i}" class="form-control mt-1" value="${val('reason_' + i)}" data-pub-reason="${i}">
            </div>
            <div class="col-md-3 field">
              <label class="form-label-sm d-block" for="pub-evidence-${e(batch.batch_id)}-${i}">核验依据</label>
              <input id="pub-evidence-${e(batch.batch_id)}-${i}" name="evidence_${i}" class="form-control mt-1" value="${val('evidence_' + i)}" data-pub-evidence="${i}">
            </div>
          </div>
        </fieldset>`).join('')}
        <p class="form-text">确认为已上架时填写实际抖店商品 ID 和核验依据；确认为失败时填写未上架原因和核验依据。</p>
        <div class="error-msg mb-2" aria-live="polite" data-reconcile-publish-error></div>
        <button class="btn btn-primary" type="submit">保存逐件对账结果</button>
      </form>
    </details>`;
  }).join('');
}

function availableActions(
  data: Detail,
  publishEnabled: boolean,
  mock: boolean,
  reconcilePublishErrorBatchId?: string,
  reconcilePublishValues?: Record<string, unknown>,
) {
  const { job, steps, batches, items } = data;
  const latest = steps.at(-1);
  const action = (name: string, label: string, params?: Record<string, unknown>, secondary = false, danger = false) =>
    actionForm(job, name, label, params, { secondary, danger });
  const canTerminate = !batches.some(batch => batch.confirmed_at);
  const m5aStep = job.pipeline.find(step => step.module === 'M5a_Draft');
  const isDoudianOfferCopy =
    m5aStep?.params.erp === 'doudian' &&
    (m5aStep.params.copy_mode === 'matched_offers' || m5aStep.params.copy_mode === 'shop_top_offers');
  switch (job.status) {
    case 'pending_confirm':
      return action('confirm_job', '确认并开始') + action('cancel_job', '取消任务', {}, true);
    case 'queued':
      return canTerminate ? action('cancel_job', '取消排队', {}, true) : '';
    case 'running':
      return canTerminate ? action('cancel_job', '终止任务', {}, false, true) : '';
    case 'failed': {
      const terminate = canTerminate ? action('cancel_job', '终止任务', {}, false, true) : '';
      if (data.failure_id !== undefined && job.pipeline[job.current_step]?.module === 'M1_Discover' && items.length > 0) {
        const partialLabel = job.current_step + 1 < job.pipeline.length
          ? `按现有 ${items.length} 款继续后续阶段`
          : `按现有 ${items.length} 款结束选品`;
        const partial = action('proceed_partial_discovery', partialLabel, { review_id: data.failure_id });
        if (data.discovery_progress && Date.now() >= data.discovery_progress.deadline_ms) {
          return `<div class="d-flex flex-wrap align-items-end gap-3">${discoveryExtensionForm(job, data.failure_id)}${partial}${terminate}</div>`;
        }
        return partial + action('retry_failed', '继续补足选品', { review_id: data.failure_id }, true) + terminate;
      }
      if (data.failure_id !== undefined && data.discovery_progress && Date.now() >= data.discovery_progress.deadline_ms &&
          (job.pipeline[job.current_step]?.module === 'M1_Discover' || data.retry_discovery)) {
        return `<div class="d-flex flex-wrap align-items-end gap-3">${discoveryExtensionForm(job, data.failure_id)}${terminate}</div>`;
      }
      return (data.failure_id === undefined ? '' : action('retry_failed',
        data.retry_discovery ? '继续补足选品' : job.error_msg === ANDROID_SCREEN_ASLEEP_MESSAGE ? '已解锁，继续执行' : '已处理，继续执行',
        { review_id: data.failure_id })) + terminate;
    }
    case 'paused_captcha': {
      const pause = data.pause;
      if (!pause && latest?.status !== 'paused_captcha') return '';
      const params = { step_index: pause?.step_index ?? job.current_step, pause_id: pause?.pause_id ?? latest!.id };
      const reason = pause?.reason ?? parseRecord(latest?.summary_json).reason;
      const label = reason === 'android_unlock_required' ? '已解锁，继续执行' : '已处理，继续执行';
      return action('resume_captcha', label, params) +
        (canTerminate ? action('cancel_job', '终止任务', params, false, true) : '');
    }
    case 'awaiting_publish_confirm': {
      const eligible = batches.filter(batch => batch.status === 'drafted' || batch.status === 'confirmed');
      const params = { batch_ids: eligible.map(batch => batch.batch_id).join(' ') };
      const drifts = data.publish_scope_drifts;
      const authByBatch = new Map(data.publish_authorizations.map(auth => [auth.batch_id, auth]));
      const confirmationText = '我已核对目标店铺、批次与勾选商品范围，确认正式发布至店铺。';
      const publishForm = eligible.length > 0
        ? `<form method="post" action="${detailUrl(job.job_id)}/action" aria-label="${e(mock ? '确认模拟上架' : '确认正式上架')}" data-confirm-publish-form data-submit-lock>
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
                  const checked = checkedSet ? checkedSet.has(draftId) : true;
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
            <div class="error-msg mb-2" aria-live="polite" data-confirm-publish-error></div>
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
      if (!latest) return '';
      if (job.copy_monitoring) return action('refresh_draft_receipts', '立即同步复制结果', { review_id: latest.id });
      return (isDoudianOfferCopy ? action('refresh_draft_receipts', '重新同步并继续监测', { review_id: latest.id }) : '') +
        action('finalize_draft_report', '直接生成最终报告并结束', { review_id: latest.id }, isDoudianOfferCopy);
    case 'done': {
      if (!latest || !isDoudianOfferCopy) return '';
      const hasM5bActivity = batches.some(
        batch => batch.status === 'confirmed' || batch.status === 'publishing' || batch.status === 'published',
      );
      if (hasM5bActivity) return '';
      const report = data.draft_report;
      const hasRefreshable = (report?.copy_under_review_count ?? 0) > 0 || (report?.copy_unverified_count ?? 0) > 0;
      return hasRefreshable
        ? action('refresh_draft_receipts', '重新查询复制结果', { review_id: latest.id }, true)
        : '';
    }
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
  reconcilePublishErrorBatchId?: string;
  reconcilePublishValues?: Record<string, unknown>;
  continueValues?: Record<string, unknown>;
  browserAuth?: BrowserAuthStatus;
  canOpen1688?: boolean;
  sourcingBrowserOpened?: boolean;
  evidence?: ReadonlyMap<string, ItemEvidence[]>;
  shopNames?: ReadonlyMap<string, string>;
  shops?: TargetShopConfig[];
  hasPersistedShops?: boolean;
}) {
  const { job, steps, items, batches, shops, draft_report: report, child_jobs: childJobs, parent_job: parentJob } = data;
  const shopLabel = (id: string | null | undefined) => id ? (options.shopNames?.get(id) && options.shopNames.get(id) !== id ? `${options.shopNames.get(id)}（${id}）` : id) : '—';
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
      options.reconcilePublishErrorBatchId,
      options.reconcilePublishValues,
    )
    : '';
  const latest = steps.at(-1);
  const latestSummary = parseRecord(latest?.summary_json);
  const lastStep = (moduleName: StageName, status: string) =>
    [...steps].reverse().find(step => step.module_name === moduleName && step.status === status);
  const monitor = ['awaiting_reconciliation', 'queued', 'running'].includes(job.status) ? data.copy_monitor : undefined;
  const reason = job.copy_monitoring === false && !monitor ? '已提交复制。同步将查询原任务的结果，不会重复提交这些商品。'
    : job.copy_monitoring && latestSummary.copy_monitoring && !job.error_msg?.includes('失败') ? ''
    : job.error_msg ?? (job.status === 'paused_captcha' ? (latestSummary.message ?? '任务暂停，等待人工处理。') : '');
  const doneModules = new Set(job.pipeline.map(step => step.module));
  const canContinue = job.status === 'done' && job.current_step === job.pipeline.length && !doneModules.has('M5a_Draft') &&
    job.fanout_config === null && job.parent_job_id === null;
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
        const activeContinueShops = options.shops ?? [];
        const selectedContinueTarget = typeof values.target_shop_id === 'string' && values.target_shop_id.trim()
          ? values.target_shop_id.trim()
          : (activeContinueShops.length === 1 ? activeContinueShops[0]!.id : '');
        const continueTargetBlock = job.target_shop_id
          ? `<fieldset class="mb-3" data-target-shops data-has-persisted-shops="${options.hasPersistedShops ? 'true' : 'false'}" data-bound-shop-id="${e(job.target_shop_id)}">
              <legend class="form-label">上架目标店铺</legend>
              <p class="small text-body-secondary mb-0">已绑定目标店铺：${e(shopLabel(job.target_shop_id))}</p>
            </fieldset>`
          : (options.hasPersistedShops || activeContinueShops.length > 0)
            ? `<fieldset class="mb-3" data-target-shops data-has-persisted-shops="${options.hasPersistedShops ? 'true' : 'false'}">
                <legend class="visually-hidden">上架目标店铺</legend>
                ${hidden('target_shop_selection', 'yes')}
                ${activeContinueShops.length > 0
                  ? `<div class="field">
                      <label class="form-label" for="continue-target-shop">上架目标店铺</label>
                      <select class="form-select" id="continue-target-shop" name="target_shop_id">
                        ${activeContinueShops.length > 1 ? `<option value=""${selectedContinueTarget === '' ? ' selected' : ''}>请选择目标店铺</option>` : ''}
                        ${activeContinueShops.map(shop => {
                          const shopPermHint = !shop.allow_publish ? '仅草稿' : shop.allow_auto ? '可自动上架' : '可正式上架';
                          return `<option value="${e(shop.id)}" data-allow-publish="${shop.allow_publish}" data-allow-auto="${shop.allow_auto}" data-shop-label="${e(shop.display_name)}"${selectedContinueTarget === shop.id ? ' selected' : ''}>${e(shop.display_name)}${shop.erp_shop_name && shop.erp_shop_name !== shop.display_name ? `（${e(shop.erp_shop_name)}）` : ''} · ${e(shopPermHint)}</option>`;
                        }).join('')}
                      </select>
                    </div>`
                  : '<p class="small text-danger mb-1">暂无可用目标店铺，请先在「店铺管理」添加并扫码绑定。</p>'}
                <div id="continue-target-shop-error" class="error-msg" aria-live="polite" data-target-shops-error></div>
                <div class="form-text"><a href="/dashboard/shops">前往店铺管理</a></div>
              </fieldset>`
            : '';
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
          <div class="field mb-3" data-top-n-field${chosenCopyMode === 'matched_offers' ? ' hidden' : ''}><label class="form-label" for="continue-top-n">每家供货店复制数量（N）</label><input class="form-control" id="continue-top-n" type="number" name="top_n" min="1" max="100" step="1" value="${e(continueTopN)}" data-error="continue-top-n-error"><div id="continue-top-n-error" class="error-msg">请填写 1 至 100 之间的整数。</div></div>
          ${continueTargetBlock}
          <fieldset class="mb-3" data-publish-policy><legend class="form-label">上架策略</legend>
            ${Object.entries(publishPolicyLabels).map(([policy, label]) => `<div class="form-check"><input class="form-check-input" type="radio" id="continue-publish-${policy}" name="publish_policy" value="${policy}"${chosenPolicy === policy ? ' checked' : ''}${policy !== 'draft_only' && !options.publishEnabled ? ' disabled' : ''}>
              <label class="form-check-label" for="continue-publish-${policy}">${e(policy === 'manual_review' && options.mock ? '人工审批后模拟上架' : policy === 'auto' && options.mock ? '自动模拟上架' : label)}</label></div>`).join('')}
            ${options.publishEnabled ? '' : '<div class="form-text">当前环境仅支持保留草稿。</div>'}</fieldset>
          <div hidden data-continue-gate><p role="status" class="mb-2"></p><button type="button" class="btn btn-outline-primary" data-check-login>去检查登录</button></div>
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

  const logLabel = (status: string, summary: Record<string, unknown>) =>
    summary.copy_monitoring ? '自动监测中' : summary.refresh_copy_status ? '同步复制结果' : logStatuses[status] ?? status;
  const stageGroups = new Map<string, typeof steps>();
  for (const step of steps) {
    const name = String(step.module_name);
    if (!stageGroups.has(name)) stageGroups.set(name, []);
    stageGroups.get(name)!.push(step);
  }
  const stageRows = (group: typeof steps) => group.map(step => {
    const summary = parseRecord(step.summary_json);
    return `<tr>
      <th scope="row" class="text-nowrap">${e(stageName(String(step.module_name)))}</th>
      <td class="text-nowrap">${e(logLabel(String(step.status), summary))}</td>
      <td class="text-nowrap">${time(step.created_at)}</td>
      <td class="text-nowrap">${duration(summary.stage_ms)}</td>
      <td class="text-nowrap">${duration(summary.device_queue_ms)}</td>
      <td>${Object.keys(summary).length || step.screenshot_path ? `<details data-record-key="step-${e(step.id)}">
        <summary>查看记录</summary>
        ${Object.entries(summaryLabels).filter(([key]) => summary[key] !== undefined).map(([key, label]) => {
          const value = String(summary[key]);
          return `<div>${label}：${e(key === 'stop_reason' ? stopReasons[value] ?? value : value)}</div>`;
        }).join('')}
        ${step.screenshot_path ? `<a href="${link}/image/step/${e(step.id)}" target="_blank" rel="noopener">打开现场截图</a>` : ''}
        <details data-record-key="raw-${e(step.id)}"><summary>原始记录</summary><pre>${e(JSON.stringify(summary, null, 2))}</pre></details>
      </details>` : '—'}</td>
    </tr>`;
  });
  const stageHistory = Array.from(stageGroups, ([name, group]) => {
    const last = group.at(-1)!;
    const summaries = group.map(step => parseRecord(step.summary_json));
    const result = summaries.at(-1)!;
    const times = summaries.flatMap(row => typeof row.stage_ms === 'number' ? [row.stage_ms] : []);
    const counts = Object.entries(summaryLabels).filter(([key]) => typeof result[key] === 'number' && result[key] !== 0)
      .slice(0, 3).map(([key, label]) => `${label} ${e(result[key])}`).join(' · ');
    return `<details class="record-group" data-record-key="stage-${e(name)}"><summary><strong>${e(stageName(name))}</strong> · ${e(logLabel(String(last.status), result))}
      <span class="small text-body-secondary"> ${group.length} 条 · 累计用时 ${duration(times.length ? times.reduce((total, ms) => total + ms, 0) : null)} ${counts}</span></summary>
      ${table(stageName(name), ['阶段', '状态', '时间', '执行用时', '设备等待', '记录'], stageRows(group))}</details>`;
  }).join('');
  const byShop = job.pipeline.find(step => step.module === 'M5a_Draft')?.params.copy_mode !== 'matched_offers';
  const publications = data.publish_report?.items ?? data.publish_items;
  const publishLabels: Record<string, string> = { published: '已上架', failed: '上架失败', pending: '待提交', submitted: '待核验', unverified: '待核实' };
  const statuses = new Set<string>();
  const pageSize = 20;
  const productRows = (copies: DraftReportCopyItem[]) => items.map((item, index) => {
    const shop = shops.find(shop => shop?.shop_id === item.supplier_shop_id);
    const offerId = item.source_1688_offer_id;
    const related = copies.filter(row => byShop ? item.supplier_shop_id && row.shop_id === item.supplier_shop_id
      : offerId && row.source_id === offerId).map(row => ({
      row, publication: row.product_id ? publications.find(entry => entry.draft_id === row.product_id &&
        !batches.some(batch => batch.batch_id === entry.batch_id && row.shop_id && batch.supplier_shop_id !== row.shop_id)) : undefined,
    }));
    const publishedCount = related.filter(entry => entry.publication?.status === 'published').length;
    const failed = related.some(({row, publication}) => ['failed', 'audit_rejected'].includes(row.status) || publication?.status === 'failed');
    const decision = itemStatuses[item.filter_decision] ?? item.filter_decision;
    const excluded = !['qualified', 'pending'].includes(item.filter_decision);
    const first = related[0];
    const copiedCount = related.filter(({row}) => row.status === 'draft' || row.status === 'off_shelf').length;
    const state = item.sourcing_status === 'failed' ? '图搜失败' : excluded ? '已淘汰'
      : publishedCount ? (byShop ? '供货店已上架' : '已上架')
      : byShop && failed ? '供货店有异常'
      : byShop && copiedCount ? '供货店已复制'
      : first?.publication ? publishLabels[first.publication.status] ?? first.publication.status
      : first ? copyStatus(first.row)[0] : decision;
    const aggregate = state === '供货店已上架' ? publishedCount : state === '供货店已复制' ? copiedCount : 0;
    statuses.add(state);
    const supplier = shop ? shopLink(shop.shop_url, shop.shop_name ?? shop.shop_id) : e(item.supplier_shop_id ?? '—');
    const titleLink = productLink(douyinProductUrl(item.douyin_item_id), item.douyin_title);
    const margin = item.estimated_margin === null ? '—' : (100 * item.estimated_margin).toFixed(1) + '%';
    const detailId = `product-${encodeURIComponent(item.item_id)}`;
    const content = `<div class="product-content">
      <p>拼多多底价 ${item.pdd_floor_price === null ? '—' : `¥${e(item.pdd_floor_price)}`} · 1688 货源 ${supplier}
      ${item.source_1688_price === null ? '' : `¥${e(item.source_1688_price)}`} ${is1688OfferId(offerId) ? offerLink(offerId, '查看货源商品') : ''}</p>
      <p>图搜 ${{matched:'已匹配', no_supplier:'未找到供货商', failed:'失败', pending:'待处理'}[item.sourcing_status]} · 筛选 ${e(decision)} ${e(item.error_msg ?? '')}</p>
      ${item.douyin_detail_screenshot_path ? `<a href="${douyinDetailImageUrl(link, item)}" target="_blank" rel="noopener">手机原始截图</a>` : '未保存手机原始截图'}
      ${itemEvidence(item, options.evidence?.get(item.item_id) ?? [], link)}
      ${related.length ? `<h3>${byShop ? '供货店铺货结果（含同店其他款）' : '匹配货源铺货结果'}</h3>
      <ul class="list-group">${related.map(({row, publication}) => `<li class="list-group-item">
        ${is1688OfferId(row.source_id) ? offerLink(row.source_id, row.source_id) : e(row.source_id)} ${copyStatusBadge(row)} ${e(row.detail ?? '')}
        ${row.product_id ? `<div>抖店商品 ID ${e(row.product_id)}</div>` : ''}
        ${publication ? `<div>${e(publishLabels[publication.status] ?? publication.status)} ${e(publication.douyin_product_id ?? '')} ${e(publication.failure_reason ?? publication.evidence_detail ?? '')}</div>` : ''}
      </li>`).join('')}</ul>` : ''}</div>`;
    const search = [item.douyin_title, item.douyin_item_id, shop?.shop_name, item.supplier_shop_id, offerId,
      ...related.flatMap(({row, publication}) => [row.source_id, row.product_id, publication?.douyin_product_id])].join(' ');
    return `<tr data-product-status="${e(state)}" data-product-search="${e(search)}"${index >= pageSize ? ' hidden' : ''}>
      <th scope="row"><div class="product"><a href="${link}/image/item/${encodeURIComponent(item.item_id)}" target="_blank" rel="noopener" aria-label="打开图搜用图">
        <img width="48" height="48" loading="lazy" src="${link}/image/item/${encodeURIComponent(item.item_id)}" alt=""></a>
        <div>${titleLink}<div class="small text-body-secondary">销量 ${e(item.douyin_sales)}</div></div></div></th>
      <td>${supplier}</td>
      <td class="text-nowrap num" data-label="货源价">${item.source_1688_price === null ? '—' : `¥${e(item.source_1688_price)}`}</td>
      <td class="text-nowrap num" data-label="抖音价">¥${e(item.douyin_price)}</td>
      <td class="text-nowrap num" data-label="毛利">${margin}</td>
      <td class="text-nowrap">${!byShop && first && !first.publication && !excluded ? copyStatusBadge(first.row)
        : `<span class="badge text-bg-${excluded ? 'secondary' : publishedCount ? 'success' : failed || item.sourcing_status === 'failed' ? 'danger' : 'light'}">${e(state)}${aggregate ? ` ${aggregate} / ${related.length}` : ''}</span>`}
        ${excluded ? `<div class="small text-body-secondary">${e(decision)}</div>` : ''}</td>
      <td><button type="button" class="btn btn-sm btn-outline-secondary text-nowrap" id="toggle-${detailId}" data-product-toggle aria-controls="${detailId}" aria-expanded="false" aria-label="商品详情 · ${e(item.douyin_title)}">展开详情</button></td>
    </tr><tr id="${detailId}" class="product-detail" hidden><td colspan="7">${content}</td></tr>`;
  });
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
  const shopMetaMap = new Map(shops.filter(Boolean).map(s => [s!.shop_id, { name: s!.shop_name ?? s!.shop_id, url: s!.shop_url }]));
  const attemptShopBySource = new Map<string, string>();
  const itemShopByOffer = new Map<string, string>();
  const titleByOffer = new Map<string, string>();
  for (const item of items) {
    if (item.source_1688_offer_id && item.supplier_shop_id) {
      itemShopByOffer.set(item.source_1688_offer_id, item.supplier_shop_id);
    }
    if (item.source_1688_offer_id && item.douyin_title) {
      titleByOffer.set(item.source_1688_offer_id, item.douyin_title);
    }
  }
  const reconstructAttemptCopyItems = (): DraftReportCopyItem[] => {
    const out: DraftReportCopyItem[] = [];
    for (const attempt of data.draft_attempts) {
      const attemptShopId = String(attempt.shop_id ?? '');
      const shopName = shopMetaMap.get(attemptShopId)?.name ?? null;
      let sourceIds: string[] = [];
      try {
        const parsed = JSON.parse(String(attempt.source_ids));
        if (Array.isArray(parsed)) sourceIds = parsed.filter((id): id is string => typeof id === 'string');
      } catch { /* ignore malformed source_ids */ }
      for (const sourceId of sourceIds) {
        if (attemptShopId) attemptShopBySource.set(sourceId, attemptShopId);
      }
      if (attempt.receipt) {
        const rec = parseRecord(attempt.receipt);
        const recItems = Array.isArray(rec.items) ? rec.items : [];
        for (const raw of recItems) {
          if (!raw || typeof raw !== 'object') continue;
          const item = raw as Record<string, unknown>;
          if (typeof item.source_id !== 'string' || typeof item.status !== 'string') continue;
          if (attemptShopId) attemptShopBySource.set(item.source_id, attemptShopId);
          out.push({
            source_id: item.source_id,
            shop_id: attemptShopId,
            shop_name: shopName,
            status: item.status as DraftReportCopyItem['status'],
            ...(typeof item.product_id === 'string' && { product_id: item.product_id }),
            ...(typeof item.detail === 'string' && { detail: item.detail }),
            ...(typeof item.actual_location === 'string' && { actual_location: item.actual_location as DraftReportCopyItem['actual_location'] }),
          });
        }
      } else {
        for (const source_id of sourceIds) {
          out.push({
            source_id,
            shop_id: attemptShopId,
            shop_name: shopName,
            status: 'unverified',
            detail: '已提交到店长搬家，暂未查到最终结果',
            ...monitor?.items.find(item => item.source_id === source_id),
          });
        }
      }
    }
    return out;
  };
  const enrichCopyItem = (raw: DraftReportCopyItem): DraftReportCopyItem => {
    const resolvedShopId = raw.shop_id?.trim() || attemptShopBySource.get(raw.source_id) || itemShopByOffer.get(raw.source_id) || '';
    const resolvedShopName = raw.shop_name?.trim() || (resolvedShopId ? shopMetaMap.get(resolvedShopId)?.name ?? null : null);
    return { ...raw, shop_id: resolvedShopId, shop_name: resolvedShopName };
  };
  const attemptCopyItems = reconstructAttemptCopyItems();
  const stepCopyItems: DraftReportCopyItem[] = Array.isArray(copy.copy_items)
    ? copy.copy_items
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map(item => enrichCopyItem({
        source_id: String(item.source_id ?? ''),
        shop_id: typeof item.shop_id === 'string' ? item.shop_id : '',
        shop_name: typeof item.shop_name === 'string' ? item.shop_name : null,
        status: String(item.status ?? 'unverified') as DraftReportCopyItem['status'],
        ...(typeof item.product_id === 'string' && { product_id: item.product_id }),
        ...(typeof item.detail === 'string' && { detail: item.detail }),
        ...(typeof item.actual_location === 'string' && { actual_location: item.actual_location as DraftReportCopyItem['actual_location'] }),
      }))
    : [];
  const displayCopyItems = report?.copy_items?.length
    ? report.copy_items.map(enrichCopyItem)
    : stepCopyItems.length
      ? stepCopyItems
      : attemptCopyItems;
  const failureEntries: FailureSummaryEntry[] = [];
  const addCopyFailureEntries = (list: readonly DraftReportCopyItem[], targetShopLabel?: string) => {
    for (const raw of list) {
      if (raw.status !== 'failed' && raw.status !== 'audit_rejected') continue;
      const item = enrichCopyItem(raw);
      const shopMeta = item.shop_id ? shopMetaMap.get(item.shop_id) : undefined;
      failureEntries.push({
        sourceId: item.source_id,
        ...(item.product_id && { productId: item.product_id }),
        shopId: item.shop_id,
        shopName: item.shop_name ?? shopMeta?.name,
        shopUrl: shopMeta?.url,
        stage: item.status === 'audit_rejected' ? 'audit_rejected' : 'copy_failed',
        detail: item.detail,
        itemTitle: titleByOffer.get(item.source_id),
        ...(targetShopLabel && { targetShopLabel }),
      });
    }
  };
  const addPublishFailureEntries = (
    pubItems: Detail['publish_items'] | NonNullable<Detail['publish_report']>['items'],
    jobBatches: Detail['batches'],
    jobAttempts: Detail['draft_attempts'],
    targetShopLabel?: string,
  ) => {
    const batchById = new Map(jobBatches.map(b => [b.batch_id, b]));
    const sourceByProductId = new Map<string, string>();
    for (const batch of jobBatches) {
      const parsed = parseRecord(batch.report_json);
      const batchItems = Array.isArray(parsed.items) ? parsed.items : [];
      for (const raw of batchItems) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        if (typeof rec.product_id === 'string' && typeof rec.source_id === 'string') {
          sourceByProductId.set(rec.product_id, rec.source_id);
        }
      }
    }
    for (const attempt of jobAttempts) {
      if (!attempt.receipt) continue;
      const rec = parseRecord(attempt.receipt);
      const recItems = Array.isArray(rec.items) ? rec.items : [];
      for (const raw of recItems) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        if (typeof item.product_id === 'string' && typeof item.source_id === 'string') {
          sourceByProductId.set(item.product_id, item.source_id);
        }
      }
    }
    for (const item of pubItems) {
      if (item.status !== 'failed') continue;
      const batch = batchById.get(item.batch_id);
      const resolvedShopId = batch?.supplier_shop_id ?? '';
      const shopMeta = resolvedShopId ? shopMetaMap.get(resolvedShopId) : undefined;
      const sourceId = sourceByProductId.get(item.draft_id);
      const batchShopName = batch ? parseRecord(batch.report_json).shop_name : undefined;
      failureEntries.push({
        ...(sourceId && { sourceId }),
        productId: item.draft_id,
        shopId: resolvedShopId,
        shopName: shopMeta?.name ?? (typeof batchShopName === 'string' ? batchShopName : undefined),
        shopUrl: shopMeta?.url,
        stage: 'publish_failed',
        detail: item.failure_reason ?? item.evidence_detail ?? '正式上架失败',
        ...(sourceId && titleByOffer.get(sourceId) && { itemTitle: titleByOffer.get(sourceId) }),
        ...(targetShopLabel && { targetShopLabel }),
      });
    }
  };
  addCopyFailureEntries(displayCopyItems);
  addPublishFailureEntries(data.publish_report?.items ?? data.publish_items, batches, data.draft_attempts);
  for (const child of childJobs) {
    const childTargetLabel = child.job.target_shop_id ? shopLabel(child.job.target_shop_id) : undefined;
    if (child.draft_report?.copy_items?.length) {
      addCopyFailureEntries(child.draft_report.copy_items, childTargetLabel);
    }
    addPublishFailureEntries(child.publish_report?.items ?? [], child.batches, [], childTargetLabel);
  }
  const failureSummary = buildSupplierFailureSummary({
    jobTitle: title,
    targetShopLabel: job.target_shop_id ? shopLabel(job.target_shop_id) : null,
    entries: failureEntries,
  });
  const hasPublishedItems = (data.publish_report?.counts.published ?? 0) > 0 ||
    childJobs.some(child => (child.publish_report?.counts.published ?? 0) > 0);
  const hasDraftedSuccess = !childJobs.length
    ? Number(draftCount) > 0
    : childJobs.some(child => (child.draft_report?.draft_success_count ?? child.batches.reduce((sum, b) => sum + b.draft_success_count, 0)) > 0);
  const outcomeBadge = job.status === 'done' && failureSummary
    ? (!hasDraftedSuccess && !hasPublishedItems
      ? '<span class="badge text-bg-danger ms-2">全部失败（0 件入库）</span>'
      : `<span class="badge text-bg-warning ms-2">含 ${e(failureSummary.totalFailed)} 件失败</span>`)
    : '';
  const failureSummaryPanel = failureSummary ? `<section class="panel" aria-labelledby="failure-summary-title">
    <div class="panel-header failure-summary-head">
      <div>
        <h2 id="failure-summary-title">失败商品汇总（供货商沟通文案）</h2>
        <p class="small text-body-secondary mb-0 mt-1">共 ${e(failureSummary.shops.length)} 家供货店铺、${e(failureSummary.totalFailed)} 款商品失败（按店铺整理，可直接复制与供货商核对）</p>
      </div>
      <div class="d-flex align-items-center gap-2 flex-wrap">
        <button type="button" class="btn btn-primary btn-sm" data-copy-target="failure-summary-all">一键复制全部汇总</button>
        <span class="copy-feedback small" data-copy-feedback role="status" aria-live="polite"></span>
      </div>
    </div>
    <div class="failure-summary-body">
      <div class="issue-pill-list mb-3">
        ${failureSummary.issueCounts.map(issue => `<span class="badge text-bg-light border">${e(issue.category)} ×${e(issue.count)}</span>`).join('')}
      </div>
      <div class="d-grid gap-3">
        ${failureSummary.shops.map((group, index) => {
          const textareaId = `failure-shop-${index}`;
          const rowsCount = Math.max(4, Math.min(14, group.copyText.split('\n').length + 1));
          return `<article class="failure-shop-card">
            <div class="failure-shop-head">
              <div class="d-flex align-items-center gap-2 flex-wrap">
                <strong>${shopLink(group.shopUrl, group.shopName)}</strong>
                <span class="badge text-bg-danger">失败 ${e(group.items.length)} 款</span>
                ${group.issueCounts.map(issue => `<span class="badge text-bg-light border">${e(issue.category)} ×${e(issue.count)}</span>`).join('')}
              </div>
              <div class="d-flex align-items-center gap-2 flex-wrap">
                <button type="button" class="btn btn-outline-secondary btn-sm" data-copy-target="${e(textareaId)}">复制该店铺沟通文案</button>
                <span class="copy-feedback small" data-copy-feedback role="status" aria-live="polite"></span>
              </div>
            </div>
            <ul class="mb-2">${group.items.map(item => `<li>${e(item.targetShopLabel ?? '')} ${item.sourceId && is1688OfferId(item.sourceId) ? offerLink(item.sourceId, item.sourceId) : e(item.sourceId ?? item.productId ?? item.itemTitle ?? '')} · ${e(item.cleanDetail || item.category)}</li>`).join('')}</ul>
            <details data-record-key="supplier-${e(group.shopId || group.shopName)}"><summary>查看沟通文案</summary>
            <label class="visually-hidden" for="${e(textareaId)}">${e(group.shopName)} 沟通文案</label>
            <textarea readonly class="form-control font-monospace failure-copy-box" id="${e(textareaId)}" rows="${rowsCount}">${e(group.copyText)}</textarea>
            </details></article>`;
        }).join('')}
      </div>
      <details class="failure-all-details mt-3" data-record-key="all-failures">
        <summary>查看全部店铺合并汇总文案</summary>
        <label class="visually-hidden" for="failure-summary-all">全部店铺失败汇总文案</label>
        <textarea readonly class="form-control font-monospace failure-copy-box mt-2" id="failure-summary-all" rows="${Math.max(5, Math.min(18, failureSummary.fullCopyText.split('\n').length + 1))}">${e(failureSummary.fullCopyText)}</textarea>
      </details>
    </div>
  </section>` : '';
  const knownCopyCount = Boolean(report || typeof copy.draft_success_count === 'number' || batches.length > 0 || displayCopyItems.length > 0);
  const copyCountOrFallback = (reportVal: number | undefined, summaryVal: unknown, status: DraftReportCopyItem['status']) =>
    reportVal ?? (typeof summaryVal === 'number' ? summaryVal : displayCopyItems.filter(item => item.status === status).length);
  const offShelfCount = copyCountOrFallback(report?.copy_off_shelf_count, copy.copy_off_shelf_count, 'off_shelf');
  const auditRejectedCount = copyCountOrFallback(report?.copy_audit_rejected_count, copy.copy_audit_rejected_count, 'audit_rejected');
  const underReviewCount = copyCountOrFallback(report?.copy_under_review_count, copy.copy_under_review_count, 'under_review');
  const unverifiedCount = copyCountOrFallback(report?.copy_unverified_count, copy.copy_unverified_count, 'unverified');
  const failedCopyCount = copyCountOrFallback(report?.copy_failed_count, copy.copy_failed_count, 'failed');
  const copyStatus = (item: DraftReportCopyItem) => {
    const map: Record<DraftReportCopyItem['status'], [string, string]> = {
      draft: [item.actual_location === 'off_shelf' ? '已入待上架列表' : '已入草稿箱', 'success'],
      off_shelf: ['已复制为下架商品', 'primary'],
      audit_rejected: ['审核驳回', 'warning'],
      under_review: ['审核中', 'secondary'],
      unverified: [monitor?.items.some(entry => entry.source_id === item.source_id && entry.copying)
        ? '复制中' : monitor ? (monitor.checked ? '暂未查到' : '已提交') : '待核实', 'warning'],
      failed: ['复制失败', 'danger'],
    };
    return map[item.status] ?? [item.status, 'secondary'];
  };
  const copyStatusBadge = (item: DraftReportCopyItem) => {
    const [label, tone] = copyStatus(item);
    return `<span class="badge text-bg-${tone}">${e(label)}</span>`;
  };
  const actualLocationLabels: Record<string, string> = {
    draft: '草稿箱',
    off_shelf: '已下架列表',
    all_products: '全部商品',
  };
  const copyRows = displayCopyItems.map(item => `<tr>
    <th scope="row" class="font-monospace text-nowrap">${is1688OfferId(item.source_id) ? offerLink(item.source_id, item.source_id) : e(item.source_id)}</th>
    <td class="text-nowrap">${e(item.shop_name || item.shop_id || '—')}</td>
    <td class="text-nowrap">${copyStatusBadge(item)}</td>
    <td class="text-nowrap">${e(item.actual_location ? (actualLocationLabels[item.actual_location] ?? item.actual_location) : '—')}</td>
    <td class="font-monospace text-nowrap">${e(item.product_id ?? '—')}</td>
    <td>${e(item.detail ?? '—')}</td>
  </tr>`);
  const copyQuickLinks = displayCopyItems.length || data.draft_attempts.length
    ? `<div class="d-flex flex-wrap gap-3 mb-2">
        <a href="${e(DOUDIAN_DEFAULTS.ENTRY_URL)}" target="_blank" rel="noopener">前往抖店全部商品查看</a>
        <a href="${e(new URL('/move/batchLog', DOUDIAN_DEFAULTS.MATCHED_COPY_URL).href)}" target="_blank" rel="noopener">前往店长搬家复制日志查看</a>
      </div>`
    : '';

  const resolved = displayCopyItems.filter(item => item.status !== 'unverified').length;
  const elapsed = monitor ? Math.max(0, Math.floor((Date.now() - monitor.started) / 1000)) : 0;
  const progressPanel = monitor && displayCopyItems.length ? `<div class="my-3">
    <h2 class="section-title">${monitor.next ? (elapsed >= 900 ? '复制耗时较长，仍在监测' : '店长搬家复制进度') : '等待同步复制结果'}</h2>
    <p>已确认 ${resolved} / ${displayCopyItems.length} 件
      <progress aria-label="已确认复制结果" value="${resolved}" max="${displayCopyItems.length}"></progress>
      ${monitor.next ? ` · 已等待 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒 · ${job.copy_monitoring && monitor.next > Date.now()
        ? `约 ${Math.ceil((monitor.next - Date.now()) / 1000)} 秒后自动同步` : '正在同步'}，结果明确后自动继续。` : ' · 同步不会重复提交。'}</p>
    ${copyQuickLinks}
  </div>` : '';
  const childCopyTotal = (child: typeof childJobs[number]) =>
    (child.draft_report?.draft_success_count ?? child.batches.reduce((total, batch) => total + batch.draft_success_count, 0)) +
    (child.draft_report?.copy_off_shelf_count ?? 0);
  const childRows = childJobs.map(child => {
    const j = child.job;
    const pubCount = child.publish_report?.counts.published ?? 0;
    return `<tr>
      <th scope="row"><a href="${detailUrl(j.job_id)}">${e(shopLabel(j.target_shop_id))}</a></th>
      <td data-label="状态">${badge(j.status, j.copy_monitoring)}</td>
      <td data-label="当前阶段">${e(currentStageLabel(j))}</td>
      <td data-label="复制成功" class="num">${childCopyTotal(child)}</td>
      <td data-label="核验上架" class="num">${e(pubCount)}</td>
      <td class="small shop-note">${e(j.error_msg ?? childIssues(child))}</td>
    </tr>`;
  });
  function childIssues(child: typeof childJobs[number]) {
    const issues = (child.draft_report?.copy_items?.filter(row => !['draft', 'off_shelf'].includes(row.status)).length ??
      child.draft_report?.draft_failed_count ?? 0) + (child.publish_report?.counts.failed ?? 0) + (child.publish_report?.counts.unverified ?? 0);
    return issues ? `${issues} 件需关注` : '—';
  }
  const itemRows = productRows(displayCopyItems);
  const showDiscovery = activeWorkflow && job.pipeline[job.current_step]?.module === 'M1_Discover';
  const discoveryHtml = discoveryPanel(data);
  const warnings = [
    ...items.filter(item => item.sourcing_status === 'failed').map(item => `图搜失败 · ${item.douyin_title} ${item.error_msg ?? ''}`),
    ...displayCopyItems.filter(row => row.status === 'unverified' || row.status === 'under_review')
      .map(row => `${row.shop_name || row.shop_id} · ${row.source_id} · ${row.status === 'under_review' ? '审核中' : monitor?.next ? '监测中' : '复制待核实'}`),
    ...publications.filter(row => row.status === 'unverified' || row.status === 'submitted').map(row => `上架待核验 · ${row.draft_id}`),
    ...childJobs.filter(child => child.job.error_msg).map(child => `${shopLabel(child.job.target_shop_id)} · ${child.job.error_msg}`),
    ...(report?.warnings ?? copyWarnings).filter(warning => !displayCopyItems.some(row =>
      row.status !== 'draft' && warning.startsWith(`1688 商品 ${row.source_id}`))),
  ];
  const supplierIds = new Set([...batches.map(batch => batch.supplier_shop_id), ...displayCopyItems.map(row => row.shop_id)]);
  const supplierRows = Array.from(supplierIds, supplierId => {
    const copies = displayCopyItems.filter(row => row.shop_id === supplierId);
    const supplierBatches = batches.filter(batch => batch.supplier_shop_id === supplierId);
    const results = publications.filter(row => supplierBatches.some(batch => batch.batch_id === row.batch_id));
    const meta = shopMetaMap.get(supplierId);
    const name = meta?.name || copies.find(row => row.shop_name)?.shop_name ||
      (supplierBatches.length && parseBatchScopeInfo(supplierBatches[0], data).shopName) || supplierId || '未记录供货商';
    const drafts = supplierBatches.reduce((total, batch) => total + batch.draft_success_count, 0);
    const copied = Math.max(drafts, copies.filter(row => row.status === 'draft').length) + copies.filter(row => row.status === 'off_shelf').length;
    const confirmed = results.filter(row => row.status === 'published').length;
    const failed = copies.filter(row => ['failed', 'audit_rejected'].includes(row.status)).length +
      results.filter(row => row.status === 'failed').length;
    const waiting = copies.filter(row => ['unverified', 'under_review'].includes(row.status)).length +
      results.filter(row => ['submitted', 'unverified'].includes(row.status)).length;
    const unknown = !copies.length && supplierBatches.some(batch => batch.draft_failed_count);
    return `<tr><th scope="row">${shopLink(meta?.url, name)}</th>
      <td data-label="复制成功">${copied}</td><td data-label="上架成功">${results.length ? confirmed : '—'}</td>
      <td data-label="失败">${failed || (unknown ? '—' : 0)}</td><td data-label="待核实">${waiting || (unknown ? '—' : 0)}</td></tr>`;
  });
  const copyTotal = childJobs.length ? childJobs.reduce((sum, child) => sum + childCopyTotal(child), 0)
    : knownCopyCount ? Math.max(Number(draftCount), displayCopyItems.filter(row => row.status === 'draft').length) + offShelfCount : '—';
  const publishTotal = childJobs.length ? childJobs.reduce((sum, child) => sum + (child.publish_report?.counts.published ?? 0), 0)
    : data.publish_report?.counts.published ?? (publications.length ? publications.filter(row => row.status === 'published').length : '—');

  return page(title, `
    <nav aria-label="所在位置"><a class="back-link" href="/dashboard">返回任务列表</a>${parentJob ? ` · <a class="back-link" href="${detailUrl(parentJob.job_id)}">返回选品母任务</a>` : ''}</nav>
    <div class="page-heading">
      <div class="d-flex gap-3 align-items-center flex-wrap"><h1>${e(title)}</h1><span data-auto-refresh="status" role="status">${badge(job.status, job.copy_monitoring)}${outcomeBadge}</span></div>
      <div class="d-flex gap-2 flex-wrap align-items-center">
        <span class="mode">${environmentLabels[options.executionMode ?? (options.mock ? 'mock' : 'live')]}</span>
        <a class="btn btn-outline-secondary" href="${link}">刷新状态</a>
      </div>
    </div>
    <section class="panel detail-summary" aria-label="任务概况" data-auto-refresh="summary">
      ${alert(options.error)}
      <dl class="metadata">
        ${job.target_shop_id ? `<div><dt>目标店铺</dt><dd>${e(shopLabel(job.target_shop_id))}</dd></div>` : ''}
        ${job.fanout_config ? `<div><dt>分发目标店铺</dt><dd>${e(job.fanout_config.target_shop_ids.map(id => options.shopNames?.get(id) ?? id).join('、'))}</dd></div>
          <div><dt>分店上架策略</dt><dd>${e(publishPolicyLabels[job.fanout_config.publish_policy])}</dd></div>` : ''}
        ${job.publish_policy ? `<div><dt>上架策略</dt><dd>${e(publishPolicyLabels[job.publish_policy])}</dd></div>` : ''}
        <div><dt>最近更新</dt><dd>${time(job.updated_at)}</dd></div>
      </dl>
      <dl class="result-metrics">
        <div><dt>候选商品</dt><dd>${items.length}</dd></div>
        <div><dt>匹配货源</dt><dd>${items.filter(item => item.sourcing_status === 'matched').length}</dd></div>
        <div><dt>复制成功</dt><dd>${copyTotal}</dd></div>
        <div><dt>上架成功</dt><dd>${publishTotal}</dd></div>
      </dl>
      <ol class="workflow" aria-label="执行流程">${workflowItems}</ol>
      ${activeWorkflow && discoveryNotice ? `<div class="discovery-note" role="status">${e(discoveryNotice)}</div>` : ''}
      ${reason ? `<div class="alert ${job.status === 'failed' ? 'alert-danger' : 'alert-warning'}" role="status">${e(reason)}${pauseMeta}${pauseShot}</div>` : ''}
      ${driftAlert}
      ${progressPanel}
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
      ${showDiscovery ? discoveryHtml : ''}
    </section>
    <div class="detail-records" data-auto-refresh="records">
      ${warnings.length ? `<section class="panel p-3"><h2>异常与待核实事项</h2><ul class="mb-0">${warnings.map(warning => `<li>${e(warning)}</li>`).join('')}</ul></section>` : ''}
      ${failureSummaryPanel}
      ${childRows.length ? `<section class="panel shop-results" aria-labelledby="children-title"><h2 class="section-title" id="children-title">分店铺货子任务</h2>
        ${table('分店铺货子任务', ['目标店铺', '状态', '当前阶段', '复制成功', '核验上架', '说明'], childRows)}</section>` : ''}
      <section class="panel product-list" aria-labelledby="products-title" data-page-size="${pageSize}">
        <div class="panel-header"><h2 id="products-title">商品明细 (${itemRows.length})</h2>
        ${itemRows.length ? `<div class="product-filters">
          <input class="form-control" type="search" id="product-search" aria-label="搜索商品、供货商或 ID" placeholder="商品、供货商或 ID">
          <select class="form-select" id="product-status" aria-label="筛选商品状态"><option value="">全部状态</option>${Array.from(statuses, state => `<option>${e(state)}</option>`).join('')}</select>
        </div>` : ''}</div>
        ${itemRows.length ? `${table('候选商品与 1688 货源', ['抖音商品', '供货商', '货源价', '抖音售价', '预估毛利', '当前结果', '操作'], itemRows)}
        <p id="no-products" class="empty" role="status" hidden>没有符合条件的商品，请调整搜索词或状态。</p>
        <nav class="product-pages" aria-label="商品分页" data-page="1"${itemRows.length <= pageSize ? ' hidden' : ''}>
          <button id="products-prev" type="button" class="btn btn-outline-secondary btn-sm" disabled>上一页</button>
          <span role="status">第 1 / ${Math.ceil(itemRows.length / pageSize)} 页 · 共 ${itemRows.length} 件</span>
          <button id="products-next" type="button" class="btn btn-outline-secondary btn-sm">下一页</button>
        </nav>` : '<p class="empty mb-0">暂无候选商品。</p>'}
      </section>
      ${knownCopyCount || copyWarnings.length || data.publish_report ? `<section class="panel shop-results" aria-labelledby="results-title">
      <h2 class="section-title" id="results-title">铺货结果</h2>
      ${supplierRows.length ? table('供货商铺货结果', ['供货商', '复制成功', '上架成功', '失败', '待核实'], supplierRows) : ''}
      <details class="record-group" data-record-key="distribution"><summary>查看铺货明细与原始报告</summary>
      ${batchRows.length ? `<section aria-labelledby="batch-title"><h3 id="batch-title">草稿与上架批次</h3>
        ${table('草稿与上架批次', ['铺货批次', '目标店铺', '供货店铺', '状态', '草稿商品', '已授权商品', '核验上架'], batchRows)}</section>` : ''}
      ${knownCopyCount || copyWarnings.length ? `<h3>${progressPanel ? '复制进度清单' : '逐商品复制结果报告'} (${copyRows.length})</h3>
      <dl class="metadata">
        <div><dt>首轮筛选 / 目标</dt><dd class="num">${e(firstRoundCount)}${targetLimit !== undefined ? ' / ' + e(targetLimit) : ''}</dd></div>
        <div><dt>实际草稿</dt><dd class="num">${knownCopyCount ? e(draftCount) : '—'}</dd></div>
        <div><dt>已复制为下架商品</dt><dd class="num">${knownCopyCount ? e(offShelfCount) : '—'}</dd></div>
        <div><dt>审核驳回</dt><dd class="num">${knownCopyCount ? e(auditRejectedCount) : '—'}</dd></div>
        <div><dt>审核中</dt><dd class="num">${knownCopyCount ? e(underReviewCount) : '—'}</dd></div>
        <div><dt>待核实</dt><dd class="num">${knownCopyCount ? e(unverifiedCount) : '—'}</dd></div>
        <div><dt>复制失败</dt><dd class="num">${knownCopyCount ? e(failedCopyCount) : '—'}</dd></div>
      </dl>
      ${copyQuickLinks}
      ${copyWarnings.length ? `<ul>${copyWarnings.map(warning => `<li>${e(warning)}</li>`).join('')}</ul>` : ''}
      ${copyRows.length ? table('逐商品复制结果报告', ['1688 商品 ID', '供货店铺', '复制结果', '实际位置', '抖店商品 ID', '说明'], copyRows) : ''}
      ` : ''}
    ${report ? `<details class="panel record-group" data-record-key="draft"><summary id="draft-report-title">草稿汇总报告</summary>
      <dl class="metadata">
        <div><dt>供货店铺</dt><dd>${e(report.shop_names.join('、') || '—')}</dd></div>
        <div><dt>草稿数</dt><dd class="num">${e(report.draft_success_count)}</dd></div>
        <div><dt>未入草稿箱</dt><dd class="num">${e(report.draft_failed_count)}</dd></div>
        ${typeof report.copy_audit_rejected_count === 'number' ? `<div><dt>审核驳回</dt><dd class="num">${e(report.copy_audit_rejected_count)}</dd></div>` : ''}
        ${typeof report.copy_under_review_count === 'number' ? `<div><dt>审核中</dt><dd class="num">${e(report.copy_under_review_count)}</dd></div>` : ''}
        ${typeof report.copy_unverified_count === 'number' ? `<div><dt>待核实</dt><dd class="num">${e(report.copy_unverified_count)}</dd></div>` : ''}
        ${typeof report.copy_failed_count === 'number' ? `<div><dt>复制失败</dt><dd class="num">${e(report.copy_failed_count)}</dd></div>` : ''}
        <div><dt>价格带</dt><dd class="num">${e(report.price_range)}</dd></div>
        <div><dt>平均预估毛利率</dt><dd class="num">${report.shop_count ? e(report.avg_margin_pct) + '%' : '—'}</dd></div>
      </dl>
      ${report.warnings.length ? `<ul class="mb-0">${report.warnings.map(warning => `<li>${e(warning)}</li>`).join('')}</ul>` : ''}
    </details>` : ''}
    ${data.publish_report ? `<details class="panel record-group" data-record-key="publish"><summary>上架结果报告</summary>${publishReportPanel(data)}</details>` : ''}
    </details></section>` : ''}
    <details class="panel record-group" data-record-key="history"><summary id="logs-title">执行记录 (${steps.length})</summary>
      ${stageHistory || '<p class="empty mb-0">任务启动后会在这里记录阶段结果与用时。</p>'}
    ${!showDiscovery && discoveryHtml ? `<details class="panel record-group" data-record-key="discovery"><summary>选品记录</summary>${discoveryNotice ? `<p>${e(discoveryNotice)}</p>` : ''}${discoveryHtml}</details>` : ''}
    </details>
    <details class="panel record-group" data-record-key="parameters"><summary>执行参数</summary>
      <p>来源 · ${job.source === 'integration' ? '外部入口' : '看板'} · 首轮筛选 / 目标 ${e(firstRoundCount)} / ${e(targetLimit ?? '—')}</p>
      ${job.pipeline.map(step => `<h3>${e(stageName(step.module))}</h3><pre>${e(JSON.stringify(step.params, null, 2))}</pre>`).join('')}
    </details>
    </div>`);
}
