import type { PipelineStep } from '../types.js';
import type { PublishPolicy } from './publish-policy.js';
import { assertShopAllowedForEnvironment, type TargetShopStore } from './target-shops.js';

export const DOUDIAN_DEFAULTS = {
  ENTRY_URL: 'https://fxg.jinritemai.com/ffa/g/list',
  DRAFT_URL: 'https://fxg.jinritemai.com/ffa/g/draft',
  DRAFT_ROW_SELECTOR: 'tbody tr.ecom-g-table-row[data-row-key]',
  DRAFT_ID_ATTRIBUTE: 'data-row-key',
  PUBLISH_SOURCE_URL: 'https://fxg.jinritemai.com/ffa/g/list?tab=offline',
  PUBLISHED_URL: 'https://fxg.jinritemai.com/ffa/g/list?tab=online',
  PUBLISHED_ROW_SELECTOR: 'tbody tr.ecom-g-table-row[data-row-key]',
  DRAFT_CHECKBOX_SELECTOR: 'label.ecom-g-checkbox-wrapper',
  SELECTED_COUNT_SELECTOR: '#selectedNum',
  PUBLISH_BUTTON_SELECTOR: 'button:has-text("批量上架")',
  TARGET_SHOP_SELECTOR: '.user_box .user_name1 .words-over1, [class*=index_headerShopName__] [class*=index_userName__]',
  MATCHED_COPY_URL: 'https://dywebs.cjdz.com/move/batch',
} as const;

export interface DoudianConfig {
  entryUrl: string;
  draftUrl: string;
  draftRowSelector: string;
  draftIdAttribute: string;
  publishSourceUrl: string;
  publishedUrl: string;
  publishedRowSelector: string;
  draftCheckboxSelector: string;
  selectedCountSelector: string;
  publishButtonSelector: string;
  targetShopSelector: string;
  matchedCopyUrl: string;
  targetShopId?: string;
  targetShopName?: string;
}

const clean = (value: string | undefined) => value?.trim() || undefined;

export function resolveDoudianConfig(env: NodeJS.ProcessEnv = process.env): DoudianConfig {
  const targetShopId = clean(env.DOUDIAN_TARGET_SHOP_ID) ?? clean(env.DOUDIAN_TARGET_SHOP_NAME);
  const targetShopName = clean(env.DOUDIAN_TARGET_SHOP_NAME) ?? clean(env.DOUDIAN_TARGET_SHOP_ID);
  return {
    entryUrl: clean(env.DOUDIAN_ENTRY_URL) ?? DOUDIAN_DEFAULTS.ENTRY_URL,
    draftUrl: clean(env.DOUDIAN_DRAFT_URL) ?? DOUDIAN_DEFAULTS.DRAFT_URL,
    draftRowSelector: clean(env.DOUDIAN_DRAFT_ROW_SELECTOR) ?? DOUDIAN_DEFAULTS.DRAFT_ROW_SELECTOR,
    draftIdAttribute: clean(env.DOUDIAN_DRAFT_ID_ATTRIBUTE) ?? DOUDIAN_DEFAULTS.DRAFT_ID_ATTRIBUTE,
    publishSourceUrl: clean(env.DOUDIAN_PUBLISH_SOURCE_URL) ?? DOUDIAN_DEFAULTS.PUBLISH_SOURCE_URL,
    publishedUrl: clean(env.DOUDIAN_PUBLISHED_URL) ?? DOUDIAN_DEFAULTS.PUBLISHED_URL,
    publishedRowSelector: clean(env.DOUDIAN_PUBLISHED_ROW_SELECTOR) ?? DOUDIAN_DEFAULTS.PUBLISHED_ROW_SELECTOR,
    draftCheckboxSelector: clean(env.DOUDIAN_DRAFT_CHECKBOX_SELECTOR) ?? DOUDIAN_DEFAULTS.DRAFT_CHECKBOX_SELECTOR,
    selectedCountSelector: clean(env.DOUDIAN_SELECTED_COUNT_SELECTOR) ?? DOUDIAN_DEFAULTS.SELECTED_COUNT_SELECTOR,
    publishButtonSelector: clean(env.DOUDIAN_PUBLISH_BUTTON_SELECTOR) ?? DOUDIAN_DEFAULTS.PUBLISH_BUTTON_SELECTOR,
    targetShopSelector: clean(env.DOUDIAN_TARGET_SHOP_SELECTOR) ?? DOUDIAN_DEFAULTS.TARGET_SHOP_SELECTOR,
    matchedCopyUrl: clean(env.DOUDIAN_MATCHED_COPY_URL) ?? DOUDIAN_DEFAULTS.MATCHED_COPY_URL,
    ...(targetShopId ? { targetShopId } : {}),
    ...(targetShopName ? { targetShopName } : {}),
  };
}

export interface ErpConfigValidationOptions {
  publishPolicy?: PublishPolicy | null;
  /** Keep acceptance runs pinned to the explicitly configured test shop. */
  verifyTestShop?: boolean;
  shopStore?: TargetShopStore;
  targetShopIds?: readonly string[];
  allowDisabledForReadOnly?: boolean;
}
export type ErpConfigValidator = (steps: readonly PipelineStep[], options?: ErpConfigValidationOptions) => string | undefined;

function isMatchedCopy(step: PipelineStep): boolean {
  return step.module === 'M5a_Draft' && step.params.erp === 'doudian' &&
    (step.params.copy_mode === undefined || step.params.copy_mode === 'matched_offers' || step.params.copy_mode === 'shop_top_offers');
}

function erpFor(steps: readonly PipelineStep[]): 'MIAOSHOU' | 'DOUDIAN' {
  const draft = steps.find(step => step.module === 'M5a_Draft');
  return draft?.params.erp === 'doudian' ? 'DOUDIAN' : 'MIAOSHOU';
}

function missing(env: NodeJS.ProcessEnv, keys: readonly string[]): string[] {
  return keys.filter(key => !clean(env[key]));
}

function hasMismatchedShopIdAndName(env: NodeJS.ProcessEnv): boolean {
  const id = clean(env.DOUDIAN_TARGET_SHOP_ID);
  const name = clean(env.DOUDIAN_TARGET_SHOP_NAME);
  return Boolean(id && name && id !== name && !clean(env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE));
}

/** Return a user-facing error when the configuration required by the requested stages is incomplete. */
export function validateErpConfigForSteps(
  steps: readonly PipelineStep[],
  env: NodeJS.ProcessEnv = process.env,
  options: ErpConfigValidationOptions = {},
): string | undefined {
  const draft = steps.find(step => step.module === 'M5a_Draft');
  const hasPublish = steps.some(step => step.module === 'M5b_Publish') ||
    (Boolean(draft) && (options.publishPolicy === 'manual_review' || options.publishPolicy === 'auto'));
  const required: string[] = [];

  if (draft && !isMatchedCopy(draft)) {
    const prefix = erpFor(steps);
    required.push(
      `${prefix}_SOURCE_SHOP_INPUT_SELECTOR`, `${prefix}_SOURCE_SEARCH_BUTTON_SELECTOR`,
      `${prefix}_SOURCE_SALES_DESC_ROW_SELECTOR`, `${prefix}_SOURCE_ID_ATTRIBUTE`,
      `${prefix}_SOURCE_CHECKBOX_SELECTOR`, `${prefix}_SOURCE_SELECTED_COUNT_SELECTOR`,
      `${prefix}_SAVE_DRAFT_BUTTON_SELECTOR`, `${prefix}_DRAFT_RECEIPT_READY_SELECTOR`,
      `${prefix}_DRAFT_RECEIPT_ROW_SELECTOR`,
    );
    if (prefix === 'MIAOSHOU') required.push(`${prefix}_DRAFT_ID_ATTRIBUTE`);
    if (prefix === 'MIAOSHOU') required.push(`${prefix}_ENTRY_URL`);
  }

  if (hasPublish) {
    const prefix = erpFor(steps);
    if (prefix === 'MIAOSHOU') required.push(
      `${prefix}_PUBLISHED_URL`, `${prefix}_PUBLISHED_ROW_SELECTOR`,
      `${prefix}_DRAFT_CHECKBOX_SELECTOR`, `${prefix}_SELECTED_COUNT_SELECTOR`,
      `${prefix}_PUBLISH_BUTTON_SELECTOR`, `${prefix}_DRAFT_URL`, `${prefix}_DRAFT_ROW_SELECTOR`, `${prefix}_DRAFT_ID_ATTRIBUTE`,
    );
    else {
      const shopErr = validateDoudianTargetShops(draft, env, options, true);
      if (shopErr) return shopErr;
    }
  }

  if (draft && isMatchedCopy(draft)) {
    const shopErr = validateDoudianTargetShops(draft, env, options, false);
    if (shopErr) return shopErr;
  }

  if (options.verifyTestShop && ((draft && !isMatchedCopy(draft)) || hasPublish)) {
    const prefix = erpFor(steps);
    required.push(`${prefix}_TEST_SHOP_SELECTOR`);
    if (prefix !== 'DOUDIAN' || !clean(env.DOUDIAN_TEST_SHOP_IDS)) {
      required.push(`${prefix}_TEST_SHOP_ID`);
    }
  }

  const absent = [...new Set(missing(env, required))];
  return absent.length ? `ERP 配置不完整，请配置：${absent.join('、')}` : undefined;
}

function validateDoudianTargetShops(
  draft: PipelineStep | undefined,
  env: NodeJS.ProcessEnv,
  options: ErpConfigValidationOptions,
  forPublish: boolean,
): string | undefined {
  const stepTarget = typeof draft?.params.target_shop_id === 'string' && draft.params.target_shop_id.trim()
    ? [draft.params.target_shop_id.trim()]
    : [];
  const requestedIds = options.targetShopIds?.length ? [...options.targetShopIds] : stepTarget;
  const shopStore = options.shopStore;

  if (shopStore && (shopStore.hasPersistedConfig() || requestedIds.length > 0)) {
    let shopsToCheck = requestedIds.map(id => ({ id, shop: shopStore.getShop(id) }));
    if (shopsToCheck.length === 0) {
      const active = shopStore.listShops({ includePending: false });
      if (active.length === 0) {
        return forPublish
          ? '抖店正式上架需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID），或在看板「店铺管理」添加店铺。'
          : '抖店按商品链接复制需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID），或在看板「店铺管理」添加店铺。';
      }
      if (active.length === 1) {
        shopsToCheck = [{ id: active[0]!.id, shop: active[0]! }];
      } else {
        return '已配置多个目标店铺，请明确指定 target_shop_ids。';
      }
    }

    for (const { id, shop } of shopsToCheck) {
      if (!shop) {
        if (!shopStore.hasPersistedConfig() && !resolveDoudianConfig(env).targetShopName) {
          return forPublish
            ? '抖店正式上架需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）。'
            : '抖店按商品链接复制需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）。';
        }
        return `找不到目标店铺 ${id}，请先在看板「店铺管理」添加并绑定该店铺。`;
      }
      if (shop.status !== 'active') {
        return `目标店铺 ${shop.display_name || shop.id} 尚未完成扫码同步绑定。`;
      }
      if (!options.allowDisabledForReadOnly && !shop.enabled) {
        return `目标店铺 ${shop.display_name || shop.id} 已停用，请先启用或移除该店铺。`;
      }
      const policy = options.publishPolicy;
      if (!options.allowDisabledForReadOnly && (forPublish || policy === 'manual_review' || policy === 'auto')) {
        if (!shop.allow_publish) {
          return `目标店铺 ${shop.display_name || shop.id} 未开启正式上架权限。`;
        }
        if (policy === 'auto' && !shop.allow_auto) {
          return `目标店铺 ${shop.display_name || shop.id} 未开启自动上架权限。`;
        }
      }
      if (
        shop.erp_shop_id &&
        shop.erp_shop_name &&
        shop.erp_shop_id !== shop.erp_shop_name &&
        !shop.erp_shop_id_attribute &&
        !clean(env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE)
      ) {
        return '同时配置不同的 DOUDIAN_TARGET_SHOP_ID 与 DOUDIAN_TARGET_SHOP_NAME 时，请配套配置 DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE。';
      }
      try {
        assertShopAllowedForEnvironment(shop, env, {
          verifyTestShop: options.verifyTestShop,
          forWrite: !options.allowDisabledForReadOnly,
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    return undefined;
  }

  const config = resolveDoudianConfig(env);
  if (!config.targetShopId || !config.targetShopName) {
    return forPublish
      ? '抖店正式上架需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）。'
      : '抖店按商品链接复制需要配置 DOUDIAN_TARGET_SHOP_NAME（或 DOUDIAN_TARGET_SHOP_ID）。';
  }
  if (hasMismatchedShopIdAndName(env)) {
    return '同时配置不同的 DOUDIAN_TARGET_SHOP_ID 与 DOUDIAN_TARGET_SHOP_NAME 时，请配套配置 DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE。';
  }
  if (!forPublish && options.verifyTestShop) {
    const testShopId = clean(env.DOUDIAN_TEST_SHOP_ID);
    if (!testShopId) return '验收模式需要配置 DOUDIAN_TEST_SHOP_ID。';
    if (config.targetShopId !== testShopId) {
      return 'DOUDIAN_TARGET_SHOP_ID（或回退值 DOUDIAN_TARGET_SHOP_NAME）必须与 DOUDIAN_TEST_SHOP_ID 一致。';
    }
  }
  return undefined;
}
