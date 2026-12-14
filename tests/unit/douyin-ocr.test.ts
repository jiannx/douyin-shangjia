import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { captureCleanDouyinHero, inspectDouyinDetailHero, readDouyinDetail, readDouyinGrid, readRegularDouyinPrice } from '../../src/adapters/douyin-ocr.js';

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

  it('兼容商品标题前缀与首字偏差', () => {
    const hd = { width: 1440, height: 3200 };
    const merged = { text: '图集 评价 尺码', left: 1077, right: 1377, top: 1935, bottom: 1990, score: 0.96 };
    const detail = readDouyinDetail([
      merged,
      { text: '最后1天¥145.9起', left: 104, right: 657, top: 2085, bottom: 2210, score: 0.99 },
      { text: '已售500+', left: 55, right: 273, top: 2218, bottom: 2277, score: 0.99 },
      { text: '抖音旗舰秋冬季漂亮出片灰色高领连衣裙子女2026新款', left: 68, right: 1332, top: 2698, bottom: 2768, score: 0.99 },
    ], hd, '冬装秋冬季漂亮出片');

    expect(detail).toBeDefined();
    expect(detail?.title).toBe('秋冬季漂亮出片灰色高领连衣裙子女2026新款');

    const activeGallery = readDouyinDetail([
      { text: '七天视频图集1/5', left: 805, right: 1271, top: 1439, bottom: 1555, score: 0.98 },
      { text: '最后1天¥189.8', left: 108, right: 630, top: 1613, bottom: 1724, score: 0.99 },
      { text: '已售11', left: 53, right: 199, top: 1739, bottom: 1802, score: 0.99 },
      { text: '抖音旗舰出片漂亮设计感小众针织连衣裙', left: 74, right: 1358, top: 2019, bottom: 2089, score: 0.99 },
    ], hd, '抖音旗舰出片漂亮设计感');
    expect(activeGallery).toMatchObject({ title: '出片漂亮设计感小众针织连衣裙', price: 189.8, salesCount: 11 });
  });

  it('识别详情页默认停留在视频标签和领券浮层遮挡，已切到图集时不重复点击', async () => {
    const hd = { width: 1000, height: 2000 };
    const makePillImage = async (activeRange: [number, number]) => {
      const pixels = Buffer.alloc(hd.width * hd.height, 70);
      for (let y = 1200; y < 1260; y += 1) {
        pixels.fill(235, y * hd.width + activeRange[0], y * hd.width + activeRange[1]);
      }
      return sharp(pixels, { raw: { ...hd, channels: 1 } }).png().toBuffer();
    };
    const pillLines = [
      { text: '视频', left: 620, right: 700, top: 1210, bottom: 1250, score: 0.99 },
      { text: '图集 尺码 达人秀', left: 720, right: 965, top: 1210, bottom: 1250, score: 0.96 },
    ];
    const toastLine = { text: '获得平台券满60减30', left: 300, right: 700, top: 900, bottom: 950, score: 0.96 };

    const videoActiveImg = await makePillImage([615, 705]);
    const videoHint = await inspectDouyinDetailHero(videoActiveImg, [...pillLines, toastLine], hd);
    expect(videoHint.hasHeroToast).toBe(true);
    expect(videoHint.galleryTap).toBeDefined();
    expect(videoHint.galleryTap![0]).toBeGreaterThan(720);
    expect(videoHint.galleryTap![0]).toBeLessThan(800);
    expect(videoHint.galleryTap![1]).toBe(1230);

    const galleryActiveImg = await makePillImage([715, 795]);
    const galleryHint = await inspectDouyinDetailHero(galleryActiveImg, pillLines, hd);
    expect(galleryHint.hasHeroToast).toBe(false);
    expect(galleryHint.hasHeroModal).toBe(false);
    expect(galleryHint.galleryTap).toBeUndefined();
  });

  it('在白底视频下以小亮度差切到图集，并识别已激活的图集页数不重复点击', async () => {
    const hd = { width: 1000, height: 2000 };
    const pixels = Buffer.alloc(hd.width * hd.height, 163);
    for (let y = 1200; y < 1260; y += 1) {
      pixels.fill(182, y * hd.width + 615, y * hd.width + 705);
    }
    const whiteBgVideo = await sharp(pixels, { raw: { ...hd, channels: 1 } }).png().toBuffer();
    const hint = await inspectDouyinDetailHero(whiteBgVideo, [
      { text: '视频', left: 620, right: 700, top: 1210, bottom: 1250, score: 0.99 },
      { text: '图集', left: 720, right: 790, top: 1210, bottom: 1250, score: 0.99 },
    ], hd);
    expect(hint.galleryTap).toEqual([755, 1230]);
    expect(hint.hasHeroModal).toBe(false);

    const activeGalleryHint = await inspectDouyinDetailHero(whiteBgVideo, [
      { text: '视频', left: 620, right: 700, top: 1210, bottom: 1250, score: 0.99 },
      { text: '图集1/5', left: 720, right: 820, top: 1210, bottom: 1250, score: 0.99 },
    ], hd);
    expect(activeGalleryHint.galleryTap).toBeUndefined();
  });

  it('识别限时补贴券等全屏领券弹窗并优先定位关闭按钮，多步恢复后才返回干净主图', async () => {
    const hd = { width: 1440, height: 3200 };
    const blank = await sharp({
      create: { width: hd.width, height: hd.height, channels: 3, background: { r: 20, g: 20, b: 20 } },
    }).png().toBuffer();
    const modalLines = [
      { text: '恭喜获得限时补贴券', left: 222, right: 1221, top: 879, bottom: 1011, score: 1 },
      { text: '平台券', left: 630, right: 813, top: 1158, bottom: 1232, score: 1 },
      { text: '30元', left: 518, right: 945, top: 1292, bottom: 1561, score: 0.98 },
      { text: '已达门槛・优惠已扣减30', left: 421, right: 1025, top: 1556, bottom: 1619, score: 0.97 },
      { text: '开心收下', left: 593, right: 844, top: 1829, bottom: 1906, score: 1 },
      { text: '优惠券已放入「券红包」中', left: 440, right: 1003, top: 1968, bottom: 2031, score: 0.96 },
      { text: 'X', left: 685, right: 752, top: 2224, bottom: 2290, score: 0.72 },
    ];
    const modalHint = await inspectDouyinDetailHero(blank, modalLines, hd);
    expect(modalHint.hasHeroModal).toBe(true);
    expect(modalHint.galleryTap).toBeUndefined();
    expect(modalHint.modalDismissTap).toEqual([718.5, 1867.5]);

    const fallbackCloseHint = await inspectDouyinDetailHero(
      blank,
      modalLines.filter(entry => entry.text !== '开心收下'),
      hd,
    );
    expect(fallbackCloseHint.hasHeroModal).toBe(true);
    expect(fallbackCloseHint.modalDismissTap).toEqual([718.5, 2257]);

    // a) Video -> tap gallery -> modal pops up -> tap dismiss -> still on video -> tap gallery -> clean gallery
    const videoBuf = Buffer.from('video-detail');
    const modalBuf = Buffer.from('modal-popup');
    const galleryBuf = Buffer.from('clean-gallery');
    const taps: Array<[number, number]> = [];
    let step = 0;
    const screens = [
      { image: modalBuf, lines: modalLines, size: hd },
      { image: videoBuf, lines: [], size: hd },
      { image: galleryBuf, lines: [], size: hd },
    ];
    const hints = [modalHint, { galleryTap: [1125, 1962] as [number, number], hasHeroToast: false, hasHeroModal: false }, { hasHeroToast: false, hasHeroModal: false }];
    const cleanA = await captureCleanDouyinHero(
      { screenshot: videoBuf, heroHint: { galleryTap: [1125, 1962], hasHeroToast: false, hasHeroModal: false } },
      {
        checkTime: () => undefined,
        tap: async (x, y) => { taps.push([x, y]); },
        pressBack: async () => undefined,
        isBackOnSearchList: async () => false,
        wait: async () => undefined,
        readScreen: async () => screens[step++],
        capture: async () => galleryBuf,
        inspect: async () => hints[step - 1]!,
      },
    );
    expect(cleanA).toBe(galleryBuf);
    expect(taps).toEqual([[1125, 1962], [718.5, 1867.5], [1125, 1962]]);

    // b) Modal without dismiss button -> pressBack -> taps gallery -> clean gallery
    let backs = 0;
    let bStep = 0;
    const cleanB = await captureCleanDouyinHero(
      { screenshot: modalBuf, heroHint: { hasHeroToast: false, hasHeroModal: true } },
      {
        checkTime: () => undefined,
        tap: async (x, y) => { taps.push([x, y]); },
        pressBack: async () => { backs += 1; },
        isBackOnSearchList: async () => false,
        wait: async () => undefined,
        readScreen: async () => (bStep++ === 0
          ? { image: videoBuf, lines: [], size: hd }
          : { image: galleryBuf, lines: [], size: hd }),
        capture: async () => galleryBuf,
        inspect: async img => img === videoBuf
          ? { galleryTap: [1100, 1950], hasHeroToast: false, hasHeroModal: false }
          : { hasHeroToast: false, hasHeroModal: false },
      },
    );
    expect(backs).toBe(1);
    expect(cleanB).toBe(galleryBuf);

    // c) Persistent modal never overwrites unobstructed initial detail screenshot
    const cleanC = await captureCleanDouyinHero(
      { screenshot: videoBuf, heroHint: { galleryTap: [1125, 1962], hasHeroToast: false, hasHeroModal: false } },
      {
        checkTime: () => undefined,
        tap: async () => undefined,
        pressBack: async () => undefined,
        isBackOnSearchList: async () => false,
        wait: async () => undefined,
        readScreen: async () => ({ image: modalBuf, lines: modalLines, size: hd }),
        capture: async () => modalBuf,
        inspect: async () => modalHint,
      },
      2,
    );
    expect(cleanC).toBe(videoBuf);
  });
});
