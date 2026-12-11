import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeScrollGesture,
  hasProductLogo,
  normalizeCardTitle,
  selectListCandidates,
} from '../../src/adapters/midscene-android-adapter.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Android M1 list helpers', () => {
  it('normalizes titles consistently across truncated list cards and full detail titles', () => {
    const listTitle = '  HiPanda你好熊猫美式撞色连  ';
    const detailTitle = 'hipanda你好熊猫美式撞色连帽外套男秋冬季2026新款';
    expect(normalizeCardTitle(listTitle)).toBe('hipanda你好熊猫美式撞色连');
    expect(normalizeCardTitle(detailTitle)).toBe(normalizeCardTitle(listTitle));
  });

  it('filters visited/out-of-range cards and prioritizes confirmed in-range items over unknown sales', () => {
    const visited = new Set([normalizeCardTitle('已采集旧商品冬季防风连帽工装夹克男')]);
    const selected = selectListCandidates(
      [
        { title: '', price: 99, salesCount: 100 },
        { title: '已采集旧商品冬季防风连帽工装夹克男2026新款', price: 199, salesCount: 200 },
        { title: '销量过低商品', price: 89, salesCount: 5 },
        { title: '爆款超标卫衣', price: 149, salesCount: 10000 },
        { title: '未知销量商品A', price: 159, salesCount: -1 },
        { title: '达标商品1', price: 218, salesCount: 700 },
        { title: '未知销量商品B', price: 129, salesCount: null },
        { title: '达标商品2', price: 168, salesCount: 120 },
      ],
      { salesMin: 10, salesMax: 1000, visitedTitles: visited },
    );

    expect(selected.map(item => item.title)).toEqual([
      '达标商品1',
      '达标商品2',
      '未知销量商品A',
      '未知销量商品B',
    ]);
    expect(selected.map(item => item.salesCount)).toEqual([700, 120, -1, -1]);
  });

  it('computes deterministic vertical scroll gesture', () => {
    expect(computeScrollGesture(1440, 3200)).toEqual({
      x: 720,
      startY: 2496,
      endY: 960,
      durationMs: 450,
    });
  });

  it('checks the product photo in the supplied detail screenshot', async () => {
    const image = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#ffffff' } })
      .png().toBuffer();
    const ask = vi.fn<Parameters<typeof hasProductLogo>[1]>();
    ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect(await hasProductLogo(image, ask)).toBe(true);
    expect(await hasProductLogo(image, ask)).toBe(false);
    const [query, options] = ask.mock.calls[0];
    expect(query.prompt).toContain('左上角');
    expect(query.images).toHaveLength(1);
    expect(options).toEqual({ screenshotIncluded: false, domIncluded: false });
    const encoded = query.images[0].url.replace(/^data:image\/jpeg;base64,/, '');
    expect((await sharp(Buffer.from(encoded, 'base64')).metadata())).toMatchObject({ width: 768, height: 576 });
  });
});
