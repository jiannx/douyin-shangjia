import { calculateFloorPrice } from '../domain/floor-price.js';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentFromAdbDevice, getConnectedDevicesWithDetails } from '@midscene/android';
import sharp from 'sharp';
import { DEFAULT_DISCOVERY_MINUTES, DISCOVERY_TIMEOUT_MESSAGE, type DiscoveryEvent } from '../domain/discovery-progress.js';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import { douyinIdFromProductRedirect, douyinProductShareUrl } from '../domain/product-links.js';
import { writeItemEvidence } from '../store/item-evidence.js';
import { androidBounds, readAndroidNodes, type ScreenBounds } from './android-ui.js';
import {
  captureCleanDouyinHero,
  inspectDouyinDetailHero,
  readDouyinDetail,
  readDouyinGrid,
  readRegularDouyinPrice,
  type DouyinDetailHeroHint,
  type OcrCard,
} from './douyin-ocr.js';
import { findPddAlbumPhoto, matchesExpandedPddPhoto, matchesPddResultPhoto, pddPhotoPermissionDenied, readPddActivity, readPddOcrPrices,
  readPddScreen, samePddCards, type PddResultCard, type PddScreen } from './pdd-screen.js';
import { OcrPool, type OcrSession } from './rapid-ocr.js';
import { discoveryMetrics, priceItemMetrics, type NavigationAttempt } from '../runner/stage-metrics.js';
import { parseVisionJson, type VisionHttpClient, type VisionUsage } from './vision-http.js';
import {
  ANDROID_SCREEN_ASLEEP_MESSAGE,
  CaptchaDetectedError,
  StageCancelledError,
  normalizeCardTitle,
  type DiscoveredDouyinItem,
  type DouyinDiscoveryInput,
  type DouyinDiscoveryResult,
  type MobileAutomationAdapter,
} from '../runner/stage-adapters.js';

const DEVICE_IMG_DIR = '/sdcard/Pictures/douyin-shangjia';
const DOUYIN_PACKAGE = 'com.ss.android.ugc.aweme';
const PDD_PACKAGE = 'com.xunmeng.pinduoduo';
const PDD_PHOTO_PERMISSION_MESSAGE = '拼多多图搜需要相册权限，请在 Android 设置中允许拼多多读取照片后重试。';

const exec = promisify(execFile);
async function adb(args: string[], timeout = 15_000): Promise<Buffer> {
  const { stdout } = await exec('adb', args, { encoding: 'buffer', timeout, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 });
  return stdout;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new StageCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StageCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type AndroidStage = 'M1_Discover' | 'M2_PriceCheck';

async function isDeviceAsleep(udid: string): Promise<boolean> {
  const power = await adb(['-s', udid, 'shell', 'dumpsys', 'power']);
  return /\bmWakefulness\s*=\s*(Asleep|Dozing)\b/.test(power.toString());
}

async function verifyDeviceReady(udid: string, stage: AndroidStage): Promise<void> {
  let asleep = await isDeviceAsleep(udid);
  if (asleep) {
    await adb(['-s', udid, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']).catch(() => undefined);
    for (let attempt = 0; asleep && attempt < 4; attempt += 1) {
      await sleep(500);
      asleep = await isDeviceAsleep(udid);
    }
  }
  if (asleep) {
    throw new CaptchaDetectedError(stage, undefined, ANDROID_SCREEN_ASLEEP_MESSAGE, 'android_unlock_required');
  }
  const policy = await adb(['-s', udid, 'shell', 'dumpsys', 'window', 'policy']);
  if (/\bKeyguardServiceDelegate\r?\n[ \t]+showing=true\b/.test(policy.toString())) {
    throw new CaptchaDetectedError(stage, undefined, 'Android 设备仍处于锁屏状态，请解锁设备后继续。', 'android_unlock_required');
  }
}

class DiscoveryTimedOut extends Error {}
class DouyinSearchUnavailable extends Error {}
class VisionRateLimitExceeded extends Error {}
class VisionPaymentRequired extends Error {}
class PddStaleResult extends Error {}

function visionHttpStatus(error: unknown, message: string): number | undefined {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') return error.status;
  const status = message.match(/\b(\d{3})\s+status code\b|\bHTTP\s+(\d{3})\b/i);
  const code = status?.[1] ?? status?.[2] ?? message.match(/"code"\s*:\s*(\d{3})\b/)?.[1];
  return code === undefined ? undefined : Number(code);
}

function visionQuotaDelay(message: string, status: number | undefined): number | undefined {
  if (status !== 429 && (status !== undefined || !/\bRESOURCE_EXHAUSTED\b/i.test(message))) return;
  if (/per.?day|daily|insufficient_quota/i.test(message)) return Infinity;
  const seconds = [...message.matchAll(/(?:retry in\s+|"retryDelay"\s*:\s*")(\d+(?:\.\d+)?)s\b/gi)]
    .map(match => Number(match[1]));
  return Math.ceil(Math.max(30, ...seconds) * 1000);
}

type SearchObservation = {
  state?: 'products' | 'select_products' | 'no_results' | 'login_required' | 'security_verification' | 'network_error' | 'unknown';
  cards?: ListCardRaw[];
  endOfResults?: boolean;
  localCards?: OcrCard[];
  tabTap?: [number, number];
};

interface DetailObservation {
  blockingState?: 'login_required' | 'security_verification';
  hasBlockingPopup?: boolean;
  screenshot: Buffer;
  heroHint?: DouyinDetailHeroHint;
  title?: string;
  price?: number;
  salesCount?: number;
}

function isTemporarySearchError(error: unknown): boolean {
  return error instanceof DouyinSearchUnavailable || (error instanceof Error &&
    /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|503|502|504)\b|connection error|fetch failed|timed?\s*out/i.test(error.message));
}

export async function hasProductLogo(
  image: Buffer,
  ask: (prompt: { prompt: string; images: { name: string; url: string }[] }, options: {
    screenshotIncluded: false; domIncluded: false;
  }) => Promise<boolean>,
): Promise<boolean> {
  const preview = await sharp(image).resize({ width: 768, height: 1440, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer();
  const result = await ask({
    prompt: '在抖音商品详情截图中，只检查顶部商品主图的照片和商品本体是否有可辨认的商标、品牌字样、品牌图形或商家 Logo 水印。重点看主图左上角。品牌文字紧邻图标也算 Logo。忽略普通商品花纹、通用装饰、平台界面、价格区和店铺信息。看见明确的 Logo 才返回 true，否则返回 false。',
    images: [{ name: '抖音商品详情页', url: `data:image/jpeg;base64,${preview.toString('base64')}` }],
  }, { screenshotIncluded: false, domIncluded: false });
  if (typeof result !== 'boolean') throw new Error('未能确定商品主图是否带 Logo');
  return result;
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
export { normalizeCardTitle } from '../runner/stage-adapters.js';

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
  options: { salesMin: number; salesMax: number; visitedTitles: ReadonlySet<string>; onRejectedSales?: (title: string) => void },
): ListCandidate[] {
  const candidates: ListCandidate[] = [];
  for (const card of cards) {
    const title = typeof card.title === 'string' ? card.title.trim() : '';
    if (!title || options.visitedTitles.has(normalizeCardTitle(title))) continue;
    const parsedSales = parseOptionalNumber(card.salesCount);
    const salesCount = Number.isFinite(parsedSales) ? Math.round(parsedSales) : -1;
    if (salesCount >= 0 && (salesCount < options.salesMin || salesCount > options.salesMax)) {
      options.onRejectedSales?.(title);
      continue;
    }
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
    if (!focus.includes(DOUYIN_PACKAGE)) return false;
    await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
    await sleep(450);
  }
  return (await getCurrentFocus(udid)).includes('SearchResultActivity');
}

async function scanDeviceImage(udid: string, devicePath: string): Promise<void> {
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
  // adb push can preserve the original capture time, which would bury a fresh upload in the album.
  await adb(['-s', udid, 'shell', 'touch', devicePath]);
  await scanDeviceImage(udid, devicePath);
}

async function readUiTree(udid: string): Promise<string> {
  return (await adb(['-s', udid, 'exec-out', 'uiautomator', 'dump', '/dev/stdout'], 4_500)
    .catch(() => Buffer.alloc(0))).toString();
}

function douyinProductTab(tree: string, keyword: string) {
  const nodes = readAndroidNodes(tree, DOUYIN_PACKAGE);
  const query = nodes.find(node => node.getAttribute('class') === 'android.widget.EditText' &&
    node.getAttribute('resource-id') === `${DOUYIN_PACKAGE}:id/et_search_kw`);
  if (query?.getAttribute('text') !== keyword || nodes.some(node =>
    /登录|验证码|安全验证|滑块/.test(`${node.getAttribute('text')} ${node.getAttribute('content-desc')}`))) return;
  const tabs = nodes.filter(node => node.getAttribute('resource-id') === 'android:id/text1' &&
    node.getAttribute('class') === 'android.widget.Button' && node.getAttribute('enabled') === 'true');
  const products = tabs.filter(node => node.getAttribute('text') === '商品');
  const selected = tabs.filter(node => node.getAttribute('selected') === 'true');
  if (products.length !== 1 || products[0].getAttribute('selected') !== 'false' ||
      selected.length !== 1 || selected[0].getAttribute('text') !== '综合') return;
  const area = androidBounds(products[0])!;
  if (area.top === androidBounds(selected[0])!.top && area.top > androidBounds(query)!.top) return area;
}

async function inspectPddScreen(udid: string): Promise<PddScreen> {
  return readPddScreen(await readUiTree(udid));
}

async function pddActivity(udid: string) {
  return readPddActivity((await adb(['-s', udid, 'shell', 'dumpsys', 'activity', 'top'], 2_000)).toString());
}

async function tapBounds(udid: string, bounds: ScreenBounds): Promise<void> {
  await tapPhysical(udid, bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
}

async function startPdd(udid: string, activity: string, fresh = false): Promise<void> {
  const launch = await adb(['-s', udid, 'shell', 'am', 'start', '-W', ...(fresh ? ['-S'] : []), '-a', 'android.intent.action.MAIN',
    '-c', 'android.intent.category.LAUNCHER', '-f', '0x10200000', '-n', activity]);
  if (/^\s*(?:Error\b|Status:\s*timeout\b)/im.test(launch.toString())) throw new Error('拼多多启动失败');
}

/**
 * 基于 @midscene/android 的真机自动化适配器（M1 抖音详情页选品 + M2 拼多多以图搜款）
 */
export class MidsceneAndroidAdapter implements MobileAutomationAdapter {
  private galleryLayout?: { screen: Extract<PddScreen, { state: 'gallery' }>; header: Buffer; width: number; height: number };
  private pddSession?: { udid: string; activity: string; returnedFromResults?: boolean; agent?: Awaited<ReturnType<typeof agentFromAdbDevice>> };

  private readonly ocr?: OcrPool;
  private readonly screenSizes = new Map<string, { width: number; height: number }>();

  constructor(
    private readonly dataDir = path.resolve(process.cwd(), 'data/captures'),
    private readonly deviceId?: string,
    private readonly recordEvidence = false,
    openOcr?: () => OcrSession,
    private readonly visionHttp?: VisionHttpClient,
  ) {
    if (openOcr) this.ocr = new OcrPool(openOcr);
  }

  private async findDevice(stage: AndroidStage): Promise<string> {
    const devices = await getConnectedDevicesWithDetails();
    if (devices.length === 0) {
      throw new Error('未检测到已连接的 Android 真机，请检查 adb devices');
    }
    const configuredId = this.deviceId?.trim();
    if (!configuredId && devices.length > 1) {
      throw new Error(`检测到多台已连接的 Android 真机：${devices.map(device => device.udid).join('、')}；请配置 ANDROID_DEVICE_ID 指定目标设备，避免误操作其他手机`);
    }
    const device = configuredId ? devices.find(device => device.udid === configuredId) : devices[0];
    if (!device) throw new Error('指定的 Android 真机未连接或未授权，请检查 ANDROID_DEVICE_ID');
    const { udid } = device;
    await verifyDeviceReady(udid, stage);
    return udid;
  }

  private openMobileAgent(udid: string) {
    return agentFromAdbDevice(udid, {
      appNameMapping: {
        douyin: DOUYIN_PACKAGE,
        pinduoduo: PDD_PACKAGE,
      },
      autoDismissKeyboard: false,
      keyboardDismissStrategy: 'back-first',
      imeStrategy: 'always-yadb',
    });
  }

  private async connect(stage: AndroidStage) {
    const udid = await this.findDevice(stage);
    return { udid, agent: await this.openMobileAgent(udid) };
  }

  private async ensurePddSession() {
    if (this.pddSession) {
      await verifyDeviceReady(this.pddSession.udid, 'M2_PriceCheck');
    } else {
      const udid = await this.findDevice('M2_PriceCheck');
      const settings = await adb(['-s', udid, 'shell', 'dumpsys', 'package', PDD_PACKAGE]);
      if (pddPhotoPermissionDenied(settings.toString())) throw new Error(PDD_PHOTO_PERMISSION_MESSAGE);
      const resolved = await adb(['-s', udid, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', PDD_PACKAGE]);
      const activity = resolved.toString().trim().split(/\r?\n/).at(-1);
      if (!activity?.startsWith(PDD_PACKAGE + '/')) throw new Error('未找到拼多多启动入口，请检查手机上是否已安装拼多多');
      await startPdd(udid, activity);
      this.pddSession = { udid, activity };
    }
    return this.pddSession;
  }

  async close(): Promise<void> {
    this.ocr?.close();
    this.screenSizes.clear();
    await this.releaseMobileSession();
  }

  async releaseMobileSession(): Promise<void> {
    const session = this.pddSession;
    this.pddSession = undefined;
    this.galleryLayout = undefined;
    if (session) {
      await session.agent?.destroy().catch(() => undefined);
    }
  }

  private async readDouyinProductId(udid: string, title: string, checkTime = () => {}): Promise<string | undefined> {
    checkTime();
    const nodes = async () => readAndroidNodes(await readUiTree(udid), DOUYIN_PACKAGE);
    const control = (tree: Awaited<ReturnType<typeof nodes>>, label: string) => {
      const matches = tree.filter(node => node.getAttribute('text') === label || node.getAttribute('content-desc') === label);
      if (matches.length === 1) return androidBounds(matches[0]);
    };
    const modalControl = async (heading: string, label: string) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        checkTime();
        await sleep(500);
        const tree = await nodes();
        const found = control(tree, heading) && control(tree, label);
        if (found) return found;
      }
    };
    const detail = await nodes();
    const more = control(detail, '更多');
    const search = control(detail, '搜索');
    if (!more || !search) return;
    checkTime();
    await tapBounds(udid, more);
    let menuOpen = true;
    let shareUrl: string | undefined;
    try {
      const share = await modalControl('更多工具', '分享');
      if (!share) return;
      checkTime();
      await tapBounds(udid, share);
      const copy = await modalControl('分享给', '复制链接');
      if (!copy) return;
      checkTime();
      await tapBounds(udid, copy);
      menuOpen = false;
      await sleep(550);
      checkTime();
      await tapBounds(udid, search);
      await sleep(650);
      checkTime();
      if (!(await getCurrentFocus(udid)).includes('ECSearchActivity')) return;
      await adb(['-s', udid, 'shell', 'input', 'keyevent', 'KEYCODE_PASTE'], 2_000);
      const input = (await nodes()).find(node => node.getAttribute('class') === 'android.widget.EditText' &&
        node.getAttribute('focused') === 'true');
      shareUrl = douyinProductShareUrl(input?.getAttribute('text') ?? '', title);
    } finally {
      if ((await getCurrentFocus(udid)).includes('ECSearchActivity')) {
        await adb(['-s', udid, 'shell', 'input', 'keyevent', '4'], 2_000);
        await sleep(250);
        if ((await getCurrentFocus(udid)).includes('ECSearchActivity')) {
          await adb(['-s', udid, 'shell', 'input', 'keyevent', '4'], 2_000);
        }
      } else if (menuOpen) {
        await adb(['-s', udid, 'shell', 'input', 'keyevent', '4'], 2_000);
      }
    }
    if (!shareUrl) return;
    checkTime();
    const response = await fetch(shareUrl, { redirect: 'manual', signal: AbortSignal.timeout(2_500) });
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) return douyinIdFromProductRedirect(response.headers.get('location'));
  }

  private async pauseDouyinIfBlocked(
    jobId: string, state: unknown, capture: () => Promise<Buffer>, screenshot?: Buffer, captureOnFailure = true,
  ): Promise<void> {
    if (state !== 'login_required' && state !== 'security_verification') return;
    let shotPath: string | undefined;
    try {
      const shot = screenshot ?? (captureOnFailure ? await capture() : undefined);
      if (!shot) throw new Error('暂停截图不可用');
      const file = path.join(this.dataDir, jobId, `blocked_m1_${Date.now()}.png`);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, shot);
      shotPath = file;
    } catch (error) {
      console.warn(`[M1] ${jobId} 未能保存暂停截图`, error);
    }
    throw new CaptchaDetectedError('M1_Discover', shotPath,
      state === 'login_required' ? '抖音需要登录，请在手机上登录后继续。' : '抖音需要安全验证，请在手机上完成验证后继续。', state);
  }

  async discoverDouyinItems(input: DouyinDiscoveryInput): Promise<DouyinDiscoveryResult> {
    const deadline = input.deadlineMs ?? Date.now() + DEFAULT_DISCOVERY_MINUTES * 60_000;
    const metrics = input.metrics ?? discoveryMetrics();
    const rejectionMetrics = new Map<DiscoveryEvent['kind'], keyof typeof metrics>([
      ['rejected_sales', 'rejected_sales_count'], ['rejected_duplicate', 'rejected_duplicate_count'],
      ['rejected_price', 'rejected_price_count'], ['unavailable_detail', 'unavailable_detail_count'],
    ]);
    const report = (kind: DiscoveryEvent['kind'], title?: string) => {
      const metric = rejectionMetrics.get(kind);
      if (metric) metrics[metric] += 1;
      input.onProgress?.({ kind, title });
    };
    report('searching');
    const connectStart = performance.now();
    const { udid, agent } = await this.connect('M1_Discover');
    metrics.connect_ms = Math.round(performance.now() - connectStart);
    const results: DiscoveredDouyinItem[] = [];
    const acceptedTitles = new Set((input.existingTitles ?? []).map(normalizeCardTitle));
    const visitedTitles = new Set(acceptedTitles);
    const reportedSalesRejections = new Set<string>();
    const MAX_STAGNANT_SCROLLS = 5;
    let quotaWaits = 0;
    let logoRejectedCount = 0;
    let searchRetries = 0;
    let sawProducts = false;
    let stopReason: DouyinDiscoveryResult['stopReason'] = 'search_interrupted';
    let stopDetail: string | undefined;
    const seenListTitles = new Set<string>();
    let stagnantScrolls = 0;
    let lastScreenSize: { width: number; height: number } | undefined;
    const resolveItemId = process.env.DOUYIN_RESOLVE_ITEM_ID === 'true';
    const asyncLogoEnabled = !resolveItemId && input.limit > 1 && process.env.DOUYIN_ASYNC_LOGO_CHECK !== 'false';
    const pendingLogoChecks = new Set<Promise<void>>();
    let asyncLogoError: unknown;
    let acceptedSlots = 0;
    const throwIfAsyncLogoError = () => {
      if (asyncLogoError) throw asyncLogoError;
    };
    const drainLogoChecks = async () => {
      while (pendingLogoChecks.size > 0) {
        await Promise.allSettled([...pendingLogoChecks]);
        throwIfAsyncLogoError();
      }
    };

    const checkTime = () => {
      if (input.signal?.aborted) throw new StageCancelledError();
      if (Date.now() >= deadline) throw new DiscoveryTimedOut(DISCOVERY_TIMEOUT_MESSAGE);
    };
    const wait = async (ms: number) => {
      checkTime();
      await sleep(Math.min(ms, deadline - Date.now()), input.signal);
      checkTime();
    };
    const capture = async () => {
      const started = performance.now();
      metrics.capture_count += 1;
      try {
        const image = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
        const { width, height } = await sharp(image).metadata();
        if (!width || !height) throw new Error('无法读取列表截图尺寸');
        lastScreenSize = { width, height };
        this.screenSizes.set(udid, lastScreenSize);
        return image;
      } catch (error) {
        this.screenSizes.delete(udid);
        lastScreenSize = undefined;
        throw error;
      } finally {
        metrics.capture_ms += performance.now() - started;
      }
    };
    const readScreen = async () => {
      const ocr = this.ocr;
      if (!ocr) return;
      checkTime();
      try {
        const image = await capture();
        const size = lastScreenSize!;
        metrics.ocr_calls += 1;
        const started = performance.now();
        try {
          return { image, lines: await ocr.read(image), size };
        } finally {
          metrics.ocr_ms += performance.now() - started;
        }
      } catch (error) {
        console.warn(`[M1] ${input.jobId} 本地 OCR 不可用，本次改用视觉模型`, error);
      }
    };
    const onUsage = (usage: VisionUsage) => {
      metrics.vlm_prompt_tokens += usage.promptTokens;
      metrics.vlm_completion_tokens += usage.completionTokens;
    };
    const visionDeadline = () => {
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(2_147_483_647, deadline - Date.now())));
      return input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    };
    const visual = async <T>(call: () => Promise<T>): Promise<T> => {
      for (;;) {
        checkTime();
        metrics.vlm_calls += 1;
        try {
          const started = performance.now();
          let result: T;
          try {
            result = await call();
          } finally {
            metrics.vlm_ms += performance.now() - started;
          }
          checkTime();
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const status = visionHttpStatus(error, message);
          if (status === 402) {
            throw new VisionPaymentRequired(/prepayment credits are depleted/i.test(message)
              ? 'Gemini API 返回 HTTP 402，当前项目的预付额度已用完。请在 AI Studio 检查计费后继续选品。'
              : '视觉模型 API 返回 HTTP 402。请检查当前模型项目的计费状态后继续选品。');
          }
          const delay = visionQuotaDelay(message, status);
          if (delay === undefined) throw error;
          if (delay > 60_000 || quotaWaits >= 2) {
            throw new VisionRateLimitExceeded('视觉模型 API 限流（429），请在配额恢复后继续选品。');
          }
          quotaWaits += 1;
          report('rate_limit_wait');
          await wait(delay);
          await verifyDeviceReady(udid, 'M1_Discover');
        }
      }
    };

    const confirmDouyinBlockingState = async (state: 'login_required' | 'security_verification', screenshot: Buffer) => {
      const preview = await sharp(screenshot).resize({ width: 768, height: 1440, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 }).toBuffer();
      const prompt = state === 'login_required'
        ? '严格判断附图当前是否显示阻断抖音商品详情或搜索页面的登录页或登录弹窗，要求手机号、短信验证码、密码或一键登录才能继续查看。仅当登录界面实际遮挡并阻止查看商品详情或搜索结果时返回 true。正常商品详情页、搜索结果、促销横幅、优惠券提示必须返回 false。只返回布尔值。'
        : '严格判断附图当前是否显示阻断抖音商品详情或搜索页面的滑块拼图、验证码或安全验证对话框。仅当安全验证实际阻止查看商品详情或搜索结果时返回 true。正常商品详情页、搜索结果、促销横幅、优惠券提示必须返回 false。只返回布尔值。';
      const visionPrompt = { prompt, images: [{ name: '抖音页面截图', url: `data:image/jpeg;base64,${preview.toString('base64')}` }] };
      return visual(() => this.visionHttp
        ? this.visionHttp.boolean(visionPrompt, onUsage, visionDeadline())
        : agent.aiBoolean(visionPrompt, { screenshotIncluded: false, domIncluded: false }));
    };

    const verifyDouyinBlockingState = async (
      state: unknown, screenshot?: Buffer,
    ): Promise<void> => {
      if (state !== 'login_required' && state !== 'security_verification') return;
      let shot = screenshot;
      if (!shot) {
        try {
          shot = await capture();
        } catch (error) {
          console.warn(`[M1] ${input.jobId} 无法获取拦截确认截图，保留原始拦截状态`, error);
          await this.pauseDouyinIfBlocked(input.jobId, state, capture, undefined, false);
          return;
        }
      }
      let confirmed: boolean;
      try {
        confirmed = await confirmDouyinBlockingState(state, shot);
        if (typeof confirmed !== 'boolean') throw new Error('拦截确认未返回布尔值');
      } catch (error) {
        if (error instanceof DiscoveryTimedOut ||
            error instanceof VisionRateLimitExceeded || error instanceof VisionPaymentRequired) throw error;
        console.warn(`[M1] ${input.jobId} 拦截二次确认失败，保留原始拦截状态`, error);
        await this.pauseDouyinIfBlocked(input.jobId, state, capture, shot);
        return;
      }
      if (!confirmed) {
        console.warn(`[M1] ${input.jobId} 二次确认已否定 ${state}，继续检查页面内容`);
        return;
      }
      await this.pauseDouyinIfBlocked(input.jobId, state, capture, shot);
    };

    const rejectLogo = async (image: Buffer): Promise<boolean> => {
      const branded = await hasProductLogo(image, (prompt, options) => visual(() => this.visionHttp
        ? this.visionHttp.boolean(prompt, onUsage, visionDeadline()) : agent.aiBoolean(prompt, options)));
      if (branded) logoRejectedCount += 1;
      return branded;
    };

    const inspectLocalGrid = async () => {
      if (!this.ocr || !(await getCurrentFocus(udid)).includes('SearchResultActivity')) return;
      const screen = await readScreen();
      if (!screen) return;
      lastScreenSize = screen.size;
      return readDouyinGrid(screen.image, screen.lines, screen.size);
    };

    let firstCardContext: Awaited<ReturnType<typeof agent.getUIContext>> | undefined;
    const inspectSearchPage = async (): Promise<SearchObservation> => {
      firstCardContext = undefined;
      const local = await inspectLocalGrid();
      if (local?.state === 'products') return { state: local.state, cards: local.cards, localCards: local.cards };
      if (local?.state === 'select_products') return local;
      const view = await visual(async () => {
        await agent.freezePageContext();
        try {
          const observation = await agent.aiQuery<SearchObservation>(
            '先看顶部标签栏。若「综合」或其他标签带选中下划线且「商品」未选中，即使有双列商品卡片也必须返回 select_products、cards 为空。' +
            '判断抖音页面状态，返回 JSON {state, cards, endOfResults}。state 可为 products（已确认商品结果页，可见商品或明确已到列表底部）、select_products（抖音搜索结果页且可切换到未选中的商品标签）、no_results（商品标签已选中且页面明确说明没有相关商品）、unknown（其他页面或仍在加载）、network_error（明确网络或加载错误）、login_required、security_verification。仅当登录页或登录弹窗实际阻断查看搜索页面时才用 login_required；仅当滑块或安全验证实际阻断查看搜索页面时才用 security_verification。仅在 products 提取可见商品卡片 cards（最多6项）：{title,price,salesCount}；price 为售价数字，salesCount 为整数销量，未知填-1。endOfResults 仅在页面明确显示已到底时为 true。不要将加载占位或其他结果标签当作无商品。',
          );
          if (observation?.state === 'products') firstCardContext = await agent.getUIContext();
          return observation;
        } finally {
          await agent.unfreezePageContext();
        }
      });
      if ((view?.state === 'login_required' || view?.state === 'security_verification') &&
          Array.isArray(view.cards) && view.cards.some(card => typeof card?.title === 'string' && card.title.trim())) {
        return { ...view, state: 'products' };
      }
      if (view?.state === 'login_required' || view?.state === 'security_verification') {
        await verifyDouyinBlockingState(view.state);
        return { ...view, state: 'unknown' };
      }
      if (view?.state === 'network_error') throw new DouyinSearchUnavailable('抖音商品搜索出现网络或加载错误');
      return view;
    };

    const requireProductPage = (view: SearchObservation | undefined): SearchObservation => {
      if (view?.state === 'no_results' || (view?.state === 'products' &&
          (view.endOfResults === true || (Array.isArray(view.cards) && view.cards.some(card => typeof card?.title === 'string' && card.title.trim()))))) {
        return view;
      }
      throw new DouyinSearchUnavailable('未能确认抖音商品搜索结果页已加载');
    };

    const encodedKeyword = encodeURIComponent(input.keyword).replace(/'/g, '%27');
    const openSearchProductsTab = async () => {
      checkTime();
      try {
        await agent.launch('douyin');
      } catch (error) {
        throw new DouyinSearchUnavailable('抖音无法启动，请检查手机上是否已安装并可打开抖音', { cause: error });
      }
      await wait(250);
      let focus = await getCurrentFocus(udid);
      if (!focus.includes(DOUYIN_PACKAGE)) {
        await wait(1250);
        focus = await getCurrentFocus(udid);
      }
      if (!focus.includes(DOUYIN_PACKAGE)) {
        await inspectSearchPage();
        throw new DouyinSearchUnavailable('抖音未进入前台，请确认手机已解锁');
      }
      checkTime();
      try {
        const launched = await adb([
          '-s', udid, 'shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW',
          '-d', `'snssdk1128://search?keyword=${encodedKeyword}'`,
        ]);
        if (/^\s*(?:Error\b|Status:\s*timeout\b)/im.test(launched.toString())) throw new Error('Android 搜索入口启动失败');
      } catch (error) {
        throw new DouyinSearchUnavailable('抖音搜索入口打开失败', { cause: error });
      }
      // Android waits for UI idle during the dump. Count that time toward the usual loading delay.
      const loading = Date.now();
      const tab = douyinProductTab(await readUiTree(udid), input.keyword);
      checkTime();
      const searchFocus = tab && await getCurrentFocus(udid);
      if (tab && searchFocus?.includes(`${DOUYIN_PACKAGE}/`) && searchFocus.includes('SearchResultActivity')) {
        await tapBounds(udid, tab);
        metrics.native_tab_taps += 1;
        await wait(2500);
      } else {
        await wait(Math.max(0, 2500 - (Date.now() - loading)));
      }
      return inspectProductsTab();
    };

    const inspectProductsTab = async () => {
      const view = await inspectSearchPage();
      if (!(await getCurrentFocus(udid)).includes(DOUYIN_PACKAGE)) throw new DouyinSearchUnavailable('抖音搜索已离开应用前台');
      if (view?.state !== 'select_products') return requireProductPage(view);
      try {
        checkTime();
        if (view.tabTap) await tapPhysical(udid, ...view.tabTap);
        else await visual(() => agent.aiTap('顶部标签栏中的「商品」标签'));
      } catch (error) {
        if (error instanceof DiscoveryTimedOut || error instanceof VisionRateLimitExceeded ||
            error instanceof VisionPaymentRequired || error instanceof CaptchaDetectedError) throw error;
        const current = await inspectSearchPage();
        return requireProductPage(current);
      }
      await wait(2500);
      return requireProductPage(await inspectSearchPage());
    };

    const searchWithRecovery = async (read: () => Promise<SearchObservation>): Promise<SearchObservation> => {
      try {
        return await read();
      } catch (error) {
        if (error instanceof CaptchaDetectedError || !isTemporarySearchError(error) || searchRetries) throw error;
        checkTime();
        searchRetries += 1;
        report('search_retry');
        await wait(750);
        return openSearchProductsTab();
      }
    };

    const readDetail = async (expectedTitle: string): Promise<DetailObservation> => {
      const screen = await readScreen();
      const screenshot = screen?.image ?? await capture();
      const heroHint = screen ? await inspectDouyinDetailHero(screen.image, screen.lines, screen.size) : undefined;
      const local = screen && readDouyinDetail(screen.lines, screen.size, expectedTitle);
      if (local) return { ...local, screenshot, heroHint };
      const preview = await sharp(screenshot).resize({ width: 1080, withoutEnlargement: true }).jpeg({ quality: 87 }).toBuffer();
      const prompt = {
        prompt: '仅依据附图中的抖音商品详情页返回 JSON：{ title: 完整商品标题, priceText: 详情价格区普通售价的可见原文，保留¥、起和金额旁的限定词，无法确认普通售价时填null, salesCount: 已售销量换算后的整数(例如“已售1.2万”填12000，“已售700+”填700，找不到填-1), hasBlockingPopup: 是否有遮挡标题、售价或销量的弹窗(布尔), blockingState: 仅当页面被强制登录页/登录弹窗或滑块安全验证完全阻断、无法看到商品详情时填 "login_required" 或 "security_verification"，正常商品详情页一律填 "none" }。当普通价与新人价、首单价、会员价等同时出现时，priceText 只抄普通价。优惠金额、定金、运费或新人专享的0.01元均不能作为普通售价。不要猜测价格。',
        images: [{ name: '抖音详情页取价截图', url: `data:image/jpeg;base64,${preview.toString('base64')}` }],
      };
      const answer = await visual(() => this.visionHttp
        ? this.visionHttp.ask(prompt, onUsage, visionDeadline())
        : agent.aiAsk(prompt, { screenshotIncluded: false, domIncluded: false }));
      const detail = parseVisionJson<{
        title?: string; priceText?: string | null; salesCount?: number; blockingState?: DetailObservation['blockingState'];
        hasBlockingPopup?: boolean;
      } | null>(answer);
      return {
        title: detail?.title,
        salesCount: detail?.salesCount,
        blockingState: detail?.blockingState === 'login_required' || detail?.blockingState === 'security_verification'
          ? detail.blockingState : undefined,
        hasBlockingPopup: detail?.hasBlockingPopup,
        price: typeof detail?.priceText === 'string' ? readRegularDouyinPrice(detail.priceText) : undefined,
        screenshot,
        heroHint,
      };
    };

    const captureCleanHero = async (detail: DetailObservation): Promise<Buffer> => {
      try {
        return await captureCleanDouyinHero(detail, {
          checkTime,
          tap: (x, y) => tapPhysical(udid, x, y),
          pressBack: async () => {
            await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
          },
          isBackOnSearchList: async () => (await getCurrentFocus(udid)).includes('SearchResultActivity'),
          wait,
          readScreen,
          capture,
          onInfo: message => console.info(`[M1] ${input.jobId} ${message}`),
        });
      } catch (error) {
        if (error instanceof DiscoveryTimedOut || error instanceof StageCancelledError) throw error;
        return detail.screenshot;
      }
    };

    const queryDetail = async (title: string) => {
      const started = performance.now();
      try {
        return await readDetail(title);
      } finally {
        metrics.detail_read_ms += Math.round(performance.now() - started);
      }
    };
    const coerceDetail = (detail: Awaited<ReturnType<typeof queryDetail>>) => {
      const title = typeof detail?.title === 'string' ? detail.title.trim() : '';
      const price = parseOptionalNumber(detail?.price);
      const parsedSales = parseOptionalNumber(detail?.salesCount);
      const salesCount = Number.isFinite(parsedSales) ? Math.round(parsedSales) : -1;
      return { title, price, salesCount };
    };

    const locateListCard = async (title: string): Promise<[number, number] | undefined> => {
      const uiContext = firstCardContext ?? await agent.getUIContext().catch(error => {
        this.screenSizes.delete(udid);
        throw error;
      });
      firstCardContext = undefined;
      const shot = uiContext.shotSize;
      let size = this.screenSizes.get(udid);
      if (!size || Math.abs(size.width * shot.height - size.height * shot.width) > size.width + size.height) {
        this.screenSizes.delete(udid);
        const display = await adb(['-s', udid, 'shell', 'wm', 'size']).catch(() => undefined);
        const sizes = Array.from(display?.toString().matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g) ?? []);
        const match = sizes.at(-1);
        if (match && Number(match[1]) > 0 && Number(match[2]) > 0) {
          const [first, second] = [Number(match[1]), Number(match[2])];
          size = (first > second) === (shot.width > shot.height)
            ? { width: first, height: second } : { width: second, height: first };
          this.screenSizes.set(udid, size);
        } else {
          await capture();
          size = lastScreenSize!;
        }
      }
      const { width, height } = size;
      lastScreenSize = size;
      const located = await visual(() => agent.aiLocate(
        `商品卡片「${title.slice(0, 18)}」的商品主图区域（仅商品照片本身，排除下方标题、价格和店铺标签）`,
        { uiContext },
      ));
      if (!located?.center) return;
      const scaleX = width / uiContext.shotSize.width;
      const scaleY = height / uiContext.shotSize.height;
      if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) return;
      return [located.center[0] * scaleX, located.center[1] * scaleY];
    };

    const openedDetail = async () => {
      await wait(850);
      const focus = await getCurrentFocus(udid);
      if (focus.includes(DOUYIN_PACKAGE) && /(?:Product|Goods)DetailActivity/.test(focus)) return true;
      await wait(650);
      return !(await getCurrentFocus(udid)).includes('SearchResultActivity');
    };

    try {
      const searchStart = performance.now();
      let listState = await searchWithRecovery(openSearchProductsTab);
      metrics.first_search_ms = Math.round(performance.now() - searchStart);
      let scrollIndex = 0;
      while (results.length < input.limit) {
        checkTime();
        if (scrollIndex > 0) {
          listState = await searchWithRecovery(inspectProductsTab);
        }
        if (listState.state === 'no_results') {
          stopReason = sawProducts ? (results.length ? 'search_exhausted' : 'no_qualified_items') : 'no_results';
          break;
        }
        const cards = Array.isArray(listState.cards) ? listState.cards.filter(Boolean) : [];
        sawProducts ||= cards.some(card => typeof card.title === 'string' && !!card.title.trim());
        let hasNewListTitle = false;
        for (const card of cards) {
          const title = typeof card?.title === 'string' ? normalizeCardTitle(card.title) : '';
          if (!title) continue;
          if (!seenListTitles.has(title)) hasNewListTitle = true;
          seenListTitles.add(title);
        }
        if (scrollIndex > 0) {
          stagnantScrolls = hasNewListTitle ? 0 : stagnantScrolls + 1;
          if (stagnantScrolls >= MAX_STAGNANT_SCROLLS) {
            await drainLogoChecks();
            if (results.length >= input.limit) break;
            stopReason = results.length ? 'search_exhausted' : sawProducts ? 'no_qualified_items' : 'no_results';
            break;
          }
        }
        const candidates = selectListCandidates(cards, {
          salesMin: input.salesMin,
          salesMax: input.salesMax,
          visitedTitles,
          onRejectedSales: title => {
            if (reportedSalesRejections.has(title)) return;
            reportedSalesRejections.add(title);
            report('rejected_sales', title);
          },
        });
        let localCards = listState.localCards;

        for (const candidate of candidates) {
          checkTime();
          throwIfAsyncLogoError();
          while (results.length < input.limit && results.length + pendingLogoChecks.size >= input.limit) {
            await Promise.race(pendingLogoChecks);
            checkTime();
            throwIfAsyncLogoError();
          }
          if (results.length >= input.limit) break;
          const normCandidate = normalizeCardTitle(candidate.title);
          if (visitedTitles.has(normCandidate)) continue;
          visitedTitles.add(normCandidate);
          report('checking', candidate.title);

          if (listState.localCards && !localCards) {
            const fresh = await inspectLocalGrid();
            if (fresh?.state === 'products') localCards = fresh.cards;
          }
          const card = localCards?.find(card => card.title === candidate.title);
          const position = card?.tap ?? await locateListCard(candidate.title);
          if (!position) {
            report('unavailable_detail', candidate.title);
            continue;
          }

          checkTime();
          await tapPhysical(udid, ...position);
          metrics.detail_opens += 1;
          if (!(await openedDetail())) {
            let retryTap = position;
            if (localCards) {
              const fresh = await inspectLocalGrid();
              if (fresh?.state === 'products') {
                localCards = fresh.cards;
                retryTap = fresh.cards.find(entry => entry.title === candidate.title)?.tap ?? retryTap;
              }
            }
            checkTime();
            await tapPhysical(udid, ...retryTap);
            if (!(await openedDetail())) {
              report('unavailable_detail', candidate.title);
              continue;
            }
          }

          let detail = await queryDetail(candidate.title);
          let coerced = coerceDetail(detail);
          let blockingState = detail?.blockingState;
          if ((blockingState === 'login_required' || blockingState === 'security_verification') &&
              !detail.hasBlockingPopup && Boolean(coerced.title) && (Number.isFinite(coerced.price) || coerced.salesCount >= 0)) {
            console.warn(`[M1] ${input.jobId} 已忽略与可读商品详情冲突的 ${blockingState}`);
            blockingState = undefined;
          }
          await verifyDouyinBlockingState(blockingState, detail.screenshot);

          if (detail?.hasBlockingPopup && (!coerced.title || !Number.isFinite(coerced.price) || coerced.salesCount < 0)) {
            checkTime();
            await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
            await wait(800);
            if (!(await getCurrentFocus(udid)).includes('SearchResultActivity')) {
              detail = await queryDetail(candidate.title);
              coerced = coerceDetail(detail);
              blockingState = detail?.blockingState;
              if ((blockingState === 'login_required' || blockingState === 'security_verification') &&
                  !detail.hasBlockingPopup && Boolean(coerced.title) && (Number.isFinite(coerced.price) || coerced.salesCount >= 0)) {
                console.warn(`[M1] ${input.jobId} 已忽略与可读商品详情冲突的 ${blockingState}`);
                blockingState = undefined;
              }
              await verifyDouyinBlockingState(blockingState, detail.screenshot);
            }
          }

          const detailTitle = normalizeCardTitle(coerced.title);
          if (detailTitle) visitedTitles.add(detailTitle);
          const title = coerced.title || candidate.title;
          if (!detailTitle) report('unavailable_detail', title);
          else if (acceptedTitles.has(detailTitle)) report('rejected_duplicate', title);
          else if (!Number.isFinite(coerced.price)) report('rejected_price', title);
          else if (coerced.salesCount < input.salesMin || coerced.salesCount > input.salesMax) report('rejected_sales', title);
          else if (!asyncLogoEnabled) {
            const heroScreenshot = await captureCleanHero(detail);
            if (await rejectLogo(heroScreenshot)) report('rejected_logo', title);
            else {
              const index = (input.existingTitles?.length ?? 0) + results.length + 1;
              const detailPath = path.join(this.dataDir, input.jobId, `douyin_${index}_detail.png`);
              await fs.promises.mkdir(path.dirname(detailPath), { recursive: true });
              await fs.promises.writeFile(detailPath, detail.screenshot);
              let imagePath = detailPath;
              if (heroScreenshot !== detail.screenshot) {
                imagePath = path.join(this.dataDir, input.jobId, `douyin_${index}_hero.png`);
                await fs.promises.writeFile(imagePath, heroScreenshot);
              }
              const started = performance.now();
              const productId = resolveItemId
                ? await this.readDouyinProductId(udid, coerced.title, checkTime)
                  .catch(() => undefined).finally(() => { metrics.id_resolve_ms += performance.now() - started; })
                : undefined;
              checkTime();
              const item = {
                ...(productId && { douyin_item_id: productId }),
                title: coerced.title,
                price: coerced.price,
                sales: coerced.salesCount,
                image_path: imagePath,
                detail_screenshot_path: detailPath,
              };
              if (input.onItem?.(item) === false) report('rejected_duplicate', title);
              else {
                results.push(item);
                acceptedTitles.add(detailTitle);
              }
            }
          } else {
            while (pendingLogoChecks.size >= 3) {
              await Promise.race(pendingLogoChecks);
              checkTime();
              throwIfAsyncLogoError();
            }
            const screenshot = detail.screenshot;
            const heroScreenshot = await captureCleanHero(detail);
            const coercedTitle = coerced.title;
            const coercedPrice = coerced.price;
            const coercedSales = coerced.salesCount;
            const itemDetailTitle = detailTitle;
            const logoTask = (async () => {
              try {
                if (acceptedSlots >= input.limit) return;
                if (await rejectLogo(heroScreenshot)) {
                  report('rejected_logo', title);
                  return;
                }
                if (acceptedSlots >= input.limit || acceptedTitles.has(itemDetailTitle)) return;
                acceptedSlots += 1;
                acceptedTitles.add(itemDetailTitle);
                const index = (input.existingTitles?.length ?? 0) + acceptedSlots;
                const detailPath = path.join(this.dataDir, input.jobId, `douyin_${index}_detail.png`);
                await fs.promises.mkdir(path.dirname(detailPath), { recursive: true });
                await fs.promises.writeFile(detailPath, screenshot);
                let imagePath = detailPath;
                if (heroScreenshot !== screenshot) {
                  imagePath = path.join(this.dataDir, input.jobId, `douyin_${index}_hero.png`);
                  await fs.promises.writeFile(imagePath, heroScreenshot);
                }
                const item = {
                  title: coercedTitle,
                  price: coercedPrice,
                  sales: coercedSales,
                  image_path: imagePath,
                  detail_screenshot_path: detailPath,
                };
                if (input.onItem?.(item) === false) {
                  acceptedSlots -= 1;
                  report('rejected_duplicate', title);
                } else {
                  results.push(item);
                }
              } catch (error) {
                asyncLogoError ??= error;
              }
            })();
            pendingLogoChecks.add(logoTask);
            void logoTask.finally(() => pendingLogoChecks.delete(logoTask));
          }

          if (results.length >= input.limit) break;
          checkTime();
          await ensureBackOnSearchList(udid);
        }

        while (results.length < input.limit && results.length + pendingLogoChecks.size >= input.limit) {
          await Promise.race(pendingLogoChecks);
          checkTime();
          throwIfAsyncLogoError();
        }
        if (results.length >= input.limit) break;
        if (listState.endOfResults === true) {
          await drainLogoChecks();
          if (results.length >= input.limit) break;
          stopReason = results.length ? 'search_exhausted' : sawProducts ? 'no_qualified_items' : 'no_results';
          break;
        }
        if (!lastScreenSize) await capture();
        if (!lastScreenSize) {
          stopReason = 'search_interrupted';
          break;
        }
        checkTime();
        report('turning_page');
        await swipePhysical(udid, computeScrollGesture(lastScreenSize.width, lastScreenSize.height));
        metrics.scrolls += 1;
        await wait(900);
        scrollIndex += 1;
      }
      await drainLogoChecks();
    } catch (error) {
      if (error instanceof StageCancelledError || input.signal?.aborted) {
        throw error instanceof StageCancelledError ? error : new StageCancelledError();
      }
      if (error instanceof DiscoveryTimedOut || Date.now() >= deadline) {
        stopReason = 'time_limit_reached';
      } else if (error instanceof VisionRateLimitExceeded) {
        stopReason = 'rate_limited';
      } else if (error instanceof VisionPaymentRequired) {
        stopReason = 'model_payment_required';
      } else if (results.length && !(error instanceof CaptchaDetectedError) && isTemporarySearchError(error)) {
        stopReason = 'search_interrupted';
      } else throw error;
      stopDetail = error instanceof Error ? error.message : String(error);
    } finally {
      await Promise.allSettled([...pendingLogoChecks]);
      if (logoRejectedCount) console.info(`[M1] ${input.jobId} 已剔除 ${logoRejectedCount} 款带 Logo 的商品`);
      await agent.destroy().catch(error => console.warn(`[M1] ${input.jobId} 关闭设备会话失败`, error));
    }

    if (results.length >= input.limit) stopReason = 'target_reached';
    return { items: results, stopReason, searchRetries, logoRejectedCount, detail: stopDetail, metrics };
  }

  private async savePddScreen(udid: string, jobId: string, label: string, image?: Buffer): Promise<string | undefined> {
    const target = path.join(this.dataDir, jobId, `${label}_${Date.now()}.png`);
    try {
      const screenshot = image ?? await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, screenshot);
      return target;
    } catch (error) {
      console.warn('[Evidence] 拼多多页面截图未保存', error);
    }
  }

  private async pausePddIfBlocked(udid: string, jobId: string, state: PddScreen['state'] | undefined): Promise<void> {
    if (state === 'photo_permission') throw new Error(PDD_PHOTO_PERMISSION_MESSAGE);
    if (state !== 'login_required' && state !== 'security_verification') return;
    const screenshot = await this.savePddScreen(udid, jobId, 'captcha_m2');
    const message = state === 'login_required' ? '拼多多需要登录，请登录后继续' : '拼多多触发安全验证，请在手机上完成后继续';
    throw new CaptchaDetectedError('M2_PriceCheck', screenshot, message, state);
  }

  private async readKnownGallery(udid: string) {
    const layout = this.galleryLayout;
    if (!layout) return;
    const top = (await adb(['-s', udid, 'shell', 'dumpsys', 'activity', 'top'], 1500)).toString().split(/^\s*ACTIVITY /m).at(-1);
    if (!top?.startsWith(`${PDD_PACKAGE}/.activity.NewPageActivity `) ||
        !/^\s*"url"\s*:\s*"search_image_capture\.html",?\s*$/m.test(top) ||
        !/AlbumBottomSheet\{\w+ V/.test(top) || /TextView\{\w+ V[^}]*storage_permission_/.test(top)) return;
    const screenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p'], 1500);
    const image = sharp(screenshot);
    const { width, height } = await image.metadata();
    if (width !== layout.width || height !== layout.height) return;
    const header = await image.extract(layout.screen.header).raw().toBuffer();
    if (header.equals(layout.header)) return { screen: layout.screen, screenshot };
  }

  private async submitPddAlbumPhoto(udid: string, jobId: string, source: Buffer, attempt: NavigationAttempt, returnedFromResults: boolean): Promise<boolean> {
    let unreadable = 0;
    let galleryChecks = 0;
    for (let step = 0; step < 6; step += 1) {
      const previous = attempt.screens.at(-1);
      const expectGallery = (step === 0 && returnedFromResults) || previous === 'home' || previous === 'camera';
      const known = expectGallery ? await this.readKnownGallery(udid).catch(() => undefined) : undefined;
      const tree = known ? '' : await readUiTree(udid);
      const screen = known?.screen ?? readPddScreen(tree);
      if (known) attempt.gallery_fast_reads = (attempt.gallery_fast_reads ?? 0) + 1;
      let state: string = screen.state;
      if (screen.state === 'unknown') {
        if (!tree) state = 'empty_dump';
        else if (!tree.includes('</hierarchy>')) state = 'incomplete_dump';
        else if (!tree.includes(PDD_PACKAGE)) state = 'other_package';
        else if (tree.includes('拍照搜索')) state = 'unrecognized_camera_button';
        else if (tree.includes('相册')) state = 'unrecognized_album';
      }
      attempt.screens.push(state);
      if (this.recordEvidence) console.info(`[M2] ${jobId} 页面状态 ${screen.state}`);
      await this.pausePddIfBlocked(udid, jobId, screen.state);
      switch (screen.state) {
        case 'results':
          await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
          break;
        case 'camera_timeout':
          await tapBounds(udid, screen.cancel);
          break;
        case 'home':
          await tapBounds(udid, screen.camera);
          break;
        case 'camera':
          await tapBounds(udid, screen.album);
          break;
        case 'gallery': {
          // This gallery was opened before the new MediaStore entry existed.
          if (step === 0 && returnedFromResults) {
            await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
            break;
          }
          const screenshot = known?.screenshot ?? await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          const differences: number[] = [];
          const photo = await findPddAlbumPhoto(screenshot, source, screen.photos, differences);
          attempt.gallery.push({ candidates: screen.photos.length, differences, matched: Boolean(photo) });
          if (photo) {
            if (!known) {
              const image = sharp(screenshot);
              const { width, height } = await image.metadata();
              const header = await image.extract(screen.header).raw().toBuffer().catch(() => undefined);
              this.galleryLayout = header ? { screen, header, width, height } : undefined;
            }
            await tapBounds(udid, photo);
            return true;
          }
          if (known) {
            // A different grid must be re-read before navigating away or counting a failed attempt.
            this.galleryLayout = undefined;
            continue;
          }
          if (++galleryChecks >= 2) {
            attempt.fallback = differences.length ? 'thumbnail_mismatch' : 'no_thumbnails';
            return false;
          }
          // The app can keep the old gallery list after returning from search results.
          await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
          break;
        }
        default:
          if (++unreadable >= 2) {
            attempt.fallback = 'unreadable_screen';
            return false;
          }
      }
      if (this.galleryLayout && (screen.state === 'home' || screen.state === 'camera')) await sleep(500);
    }
    attempt.fallback = 'step_limit';
    return false;
  }

  private async readPddSheet(udid: string, jobId: string, source: Buffer, sheet: ScreenBounds) {
    const before = await pddActivity(udid);
    if (before?.state !== 'results') return {};
    const drag = (bar: ScreenBounds, endY: number) => swipePhysical(udid, {
      x: Math.round(bar.left + bar.width / 2), startY: Math.round(bar.top + bar.height / 2),
      endY: Math.round(endY), durationMs: 400,
    });
    await drag(sheet, sheet.width * 1.62);
    const expanded = await inspectPddScreen(udid);
    await this.pausePddIfBlocked(udid, jobId, expanded.state);
    if (expanded.state !== 'results' || !expanded.sheet || expanded.sheet.top < sheet.width * 1.2) {
      throw new PddStaleResult('未能展开拼多多原图。');
    }
    const preview = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
    if (!await matchesExpandedPddPhoto(preview, source)) throw new PddStaleResult('拼多多展开的原图不匹配。');
    await drag(expanded.sheet, sheet.top);
    const restored = await inspectPddScreen(udid);
    await this.pausePddIfBlocked(udid, jobId, restored.state);
    const after = await pddActivity(udid);
    if (restored.state !== 'results' || after?.state !== 'results' || after.instance !== before.instance ||
        (restored.sheet && restored.sheet.top > sheet.width / 2)) {
      throw new PddStaleResult('拼多多未回到原搜索结果。');
    }
    const evidence = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
    return { items: restored.items, cards: restored.cards, evidence, preview };
  }

  private async readPddResult(udid: string, jobId: string, source: Buffer): Promise<{
    items?: PddPriceCandidate[]; cards?: PddResultCard[]; evidence?: Buffer; preview?: Buffer;
  }> {
    let stale = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const screen = await inspectPddScreen(udid);
      await this.pausePddIfBlocked(udid, jobId, screen.state);
      if (screen.state === 'results' && screen.sheet && screen.cards?.length) {
        return this.readPddSheet(udid, jobId, source, screen.sheet);
      }
      if (screen.state !== 'results' || !screen.sourcePhoto) continue;
      const evidence = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      if (await matchesPddResultPhoto(evidence, source, screen.sourcePhoto)) {
        return { items: screen.items, cards: screen.cards, evidence };
      }
      stale = true;
    }
    if (stale) throw new PddStaleResult('拼多多结果页仍显示其他图片，未记录本次报价。');
    return {};
  }

  private async linkPddQuotes(
    udid: string, items: PddPriceCandidate[], cards: PddResultCard[], evidence: Buffer | undefined,
    reads: ReturnType<typeof priceItemMetrics>['link_reads'],
  ): Promise<boolean> {
    const activity = () => pddActivity(udid);
    const started = Date.now();
    const results = await activity();
    if (results?.state !== 'results') return false;
    let freshCards = cards;
    const visited = new Set<PddResultCard>();
    for (const [index, item] of items.entries()) {
      if (Date.now() - started >= 12_000) break;
      const sameQuote = (card: PddResultCard) => card.quote.title === item.title && card.quote.price === item.price;
      const original = cards.filter(sameQuote);
      const current = freshCards.filter(sameQuote);
      const needsSales = original.length > 1 || current.length > 1;
      const matches = (card: PddResultCard) => !needsSales || Boolean(item.salesText && card.quote.salesText === item.salesText);
      if (original.filter(matches).length !== 1) continue;
      const candidates = current.filter(matches);
      const tap = candidates.length === 1 ? candidates[0].tap : undefined;
      if (!tap) continue;
      await tapBounds(udid, tap);
      let detail;
      for (const delay of [150, 300, 350]) {
        await sleep(delay);
        reads.detail += 1;
        detail = await activity();
        if (detail && detail.instance !== results.instance) break;
      }
      if (detail?.instance === results.instance) continue;
      if (detail?.state !== 'goods') return false;
      item.goodsId = detail.goodsId;
      await adb(['-s', udid, 'shell', 'input', 'keyevent', '4'], 2_000);
      if (index === items.length - 1) {
        for (const delay of [150, 300, 450]) {
          await sleep(delay);
          if ((await activity())?.instance === results.instance) return true;
        }
        return false;
      }
      visited.add(candidates[0]);
      if (evidence && freshCards === cards && !needsSales) {
        await sleep(300);
        const currentImage = await adb(['-s', udid, 'exec-out', 'screencap', '-p'], 1_500).catch(() => undefined);
        if (currentImage && await samePddCards(evidence, currentImage, cards.filter(card => !visited.has(card))) &&
            (await activity())?.instance === results.instance) {
          reads.unchanged += 1;
          continue;
        }
      }
      reads.tree += 1;
      const screen = await inspectPddScreen(udid);
      if (screen.state !== 'results' || (await activity())?.instance !== results.instance) return false;
      freshCards = screen.cards ?? [];
    }
    return true;
  }

  async searchPddByImage(input: Parameters<MobileAutomationAdapter['searchPddByImage']>[0]): Promise<PddPriceCandidate[]> {
    const metrics = input.metrics;
    const timing = priceItemMetrics(input.itemId);
    metrics?.price_items.push(timing);
    const start = performance.now();
    let phaseStart = start;
    type Phase = Exclude<keyof typeof timing, 'item_id' | 'attempts' | 'total_ms' | 'link_reads'>;
    let phase: Phase = 'session_ms';
    const enter = (next: Phase) => {
      const now = performance.now();
      timing[phase] += Math.round(now - phaseStart);
      phaseStart = now;
      phase = next;
    };
    // A fresh MediaStore entry prevents the gallery from showing a cached thumbnail on retries.
    const devicePath = `${DEVICE_IMG_DIR}/pdd_${randomUUID()}.png`;
    let pushedTo: string | undefined;

    try {
      if (input.signal?.aborted) throw new StageCancelledError();
      const session = await this.ensurePddSession();
      const { udid } = session;
      const useVision = async () => session.agent ??= await this.openMobileAgent(udid);
      const source = await fs.promises.readFile(input.localImagePath);
      const reference = async () => {
        const preview = await sharp(source).resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 80 }).toBuffer();
        return { name: '本次主图', url: `data:image/jpeg;base64,${preview.toString('base64')}` };
      };
      pushedTo = udid;
      enter('push_ms');
      await pushAndScanImage(udid, input.localImagePath, devicePath);
      const search = async () => {
        enter('local_nav_ms');
        const attempt: NavigationAttempt = { screens: [], gallery: [] };
        timing.attempts.push(attempt);
        const returnedFromResults = session.returnedFromResults === true;
        session.returnedFromResults = false;
        const localNavigation = await this.submitPddAlbumPhoto(udid, input.jobId, source, attempt, returnedFromResults);
        if (this.recordEvidence) console.info(`[M2] ${input.itemId} 导航诊断`, JSON.stringify(attempt));
        if (localNavigation && metrics) metrics.local_nav_count += 1;
        if (!localNavigation) {
          enter('vision_nav_ms');
          if (metrics) metrics.vision_nav_count += 1;
          await (await useVision()).aiAct({
            prompt: '打开拼多多首页的拍照搜索，在「我的相册」只点选与附图相同的商品图，等待「搜图片同款」结果。找不到附图、需要登录、权限或安全验证时停止。不要拍照或修改权限。',
            images: [await reference()],
          });
        }
        enter('result_ms');
        return { ...await this.readPddResult(udid, input.jobId, source), localNavigation };
      };
      let result;
      try {
        result = await search();
      } catch (error) {
        if (!(error instanceof PddStaleResult)) throw error;
        console.info(`[M2] ${input.jobId} 检测到旧结果，重新打开拼多多后再查一次`);
        if (metrics) metrics.pdd_restarts += 1;
        enter('session_ms');
        this.galleryLayout = undefined;
        await startPdd(udid, session.activity, true);
        result = await search();
      }

      enter('extract_ms');
      let { items, evidence } = result;
      let extraction = '界面树';
      if (items !== undefined && metrics) metrics.ui_tree_extract_count += 1;
      if (items === undefined && evidence && this.ocr) {
        try {
          const { width } = await sharp(evidence).metadata();
          if (width) {
            items = readPddOcrPrices(await this.ocr.read(evidence), width);
            if (items !== undefined) {
              if (metrics) metrics.ocr_extract_count += 1;
              extraction = '本地 OCR';
            }
          }
        } catch (error) {
          console.warn(`[M2] ${input.jobId} 本地 OCR 不可用，改用视觉提取`, error);
        }
      }
      if (items === undefined) {
        if (metrics) metrics.vision_extract_count += 1;
        extraction = '视觉';
        const answer = await (await useVision()).aiAsk({
          prompt: '只检查当前拼多多页面，直接返回 JSON { state, sameImage, items }。安全验证返回 security_verification，要求登录返回 login_required，要求照片权限返回 photo_permission。只有「搜图片同款」页顶部的原图与附图为同一张照片时 sameImage 才为 true，此时返回 results 和最多 10 个可见商品 [{ title, price: 元数字, salesText }]，明确无结果才返回空数组，其他页面返回 unknown。',
          images: [await reference()],
        });
        const observed = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) as {
          state?: PddScreen['state']; sameImage?: boolean; items?: PddPriceCandidate[];
        } | null;
        await this.pausePddIfBlocked(udid, input.jobId, observed?.state);
        if (observed?.state === 'results' && observed.sameImage === true && Array.isArray(observed.items)) {
          items = observed.items.map(({ title, price, salesText }) => ({ title, price, salesText }));
        }
        evidence = undefined;
      }
      if (items === undefined) throw new Error('未能确认拼多多图搜结果页或商品价格，请检查手机页面后重试。');

      const image = evidence ?? await adb(['-s', udid, 'exec-out', 'screencap', '-p']).catch(() => undefined);
      let canBack = true;
      const matchedItem = input.link && calculateFloorPrice(input.link.douyinPrice, items, input.link).matchedItem;
      const quotesToLink = input.link ? (matchedItem ? [matchedItem] : []) : items;
      if (result.cards?.length && quotesToLink.length) {
        enter('link_ms');
        const started = performance.now();
        canBack = await this.linkPddQuotes(udid, quotesToLink, result.cards, result.items ? evidence : undefined, timing.link_reads).catch(() => false);
        if (metrics) metrics.link_ms += performance.now() - started;
      }
      enter('evidence_ms');
      if (input.link && !image) throw new Error('未保存拼多多图搜结果截图，请重试比价。');
      await writeItemEvidence(this.dataDir, input.jobId, input.itemId, { kind: 'pdd', candidates: items },
        image ? [{ image, label: '拼多多图搜结果' },
          ...(result.preview ? [{ image: result.preview, label: '拼多多展开原图' }] : [])] : []).catch(error => {
        if (input.link) throw error;
        console.warn('[Evidence] 拼多多报价资料未保存', error);
      });
      console.info(`[M2] ${input.jobId}/${input.itemId} ${result.localNavigation ? '本地选图' : '视觉选图'}，${extraction}提取 ${items.length} 个报价`);
      enter('cleanup_ms');
      if (canBack) {
        await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
        session.returnedFromResults = true;
      } else await this.releaseMobileSession();
      return items;
    } catch (error) {
      enter('cleanup_ms');
      await this.releaseMobileSession();
      throw error;
    } finally {
      enter('cleanup_ms');
      const udid = pushedTo;
      if (udid) {
        await adb(['-s', udid, 'shell', 'rm', '-f', devicePath]).then(() => scanDeviceImage(udid, devicePath))
          .catch(error => console.warn('[M2] 未能清理本次图搜临时图片', error));
      }
      timing.cleanup_ms += Math.round(performance.now() - phaseStart);
      timing.total_ms = Math.round(performance.now() - start);
    }
  }
}
