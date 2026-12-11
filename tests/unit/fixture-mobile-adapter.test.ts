import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixtureMobileAdapter } from '../../src/adapters/fixture-mobile-adapter.js';
import { readItemEvidence } from '../../src/store/item-evidence.js';

const png = fileURLToPath(new URL('../fixtures/pipeline/sample-hero.png', import.meta.url));
const input = { jobId: 'job_fixture', keyword: '男装', salesMin: 10, salesMax: 100, limit: 10 };
const candidates = [{ title: '同款', price: 42 }];

describe('FixtureMobileAdapter', () => {
  let directory: string;
  let captureDir: string;
  let manifest: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'fixture-mobile-'));
    captureDir = path.join(directory, 'captures');
    manifest = path.join(directory, 'manifest.json');
    await copyFile(png, path.join(directory, 'hero.png'));
    await writeFile(manifest, JSON.stringify({ items: [
      { title: '黑色短袖', price: 90, sales: 20, hero_image: 'hero.png', detail_screenshot: 'hero.png',
        keywords: ['男装'], pdd_candidates: candidates, pdd_result_screenshot: 'hero.png' },
      { title: '低销量', price: 90, sales: 9, hero_image: 'hero.png', keywords: ['男装'] },
      { title: '高销量', price: 90, sales: 101, hero_image: 'hero.png', keywords: ['男装'] },
      { title: '白色短袖', price: 90, sales: 60, hero_image: 'hero.png', keywords: ['男装'] },
      { title: '连衣裙', price: 90, sales: 70, hero_image: 'hero.png', keywords: ['女装'] },
    ] }));
  });
  afterEach(async () => rm(directory, { force: true, recursive: true }));

  it('filters by keyword, sales, existing titles and limit, and copies capture images', async () => {
    const adapter = new FixtureMobileAdapter(captureDir, manifest);
    const onItem = vi.fn();
    const onProgress = vi.fn();
    const result = await adapter.discoverDouyinItems({ ...input, existingTitles: ['  白色短袖  '], onItem, onProgress });
    expect(result.items.map(item => item.title)).toEqual(['黑色短袖']);
    expect(onItem.mock.calls).toEqual([[result.items[0]]]);
    expect(onProgress).toHaveBeenCalledWith({ kind: 'rejected_sales', title: '低销量' });
    expect(onProgress).toHaveBeenCalledWith({ kind: 'rejected_sales', title: '高销量' });
    expect(onProgress).toHaveBeenCalledWith({ kind: 'rejected_duplicate', title: '白色短袖' });
    for (const file of [result.items[0].image_path, result.items[0].detail_screenshot_path!]) {
      expect(path.dirname(file)).toBe(path.join(captureDir, input.jobId));
      expect(await readFile(file)).toEqual(await readFile(png));
    }
    const fallback = await adapter.discoverDouyinItems({ ...input, keyword: '未知词', limit: 1 });
    expect(fallback.items.map(item => item.title)).toEqual(['黑色短袖']);
    expect(fallback.stopReason).toBe('target_reached');
  });

  it('recovers fixture identity from captures across Worker restarts and writes PDD evidence', async () => {
    const { items } = await new FixtureMobileAdapter(captureDir, manifest).discoverDouyinItems(input);
    const adapter = new FixtureMobileAdapter(captureDir, manifest);
    const itemId = input.jobId + '_item_1';
    expect(await adapter.searchPddByImage({ jobId: input.jobId, itemId, localImagePath: items[0].image_path })).toEqual(candidates);
    const evidence = await readItemEvidence(captureDir, input.jobId, itemId, 'pdd');
    expect(evidence).toMatchObject({ kind: 'pdd', candidates, acceptance: true });
    expect(await readFile(path.join(captureDir, input.jobId, evidence!.images[0].file))).toEqual(await readFile(png));
    expect(await adapter.searchPddByImage({ jobId: input.jobId, itemId: 'unknown',
      localImagePath: path.join(directory, 'unknown.png') })).toEqual([]);
  });

  it('loads the bundled manifest with usable image bytes and price candidates', async () => {
    const adapter = new FixtureMobileAdapter(captureDir);
    const { items } = await adapter.discoverDouyinItems({ ...input, limit: 1, salesMax: 1000 });
    expect(items).toHaveLength(1);
    expect(await readFile(items[0].image_path)).toEqual(await readFile(png));
    expect(await adapter.searchPddByImage({ jobId: input.jobId, itemId: 'fixture_item',
      localImagePath: items[0].image_path })).toHaveLength(1);
    expect(await readItemEvidence(captureDir, input.jobId, 'fixture_item', 'pdd')).toMatchObject({ images: [] });
  });

  it('loads the real samples via MOBILE_FIXTURE_MANIFEST and returns their image search candidates', async () => {
    const fixtures = fileURLToPath(new URL('../fixtures/real-samples/', import.meta.url));
    vi.stubEnv('MOBILE_FIXTURE_MANIFEST', path.join(fixtures, 'manifest.json'));
    try {
      const adapter = new FixtureMobileAdapter(captureDir);
      const { items } = await adapter.discoverDouyinItems({ ...input, salesMax: 1000 });
      expect(items.map(({ price, sales }) => ({ price, sales }))).toEqual([
        { price: 11, sales: 500 }, { price: 89, sales: 100 }, { price: 209.9, sales: 1000 },
      ]);
      expect(items[0].douyin_item_id).toBe('3856817343418204693');
      const filenames = ['sweatshirt-11.jpg', 'hoodie-set-89.jpg', 'jacket-209.jpg'];
      for (const [index, item] of items.entries()) {
        const original = await readFile(path.join(fixtures, filenames[index]));
        expect(await readFile(item.image_path)).toEqual(original);
        expect(await readFile(item.detail_screenshot_path!)).toEqual(original);
        expect(await adapter.searchPddByImage({ jobId: input.jobId, itemId: `fixture_item_${index}`,
          localImagePath: item.image_path })).toHaveLength(1);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
