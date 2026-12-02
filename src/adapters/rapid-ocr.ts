import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface OcrLine {
  text: string;
  score: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface OcrSession {
  read(image: Buffer): Promise<OcrLine[]>;
  close(): void;
}

export interface RapidOcrOptions {
  coldTimeoutMs?: number;
  warmTimeoutMs?: number;
}

const DEFAULT_COLD_TIMEOUT_MS = 30_000;
const DEFAULT_WARM_TIMEOUT_MS = 20_000;
const MAX_STDERR_CHARS = 600;

// A discovery run reads screenshots serially and can reuse the warmed CPU models.
export function openRapidOcr(python: string, options: RapidOcrOptions = {}): OcrSession {
  const coldTimeoutMs = options.coldTimeoutMs ?? DEFAULT_COLD_TIMEOUT_MS;
  const warmTimeoutMs = options.warmTimeoutMs ?? DEFAULT_WARM_TIMEOUT_MS;
  const script = fileURLToPath(new URL('../../scripts/ocr/worker.py', import.meta.url));
  const child = spawn(python, ['-B', '-u', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  let warmed = false;
  let stderrTail = '';
  let pending: ((error?: Error, lines?: OcrLine[]) => void) | undefined;

  const withStderr = (message: string) => {
    const detail = stderrTail.trim();
    return detail ? `${message}（${detail}）` : message;
  };

  child.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
  });

  const close = () => {
    if (closed) return;
    closed = true;
    pending?.(new Error(withStderr('RapidOCR 进程已停止')));
    lines.close();
    child.stdin.destroy();
    child.stderr?.destroy();
    child.kill();
  };
  child.on('error', close);
  child.on('exit', close);
  child.stdin.on('error', close);
  lines.on('line', line => {
    if (!pending) return;
    try {
      const result = JSON.parse(line);
      if (!Array.isArray(result.lines)) throw new Error('RapidOCR 未能识别截图');
      warmed = true;
      pending(undefined, result.lines);
    } catch {
      pending(new Error(withStderr('RapidOCR 未返回有效识别结果')));
    }
  });
  return {
    read(image) {
      if (closed || pending) return Promise.reject(new Error('RapidOCR 当前不可用'));
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending?.(new Error(withStderr('RapidOCR 识别超时')));
          close();
        }, warmed ? warmTimeoutMs : coldTimeoutMs);
        pending = (error, result) => {
          clearTimeout(timeout);
          pending = undefined;
          if (error) reject(error);
          else resolve(result!);
        };
        child.stdin.write(image.toString('base64') + '\n');
      });
    },
    close,
  };
}
