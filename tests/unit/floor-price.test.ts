import { describe, expect, it } from 'vitest';
import { calculateFloorPrice, computeEstimatedMargin } from '../../src/domain/floor-price.js';

describe('M2 FloorPrice 异常低价剔除算法', () => {
  it('filters out accessory bait SKUs and abnormally low prices (< 15% of Douyin price)', () => {
    const result = calculateFloorPrice(100, [
      { title: '补差价专用链接 运费差价', price: 1 },
      { title: '高档男装礼盒包装手提袋', price: 18 },
      { title: '引流假低价男装卫衣（仅展示）', price: 9.9 }, // < 15
      { title: '春季新款重磅纯棉宽松卫衣男', price: 42.5 },
      { title: '同款重磅纯棉卫衣男装潮牌', price: 38.0 },
      { title: '无效价格商品', price: 0 },
    ]);

    expect(result.floorPrice).toBe(38.0);
    expect(result.matchedItem?.title).toBe('同款重磅纯棉卫衣男装潮牌');
    expect(result.validCount).toBe(2);
    expect(result.droppedCount).toBe(4);
    expect(result.dropReasons).toEqual({
      invalid_price: 1,
      excluded_keyword: 2,
      below_min_ratio: 1,
    });
  });

  it('returns null floorPrice when all candidates are filtered out', () => {
    const result = calculateFloorPrice(200, [
      { title: '礼盒包装袋', price: 50 },
      { title: '异常低价引流款', price: 12 },
    ]);

    expect(result.floorPrice).toBeNull();
    expect(result.matchedItem).toBeNull();
    expect(result.validCount).toBe(0);
  });

  it('computes estimated gross margin accurately', () => {
    expect(computeEstimatedMargin(100, 60)).toBe(0.4);
    expect(computeEstimatedMargin(129, 49)).toBe(0.6202);
    expect(computeEstimatedMargin(0, 50)).toBe(-1);
  });
});
