import type { Element } from '@xmldom/xmldom';
import sharp, { type ResizeOptions } from 'sharp';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import { pddIdFromGoodsRoute } from '../domain/product-links.js';
import { androidBounds as bounds, readAndroidNodes, type ScreenBounds } from './android-ui.js';
import type { OcrLine } from './rapid-ocr.js';

export interface PddResultCard {
  quote: PddPriceCandidate;
  tap?: ScreenBounds;
}

// PDD greys out visited titles. Only unchanged, unvisited cards can supply the next tap.
export async function samePddCards(before: Buffer, after: Buffer, cards: PddResultCard[]): Promise<boolean> {
  if (!cards.length || cards.some(card => !card.tap)) return false;
  try {
    const original = sharp(before);
    const current = sharp(after);
    const size = await original.metadata();
    const next = await current.metadata();
    if (size.width !== next.width || size.height !== next.height) return false;
    const pixels = await original.ensureAlpha().raw().toBuffer();
    const updated = await current.ensureAlpha().raw().toBuffer();
    for (const { tap } of cards) {
      if (!tap || tap.left + tap.width > size.width || tap.top + tap.height > size.height) return false;
      for (let y = tap.top; y < tap.top + tap.height; y++) {
        const start = (y * size.width + tap.left) * 4;
        for (let offset = start; offset < start + tap.width * 4; offset++) {
          // Android can dither individual colour channels by one level on redraw.
          if (Math.abs(pixels[offset] - updated[offset]) > 1) return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export type PddScreen =
  | { state: 'home'; camera: ScreenBounds }
  | { state: 'camera_timeout'; cancel: ScreenBounds }
  | { state: 'camera'; album: ScreenBounds }
  | { state: 'gallery'; header: ScreenBounds; photos: ScreenBounds[] }
  | { state: 'results'; items?: PddPriceCandidate[]; cards?: PddResultCard[]; sourcePhoto?: ScreenBounds; sheet?: ScreenBounds }
  | { state: 'photo_permission' | 'security_verification' | 'login_required' | 'unknown' };

const pddPackage = 'com.xunmeng.pinduoduo';
const resultHeading = '搜图片同款';
const noResults = /^(?:暂无(?:相关)?(?:商品|搜索结果)|未找到相关商品|没有找到相关商品)$/;
const photoPermission = /^(?:去.{0,5}设置.{0,5}开启全部照片权限|请开启(?:全部)?照片权限)$/;
const securityGate = /^(?:安全验证|滑块验证|请完成安全验证|请拖动滑块.*|请输入验证码|访问验证)$/;
const loginGate = /^(?:登录拼多多|登录后继续|请先登录)$/;
const salesLabel = /^(?:本店)?(?:已拼|已抢|已售|全店总售)[\d.]+(?:万|千)?\+?件?$/;

function label(node: Element): string {
  return node.getAttribute('text')?.trim() || node.getAttribute('content-desc')?.trim() || '';
}

function androidParent(node: Element): Element | undefined {
  return node.parentNode?.nodeName === 'node' ? node.parentNode as Element : undefined;
}

function siblingElement(node: Element, direction: 'nextSibling' | 'previousSibling'): Element | undefined {
  let sibling = node[direction];
  while (sibling && sibling.nodeType !== 1) sibling = sibling[direction];
  return sibling?.nodeName === 'node' ? sibling as Element : undefined;
}

function nativePrice(symbol: Element): PddResultCard | undefined {
  const priceNode = siblingElement(symbol, 'nextSibling');
  if (!priceNode) return;
  const priceText = label(priceNode);
  if (!/^\d+(?:\.\d{1,2})?$/.test(priceText)) return;
  const price = Number(priceText);
  if (price <= 0) return;

  // The price and the product name are in separate rows of the same card.
  const priceRow = androidParent(symbol);
  const priceBlock = priceRow && androidParent(priceRow);
  if (!priceBlock) return;
  for (let row = siblingElement(priceBlock, 'previousSibling'); row; row = siblingElement(row, 'previousSibling')) {
    for (const text of Array.from(row.childNodes)) {
      if (text.nodeName !== 'node') continue;
      const element = text as Element;
      const title = element.getAttribute('content-desc')?.trim();
      if (element.getAttribute('class') !== 'android.widget.TextView' || !title || !label(element)) continue;
      const salesNode = siblingElement(priceNode, 'nextSibling');
      const sales = salesNode && label(salesNode);
      const card = androidParent(priceBlock);
      const container = card && androidParent(card);
      const tap = container?.getAttribute('clickable') === 'true' ? bounds(container) : undefined;
      return { quote: { title, price, ...(sales && salesLabel.test(sales) ? { salesText: sales } : {}) }, ...(tap && { tap }) };
    }
  }
}

export function readPddScreen(output: string): PddScreen {
  const nodes = readAndroidNodes(output, pddPackage);
  const labels = nodes.map(label);
  if (labels.some(text => photoPermission.test(text))) return { state: 'photo_permission' };
  if (labels.some(text => securityGate.test(text))) return { state: 'security_verification' };
  if (labels.some(text => loginGate.test(text))) return { state: 'login_required' };
  if (labels.includes('请对准商品或码，保持手机稳定')) {
    const cancel = nodes.find(node => label(node) === '取消');
    if (cancel) return { state: 'camera_timeout', cancel: bounds(cancel)! };
  }
  const heading = nodes.find(node => label(node) === resultHeading);
  if (heading) {
    const titleBar = androidParent(heading);
    const panel = titleBar && androidParent(titleBar);
    const thumbnails = Array.from(panel?.childNodes ?? []).find(node => node.nodeName === 'node' &&
      (node as Element).getAttribute('class') === 'androidx.recyclerview.widget.RecyclerView') as Element | undefined;
    const original = thumbnails?.getElementsByTagName('node');
    const photo = original && Array.from(original).find(node => node.getAttribute('class') === 'android.widget.ImageView');
    const sourcePhoto = photo && bounds(photo);
    const result: PddScreen = { state: 'results', ...(sourcePhoto && { sourcePhoto }) };
    if (!sourcePhoto && titleBar && nodes.some(node => node.getAttribute('class') === 'android.widget.ScrollView' &&
      node.getElementsByTagName('node').length && bounds(node)!.height > bounds(titleBar)!.height * 3)) {
      result.sheet = bounds(titleBar);
    }
    const prices = nodes.filter(node => label(node) === '¥' || label(node) === '￥').map(nativePrice);
    const cards = prices.filter(card => card !== undefined).slice(0, 10);
    if (cards.some(card => card.tap)) result.cards = cards;
    if (prices.length && prices.every(item => item !== undefined)) result.items = cards.map(card => card.quote);
    else if (labels.some(text => noResults.test(text))) result.items = [];
    return result;
  }

  const album = nodes.find(node => label(node) === '我的相册');
  const recentPhotos = nodes.find(node => label(node) === '最近项目');
  if (album && recentPhotos) {
    const albumBounds = bounds(recentPhotos)!;
    const photos = nodes.filter(node => {
      const parent = androidParent(node);
      const list = parent && androidParent(parent);
      const area = bounds(node)!;
      return node.getAttribute('class') === 'android.widget.ImageView' && parent?.getAttribute('clickable') === 'true' &&
        list?.getAttribute('class') === 'androidx.recyclerview.widget.RecyclerView' &&
        area.top >= albumBounds.top && area.width >= 32 && area.height >= 32 &&
        Math.abs(area.width / area.height - 1) <= 0.2;
    }).map(node => bounds(node)!).sort((a, b) => a.top - b.top || a.left - b.left);
    return { state: 'gallery', header: bounds(album)!, photos };
  }
  if (album) return { state: 'camera', album: bounds(album)! };

  const camera = nodes.find(node => label(node) === '拍照搜索' && node.getAttribute('clickable') === 'true');
  if (camera) return { state: 'home', camera: bounds(camera)! };
  return { state: 'unknown' };
}

export function readPddActivity(output: string) {
  const activity = output.split(/^\s*ACTIVITY /m).at(-1);
  const match = activity?.match(/^com\.xunmeng\.pinduoduo\/\.activity\.NewPageActivity ([a-f0-9]+) pid=\d+\b/);
  if (!match || !activity) return;
  const routes = [...activity.matchAll(/^\s*"url"\s*:\s*"((?:goods|sjs_search_img)\.html(?:\?[^"\r\n]+)?)"[,]?\s*$/gm)];
  if (routes.length !== 1) return;
  const route = routes[0][1];
  if (route.split('?')[0] === 'sjs_search_img.html') return { instance: match[1], state: 'results' } as const;
  const goodsId = pddIdFromGoodsRoute(route);
  if (goodsId) return { instance: match[1], state: 'goods', goodsId } as const;
}

export function pddPhotoPermissionDenied(packageDump: string): boolean {
  const permissionStates = [...packageDump.matchAll(/^\s*android\.permission\.(READ_MEDIA_IMAGES|READ_EXTERNAL_STORAGE): granted=(true|false)/gm)];
  return permissionStates.length > 0 && permissionStates.every(match => match[2] === 'false');
}

function photoSample(image: ReturnType<typeof sharp>, options: ResizeOptions) {
  return image.resize(24, 24, options).removeAlpha().toColourspace('srgb').raw().toBuffer();
}

export async function findPddAlbumPhoto(
  screenshot: Buffer, source: Buffer, photos: readonly ScreenBounds[],
  differences?: number[],
): Promise<ScreenBounds | undefined> {
  const matches = (actual: Buffer, expected: Buffer) => {
    const difference = averagePixelDifference(actual, expected);
    differences?.push(Math.round(difference * 100) / 100);
    return difference <= 12;
  };
  const { width = 0, height = 0 } = await sharp(screenshot).metadata();
  const original = sharp(source);
  const samples = new Map<string, Buffer>();
  const thumbnails = [];
  for (const photo of photos.slice(0, 4)) {
    if (photo.left + photo.width > width || photo.top + photo.height > height) continue;
    // Reproduce the gallery's crop before downsampling. A direct 24px crop shifts tall images.
    const key = `${photo.width}x${photo.height}`;
    let expected = samples.get(key);
    if (!expected) {
      const tile = await original.clone().resize(photo.width, photo.height, { fit: 'cover' }).png().toBuffer();
      expected = await photoSample(sharp(tile), { fit: 'cover' });
      samples.set(key, expected);
    }
    const actual = await photoSample(sharp(screenshot).extract(photo), { fit: 'cover' });
    if (matches(actual, expected)) return photo;
    thumbnails.push({ photo, actual });
  }
  const sourceSize = await original.metadata();
  if (sourceSize.height <= sourceSize.width * 1.25) return;
  const expectedTop = await photoSample(original, { fit: 'cover', position: 'top' });
  return thumbnails.find(({ actual }) => matches(actual, expectedTop))?.photo;
}

function averagePixelDifference(a: Buffer, b: Buffer): number {
  return a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;
}

export async function matchesExpandedPddPhoto(screenshot: Buffer, source: Buffer): Promise<boolean> {
  const { width, height } = await sharp(source).metadata();
  const size = await sharp(screenshot).metadata();
  if (width !== size.width || height !== size.height || height < width * 1.6) return false;
  // In the expanded sheet the original screenshot is shown at device scale.
  // Compare the product interior, excluding system bars, crop handles and sheet controls.
  const area = { left: Math.round(width * 0.05), top: Math.round(width * 0.25),
    width: Math.round(width * 0.9), height: Math.round(width * 0.9) };
  const sample = (image: Buffer) => sharp(image).extract(area).resize(96, 96).removeAlpha().toColourspace('srgb').raw().toBuffer();
  return averagePixelDifference(await sample(screenshot), await sample(source)) <= 4;
}

export async function matchesPddResultPhoto(screenshot: Buffer, source: Buffer, photo: ScreenBounds): Promise<boolean> {
  const { width = 0, height = 0 } = await sharp(screenshot).metadata();
  if (photo.left + photo.width > width || photo.top + photo.height > height || photo.width < 40 || photo.height < 40) return false;
  const border = Math.round(Math.min(photo.width, photo.height) * 0.04);
  const interior = { left: border, top: border, width: photo.width - 2 * border, height: photo.height - 2 * border };
  const actual = await photoSample(sharp(screenshot).extract({
    ...interior, left: photo.left + border, top: photo.top + border,
  }), { fit: 'fill' });
  const original = sharp(source);
  // Some versions show the original centered with side padding. Others show a cropped thumbnail.
  for (const fit of ['cover', 'contain'] as const) {
    const expected = await photoSample(original.clone(), { fit, background: '#f2f2f2' });
    if (averagePixelDifference(actual, expected) <= 28) return true;
  }

  const { width: sourceWidth, height: sourceHeight } = await original.metadata();
  if (sourceHeight <= sourceWidth * 1.25) return false;
  // For portrait detail screenshots, image search can crop around the product at the top.
  // Compare the same thumbnail interior on each side so trimming the border does not shift the product.
  const matchesCrop = async (image: ReturnType<typeof sharp>, position = 'centre') => {
    const thumbnail = await image.resize(photo.width, photo.height, { fit: 'cover', position }).png().toBuffer();
    const expected = await photoSample(sharp(thumbnail).extract(interior), { fit: 'fill' });
    return averagePixelDifference(actual, expected) <= 28;
  };
  if (await matchesCrop(original.clone(), 'top')) return true;
  for (const offset of [0, 0.04]) {
    for (const fraction of [0.5, 0.45, 0.55]) {
      const crop = original.clone().extract({
        left: 0, top: Math.round(sourceHeight * offset), width: sourceWidth, height: Math.round(sourceHeight * fraction),
      });
      if (await matchesCrop(crop)) return true;
    }
  }
  // The product crop can be letterboxed instead of filling the result thumbnail.
  if (sourceHeight * 0.6 > sourceWidth * photo.height / photo.width) {
    const padded = await original.extract({
      left: 0, top: Math.round(sourceHeight * 0.04), width: sourceWidth, height: Math.round(sourceHeight * 0.6),
    }).resize(photo.width, photo.height, { fit: 'contain', background: '#fff' }).png().toBuffer();
    const expected = await photoSample(sharp(padded).extract(interior), { fit: 'fill' });
    return averagePixelDifference(actual, expected) <= 15;
  }
  return false;
}

export function readPddOcrPrices(lines: readonly OcrLine[], width: number): PddPriceCandidate[] | undefined {
  if (!lines.some(line => line.text.replace(/\s/g, '') === resultHeading)) return;
  if (lines.some(line => noResults.test(line.text.trim()))) return [];
  const items: PddPriceCandidate[] = [];
  for (const line of lines) {
    const text = line.text.replace(/\s/g, '');
    if (!/[¥￥]/.test(text)) continue;
    const quote = text.match(/^(?:快要抢光)?[¥￥](\d+(?:\.\d{1,2})?)(.*)$/);
    if (!quote || line.score < 0.9 || Number(quote[1]) <= 0) return;
    const sameColumn = (candidate: OcrLine) => (line.left < width / 2) === (candidate.left < width / 2);
    const titles = lines.filter(candidate => {
      const gap = line.top - candidate.bottom;
      return sameColumn(candidate) && gap > width * 0.025 && gap < width * 0.14 &&
        candidate.score >= 0.9 && /[\u3400-\u9fff]{4}/.test(candidate.text) &&
        !/^(?:[\d.]+万人收藏|先用后付|后天达|[¥￥])/.test(candidate.text);
    }).sort((a, b) => b.bottom - a.bottom);
    const title = titles[0]?.text.trim().replace(/^(?:0元试穿|旗舰店|12\.12)\s*/, '');
    if (!title) return;
    items.push({ title, price: Number(quote[1]), ...(salesLabel.test(quote[2]) ? { salesText: quote[2] } : {}) });
  }
  return items.length ? items.slice(0, 10) : undefined;
}
