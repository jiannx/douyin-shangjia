import { pipelineModules, type PipelineStep } from '../types.js';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES } from './discovery-progress.js';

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
      normalized = { erp, top_n: numberParam(params.top_n ?? 30, 'top_n', 1, 30, true), draft_only: true };
      if (params.publish_after_review !== undefined) {
        if (typeof params.publish_after_review !== 'boolean') throw new Error('publish_after_review 必须是布尔值');
        normalized.publish_after_review = params.publish_after_review;
      }
      if (params.copy_mode !== undefined) {
        if (erp !== 'doudian' || (params.copy_mode !== 'matched_offers' && params.copy_mode !== 'whole_shop')) {
          throw new Error('抖店复制模式必须为 matched_offers 或 whole_shop');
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
  M2_PriceCheck: 'M1_Discover', M3_Sourcing: 'M1_Discover', M4_Enrich: 'M3_Sourcing', M5a_Draft: 'M4_Enrich',
};

export function normalizePipeline(input: unknown): PipelineStep[] {
  if (!Array.isArray(input) || !input.length) throw new Error('缺少执行步骤');
  const seen = new Set<Module>();
  let previous = -1;
  return input.map(step => {
    const position = pipelineModules.indexOf(step?.module);
    if (position <= previous || !step?.params || typeof step.params !== 'object' || Array.isArray(step.params)) {
      throw new Error('步骤顺序或参数格式无效');
    }
    const module = pipelineModules[position];
    const needs = prerequisites[module];
    if (needs && !seen.has(needs)) throw new Error(module + ' 缺少前置步骤 ' + needs);
    previous = position;
    seen.add(module);
    return normalizeNewStep(module, step.params);
  });
}

export function normalizeNewStep(module: Module, input: Record<string, unknown>): PipelineStep {
  const params = normalizeParams(module, input);
  if (module === 'M5a_Draft' && params.erp === 'doudian') params.copy_mode ??= 'matched_offers';
  return { module, params };
}

export function usesMatchedOfferCopy(pipeline: readonly PipelineStep[] | undefined): boolean {
  return pipeline?.find(step => step.module === 'M5a_Draft')?.params.copy_mode === 'matched_offers';
}
