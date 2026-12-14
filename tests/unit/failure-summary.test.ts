import { describe, expect, it } from 'vitest';
import { buildSupplierFailureSummary, classifyFailureIssue } from '../../src/domain/failure-summary.js';

describe('supplier failure summary', () => {
  it('classifies real copy, audit, and publish failures cleanly for dealer messages', () => {
    expect(
      classifyFailureIssue(
        '商品属性[水洗标/吊牌图]必填,请先填写。可前往【搬家配置-属性预设】统一设置',
        'copy_failed',
      ),
    ).toEqual({
      category: '缺少水洗标/吊牌图',
      cleanDetail: '商品属性[水洗标/吊牌图]必填,请先填写',
      actionHint: '请补充提供「水洗标/吊牌图」',
    });

    expect(
      classifyFailureIssue(
        '110250142:【XL 臀围(cm) 102】需低于更高码数【XXL】',
        'copy_failed',
      ),
    ).toEqual({
      category: '尺码表参数异常',
      cleanDetail: '【XL 臀围(cm) 102】需低于更高码数【XXL】',
      actionHint: '请核对并修正商品尺码表数据',
    });

    expect(
      classifyFailureIssue('尺码表模板与尺码规格不一致,请[编辑重试]修改尺码表', 'copy_failed'),
    ).toEqual({
      category: '尺码表参数异常',
      cleanDetail: '尺码表模板与尺码规格不一致',
      actionHint: '请核对并修正商品尺码表数据',
    });

    expect(classifyFailureIssue('请上传品牌授权资质证明', 'audit_rejected')).toEqual({
      category: '缺少品牌授权资质证明',
      cleanDetail: '请上传品牌授权资质证明',
      actionHint: '请补充提供「品牌授权资质证明」',
    });

    expect(classifyFailureIssue(null, 'publish_failed')).toEqual({
      category: '正式上架被拒',
      cleanDetail: '正式上架失败',
      actionHint: '请核对商品资料与资质后重新上架',
    });
  });

  it('returns null when there are no failed entries', () => {
    expect(buildSupplierFailureSummary({ jobTitle: '男士外套', entries: [] })).toBeNull();
  });

  it('groups failures by supplier shop, builds ready-to-copy dealer text, and deduplicates repeats', () => {
    const summary = buildSupplierFailureSummary({
      jobTitle: '男士外套',
      targetShopLabel: '亿恩男装（亿恩男装）',
      entries: [
        {
          sourceId: '1015037584070',
          shopId: 'shop013946j832l19',
          shopName: '石狮市莱融贸易有限公司',
          shopUrl: 'https://shop013946j832l19.1688.com',
          stage: 'copy_failed',
          detail: '商品属性[水洗标/吊牌图]必填,请先填写。可前往【搬家配置-属性预设】统一设置',
        },
        {
          // Duplicate entry should collapse into a single item.
          sourceId: '1015037584070',
          shopId: 'shop013946j832l19',
          shopName: '石狮市莱融贸易有限公司',
          shopUrl: 'https://shop013946j832l19.1688.com',
          stage: 'copy_failed',
          detail: '商品属性[水洗标/吊牌图]必填,请先填写。可前往【搬家配置-属性预设】统一设置',
        },
        {
          sourceId: '712159628129',
          shopId: 'jiqifushi',
          shopName: '揭阳市揭东区锡场镇机器服饰网店',
          shopUrl: 'https://jiqifushi.1688.com',
          stage: 'copy_failed',
          detail: '110250142:【XL 臀围(cm) 102】需低于更高码数【XXL】',
          targetShopLabel: 'B店',
        },
        {
          sourceId: '1093160364469',
          productId: '381000001',
          shopId: 'jiqifushi',
          shopName: '揭阳市揭东区锡场镇机器服饰网店',
          shopUrl: 'https://jiqifushi.1688.com',
          stage: 'audit_rejected',
          detail: '抖店「全部商品」显示审核驳回（缺少质检报告）',
        },
      ],
    });

    expect(summary).not.toBeNull();
    expect(summary!.totalFailed).toBe(3);
    expect(summary!.shops).toHaveLength(2);

    const shopOne = summary!.shops[0]!;
    expect(shopOne.shopName).toBe('石狮市莱融贸易有限公司');
    expect(shopOne.copyText).toContain('您好，贵店（石狮市莱融贸易有限公司）有以下 1 款商品同步到抖店失败');
    expect(shopOne.copyText).toContain('https://detail.1688.com/offer/1015037584070.html');
    expect(shopOne.copyText).toContain('缺少水洗标/吊牌图');
    expect(shopOne.copyText).toContain('请补充提供「水洗标/吊牌图」');
    expect(shopOne.copyText).not.toContain('搬家配置-属性预设');

    const shopTwo = summary!.shops[1]!;
    expect(shopTwo.items).toHaveLength(2);
    expect(shopTwo.copyText).toContain('主要问题汇总：');
    expect(shopTwo.copyText).toContain('尺码表参数异常');
    expect(shopTwo.copyText).toContain('缺少质检报告');
    expect(shopTwo.copyText).toContain('（目标店铺：B店）');

    expect(summary!.fullCopyText).toContain('【失败商品汇总报告】男士外套（目标店铺：亿恩男装（亿恩男装））');
    expect(summary!.fullCopyText).toContain('共 2 家供货店铺、3 款商品失败');
    expect(summary!.fullCopyText).toContain('https://shop013946j832l19.1688.com');
  });
});
