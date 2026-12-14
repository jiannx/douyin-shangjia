import { pipelineModules, type FanoutConfig, type JobRecord, type PipelineStep } from '../types.js';
import { DEFAULT_DISCOVERY_MINUTES, MAX_DISCOVERY_MINUTES } from './discovery-progress.js';
import { resolvePublishPolicy, type PublishPolicy } from './publish-policy.js';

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

const childModules = ['M4_Enrich', 'M5a_Draft'] as const;

/** Internal validator for child distribution jobs fanned out after shared discovery/sourcing. */
export function normalizeChildPipeline(input: unknown): PipelineStep[] {
  if (!Array.isArray(input) || !input.length) throw new Error('缺少子任务执行步骤');
  const seen = new Set<string>();
  let previous = -1;
  const steps = input.map(step => {
    const module = step?.module as typeof childModules[number];
    const position = childModules.indexOf(module);
    if (position < 0 || seen.has(module) || position <= previous ||
        !step?.params || typeof step.params !== 'object' || Array.isArray(step.params)) {
      throw new Error('子任务步骤顺序或参数格式无效');
    }
    previous = position;
    seen.add(module);
    return normalizeNewStep(module, step.params as Record<string, unknown>);
  });
  if (!seen.has('M5a_Draft')) throw new Error('子任务必须包含草稿步骤 M5a_Draft');
  return steps;
}

export interface PlannedMultiShopJob {
  mode: 'single' | 'multi';
  pipeline: PipelineStep[];
  publish_policy: PublishPolicy | null;
  target_shop_id: string | null;
  fanout_config: FanoutConfig | null;
  target_shop_ids: string[];
}

export function normalizeTargetShopIdList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const result: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('target_shop_ids 必须是非空字符串数组');
    }
    result.push(item.trim());
  }
  if (new Set(result).size !== result.length) {
    throw new Error('target_shop_ids 不能包含重复店铺');
  }
  return result;
}

export function planMultiShopJob(input: {
  pipeline: unknown;
  targetShopIds?: readonly string[];
  publishPolicy?: unknown;
}): PlannedMultiShopJob {
  const fullPipeline = normalizePipeline(input.pipeline);
  const resolvedPolicy = resolvePublishPolicy(fullPipeline, input.publishPolicy);
  const draftStep = fullPipeline.find(step => step.module === 'M5a_Draft');
  const stepTarget = typeof draftStep?.params.target_shop_id === 'string' && draftStep.params.target_shop_id.trim()
    ? draftStep.params.target_shop_id.trim()
    : undefined;

  let shopIds: string[] = [];
  if (input.targetShopIds !== undefined) {
    shopIds = normalizeTargetShopIdList([...input.targetShopIds]);
    if (shopIds.length === 0) {
      throw new Error('请至少选择一个目标店铺');
    }
    if (!draftStep) {
      throw new Error('指定目标店铺需要先选择草稿阶段');
    }
    if (draftStep.params.erp !== 'doudian' || draftStep.params.copy_mode === 'whole_shop') {
      throw new Error('指定目标店铺暂仅支持抖店「按商品链接复制」或「供货店销量前 N 款」，不支持整店采集或妙手');
    }
    if (stepTarget && (shopIds.length > 1 || shopIds[0] !== stepTarget)) {
      throw new Error('target_shop_ids 与草稿阶段 target_shop_id 参数不一致');
    }
  } else if (stepTarget) {
    shopIds = [stepTarget];
  }

  if (shopIds.length <= 1) {
    const pipeline = fullPipeline.map(step => {
      if (step.module !== 'M5a_Draft' || shopIds.length !== 1) return { module: step.module, params: { ...step.params } };
      return { module: step.module, params: { ...step.params, target_shop_id: shopIds[0] } };
    });
    return {
      mode: 'single',
      pipeline,
      publish_policy: resolvedPolicy,
      target_shop_id: shopIds[0] ?? null,
      fanout_config: null,
      target_shop_ids: shopIds,
    };
  }

  if (!draftStep || draftStep.params.erp !== 'doudian' || draftStep.params.copy_mode === 'whole_shop') {
    throw new Error('多店铺上架暂仅支持抖店「按商品链接复制」或「供货店销量前 N 款」，不支持整店采集或妙手');
  }

  const m1 = fullPipeline.find(step => step.module === 'M1_Discover');
  const m2 = fullPipeline.find(step => step.module === 'M2_PriceCheck');
  const m3 = fullPipeline.find(step => step.module === 'M3_Sourcing');
  const m4 = fullPipeline.find(step => step.module === 'M4_Enrich');

  const parentSteps: PipelineStep[] = [];
  if (m1) parentSteps.push({ module: m1.module, params: { ...m1.params } });
  if (m2) {
    const m2Params = { ...m2.params };
    // Multi-shop fanout always completes price check before splitting across target shops.
    if (m2Params.scope === 'deferred_enrich') delete m2Params.scope;
    parentSteps.push({ module: 'M2_PriceCheck', params: m2Params });
  }
  if (m3) parentSteps.push({ module: m3.module, params: { ...m3.params } });

  const downstreamSteps: PipelineStep[] = [];
  if (m4) downstreamSteps.push({ module: m4.module, params: { ...m4.params } });
  const draftParams = { ...draftStep.params };
  delete draftParams.target_shop_id;
  downstreamSteps.push({ module: 'M5a_Draft', params: draftParams });

  const parentPipeline = normalizePipeline(parentSteps);
  const downstreamPipeline = normalizeChildPipeline(downstreamSteps);
  return {
    mode: 'multi',
    pipeline: parentPipeline,
    publish_policy: null,
    target_shop_id: null,
    fanout_config: {
      target_shop_ids: [...shopIds],
      downstream_pipeline: downstreamPipeline,
      publish_policy: resolvedPolicy ?? 'manual_review',
    },
    target_shop_ids: [...shopIds],
  };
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
  target_shop_id?: unknown;
}

/** Build a validated suffix for a completed Job without changing its Pipeline prefix. */
export function continueJobPlan(
  job: Pick<JobRecord, 'pipeline'> & Partial<Pick<JobRecord, 'parent_job_id' | 'fanout_config'>>,
  values: ContinueJobValues,
  publishEnabled: boolean,
): { addedSteps: PipelineStep[]; pipeline: PipelineStep[]; publish_policy: ReturnType<typeof resolvePublishPolicy> } {
  if ((job.fanout_config ?? null) !== null || (job.parent_job_id ?? null) !== null) {
    throw new Error('多店铺任务或铺货子任务不支持继续追加后续阶段。');
  }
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
    const targetShopId = typeof values.target_shop_id === 'string' && values.target_shop_id.trim()
      ? values.target_shop_id.trim()
      : undefined;
    addedSteps.push({ module: 'M5a_Draft', params: {
      erp: 'doudian', copy_mode: copyMode, top_n: topN,
      ...(targetShopId ? { target_shop_id: targetShopId } : {}),
    } });
  }
  const combined = normalizePipeline([...job.pipeline, ...addedSteps]);
  const policy = resolvePublishPolicy(combined, draft ? requestedPolicy : undefined);
  return { addedSteps: combined.slice(job.pipeline.length), pipeline: combined, publish_policy: policy };
}

export function effectiveCopyMode(
  source: Pick<JobRecord, 'pipeline' | 'fanout_config'> | readonly PipelineStep[] | null | undefined,
): 'matched_offers' | 'shop_top_offers' | 'whole_shop' | undefined {
  if (!source) return undefined;
  const pipeline = 'pipeline' in source ? source.pipeline : source;
  const fromPipeline = pipeline.find(step => step.module === 'M5a_Draft')?.params.copy_mode;
  if (fromPipeline === 'matched_offers' || fromPipeline === 'shop_top_offers' || fromPipeline === 'whole_shop') {
    return fromPipeline;
  }
  if ('pipeline' in source) {
    const fromFanout = source.fanout_config?.downstream_pipeline.find(step => step.module === 'M5a_Draft')?.params.copy_mode;
    if (fromFanout === 'matched_offers' || fromFanout === 'shop_top_offers' || fromFanout === 'whole_shop') {
      return fromFanout;
    }
  }
  return undefined;
}

export function effectiveMinMargin(
  source: Pick<JobRecord, 'pipeline' | 'fanout_config'> | null | undefined,
  fallback = 0.35,
): number {
  if (!source) return fallback;
  const raw = source.pipeline.find(step => step.module === 'M4_Enrich')?.params.min_margin
    ?? source.fanout_config?.downstream_pipeline.find(step => step.module === 'M4_Enrich')?.params.min_margin;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function usesMatchedOfferCopy(
  source: Pick<JobRecord, 'pipeline' | 'fanout_config'> | readonly PipelineStep[] | null | undefined,
): boolean {
  return effectiveCopyMode(source) === 'matched_offers';
}
