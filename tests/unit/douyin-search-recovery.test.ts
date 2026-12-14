import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { MidsceneAndroidAdapter } from '../../src/adapters/midscene-android-adapter.js';
import { createVisionHttpClient } from '../../src/adapters/vision-http.js';
import { createPipelineStageExecutor } from '../../src/runner/real-stage-executor.js';
import { priceCheckMetrics } from '../../src/runner/stage-metrics.js';
import { TaskStore } from '../../src/store/task-store.js';

const device = vi.hoisted(() => ({
  launch: vi.fn(), aiQuery: vi.fn(), aiAsk: vi.fn(), aiAct: vi.fn(), aiTap: vi.fn(), aiLocate: vi.fn(), aiBoolean: vi.fn(),
  getUIContext: vi.fn(), freezePageContext: vi.fn(), unfreezePageContext: vi.fn(),
  destroy: vi.fn(), adb: vi.fn(), connected: [{ udid: 'test-device' }] as { udid: string }[],
}));
vi.mock('@midscene/android', () => ({
  getConnectedDevicesWithDetails: async () => device.connected,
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

async function setupDetailDiscovery(detail: Record<string, unknown>, screenshot: Buffer) {
  let onDetail = false;
  const defaultAdb = device.adb.getMockImplementation()!;
  device.adb.mockImplementation(async (command: string, args: string[]) => {
    const request = args.join(' ');
    if (request.includes('screencap')) return { stdout: screenshot };
    if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 1080x2160') };
    if (request.includes('input tap')) onDetail = true;
    if (request.includes('input keyevent 4')) onDetail = false;
    if (request.includes('mCurrentFocus')) {
      return { stdout: Buffer.from(`com.ss.android.ugc.aweme/.${onDetail ? 'ProductDetailActivity' : 'SearchResultActivity'}`) };
    }
    return defaultAdb(command, args);
  });
  device.getUIContext.mockResolvedValue({ shotSize: { width: 400, height: 800 } });
  device.aiLocate.mockResolvedValue({ center: [200, 400] });
  device.aiQuery.mockResolvedValue({ state: 'products', endOfResults: true, cards: [{ title: '测试商品' }] });
  device.aiAsk.mockResolvedValue(detail);
  return () => device.adb.mock.calls.filter(([, args]) => args.join(' ').includes('screencap')).length;
}

async function discover(deadlineMs?: number, limit = input.limit) {
  const promise = new MidsceneAndroidAdapter(folder).discoverDouyinItems({ ...input, limit, deadlineMs });
  let completed = false;
  void promise.then(() => { completed = true; }, () => { completed = true; });
  await vi.waitUntil(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    return completed;
  }, { interval: 20, timeout: deadlineMs ? 60_000 : 10_000 });
  return promise.then(value => ({ value }), error => ({ error }));
}

describe('抖音搜索异常恢复', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    device.connected = [{ udid: 'test-device' }];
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

  it('自动选择唯一已连接设备，并拒绝零台或多台设备', async () => {
    device.connected = [];
    await expect(new MidsceneAndroidAdapter(folder).discoverDouyinItems(input))
      .rejects.toThrow('未检测到已连接的 Android 真机，请检查 adb devices');

    device.connected = [{ udid: 'only-phone' }];
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    const pending = new MidsceneAndroidAdapter(folder).discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({ stopReason: 'no_results' });
    expect(device.adb.mock.calls.some(([, args]) => args[0] === '-s' && args[1] === 'only-phone')).toBe(true);

    device.connected = [{ udid: 'phone-a' }, { udid: 'phone-b' }];
    await expect(new MidsceneAndroidAdapter(folder).discoverDouyinItems(input))
      .rejects.toThrow(/phone-a、phone-b.*ANDROID_DEVICE_ID.*避免误操作其他手机/);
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
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rm(folder, { recursive: true, force: true });
  });

  it.each(['男装', '其他关键词'])('只在搜索词与综合标签都确认时直接切换商品页 %s', async keyword => {
    const original = device.adb.getMockImplementation()!;
    const tab = (text: string, selected: boolean, x: number) =>
      `<node package="com.ss.android.ugc.aweme" class="android.widget.Button" resource-id="android:id/text1" enabled="true" ` +
      `selected="${selected}" text="${text}" bounds="[${x},150][${x + 80},200]"/>`;
    const xml = `<?xml version="1.0"?><hierarchy><node package="com.ss.android.ugc.aweme" class="android.widget.EditText" ` +
      `resource-id="com.ss.android.ugc.aweme:id/et_search_kw" text="${keyword}" bounds="[0,0][300,100]"/>` +
      tab('综合', true, 10) + tab('商品', false, 100) + '</hierarchy>';
    device.adb.mockImplementation(async (command: string, args: string[]) => args.includes('uiautomator')
      ? { stdout: Buffer.from(xml) } : original(command, args));
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    const matches = keyword === input.keyword;
    expect(await discover()).toMatchObject({ value: { stopReason: 'no_results', metrics: { native_tab_taps: matches ? 1 : 0 } } });
    expect(device.adb.mock.calls.filter(([, args]) => args.includes('tap')).map(([, args]) => args.slice(-2)))
      .toEqual(matches ? [['140', '175']] : []);
  });

  it('重新打开一次，再确认空结果并结束', async () => {
    device.launch.mockRejectedValueOnce(new Error('app failed to launch'));
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    expect(await discover()).toMatchObject({ value: { items: [], searchRetries: 1, stopReason: 'no_results' } });
    expect(device.launch).toHaveBeenCalledTimes(2);
    expect(device.aiTap).not.toHaveBeenCalled();
  });

  it('无法抓取 OCR 截图时，回退视觉模型且延迟启动 OCR', async () => {
    const openOcr = vi.fn(() => ({ read: vi.fn(), close: vi.fn() }));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    const pending = new MidsceneAndroidAdapter(folder, undefined, false, openOcr).discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({ stopReason: 'no_results', metrics: { capture_count: 1, ocr_calls: 0 } });
    expect(openOcr).not.toHaveBeenCalled();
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
    await vi.advanceTimersByTimeAsync(250 + 2500 + 32_713);
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
    expect(device.unfreezePageContext).toHaveBeenCalledTimes(1);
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

  it('可读详情覆盖误报登录状态，且不调用二次确认', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    setupDetailDiscovery({ title: '测试商品', priceText: '¥139', salesCount: 69, hasBlockingPopup: false,
      blockingState: 'login_required' }, screenshot);
    device.aiBoolean.mockResolvedValue(false);
    const result = await discover();
    expect(result).toMatchObject({ value: { stopReason: 'target_reached', items: [{ title: '测试商品', price: 139, sales: 69 }] } });
    // This single boolean call is the existing product-logo check; no blocking confirmation was made.
    expect(device.aiBoolean).toHaveBeenCalledTimes(1);
    expect(device.aiBoolean.mock.calls[0][0].prompt).not.toContain('登录页或登录弹窗');
  });

  it('不因旧的详情或视觉调用次数上限提前停止，直到总时限', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    let onDetail = false;
    let page = 0;
    let title = '';
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('input tap')) onDetail = true;
      if (request.includes('input keyevent 4')) onDetail = false;
      if (request.includes('mCurrentFocus')) return { stdout: Buffer.from(`com.ss.android.ugc.aweme/.${onDetail ? 'ProductDetailActivity' : 'SearchResultActivity'}`) };
      if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 400x800') };
      return defaultAdb(command, args);
    });
    device.getUIContext.mockResolvedValue({ shotSize: { width: 400, height: 800 } });
    device.aiLocate.mockImplementation(async (prompt: string) => {
      title = prompt.match(/「([^」]+)」/)?.[1] ?? '';
      return { center: [200, 400] };
    });
    device.aiQuery.mockImplementation(async () => ({ state: 'products', endOfResults: false,
      cards: [{ title: `新商品${++page}`, price: 20, salesCount: 50 }] }));
    device.aiAsk.mockImplementation(async () => ({ title, priceText: '¥20', salesCount: 50 }));
    device.aiBoolean.mockResolvedValue(true);

    const result = await discover(Date.now() + 50_000);
    expect(result).toMatchObject({ value: { stopReason: 'time_limit_reached', items: [] } });
    const value = 'value' in result ? result.value : undefined;
    expect(value?.metrics?.detail_opens).toBeGreaterThan(6);
    expect(value?.metrics?.vlm_calls).toBeGreaterThan(20);
    expect(value?.stopReason).not.toMatch(/search_limit|budget_exhausted/);
  });

  it('连续出现销量预筛淘汰的新卡片会重置停滞计数，之后重复页才停止', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    const defaultAdb = device.adb.getMockImplementation()!;
    let page = 0;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('mCurrentFocus')) return { stdout: Buffer.from('com.ss.android.ugc.aweme/.SearchResultActivity') };
      if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 400x800') };
      return defaultAdb(command, args);
    });
    device.aiQuery.mockImplementation(async () => {
      page += 1;
      const title = page <= 8 ? `销量不符商品${page}` : '重复卡片';
      return { state: 'products', endOfResults: false, cards: [{ title, price: 20, salesCount: 1 }] };
    });

    const result = await discover(Date.now() + 90_000);
    expect(result).toMatchObject({ value: { stopReason: 'no_qualified_items', items: [] } });
    const value = 'value' in result ? result.value : undefined;
    expect(value?.metrics?.detail_opens).toBe(0);
    expect(value?.metrics?.scrolls).toBe(13);
  });

  it('已有入选商品后连续五页没有新标题时以 search_exhausted 停止', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    let onDetail = false;
    let page = 0;
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('input tap')) onDetail = true;
      if (request.includes('input keyevent 4')) onDetail = false;
      if (request.includes('mCurrentFocus')) return { stdout: Buffer.from(`com.ss.android.ugc.aweme/.${onDetail ? 'ProductDetailActivity' : 'SearchResultActivity'}`) };
      if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 400x800') };
      return defaultAdb(command, args);
    });
    device.getUIContext.mockResolvedValue({ shotSize: { width: 400, height: 800 } });
    device.aiLocate.mockResolvedValue({ center: [200, 400] });
    device.aiQuery.mockImplementation(async () => {
      page += 1;
      return { state: 'products', endOfResults: false, cards: [{ title: '首款商品', price: 20, salesCount: 50 }] };
    });
    device.aiAsk.mockResolvedValue({ title: '首款商品', priceText: '¥20', salesCount: 50 });
    device.aiBoolean.mockResolvedValue(false);

    const result = await discover(Date.now() + 60_000, 2);
    expect(result).toMatchObject({ value: { stopReason: 'search_exhausted', items: [{ title: '首款商品' }] } });
    const value = 'value' in result ? result.value : undefined;
    expect(value?.metrics?.scrolls).toBe(5);
  });

  it('将详情页 blockingState none 视为未阻断', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    setupDetailDiscovery({ title: '测试商品', priceText: '¥139', salesCount: 69, hasBlockingPopup: false,
      blockingState: 'none' }, screenshot);
    device.aiBoolean.mockResolvedValue(false);
    expect(await discover()).toMatchObject({ value: { stopReason: 'target_reached', items: [{ title: '测试商品' }] } });
    expect(device.aiBoolean).toHaveBeenCalledTimes(1);
  });

  it('无可读详情且登录二次确认否定时跳过商品', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    setupDetailDiscovery({ blockingState: 'login_required', hasBlockingPopup: false }, screenshot);
    device.aiBoolean.mockResolvedValue(false);
    const result = await discover();
    expect(result).toMatchObject({ value: { items: [], stopReason: 'no_qualified_items', metrics: { unavailable_detail_count: 1 } } });
    expect(device.aiBoolean.mock.calls[0][0]).toMatchObject({ prompt: expect.stringContaining('登录页或登录弹窗') });
    expect(device.aiBoolean.mock.calls[0][0].images[0].url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('无可读详情且登录二次确认肯定时挂起并复用详情截图', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    const screencapCount = await setupDetailDiscovery({ blockingState: 'login_required', hasBlockingPopup: false }, screenshot);
    device.aiBoolean.mockResolvedValue(true);
    const result = await discover();
    expect(result).toMatchObject({ error: { name: 'CaptchaDetectedError', reason: 'login_required' } });
    expect(screencapCount()).toBe(1);
    const files = await readdir(path.join(folder, input.jobId));
    const blockedFile = files.find(file => file.startsWith('blocked_m1_'));
    expect(blockedFile).toBeDefined();
    expect(await readFile(path.join(folder, input.jobId, blockedFile!))).toEqual(screenshot);
  });

  it('搜索页登录二次确认否定后重试，肯定则挂起', async () => {
    const screenshot = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      if (args.join(' ').includes('screencap')) return { stdout: screenshot };
      return defaultAdb(command, args);
    });
    device.aiQuery.mockResolvedValueOnce({ state: 'login_required' }).mockResolvedValueOnce({
      state: 'products', endOfResults: true, cards: [],
    });
    device.aiBoolean.mockResolvedValue(false);
    expect(await discover()).toMatchObject({ value: { items: [], searchRetries: 1, stopReason: 'no_results' } });
    expect(device.launch).toHaveBeenCalledTimes(2);

    vi.resetAllMocks();
    device.connected = [{ udid: 'test-device' }];
    device.destroy.mockResolvedValue(undefined);
    device.adb.mockImplementation(async (_command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('dumpsys power')) return { stdout: Buffer.from('mWakefulness=Awake') };
      if (request.includes('dumpsys window policy')) return { stdout: Buffer.from('showing=false') };
      if (request.includes('mCurrentFocus')) return { stdout: Buffer.from('com.ss.android.ugc.aweme/.SearchResultActivity') };
      return { stdout: Buffer.from('') };
    });
    device.aiQuery.mockResolvedValue({ state: 'login_required' });
    device.aiBoolean.mockResolvedValue(true);
    expect(await discover()).toMatchObject({ error: { name: 'CaptchaDetectedError', reason: 'login_required' } });
  });

  it('切换到商品标签，并区分全部筛掉与无搜索结果', async () => {
    device.aiQuery.mockResolvedValueOnce({ state: 'select_products' }).mockResolvedValueOnce({
      state: 'products', endOfResults: true, cards: [{ title: '销量过低的商品', price: 20, salesCount: 1 }],
    });
    expect(await discover()).toMatchObject({ value: {
      items: [], stopReason: 'no_qualified_items', searchRetries: 0, metrics: { rejected_sales_count: 1 },
    } });
    expect(device.aiTap).toHaveBeenCalledTimes(1);
  });

  it('翻页后发现仍在综合标签时就地切换商品，不重启搜索', async () => {
    const image = await sharp({ create: { width: 400, height: 800, channels: 3, background: 'white' } }).png().toBuffer();
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) =>
      args.includes('screencap') ? { stdout: image } : defaultAdb(command, args));
    device.aiQuery.mockResolvedValueOnce({ state: 'products', cards: [{ title: '首屏', salesCount: 1 }] })
      .mockResolvedValueOnce({ state: 'select_products' })
      .mockResolvedValueOnce({ state: 'products', endOfResults: true, cards: [{ title: '次屏', salesCount: 2 }] });
    expect(await discover()).toMatchObject({ value: { searchRetries: 0, metrics: { rejected_sales_count: 2 } } });
    expect(device.launch).toHaveBeenCalledTimes(1);
    expect(device.aiTap).toHaveBeenCalledTimes(1);
  });

  it('相同屏幕方向复用尺寸，方向变化时重读且无需再次截屏', async () => {
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      if (args.includes('size')) return { stdout: Buffer.from('Physical size: 1080x2160') };
      return defaultAdb(command, args);
    });
    device.aiQuery.mockResolvedValue({ state: 'products', endOfResults: true,
      cards: ['上衣 A', '上衣 B', '上衣 C'].map(title => ({ title })) });
    device.getUIContext.mockResolvedValueOnce({ shotSize: { width: 540, height: 1080 } })
      .mockResolvedValueOnce({ shotSize: { width: 540, height: 1080 } })
      .mockResolvedValueOnce({ shotSize: { width: 1080, height: 540 } });
    expect(await discover()).toMatchObject({ value: {
      metrics: { capture_count: 0, unavailable_detail_count: 3, vlm_calls: 4 },
    } });
    expect(device.adb.mock.calls.filter(([, args]) => args.includes('size'))).toHaveLength(2);
  });

  it('视觉取价跳过仅有新人价的商品，并用完整取价截图作为图搜输入', async () => {
    const screen = (background: string) => sharp({
      create: { width: 400, height: 800, channels: 3, background },
    }).png().toBuffer();
    const [grid, promo, regular] = await Promise.all(
      ['white', 'pink', 'green'].map(screen),
    );
    const captures = [grid, promo, regular];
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
    device.aiLocate.mockResolvedValue({ center: [210, 400] });
    device.aiBoolean.mockResolvedValue(false);
    device.aiQuery.mockResolvedValueOnce({ state: 'products', endOfResults: true, cards: [
      { title: '新人短袖', price: .01, salesCount: 50 }, { title: '普通短袖', price: 3.88, salesCount: 100 },
    ] });
    device.aiAsk.mockResolvedValueOnce(JSON.stringify({ title: '新人短袖', priceText: '新人价¥0.01起', salesCount: 50 }))
      .mockResolvedValueOnce({ title: '普通短袖', priceText: '¥3.88起', salesCount: 100 });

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
    expect(item.image_path).toBe(item.detail_screenshot_path);
    expect(await readFile(item.image_path)).toEqual(regular);
    expect(device.aiLocate).toHaveBeenCalledTimes(2);
    expect(device.getUIContext).toHaveBeenCalledTimes(2);
    expect(device.unfreezePageContext).toHaveBeenCalledTimes(1);
    expect(device.unfreezePageContext.mock.invocationCallOrder[0]).toBeLessThan(device.aiLocate.mock.invocationCallOrder[0]);
    expect(device.aiAsk.mock.calls[1][1]).toEqual({ screenshotIncluded: false, domIncluded: false });
    expect(device.aiBoolean).toHaveBeenCalledTimes(1);
    expect(result.metrics).toMatchObject({ capture_count: 3, detail_opens: 2, vlm_calls: 6, rejected_price_count: 1 });
  });

  it('直连视觉等待限流恢复，重复商品 ID 被写库拒绝后继续补足目标', async () => {
    vi.stubEnv('DOUYIN_RESOLVE_ITEM_ID', 'true');
    const screenshot = await sharp({ create: { width: 1080, height: 2160, channels: 3, background: 'white' } })
      .png().toBuffer();
    const defaultAdb = device.adb.getMockImplementation()!;
    let detail = false;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 1080x2160') };
      if (request.includes('input tap')) detail = true;
      if (request.includes('input keyevent 4')) detail = false;
      if (request.includes('mCurrentFocus') && detail) {
        return { stdout: Buffer.from('com.ss.android.ugc.aweme/.ProductDetailActivity') };
      }
      return defaultAdb(command, args);
    });
    device.getUIContext.mockResolvedValue({ shotSize: { width: 540, height: 1080 } });
    device.aiLocate.mockResolvedValue({ center: [50, 100] });
    const titles = ['第一款商品', '不同标题同一个商品', '另一个商品'];
    device.aiQuery.mockResolvedValue({ state: 'products', endOfResults: true, cards: titles.map(title => ({ title })) });
    const answers = titles.flatMap(title => [JSON.stringify({ title, priceText: '¥10', salesCount: 40 }), 'false']);
    const requests: Array<{ prompt: string; image: string }> = [];
    const request: typeof fetch = async (_url, init) => {
      const [text, image] = JSON.parse(String(init?.body)).messages[1].content;
      requests.push({ prompt: text.text, image: image.image_url.url });
      if (requests.length === 1) return new Response('{"retryDelay":"31s"}', { status: 429 });
      return Response.json({ choices: [{ message: { content: answers.shift() } }],
        usage: { prompt_tokens: 10, completion_tokens: 3 } });
    };
    const client = createVisionHttpClient({
      MIDSCENE_MODEL_BASE_URL: 'https://vision.example/v1', MIDSCENE_MODEL_API_KEY: 'test', MIDSCENE_MODEL_NAME: 'test',
    }, request);
    const adapter = new MidsceneAndroidAdapter(folder, undefined, false, undefined, client);
    const id = vi.spyOn(adapter as unknown as { readDouyinProductId(): Promise<string> }, 'readDouyinProductId');
    id.mockResolvedValueOnce('123').mockResolvedValueOnce('123').mockResolvedValueOnce('456');
    const store = new TaskStore(':memory:');
    try {
      const stage = { job_id: input.jobId, step_index: 0, module: 'M1_Discover' as const, params: { limit: 2 } };
      store.createJob({ job_id: input.jobId, source: 'integration', owner_id: 'test', raw_prompt: 'test', pipeline: [stage] });
      const pending = createPipelineStageExecutor({ store, mobile: adapter, web: {
        search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), publishDraftBatch: vi.fn(), verifyPublished: vi.fn(),
      } })(stage);
      let completed = false;
      void pending.then(() => { completed = true; }, () => { completed = true; });
      await vi.waitUntil(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        return completed;
      }, { interval: 20, timeout: 5000 });
      expect(await pending).toMatchObject({ status: 'done', summary: {
        discovered_count: 2, rejected_duplicate_count: 1, capture_count: 3, ocr_calls: 0, detail_opens: 3,
        vlm_calls: 11, vlm_prompt_tokens: 60, vlm_completion_tokens: 18, stop_reason: 'target_reached',
      } });
      expect(store.listJobItems(input.jobId).map(item => item.douyin_item_id)).toEqual(['123', '456']);
      expect(device.adb.mock.calls.filter(([, args]) => args.includes('size'))).toHaveLength(1);
      expect(requests[0]).toEqual(requests[1]);
      expect(device.aiAsk).not.toHaveBeenCalled();
      expect(device.aiBoolean).not.toHaveBeenCalled();
      const dimensions = (url: string) => sharp(Buffer.from(url.split(',')[1], 'base64')).metadata();
      expect(await dimensions(requests[1].image)).toMatchObject({ width: 1080, height: 2160 });
      expect(await dimensions(requests[2].image)).toMatchObject({ width: 720, height: 1440 });
    } finally {
      store.close();
    }
  });

  it('默认跳过 readDouyinProductId 并异步并发执行主图 Logo 核查', async () => {
    const screenshot = await sharp({ create: { width: 1080, height: 2160, channels: 3, background: 'white' } })
      .png().toBuffer();
    const defaultAdb = device.adb.getMockImplementation()!;
    let detail = false;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: screenshot };
      if (request.includes('wm size')) return { stdout: Buffer.from('Physical size: 1080x2160') };
      if (request.includes('input tap')) detail = true;
      if (request.includes('input keyevent 4')) detail = false;
      if (request.includes('mCurrentFocus') && detail) {
        return { stdout: Buffer.from('com.ss.android.ugc.aweme/.ProductDetailActivity') };
      }
      return defaultAdb(command, args);
    });
    device.getUIContext.mockResolvedValue({ shotSize: { width: 540, height: 1080 } });
    device.aiLocate.mockResolvedValue({ center: [50, 100] });
    const titles = ['无Logo商品甲', '带Logo商品乙', '无Logo商品丙'];
    device.aiQuery.mockResolvedValue({ state: 'products', endOfResults: true, cards: titles.map(title => ({ title })) });
    let detailIdx = 0;
    let logoCallIdx = 0;
    let logoInFlight = 0;
    let maxLogoInFlight = 0;
    const resolvers: Array<() => void> = [];
    const request: typeof fetch = async (_url, init) => {
      const [text] = JSON.parse(String(init?.body)).messages[1].content;
      if (String(text.text).includes('品牌 Logo') || String(text.text).includes('商标')) {
        const idx = logoCallIdx++;
        logoInFlight += 1;
        maxLogoInFlight = Math.max(maxLogoInFlight, logoInFlight);
        await new Promise<void>(resolve => {
          resolvers.push(resolve);
          if (resolvers.length >= 2) resolvers.splice(0).forEach(fn => fn());
        });
        logoInFlight -= 1;
        return Response.json({ choices: [{ message: { content: idx === 1 ? 'true' : 'false' } }],
          usage: { prompt_tokens: 10, completion_tokens: 1 } });
      }
      const title = titles[detailIdx++]!;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title, priceText: '¥50', salesCount: 100 }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 3 } });
    };
    const client = createVisionHttpClient({
      MIDSCENE_MODEL_BASE_URL: 'https://vision.example/v1', MIDSCENE_MODEL_API_KEY: 'test', MIDSCENE_MODEL_NAME: 'test',
    }, request);
    const adapter = new MidsceneAndroidAdapter(folder, undefined, false, undefined, client);
    const idSpy = vi.spyOn(adapter as unknown as { readDouyinProductId(): Promise<string> }, 'readDouyinProductId');
    const pending = adapter.discoverDouyinItems({ ...input, limit: 2 });
    let completed = false;
    void pending.then(() => { completed = true; }, () => { completed = true; });
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(500);
      if (logoCallIdx >= 2) resolvers.splice(0).forEach(fn => fn());
      return completed;
    }, { interval: 10, timeout: 5000 });
    const result = await pending;
    expect(result.stopReason).toBe('target_reached');
    expect(result.items).toHaveLength(2);
    expect(result.logoRejectedCount).toBe(1);
    expect(idSpy).not.toHaveBeenCalled();
    expect(maxLogoInFlight).toBeGreaterThanOrEqual(2);
  });

  it('M2 保留视觉失败前的页面轨迹和分段耗时', async () => {
    const sourcePath = path.join(folder, 'source.png');
    await writeFile(sourcePath, await sharp({
      create: { width: 64, height: 64, channels: 3, background: 'white' },
    }).png().toBuffer());
    const defaultAdb = device.adb.getMockImplementation()!;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      if (args.includes('resolve-activity')) return { stdout: Buffer.from('com.xunmeng.pinduoduo/.MainActivity') };
      if (args.includes('uiautomator')) return { stdout: Buffer.alloc(0) };
      return defaultAdb(command, args);
    });
    device.aiAct.mockRejectedValue(new Error('视觉选图失败'));
    const metrics = priceCheckMetrics();
    const pending = new MidsceneAndroidAdapter(folder).searchPddByImage({
      jobId: 'metrics', itemId: 'second', localImagePath: sourcePath, metrics,
    });
    const rejected = expect(pending).rejects.toThrow('视觉选图失败');
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(500);
      return device.aiAct.mock.calls.length > 0;
    });
    await rejected;
    expect(metrics).toMatchObject({
      vision_nav_count: 1, local_nav_count: 0,
      price_items: [{ item_id: 'second', total_ms: expect.any(Number), local_nav_ms: expect.any(Number),
        attempts: [{ screens: ['empty_dump', 'empty_dump'], fallback: 'unreadable_screen', gallery: [] }] }],
    });
  });

  it.each([true, false])('连续比价时刷新相册再核验新缩略图，快速读取可用 %s', async fast => {
    const source = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'red' } }).png().toBuffer();
    const sourcePath = path.join(folder, 'source.png');
    await writeFile(sourcePath, source);
    const node = (attrs: string, children = '') =>
      `<node package="com.xunmeng.pinduoduo" bounds="[0,0][100,100]" ${attrs}>${children}</node>`;
    const camera = node('text="我的相册"');
    const gallery = camera + node('text="最近项目"') + node('class="androidx.recyclerview.widget.RecyclerView"',
      node('clickable="true"', node('class="android.widget.ImageView"')));
    const screens = fast ? [gallery, camera] : [gallery, gallery, camera, gallery];
    const defaultAdb = device.adb.getMockImplementation()!;
    let captures = 0;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      if (args.includes('resolve-activity')) return { stdout: Buffer.from('com.xunmeng.pinduoduo/.MainActivity') };
      if (fast && args.includes('dumpsys') && args.includes('top')) {
        return { stdout: Buffer.from('  ACTIVITY com.xunmeng.pinduoduo/.activity.NewPageActivity ab12 pid=123\n' +
          'AlbumBottomSheet{abc V.E......}\n    "url": "search_image_capture.html",\n') };
      }
      if (args.includes('uiautomator')) return { stdout: Buffer.from(`<?xml version="1.0"?><hierarchy>${screens.shift()}</hierarchy>`) };
      if (args.includes('screencap')) {
        captures += 1;
        return { stdout: source };
      }
      return defaultAdb(command, args);
    });
    const adapter = new MidsceneAndroidAdapter(folder);
    vi.spyOn(adapter as unknown as { readPddResult(): Promise<unknown> }, 'readPddResult')
      .mockResolvedValue({ items: [], evidence: source });
    const metrics = priceCheckMetrics();
    for (const itemId of ['first', 'second']) {
      const pending = adapter.searchPddByImage({ jobId: 'gallery', itemId, localImagePath: sourcePath, metrics });
      await vi.waitUntil(async () => {
        await vi.advanceTimersByTimeAsync(500);
        return metrics.local_nav_count === (itemId === 'first' ? 1 : 2);
      });
      await pending;
    }
    expect(captures).toBe(fast ? 3 : 2);
    expect(metrics.price_items[1].attempts[0].gallery_fast_reads ?? 0).toBe(fast ? 2 : 0);
    expect(metrics.price_items[1].attempts[0].screens).toEqual(['gallery', 'camera', 'gallery']);
    expect(device.aiAct).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'moved', 'timeout', 'different_activity'])('拼多多返回列表时校验下一张卡片和页面实例 %s', async mode => {
    const source = await sharp({ create: { width: 200, height: 100, channels: 3, background: 'white' } }).png().toBuffer();
    const sourcePath = path.join(folder, 'source.png');
    await writeFile(sourcePath, source);
    const items = [{ title: '甲', price: 10 }, { title: '乙', price: 20 }];
    const cards = items.map((quote, index) => ({ quote, tap: { left: 100 * index, top: 0, width: 100, height: 100 } }));
    const adapter = new MidsceneAndroidAdapter(folder);
    vi.spyOn(adapter as unknown as { submitPddAlbumPhoto(): Promise<boolean> }, 'submitPddAlbumPhoto').mockResolvedValue(true);
    vi.spyOn(adapter as unknown as { readPddResult(): Promise<unknown> }, 'readPddResult').mockResolvedValue({ items, cards, evidence: source });
    const defaultAdb = device.adb.getMockImplementation()!;
    const taps: string[] = [];
    let detail = false;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('resolve-activity')) return { stdout: Buffer.from('com.xunmeng.pinduoduo/.MainActivity') };
      if (request.includes('input tap')) {
        detail = true;
        taps.push(args.at(-2)!);
      }
      if (request.includes('input keyevent 4')) detail = false;
      if (request.includes('dumpsys activity top')) {
        const instance = detail ? 'abc' : mode === 'different_activity' && taps.length ? 'def' : '123';
        const route = detail ? `goods.html?goods_id=102567710954${taps.length}` : 'sjs_search_img.html';
        return { stdout: Buffer.from(`  ACTIVITY com.xunmeng.pinduoduo/.activity.NewPageActivity ${instance} pid=123\n    "url": "${route}",\n`) };
      }
      if (request.includes('screencap')) {
        if (mode === 'timeout') throw new Error('screenshot timeout');
        return { stdout: mode === 'moved' ? await sharp(source).negate().png().toBuffer() : source };
      }
      if (request.includes('uiautomator')) {
        const node = (attrs: string, children = '') => `<node package="com.xunmeng.pinduoduo" bounds="[0,0][100,100]" ${attrs}>${children}</node>`;
        const card = node('clickable="true"', node('', node('', node('class="android.widget.TextView" content-desc="乙"')) +
          node('', node('', node('text="¥"') + node('text="20"')))));
        return { stdout: Buffer.from(`<?xml version="1.0"?><hierarchy>${node('text="搜图片同款"')}${card}</hierarchy>`) };
      }
      return defaultAdb(command, args);
    });
    const metrics = priceCheckMetrics();
    const pending = adapter.searchPddByImage({ jobId: 'links', itemId: 'test', localImagePath: sourcePath, metrics });
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(300);
      return metrics.price_items[0].total_ms > 0;
    });
    const result = await pending;
    expect(taps).toEqual(mode === 'different_activity' ? ['50'] : ['50', mode === 'unchanged' ? '150' : '50']);
    expect(result[1].goodsId).toBe(mode === 'different_activity' ? undefined : '1025677109542');
    expect(metrics.price_items[0].link_reads.tree).toBe(mode === 'unchanged' ? 0 : 1);
  });

  it.each([
    { title: '同价商品', salesText: undefined, linked: true },
    { title: '底价商品', salesText: '已拼35件', linked: true },
    { title: '底价商品', salesText: '已拼10件', linked: false },
  ])('floor_only 只补唯一可识别的底价商品，另一卡片为 $title $salesText', async ({ title, salesText, linked }) => {
    const source = Buffer.from('mock screenshot');
    const sourcePath = path.join(folder, 'source.png');
    await writeFile(sourcePath, source);
    const defaultAdb = device.adb.getMockImplementation()!;
    let detail = false;
    let detailReads = 0;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('resolve-activity')) return { stdout: Buffer.from('com.xunmeng.pinduoduo/.MainActivity') };
      if (request.includes('input tap')) detail = true;
      if (request.includes('input keyevent 4')) detail = false;
      if (request.includes('dumpsys activity top')) {
        if (detail && ++detailReads === 1) return { stdout: Buffer.alloc(0) };
        const [instance, route] = detail ? ['ab123', 'goods.html?goods_id=1025677109545'] : ['cd456', 'sjs_search_img.html'];
        return { stdout: Buffer.from(`  ACTIVITY com.xunmeng.pinduoduo/.activity.NewPageActivity ${instance} pid=123\n    "url": "${route}",\n`) };
      }
      return defaultAdb(command, args);
    });
    const adapter = new MidsceneAndroidAdapter(folder);
    const items = [
      { title: '配件', price: 1 }, { title: '引流商品', price: 19 }, { title: '底价商品', price: 20, salesText: '已拼10件' },
      { title, price: 20, salesText }, { title: '其他商品', price: 50 },
    ];
    vi.spyOn(adapter as unknown as { submitPddAlbumPhoto(): Promise<boolean> }, 'submitPddAlbumPhoto').mockResolvedValue(true);
    vi.spyOn(adapter as unknown as { readPddResult(): Promise<unknown> }, 'readPddResult').mockResolvedValue({
      items, evidence: source, cards: items.map((quote, index) => ({
        quote, tap: { left: index * 100, top: 0, width: 100, height: 100 },
      })),
    });
    const pending = adapter.searchPddByImage({ jobId: 'floor', itemId: 'test', localImagePath: sourcePath,
      link: { mode: 'floor_only', douyinPrice: 100, minPriceRatio: 0.2 } });
    let completed = false;
    void pending.then(() => { completed = true; }, () => { completed = true; });
    await vi.waitUntil(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      return completed;
    });
    const result = await pending;
    expect(result.map(item => item.goodsId)).toEqual([undefined, undefined, linked ? '1025677109545' : undefined, undefined, undefined]);
    expect(device.adb.mock.calls.filter(([, args]) => args.includes('tap')).map(([, args]) => args.slice(-2)))
      .toEqual(linked ? [['250', '50']] : []);
    const manifest = JSON.parse(await readFile(path.join(folder, 'floor', 'pdd_test.json'), 'utf8'));
    expect(manifest.candidates).toEqual(result);
    expect(manifest.images).toHaveLength(1);
    expect(await readFile(path.join(folder, 'floor', manifest.images[0].file))).toEqual(source);
  });

  it('OCR 仅统计成功提取，跨 M2 任务复用并在关闭适配器时销毁', async () => {
    const image = (background: string) => sharp({
      create: { width: 400, height: 800, channels: 3, background },
    }).png().toBuffer();
    const [source, stale] = await Promise.all([image('white'), image('black')]);
    const sourcePath = path.join(folder, 'source.png');
    await writeFile(sourcePath, source);
    const defaultAdb = device.adb.getMockImplementation()!;
    const node = (attrs: string, children = '') =>
      `<node package="com.xunmeng.pinduoduo" bounds="[0,0][100,100]" ${attrs}>${children}</node>`;
    const resultBar = node('', node('', node('text="搜图片同款"')) +
      node('class="androidx.recyclerview.widget.RecyclerView"', node('class="android.widget.ImageView"')));
    const card = node('clickable="true"', node('', node(
      '', node('class="android.widget.TextView" text="格子半身裙" content-desc="格子半身裙"'),
    ) + node('', node('', node('text="¥"') + node('text="35.08"') + node('text="已拼79件"')))));
    let pddCaptures = 0;
    let pdd = false;
    device.adb.mockImplementation(async (command: string, args: string[]) => {
      const request = args.join(' ');
      if (request.includes('screencap')) return { stdout: pdd && ++pddCaptures <= 2 ? stale : source };
      if (request.includes('resolve-activity')) return { stdout: Buffer.from('com.xunmeng.pinduoduo/.MainActivity') };
      if (request.includes('uiautomator')) {
        return { stdout: Buffer.from(`<?xml version="1.0"?><hierarchy>${resultBar}${pddCaptures < 3 ? card : ''}</hierarchy>`) };
      }
      return defaultAdb(command, args);
    });
    const line = (text: string) => ({ text, score: 0.99, left: 0, right: 80, top: 0, bottom: 20 });
    const pddOcr = [line('搜图片同款'), line('暂无相关商品')];
    const ocr = { read: vi.fn().mockResolvedValue(pddOcr).mockResolvedValueOnce([])
      .mockResolvedValueOnce(pddOcr).mockResolvedValueOnce(pddOcr).mockResolvedValueOnce([]), close: vi.fn() };
    const open = vi.fn(() => ocr);
    const adapter = new MidsceneAndroidAdapter(folder, undefined, false, open);
    const release = vi.spyOn(adapter, 'releaseMobileSession');
    vi.spyOn(adapter as unknown as { submitPddAlbumPhoto(): Promise<boolean> }, 'submitPddAlbumPhoto')
      .mockResolvedValueOnce(false).mockResolvedValue(true);
    const link = vi.spyOn(adapter as unknown as { linkPddQuotes(): Promise<boolean> }, 'linkPddQuotes').mockResolvedValue(true);
    device.aiQuery.mockResolvedValue({ state: 'no_results' });
    device.aiAsk.mockResolvedValue('{"state":"results","sameImage":true,"items":[]}');
    const m1 = adapter.discoverDouyinItems(input);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await m1).toMatchObject({ metrics: { capture_count: 1, ocr_calls: 1, ocr_ms: expect.any(Number) } });
    expect(ocr.close).not.toHaveBeenCalled();
    pdd = true;
    const store = new TaskStore(':memory:');
    try {
      const stage = { job_id: input.jobId, step_index: 0, module: 'M2_PriceCheck' as const, params: {} };
      store.createJob({ job_id: input.jobId, source: 'integration', owner_id: 'test', raw_prompt: 'test', pipeline: [stage] });
      for (const itemId of ['a', 'b', 'c', 'd']) {
        store.insertCandidateItem({ item_id: itemId, job_id: input.jobId, douyin_title: itemId,
          douyin_price: 100, douyin_sales: 10, image_path: sourcePath });
      }
      const execute = createPipelineStageExecutor({ store, mobile: adapter, web: {
        search1688ByImage: vi.fn(), draftTopProducts: vi.fn(), publishDraftBatch: vi.fn(), verifyPublished: vi.fn(),
      } });
      expect(await execute(stage)).toMatchObject({ status: 'done', summary: {
        checked_count: 4, local_nav_count: 4, vision_nav_count: 1, ui_tree_extract_count: 1,
        ocr_extract_count: 2, vision_extract_count: 1, pdd_restarts: 1, link_ms: expect.any(Number),
        price_items: [
          { item_id: 'a', attempts: [{}, {}] }, { item_id: 'b', attempts: [{}] },
          { item_id: 'c', attempts: [{}] }, { item_id: 'd', attempts: [{}] },
        ],
      } });
      expect(link).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(ocr.read).toHaveBeenCalledTimes(4);
      expect(ocr.close).not.toHaveBeenCalled();

      const nextStage = { ...stage, job_id: 'next-price-check' };
      store.createJob({ job_id: nextStage.job_id, source: 'integration', owner_id: 'test',
        raw_prompt: 'test', pipeline: [nextStage] });
      store.insertCandidateItem({ item_id: 'e', job_id: nextStage.job_id, douyin_title: 'e',
        douyin_price: 100, douyin_sales: 10, image_path: sourcePath });
      expect(await execute(nextStage)).toMatchObject({
        status: 'done', summary: { checked_count: 1, ocr_extract_count: 1, vision_extract_count: 0 },
      });
      expect(release).toHaveBeenCalledTimes(2);
      expect(device.adb.mock.calls.filter(([, args]) => args.includes('resolve-activity'))).toHaveLength(2);
      expect(open).toHaveBeenCalledOnce();
      expect(ocr.read).toHaveBeenCalledTimes(5);
      expect(ocr.close).not.toHaveBeenCalled();
      await adapter.close();
      expect(ocr.close).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
      store.close();
    }
  });

  it('限流等待计入总时限，到期后停止重试', async () => {
    device.aiQuery.mockRejectedValueOnce(new Error('HTTP 429 retry in 30s'));
    expect(await discover(Date.now() + 8_000)).toMatchObject({ value: { items: [], stopReason: 'time_limit_reached', searchRetries: 0 } });
    expect(device.launch).toHaveBeenCalledTimes(1);
    expect(device.aiQuery).toHaveBeenCalledTimes(1);
  });
});
