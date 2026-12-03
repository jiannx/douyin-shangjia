import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { MidsceneAndroidAdapter } from '../../src/adapters/midscene-android-adapter.js';

const device = vi.hoisted(() => ({
  launch: vi.fn(), aiQuery: vi.fn(), aiAsk: vi.fn(), aiTap: vi.fn(), aiLocate: vi.fn(), aiBoolean: vi.fn(),
  getUIContext: vi.fn(), destroy: vi.fn(), adb: vi.fn(),
}));
vi.mock('@midscene/android', () => ({
  getConnectedDevicesWithDetails: async () => [{ udid: 'test-device' }],
  agentFromAdbDevice: async () => device,
}));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(() => undefined, { [promisify.custom]: device.adb }) };
});

const input = { jobId: 'discovery', keyword: '男装', limit: 1, salesMin: 10, salesMax: 1000 };
let folder: string;
let powerState: string;
let keyguardShowing: boolean;
let respondToWake: boolean;
let pddPhotoPermission: boolean;

async function discover(deadlineMs?: number) {
  const promise = new MidsceneAndroidAdapter(folder).discoverDouyinItems({ ...input, deadlineMs });
  // Attach the rejection handler before running the virtual timers.
  const settled = promise.then(value => ({ value }), error => ({ error }));
  await vi.advanceTimersByTimeAsync(20_000);
  return settled;
}

describe('抖音搜索异常恢复', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    powerState = 'Awake';
    keyguardShowing = false;
    respondToWake = true;
    pddPhotoPermission = true;
    folder = await mkdtemp(path.join(os.tmpdir(), 'douyin-recovery-test-'));
    vi.useFakeTimers();
    device.destroy.mockResolvedValue(undefined);
    device.adb.mockImplementation(async (_command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) throw new Error('test screenshot unavailable');
      if (request.includes('dumpsys power')) return { stdout: Buffer.from(`mWakefulness=${powerState}`) };
      if (request.includes('KEYCODE_WAKEUP') && respondToWake) powerState = 'Awake';
      if (request.includes('dumpsys window policy')) {
        return { stdout: Buffer.from(`    KeyguardServiceDelegate\n      showing=${keyguardShowing}\n`) };
      }
      if (request.includes('dumpsys package com.xunmeng.pinduoduo')) {
        return { stdout: Buffer.from(`android.permission.READ_EXTERNAL_STORAGE: granted=${pddPhotoPermission}\n`) };
      }
      const response = request.includes('mCurrentFocus') ? 'com.ss.android.ugc.aweme/.SearchResultActivity' : '';
      return { stdout: Buffer.from(response) };
    });
  });

  it('自动唤醒未锁屏的设备并继续抖音选品', async () => {
    powerState = 'Asleep';
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    expect(await discover()).toMatchObject({ value: { stopReason: 'no_results' } });
    expect(device.adb.mock.calls.filter(([, args]) => args.includes('KEYCODE_WAKEUP'))).toHaveLength(1);
  });

  it('设备没有响应唤醒按键时，挂起并等待人工处理', async () => {
    powerState = 'Asleep';
    respondToWake = false;
    expect(await discover()).toMatchObject({ error: {
      message: 'Android 屏幕处于休眠，请唤醒并解锁设备后重试',
      name: 'CaptchaDetectedError', reason: 'android_unlock_required',
    } });
    expect(device.launch).not.toHaveBeenCalled();

    powerState = 'Awake';
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    expect(await discover()).toMatchObject({ value: { stopReason: 'no_results' } });
  });

  it.each(['Dozing', 'Awake'])('在拼多多启动前挂起 %s 且锁屏的设备', async state => {
    powerState = state;
    keyguardShowing = true;
    const paused = expect(new MidsceneAndroidAdapter(folder).searchPddByImage({
      jobId: 'price-check', itemId: 'item-1', localImagePath: 'unused.png',
    })).rejects.toMatchObject({ name: 'CaptchaDetectedError', reason: 'android_unlock_required', stage: 'M2_PriceCheck' });
    await vi.advanceTimersByTimeAsync(2000);
    await paused;
    expect(device.launch).not.toHaveBeenCalled();
    expect(device.adb.mock.calls.filter(([, args]) => args.includes('KEYCODE_WAKEUP'))).toHaveLength(state === 'Dozing' ? 1 : 0);
  });

  it('在启动拼多多、传图和视觉操作前检查相册权限', async () => {
    pddPhotoPermission = false;
    await expect(new MidsceneAndroidAdapter(folder).searchPddByImage({
      jobId: 'price-check', itemId: 'item-1', localImagePath: 'unused.png',
    })).rejects.toThrow('拼多多图搜需要相册权限');
    expect(device.adb.mock.calls.some(([, args]) => args.includes('start') || args.includes('push'))).toBe(false);
    expect(device.aiQuery).not.toHaveBeenCalled();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rm(folder, { recursive: true, force: true });
  });

  it('重新打开一次，再确认空结果并结束', async () => {
    device.launch.mockRejectedValueOnce(new Error('app failed to launch'));
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    expect(await discover()).toMatchObject({ value: { items: [], searchRetries: 1, stopReason: 'no_results' } });
    expect(device.launch).toHaveBeenCalledTimes(2);
    expect(device.aiTap).not.toHaveBeenCalled();
  });

  it('本地 OCR 无法读取截图时，本轮回退视觉模型', async () => {
    const openOcr = vi.fn(() => ({ read: vi.fn(), close: vi.fn() }));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    const pending = new MidsceneAndroidAdapter(folder, undefined, false, openOcr).discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({ stopReason: 'no_results' });
    expect(openOcr).toHaveBeenCalledTimes(1);
    expect(openOcr.mock.results[0].value.close).toHaveBeenCalled();
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalled();
  });

  it('区分网络失败和正常空结果，网络故障只重试一次', async () => {
    device.aiQuery.mockResolvedValue({ state: 'network_error' });
    expect(await discover()).toMatchObject({ error: { message: '抖音商品搜索出现网络或加载错误' } });
    expect(device.launch).toHaveBeenCalledTimes(2);
    expect(device.aiQuery).toHaveBeenCalledTimes(2);
  });

  it('按 Gemini 返回的时间等待 429，随后重试当前模型调用', async () => {
    device.aiQuery.mockRejectedValueOnce(new Error('429 status code (no body). Please retry in 32.713511953s. "retryDelay":"32s"'))
      .mockResolvedValueOnce({ state: 'no_results' });
    const pending = new MidsceneAndroidAdapter(folder).discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(36_713);
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ items: [], stopReason: 'no_results' });
    expect(device.aiQuery).toHaveBeenCalledTimes(2);
    expect(device.launch).toHaveBeenCalledTimes(1);
  });

  it('把日配额耗尽记为限流并结束本轮等待', async () => {
    device.aiQuery.mockRejectedValue(new Error('429 status code (no body): GenerateRequestsPerDayPerProjectPerModel-FreeTier'));
    expect(await discover()).toMatchObject({ value: { items: [], stopReason: 'rate_limited' } });
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
  });

  it('预付余额耗尽的 402 不进入 429 等待和重试', async () => {
    device.aiQuery.mockRejectedValue(new Error('failed to call AI model service (gemini-3.5-flash): 402 status code (no body)\n' +
      'OpenAI raw error response body: {"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}'));
    const pending = new MidsceneAndroidAdapter(folder).discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(pending).resolves.toMatchObject({ items: [], stopReason: 'model_payment_required' });
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
  });

  it.each(['login_required', 'security_verification'] as const)('识别 %s 后挂起，即使截图失败也不重开', async state => {
    device.aiQuery.mockResolvedValue({ state });
    device.destroy.mockRejectedValueOnce(new Error('test cleanup unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await discover()).toMatchObject({ error: { name: 'CaptchaDetectedError', reason: state } });
    expect(device.launch).toHaveBeenCalledTimes(1);
    expect(device.aiTap).not.toHaveBeenCalled();
  });

  it('切换到商品标签，并区分全部筛掉与无搜索结果', async () => {
    device.aiQuery.mockResolvedValueOnce({ state: 'select_products' }).mockResolvedValueOnce({
      state: 'products', endOfResults: true, cards: [{ title: '销量过低的商品', price: 20, salesCount: 1 }],
    });
    expect(await discover()).toMatchObject({ value: { items: [], stopReason: 'no_qualified_items', searchRetries: 0 } });
    expect(device.aiTap).toHaveBeenCalledTimes(1);
  });

  it('视觉取价跳过仅有新人价的商品，并原样保存通过选品的取价截图', async () => {
    const screen = (background: string) => sharp({
      create: { width: 400, height: 800, channels: 3, background },
    }).png().toBuffer();
    const [grid, promo, regular, gallery] = await Promise.all(
      ['white', 'pink', 'green', 'blue'].map(screen),
    );
    const captures = [grid, promo, grid, regular, gallery];
    let detail = false;
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: captures.shift() };
      if (request.includes('input tap')) detail = true;
      if (request.includes('input keyevent 4')) detail = false;
      if (request.includes('mCurrentFocus')) {
        const activity = detail ? 'ProductDetailActivity' : 'SearchResultActivity';
        return { stdout: Buffer.from(`com.ss.android.ugc.aweme/.${activity}`) };
      }
      return defaultAdb(command, args);
    });
    device.getUIContext.mockResolvedValue({ shotSize: { width: 400, height: 800 } });
    device.aiLocate.mockResolvedValue({ center: [210, 400], rect: { left: 0, top: 180, width: 400, height: 380 } });
    device.aiBoolean.mockResolvedValue(false);
    device.aiQuery.mockResolvedValueOnce({ state: 'products', endOfResults: true, cards: [
      { title: '新人短袖', price: .01, salesCount: 50 }, { title: '普通短袖', price: 3.88, salesCount: 100 },
    ] });
    device.aiAsk.mockResolvedValueOnce(JSON.stringify({ title: '新人短袖', priceText: '新人价¥0.01起', salesCount: 50 }))
      .mockResolvedValueOnce(JSON.stringify({ title: '普通短袖', priceText: '¥3.88起', salesCount: 100, hasGalleryTab: true }));

    const pending = new MidsceneAndroidAdapter(folder).discoverDouyinItems(input);
    let completed = false;
    void pending.then(() => { completed = true; }, () => { completed = true; });
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      return completed;
    }, { interval: 20, timeout: 3000 });
    const result = await pending;
    expect(result).toMatchObject({ stopReason: 'target_reached', items: [{ title: '普通短袖', price: 3.88 }] });
    const [item] = result.items;
    expect(await readFile(item.detail_screenshot_path!)).toEqual(regular);
    expect(await readFile(item.image_path)).not.toEqual(regular);
    expect(device.aiAsk.mock.calls[1][1]).toEqual({ screenshotIncluded: false, domIncluded: false });
    expect(device.aiBoolean).toHaveBeenCalledTimes(1);
  });

  it('限流等待计入总时限，到期后停止重试', async () => {
    device.aiQuery.mockRejectedValueOnce(new Error('HTTP 429 retry in 30s'));
    expect(await discover(Date.now() + 8_000)).toMatchObject({ value: { items: [], stopReason: 'time_limit_reached', searchRetries: 0 } });
    expect(device.launch).toHaveBeenCalledTimes(1);
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
  });
});
