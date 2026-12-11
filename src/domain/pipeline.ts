import { pipelineModules, type JobRecord, type PipelineStep } from '../types.js';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES } from './discovery-progress.js';
import { resolvePublishPolicy } from './publish-policy.js';

function numberParam(value: unknown, key: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) throw new Error(key + ' 必须是数字');
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n))) {
    throw new Error(key + ' 超出允许范围');
  }
  return n;
}

type Module = typeof pipelineModules[number];

export function normalizeParams(module: Module, params: Record<string, unknown>): Record<string, unknown> {
  let normalized: Record<string, unknown> = {};
  switch (module) {
    case 'M1_Discover': {
      const keyword = params.keyword === undefined ? '男装' : params.keyword;
      if (typeof keyword !== 'string' || !keyword.trim()) throw new Error('关键词无效');
      const sales_min = numberParam(params.sales_min ?? 10, 'sales_min', 0, Number.MAX_SAFE_INTEGER, true);
      normalized = { keyword: keyword.trim(), sales_min,
        sales_max: numberParam(params.sales_max ?? 1000, 'sales_max', sales_min, Number.MAX_SAFE_INTEGER, true),
        limit: numberParam(params.limit ?? 10, 'limit', 1, 100, true),
        time_limit_minutes: numberParam(params.time_limit_minutes ?? DEFAULT_DISCOVERY_MINUTES,
          'time_limit_minutes', 1, MAX_DISCOVERY_MINUTES, true) };
      break;
    }
    case 'M2_PriceCheck':
      normalized = { min_price_ratio: numberParam(params.min_price_ratio ?? 0.15, 'min_price_ratio', 0, 1) };
      if (params.scope === 'all' || params.scope === 'deferred_enrich') normalized.scope = params.scope;
      if (params.link_mode === 'all' || params.link_mode === 'floor_only') normalized.link_mode = params.link_mode;
      break;
    case 'M4_Enrich':
      normalized = { min_margin: numberParam(params.min_margin ?? 0.35, 'min_margin', 0, 1) };
      if (params.max_shops !== undefined) normalized.max_shops = numberParam(params.max_shops, 'max_shops', 1, Number.MAX_SAFE_INTEGER, true);
      break;
    case 'M5a_Draft': {
      const erp = params.erp ?? 'miaoshou';
      if ((erp !== 'miaoshou' && erp !== 'doudian') || (params.draft_only !== undefined && params.draft_only !== true)) {
        throw new Error('草稿步骤必须指定有效 ERP 并仅保存到草稿箱');
      }
      normalized = { erp, top_n: numberParam(params.top_n ?? 30, 'top_n', 1, 100, true), draft_only: true };
      if (params.publish_after_review !== undefined) {
        if (typeof params.publish_after_review !== 'boolean') throw new Error('publish_after_review 必须是布尔值');
        normalized.publish_after_review = params.publish_after_review;
      }
      if (params.copy_mode !== undefined) {
        if (erp !== 'doudian' || !['matched_offers', 'whole_shop', 'shop_top_offers'].includes(String(params.copy_mode))) {
          throw new Error('抖店复制模式必须为 matched_offers、whole_shop 或 shop_top_offers');
        }
        normalized.copy_mode = params.copy_mode;
      }
      if (params.target_shop_id !== undefined) {
        if (typeof params.target_shop_id !== 'string' || !params.target_shop_id.trim()) {
          throw new Error('target_shop_id 必须是非空字符串');
        }
        normalized.target_shop_id = params.target_shop_id.trim();
      }
      break;
    }
  }
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(normalized, key) || params[key] === null) throw new Error(module + ' 参数无效：' + key);
  }
  return normalized;
}

const prerequisites: Partial<Record<Module, Module>> = {
  M2_PriceCheck: 'M1_Discover', M3_Sourcing: 'M1_Discover', M4_Enrich: 'M3_Sourcing', M5a_Draft: 'M3_Sourcing',
};

export function normalizePipeline(input: unknown): PipelineStep[] {
  if (!Array.isArray(input) || !input.length) throw new Error('缺少执行步骤');
  const seen = new Set<Module>();
  let previous = -1;
  return input.map(step => {
    const module = step?.module as Module;
    const afterSourcing = module === 'M2_PriceCheck' && seen.has('M3_Sourcing');
    const position = afterSourcing ? 2.5 : pipelineModules.indexOf(module);
    if (seen.has(module) || position <= previous || !step?.params || typeof step.params !== 'object' || Array.isArray(step.params)) {
      throw new Error('步骤顺序或参数格式无效');
    }
    const needs = prerequisites[module];
    if (needs && !seen.has(needs)) throw new Error(module + ' 缺少前置步骤 ' + needs);
    previous = position;
    seen.add(module);
    const normalized = normalizeNewStep(module, step.params);
    if (module === 'M2_PriceCheck') {
      if (afterSourcing) {
        if (!input.some(next => next?.module === 'M4_Enrich')) throw new Error('后置拼多多比价需要核算毛利');
        normalized.params.scope ??= 'deferred_enrich';
      } else if (normalized.params.scope === 'deferred_enrich') {
        throw new Error('deferred_enrich 仅用于 1688 图搜后的拼多多比价');
      }
    }
    return normalized;
  });
}

export function normalizeNewStep(module: Module, input: Record<string, unknown>): PipelineStep {
  const params = normalizeParams(module, input);
  if (module === 'M5a_Draft' && params.erp === 'doudian') params.copy_mode ??= 'matched_offers';
  return { module, params };
}

export interface ContinueJobValues {
  price_check?: unknown;
  sourcing?: unknown;
  enrich?: unknown;
  draft?: unknown;
  margin?: unknown;
  publish_policy?: unknown;
  copy_mode?: unknown;
  top_n?: unknown;
}

/** Build a validated suffix for a completed Job without changing its Pipeline prefix. */
export function continueJobPlan(
  job: JobRecord,
  values: ContinueJobValues,
  publishEnabled: boolean,
): { addedSteps: PipelineStep[]; pipeline: PipelineStep[]; publish_policy: ReturnType<typeof resolvePublishPolicy> } {
  const done = new Set(job.pipeline.map(step => step.module));
  const requested = (name: 'price_check' | 'sourcing' | 'enrich' | 'draft') => values[name] === 'yes' || values[name] === true;
  const price = requested('price_check');
  const sourcing = requested('sourcing');
  const enrich = requested('enrich');
  const draft = requested('draft');
  const requestedPolicy = values.publish_policy === undefined || values.publish_policy === ''
    ? 'draft_only' : values.publish_policy;

  if (done.has('M5a_Draft')) throw new Error('草稿阶段已完成，无法继续追加后续阶段。');
  if (price && (done.has('M2_PriceCheck') || done.has('M4_Enrich'))) throw new Error('拼多多比价已完成或当前不可追加。');
  if (sourcing && done.has('M3_Sourcing')) throw new Error('1688 图搜已完成，不能重复追加。');
  if (enrich && done.has('M4_Enrich')) throw new Error('毛利核算已完成，不能重复追加。');
  if (draft && done.has('M5a_Draft')) throw new Error('草稿阶段已完成，不能重复追加。');
  if (!price && !sourcing && !enrich && !draft) throw new Error('请至少选择一个要继续执行的后续阶段。');
  if (done.has('M3_Sourcing') && price && !enrich) throw new Error('1688 图搜后的拼多多比价需要同时选择核算毛利。');
  if (enrich && !done.has('M3_Sourcing') && !sourcing) throw new Error('核算毛利需要先选择 1688 图搜。');
  if (draft && !done.has('M3_Sourcing') && !sourcing) throw new Error('复制到抖店草稿箱需要先选择 1688 图搜。');
  if (draft && (requestedPolicy === 'manual_review' || requestedPolicy === 'auto') && !publishEnabled) {
    throw new Error('当前环境无法正式上架。');
  }
  if (!draft && values.publish_policy !== undefined && values.publish_policy !== '' && values.publish_policy !== 'draft_only') {
    throw new Error('上架策略仅适用于复制到抖店草稿箱。');
  }

  const addedSteps: PipelineStep[] = [];
  const priceStep = price ? { module: 'M2_PriceCheck' as const, params: {} } : undefined;
  if (priceStep && !enrich) addedSteps.push(priceStep);
  if (sourcing) addedSteps.push({ module: 'M3_Sourcing', params: {} });
  if (priceStep && enrich) addedSteps.push(priceStep);
  if (enrich) addedSteps.push({ module: 'M4_Enrich', params: {
    min_margin: numberParam(values.margin ?? 35, '最低预估毛利率', 0, 100) / 100,
  } });
  if (draft) {
    const limit = Number(job.pipeline.find(step => step.module === 'M1_Discover')?.params.limit ?? 30);
    let copyMode: 'matched_offers' | 'shop_top_offers' = 'matched_offers';
    if (values.copy_mode !== undefined) {
      if (values.copy_mode !== 'matched_offers' && values.copy_mode !== 'shop_top_offers') throw new Error('抖店复制模式必须为 matched_offers 或 shop_top_offers');
      copyMode = values.copy_mode;
    }
    const topN = values.top_n === undefined
      ? Math.min(Number.isFinite(limit) ? limit : 30, 30)
      : numberParam(values.top_n, '每家供货店复制数量', 1, 100, true);
    addedSteps.push({ module: 'M5a_Draft', params: {
      erp: 'doudian', copy_mode: copyMode, top_n: topN,
    } });
  }
  const combined = normalizePipeline([...job.pipeline, ...addedSteps]);
  const policy = resolvePublishPolicy(combined, draft ? requestedPolicy : undefined);
  return { addedSteps: combined.slice(job.pipeline.length), pipeline: combined, publish_policy: policy };
}

export function usesMatchedOfferCopy(pipeline: readonly PipelineStep[] | undefined): boolean {
  return pipeline?.find(step => step.module === 'M5a_Draft')?.params.copy_mode === 'matched_offers';
}
