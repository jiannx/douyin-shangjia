import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { samePddCards, findPddAlbumPhoto, matchesExpandedPddPhoto, matchesPddResultPhoto, readPddActivity, readPddOcrPrices, readPddScreen } from '../../src/adapters/pdd-screen.js';

const packageName = 'com.xunmeng.pinduoduo';
const node = (attributes: string, children = '') =>
  `<node package="${packageName}" bounds="[0,0][100,100]" ${attributes}>${children}</node>`;
const view = (...nodes: string[]) => `<?xml version="1.0"?><hierarchy>${nodes.join('\n')}</hierarchy>`;
const realSamples = ['sweatshirt-11', 'hoodie-set-89', 'jacket-209'];
const readSample = (name: string) => readFile(new URL(`../fixtures/real-samples/${name}.jpg`, import.meta.url));

describe('拼多多本地图搜', () => {
  it('返回列表仅复用同尺寸且待访问商品未变化的页面', async () => {
    const cards = [0, 100].map(left => ({ quote: { title: '商品', price: 30 }, tap: { left, top: 20, width: 100, height: 100 } }));
    const image = await sharp(await readSample(realSamples[0])).resize(200, 140).png().toBuffer();
    const change = (top: number) => sharp(image).composite([{ input: { create: {
      width: 1, height: 1, channels: 3, background: 'red',
    } }, left: 150, top }]).png().toBuffer();
    expect(await samePddCards(image, await change(10), cards)).toBe(true);
    expect(await samePddCards(image, await change(80), cards)).toBe(false);
    expect(await samePddCards(image, await change(80), cards.slice(0, 1))).toBe(true);
    expect(await samePddCards(image, await sharp(image).resize(200, 150).toBuffer(), cards)).toBe(false);
    expect(await samePddCards(image, image, [{ quote: cards[0].quote }])).toBe(false);
    expect(await samePddCards(image, Buffer.alloc(0), cards)).toBe(false);
  });

  it('只对有可展开原图的结果页识别下拉面板，并核验商品主体', async () => {
    const bar = node('', node('text="搜图片同款"'));
    const panel = '<node package="com.xunmeng.pinduoduo" bounds="[0,0][400,600]" class="android.widget.ScrollView">' +
      node('class="android.widget.ImageView"') + '</node>';
    expect(readPddScreen(view(bar))).toEqual({ state: 'results' });
    expect(readPddScreen(view(panel, bar))).toMatchObject({ state: 'results', sheet: { width: 100, height: 100 } });
    const portrait = async (name: string) => sharp(await readSample(name)).resize(400, 850).png().toBuffer();
    const source = await portrait(realSamples[0]);
    const expanded = await sharp(source).composite([{ input: { create: {
      width: 400, height: 250, channels: 3, background: 'white',
    } }, top: 600, left: 0 }]).png().toBuffer();
    expect(await matchesExpandedPddPhoto(expanded, source)).toBe(true);
    expect(await matchesExpandedPddPhoto(expanded, await portrait(realSamples[1]))).toBe(false);
  });

  it('点击可操作的相机入口，识别相机超时和安全验证', () => {
    expect(readPddScreen(view(
      node('content-desc="拍照搜索" clickable="false"'),
      node('content-desc="拍照搜索" clickable="true"'),
    ))).toEqual({ state: 'home', camera: { left: 0, top: 0, width: 100, height: 100 } });
    expect(readPddScreen(view(node('text="请对准商品或码，保持手机稳定"'), node('text="取消"'))))
      .toMatchObject({ state: 'camera_timeout' });
    expect(readPddScreen(view(node('text="请拖动滑块完成验证"'), node('text="搜图片同款"'))))
      .toEqual({ state: 'security_verification' });
  });

  it('读取同一商品卡片的完整标题和价格，无法识别的报价留给兜底', () => {
    const card = (price: string) => node('', node(
      '', node('class="android.widget.TextView" text="格子半身裙" content-desc="格子半身裙 &amp; 针织两件套"'),
    ) + node('', node('', node('text="¥"') + node(`text="${price}"`) + node('text="已拼79件"'))));
    const heading = node('text="搜图片同款"');
    expect(readPddScreen(view(heading, card('35.08')))).toEqual({
      state: 'results', items: [{ title: '格子半身裙 & 针织两件套', price: 35.08, salesText: '已拼79件' }],
    });
    expect(readPddScreen(view(heading, card('35.08'), card('待加载')))).toEqual({ state: 'results' });
    expect(readPddScreen(view(heading, node('text="暂无相关商品"')))).toEqual({ state: 'results', items: [] });
    expect(readPddScreen(view(heading, node('clickable="true"', card('35.08'))))).toMatchObject({
      cards: [{ quote: { title: '格子半身裙 & 针织两件套', price: 35.08 }, tap: { left: 0, top: 0, width: 100, height: 100 } }],
    });
  });

  it('只从当前商品详情读取商品 ID，舍弃分享和会话参数', () => {
    const top = (instance: string, route: string) =>
      `  ACTIVITY ${packageName}/.activity.NewPageActivity ${instance} pid=123\n    "url": "${route}",\n`;
    const goods = top('ab123', 'goods.html?tracking=sample&goods_id=1025677109545');
    const results = top('cd456', 'sjs_search_img.html');
    expect(readPddActivity(results + goods)).toEqual({ state: 'goods', instance: 'ab123', goodsId: '1025677109545' });
    expect(readPddActivity(goods + results)).toEqual({ state: 'results', instance: 'cd456' });
    expect(readPddActivity(goods + '  ACTIVITY com.other/.Main 123abc pid=456\n')).toBeUndefined();
    expect(readPddActivity(top('ab123', 'goods.html?goods_id=1025677109545&goods_id=1225677109545'))).toBeUndefined();
  });

  it('从 OCR 结果中关联同列标题与活动价，跳过装饰标签', () => {
    const line = (text: string, top: number, left = 0, score = 0.99) =>
      ({ text, score, left, right: left + 200, top, bottom: top + 28 });
    const lines = [
      line('搜图片同款', 100), line('针织套装秋冬穿搭', 700), line('法式立领长袖连衣裙', 700, 510),
      line('先用后付', 750), line('¥35.08已拼79件', 778), line('快要抢光¥86.8本店已拼3877件', 778, 510),
    ];
    expect(readPddOcrPrices(lines, 1000)).toEqual([
      { title: '针织套装秋冬穿搭', price: 35.08, salesText: '已拼79件' },
      { title: '法式立领长袖连衣裙', price: 86.8, salesText: '本店已拼3877件' },
    ]);
    expect(readPddOcrPrices([...lines, line('¥89.9', 850, 510, 0.65)], 1000)).toBeUndefined();
  });

  it('相册首图属于其他商品时，只选和主图匹配的缩略图', async () => {
    const image = (background: string) => sharp({ create: { width: 48, height: 48, channels: 3, background } })
      .png().toBuffer();
    const [source, other] = await Promise.all([image('#942611'), image('#213950')]);
    const screenshot = await sharp({ create: { width: 96, height: 48, channels: 3, background: '#ffffff' } })
      .composite([{ input: other, left: 0, top: 0 }, { input: source, left: 48, top: 0 }]).png().toBuffer();
    const photos = [{ left: 0, top: 0, width: 48, height: 48 }, { left: 48, top: 0, width: 48, height: 48 }];
    const differences: number[] = [];
    await expect(findPddAlbumPhoto(screenshot, source, photos, differences)).resolves.toEqual(photos[1]);
    expect(differences).toHaveLength(2);
    expect(differences[0]).toBeGreaterThan(12);
    expect(differences[1]).toBe(0);
    await expect(findPddAlbumPhoto(screenshot, source, photos.slice(0, 1))).resolves.toBeUndefined();
    await expect(matchesPddResultPhoto(screenshot, source, photos[0])).resolves.toBe(false);
    await expect(matchesPddResultPhoto(screenshot, source, photos[1])).resolves.toBe(true);
  });

  it.each(realSamples)('结果页顶部主图 %s 只匹配同一商品', async (name) => {
    const source = await readSample(name);
    const { width, height } = await sharp(source).metadata();
    const photo = { left: 0, top: 0, width: 175, height: 174 };
    const screenshot = await sharp(source).extract({ left: 0, top: 0, width, height: height / 2 })
      .resize(photo.width, photo.height, { fit: 'cover' }).png().toBuffer();
    for (const candidate of realSamples) {
      expect(await matchesPddResultPhoto(screenshot, await readSample(candidate), photo), candidate).toBe(candidate === name);
    }
  });

  it('长截图先按相册尺寸裁切，结果页允许商品主体两侧留白', async () => {
    const source = await sharp(await readSample(realSamples[0])).resize(720, 1600, { fit: 'fill' }).png().toBuffer();
    const tile = { left: 0, top: 0, width: 355, height: 357 };
    const album = await sharp(source).resize(tile.width, tile.height).jpeg().toBuffer();
    const differences: number[] = [];
    expect(await findPddAlbumPhoto(album, source, [tile], differences)).toEqual(tile);
    expect(differences[0]).toBeLessThan(5);
    const photo = { left: 0, top: 0, width: 175, height: 174 };
    const result = await sharp(source).extract({ left: 0, top: 64, width: 720, height: 960 })
      .resize(photo.width, photo.height, { fit: 'contain', background: '#fff' }).jpeg().toBuffer();
    expect(await matchesPddResultPhoto(result, source, photo)).toBe(true);
    expect(await matchesPddResultPhoto(result, await readSample(realSamples[1]), photo)).toBe(false);
  });

  it.each(['centre', 'top'] as const)('相册支持 %s 裁切且只选同一商品', async (position) => {
    const photos = realSamples.map((_, index) => ({ left: index * 96, top: 0, width: 96, height: 96 }));
    const sources = await Promise.all(realSamples.map(readSample));
    const tiles = await Promise.all(sources.map(async (source, index) => ({
      input: await sharp(source).resize(96, 96, { fit: 'cover', position }).png().toBuffer(),
      left: photos[index].left, top: 0,
    })));
    const screenshot = await sharp({ create: { width: 96 * tiles.length, height: 96, channels: 3, background: '#ffffff' } })
      .composite(tiles).png().toBuffer();
    for (const [index, source] of sources.entries()) {
      await expect(findPddAlbumPhoto(screenshot, source, photos)).resolves.toEqual(photos[index]);
      await expect(findPddAlbumPhoto(screenshot, source, photos.filter(photo => photo !== photos[index]))).resolves.toBeUndefined();
    }
  });
});
