import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

export function hammingDistanceHex64(a: string, b: string): number {
  if (!/^[\da-f]{16}$/i.test(a) || !/^[\da-f]{16}$/i.test(b)) return 64;
  let distance = 0;
  for (let i = 0; i < 16; i += 1) {
    let value = Number.parseInt(a[i], 16) ^ Number.parseInt(b[i], 16);
    while (value) { distance += value & 1; value >>>= 1; }
  }
  return distance;
}

export async function computeImageDHash(input: string | Buffer): Promise<string> {
  const { data } = await sharp(input).resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  let hash = '';
  let nibble = 0;
  let bits = 0;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      nibble = (nibble << 1) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1 : 0);
      bits += 1;
      if (bits === 4) { hash += nibble.toString(16); nibble = 0; bits = 0; }
    }
  }
  return hash;
}

export async function prepareSourcingImage(sourcePath: string, outputDir: string, key: string): Promise<{
  uploadPath: string; dhash: string; cropped: boolean; bytes: number;
}> {
  try {
    let pipeline = sharp(sourcePath);
    const { width, height } = await pipeline.metadata();
    let cropped = false;
    if (width && height && height / width > 1.5) {
      const top = Math.round(height * 0.045);
      pipeline = pipeline.extract({ left: 0, top, width, height: Math.max(1, Math.min(height - top, Math.round(height * 0.57))) });
      cropped = true;
    }
    const buffer = await pipeline.resize({ width: 800, withoutEnlargement: true })
      .jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    const safeKey = key.replace(/[^a-z\d_-]/gi, '_') || 'image';
    await fs.mkdir(outputDir, { recursive: true });
    const uploadPath = path.join(outputDir, `${safeKey}.jpg`);
    await fs.writeFile(uploadPath, buffer);
    return { uploadPath, dhash: await computeImageDHash(buffer), cropped, bytes: buffer.length };
  } catch {
    return { uploadPath: sourcePath, dhash: '', cropped: false, bytes: 0 };
  }
}
