import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PddPriceCandidate } from '../domain/floor-price.js';
import type { Alibaba1688ShopCandidate } from '../domain/sourcing-1688.js';

type ItemEvidenceData =
  | { kind: 'pdd'; candidates: PddPriceCandidate[] }
  | { kind: '1688'; candidates: Alibaba1688ShopCandidate[]; selectedOfferId?: string };

export type ItemEvidenceKind = ItemEvidenceData['kind'];
export type ItemEvidence = ItemEvidenceData & {
  acceptance?: boolean;
  images: { file: string; label: string }[];
};

const safeId = /^[a-z\d_-]{1,120}$/i;
const safeImage = /^[a-z\d_-]+\.(?:png|jpe?g)$/i;

function evidencePath(root: string, jobId: string, itemId: string, kind: ItemEvidenceKind): string {
  if (!safeId.test(jobId) || !safeId.test(itemId)) throw new Error('Invalid item evidence ID');
  return path.join(root, jobId, `${kind}_${itemId}.json`);
}

export async function writeItemEvidence(root: string, jobId: string, itemId: string,
  data: ItemEvidenceData & { acceptance?: boolean },
  screenshots: readonly { image: Buffer; label: string; ext?: 'png' | 'jpg' }[],
): Promise<void> {
  const manifest = evidencePath(root, jobId, itemId, data.kind);
  const directory = path.dirname(manifest);
  const revision = randomUUID();
  await mkdir(directory, { recursive: true });
  if (await realpath(directory) !== path.join(await realpath(root), jobId)) throw new Error('Invalid item evidence directory');
  const previous = await readItemEvidence(root, jobId, itemId, data.kind);
  const images = screenshots.map(({ label, ext = 'png' }, index) => ({ label, file: `${data.kind}_${itemId}_${revision}_${index}.${ext}` }));
  const temporary = manifest + '.' + revision;
  try {
    for (const [index, screenshot] of screenshots.entries()) {
      await writeFile(path.join(directory, images[index].file), screenshot.image);
    }
    await writeFile(temporary, JSON.stringify({ ...data, images }, null, 2));
    await rename(temporary, manifest);
  } catch (error) {
    await Promise.allSettled([rm(temporary, { force: true }), ...images.map(({ file }) => rm(path.join(directory, file), { force: true }))]);
    throw error;
  }
  // The manifest takes effect only after all of its screenshots are available.
  await Promise.allSettled((previous?.images ?? []).map(({ file }) => rm(path.join(directory, file), { force: true })));
}

export async function readItemEvidence(root: string, jobId: string, itemId: string,
  kind: ItemEvidenceKind,
): Promise<ItemEvidence | null> {
  try {
    const manifest = evidencePath(root, jobId, itemId, kind);
    const actual = await realpath(manifest);
    if (actual !== path.join(await realpath(root), jobId, path.basename(manifest))) return null;
    const value = JSON.parse(await readFile(actual, 'utf8')) as ItemEvidence;
    if (!value || value.kind !== kind || !Array.isArray(value.candidates) || !Array.isArray(value.images)) return null;
    const prefix = `${kind}_${itemId}_`;
    return { ...value, images: value.images.filter(image => image && typeof image.label === 'string' &&
      typeof image.file === 'string' && image.file.startsWith(prefix) && safeImage.test(image.file)) };
  } catch {
    return null;
  }
}
