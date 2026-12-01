import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPipelineStageExecutor } from '../src/runner/real-stage-executor.js';
import {
  CaptchaDetectedError,
  type MobileAutomationAdapter,
  type WebAutomationAdapter,
} from '../src/runner/stage-adapters.js';
import { DeviceRunner } from '../src/runner/device-runner.js';
import { TaskStore } from '../src/store/task-store.js';

const shopUrl = (id: string) => `https://${id}.1688.com/page/offerlist.htm`;

describe('M1 -> M5b 完整流水线端到端集成测试', () => {
  let store: TaskStore;

  beforeEach(() => {
    store = new TaskStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('runs M1 -> M2 -> M3 -> M4 -> M5a(DraftReport) -> M5b(Published) and deduplicates shop on Job 2', async () => {
    const mobile: MobileAutomationAdapter = {
      async discoverDouyinItems() {
        return [
          {
            title: '春季重磅纯棉卫衣男',
            price: 120,
            sales: 320,
            image_path: '/tmp/dy_1.png',
          },
          {
            title: '低毛利基础款T恤',
            price: 60,
            sales: 180,
            image_path: '/tmp/dy_2.png',
          },
        ];
      },
      async searchPddByImage({ itemId }) {
        if (itemId.endsWith('_1')) {
          return [
            { title: '补差价运费链接', price: 1 },
            { title: '异常引流假低价', price: 10 },
            { title: '同款重磅纯棉卫衣男', price: 48 },
          ];
        }
        return [{ title: '基础款T恤', price: 50 }];
      },
    };

    const web: WebAutomationAdapter = {
      async search1688ByImage({ itemId }) {
        if (itemId.endsWith('_1')) {
          return [
            {
              shopName: '广州核心男装代发厂',
              shopUrl: shopUrl('gz_core_factory'),
              supportsDropshipping: true,
              repeatBuyerRate: 0.52,
              ratingScore: 4.9,
              unitPrice: 45, // margin = (120-45)/120 = 0.625
            },
          ];
        }
        return [
          {
            shopName: '低毛利T恤厂',
            shopUrl: shopUrl('low_margin_factory'),
            supportsDropshipping: true,
            repeatBuyerRate: 0.4,
            ratingScore: 4.5,
            unitPrice: 48, // margin = (60-48)/60 = 0.20 < 0.35
          },
        ];
      },
      async draftTopProducts({ topN }) {
        return {
          draft_success_count: topN - 1,
          draft_failed_count: 1,
          warnings: ['1 款商品缺少尺码图已跳过'],
          draft_ids: Array.from({ length: topN - 1 }, (_unused, index) => `draft-${index}`),
        };
      },
      async verifyPublished() { return []; },
      async publishDraftBatch({ erp, draftIds, beforeSubmit }) {
          beforeSubmit();
        expect(erp).toBe('doudian');
        expect(draftIds).toHaveLength(29);
        return { published_ids: draftIds };
      },
    };

    const executor = createPipelineStageExecutor({ store, mobile, web });
    const runner = new DeviceRunner(store, executor, async () => undefined);

    store.createJob({
      job_id: 'job_e2e_1',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
      raw_prompt: '男装 10-1000 上30款',
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '男装', sales_min: 10, sales_max: 1000, limit: 2 } },
        { module: 'M2_PriceCheck', params: {} },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M4_Enrich', params: { min_margin: 0.35 } },
        { module: 'M5a_Draft', params: { erp: 'doudian', top_n: 30 } },
      ],
    });

    store.enqueueOrStartJob('job_e2e_1');
    const r1 = await runner.submitStage({ job_id: 'job_e2e_1', step_index: 0, module: 'M1_Discover', params: { keyword: '男装', limit: 2 } });
    expect(r1.status).toBe('done');
    expect(store.listJobItems('job_e2e_1')).toHaveLength(2);

    const r2 = await runner.submitStage({ job_id: 'job_e2e_1', step_index: 1, module: 'M2_PriceCheck', params: {} });
    expect(r2.status).toBe('done');
    expect(store.listJobItems('job_e2e_1')[0].pdd_floor_price).toBe(48);

    const r3 = await runner.submitStage({ job_id: 'job_e2e_1', step_index: 2, module: 'M3_Sourcing', params: {} });
    expect(r3.status).toBe('done');

    const r4 = await runner.submitStage({ job_id: 'job_e2e_1', step_index: 3, module: 'M4_Enrich', params: { min_margin: 0.35 } });
    expect(r4.status).toBe('done');
    expect(r4.summary.qualified).toBe(1);
    expect(r4.summary.rejected_margin).toBe(1);

    // M5a: 进草稿箱并输出 DraftReport，状态变为 awaiting_publish_confirm
    const r5a = await runner.submitStage({ job_id: 'job_e2e_1', step_index: 4, module: 'M5a_Draft', params: { erp: 'doudian', top_n: 30 } });
    expect(r5a.status).toBe('awaiting_publish_confirm');
    expect(r5a.draft_report?.draft_success_count).toBe(29);
    expect(r5a.draft_report?.shop_names).toEqual(['广州核心男装代发厂']);
    expect(store.getJob('job_e2e_1')?.status).toBe('awaiting_publish_confirm');

    expect(store.resolveDraftApproval('job_e2e_1', r5a.draft_report!.batch_ids, 'ou_1', true)).toBe(true);
    const r5b = await runner.submitStage({
      job_id: 'job_e2e_1',
      step_index: 5,
      module: 'M5b_Publish',
      params: {},
    });
    expect(r5b.status).toBe('done');
    expect(r5b.summary.published_products).toBe(29);
    expect(store.getJob('job_e2e_1')?.status).toBe('done');
    expect(store.isShopAlreadyPublishedOrDrafted('gz_core_factory')).toBe(true);

    // Job 2 再次搜到同一家店，M4 应全局去重拦截
    store.createJob({
      job_id: 'job_e2e_2',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
      raw_prompt: '男装二轮',
      pipeline: store.getJob('job_e2e_1')!.pipeline.slice(0, 4),
    });
    store.enqueueOrStartJob('job_e2e_2');
    await runner.submitStage({ job_id: 'job_e2e_2', step_index: 0, module: 'M1_Discover', params: { keyword: '男装', limit: 1 } });
    await runner.submitStage({ job_id: 'job_e2e_2', step_index: 1, module: 'M2_PriceCheck', params: {} });
    await runner.submitStage({ job_id: 'job_e2e_2', step_index: 2, module: 'M3_Sourcing', params: {} });
    const secondM4 = await runner.submitStage({ job_id: 'job_e2e_2', step_index: 3, module: 'M4_Enrich', params: { min_margin: 0.35 } });
    expect(secondM4.summary.qualified).toBe(0);
    expect(secondM4.summary.rejected_duplicate_shop).toBe(1);
  });

  it('catches CaptchaDetectedError, uploads screenshot, and pauses job cleanly', async () => {
    store.createJob({
      job_id: 'job_captcha',
      feishu_chat_id: 'oc_1',
      sender_open_id: 'ou_1',
      raw_prompt: '男装',
      pipeline: [{ module: 'M1_Discover', params: {} }],
    });

    const mobile: MobileAutomationAdapter = {
      async discoverDouyinItems() {
        throw new CaptchaDetectedError('M1_Discover', '/tmp/captcha.png');
      },
      async searchPddByImage() {
        return [];
      },
    };
    const web: WebAutomationAdapter = {
      async search1688ByImage() {
        return [];
      },
      async draftTopProducts() {
        return { draft_success_count: 0, draft_failed_count: 0, warnings: [], draft_ids: [] };
      },
      async verifyPublished() { return []; },
      async publishDraftBatch() {
        return { published_ids: [] };
      },
    };

    const executor = createPipelineStageExecutor({
      store,
      mobile,
      web,
      uploadCaptchaImage: async () => 'img_v3_mock_key',
    });
    const runner = new DeviceRunner(store, executor, async () => undefined);

    store.enqueueOrStartJob('job_captcha');
    const res = await runner.submitStage({
      job_id: 'job_captcha',
      step_index: 0,
      module: 'M1_Discover',
      params: {},
      resume_url: 'http://localhost:5678/webhook-waiting/99',
    });

    expect(res.status).toBe('paused_captcha');
    expect(res.feishu_image_key).toBe('img_v3_mock_key');
    expect(store.getJob('job_captcha')?.status).toBe('paused_captcha');
  });
});
