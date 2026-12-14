import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isLoopbackCdpUrl, type TargetShopConfig } from '../domain/target-shops.js';

export interface ManagedShopChrome {
  shopId: string;
  cdpUrl: string;
  profileDir: string;
  exited: Promise<number>;
  stop: () => void;
}

export interface ShopChromeManagerOptions {
  chromeBin?: string;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  probeCdp?: (cdpUrl: string) => Promise<boolean>;
  spawnChrome?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}

async function defaultProbeCdp(cdpUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) return false;
    const body = await response.json() as { webSocketDebuggerUrl?: unknown };
    return typeof body?.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl.length > 0;
  } catch {
    return false;
  }
}

function defaultChromeBin(env: NodeJS.ProcessEnv): string {
  return env.CHROME_BIN?.trim() || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');
}

function buildChromeArgs(profileDir: string, port: string): string[] {
  return [
    `--user-data-dir=${path.resolve(profileDir)}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    'about:blank',
  ];
}

export class ShopChromeManager {
  private readonly processes = new Map<string, ManagedShopChrome>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly chromeBin: string;
  private readonly startupTimeoutMs: number;
  private readonly probeCdp: (cdpUrl: string) => Promise<boolean>;
  private readonly spawnChrome: (bin: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;

  constructor(options: ShopChromeManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.chromeBin = options.chromeBin ?? defaultChromeBin(this.env);
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.probeCdp = options.probeCdp ?? defaultProbeCdp;
    this.spawnChrome = options.spawnChrome ?? ((bin, args, env) =>
      spawn(bin, args, { env, stdio: 'ignore', detached: process.platform !== 'win32' }));
  }

  isManagedRunning(shopId: string): boolean {
    return this.processes.has(shopId);
  }

  async ensureShopChromeRunning(
    shop: TargetShopConfig,
    options: { expectFreshPort?: boolean } = {},
  ): Promise<void> {
    if (!isLoopbackCdpUrl(shop.chrome_cdp_url)) {
      throw new Error(`店铺 ${shop.display_name} 的 CDP 地址无效：${shop.chrome_cdp_url}`);
    }
    const pending = this.starting.get(shop.id);
    if (pending) return pending;

    const task = this.ensureInternal(shop, options).finally(() => {
      if (this.starting.get(shop.id) === task) this.starting.delete(shop.id);
    });
    this.starting.set(shop.id, task);
    return task;
  }

  private async ensureInternal(
    shop: TargetShopConfig,
    options: { expectFreshPort?: boolean },
  ): Promise<void> {
    const alreadyReachable = await this.probeCdp(shop.chrome_cdp_url);
    if (alreadyReachable) {
      if (options.expectFreshPort) {
        throw new Error(`端口 ${shop.chrome_cdp_url} 已被其他浏览器实例占用，请重试分配端口`);
      }
      return;
    }

    const existing = this.processes.get(shop.id);
    if (existing) {
      existing.stop();
      await existing.exited.catch(() => undefined);
      this.processes.delete(shop.id);
    }

    const port = new URL(shop.chrome_cdp_url).port;
    const profileDir = path.resolve(shop.chrome_profile_dir);
    await fs.promises.mkdir(profileDir, { recursive: true });

    const proc = this.spawnChrome(this.chromeBin, buildChromeArgs(profileDir, port), this.env);
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const sendSignal = (signal: NodeJS.Signals) => {
      if (!proc.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-proc.pid, signal);
        else proc.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    const stop = () => {
      if (settled) return;
      sendSignal('SIGTERM');
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          if (!settled) sendSignal('SIGKILL');
        }, 3_000);
        forceKillTimer.unref();
      }
    };
    const exited = new Promise<number>((resolve, reject) => {
      proc.once('error', error => {
        settled = true;
        clearTimeout(forceKillTimer);
        this.processes.delete(shop.id);
        reject(error);
      });
      proc.once('close', code => {
        settled = true;
        clearTimeout(forceKillTimer);
        this.processes.delete(shop.id);
        resolve(code ?? 0);
      });
    });
    void exited.catch(() => undefined);

    const managed: ManagedShopChrome = {
      shopId: shop.id,
      cdpUrl: shop.chrome_cdp_url,
      profileDir,
      exited,
      stop,
    };
    this.processes.set(shop.id, managed);

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (settled) {
        const code = await exited.catch(err => {
          throw new Error(`启动店铺 Chrome 失败：${err instanceof Error ? err.message : String(err)}`);
        });
        throw new Error(`店铺 ${shop.display_name} 的 Chrome 在就绪前退出（退出码 ${code}）`);
      }
      if (await this.probeCdp(shop.chrome_cdp_url)) return;
      await delay(300);
    }

    stop();
    await exited.catch(() => undefined);
    throw new Error(`店铺 ${shop.display_name} 的 Chrome 启动超时（${shop.chrome_cdp_url}）`);
  }

  async stopAndCleanupPendingShop(shop: TargetShopConfig): Promise<void> {
    if (shop.status !== 'pending') {
      throw new Error('仅允许清理尚未完成绑定的临时店铺 Chrome 目录');
    }
    const managed = this.processes.get(shop.id);
    if (managed) {
      managed.stop();
      await managed.exited.catch(() => undefined);
      this.processes.delete(shop.id);
    }
    if (await this.probeCdp(shop.chrome_cdp_url)) {
      throw new Error(`临时店铺端口 ${shop.chrome_cdp_url} 仍有外部 Chrome 运行，未自动清理目录`);
    }
    const resolved = path.resolve(shop.chrome_profile_dir);
    if (path.basename(path.dirname(resolved)) === 'chrome-shops') {
      await fs.promises.rm(resolved, { recursive: true, force: true });
    }
  }

  async stopAll(): Promise<void> {
    const entries = [...this.processes.values()];
    for (const entry of entries) entry.stop();
    await Promise.allSettled(entries.map(entry => entry.exited));
    this.processes.clear();
  }
}
