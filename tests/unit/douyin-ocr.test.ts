import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { readDouyinDetail, readDouyinGrid, readDouyinHeroCrop, readRegularDouyinPrice } from '../../src/adapters/douyin-ocr.js';

const size = { width: 1000, height: 2200 };
const line = (text: string, left: number, right: number, top: number) => ({
  text, left, right, top, bottom: top + 40, score: 0.99,
});
const tabs = [line('综合', 70, 140, 220), line('商品', 220, 290, 220)];

async function screenshot(activeLeft: number) {
  const pixels = Buffer.alloc(size.width * size.height, 255);
  for (let y = 280; y < 287; y += 1) {
    pixels.fill(0, y * size.width + activeLeft, y * size.width + activeLeft + 40);
  }
  return sharp(pixels, { raw: { ...size, channels: 1 } }).png().toBuffer();
}

describe('抖音本地 OCR', () => {
  it('区分综合和商品标签，并按列匹配标题、价格、销量', async () => {
    const lines = [...tabs,
      line('夹克商品甲', 25, 210, 1520), line('夹克商品乙', 540, 735, 1520),
      line('店铺新人减30元', 25, 210, 1561),
      line('¥208新人价已售21件', 25, 240, 1610), line('￥177已售500+件', 540, 730, 1610),
    ];
    expect(await readDouyinGrid(await screenshot(85), lines, size)).toEqual({ state: 'select_products', tabTap: [255, 240] });
    expect(await readDouyinGrid(await screenshot(240), lines, size)).toMatchObject({ state: 'products', cards: [
      { title: '夹克商品甲', price: 208, salesCount: 21 }, { title: '夹克商品乙', price: 177, salesCount: 500 },
    ] });
    expect(await readDouyinGrid(await screenshot(240), tabs, size)).toBeUndefined();
  });

  it('读取普通售价和已售数字，标题遮挡时交回视觉模型', () => {
    const lines = [line('¥359起', 40, 160, 1250), line('新人价¥179起', 240, 380, 1250),
      line('已售500+', 800, 940, 1260), line('JEEPSPIRIT吉普秋季立领皮夹克男大码', 170, 920, 1410),
      line('外套潮流休闲时尚男士宽松', 50, 550, 1460), line('125人正在看', 250, 400, 1650),
    ];
    const title = 'JEEPSPIRIT吉普男士';
    expect(readDouyinDetail(lines, size, title)).toMatchObject({ price: 359, salesCount: 500,
      title: 'JEEPSPIRIT吉普秋季立领皮夹克男大码外套潮流休闲时尚男士宽松' });
    expect(readDouyinDetail([...lines, line('已减平台券30元 · 剩00:26:39', 390, 800, 1440)], size, title)).toBeUndefined();
  });

  it('排除新人价与缺少普通售价的低价结果', () => {
    const regular = line('¥3.88起', 37, 232, 1588);
    const newbie = line('新人价¥0.01起', 235, 529, 1588);
    const title = '新疆100%纯棉短袖t恤';
    const details = [line('已售1000+', 788, 955, 1595),
      line('新疆100%纯棉短袖t恤男女同款白色打底衫', 45, 932, 1748)];
    expect(readDouyinDetail([regular, newbie, ...details], size, title)).toMatchObject({ price: 3.88, salesCount: 1000 });
    expect(readDouyinDetail([newbie, ...details], size, title)).toBeUndefined();
    expect(readRegularDouyinPrice('￥3.88起 新人价￥0.01起')).toBe(3.88);
    expect(readRegularDouyinPrice('¥0.01起')).toBeUndefined();
    expect(readRegularDouyinPrice('¥0.50')).toBe(.5);
    expect(readRegularDouyinPrice('¥9.9 会员专享')).toBeUndefined();
    expect(readRegularDouyinPrice('定金¥10')).toBeUndefined();
  });

  it('在合并标签中定位「图集」点击坐标并兼容前缀与首字偏差', () => {
    const hd = { width: 1440, height: 3200 };
    const merged = { text: '图集 评价 尺码', left: 1077, right: 1377, top: 1935, bottom: 1990, score: 0.96 };
    const detail = readDouyinDetail([
      merged,
      { text: '最后1天¥145.9起', left: 104, right: 657, top: 2085, bottom: 2210, score: 0.99 },
      { text: '已售500+', left: 55, right: 273, top: 2218, bottom: 2277, score: 0.99 },
      { text: '抖音旗舰秋冬季漂亮出片灰色高领连衣裙子女2026新款', left: 68, right: 1332, top: 2698, bottom: 2768, score: 0.99 },
    ], hd, '冬装秋冬季漂亮出片');

    expect(detail).toBeDefined();
    expect(detail?.hasGalleryTab).toBe(true);
    expect(detail?.galleryTap?.[0]).toBeCloseTo(1114.5, 1);
    expect(detail?.galleryTap?.[1]).toBeCloseTo(1962.5, 1);
    expect(detail?.title).toBe('秋冬季漂亮出片灰色高领连衣裙子女2026新款');

    const activeGallery = readDouyinDetail([
      { text: '七天视频图集1/5', left: 805, right: 1271, top: 1439, bottom: 1555, score: 0.98 },
      { text: '最后1天¥189.8', left: 108, right: 630, top: 1613, bottom: 1724, score: 0.99 },
      { text: '已售11', left: 53, right: 199, top: 1739, bottom: 1802, score: 0.99 },
      { text: '抖音旗舰出片漂亮设计感小众针织连衣裙', left: 74, right: 1358, top: 2019, bottom: 2089, score: 0.99 },
    ], hd, '抖音旗舰出片漂亮设计感');
    expect(activeGallery?.hasGalleryTab).toBe(false);
    expect(activeGallery?.galleryTap).toBeUndefined();
  });

  it('通过状态栏和主图底边标签定位干净主图裁切框，缺失价格销量锚点时回退视觉模型', () => {
    const hd = { width: 1440, height: 3200 };
    const crop = readDouyinHeroCrop([
      { text: '上午11:50', left: 230, right: 453, top: 68, bottom: 123, score: 0.99 },
      { text: '找同款旗舰', left: 39, right: 312, top: 1437, bottom: 1510, score: 0.99 },
      { text: '评他昼降', left: 1167, right: 1427, top: 1452, bottom: 1542, score: 0.67 },
      { text: '最后1天¥145.9起', left: 106, right: 657, top: 1610, bottom: 1724, score: 0.99 },
      { text: '已售500+', left: 55, right: 273, top: 1737, bottom: 1797, score: 0.99 },
    ], hd);

    expect(crop).toEqual({
      left: 0,
      top: 136,
      width: 1440,
      height: 1285,
    });
    expect(readDouyinHeroCrop([{ text: '上午11:50', left: 230, right: 453, top: 68, bottom: 123, score: 0.99 }], hd)).toBeUndefined();
  });
});
