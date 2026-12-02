import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCropBox,
  computeScrollGesture,
  hasProductLogo,
  normalizeCardTitle,
  selectListCandidates,
} from '../src/adapters/midscene-android-adapter.js';
import { createFeishuImageUploader } from '../src/feishu/image-uploader.js';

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

  it('checks the product crop without sending the full device screenshot', async () => {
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

  it('validates crop boxes for scale alignment, min dimensions, and unclipped list boundaries', () => {
    const shotSize = { width: 720, height: 1600 };
    const imageSize = { width: 1440, height: 3200 };

    expect(
      computeCropBox({ left: 360, top: 560, width: 340, height: 360 }, shotSize, imageSize, {
        requireUnclipped: true,
      }),
    ).toEqual({ left: 720, top: 1120, width: 680, height: 720 });

    // Clipped under sticky search/filter header on list page (real HiPanda regression case)
    expect(
      computeCropBox({ left: 32, top: 595, width: 670, height: 555 }, imageSize, imageSize, {
        requireUnclipped: true,
      }),
    ).toBeNull();

    // Clipped near bottom navigation bar
    expect(
      computeCropBox({ left: 360, top: 1200, width: 340, height: 390 }, shotSize, imageSize, {
        requireUnclipped: true,
      }),
    ).toBeNull();

    // Extreme aspect ratio
    expect(
      computeCropBox({ left: 20, top: 300, width: 680, height: 120 }, shotSize, imageSize, {
        requireUnclipped: true,
      }),
    ).toBeNull();

    // Scale drift > 2%
    expect(
      computeCropBox({ left: 100, top: 300, width: 200, height: 200 }, { width: 720, height: 1500 }, imageSize),
    ).toBeNull();

    // Too small (< 100px)
    expect(
      computeCropBox({ left: 100, top: 300, width: 40, height: 40 }, shotSize, imageSize),
    ).toBeNull();
  });
});

describe('Feishu image uploader token cache', () => {
  function createTempPng(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-upload-test-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'captcha.png');
    fs.writeFileSync(filePath, Buffer.from('fake-png-bytes'));
    return filePath;
  }

  it('reuses cached tenant_access_token across consecutive uploads', async () => {
    const imagePath = createTempPng();
    let tokenRequests = 0;
    const authHeaders: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        tokenRequests += 1;
        return new Response(JSON.stringify({ tenant_access_token: 't-cached-1', expire: 7200 }), { status: 200 });
      }
      authHeaders.push(new Headers(init?.headers).get('Authorization') ?? '');
      return new Response(JSON.stringify({ data: { image_key: `img_${authHeaders.length}` } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const upload = createFeishuImageUploader('cli_test_app', 'secret_123');
    expect(await upload(imagePath)).toBe('img_1');
    expect(await upload(imagePath)).toBe('img_2');
    expect(tokenRequests).toBe(1);
    expect(authHeaders).toEqual(['Bearer t-cached-1', 'Bearer t-cached-1']);
  });

  it('invalidates cached token on HTTP 401 and refreshes once before retrying upload', async () => {
    const imagePath = createTempPng();
    let tokenRequests = 0;
    let uploadAttempts = 0;
    const authHeaders: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        tokenRequests += 1;
        return new Response(
          JSON.stringify({ tenant_access_token: `t-token-${tokenRequests}`, expire: 7200 }),
          { status: 200 },
        );
      }
      uploadAttempts += 1;
      authHeaders.push(new Headers(init?.headers).get('Authorization') ?? '');
      if (uploadAttempts === 1) {
        return new Response(JSON.stringify({ code: 99991663 }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: { image_key: 'img_retried' } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const upload = createFeishuImageUploader('cli_test_app', 'secret_123');
    expect(await upload(imagePath)).toBe('img_retried');
    expect(tokenRequests).toBe(2);
    expect(uploadAttempts).toBe(2);
    expect(authHeaders).toEqual(['Bearer t-token-1', 'Bearer t-token-2']);
  });
});
