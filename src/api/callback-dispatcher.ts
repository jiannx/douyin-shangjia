import type { TaskStore } from '../store/task-store.js';

export interface CallbackDispatcherOptions {
  token?: string;
  maxAttempts?: number;
  baseDelaySec?: number;
  timeoutMs?: number;
  pollMs?: number;
  send?: (url: string, body: string, headers: Record<string, string>) => Promise<void>;
}

export function createCallbackDispatcher(store: TaskStore, options: CallbackDispatcherOptions = {}) {
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelaySec = options.baseDelaySec ?? 2;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 2_000;

  const send =
    options.send ??
    (async (url: string, body: string, headers: Record<string, string>) => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Callback HTTP ${response.status}`);
      }
    });

  let flushing = false;

  async function flush(nowSec = Math.floor(Date.now() / 1000)): Promise<number> {
    if (flushing) return 0;
    flushing = true;
    let delivered = 0;
    try {
      const due = store.listDueCallbacks(20, nowSec);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.token ? { 'X-Worker-Token': options.token } : {}),
      };
      for (const item of due) {
        try {
          await send(item.callback_url, item.payload_json, headers);
          store.deleteCallback(item.id);
          delivered += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const nextAttempts = item.attempts + 1;
          if (nextAttempts >= maxAttempts) {
            console.error(
              `[CallbackDispatcher] 回调达到最大重试次数(${maxAttempts})，已放弃 id=${item.id} job=${item.job_id} module=${item.module_name}: ${message}`,
            );
            store.deleteCallback(item.id);
          } else {
            const delaySec = baseDelaySec * 2 ** (nextAttempts - 1);
            store.markCallbackRetry(item.id, nextAttempts, nowSec + delaySec, message);
          }
        }
      }
      return delivered;
    } finally {
      flushing = false;
    }
  }

  function start(): () => void {
    const timer = setInterval(() => {
      void flush().catch(error => console.error('[CallbackDispatcher]', error));
    }, pollMs);
    timer.unref();
    void flush().catch(error => console.error('[CallbackDispatcher]', error));
    return () => clearInterval(timer);
  }

  return { flush, start };
}
