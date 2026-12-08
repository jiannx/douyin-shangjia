import type { StageName } from '../types.js';

export type StageDevice = 'android' | 'chrome';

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
