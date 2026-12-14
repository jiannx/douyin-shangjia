import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { resolveDoudianConfig, type DoudianConfig } from './erp-config.js';
import type { PublishPolicy } from './publish-policy.js';

export type TargetShopStatus = 'active' | 'pending';

export interface TargetShopConfig {
  id: string;
  display_name: string;
  erp: 'doudian';
  erp_shop_name: string;
  erp_shop_id?: string;
  erp_shop_id_attribute?: string;
  cjdz_shop_id?: string;
  cjdz_shop_name?: string;
  chrome_cdp_url: string;
  chrome_profile_dir: string;
  status: TargetShopStatus;
  enabled: boolean;
  allow_publish: boolean;
  allow_auto: boolean;
  legacy_aliases?: string[];
  created_at: string;
  updated_at: string;
}

export interface SyncedShopIdentity {
  erp_shop_name: string;
  erp_shop_id?: string;
  cjdz_shop_id?: string;
  cjdz_shop_name?: string;
}

export interface TargetShopStoreOptions {
  configPath?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  envFallback?: boolean;
}

interface StoredTargetShopsFile {
  version: 1;
  shops: TargetShopConfig[];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function normalizeCdpUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const lowerHost = parsed.hostname.toLowerCase();
  const host = lowerHost === 'localhost' ? '127.0.0.1' : lowerHost;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return `${parsed.protocol}//${host}:${port}`;
}

export function isLoopbackCdpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
    return parsed.pathname === '/' || parsed.pathname === '';
  } catch {
    return false;
  }
}

function defaultCdpUrlFromEnv(env: NodeJS.ProcessEnv): string {
  const raw = env.CHROME_CDP_URL?.trim();
  if (raw) return raw;
  return 'http://127.0.0.1:9222';
}

function portFromUrl(raw: string): number {
  const parsed = new URL(raw.trim());
  return Number(parsed.port || 9222);
}

async function isTcpPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

function validateStoredShop(raw: unknown, index: number): TargetShopConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`shops.json 第 ${index + 1} 项必须是对象`);
  }
  const rec = raw as Record<string, unknown>;
  const str = (key: string, required = true): string => {
    const val = rec[key];
    if (typeof val !== 'string') {
      if (!required && val === undefined) return '';
      throw new Error(`shops.json 第 ${index + 1} 项字段 ${key} 无效`);
    }
    const trimmed = val.trim();
    if (required && !trimmed) {
      throw new Error(`shops.json 第 ${index + 1} 项字段 ${key} 不能为空`);
    }
    return trimmed;
  };
  const bool = (key: string): boolean => {
    if (typeof rec[key] !== 'boolean') {
      throw new Error(`shops.json 第 ${index + 1} 项字段 ${key} 必须是布尔值`);
    }
    return rec[key] as boolean;
  };

  const id = str('id');
  const displayName = str('display_name');
  const erp = str('erp');
  if (erp !== 'doudian') {
    throw new Error(`shops.json 店铺 ${id} 的 erp 必须为 doudian`);
  }
  const status = str('status');
  if (status !== 'active' && status !== 'pending') {
    throw new Error(`shops.json 店铺 ${id} 的 status 无效`);
  }
  const erpShopName = str('erp_shop_name', status === 'active');
  const cdpUrl = str('chrome_cdp_url');
  if (!isLoopbackCdpUrl(cdpUrl)) {
    throw new Error(`shops.json 店铺 ${id} 的 chrome_cdp_url 必须是本机回环地址与有效端口`);
  }
  const profileDir = str('chrome_profile_dir');

  let legacyAliases: string[] | undefined;
  if (rec.legacy_aliases !== undefined) {
    if (!Array.isArray(rec.legacy_aliases) || !rec.legacy_aliases.every(v => typeof v === 'string' && v.trim())) {
      throw new Error(`shops.json 店铺 ${id} 的 legacy_aliases 无效`);
    }
    legacyAliases = [...new Set(rec.legacy_aliases.map(v => v.trim()))];
  }

  return {
    id,
    display_name: displayName,
    erp: 'doudian',
    erp_shop_name: erpShopName,
    ...(typeof rec.erp_shop_id === 'string' && rec.erp_shop_id.trim() ? { erp_shop_id: rec.erp_shop_id.trim() } : {}),
    ...(typeof rec.erp_shop_id_attribute === 'string' && rec.erp_shop_id_attribute.trim()
      ? { erp_shop_id_attribute: rec.erp_shop_id_attribute.trim() }
      : {}),
    ...(typeof rec.cjdz_shop_id === 'string' && rec.cjdz_shop_id.trim() ? { cjdz_shop_id: rec.cjdz_shop_id.trim() } : {}),
    ...(typeof rec.cjdz_shop_name === 'string' && rec.cjdz_shop_name.trim() ? { cjdz_shop_name: rec.cjdz_shop_name.trim() } : {}),
    chrome_cdp_url: normalizeCdpUrl(cdpUrl),
    chrome_profile_dir: profileDir,
    status,
    enabled: bool('enabled'),
    allow_publish: bool('allow_publish'),
    allow_auto: bool('allow_auto'),
    ...(legacyAliases ? { legacy_aliases: legacyAliases } : {}),
    created_at: str('created_at'),
    updated_at: str('updated_at'),
  };
}

function validateShopListIntegrity(shops: readonly TargetShopConfig[]): void {
  const ids = new Set<string>();
  const cdpUrls = new Set<string>();
  const profileDirs = new Set<string>();
  const erpNames = new Set<string>();
  const cjdzIds = new Set<string>();

  for (const shop of shops) {
    if (ids.has(shop.id)) throw new Error(`shops.json 存在重复店铺 ID: ${shop.id}`);
    ids.add(shop.id);

    const cdpKey = normalizeCdpUrl(shop.chrome_cdp_url);
    if (cdpUrls.has(cdpKey)) throw new Error(`shops.json 存在重复 Chrome CDP 地址: ${cdpKey}`);
    cdpUrls.add(cdpKey);

    const dirKey = path.resolve(shop.chrome_profile_dir);
    if (profileDirs.has(dirKey)) throw new Error(`shops.json 存在重复 Chrome Profile 目录: ${shop.chrome_profile_dir}`);
    profileDirs.add(dirKey);

    if (shop.status === 'active') {
      if (erpNames.has(shop.erp_shop_name)) {
        throw new Error(`shops.json 存在重复的抖店店铺名称: ${shop.erp_shop_name}`);
      }
      erpNames.add(shop.erp_shop_name);
      if (shop.cjdz_shop_id) {
        if (cjdzIds.has(shop.cjdz_shop_id)) {
          throw new Error(`shops.json 存在重复的店长搬家店铺 ID: ${shop.cjdz_shop_id}`);
        }
        cjdzIds.add(shop.cjdz_shop_id);
      }
    }
  }
}

export function buildLegacyVirtualShop(
  env: NodeJS.ProcessEnv = process.env,
  dataDir = path.dirname(path.resolve(env.DB_PATH ?? './data/shangjia.db')),
): TargetShopConfig | null {
  const config = resolveDoudianConfig(env);
  if (!config.targetShopId || !config.targetShopName) return null;
  const rawId = env.DOUDIAN_TARGET_SHOP_ID?.trim();
  const rawName = env.DOUDIAN_TARGET_SHOP_NAME?.trim();
  const cdpUrl = defaultCdpUrlFromEnv(env);
  const aliases = [...new Set([config.targetShopId, config.targetShopName, rawId, rawName].filter((v): v is string => Boolean(v)))];
  const now = new Date(0).toISOString();
  return {
    id: config.targetShopId,
    display_name: config.targetShopName,
    erp: 'doudian',
    erp_shop_name: config.targetShopName,
    ...(rawId ? { erp_shop_id: rawId } : {}),
    ...(env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE?.trim()
      ? { erp_shop_id_attribute: env.DOUDIAN_TARGET_SHOP_ID_ATTRIBUTE.trim() }
      : {}),
    chrome_cdp_url: isLoopbackCdpUrl(cdpUrl) ? normalizeCdpUrl(cdpUrl) : cdpUrl,
    chrome_profile_dir: path.join(dataDir, 'chrome'),
    status: 'active',
    enabled: true,
    allow_publish: true,
    allow_auto: true,
    ...(aliases.length ? { legacy_aliases: aliases } : {}),
    created_at: now,
    updated_at: now,
  };
}

export function resolveDoudianConfigForShop(
  shop: TargetShopConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DoudianConfig {
  const base = resolveDoudianConfig(env);
  if (!shop) return base;
  const shopName = shop.erp_shop_name.trim() || undefined;
  const shopId = shop.erp_shop_id?.trim() || shopName;
  return {
    ...base,
    ...(shopId ? { targetShopId: shopId } : {}),
    ...(shopName ? { targetShopName: shopName } : {}),
  };
}

export function assertShopAllowedForEnvironment(
  shop: TargetShopConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: { verifyTestShop?: boolean; forWrite?: boolean } = {},
): void {
  if (shop.status !== 'active') {
    throw new Error(`目标店铺 ${shop.display_name || shop.id} 尚未完成扫码绑定。`);
  }
  if (options.forWrite && !shop.enabled) {
    throw new Error(`目标店铺 ${shop.display_name || shop.id} 已停用，禁止新写入操作。`);
  }
  if (!options.verifyTestShop) return;

  const allowedRaw = [
    ...(env.DOUDIAN_TEST_SHOP_IDS?.split(',') ?? []),
    env.DOUDIAN_TEST_SHOP_ID ?? '',
  ]
    .map(v => v.trim())
    .filter(Boolean);
  const allowed = new Set(allowedRaw);
  if (allowed.size === 0) {
    throw new Error('验收模式需要配置 DOUDIAN_TEST_SHOP_ID（或 DOUDIAN_TEST_SHOP_IDS）。');
  }

  // Only match verified platform identity (never internal UUID alone unless it matches platform identity).
  const platformIds = [shop.erp_shop_id, shop.erp_shop_name].filter((v): v is string => Boolean(v?.trim()));
  if (!platformIds.some(id => allowed.has(id.trim()))) {
    throw new Error(`目标店铺 ${shop.display_name}（${shop.erp_shop_name}）不在验收白名单 DOUDIAN_TEST_SHOP_ID 内。`);
  }

  let port = 0;
  try {
    port = portFromUrl(shop.chrome_cdp_url);
  } catch {
    throw new Error(`验收店铺 ${shop.display_name} 的 Chrome CDP 地址无效。`);
  }
  if (port === 9222) {
    throw new Error(`验收店铺 ${shop.display_name} 不能使用日常默认 Chrome 端口 9222。`);
  }
  const prodProfile = path.resolve(process.cwd(), 'data/chrome');
  if (path.resolve(shop.chrome_profile_dir) === prodProfile) {
    throw new Error(`验收店铺 ${shop.display_name} 不能使用日常 Chrome Profile 目录。`);
  }
}

export class TargetShopStore {
  readonly configPath: string | null;
  readonly dataDir: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly envFallback: boolean;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: TargetShopStoreOptions = {}) {
    this.env = options.env;
    this.envFallback = options.envFallback ?? true;
    const effectiveEnv = this.currentEnv();
    this.dataDir = path.resolve(
      options.dataDir ?? path.dirname(path.resolve(effectiveEnv.DB_PATH ?? './data/shangjia.db')),
    );
    if (options.configPath === '') {
      this.configPath = null;
    } else if (options.configPath) {
      this.configPath = path.resolve(options.configPath);
    } else {
      const envConfigPath = effectiveEnv.SHOPS_CONFIG_PATH?.trim();
      this.configPath = envConfigPath ? path.resolve(envConfigPath) : path.join(this.dataDir, 'shops.json');
    }
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.env ?? process.env;
  }

  hasPersistedConfig(): boolean {
    return Boolean(this.configPath && fs.existsSync(this.configPath));
  }

  private readStoredShopsSync(): TargetShopConfig[] | null {
    if (!this.configPath) return null;
    let raw: string;
    try {
      raw = fs.readFileSync(this.configPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`店铺配置文件 ${this.configPath} JSON 解析失败，请修复后重试（拒绝静默回退）。`, { cause: error });
    }
    let list: unknown[];
    if (Array.isArray(parsed)) {
      list = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as StoredTargetShopsFile).shops)) {
      const version = (parsed as StoredTargetShopsFile).version;
      if (version !== undefined && version !== 1) {
        throw new Error(`不支持的 shops.json 版本: ${String(version)}`);
      }
      list = (parsed as StoredTargetShopsFile).shops;
    } else {
      throw new Error(`店铺配置文件 ${this.configPath} 结构无效，期望 { version: 1, shops: [...] }`);
    }
    const validated = list.map((item, idx) => validateStoredShop(item, idx));
    validateShopListIntegrity(validated);
    return validated;
  }

  listShops(options: { includePending?: boolean; onlyEnabled?: boolean } = {}): TargetShopConfig[] {
    const stored = this.readStoredShopsSync();
    const env = this.currentEnv();
    const all = stored !== null
      ? stored
      : this.envFallback
        ? (() => {
            const legacy = buildLegacyVirtualShop(env, this.dataDir);
            return legacy ? [legacy] : [];
          })()
        : [];
    return all.filter(shop => {
      if (!options.includePending && shop.status !== 'active') return false;
      if (options.onlyEnabled && !shop.enabled) return false;
      return true;
    });
  }

  getShop(idOrAlias: string): TargetShopConfig | null {
    const trimmed = idOrAlias.trim();
    if (!trimmed) return null;
    const all = this.listShops({ includePending: true });
    return (
      all.find(shop => shop.id === trimmed) ??
      all.find(shop => shop.legacy_aliases?.includes(trimmed)) ??
      all.find(shop => shop.erp_shop_id === trimmed) ??
      all.find(shop => shop.erp_shop_name === trimmed) ??
      null
    );
  }

  getDefaultLegacyTargetShopId(): string | null {
    const shops = this.listShops({ includePending: false });
    if (shops.length === 1) return shops[0]!.id;
    const envShop = buildLegacyVirtualShop(this.currentEnv(), this.dataDir);
    if (!envShop) return null;
    return this.getShop(envShop.id)?.id ?? envShop.id;
  }

  canWriteToShop(
    shopId: string,
    policy: PublishPolicy | null | undefined,
    globalPublishEnabled: boolean,
  ): { ok: true; shop: TargetShopConfig } | { ok: false; reason: string } {
    const shop = this.getShop(shopId);
    if (!shop) return { ok: false, reason: `未找到目标店铺 ${shopId}` };
    if (shop.status !== 'active') return { ok: false, reason: `目标店铺 ${shop.display_name || shop.id} 尚未完成扫码绑定` };
    if (!shop.enabled) return { ok: false, reason: `目标店铺 ${shop.display_name || shop.id} 已停用` };
    if (policy === 'manual_review' || policy === 'auto') {
      if (!globalPublishEnabled) return { ok: false, reason: '当前环境未开启正式上架' };
      if (!shop.allow_publish) return { ok: false, reason: `目标店铺 ${shop.display_name} 未开启正式上架权限` };
    }
    if (policy === 'auto' && !shop.allow_auto) {
      return { ok: false, reason: `目标店铺 ${shop.display_name} 未开启自动上架权限` };
    }
    return { ok: true, shop };
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private async writeStoredShops(shops: TargetShopConfig[]): Promise<void> {
    if (!this.configPath) throw new Error('当前内存存储不支持持久化 shops.json');
    validateShopListIntegrity(shops);
    await fs.promises.mkdir(path.dirname(this.configPath), { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: StoredTargetShopsFile = { version: 1, shops };
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await fs.promises.rename(tmpPath, this.configPath);
  }

  private ensureMaterializedShopsSync(): TargetShopConfig[] {
    const stored = this.readStoredShopsSync();
    if (stored !== null) return [...stored];
    const legacy = this.envFallback ? buildLegacyVirtualShop(this.currentEnv(), this.dataDir) : null;
    if (!legacy) return [];
    const now = new Date().toISOString();
    return [{ ...legacy, created_at: now, updated_at: now }];
  }

  private async allocateFreeLoopbackPort(shops: readonly TargetShopConfig[]): Promise<number> {
    const env = this.currentEnv();
    const defaultPort = portFromUrl(defaultCdpUrlFromEnv(env));
    const workerPort = Number(env.WORKER_PORT ?? 3100);
    const isTest = env.TEST_STACK === 'true' || env.ACCEPTANCE_STACK === 'true';
    const reserved = new Set<number>([defaultPort, workerPort, ...(isTest ? [3100, 9222] : [])]);
    for (const shop of shops) {
      try {
        reserved.add(portFromUrl(shop.chrome_cdp_url));
      } catch {
        // Ignore malformed legacy URL when collecting occupied ports.
      }
    }
    let candidate = Math.max(1025, defaultPort + 1);
    for (let attempts = 0; attempts < 500; attempts += 1, candidate += 1) {
      if (candidate > 65535) break;
      if (reserved.has(candidate)) continue;
      if (await isTcpPortAvailable(candidate)) return candidate;
    }
    throw new Error('没有可用的本地 CDP 端口用于新建店铺浏览器');
  }

  createPendingShop(displayName?: string): Promise<TargetShopConfig> {
    return this.withWriteLock(async () => {
      const shops = this.ensureMaterializedShopsSync();
      const id = `shop_${randomUUID().slice(0, 8)}`;
      const port = await this.allocateFreeLoopbackPort(shops);
      const now = new Date().toISOString();
      const label = displayName?.trim() || `新店铺 ${shops.length + 1}`;
      const created: TargetShopConfig = {
        id,
        display_name: label,
        erp: 'doudian',
        erp_shop_name: '',
        chrome_cdp_url: `http://127.0.0.1:${port}`,
        chrome_profile_dir: path.join(this.dataDir, 'chrome-shops', id),
        status: 'pending',
        enabled: false,
        allow_publish: true,
        allow_auto: false,
        created_at: now,
        updated_at: now,
      };
      shops.push(created);
      await this.writeStoredShops(shops);
      return created;
    });
  }

  completeShopSync(shopId: string, synced: SyncedShopIdentity): Promise<TargetShopConfig> {
    return this.withWriteLock(async () => {
      const erpShopName = synced.erp_shop_name.trim();
      if (!erpShopName) throw new Error('未读取到抖店店铺名称');
      const cjdzShopId = synced.cjdz_shop_id?.trim() || undefined;
      const cjdzShopName = synced.cjdz_shop_name?.trim() || undefined;
      const erpShopId = synced.erp_shop_id?.trim() || undefined;

      const shops = this.ensureMaterializedShopsSync();
      const index = shops.findIndex(s => s.id === shopId);
      if (index < 0) throw new Error(`找不到店铺 ${shopId}`);
      const existing = shops[index]!;

      if (existing.status === 'active') {
        if (existing.erp_shop_name !== erpShopName) {
          throw new Error(
            `该配置已绑定店铺「${existing.erp_shop_name}」，检测到当前登录为「${erpShopName}」。禁止借重新同步更换绑定店铺，请新建店铺或切换回原店铺。`,
          );
        }
        if (existing.cjdz_shop_id && cjdzShopId && existing.cjdz_shop_id !== cjdzShopId) {
          throw new Error(
            `该配置已绑定店长搬家店铺 ID ${existing.cjdz_shop_id}，与当前检测到的 ${cjdzShopId} 不一致，禁止更换店铺。`,
          );
        }
      } else {
        const dupName = shops.find(s => s.id !== shopId && s.status === 'active' && s.erp_shop_name === erpShopName);
        if (dupName) {
          throw new Error(`抖店店铺「${erpShopName}」已绑定在「${dupName.display_name}（${dupName.id}）」，请勿重复添加。`);
        }
        if (cjdzShopId) {
          const dupCjdz = shops.find(s => s.id !== shopId && s.status === 'active' && s.cjdz_shop_id === cjdzShopId);
          if (dupCjdz) {
            throw new Error(`超级店长店铺 ID ${cjdzShopId} 已绑定在「${dupCjdz.display_name}（${dupCjdz.id}）」，请勿重复添加。`);
          }
        }
      }

      const now = new Date().toISOString();
      const updated: TargetShopConfig = {
        ...existing,
        display_name: existing.status === 'pending' && /^新店铺 \d+$/.test(existing.display_name)
          ? erpShopName
          : existing.display_name,
        erp_shop_name: erpShopName,
        ...(erpShopId ? { erp_shop_id: erpShopId } : existing.erp_shop_id ? { erp_shop_id: existing.erp_shop_id } : {}),
        ...(cjdzShopId ? { cjdz_shop_id: cjdzShopId } : existing.cjdz_shop_id ? { cjdz_shop_id: existing.cjdz_shop_id } : {}),
        ...(cjdzShopName ? { cjdz_shop_name: cjdzShopName } : existing.cjdz_shop_name ? { cjdz_shop_name: existing.cjdz_shop_name } : {}),
        status: 'active',
        enabled: existing.status === 'pending' ? true : existing.enabled,
        updated_at: now,
      };
      shops[index] = updated;
      await this.writeStoredShops(shops);
      return updated;
    });
  }

  updateShopSettings(
    shopId: string,
    patch: { display_name?: string; enabled?: boolean; allow_publish?: boolean; allow_auto?: boolean },
  ): Promise<TargetShopConfig> {
    return this.withWriteLock(async () => {
      const shops = this.ensureMaterializedShopsSync();
      const index = shops.findIndex(s => s.id === shopId);
      if (index < 0) throw new Error(`找不到店铺 ${shopId}`);
      const current = shops[index]!;
      const nextDisplayName = patch.display_name !== undefined ? patch.display_name.trim() : current.display_name;
      if (!nextDisplayName) throw new Error('店铺备注名称不能为空');
      if (current.status === 'pending' && patch.enabled === true) {
        throw new Error('尚未完成扫码同步的店铺不能启用');
      }
      const nextAllowPublish = patch.allow_publish ?? current.allow_publish;
      const nextAllowAuto = patch.allow_auto ?? current.allow_auto;
      if (nextAllowAuto && !nextAllowPublish) {
        throw new Error('开启「自动上架」前必须先开启「正式上架」权限。');
      }
      const updated: TargetShopConfig = {
        ...current,
        display_name: nextDisplayName,
        enabled: patch.enabled ?? current.enabled,
        allow_publish: nextAllowPublish,
        allow_auto: nextAllowAuto,
        updated_at: new Date().toISOString(),
      };
      shops[index] = updated;
      await this.writeStoredShops(shops);
      return updated;
    });
  }

  deletePendingShop(shopId: string): Promise<TargetShopConfig> {
    return this.withWriteLock(async () => {
      const shops = this.ensureMaterializedShopsSync();
      const index = shops.findIndex(s => s.id === shopId);
      if (index < 0) throw new Error(`找不到店铺 ${shopId}`);
      const target = shops[index]!;
      if (target.status !== 'pending') {
        throw new Error('已绑定的活跃店铺不允许删除（请使用停用功能保留历史记录）。');
      }
      shops.splice(index, 1);
      await this.writeStoredShops(shops);
      return target;
    });
  }
}
