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
  readonly closed?: boolean;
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

  const drainStderr = () => {
    let chunk: Buffer | string | null;
    while ((chunk = child.stderr?.read?.() ?? null) !== null) {
      stderrTail = (stderrTail + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-MAX_STDERR_CHARS);
    }
  };

  const withStderr = (message: string, cause?: unknown) => {
    drainStderr();
    const parts: string[] = [];
    if (cause instanceof Error) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        parts.push(`未找到 Python 解释器 ${python}，请检查 DOUYIN_OCR_PYTHON 或安装 data/ocr-venv`);
      } else if (cause.message) {
        parts.push(cause.message);
      }
    }
    const detail = stderrTail.trim();
    if (detail) parts.push(detail);
    return parts.length ? `${message}（${parts.join('；')}）` : message;
  };

  child.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
  });

  const close = (cause?: unknown) => {
    if (closed) return;
    closed = true;
    pending?.(new Error(withStderr('RapidOCR 进程已停止', cause)));
    lines.close();
    child.stdin.destroy();
    child.stderr?.destroy();
    child.stdout.destroy();
    child.kill('SIGKILL');
  };
  child.on('error', error => close(error));
  child.on('exit', () => close());
  child.stdin.on('error', error => close(error));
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
    get closed() { return closed; },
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

interface QueuedRead {
  image: Buffer;
  resolve: (lines: OcrLine[]) => void;
  reject: (error: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export class OcrPool implements OcrSession {
  private session?: OcrSession;
  private stopped = false;
  private running = false;
  private readonly queue: QueuedRead[] = [];

  constructor(private readonly open: () => OcrSession, private readonly maxWaitMs = 30_000) {}

  read(image: Buffer): Promise<OcrLine[]> {
    if (this.stopped) return Promise.reject(new Error('RapidOCR 进程已停止'));
    return new Promise((resolve, reject) => {
      const job: QueuedRead = {
        image, resolve, reject,
        timeout: setTimeout(() => {
          this.queue.splice(this.queue.indexOf(job), 1);
          reject(new Error('RapidOCR 等待识别超时'));
        }, this.maxWaitMs),
      };
      this.queue.push(job);
      void this.next();
    });
  }

  private async next(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    clearTimeout(job.timeout);
    this.running = true;
    try {
      if (!this.session || this.session.closed) this.session = this.open();
      job.resolve(await this.session.read(job.image));
    } catch (error) {
      this.closeSession();
      job.reject(error);
    } finally {
      this.running = false;
      void this.next();
    }
  }

  private closeSession(): void {
    this.session?.close();
    this.session = undefined;
  }

  close(): void {
    this.stopped = true;
    for (const job of this.queue.splice(0)) {
      clearTimeout(job.timeout);
      job.reject(new Error('RapidOCR 进程已停止'));
    }
    this.closeSession();
  }
}
