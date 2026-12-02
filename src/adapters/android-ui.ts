import { DOMParser, type Element } from '@xmldom/xmldom';

export interface ScreenBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function androidBounds(node: Element): ScreenBounds | undefined {
  const coords = node.getAttribute('bounds')?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  if (!coords) return;
  const [, left, top, right, bottom] = coords.map(Number);
  if (right > left && bottom > top) return { left, top, width: right - left, height: bottom - top };
}

export function readAndroidNodes(output: string, packageName: string): Element[] {
  const begin = output.indexOf('<?xml');
  const end = output.indexOf('</hierarchy>', begin);
  if (begin < 0 || end < 0) return [];
  try {
    const tree = new DOMParser({ onError: () => { throw new Error('Invalid Android UI tree'); } })
      .parseFromString(output.slice(begin, end + '</hierarchy>'.length), 'text/xml');
    return Array.from(tree.getElementsByTagName('node'))
      .filter(node => node.getAttribute('package') === packageName && androidBounds(node));
  } catch {
    return [];
  }
}
