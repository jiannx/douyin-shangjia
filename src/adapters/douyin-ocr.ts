import sharp from 'sharp';
import type { OcrLine } from './rapid-ocr.js';

type Point = [number, number];
type Size = { width: number; height: number };
type ScreenLine = OcrLine & { x: number; y: number };
export type OcrCard = { title: string; price: number; salesCount: number; tap: Point };

const number = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)';
const pricePattern = new RegExp(`¥\\s*(${number}(?:\\.\\d{1,2})?)(?![\\d.,])`);
const salesPattern = new RegExp(`已售\\s*(${number}(?:\\.\\d+)?)(?![\\d.,])\\s*(万|千)?`);
const promotion = /新人减|好评率|运费险|隔日达|惊喜补贴|已享受|立减|入会再减|已减平台券|专享价|官方认证|回头客|信用卡|^(旗舰|品牌)$/;
const conditionalPrice = /新人|新客|首单|首购|首次|会员|入会|专享|券后|优惠券|平台券|券减|立减|定金|订金|运费|分期|抵扣|试用/;
const badgePrefix = /^(?:抖音旗舰\s*|官方旗舰\s*|品牌旗舰\s*|百亿补贴\s*|超值购\s*|直播同款\s*|旗舰\s*|品牌\s*|惊喜补贴\s*)/;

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

function locateSubstring(line: OcrLine, keyword: string): Point {
  const index = line.text.indexOf(keyword);
  if (index < 0 || !line.text.length) return center(line);
  const x = line.left + (line.right - line.left) * ((index + keyword.length / 2) / line.text.length);
  return [x, (line.top + line.bottom) / 2];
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
  const galleryLine = data.find(line =>
    line.x > .45 && line.y > .30 && line.y < sold.y &&
    /图集/.test(line.text) && !/图集\s*\d+\s*\/\s*\d+/.test(line.text),
  );
  return {
    title: title.text.replace(badgePrefix, '') + (continuation?.text ?? ''),
    price,
    salesCount: parseSales(sold.text)!,
    hasGalleryTab: Boolean(galleryLine),
    ...(galleryLine && { galleryTap: locateSubstring(galleryLine, '图集') }),
  };
}

export function readDouyinHeroCrop(lines: OcrLine[], size: Size): {
  left: number; top: number; width: number; height: number;
} | undefined {
  if (size.width < 200 || size.height <= 0) return;
  const data = screenLines(lines, size);
  const sold = data.filter(line => line.y > .40 && line.y < .87 && parseSales(line.text) !== undefined)[0];
  const price = data.find(line => line.x < .5 && line.y > .35 && line.y <= (sold ? sold.y + .025 : .85) &&
    pricePattern.test(line.text));
  const lowerAnchorTop = price?.top ?? sold?.top;
  if (lowerAnchorTop === undefined) return;

  const statusBottom = data.reduce((max, line) =>
    line.bottom < size.height * .055 ? Math.max(max, line.bottom) : max, 0);
  const top = Math.max(Math.round(size.height * .042), Math.ceil(statusBottom + size.height * .004));

  const overlays = filterValidLines(lines, size, .60).filter(line =>
    line.top >= size.height * .30 &&
    line.bottom <= lowerAnchorTop &&
    line.top < lowerAnchorTop &&
    (line.top >= lowerAnchorTop - size.height * .09 || /图集|视频|评价|找同款|直播同款|运费|尺码/.test(line.text)),
  );
  const bottom = overlays.length
    ? Math.floor(Math.min(...overlays.map(line => line.top)) - size.height * .005)
    : Math.floor(lowerAnchorTop - size.height * .055);

  const cropHeight = bottom - top;
  if (
    cropHeight < Math.max(200, Math.round(size.width * .55)) ||
    cropHeight > Math.round(size.height * .65) ||
    top < 0 ||
    top + cropHeight > size.height
  ) {
    return;
  }
  return { left: 0, top, width: size.width, height: cropHeight };
}
