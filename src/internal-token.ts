import { createHash, timingSafeEqual } from 'node:crypto';

// SHA-256 of the previously committed example value.
const oldExample = '3563320b53fc3416aef4e491e28c19bdec06ac7f8f8f615e0dafac1a6b5d3a05';

export function requireInternalToken(token = process.env.INTERNAL_API_TOKEN): string {
  if (!token?.trim() || createHash('sha256').update(token.trim()).digest('hex') === oldExample) {
    throw new Error('请为 INTERNAL_API_TOKEN 生成独立的随机值');
  }
  return token;
}

export function matchesInternalToken(expected: Buffer, value: string | undefined): boolean {
  const supplied = Buffer.from(value ?? '');
  return expected.length > 0 && supplied.length === expected.length && timingSafeEqual(expected, supplied);
}
