import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import { computeImageDHash, hammingDistanceHex64, prepareSourcingImage } from '../../src/adapters/sourcing-image-prep.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function tempDir() { const dir = await mkdtemp(path.join(os.tmpdir(), 'sourcing-image-')); dirs.push(dir); return dir; }

it('hero-crops tall screenshots and writes a bounded JPEG with a 64-bit dHash', async () => {
  const dir = await tempDir();
  const source = path.join(dir, 'tall.png');
  await sharp({ create: { width: 1440, height: 3200, channels: 3, background: { r: 130, g: 40, b: 210 } } }).png().toFile(source);
  const result = await prepareSourcingImage(source, path.join(dir, 'out'), 'item/1');
  const meta = await sharp(result.uploadPath).metadata();
  expect(result.cropped).toBe(true);
  expect(meta.format).toBe('jpeg');
  expect(meta.width).toBeLessThanOrEqual(800);
  expect(result.dhash).toMatch(/^[\da-f]{16}$/);
  expect(result.bytes).toBeGreaterThan(0);
});

it('preserves square images and compares image hashes within a small visual distance', async () => {
  const dir = await tempDir();
  const source = path.join(dir, 'square.png');
  const png = await sharp({ create: { width: 500, height: 500, channels: 3, background: { r: 20, g: 120, b: 230 } } }).png().toBuffer();
  await sharp(png).toFile(source);
  const result = await prepareSourcingImage(source, path.join(dir, 'out'), 'square');
  expect(result.cropped).toBe(false);
  const gradient = Buffer.alloc(9 * 8 * 3);
  const reverse = Buffer.alloc(9 * 8 * 3);
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 9; x += 1) {
    const value = x * 28;
    gradient.fill(value, (y * 9 + x) * 3, (y * 9 + x + 1) * 3);
    reverse.fill(255 - value, (y * 9 + x) * 3, (y * 9 + x + 1) * 3);
  }
  const same = await computeImageDHash(await sharp(gradient, { raw: { width: 9, height: 8, channels: 3 } }).png().toBuffer());
  const reencoded = await sharp(gradient, { raw: { width: 9, height: 8, channels: 3 } }).jpeg({ quality: 65 }).toBuffer();
  expect(hammingDistanceHex64(same, await computeImageDHash(reencoded))).toBeLessThanOrEqual(4);
  const contrast = await sharp(reverse, { raw: { width: 9, height: 8, channels: 3 } }).png().toBuffer();
  expect(hammingDistanceHex64(same, await computeImageDHash(contrast))).toBeGreaterThan(20);
});

it('returns invalid hash distance for malformed values and gracefully falls back for missing files', async () => {
  expect(hammingDistanceHex64('bad', '0000000000000000')).toBe(64);
  const result = await prepareSourcingImage('/definitely/missing/item.png', '/tmp/no-image-prep', 'item');
  expect(result).toEqual({ uploadPath: '/definitely/missing/item.png', dhash: '', cropped: false, bytes: 0 });
});
