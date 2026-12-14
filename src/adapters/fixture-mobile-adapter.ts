import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import { normalizeCardTitle, type DiscoveredDouyinItem, type DouyinDiscoveryInput,
  type DouyinDiscoveryResult, type MobileAutomationAdapter } from '../runner/stage-adapters.js';
import { writeItemEvidence } from '../store/item-evidence.js';

interface FixtureItem {
  douyin_item_id?: string;
  title: string;
  price: number;
  sales: number;
  hero_image: string;
  detail_screenshot?: string;
  keywords?: string[];
  pdd_candidates?: PddPriceCandidate[];
  pdd_result_screenshot?: string;
}

export class FixtureMobileAdapter implements MobileAutomationAdapter {
  private readonly manifestPath: string;

  constructor(private readonly captureDir: string,
    manifestPath = process.env.MOBILE_FIXTURE_MANIFEST || 'tests/fixtures/pipeline/manifest.json') {
    this.manifestPath = path.resolve(manifestPath);
  }

  private async loadItems(): Promise<FixtureItem[]> {
    const manifest = JSON.parse(await readFile(this.manifestPath, 'utf8'));
    if (!Array.isArray(manifest?.items)) throw new Error('预制图清单需要 items 数组');
    return manifest.items;
  }

  private source(file: string): string {
    return path.resolve(path.dirname(this.manifestPath), file);
  }

  async discoverDouyinItems(input: DouyinDiscoveryInput): Promise<DouyinDiscoveryResult> {
    if (!/^[a-z\d_-]{1,120}$/i.test(input.jobId)) throw new Error('Invalid fixture job ID');
    const fixtures = await this.loadItems();
    const keyword = input.keyword.trim().toLowerCase();
    const matches = fixtures.filter(item => item.keywords?.some(term => term.trim().toLowerCase() === keyword));
    const titles = new Set(input.existingTitles?.map(normalizeCardTitle));
    const ids = new Set<string>();
    const directory = path.resolve(this.captureDir, input.jobId);
    await mkdir(directory, { recursive: true });
    const items: DiscoveredDouyinItem[] = [];
    const expired = () => Boolean(input.signal?.aborted) || (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs);

    input.onProgress?.({ kind: 'searching' });
    for (const [index, item] of fixtures.entries()) {
      if (items.length >= input.limit || expired()) break;
      if (matches.length && !matches.includes(item)) continue;
      input.onProgress?.({ kind: 'checking', title: item.title });
      if (item.sales < input.salesMin || item.sales > input.salesMax) {
        if (input.metrics) input.metrics.rejected_sales_count += 1;
        input.onProgress?.({ kind: 'rejected_sales', title: item.title });
        continue;
      }
      const title = normalizeCardTitle(item.title);
      if (!title || titles.has(title) || (item.douyin_item_id && ids.has(item.douyin_item_id))) {
        if (input.metrics) input.metrics.rejected_duplicate_count += 1;
        input.onProgress?.({ kind: 'rejected_duplicate', title: item.title });
        continue;
      }
      const copy = async (file: string, kind: string) => {
        const target = path.join(directory, `fixture-${index}-${kind}${path.extname(file)}`);
        await copyFile(this.source(file), target);
        return target;
      };
      const candidate = {
        douyin_item_id: item.douyin_item_id, title: item.title, price: item.price, sales: item.sales,
        image_path: await copy(item.hero_image, 'hero'),
        detail_screenshot_path: item.detail_screenshot ? await copy(item.detail_screenshot, 'detail') : undefined,
      };
      if (expired()) break;
      if (input.onItem?.(candidate) === false) {
        if (input.metrics) input.metrics.rejected_duplicate_count += 1;
        input.onProgress?.({ kind: 'rejected_duplicate', title: item.title });
        continue;
      }
      titles.add(title);
      if (item.douyin_item_id) ids.add(item.douyin_item_id);
      items.push(candidate);
    }

    const stopReason = items.length >= input.limit ? 'target_reached' : expired() ? 'time_limit_reached'
      : items.length ? 'search_exhausted' : fixtures.length ? 'no_qualified_items' : 'no_results';
    return { items, stopReason, searchRetries: 0, logoRejectedCount: 0 };
  }

  async searchPddByImage({ jobId, itemId, localImagePath }: Parameters<MobileAutomationAdapter['searchPddByImage']>[0]) {
    const fixtures = await this.loadItems();
    // The capture filename preserves the manifest index across M1/M2 and Worker restarts.
    const index = /^fixture-(\d+)-hero\.[^.]+$/.exec(path.basename(localImagePath));
    const item = (index && fixtures[Number(index[1])]) ||
      fixtures.find(candidate => candidate.douyin_item_id === itemId) ||
      fixtures.find(candidate => this.source(candidate.hero_image) === path.resolve(localImagePath));
    const candidates = item?.pdd_candidates ?? [];
    if (item && (item.pdd_result_screenshot || item.pdd_candidates)) {
      const screenshots = item.pdd_result_screenshot
        ? [{ image: await readFile(this.source(item.pdd_result_screenshot)), label: '拼多多图搜预制截图' }] : [];
      await writeItemEvidence(this.captureDir, jobId, itemId, { kind: 'pdd', acceptance: true, candidates }, screenshots);
    }
    return candidates;
  }
}
