import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agentFromAdbDevice, getConnectedDevicesWithDetails } from '@midscene/android';
import sharp from 'sharp';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import {
  CaptchaDetectedError,
  type DiscoveredDouyinItem,
  type MobileAutomationAdapter,
} from '../runner/stage-adapters.js';

const DEVICE_IMG_DIR = '/sdcard/Pictures/douyin-shangjia';

const exec = promisify(execFile);
async function adb(args: string[]): Promise<Buffer> {
  const { stdout } = await exec('adb', args, { encoding: 'buffer', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 });
  return stdout;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseOptionalNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

/** 归一化商品标题前 16 个字符，用于在列表截取标题与详情全标题之间去重 */
export function normalizeCardTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 16);
}

export interface ListCardRaw {
  title?: unknown;
  price?: unknown;
  salesCount?: unknown;
}

export interface ListCandidate {
  title: string;
  price: number;
  salesCount: number;
}

/** 在列表页预筛：过滤空标题、已访问标题和明确超出销量区间的卡片，并将已知达标款排在未知销量(-1)之前 */
export function selectListCandidates(
  cards: ListCardRaw[],
  options: { salesMin: number; salesMax: number; visitedTitles: ReadonlySet<string> },
): ListCandidate[] {
  const candidates: ListCandidate[] = [];
  for (const card of cards) {
    const title = typeof card.title === 'string' ? card.title.trim() : '';
    if (!title || options.visitedTitles.has(normalizeCardTitle(title))) continue;
    const parsedSales = parseOptionalNumber(card.salesCount);
    const salesCount = Number.isFinite(parsedSales) ? Math.round(parsedSales) : -1;
    if (salesCount >= 0 && (salesCount < options.salesMin || salesCount > options.salesMax)) continue;
    const price = parseOptionalNumber(card.price);
    candidates.push({ title, price, salesCount });
  }
  return candidates.sort((a, b) => (a.salesCount >= 0 ? 0 : 1) - (b.salesCount >= 0 ? 0 : 1));
}

/** 计算确定性翻屏手势（约滑动 48% 屏高，避免 aiAct 规划开销） */
export function computeScrollGesture(width: number, height: number): {
  x: number;
  startY: number;
  endY: number;
  durationMs: number;
} {
  return {
    x: Math.round(width * 0.5),
    startY: Math.round(height * 0.78),
    endY: Math.round(height * 0.3),
    durationMs: 450,
  };
}

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 计算并校验缩放后的像素裁剪框；越界、比例漂移或过小时返回 null */
export function computeCropBox(
  rect: CropRect | undefined,
  shotSize: { width: number; height: number },
  imageSize: { width: number; height: number },
  options: { requireUnclipped?: boolean; minSide?: number } = {},
): CropRect | null {
  if (!rect || rect.width <= 8 || rect.height <= 8) return null;
  if (!shotSize.width || !shotSize.height || !imageSize.width || !imageSize.height) return null;
  const scaleX = imageSize.width / shotSize.width;
  const scaleY = imageSize.height / shotSize.height;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0 || Math.abs(scaleX / scaleY - 1) > 0.02) {
    return null;
  }
  const left = Math.max(0, Math.floor(rect.left * scaleX));
  const top = Math.max(0, Math.floor(rect.top * scaleY));
  const width = Math.min(imageSize.width, Math.ceil((rect.left + rect.width) * scaleX)) - left;
  const height = Math.min(imageSize.height, Math.ceil((rect.top + rect.height) * scaleY)) - top;
  const minSide = options.minSide ?? (options.requireUnclipped ? 200 : 100);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < minSide || height < minSide) return null;
  if (options.requireUnclipped) {
    const topRatio = top / imageSize.height;
    const bottomRatio = (top + height) / imageSize.height;
    const heightToWidth = height / width;
    if (topRatio < 0.21 || bottomRatio > 0.94 || heightToWidth < 0.92 || heightToWidth > 2.2) return null;
  }
  return { left, top, width, height };
}

async function getCurrentFocus(udid: string): Promise<string> {
  const out = await adb(['-s', udid, 'shell', 'dumpsys window | grep mCurrentFocus || true']);
  return out.toString('utf8');
}

async function tapPhysical(udid: string, x: number, y: number): Promise<void> {
  await adb(['-s', udid, 'shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]);
}

async function swipePhysical(
  udid: string,
  gesture: { x: number; startY: number; endY: number; durationMs: number },
): Promise<void> {
  await adb([
    '-s', udid, 'shell', 'input', 'swipe',
    String(gesture.x), String(gesture.startY), String(gesture.x), String(gesture.endY), String(gesture.durationMs),
  ]);
}

async function ensureBackOnSearchList(udid: string): Promise<boolean> {
  for (let step = 0; step < 4; step += 1) {
    const focus = await getCurrentFocus(udid);
    if (focus.includes('SearchResultActivity')) return true;
    if (!focus.includes('com.ss.android.ugc.aweme')) return false;
    await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
    await sleep(700);
  }
  return (await getCurrentFocus(udid)).includes('SearchResultActivity');
}

async function captureScreenshot(udid: string, localPath: string, devicePath: string): Promise<void> {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  await adb(['-s', udid, 'shell', 'mkdir', '-p', path.posix.dirname(devicePath)]);
  await adb(['-s', udid, 'shell', 'screencap', '-p', devicePath]);
  await adb(['-s', udid, 'pull', devicePath, localPath]);
  await adb([
    '-s',
    udid,
    'shell',
    'am',
    'broadcast',
    '-a',
    'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
    '-d',
    `file://${devicePath}`,
  ]);
}

async function pushAndScanImage(udid: string, localPath: string, devicePath: string): Promise<void> {
  await adb(['-s', udid, 'shell', 'mkdir', '-p', path.posix.dirname(devicePath)]);
  await adb(['-s', udid, 'push', localPath, devicePath]);
  await adb(['-s', udid, 'shell', 'touch', devicePath]);
  await adb([
    '-s',
    udid,
    'shell',
    'am',
    'broadcast',
    '-a',
    'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
    '-d',
    `file://${devicePath}`,
  ]);
}

/**
 * 基于 @midscene/android 的真机自动化适配器（M1 抖音详情页选品 + M2 拼多多以图搜款）
 */
export class MidsceneAndroidAdapter implements MobileAutomationAdapter {
  private pddSession?: { udid: string; agent: Awaited<ReturnType<typeof agentFromAdbDevice>> };

  constructor(
    private readonly dataDir = path.resolve(process.cwd(), 'data/captures'),
    private readonly deviceId?: string,
    private readonly recordEvidence = false,
  ) {}

  private async connect() {
    const devices = await getConnectedDevicesWithDetails();
    if (devices.length === 0) {
      throw new Error('未检测到已连接的 Android 真机，请检查 adb devices');
    }
    const device = this.deviceId ? devices.find(device => device.udid === this.deviceId) : devices[0];
    if (!device) throw new Error('指定的 Android 真机未连接或未授权，请检查 ANDROID_DEVICE_ID');
    const { udid } = device;
    const agent = await agentFromAdbDevice(udid, {
      appNameMapping: {
        douyin: 'com.ss.android.ugc.aweme',
        pinduoduo: 'com.xunmeng.pinduoduo',
      },
      autoDismissKeyboard: false,
      keyboardDismissStrategy: 'back-first',
      imeStrategy: 'always-yadb',
    });
    return { udid, agent };
  }

  private async ensurePddSession() {
    if (!this.pddSession) {
      const session = await this.connect();
      await session.agent.launch('pinduoduo');
      this.pddSession = session;
    }
    return this.pddSession;
  }

  async releaseMobileSession(): Promise<void> {
    const session = this.pddSession;
    this.pddSession = undefined;
    if (session) {
      await session.agent.destroy().catch(() => undefined);
    }
  }

  private async throwIfRisk(udid: string, jobId: string, hasRisk: boolean): Promise<void> {
    if (!hasRisk) return;
    const shotPath = path.join(this.dataDir, jobId, `captcha_m1_${Date.now()}.png`);
    await captureScreenshot(udid, shotPath, `${DEVICE_IMG_DIR}/captcha_m1.png`);
    throw new CaptchaDetectedError('M1_Discover', shotPath);
  }

  async discoverDouyinItems(input: {
    jobId: string;
    keyword: string;
    salesMin: number;
    salesMax: number;
    limit: number;
  }): Promise<DiscoveredDouyinItem[]> {
    const { udid, agent } = await this.connect();
    const results: DiscoveredDouyinItem[] = [];
    const visitedTitles = new Set<string>();
    const maxScrolls = Math.max(input.limit * 4, 8);
    const maxDetailOpens = Math.max(input.limit * 3, 6);
    let detailOpens = 0;
    let lastScreenSize: { width: number; height: number } | undefined;

    const checkRisk = async () => {
      const hasRisk = await agent.aiBoolean('当前页面是否出现滑块验证码、安全验证或强制登录弹窗');
      await this.throwIfRisk(udid, input.jobId, hasRisk);
    };

    const encodedKeyword = encodeURIComponent(input.keyword).replace(/'/g, '%27');
    const openSearchProductsTab = async () => {
      await agent.launch('douyin');
      await sleep(1500);
      await adb([
        '-s', udid, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW',
        '-d', `'snssdk1128://search?keyword=${encodedKeyword}'`,
      ]);
      await sleep(2500);
      try {
        await agent.aiTap('顶部标签栏中的「商品」标签');
      } catch (error) {
        await checkRisk();
        throw error;
      }
      await sleep(2500);
      await checkRisk();
    };

    const queryDetail = () => agent.aiQuery<{
      hasRisk?: boolean;
      hasBlockingPopup?: boolean;
      hasGalleryTab?: boolean;
      title?: string;
      price?: number;
      salesCount?: number;
    }>(
      '提取当前抖音商品详情页信息，返回 JSON：{ hasRisk: 是否出现滑块验证码/安全验证/强制登录(布尔), hasBlockingPopup: 是否有遮挡标题或销量的优惠券/补贴弹窗(布尔), hasGalleryTab: 顶部主图区右下角是否可见「图集」切换按钮(布尔), title: 完整商品标题, price: 主售价数字(元), salesCount: 已售销量换算后的整数(例如“已售1.2万”填12000，“已售700+”填700，找不到填-1) }',
    );

    const coerceDetail = (detail: Awaited<ReturnType<typeof queryDetail>>) => {
      const title = typeof detail?.title === 'string' ? detail.title.trim() : '';
      const price = parseOptionalNumber(detail?.price);
      const parsedSales = parseOptionalNumber(detail?.salesCount);
      const salesCount = Number.isFinite(parsedSales) ? Math.round(parsedSales) : -1;
      return { title, price, salesCount };
    };

    const saveProductImage = async (
      localPath: string,
      listScreenshot: Buffer,
      listCrop: CropRect | null,
      options: { hasBlockingPopup: boolean; hasGalleryTab: boolean },
    ) => {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      if (listCrop) {
        await sharp(listScreenshot).extract(listCrop).png().toFile(localPath);
        return;
      }
      if (options.hasBlockingPopup) {
        await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
        await sleep(700);
      }
      if (options.hasGalleryTab) {
        await agent.aiTap('顶部商品主图区域右下角的「图集」按钮');
        await sleep(1800);
      }
      const uiContext = await agent.getUIContext();
      const screenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      const { rect } = await agent.aiLocate(
        '页面顶部当前展示的完整商品主图照片区域（排除顶部返回/搜索图标、右下角「视频/图集/评价」按钮以及下方款式缩略图和价格区域）',
        { uiContext },
      );
      const imgMeta = await sharp(screenshot).metadata();
      const crop = computeCropBox(rect, uiContext.shotSize, { width: imgMeta.width ?? 0, height: imgMeta.height ?? 0 }, { minSide: 200 });
      if (!crop) throw new Error('无法定位可用于图搜的商品主图');
      await sharp(screenshot).extract(crop).png().toFile(localPath);
    };

    try {
      await openSearchProductsTab();

      for (let scrollIndex = 0; scrollIndex <= maxScrolls && results.length < input.limit && detailOpens < maxDetailOpens; scrollIndex += 1) {
        if (scrollIndex > 0 && !(await ensureBackOnSearchList(udid))) {
          await openSearchProductsTab();
        }

        const listState = await agent.aiQuery<{
          hasRisk?: boolean;
          cards?: ListCardRaw[];
        }>(
          '识别当前抖音商品搜索结果列表页，返回 JSON：{ hasRisk: 是否出现滑块验证码/安全验证/强制登录弹窗(布尔), cards: 当前屏幕可见商品卡片数组(按从左到右、从上到下排序，最多6个)，每项含 { title: 卡片商品标题文本, price: 价格数字(元), salesCount: 销量换算后的纯整数(如“已售1万+件”填10000，“已售700+件”填700，“月销350”填350，找不到销量填-1) } }',
        );
        if (listState?.hasRisk) {
          await this.throwIfRisk(udid, input.jobId, true);
        }

        const candidates = selectListCandidates(Array.isArray(listState?.cards) ? listState.cards : [], {
          salesMin: input.salesMin,
          salesMax: input.salesMax,
          visitedTitles,
        });

        for (const candidate of candidates) {
          if (results.length >= input.limit || detailOpens >= maxDetailOpens) break;
          const normCandidate = normalizeCardTitle(candidate.title);
          if (visitedTitles.has(normCandidate)) continue;
          visitedTitles.add(normCandidate);

          const listUiContext = await agent.getUIContext();
          const listScreenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          const meta = await sharp(listScreenshot).metadata();
          if (!meta.width || !meta.height) throw new Error('无法读取列表截图尺寸');
          lastScreenSize = { width: meta.width, height: meta.height };

          const located = await agent.aiLocate(
            `商品卡片「${candidate.title.slice(0, 18)}」的商品主图区域（仅商品照片本身，排除下方标题、价格和店铺标签）`,
            { uiContext: listUiContext },
          );
          if (!located?.center) continue;

          const scaleX = meta.width / listUiContext.shotSize.width;
          const scaleY = meta.height / listUiContext.shotSize.height;
          if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) continue;

          const listCrop = computeCropBox(
            located.rect,
            listUiContext.shotSize,
            { width: meta.width, height: meta.height },
            { requireUnclipped: true },
          );

          await tapPhysical(udid, located.center[0] * scaleX, located.center[1] * scaleY);
          await sleep(2200);
          detailOpens += 1;

          if ((await getCurrentFocus(udid)).includes('SearchResultActivity')) {
            await tapPhysical(udid, located.center[0] * scaleX, located.center[1] * scaleY);
            await sleep(2000);
            if ((await getCurrentFocus(udid)).includes('SearchResultActivity')) continue;
          }

          let detail = await queryDetail();
          if (detail?.hasRisk) await this.throwIfRisk(udid, input.jobId, true);
          let coerced = coerceDetail(detail);

          if (detail?.hasBlockingPopup && (!coerced.title || coerced.salesCount < 0)) {
            await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
            await sleep(800);
            if (!(await getCurrentFocus(udid)).includes('SearchResultActivity')) {
              detail = await queryDetail();
              if (detail?.hasRisk) await this.throwIfRisk(udid, input.jobId, true);
              coerced = coerceDetail(detail);
            }
          }

          if (coerced.title) visitedTitles.add(normalizeCardTitle(coerced.title));

          if (
            coerced.title &&
            Number.isFinite(coerced.price) &&
            coerced.price > 0 &&
            coerced.salesCount >= input.salesMin &&
            coerced.salesCount <= input.salesMax
          ) {
            const localPath = path.join(this.dataDir, input.jobId, `douyin_${results.length + 1}.png`);
            await saveProductImage(localPath, listScreenshot, listCrop, {
              hasBlockingPopup: Boolean(detail?.hasBlockingPopup),
              hasGalleryTab: Boolean(detail?.hasGalleryTab),
            });
            results.push({
              title: coerced.title,
              price: coerced.price,
              sales: coerced.salesCount,
              image_path: localPath,
            });
          }

          if (results.length >= input.limit) break;
          await ensureBackOnSearchList(udid);
        }

        if (results.length >= input.limit || detailOpens >= maxDetailOpens) break;

        if (!lastScreenSize) {
          const shot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          const meta = await sharp(shot).metadata();
          if (meta.width && meta.height) lastScreenSize = { width: meta.width, height: meta.height };
        }
        if (!lastScreenSize) break;
        await swipePhysical(udid, computeScrollGesture(lastScreenSize.width, lastScreenSize.height));
        await sleep(1200);
      }
    } finally {
      await agent.destroy();
    }

    return results;
  }

  async searchPddByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
  }): Promise<PddPriceCandidate[]> {
    const { udid, agent } = await this.ensurePddSession();
    const devicePath = `${DEVICE_IMG_DIR}/${input.itemId}.png`;

    try {
      await pushAndScanImage(udid, input.localImagePath, devicePath);
      await agent.aiAct('点击搜索栏右侧相机图标，从相册选择最新一张图片进行以图搜款');

      const hasRisk = await agent.aiBoolean('当前页面是否出现拼多多滑块验证码或安全验证弹窗');
      if (hasRisk) {
        const shotPath = path.join(this.dataDir, input.jobId, `captcha_m2_${Date.now()}.png`);
        await captureScreenshot(udid, shotPath, `${DEVICE_IMG_DIR}/captcha_m2.png`);
        throw new CaptchaDetectedError('M2_PriceCheck', shotPath);
      }

      const rawItems = await agent.aiQuery<PddPriceCandidate[]>(
        '提取当前以图搜款列表最靠前的最多 10 个商品，返回 JSON 数组，每项含 { title: 商品标题, price: 价格数字(元), salesText: 销量文本 }',
      );
      if (this.recordEvidence) {
        const target = path.join(this.dataDir, input.jobId, `pdd_${input.itemId}_${Date.now()}.png`);
        try {
          const image = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.writeFile(target, image);
        } catch (error) {
          console.warn('[Evidence] 拼多多页面截图未保存', error);
        }
      }
      await agent.back();
      return Array.isArray(rawItems) ? rawItems : [];
    } catch (error) {
      await this.releaseMobileSession();
      throw error;
    }
  }
}
