import type { StageName } from '../types.js';
import { isLoopbackCdpUrl, normalizeCdpUrl } from './target-shops.js';

export type StageDevice = 'android' | 'chrome';

function normalizeResourceCdp(raw?: string | null): string {
  const value = raw?.trim() || 'http://127.0.0.1:9222';
  if (isLoopbackCdpUrl(value)) return normalizeCdpUrl(value);
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return value;
  }
}

export function sourcingResourceKey(defaultChromeCdpUrl?: string | null): string {
  return `chrome:cdp:${normalizeResourceCdp(defaultChromeCdpUrl ?? process.env.CHROME_CDP_URL)}`;
}

/**
 * Returns the concrete execution lock key (separating per-shop Chrome CDP instances from 1688).
 */
export function stageResourceKey(
  module: StageName,
  options: { shopCdpUrl?: string | null; defaultChromeCdpUrl?: string | null } = {},
): string | null {
  switch (module) {
    case 'M1_Discover':
    case 'M2_PriceCheck':
      return 'android';
    case 'M3_Sourcing':
      return sourcingResourceKey(options.defaultChromeCdpUrl);
    case 'M5a_Draft':
    case 'M5b_Publish':
      return `chrome:cdp:${normalizeResourceCdp(options.shopCdpUrl ?? options.defaultChromeCdpUrl ?? process.env.CHROME_CDP_URL)}`;
    case 'M4_Enrich':
      return null;
  }
}

/**
 * Returns the physical device or browser session required by a pipeline stage.
 */
export function stageDevice(module: StageName): StageDevice | null {
  switch (module) {
    case 'M1_Discover':
    case 'M2_PriceCheck':
      return 'android';
    case 'M3_Sourcing':
    case 'M5a_Draft':
    case 'M5b_Publish':
      return 'chrome';
    case 'M4_Enrich':
      return null;
  }
}

/**
 * Returns the localized label for a stage execution device.
 */
export function stageDeviceLabel(device: StageDevice): string {
  return device === 'android' ? 'Android 真机' : 'Chrome 浏览器';
}
