import { describe, expect, it } from 'vitest';
import { continueJobPlan, planMultiShopJob } from '../../src/domain/pipeline.js';
import { TaskStore } from '../../src/store/task-store.js';

describe('Multi-shop planning and parent-child fanout', () => {
  it('plans single-shop vs multi-shop fanout, converts deferred M2 to full M2, and rejects whole_shop/miaoshou', () => {
    const single = planMultiShopJob({
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '夹克' } },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
      ],
      targetShopIds: ['shop-a'],
      publishPolicy: 'manual_review',
    });
    expect(single.mode).toBe('single');
    expect(single.target_shop_id).toBe('shop-a');
    expect(single.fanout_config).toBeNull();
    expect(single.pipeline.find(s => s.module === 'M5a_Draft')?.params.target_shop_id).toBe('shop-a');

    const multi = planMultiShopJob({
      pipeline: [
        { module: 'M1_Discover', params: { keyword: '夹克' } },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M2_PriceCheck', params: { scope: 'deferred_enrich' } },
        { module: 'M4_Enrich', params: { min_margin: 0.4 } },
        { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers', top_n: 20 } },
      ],
      targetShopIds: ['shop-a', 'shop-b'],
      publishPolicy: 'auto',
    });
    expect(multi.mode).toBe('multi');
    expect(multi.publish_policy).toBeNull();
    expect(multi.pipeline.map(s => s.module)).toEqual(['M1_Discover', 'M2_PriceCheck', 'M3_Sourcing']);
    expect(multi.pipeline.find(s => s.module === 'M2_PriceCheck')?.params.scope).toBeUndefined();
    expect(multi.fanout_config).toEqual({
      target_shop_ids: ['shop-a', 'shop-b'],
      downstream_pipeline: [
        { module: 'M4_Enrich', params: { min_margin: 0.4 } },
        { module: 'M5a_Draft', params: { erp: 'doudian', draft_only: true, top_n: 20, copy_mode: 'matched_offers' } },
      ],
      publish_policy: 'auto',
    });

    expect(() => planMultiShopJob({
      pipeline: [
        { module: 'M1_Discover', params: {} },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'whole_shop' } },
      ],
      targetShopIds: ['shop-a'],
    })).toThrow('不支持整店采集或妙手');

    expect(() => planMultiShopJob({
      pipeline: [
        { module: 'M1_Discover', params: {} },
        { module: 'M3_Sourcing', params: {} },
        { module: 'M5a_Draft', params: { erp: 'miaoshou' } },
      ],
      targetShopIds: ['shop-a', 'shop-b'],
    })).toThrow('不支持整店采集或妙手');
  });

  it('fans out child jobs atomically on managed M3 completion and blocks continueCompletedJob', () => {
    const store = new TaskStore(':memory:');
    try {
      const plan = planMultiShopJob({
        pipeline: [
          { module: 'M1_Discover', params: { keyword: '连衣裙' } },
          { module: 'M3_Sourcing', params: {} },
          { module: 'M4_Enrich', params: { min_margin: 0.35 } },
          { module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } },
        ],
        targetShopIds: ['shop-a', 'shop-b'],
        publishPolicy: 'manual_review',
      });
      const parentId = 'job_00000000-0000-4000-8000-000000000501';
      store.createAndStartJob({
        job_id: parentId,
        owner_id: 'dashboard:op',
        raw_prompt: '连衣裙',
        pipeline: plan.pipeline,
        target_shop_id: plan.target_shop_id,
        fanout_config: plan.fanout_config,
      });

      const s1 = store.reserveStage({ job_id: parentId, module: 'M1_Discover', step_index: 0 });
      store.startStage(s1);
      store.insertCandidateItem({
        job_id: parentId,
        item_id: `${parentId}_item_1`,
        douyin_title: '法式连衣裙',
        douyin_price: 120,
        douyin_sales: 80,
        image_path: 'cap.png',
        douyin_detail_screenshot_path: 'detail.png',
      });
      store.updateItemPddPrice(`${parentId}_item_1`, [{ title: '同款', price: 65 }], 65);
      store.completeStage({ job_id: parentId, step_index: 0, module: 'M1_Discover', status: 'done', summary: { discovered_count: 1 } }, false, s1.execution_id!);

      const s2 = store.reserveStage({ job_id: parentId, module: 'M3_Sourcing', step_index: 1 });
      store.startStage(s2);
      store.upsertSupplierShop({ shop_id: 'sup-fan-1', shop_name: '广州大厂', shop_url: 'https://sup-fan-1.1688.com' });
      store.updateItemSourcing(`${parentId}_item_1`, 'sup-fan-1', 42, '1016023091513', [{ shopId: 'sup-fan-1', shopUrl: 'https://sup-fan-1.1688.com', supportsDropshipping: true, repeatBuyerRate: 0.4, ratingScore: 4.9, offerId: '1016023091513', unitPrice: 42 }]);
      store.completeStage({ job_id: parentId, step_index: 1, module: 'M3_Sourcing', status: 'done', summary: { sourced_count: 1 } }, false, s2.execution_id!);

      const parent = store.getJob(parentId)!;
      expect(parent.status).toBe('done');
      const children = store.listChildJobs(parentId);
      expect(children).toHaveLength(2);
      expect(children.map(c => c.target_shop_id)).toEqual(['shop-a', 'shop-b']);

      for (const child of children) {
        expect(child.job_id).toMatch(/^job_/);
        expect(child.parent_job_id).toBe(parentId);
        expect(child.publish_policy).toBe('manual_review');
        expect(child.pipeline.map(s => s.module)).toEqual(['M4_Enrich', 'M5a_Draft']);
        const childItems = store.listJobItems(child.job_id);
        expect(childItems).toHaveLength(1);
        expect(childItems[0]!.source_item_id).toBe(`${parentId}_item_1`);
        expect(childItems[0]!.pdd_floor_price).toBe(65);
        expect(childItems[0]!.filter_decision).toBe('pending');
        expect(store.resolveItemEvidenceSource(child.job_id, childItems[0]!.item_id)).toMatchObject({
          jobId: parentId,
          itemId: `${parentId}_item_1`,
        });
        expect(() => continueJobPlan(child, { enrich: 'yes' }, true)).toThrow('不支持继续追加');
      }

      expect(() => continueJobPlan(parent, { draft: 'yes' }, true)).toThrow('不支持继续追加');
      expect(store.continueCompletedJob(parentId, [{ module: 'M4_Enrich', params: { min_margin: 0.35 } }], 'manual_review', true).status).toBe('conflict');
      // Unrelated job ID must never access parent's item evidence.
      expect(store.resolveItemEvidenceSource('unrelated-job', `${parentId}_item_1`)).toBeNull();
    } finally {
      store.close();
    }
  });

  it('does not fan out child jobs when parent ends with zero matched sourcing items', () => {
    const store = new TaskStore(':memory:');
    try {
      const plan = planMultiShopJob({
        pipeline: [
          { module: 'M1_Discover', params: { keyword: '冷门款' } },
          { module: 'M3_Sourcing', params: {} },
          { module: 'M5a_Draft', params: { erp: 'doudian' } },
        ],
        targetShopIds: ['shop-a', 'shop-b'],
      });
      const parentId = 'job_00000000-0000-4000-8000-000000000502';
      store.createAndStartJob({
        job_id: parentId, owner_id: 'owner', raw_prompt: '冷门款',
        pipeline: plan.pipeline, fanout_config: plan.fanout_config,
      });
      const s1 = store.reserveStage({ job_id: parentId, module: 'M1_Discover', step_index: 0 });
      store.startStage(s1);
      store.insertCandidateItem({
        job_id: parentId, item_id: `${parentId}_item_1`, douyin_title: '冷门无货款',
        douyin_price: 90, douyin_sales: 20, image_path: 'img.png',
      });
      store.completeStage({ job_id: parentId, step_index: 0, module: 'M1_Discover', status: 'done', summary: { discovered_count: 1 } }, false, s1.execution_id!);
      const s2 = store.reserveStage({ job_id: parentId, module: 'M3_Sourcing', step_index: 1 });
      store.startStage(s2);
      store.recordItemSourcingResult(`${parentId}_item_1`, { status: 'no_supplier', candidates: [] });
      store.completeStage({ job_id: parentId, step_index: 1, module: 'M3_Sourcing', status: 'done', summary: { sourced_count: 0 } }, false, s2.execution_id!);

      const parent = store.getJob(parentId)!;
      expect(parent.status).toBe('done');
      expect(parent.error_msg).toContain('未创建分店铺货任务');
      expect(store.listChildJobs(parentId)).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
