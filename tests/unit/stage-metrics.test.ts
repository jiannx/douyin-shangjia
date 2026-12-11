import type { Page } from 'playwright';
import { expect, it, vi } from 'vitest';
import { MidsceneWebAdapter } from '../../src/adapters/midscene-web-adapter.js';
import type { Alibaba1688ShopCandidate } from '../../src/domain/sourcing-1688.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { TaskStore } from '../../src/store/task-store.js';

it('M3 统计本次详情检查且跳过已缓存的 offer，M4 报告批量写入耗时', async () => {
  const store = new TaskStore(':memory:');
  vi.stubEnv('ALIBABA_1688_ENTRY_URL', 'https://example.1688.com/search');
  let time = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
    time += 10;
    return time;
  });
  const jobId = 'metrics';
  const stage = { job_id: jobId, step_index: 0, module: 'M3_Sourcing' as const, params: {} };
  try {
    store.createJob({ job_id: jobId, source: 'integration', owner_id: 'test', raw_prompt: 'test', pipeline: [stage] });
    store.insertCandidateItem({ item_id: 'a', job_id: jobId, douyin_title: '上衣',
      douyin_price: 100, douyin_sales: 10, image_path: '/tmp/item.png' });
    const shop = { shopName: '测试店', shopUrl: 'https://supplier.1688.com', supportsDropshipping: true,
      unitPrice: 20, repeatBuyerRate: 0.8, ratingScore: 4.9, offerId: '123456' };
    const detail = { isClosed: () => false, url: () => 'about:blank' };
    const page = { context: () => ({ newPage: async () => detail }) };
    const session = {
      page, agent: {}, imageSearchSubmitted: true, detailResults: new Map([['123457', null]]),
      detailOffers: [{ id: '123456', price: 20 }, { id: '123457', price: 60 }, { id: '123458', price: 25 }],
    };
    const web = new MidsceneWebAdapter();
    const internals = web as unknown as {
      withPage(job: string, entry: string, run: (value: typeof session) => Promise<Alibaba1688ShopCandidate[]>):
        Promise<Alibaba1688ShopCandidate[]>;
      checkCaptcha(): Promise<void>;
      read1688Offer(page: Page, offer: { id: string }): Promise<Alibaba1688ShopCandidate | null>;
      recordSourcing(): Promise<void>;
    };
    vi.spyOn(internals, 'withPage').mockImplementation((_job, _entry, run) => run(session));
    vi.spyOn(internals, 'checkCaptcha').mockResolvedValue(undefined);
    vi.spyOn(internals, 'recordSourcing').mockResolvedValue(undefined);
    const read = vi.spyOn(internals, 'read1688Offer')
      .mockImplementation(async (_page, offer) => offer.id === shop.offerId ? shop : null);
    const execute = createPipelineStageExecutor({ store, web, mobile: {
      discoverDouyinItems: vi.fn(), searchPddByImage: vi.fn(),
    } });
    const result = await execute(stage);
    expect(result.summary).toMatchObject({
      total_items: 1, sourced_count: 1, offers_checked: 2, detail_ms: 30, search_ms: 40,
    });
    expect(read.mock.calls.map(([, offer]) => offer.id)).toEqual(['123456', '123458']);
    expect(await execute({ ...stage, step_index: 1, module: 'M4_Enrich' })).toMatchObject({
      status: 'done', summary: { qualified: 1, db_write_ms: 10 },
    });
    expect(store.listJobItems(jobId)[0]).toMatchObject({ filter_decision: 'qualified', estimated_margin: 0.8 });
  } finally {
    clock.mockRestore();
    vi.unstubAllEnvs();
    store.close();
  }
});
