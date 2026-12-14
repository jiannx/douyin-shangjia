import sharp from 'sharp';
import type { OcrLine } from './rapid-ocr.js';

type Point = [number, number];
type Size = { width: number; height: number };
type ScreenLine = OcrLine & { x: number; y: number };
export type OcrCard = { title: string; price: number; salesCount: number; tap: Point };
export interface DouyinDetailHeroHint {
  galleryTap?: Point;
  hasHeroToast: boolean;
  hasHeroModal: boolean;
  modalDismissTap?: Point;
}

const number = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)';
const pricePattern = new RegExp(`¥\\s*(${number}(?:\\.\\d{1,2})?)(?![\\d.,])`);
const salesPattern = new RegExp(`已售\\s*(${number}(?:\\.\\d+)?)(?![\\d.,])\\s*(万|千)?`);
const promotion = /新人减|好评率|运费险|隔日达|惊喜补贴|已享受|立减|入会再减|已减平台券|专享价|官方认证|回头客|信用卡|^(旗舰|品牌)$/;
const conditionalPrice = /新人|新客|首单|首购|首次|会员|入会|专享|券后|优惠券|平台券|券减|立减|定金|订金|运费|分期|抵扣|试用/;
const badgePrefix = /^(?:抖音旗舰\s*|官方旗舰\s*|品牌旗舰\s*|百亿补贴\s*|超值购\s*|直播同款\s*|旗舰\s*|品牌\s*|惊喜补贴\s*)/;
const heroToastPattern = /获得.{0,8}(?:平台券|优惠券|消费券|补贴券|立减金|红包)|已领取.*(?:券|红包)|\d+\s*分钟后过期|领券成功|券已发放/;
const heroModalPattern = /恭喜获得.{0,12}(?:券|红包|补贴|立减)|限时补贴券|已达门槛.*优惠已扣减|优惠券已放入|已放入[「“"]?券红包|天降(?:补贴|红包|神券|优惠券)|送你.{0,6}(?:补贴券|平台券|优惠券|红包)/;
const heroModalButtonPattern = /^(?:开心收下|我知道了|知道了|收下|关闭|暂不需要|残忍拒绝|以后再说)$/;
const heroModalClosePattern = /^[xX×✕]$/;
const heroModalCardLabelPattern = /^(?:平台券|消费券|补贴券|优惠券|立减金)$/;

function filterValidLines(lines: OcrLine[], { width, height }: Size, minScore: number): ScreenLine[] {
  return lines.filter(line => line.score >= minScore && line.left >= 0 && line.right <= width &&
    line.top >= 0 && line.bottom <= height && line.right > line.left && line.bottom > line.top)
    .map(line => ({ ...line, text: line.text.normalize('NFKC').trim(),
      x: line.left / width, y: (line.top + line.bottom) / (2 * height) }))
    .sort((a, b) => a.y - b.y || a.left - b.left);
}

function screenLines(lines: OcrLine[], size: Size): ScreenLine[] {
  return filterValidLines(lines, size, .88);
}

function parseSales(text: string): number | undefined {
  const match = text.match(salesPattern);
  if (!match) return;
  return Math.round(Number(match[1].replaceAll(',', '')) * (match[2] === '万' ? 10_000 : match[2] === '千' ? 1000 : 1));
}

const parsePrice = (text: string) => Number(text.match(pricePattern)?.[1].replaceAll(',', ''));

const center = (line: OcrLine): Point => [(line.left + line.right) / 2, (line.top + line.bottom) / 2];

async function hasTabUnderline(image: Buffer, line: OcrLine, { height }: Size): Promise<boolean> {
  const top = Math.ceil(line.bottom + height * .005);
  const width = Math.floor(line.right) - Math.ceil(line.left);
  const rows = Math.floor(height * .014);
  if (width < 2 || rows < 2 || top + rows > height) return false;
  const pixels = await sharp(image).extract({ left: Math.ceil(line.left), top, width, height: rows })
    .removeAlpha().greyscale().raw().toBuffer();
  let consecutive = 0;
  for (let offset = 0; offset < pixels.length; offset += width) {
    const dark = pixels.subarray(offset, offset + width).filter(pixel => pixel < 110).length;
    consecutive = dark > width * .22 ? consecutive + 1 : 0;
    if (consecutive >= Math.max(2, height * .001)) return true;
  }
  return false;
}

export async function readDouyinGrid(image: Buffer, lines: OcrLine[], size: Size): Promise<
  { state: 'select_products'; tabTap: Point } | { state: 'products'; cards: OcrCard[] } | undefined
> {
  const data = screenLines(lines, size);
  const tab = data.find(line => line.text === '商品' && line.x > .14 && line.x < .40 && line.y > .08 && line.y < .16);
  const overall = data.find(line => line.text === '综合' && line.x < .16 && tab && Math.abs(line.y - tab.y) < .015);
  if (!tab || !overall) return;
  if (!(await hasTabUnderline(image, tab, size))) {
    if (await hasTabUnderline(image, overall, size)) return { state: 'select_products', tabTap: center(tab) };
    return;
  }
  const cards: OcrCard[] = [];
  const inColumn = (line: ScreenLine, left: boolean) => left ? line.right < size.width / 2 : line.x >= .5;
  for (const row of data) {
    const price = parsePrice(row.text);
    const salesCount = parseSales(row.text);
    const left = row.x < .5;
    if (row.y < .18 || row.y > .94 || !(price > 0) || salesCount === undefined || !inColumn(row, left)) continue;
    const candidates = data.filter(line => inColumn(line, left) && row.y - line.y > .026 && row.y - line.y < .061 &&
      !promotion.test(line.text) && /[\u3400-\u9fff]/.test(line.text));
    if (candidates.length !== 1) continue;
    const title = candidates[0];
    cards.push({ title: title.text.replace(badgePrefix, ''), price, salesCount, tap: center(title) });
  }
  if (cards.length) return { state: 'products', cards };
}

export function readRegularDouyinPrice(raw: string): number | undefined {
  const text = raw.normalize('NFKC').trim();
  const quote = pricePattern.exec(text);
  if (!quote || conditionalPrice.test(text.slice(0, quote.index))) return;
  const tail = text.slice(quote.index + quote[0].length);
  // A merged OCR row can contain a regular price followed by a separately labeled offer.
  if (!pricePattern.test(tail) && conditionalPrice.test(tail)) return;
  const price = Number(quote[1].replaceAll(',', ''));
  // The one-cent offer may appear without its qualifier in a separate OCR line.
  if (Number.isFinite(price) && price > 0 && price !== 0.01) return price;
}

export function readDouyinDetail(lines: OcrLine[], size: Size, expectedTitle: string) {
  const data = screenLines(lines, size);
  const salesRows = data.filter(line => line.y > .40 && line.y < .87 && parseSales(line.text) !== undefined);
  if (salesRows.length !== 1) return;
  const sold = salesRows[0];
  const prices = data.filter(line => line.x < .5 && line.y - sold.y > -.09 && line.y - sold.y < .025);
  const price = prices.map(line => readRegularDouyinPrice(line.text)).find(value => value !== undefined);
  if (price === undefined) return;
  const fingerprint = (text: string) => text.replace(badgePrefix, '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const expectedFp = fingerprint(expectedTitle);
  const prefix = expectedFp.slice(0, 8);
  const matchesTitle = (text: string) => {
    if (prefix.length < 6) return false;
    const fp = fingerprint(text);
    if (fp.startsWith(prefix)) return true;
    if (fp.includes(expectedFp.slice(0, 6))) return true;
    return expectedFp.length >= 8 && fp.includes(expectedFp.slice(2, 8));
  };
  const title = data.find(line => line.y > sold.y + .035 && line.y < Math.min(sold.y + .22, .88) &&
    !promotion.test(line.text) && matchesTitle(line.text));
  if (!title || data.some(line => Math.abs(line.y - title.y) < .04 && /已减平台券|剩\s*\d\d:\d\d/.test(line.text))) return;
  const continuation = data.find(line => line.y - title.y > .012 && line.y - title.y < .036 && line.x < .10 &&
    line.right - line.left > size.width * .17 && /[\u3400-\u9fff]/.test(line.text) && !promotion.test(line.text));
  return {
    title: title.text.replace(badgePrefix, '') + (continuation?.text ?? ''),
    price,
    salesCount: parseSales(sold.text)!,
  };
}

function tokenBox(line: OcrLine, token: string): { left: number; right: number; top: number; bottom: number } {
  const compact = line.text.replace(/\s+/g, '');
  const idx = compact.indexOf(token);
  if (idx < 0 || compact.length <= token.length) {
    return { left: line.left, right: line.right, top: line.top, bottom: line.bottom };
  }
  const width = line.right - line.left;
  return {
    left: line.left + (width * idx) / compact.length,
    right: line.left + (width * (idx + token.length)) / compact.length,
    top: line.top,
    bottom: line.bottom,
  };
}

async function meanLuminance(
  image: Buffer,
  box: { left: number; right: number; top: number; bottom: number },
  size: Size,
): Promise<number | undefined> {
  const left = Math.max(0, Math.floor(box.left));
  const top = Math.max(0, Math.floor(box.top));
  const width = Math.max(1, Math.min(size.width - left, Math.ceil(box.right) - left));
  const height = Math.max(1, Math.min(size.height - top, Math.ceil(box.bottom) - top));
  if (left >= size.width || top >= size.height) return undefined;
  try {
    const pixels = await sharp(image).extract({ left, top, width, height }).removeAlpha().greyscale().raw().toBuffer();
    if (!pixels.length) return undefined;
    let sum = 0;
    for (const value of pixels) sum += value;
    return sum / pixels.length;
  } catch {
    return undefined;
  }
}

export async function inspectDouyinDetailHero(
  image: Buffer,
  lines: OcrLine[],
  size: Size,
): Promise<DouyinDetailHeroHint> {
  const data = filterValidLines(lines, size, 0.80);
  const hasHeroToast = data.some(line =>
    line.y > 0.14 && line.y < 0.60 && line.x > 0.10 && line.right < size.width * 0.92 &&
    heroToastPattern.test(line.text),
  );
  const hasModalCopy = data.some(line =>
    line.y > 0.14 && line.y < 0.70 && line.x > 0.08 && line.right < size.width * 0.94 &&
    heroModalPattern.test(line.text),
  );
  const dismissBtn = data.find(line =>
    line.y > 0.40 && line.y < 0.74 && line.x > 0.20 && line.right < size.width * 0.80 &&
    heroModalButtonPattern.test(line.text),
  );
  const hasModalCardLabel = data.some(line =>
    line.y > 0.20 && line.y < 0.65 && line.x > 0.15 && line.right < size.width * 0.85 &&
    heroModalCardLabelPattern.test(line.text),
  );
  const hasHeroModal = hasModalCopy || Boolean(dismissBtn && (hasHeroToast || hasModalCardLabel));
  let modalDismissTap: Point | undefined;
  if (hasHeroModal) {
    if (dismissBtn) {
      modalDismissTap = center(dismissBtn);
    } else {
      const closeBtn = filterValidLines(lines, size, 0.55).find(line => {
        const cx = (line.left + line.right) / 2;
        return line.y > 0.55 && line.y < 0.82 && cx >= size.width * 0.38 && cx <= size.width * 0.62 &&
          heroModalClosePattern.test(line.text);
      });
      if (closeBtn) modalDismissTap = center(closeBtn);
    }
  }

  const videoLine = !hasHeroModal ? data.find(line =>
    line.y > 0.32 && line.y < 0.72 && line.x > 0.40 && /视频/.test(line.text),
  ) : undefined;
  const galleryLine = videoLine && data.find(line =>
    Math.abs(line.y - videoLine.y) < 0.025 && line.x > 0.45 && /图集/.test(line.text),
  );
  let galleryTap: Point | undefined;
  if (videoLine && galleryLine && !/图集\s*\d+\s*\/\s*\d+/.test(galleryLine.text)) {
    const videoBox = tokenBox(videoLine, '视频');
    const galleryBox = tokenBox(galleryLine, '图集');
    const [videoLum, galleryLum] = await Promise.all([
      meanLuminance(image, videoBox, size),
      meanLuminance(image, galleryBox, size),
    ]);
    if (videoLum !== undefined && galleryLum !== undefined && videoLum >= 145 && videoLum > galleryLum + 12) {
      galleryTap = [(galleryBox.left + galleryBox.right) / 2, (galleryBox.top + galleryBox.bottom) / 2];
    }
  }
  return {
    ...(galleryTap && { galleryTap }),
    hasHeroToast,
    hasHeroModal,
    ...(modalDismissTap && { modalDismissTap }),
  };
}

export interface CleanHeroOps {
  checkTime: () => void;
  tap: (x: number, y: number) => Promise<void>;
  pressBack: () => Promise<void>;
  isBackOnSearchList: () => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  readScreen: () => Promise<{ image: Buffer; lines: OcrLine[]; size: Size } | undefined>;
  capture: () => Promise<Buffer>;
  inspect?: typeof inspectDouyinDetailHero;
  onInfo?: (message: string) => void;
}

export async function captureCleanDouyinHero(
  initial: { screenshot: Buffer; heroHint?: DouyinDetailHeroHint },
  ops: CleanHeroOps,
  maxSteps = 4,
): Promise<Buffer> {
  const initialHint = initial.heroHint;
  if (!initialHint?.galleryTap && !initialHint?.hasHeroToast && !initialHint?.hasHeroModal) {
    return initial.screenshot;
  }
  const reasons = [
    ...(initialHint.galleryTap ? ['默认停在视频'] : []),
    ...(initialHint.hasHeroModal ? ['有领券弹窗遮挡'] : []),
    ...(initialHint.hasHeroToast ? ['有领券浮层遮挡'] : []),
  ];
  ops.onInfo?.(`检测到详情页${reasons.join('且')}，处理遮挡并切换图集`);

  let currentImage = initial.screenshot;
  let currentHint: DouyinDetailHeroHint = initialHint;
  const inspect = ops.inspect ?? inspectDouyinDetailHero;

  for (let step = 0; step < maxSteps; step += 1) {
    ops.checkTime();
    if (currentHint.hasHeroModal) {
      if (currentHint.modalDismissTap) {
        await ops.tap(...currentHint.modalDismissTap);
        await ops.wait(700);
      } else {
        await ops.pressBack();
        await ops.wait(700);
        if (await ops.isBackOnSearchList()) {
          return initial.heroHint?.hasHeroModal ? currentImage : initial.screenshot;
        }
      }
    } else if (currentHint.galleryTap) {
      await ops.tap(...currentHint.galleryTap);
      await ops.wait(currentHint.hasHeroToast ? 2_200 : 900);
    } else if (currentHint.hasHeroToast) {
      await ops.wait(2_200);
    } else {
      break;
    }

    const refreshed = await ops.readScreen();
    if (!refreshed) {
      return currentHint.hasHeroModal && !initial.heroHint?.hasHeroModal
        ? initial.screenshot
        : await ops.capture();
    }
    currentImage = refreshed.image;
    currentHint = await inspect(refreshed.image, refreshed.lines, refreshed.size);
    if (!currentHint.hasHeroModal && !currentHint.hasHeroToast && !currentHint.galleryTap) {
      return currentImage;
    }
  }

  if (currentHint.hasHeroModal && !initial.heroHint?.hasHeroModal) {
    return initial.screenshot;
  }
  return currentImage;
}
