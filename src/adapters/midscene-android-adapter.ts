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
import { readDouyinDetail, readDouyinGrid, readDouyinHeroCrop, readRegularDouyinPrice, type OcrCard } from './douyin-ocr.js';
import { findPddAlbumPhoto, matchesPddResultPhoto, pddPhotoPermissionDenied, readPddActivity, readPddOcrPrices,
  readPddScreen, type PddResultCard, type PddScreen } from './pdd-screen.js';
import type { OcrLine, OcrSession } from './rapid-ocr.js';
import {
  ANDROID_SCREEN_ASLEEP_MESSAGE,
  CaptchaDetectedError,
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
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

class DiscoveryBudgetExceeded extends Error {}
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

interface DetailScreen {
  image: Buffer;
  lines: OcrLine[];
  size: { width: number; height: number };
}

interface DetailObservation {
  blockingState?: 'login_required' | 'security_verification';
  hasBlockingPopup?: boolean;
  hasGalleryTab?: boolean;
  galleryTap?: [number, number];
  detailScreen?: DetailScreen;
  screenshot: Buffer;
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
  const preview = await sharp(image).resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer();
  const result = await ask({
    prompt: '仅检查附图「商品主图」中是否有可辨认的商标、品牌字样、品牌图形或商家 Logo 水印。重点看左上角，再检查图的其他区域和商品本体。品牌文字紧邻图标也算 Logo。忽略普通商品花纹、通用装饰、规格文字和平台按钮。看见明确的 Logo 才返回 true，否则返回 false。',
    images: [{ name: '商品主图', url: `data:image/jpeg;base64,${preview.toString('base64')}` }],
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

async function inspectPddScreen(udid: string): Promise<PddScreen> {
  return readPddScreen(await readUiTree(udid));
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
  private pddSession?: { udid: string; activity: string; agent?: Awaited<ReturnType<typeof agentFromAdbDevice>> };

  constructor(
    private readonly dataDir = path.resolve(process.cwd(), 'data/captures'),
    private readonly deviceId?: string,
    private readonly recordEvidence = false,
    private readonly openOcr?: () => OcrSession,
  ) {}

  private async findDevice(stage: AndroidStage): Promise<string> {
    const devices = await getConnectedDevicesWithDetails();
    if (devices.length === 0) {
      throw new Error('未检测到已连接的 Android 真机，请检查 adb devices');
    }
    const device = this.deviceId ? devices.find(device => device.udid === this.deviceId) : devices[0];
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

  async releaseMobileSession(): Promise<void> {
    const session = this.pddSession;
    this.pddSession = undefined;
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

  private async pauseDouyinIfBlocked(udid: string, jobId: string, state: unknown): Promise<void> {
    if (state !== 'login_required' && state !== 'security_verification') return;
    let shotPath: string | undefined;
    try {
      const shot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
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
    const report = (kind: DiscoveryEvent['kind'], title?: string) => input.onProgress?.({ kind, title });
    report('searching');
    const { udid, agent } = await this.connect('M1_Discover');
    const results: DiscoveredDouyinItem[] = [];
    const acceptedTitles = new Set((input.existingTitles ?? []).map(normalizeCardTitle));
    const visitedTitles = new Set(acceptedTitles);
    const reportedSalesRejections = new Set<string>();
    const maxScrolls = Math.max(input.limit * 4, 8);
    const maxDetailOpens = Math.max(input.limit * 3, 6);
    const maxVisionCalls = Math.max(20, input.limit * 12);
    let quotaWaits = 0;
    let visionCalls = 0;
    let detailOpens = 0;
    let logoRejectedCount = 0;
    let searchRetries = 0;
    let sawProducts = false;
    let stopReason: DouyinDiscoveryResult['stopReason'] = 'search_limit';
    let stopDetail: string | undefined;
    let lastScreenSize: { width: number; height: number } | undefined;
    let ocr: OcrSession | undefined;
    let ocrUnavailable = false;

    const checkTime = () => {
      if (Date.now() >= deadline) throw new DiscoveryTimedOut(DISCOVERY_TIMEOUT_MESSAGE);
    };
    const wait = async (ms: number) => {
      checkTime();
      await sleep(Math.min(ms, deadline - Date.now()));
      checkTime();
    };
    const readScreen = async () => {
      if (!this.openOcr || ocrUnavailable) return;
      checkTime();
      try {
        ocr ??= this.openOcr();
        const image = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
        const { width, height } = await sharp(image).metadata();
        if (!width || !height) return;
        const lines = await ocr.read(image);
        return { image, lines, size: { width, height } };
      } catch (error) {
        console.warn(`[M1] ${input.jobId} 本地 OCR 不可用，本轮改用视觉模型`, error);
        ocr?.close();
        ocrUnavailable = true;
      }
    };
    const visual = async <T>(call: () => Promise<T>): Promise<T> => {
      for (;;) {
        checkTime();
        if (visionCalls >= maxVisionCalls) throw new DiscoveryBudgetExceeded(`抖音选品达到视觉操作上限（${maxVisionCalls} 次）`);
        visionCalls += 1;
        try {
          const result = await call();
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
          if (delay > 60_000 || quotaWaits >= 2 || visionCalls >= maxVisionCalls) {
            throw new VisionRateLimitExceeded('视觉模型 API 限流（429），请在配额恢复后继续选品。');
          }
          quotaWaits += 1;
          report('rate_limit_wait');
          await wait(delay);
          await verifyDeviceReady(udid, 'M1_Discover');
        }
      }
    };

    const rejectLogo = async (image: Buffer): Promise<boolean> => {
      const branded = await hasProductLogo(image, (prompt, options) => visual(() => agent.aiBoolean(prompt, options)));
      if (branded) logoRejectedCount += 1;
      return branded;
    };

    const inspectLocalGrid = async () => {
      if (!this.openOcr || ocrUnavailable || !(await getCurrentFocus(udid)).includes('SearchResultActivity')) return;
      const screen = await readScreen();
      if (!screen) return;
      lastScreenSize = screen.size;
      return readDouyinGrid(screen.image, screen.lines, screen.size);
    };

    const inspectSearchPage = async (): Promise<SearchObservation> => {
      const local = await inspectLocalGrid();
      if (local?.state === 'products') return { state: local.state, cards: local.cards, localCards: local.cards };
      if (local?.state === 'select_products') return local;
      const view = await visual(() => agent.aiQuery<SearchObservation>(
        '判断抖音页面状态，返回 JSON {state, cards, endOfResults}。state 必须为 login_required（强制登录或阻断搜索的登录弹窗）、security_verification（滑块或安全验证）、network_error（明确网络或加载错误）、select_products（抖音搜索结果页且可切换到未选中的商品标签）、no_results（商品标签已选中且页面明确说明没有相关商品）、products（已确认商品结果页，可见商品或明确已到列表底部）、unknown（其他页面或仍在加载）。仅在 products 提取可见商品卡片 cards（最多6项）：{title,price,salesCount}；price 为售价数字，salesCount 为整数销量，未知填-1。endOfResults 仅在页面明确显示已到底时为 true。不要将加载占位或其他结果标签当作无商品。',
      ));
      await this.pauseDouyinIfBlocked(udid, input.jobId, view?.state);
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
      await wait(1500);
      if (!(await getCurrentFocus(udid)).includes(DOUYIN_PACKAGE)) {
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
      await wait(2500);
      const view = await inspectSearchPage();
      if (!(await getCurrentFocus(udid)).includes(DOUYIN_PACKAGE)) throw new DouyinSearchUnavailable('抖音搜索已离开应用前台');
      if (view?.state !== 'select_products') return requireProductPage(view);
      try {
        checkTime();
        if (view.tabTap) await tapPhysical(udid, ...view.tabTap);
        else await visual(() => agent.aiTap('顶部标签栏中的「商品」标签'));
      } catch (error) {
        if (error instanceof DiscoveryTimedOut || error instanceof DiscoveryBudgetExceeded || error instanceof VisionRateLimitExceeded ||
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

    const queryDetail = async (expectedTitle: string): Promise<DetailObservation> => {
      const screen = await readScreen();
      const screenshot = screen?.image ?? await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      const local = screen && readDouyinDetail(screen.lines, screen.size, expectedTitle);
      if (local) return { ...local, detailScreen: screen, screenshot };
      const preview = await sharp(screenshot).resize({ width: 1080, withoutEnlargement: true }).jpeg({ quality: 87 }).toBuffer();
      const answer = await visual(() => agent.aiAsk({
        prompt: '仅依据附图中的抖音商品详情页返回 JSON：{ blockingState: 强制登录填 login_required，滑块或安全验证填 security_verification，无这些拦截时省略, hasBlockingPopup: 是否有遮挡标题、售价或销量的弹窗(布尔), hasGalleryTab: 是否可见「图集」切换按钮(布尔), title: 完整商品标题, priceText: 详情价格区普通售价的可见原文，保留¥、起和金额旁的限定词，无法确认普通售价时填null, salesCount: 已售销量换算后的整数(例如“已售1.2万”填12000，“已售700+”填700，找不到填-1) }。当普通价与新人价、首单价、会员价等同时出现时，priceText 只抄普通价。优惠金额、定金、运费或新人专享的0.01元均不能作为普通售价。不要猜测价格。',
        images: [{ name: '抖音详情页取价截图', url: `data:image/jpeg;base64,${preview.toString('base64')}` }],
      }, { screenshotIncluded: false, domIncluded: false }));
      const detail = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) as {
        title?: string; priceText?: string | null; salesCount?: number; blockingState?: DetailObservation['blockingState'];
        hasBlockingPopup?: boolean; hasGalleryTab?: boolean;
      } | null;
      return {
        title: detail?.title,
        salesCount: detail?.salesCount,
        blockingState: detail?.blockingState,
        hasBlockingPopup: detail?.hasBlockingPopup,
        hasGalleryTab: detail?.hasGalleryTab,
        price: typeof detail?.priceText === 'string' ? readRegularDouyinPrice(detail.priceText) : undefined,
        screenshot,
      };
    };

    const coerceDetail = (detail: Awaited<ReturnType<typeof queryDetail>>) => {
      const title = typeof detail?.title === 'string' ? detail.title.trim() : '';
      const price = parseOptionalNumber(detail?.price);
      const parsedSales = parseOptionalNumber(detail?.salesCount);
      const salesCount = Number.isFinite(parsedSales) ? Math.round(parsedSales) : -1;
      return { title, price, salesCount };
    };

    const captureDetailProductImage = async (options: {
      hasBlockingPopup: boolean;
      hasGalleryTab: boolean;
      galleryTap?: [number, number];
      detailScreen?: DetailScreen;
    }) => {
      if (options.hasBlockingPopup) {
        checkTime();
        await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
        await wait(700);
      }
      if (options.hasGalleryTab) {
        checkTime();
        if (options.galleryTap) await tapPhysical(udid, ...options.galleryTap);
        else await visual(() => agent.aiTap('顶部商品主图区域右下角的「图集」按钮'));
        await wait(1000);
      }
      const heroScreen = !options.hasBlockingPopup && !options.hasGalleryTab && options.detailScreen
        ? options.detailScreen
        : await readScreen();
      const ocrCrop = heroScreen && readDouyinHeroCrop(heroScreen.lines, heroScreen.size);
      if (ocrCrop && heroScreen) {
        return sharp(heroScreen.image).extract(ocrCrop).png().toBuffer();
      }
      const uiContext = await agent.getUIContext();
      const screenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      const { rect } = await visual(() => agent.aiLocate(
        '页面顶部当前展示的完整商品主图照片区域（排除顶部返回/搜索图标、右下角「视频/图集/评价」按钮以及下方款式缩略图和价格区域）',
        { uiContext },
      ));
      const imgMeta = await sharp(screenshot).metadata();
      const crop = computeCropBox(rect, uiContext.shotSize, { width: imgMeta.width ?? 0, height: imgMeta.height ?? 0 }, { minSide: 200 });
      if (!crop) throw new Error('无法定位可用于图搜的商品主图');
      return sharp(screenshot).extract(crop).png().toBuffer();
    };

    const locateListCard = async (title: string): Promise<[number, number] | undefined> => {
      const uiContext = await agent.getUIContext();
      const screenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
      const { width, height } = await sharp(screenshot).metadata();
      if (!width || !height) throw new Error('无法读取列表截图尺寸');
      lastScreenSize = { width, height };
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

    try {
      let listState = await searchWithRecovery(openSearchProductsTab);
      for (let scrollIndex = 0; scrollIndex <= maxScrolls && results.length < input.limit && detailOpens < maxDetailOpens; scrollIndex += 1) {
        checkTime();
        if (scrollIndex > 0) {
          listState = await searchWithRecovery(async () => {
            const view = await inspectSearchPage();
            if (!(await getCurrentFocus(udid)).includes(DOUYIN_PACKAGE)) throw new DouyinSearchUnavailable('抖音搜索已离开应用前台');
            return requireProductPage(view);
          });
        }
        if (listState.state === 'no_results') {
          stopReason = sawProducts ? (results.length ? 'search_exhausted' : 'no_qualified_items') : 'no_results';
          break;
        }
        const cards = Array.isArray(listState.cards) ? listState.cards.filter(Boolean) : [];
        sawProducts ||= cards.some(card => typeof card.title === 'string' && !!card.title.trim());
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
          if (results.length >= input.limit || detailOpens >= maxDetailOpens) break;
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
          await wait(1500);
          detailOpens += 1;

          if ((await getCurrentFocus(udid)).includes('SearchResultActivity')) {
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
            await wait(1500);
            if ((await getCurrentFocus(udid)).includes('SearchResultActivity')) {
              report('unavailable_detail', candidate.title);
              continue;
            }
          }

          let detail = await queryDetail(candidate.title);
          await this.pauseDouyinIfBlocked(udid, input.jobId, detail?.blockingState);
          let coerced = coerceDetail(detail);

          if (detail?.hasBlockingPopup && (!coerced.title || !Number.isFinite(coerced.price) || coerced.salesCount < 0)) {
            checkTime();
            await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
            await wait(800);
            if (!(await getCurrentFocus(udid)).includes('SearchResultActivity')) {
              detail = await queryDetail(candidate.title);
              await this.pauseDouyinIfBlocked(udid, input.jobId, detail?.blockingState);
              coerced = coerceDetail(detail);
            }
          }

          const detailTitle = normalizeCardTitle(coerced.title);
          if (detailTitle) visitedTitles.add(detailTitle);
          const title = coerced.title || candidate.title;
          if (!detailTitle) report('unavailable_detail', title);
          else if (acceptedTitles.has(detailTitle)) report('rejected_duplicate', title);
          else if (!Number.isFinite(coerced.price)) report('rejected_price', title);
          else if (coerced.salesCount < input.salesMin || coerced.salesCount > input.salesMax) report('rejected_sales', title);
          else {
            const image = await captureDetailProductImage({
              hasBlockingPopup: Boolean(detail?.hasBlockingPopup),
              hasGalleryTab: Boolean(detail?.hasGalleryTab),
              galleryTap: detail?.galleryTap,
              detailScreen: detail?.detailScreen,
            });
            if (await rejectLogo(image)) report('rejected_logo', title);
            else {
              const index = (input.existingTitles?.length ?? 0) + results.length + 1;
              const localPath = path.join(this.dataDir, input.jobId, `douyin_${index}.png`);
              const detailPath = path.join(this.dataDir, input.jobId, `douyin_${index}_detail.png`);
              await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
              await Promise.all([
                fs.promises.writeFile(localPath, image),
                fs.promises.writeFile(detailPath, detail.screenshot),
              ]);
              const productId = await this.readDouyinProductId(udid, coerced.title, checkTime).catch(() => undefined);
              checkTime();
              const item = {
                ...(productId && { douyin_item_id: productId }),
                title: coerced.title,
                price: coerced.price,
                sales: coerced.salesCount,
                image_path: localPath,
                detail_screenshot_path: detailPath,
              };
              input.onItem?.(item);
              results.push(item);
              acceptedTitles.add(detailTitle);
            }
          }

          if (results.length >= input.limit) break;
          checkTime();
          await ensureBackOnSearchList(udid);
        }

        if (results.length >= input.limit || detailOpens >= maxDetailOpens) break;
        if (listState.endOfResults === true) {
          stopReason = results.length ? 'search_exhausted' : sawProducts ? 'no_qualified_items' : 'no_results';
          break;
        }
        if (scrollIndex === maxScrolls) break;

        if (!lastScreenSize) {
          const shot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          const meta = await sharp(shot).metadata();
          if (meta.width && meta.height) lastScreenSize = { width: meta.width, height: meta.height };
        }
        if (!lastScreenSize) break;
        checkTime();
        report('turning_page');
        await swipePhysical(udid, computeScrollGesture(lastScreenSize.width, lastScreenSize.height));
        await wait(900);
      }
    } catch (error) {
      if (error instanceof DiscoveryTimedOut || Date.now() >= deadline) {
        stopReason = 'time_limit_reached';
      } else if (error instanceof VisionRateLimitExceeded) {
        stopReason = 'rate_limited';
      } else if (error instanceof VisionPaymentRequired) {
        stopReason = 'model_payment_required';
      } else if (error instanceof DiscoveryBudgetExceeded) {
        stopReason = 'budget_exhausted';
      } else if (results.length && !(error instanceof CaptchaDetectedError) && isTemporarySearchError(error)) {
        stopReason = 'search_interrupted';
      } else throw error;
      stopDetail = error instanceof Error ? error.message : String(error);
    } finally {
      ocr?.close();
      if (logoRejectedCount) console.info(`[M1] ${input.jobId} 已剔除 ${logoRejectedCount} 款带 Logo 的商品`);
      await agent.destroy().catch(error => console.warn(`[M1] ${input.jobId} 关闭设备会话失败`, error));
    }

    if (results.length >= input.limit) stopReason = 'target_reached';
    return { items: results, stopReason, searchRetries, logoRejectedCount, detail: stopDetail };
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

  private async submitPddAlbumPhoto(udid: string, jobId: string, source: Buffer): Promise<boolean> {
    let unreadable = 0;
    let galleryChecks = 0;
    for (let step = 0; step < 6; step += 1) {
      const screen = await inspectPddScreen(udid);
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
          const screenshot = await adb(['-s', udid, 'exec-out', 'screencap', '-p']);
          const photo = await findPddAlbumPhoto(screenshot, source, screen.photos);
          if (photo) {
            await tapBounds(udid, photo);
            return true;
          }
          if (++galleryChecks >= 2) return false;
          // The app can keep the old gallery list after returning from search results.
          await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
          break;
        }
        default:
          if (++unreadable >= 2) return false;
      }
      await sleep(350);
    }
    return false;
  }

  private async readPddResult(udid: string, jobId: string, source: Buffer): Promise<{
    items?: PddPriceCandidate[]; cards?: PddResultCard[]; evidence?: Buffer;
  }> {
    let stale = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const screen = await inspectPddScreen(udid);
      await this.pausePddIfBlocked(udid, jobId, screen.state);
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

  private async linkPddQuotes(udid: string, items: PddPriceCandidate[], cards: PddResultCard[]): Promise<boolean> {
    const activity = async () => readPddActivity((await adb(['-s', udid, 'shell', 'dumpsys', 'activity', 'top'], 2_000)).toString());
    const started = Date.now();
    const results = await activity();
    if (results?.state !== 'results') return false;
    let freshCards = cards;
    for (const [index, item] of items.entries()) {
      if (Date.now() - started >= 12_000) break;
      const matches = freshCards.filter(card => card.quote.title === item.title && card.quote.price === item.price);
      const tap = matches.length === 1 ? matches[0].tap : undefined;
      if (!tap) continue;
      await tapBounds(udid, tap);
      await sleep(450);
      let detail = await activity();
      if (detail?.instance === results.instance) {
        await sleep(350);
        detail = await activity();
      }
      if (detail?.instance === results.instance) continue;
      if (detail?.state !== 'goods') return false;
      item.goodsId = detail.goodsId;
      await adb(['-s', udid, 'shell', 'input', 'keyevent', '4'], 2_000);
      if (index === items.length - 1) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await sleep(450);
          if ((await activity())?.instance === results.instance) return true;
        }
        return false;
      }
      const screen = await inspectPddScreen(udid);
      if (screen.state !== 'results' || (await activity())?.instance !== results.instance) return false;
      freshCards = screen.cards ?? [];
    }
    return true;
  }

  async searchPddByImage(input: {
    jobId: string;
    itemId: string;
    localImagePath: string;
  }): Promise<PddPriceCandidate[]> {
    // A fresh MediaStore entry prevents the gallery from showing a cached thumbnail on retries.
    const devicePath = `${DEVICE_IMG_DIR}/pdd_${randomUUID()}.png`;
    let pushedTo: string | undefined;

    try {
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
      await pushAndScanImage(udid, input.localImagePath, devicePath);
      const search = async () => {
        const localNavigation = await this.submitPddAlbumPhoto(udid, input.jobId, source);
        if (!localNavigation) {
          await (await useVision()).aiAct({
            prompt: '打开拼多多首页的拍照搜索，在「我的相册」只点选与附图相同的商品图，等待「搜图片同款」结果。找不到附图、需要登录、权限或安全验证时停止。不要拍照或修改权限。',
            images: [await reference()],
          });
        }
        return { ...await this.readPddResult(udid, input.jobId, source), localNavigation };
      };
      let result;
      try {
        result = await search();
      } catch (error) {
        if (!(error instanceof PddStaleResult)) throw error;
        console.info(`[M2] ${input.jobId} 检测到旧结果，重新打开拼多多后再查一次`);
        await startPdd(udid, session.activity, true);
        result = await search();
      }

      let { items, evidence } = result;
      let extraction = '界面树';
      if (items === undefined && evidence && this.openOcr) {
        let ocr: OcrSession | undefined;
        try {
          ocr = this.openOcr();
          const { width } = await sharp(evidence).metadata();
          if (width) {
            items = readPddOcrPrices(await ocr.read(evidence), width);
            if (items !== undefined) extraction = '本地 OCR';
          }
        } catch (error) {
          console.warn(`[M2] ${input.jobId} 本地 OCR 不可用，改用视觉提取`, error);
        } finally {
          ocr?.close();
        }
      }
      if (items === undefined) {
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
      const canBack = !result.cards?.length || !items.length || await this.linkPddQuotes(udid, items, result.cards)
        .catch(() => false);
      await writeItemEvidence(this.dataDir, input.jobId, input.itemId, { kind: 'pdd', candidates: items },
        image ? [{ image, label: '拼多多图搜结果' }] : [])
        .catch(error => console.warn('[Evidence] 拼多多报价资料未保存', error));
      console.info(`[M2] ${input.jobId}/${input.itemId} ${result.localNavigation ? '本地选图' : '视觉选图'}，${extraction}提取 ${items.length} 个报价`);
      if (canBack) await adb(['-s', udid, 'shell', 'input', 'keyevent', '4']);
      else await this.releaseMobileSession();
      return items;
    } catch (error) {
      await this.releaseMobileSession();
      throw error;
    } finally {
      const udid = pushedTo;
      if (udid) {
        await adb(['-s', udid, 'shell', 'rm', '-f', devicePath]).then(() => scanDeviceImage(udid, devicePath))
          .catch(error => console.warn('[M2] 未能清理本次图搜临时图片', error));
      }
    }
  }
}
