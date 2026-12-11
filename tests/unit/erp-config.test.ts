import { describe, expect, it } from 'vitest';
import { DOUDIAN_DEFAULTS, resolveDoudianConfig, validateErpConfigForSteps } from '../../src/domain/erp-config.js';
import type { PipelineStep } from '../../src/types.js';

const matched: PipelineStep = { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } };
const upstream: PipelineStep[] = [
  { module: 'M1_Discover', params: {} }, { module: 'M2_PriceCheck', params: {} },
  { module: 'M3_Sourcing', params: {} }, { module: 'M4_Enrich', params: {} },
];

describe('ERP configuration', () => {
  it('resolves built-in defaults and accepts either target shop variable', () => {
    expect(resolveDoudianConfig({ DOUDIAN_TARGET_SHOP_NAME: '  商店甲  ' } as NodeJS.ProcessEnv)).toMatchObject({
      entryUrl: DOUDIAN_DEFAULTS.ENTRY_URL, draftUrl: DOUDIAN_DEFAULTS.DRAFT_URL,
      draftRowSelector: DOUDIAN_DEFAULTS.DRAFT_ROW_SELECTOR, draftIdAttribute: DOUDIAN_DEFAULTS.DRAFT_ID_ATTRIBUTE,
      publishSourceUrl: DOUDIAN_DEFAULTS.PUBLISH_SOURCE_URL, publishedUrl: DOUDIAN_DEFAULTS.PUBLISHED_URL,
      publishedRowSelector: DOUDIAN_DEFAULTS.PUBLISHED_ROW_SELECTOR,
      draftCheckboxSelector: DOUDIAN_DEFAULTS.DRAFT_CHECKBOX_SELECTOR,
      selectedCountSelector: DOUDIAN_DEFAULTS.SELECTED_COUNT_SELECTOR,
      publishButtonSelector: DOUDIAN_DEFAULTS.PUBLISH_BUTTON_SELECTOR,
      targetShopSelector: DOUDIAN_DEFAULTS.TARGET_SHOP_SELECTOR, matchedCopyUrl: DOUDIAN_DEFAULTS.MATCHED_COPY_URL,
      targetShopId: '商店甲', targetShopName: '商店甲',
    });
    expect(resolveDoudianConfig({ DOUDIAN_TARGET_SHOP_ID: 'shop-1' } as NodeJS.ProcessEnv)).toMatchObject({
      targetShopId: 'shop-1', targetShopName: 'shop-1',
    });
  });

  it('allows explicit URL and selector overrides and preserves distinct shop id/name', () => {
    expect(resolveDoudianConfig({
      DOUDIAN_ENTRY_URL: ' https://example.test/list ', DOUDIAN_DRAFT_URL: 'https://example.test/draft',
      DOUDIAN_DRAFT_ROW_SELECTOR: '.custom-row', DOUDIAN_DRAFT_ID_ATTRIBUTE: 'data-custom-id',
      DOUDIAN_PUBLISH_SOURCE_URL: 'https://example.test/offline', DOUDIAN_PUBLISHED_URL: 'https://example.test/online',
      DOUDIAN_PUBLISHED_ROW_SELECTOR: '.online-row', DOUDIAN_DRAFT_CHECKBOX_SELECTOR: '.custom-checkbox',
      DOUDIAN_SELECTED_COUNT_SELECTOR: '.custom-count', DOUDIAN_PUBLISH_BUTTON_SELECTOR: '.custom-publish',
      DOUDIAN_TARGET_SHOP_SELECTOR: '.custom-shop', DOUDIAN_MATCHED_COPY_URL: 'https://copy.test/',
      DOUDIAN_TARGET_SHOP_ID: 'id-1', DOUDIAN_TARGET_SHOP_NAME: '店铺名称',
    } as NodeJS.ProcessEnv)).toMatchObject({
      entryUrl: 'https://example.test/list', draftUrl: 'https://example.test/draft',
      draftRowSelector: '.custom-row', draftIdAttribute: 'data-custom-id',
      publishSourceUrl: 'https://example.test/offline', publishedUrl: 'https://example.test/online',
      publishedRowSelector: '.online-row', draftCheckboxSelector: '.custom-checkbox',
      selectedCountSelector: '.custom-count', publishButtonSelector: '.custom-publish',
      targetShopSelector: '.custom-shop', matchedCopyUrl: 'https://copy.test/',
      targetShopId: 'id-1', targetShopName: '店铺名称',
    });
  });

  it('keeps the Doudian publish source independent from the draft URL', () => {
    expect(resolveDoudianConfig({ DOUDIAN_DRAFT_URL: 'https://example.test/custom-drafts' } as NodeJS.ProcessEnv))
      .toMatchObject({ draftUrl: 'https://example.test/custom-drafts', publishSourceUrl: DOUDIAN_DEFAULTS.PUBLISH_SOURCE_URL });
    expect(resolveDoudianConfig({
      DOUDIAN_DRAFT_URL: 'https://example.test/custom-drafts',
      DOUDIAN_PUBLISH_SOURCE_URL: 'https://example.test/custom-offline',
    } as NodeJS.ProcessEnv)).toMatchObject({
      draftUrl: 'https://example.test/custom-drafts', publishSourceUrl: 'https://example.test/custom-offline',
    });
  });

  it('requires a target for matched copy, allows M1–M4 and draft-only without publish settings', () => {
    expect(validateErpConfigForSteps([...upstream, matched], {} as NodeJS.ProcessEnv)).toContain('DOUDIAN_TARGET_SHOP_NAME');
    expect(validateErpConfigForSteps(upstream, {} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(validateErpConfigForSteps([...upstream, matched], { DOUDIAN_TARGET_SHOP_NAME: '店铺' } as NodeJS.ProcessEnv,
      { publishPolicy: 'draft_only' })).toBeUndefined();
  });

  it.each(['draft_only', 'manual_review', 'auto'] as const)('accepts shop_top_offers with built-in config for %s', publishPolicy => {
    const step: PipelineStep = { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'shop_top_offers' } };
    expect(validateErpConfigForSteps([step], { DOUDIAN_TARGET_SHOP_NAME: '目标店铺' } as NodeJS.ProcessEnv, { publishPolicy })).toBeUndefined();
  });

  it('validates acceptance shop pinning and whole-shop ERP requirements', () => {
    expect(validateErpConfigForSteps([matched], {
      DOUDIAN_TARGET_SHOP_NAME: 'shop-name', DOUDIAN_TEST_SHOP_ID: 'different-id',
    } as NodeJS.ProcessEnv, { verifyTestShop: true })).toContain('必须与 DOUDIAN_TEST_SHOP_ID 一致');
    const wholeShop: PipelineStep = { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'whole_shop' } };
    expect(validateErpConfigForSteps([wholeShop], {} as NodeJS.ProcessEnv)).toContain('DOUDIAN_SOURCE_SHOP_INPUT_SELECTOR');
  });

  it('continues to require Miaoshou M5b configuration', () => {
    expect(validateErpConfigForSteps([{ module: 'M5b_Publish', params: {} }], {} as NodeJS.ProcessEnv))
      .toContain('MIAOSHOU_PUBLISHED_URL');
  });

  it('allows Doudian publish with built-ins and requires a target shop, while enforcing acceptance pinning', () => {
    const env = { DOUDIAN_TARGET_SHOP_NAME: '店铺' } as NodeJS.ProcessEnv;
    expect(validateErpConfigForSteps([matched], env, { publishPolicy: 'draft_only' })).toBeUndefined();
    expect(validateErpConfigForSteps([matched], env, { publishPolicy: 'manual_review' })).toBeUndefined();
    expect(validateErpConfigForSteps([matched], env, { publishPolicy: 'auto' })).toBeUndefined();
    expect(validateErpConfigForSteps([matched], {} as NodeJS.ProcessEnv, { publishPolicy: 'auto' })).toContain('DOUDIAN_TARGET_SHOP_NAME');
    expect(validateErpConfigForSteps([matched, { module: 'M5b_Publish', params: {} }], {
      DOUDIAN_TARGET_SHOP_NAME: 'test-shop',
      DOUDIAN_TEST_SHOP_ID: 'test-shop',
    } as NodeJS.ProcessEnv, { verifyTestShop: true })).toContain('DOUDIAN_TEST_SHOP_SELECTOR');
    const miaoshouDraft: PipelineStep = { module: 'M5a_Draft', params: { erp: 'miaoshou' } };
    expect(validateErpConfigForSteps([miaoshouDraft], {
      MIAOSHOU_ENTRY_URL: 'https://ms.test/',
      MIAOSHOU_SOURCE_SHOP_INPUT_SELECTOR: '.in',
      MIAOSHOU_SOURCE_SEARCH_BUTTON_SELECTOR: '.btn',
      MIAOSHOU_SOURCE_SALES_DESC_ROW_SELECTOR: '.row',
      MIAOSHOU_SOURCE_ID_ATTRIBUTE: 'data-id',
      MIAOSHOU_SOURCE_CHECKBOX_SELECTOR: '.cb',
      MIAOSHOU_SOURCE_SELECTED_COUNT_SELECTOR: '.cnt',
      MIAOSHOU_SAVE_DRAFT_BUTTON_SELECTOR: '.save',
      MIAOSHOU_DRAFT_RECEIPT_READY_SELECTOR: '.ready',
      MIAOSHOU_DRAFT_RECEIPT_ROW_SELECTOR: '.receipt',
      MIAOSHOU_DRAFT_ID_ATTRIBUTE: 'data-id',
    } as NodeJS.ProcessEnv, { verifyTestShop: true })).toContain('MIAOSHOU_TEST_SHOP_SELECTOR');
  });

  it('requires an ID attribute when distinct target shop ID and name are both configured', () => {
    const distinctTarget = {
      DOUDIAN_TARGET_SHOP_ID: 'shop-id', DOUDIAN_TARGET_SHOP_NAME: '店铺名称',
    } as NodeJS.ProcessEnv;
    const message = '同时配置不同的 DOUDIAN_TARGET_SHOP_ID 与 DOUDIAN_TARGET_SHOP_NAME 时，请配套配置 DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE。';
    expect(validateErpConfigForSteps([...upstream, matched], distinctTarget)).toBe(message);
    expect(validateErpConfigForSteps([...upstream, matched], {
      ...distinctTarget, DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE: 'data-shop-id',
    } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(validateErpConfigForSteps([matched], {
      ...distinctTarget, DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE: 'data-shop-id',
    } as NodeJS.ProcessEnv, { publishPolicy: 'auto' })).toBeUndefined();
    expect(validateErpConfigForSteps([matched], distinctTarget, { publishPolicy: 'auto' })).toBe(message);
  });
});
