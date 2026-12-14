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

it.each([false, true])('抖店虚拟列表按审批 ID 查询并逐组检查，缺少末组商品时不提交任何一组（缺失 %s）', async missing => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '测试店');
  const approved = Array.from({ length: 6 }, (_, index) => String(3859523080741322848n + BigInt(index)));
  let visible = ['3714954760563065132'];
  let query = '';
  const checked = new Set<string>();
  const submitted: string[][] = [];
  const click = vi.fn(() => checked.clear());
  const field = {
    isVisible: async () => true,
    fill: async (value: string) => { query = value; },
    press: async () => { visible = query.split(',').reverse().filter(id => !missing || id !== approved.at(-1)); },
  };
  const rows = {
    first: () => ({ waitFor: vi.fn().mockResolvedValue(undefined) }),
    evaluateAll: (fn: (nodes: unknown[], args: unknown) => unknown, args: unknown) =>
      fn(visible.map(id => ({ getAttribute: () => id, querySelectorAll: () => [] })), args),
    nth: (index: number) => ({
      getAttribute: () => visible[index],
      locator: () => ({
        isChecked: () => checked.has(visible[index]),
        setChecked: (value: boolean) => value ? checked.add(visible[index]) : checked.delete(visible[index]),
      }),
    }),
  };
  const page = {
    locator: (selector: string) => {
      if (selector.includes('bufferTr')) return { count: async () => 2 };
      if (selector.includes('商品ID')) return field;
      if (selector.includes('data-row-key')) return rows;
      if (selector === '#selectedNum') return { innerText: () => `已选${checked.size}条` };
      if (selector.includes('批量上架')) return { click };
      return { first: () => ({ waitFor: async () => { throw new Error('无弹窗'); } }) };
    },
    waitForTimeout: vi.fn(),
    goto: vi.fn(),
  } as unknown as Page;
  const web = new MidsceneWebAdapter();
  const internal = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
    checkErpLoginGate(): Promise<void>;
    checkCaptcha(): Promise<void>;
    verifyShop(): Promise<void>;
  };
  vi.spyOn(internal, 'withPage').mockImplementation(async (_job, _url, run) => run({ page }));
  vi.spyOn(internal, 'checkErpLoginGate').mockResolvedValue(undefined);
  vi.spyOn(internal, 'checkCaptcha').mockResolvedValue(undefined);
  vi.spyOn(internal, 'verifyShop').mockResolvedValue(undefined);
  const result = web.publishDraftBatch({ jobId: 'job', batchId: 'batch', shopId: 'shop', draftIds: approved,
    erp: 'doudian', beforeSubmit: ids => {
      expect(new Set(ids)).toEqual(checked);
      submitted.push(ids!);
    } });
  if (missing) {
    await expect(result).rejects.toThrow('缺少批次');
    expect(submitted).toEqual([]);
    expect(click).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toEqual({ published_ids: approved });
    expect(submitted.flat().sort()).toEqual(approved);
    expect(click).toHaveBeenCalledTimes(2);
  }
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
  expect(page.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(result).resolves.toEqual(['draft-1', 'draft-2']);
  expect(page.reload).toHaveBeenCalledOnce();
  expect(verifyShop).toHaveBeenCalledTimes(2);
});

it('抖店草稿箱 data-row-key 为行序号时从行文本 ID:<数字> 提取真实商品 ID', async () => {
  vi.stubEnv('DOUDIAN_TARGET_SHOP_NAME', '亿恩男装');
  const rows = {
    evaluateAll: (fn: (els: unknown[], attr: unknown) => unknown, attr: unknown) =>
      fn([
        { getAttribute: () => '1', textContent: '夏季打底裤 ID:3859204445523017902 待提交' },
        { getAttribute: () => '2', textContent: '秋季针织衫 ID:3859204445523017903 待提交' },
      ], attr),
  };
  const page = { locator: () => rows } as unknown as Page;
  const web = new MidsceneWebAdapter();
  const internal = web as unknown as {
    withPage(jobId: string, url: string, run: (session: { page: Page }) => Promise<unknown>): Promise<unknown>;
    verifyShop: () => Promise<void>;
    record: () => Promise<void>;
  };
  vi.spyOn(internal, 'withPage').mockImplementation(async (_job, _url, run) => run({ page }));
  vi.spyOn(internal, 'verifyShop').mockResolvedValue(undefined);
  vi.spyOn(internal, 'record').mockResolvedValue(undefined);

  await expect(web.verifyPublished({
    jobId: 'job', batchId: 'batch', shopId: 'shop',
    draftIds: ['3859204445523017902'], erp: 'doudian',
  })).resolves.toEqual(['3859204445523017902']);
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

it('calls beforeSubmit per page during multi-page M5b publish and leaves unclicked page-2 items pending on interruption', async () => {
  const { runM5bPublish } = await import('../../src/runner/publish-stages.js');
  const { TaskStore } = await import('../../src/store/task-store.js');
  const { normalizePipeline } = await import('../../src/domain/pipeline.js');

  const store = new TaskStore(':memory:');
  try {
    const targetShop = 'target-multipage';
    const pipeline = normalizePipeline([
      { module: 'M1_Discover', params: {} },
      { module: 'M3_Sourcing', params: {} },
      { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: targetShop } },
    ]);
    store.createJob({
      job_id: 'job-multipage-m5b', source: 'integration', owner_id: 'owner',
      raw_prompt: '衬衫', pipeline, publish_policy: 'manual_review', target_shop_id: targetShop,
    });
    store.upsertSupplierShop({ shop_id: 'sup-mp', shop_url: 'https://sup-mp.1688.com' });
    const sourceIds = ['1016023091511', '1016023091512', '1016023091513', '1016023091514'];
    const draftIds = ['d-p1-1', 'd-p1-2', 'd-p2-1', 'd-p2-2'];
    const items = sourceIds.map((source_id, i) => ({ source_id, status: 'draft' as const, product_id: draftIds[i] }));
    store.beginMatchedDraft('job-multipage-m5b', 'sup-mp', targetShop, sourceIds);
    store.finishDraft('job-multipage-m5b', 'sup-mp', { target_shop_id: targetShop, draft_ids: draftIds, items });
    store.createPublishBatch({
      batch_id: 'batch-mp', job_id: 'job-multipage-m5b', supplier_shop_id: 'sup-mp',
      draft_success_count: 4, draft_failed_count: 0,
      report_json: { erp: 'doudian', target_shop_id: targetShop, draft_ids: draftIds, items },
    });
    store.updateJobStatus('job-multipage-m5b', 'awaiting_publish_confirm', { current_step: pipeline.length });
    expect(store.resolveDraftApproval('job-multipage-m5b', ['batch-mp'], 'owner', true, [
      { batch_id: 'batch-mp', target_shop_id: targetShop, draft_ids: draftIds },
    ])).toBe(true);

    let failSecondPage = true;
    const beforeSubmitCalls: string[][] = [];
    const submittedBatches: string[][] = [];
    const web = {
      search1688ByImage: vi.fn(),
      draftTopProducts: vi.fn(),
      matchedOfferTarget: () => targetShop,
      publishDraftBatch: vi.fn(async ({ draftIds: reqIds, beforeSubmit }) => {
        if (failSecondPage) {
          const page1 = reqIds.slice(0, 2);
          beforeSubmitCalls.push(page1);
          beforeSubmit(page1);
          submittedBatches.push(page1);
          throw new Error('page 2 navigation interrupted');
        }
        beforeSubmitCalls.push(reqIds);
        beforeSubmit(reqIds);
        submittedBatches.push(reqIds);
        return { published_ids: reqIds };
      }),
      verifyPublished: vi.fn(async ({ draftIds: verifyIds }) => verifyIds),
    };

    const stageReq = {
      job_id: 'job-multipage-m5b', step_index: pipeline.length,
      module: 'M5b_Publish' as const, params: {},
    };
    const firstRun = await runM5bPublish(stageReq, store, web);
    expect(firstRun.status).toBe('awaiting_reconciliation');
    expect(beforeSubmitCalls).toEqual([['d-p1-1', 'd-p1-2']]);

    // Page-1 items must be unverified, while unclicked page-2 items remain pending!
    const afterCrash = store.listBatchPublishItemResults('batch-mp');
    expect(afterCrash.filter(i => i.status === 'unverified').map(i => i.draft_id)).toEqual(['d-p1-1', 'd-p1-2']);
    expect(afterCrash.filter(i => i.status === 'pending').map(i => i.draft_id)).toEqual(['d-p2-1', 'd-p2-2']);

    // Retry: must verify page-1 via verifyPublished (NOT re-submit page 1), and ONLY submit page-2!
    failSecondPage = false;
    store.updateJobStatus('job-multipage-m5b', 'running', { current_step: pipeline.length });
    const retryRun = await runM5bPublish(stageReq, store, web);
    expect(retryRun.status).toBe('done');
    expect(web.verifyPublished).toHaveBeenCalledWith(expect.objectContaining({ draftIds: ['d-p1-1', 'd-p1-2'] }));
    expect(submittedBatches).toEqual([['d-p1-1', 'd-p1-2'], ['d-p2-1', 'd-p2-2']]);
  } finally {
    store.close();
  }
});
