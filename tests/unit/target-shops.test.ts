import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TargetShopStore,
  assertShopAllowedForEnvironment,
  normalizeCdpUrl,
} from '../../src/domain/target-shops.js';
import { ShopChromeManager } from '../../src/adapters/shop-chrome-manager.js';

describe('TargetShopStore and ShopChromeManager', () => {
  const dirs: string[] = [];

  function tempDir(prefix = 'target-shops-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('normalizes localhost and 127.0.0.1 CDP URLs to the same resource identity', () => {
    expect(normalizeCdpUrl('http://localhost:9222/')).toBe('http://127.0.0.1:9222');
    expect(normalizeCdpUrl('http://127.0.0.1:9222')).toBe('http://127.0.0.1:9222');
  });

  it('allocates distinct loopback ports sequentially, binds immutable shop identity, and prevents duplicate or switched shops', async () => {
    const dataDir = tempDir();
    const store = new TargetShopStore({ dataDir, env: {} as NodeJS.ProcessEnv, envFallback: false });

    const [shopA, shopB] = await Promise.all([
      store.createPendingShop('一店'),
      store.createPendingShop('二店'),
    ]);
    expect(shopA.status).toBe('pending');
    expect(shopA.enabled).toBe(false);
    expect(shopA.chrome_cdp_url).not.toBe(shopB.chrome_cdp_url);
    expect(path.basename(path.dirname(shopA.chrome_profile_dir))).toBe('chrome-shops');

    const boundA = await store.completeShopSync(shopA.id, {
      erp_shop_name: '抖店男装一店',
      cjdz_shop_id: 'cj-1',
      cjdz_shop_name: '抖店男装一店',
    });
    expect(boundA.status).toBe('active');
    expect(boundA.enabled).toBe(true);
    expect(boundA.erp_shop_name).toBe('抖店男装一店');

    // Reject duplicate platform shop name or cjdz_shop_id on another profile.
    await expect(
      store.completeShopSync(shopB.id, { erp_shop_name: '抖店男装一店', cjdz_shop_id: 'cj-other' }),
    ).rejects.toThrow('请勿重复添加');
    await expect(
      store.completeShopSync(shopB.id, { erp_shop_name: '抖店女装二店', cjdz_shop_id: 'cj-1' }),
    ).rejects.toThrow('请勿重复添加');

    // Immutable binding: once active, re-sync cannot switch to a different store.
    await expect(
      store.completeShopSync(shopA.id, { erp_shop_name: '抖店另一家店' }),
    ).rejects.toThrow('禁止借重新同步更换绑定店铺');

    // Only pending shops can be deleted; active shops must be disabled instead.
    await expect(store.deletePendingShop(shopA.id)).rejects.toThrow('停用');
    const updatedA = await store.updateShopSettings(shopA.id, {
      display_name: '主力一店',
      enabled: false,
      allow_publish: false,
      allow_auto: false,
    });
    expect(updatedA.display_name).toBe('主力一店');
    expect(updatedA.enabled).toBe(false);
    expect(store.canWriteToShop(shopA.id, 'draft_only', true).ok).toBe(false);
    await expect(store.updateShopSettings(shopA.id, {
      allow_publish: false,
      allow_auto: true,
    })).rejects.toThrow('开启「自动上架」前必须先开启「正式上架」权限');

    const deletedB = await store.deletePendingShop(shopB.id);
    expect(deletedB.id).toBe(shopB.id);
    expect(store.getShop(shopB.id)).toBeNull();
  });

  it('refuses corrupted shops.json instead of silently falling back to env defaults', () => {
    const dataDir = tempDir();
    fs.writeFileSync(path.join(dataDir, 'shops.json'), '{not-valid-json', 'utf8');
    const store = new TargetShopStore({
      dataDir,
      env: { DOUDIAN_TARGET_SHOP_NAME: '兜底店' } as NodeJS.ProcessEnv,
      envFallback: true,
    });
    expect(() => store.listShops()).toThrow('拒绝静默回退');
  });

  it('enforces acceptance whitelist and port/profile isolation in assertShopAllowedForEnvironment', () => {
    const baseShop = {
      id: 'shop_acc_1',
      display_name: '测试店 A',
      erp: 'doudian' as const,
      erp_shop_name: '测试店平台A',
      chrome_cdp_url: 'http://127.0.0.1:9225',
      chrome_profile_dir: path.join(os.tmpdir(), 'acc-chrome-a'),
      status: 'active' as const,
      enabled: true,
      allow_publish: true,
      allow_auto: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const env = { DOUDIAN_TEST_SHOP_IDS: '测试店平台A,测试店平台B' } as NodeJS.ProcessEnv;
    expect(() => assertShopAllowedForEnvironment(baseShop, env, { verifyTestShop: true, forWrite: true })).not.toThrow();

    expect(() => assertShopAllowedForEnvironment({ ...baseShop, erp_shop_name: '生产店铺' }, env, {
      verifyTestShop: true, forWrite: true,
    })).toThrow('DOUDIAN_TEST_SHOP_ID');

    expect(() => assertShopAllowedForEnvironment({ ...baseShop, chrome_cdp_url: 'http://127.0.0.1:9222' }, env, {
      verifyTestShop: true, forWrite: true,
    })).toThrow('9222');

    expect(() => assertShopAllowedForEnvironment({ ...baseShop, enabled: false }, env, {
      verifyTestShop: false, forWrite: true,
    })).toThrow('已停用');
    // Read-only verification is still allowed when disabled.
    expect(() => assertShopAllowedForEnvironment({ ...baseShop, enabled: false }, env, {
      verifyTestShop: false, forWrite: false,
    })).not.toThrow();
  });

  it('rejects fresh-port collision and cleans up only pending Chrome profile directories', async () => {
    const dataDir = tempDir();
    const store = new TargetShopStore({ dataDir, env: {} as NodeJS.ProcessEnv, envFallback: false });
    const pending = await store.createPendingShop('临时店');
    fs.mkdirSync(pending.chrome_profile_dir, { recursive: true });
    fs.writeFileSync(path.join(pending.chrome_profile_dir, 'marker'), '1', 'utf8');

    const busyManager = new ShopChromeManager({ probeCdp: async () => true });
    await expect(busyManager.ensureShopChromeRunning(pending, { expectFreshPort: true })).rejects.toThrow('已被其他浏览器实例占用');

    const idleManager = new ShopChromeManager({ probeCdp: async () => false });
    await expect(idleManager.stopAndCleanupPendingShop({ ...pending, status: 'active' })).rejects.toThrow('尚未完成绑定');
    await idleManager.stopAndCleanupPendingShop(pending);
    expect(fs.existsSync(pending.chrome_profile_dir)).toBe(false);
  });
});
