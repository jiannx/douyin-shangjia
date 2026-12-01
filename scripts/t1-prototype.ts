import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agentFromAdbDevice, getConnectedDevicesWithDetails } from '@midscene/android';

interface DouyinCandidate {
  index: number;
  title: string;
  price: number;
  salesCount: number;
  salesText: string;
  localImagePath: string;
  deviceImagePath: string;
  elapsedMs: number;
}

interface PddRawResult {
  title: string;
  price: number;
  salesText?: string;
}

interface PrototypeReport {
  startedAt: string;
  finishedAt: string;
  device: { udid: string; brand?: string; model?: string; resolution?: string };
  model: { baseUrl: string; modelName: string; family: string };
  captchaCount: number;
  douyinCandidates: DouyinCandidate[];
  pddResults: Array<{
    candidateIndex: number;
    douyinTitle: string;
    douyinPrice: number;
    elapsedMs: number;
    rawItems: PddRawResult[];
  }>;
}

const KEYWORD = process.env.T1_KEYWORD ?? '男装';
const SALES_MIN = Number(process.env.T1_SALES_MIN ?? 10);
const SALES_MAX = Number(process.env.T1_SALES_MAX ?? 1000);
const TARGET_COUNT = Number(process.env.T1_TARGET_COUNT ?? 3);
const MAX_ATTEMPTS = Number(process.env.T1_MAX_ATTEMPTS ?? 8);
const OUTPUT_DIR = path.resolve(process.cwd(), 'data/t1-prototype');
const DEVICE_IMG_DIR = '/sdcard/Pictures/douyin-shangjia';

function assertModelEnv(): { baseUrl: string; modelName: string; family: string } {
  const apiKey = process.env.MIDSCENE_MODEL_API_KEY;
  const baseUrl = process.env.MIDSCENE_MODEL_BASE_URL;
  const modelName = process.env.MIDSCENE_MODEL_NAME;
  const family = process.env.MIDSCENE_MODEL_FAMILY;

  if (!apiKey || apiKey.includes('your_')) {
    throw new Error('请先在 .env 中配置真实的 MIDSCENE_MODEL_API_KEY（Gemini 或 OpenCode Key）');
  }
  if (!baseUrl || !modelName || !family) {
    throw new Error('请确保 .env 已配置 MIDSCENE_MODEL_BASE_URL / MIDSCENE_MODEL_NAME / MIDSCENE_MODEL_FAMILY');
  }
  return { baseUrl, modelName, family };
}

function captureAndPullScreenshot(udid: string, localPath: string, devicePath: string): void {
  execFileSync('adb', ['-s', udid, 'shell', 'mkdir', '-p', path.posix.dirname(devicePath)]);
  execFileSync('adb', ['-s', udid, 'shell', 'screencap', '-p', devicePath]);
  execFileSync('adb', ['-s', udid, 'pull', devicePath, localPath], { stdio: 'pipe' });
  // 通知 Android 媒体库刷新，确保拼多多相册立刻能看到最新截图
  execFileSync('adb', [
    '-s',
    udid,
    'shell',
    'am',
    'broadcast',
    '-a',
    'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
    '-d',
    `file://${devicePath}`,
  ]);
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const modelInfo = assertModelEnv();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const devices = await getConnectedDevicesWithDetails();
  if (devices.length === 0) {
    throw new Error('未检测到已连接的 Android 设备，请先连接真机并开启 USB 调试（adb devices 检查）');
  }
  const targetDevice = devices[0];
  console.log(`[T1] 已连接真机: ${targetDevice.udid} (${targetDevice.brand ?? ''} ${targetDevice.model ?? ''})`);

  const agent = await agentFromAdbDevice(targetDevice.udid, {
    appNameMapping: {
      douyin: 'com.ss.android.ugc.aweme',
      pinduoduo: 'com.xunmeng.pinduoduo',
    },
    keyboardDismissStrategy: 'back-first',
    imeStrategy: 'always-yadb',
  });

  let captchaCount = 0;
  const douyinCandidates: DouyinCandidate[] = [];
  const pddResults: PrototypeReport['pddResults'] = [];

  try {
    // =========================================================================
    // 阶段 1：抖音搜索男装 -> 进商品详情页核验销量 (10 < sales < 1000) -> 截主图
    // =========================================================================
    console.log(`[T1][抖音] 启动抖音并搜索「${KEYWORD}」...`);
    await agent.launch('douyin');
    await agent.aiAct(`点击搜索图标，输入「${KEYWORD}」并执行搜索，然后切换到「商品」标签页`);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS && douyinCandidates.length < TARGET_COUNT; attempt++) {
      const t0 = Date.now();
      const hasRisk = await agent.aiBoolean('当前页面是否出现了滑块验证码、安全验证或强制登录弹窗');
      if (hasRisk) {
        captchaCount += 1;
        console.warn(`[T1][抖音] 检测到风控/验证码弹窗（第 ${captchaCount} 次），中止本轮采集`);
        break;
      }

      console.log(`[T1][抖音] 尝试第 ${attempt} 个商品，进入详情页核验销量...`);
      await agent.aiAct(`点击当前商品列表中第 ${((attempt - 1) % 2) + 1} 个可见的商品卡片进入商品详情页`);

      const detail = await agent.aiQuery<{
        title: string;
        price: number;
        salesCount: number;
        salesText: string;
      }>(
        '提取当前抖音商品详情页信息，返回 JSON 对象：{ title: 商品标题字符串, price: 当前主售价数字(元), salesCount: 已售销量换算后的纯整数(例如“已售1.2万”填12000，“已售350”填350，找不到填-1), salesText: 页面原始销量文本 }',
      );

      console.log(
        `[T1][抖音] 详情页核验 -> 标题: ${detail.title?.slice(0, 24)} | 售价: ¥${detail.price} | 销量: ${detail.salesCount} (${detail.salesText})`,
      );

      if (detail.salesCount > SALES_MIN && detail.salesCount < SALES_MAX) {
        const idx = douyinCandidates.length + 1;
        const filename = `douyin_item_${idx}.png`;
        const localImagePath = path.join(OUTPUT_DIR, filename);
        const deviceImagePath = `${DEVICE_IMG_DIR}/${filename}`;

        captureAndPullScreenshot(targetDevice.udid, localImagePath, deviceImagePath);
        douyinCandidates.push({
          index: idx,
          title: detail.title,
          price: detail.price,
          salesCount: detail.salesCount,
          salesText: detail.salesText,
          localImagePath,
          deviceImagePath,
          elapsedMs: Date.now() - t0,
        });
        console.log(`[T1][抖音] ✅ 达标入池 (${idx}/${TARGET_COUNT})，截图已保存: ${localImagePath}`);
      } else {
        console.log(`[T1][抖音] ⏭️ 销量 ${detail.salesCount} 不在 (${SALES_MIN}, ${SALES_MAX}) 区间，跳过`);
      }

      await agent.back();
      await agent.aiAct('向下滑动半屏以展示下一批商品卡片');
    }

    // =========================================================================
    // 阶段 2：拼多多以图搜款 -> 提取前 10 个同款价格列表
    // =========================================================================
    if (douyinCandidates.length > 0) {
      console.log(`[T1][拼多多] 启动拼多多，对 ${douyinCandidates.length} 款达标商品执行以图搜款...`);
      await agent.launch('pinduoduo');

      for (const item of douyinCandidates) {
        const t0 = Date.now();
        // 重新触发一次该图片的媒体扫描，确保它排在相册第 1 位
        execFileSync('adb', [
          '-s',
          targetDevice.udid,
          'shell',
          'touch',
          item.deviceImagePath,
        ]);
        execFileSync('adb', [
          '-s',
          targetDevice.udid,
          'shell',
          'am',
          'broadcast',
          '-a',
          'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
          '-d',
          `file://${item.deviceImagePath}`,
        ]);

        await agent.aiAct('在拼多多首页或搜索页点击搜索栏右侧的相机图标，从相册选择最新的一张商品截图进行以图搜款');

        const hasRisk = await agent.aiBoolean('当前页面是否出现了拼多多滑块验证码、安全验证或登录拦截');
        if (hasRisk) {
          captchaCount += 1;
          console.warn(`[T1][拼多多] 检测到验证码拦截（第 ${captchaCount} 次），跳过当前商品`);
          await agent.back();
          continue;
        }

        const rawItems = await agent.aiQuery<PddRawResult[]>(
          '提取当前以图搜款结果列表中最靠前的最多 10 个商品，返回 JSON 数组，每项包含 { title: 商品标题, price: 价格数字(元), salesText: 拼单/销量文本 }',
        );

        pddResults.push({
          candidateIndex: item.index,
          douyinTitle: item.title,
          douyinPrice: item.price,
          elapsedMs: Date.now() - t0,
          rawItems: Array.isArray(rawItems) ? rawItems : [],
        });

        console.log(
          `[T1][拼多多] ✅ 商品 #${item.index} 提取到 ${Array.isArray(rawItems) ? rawItems.length : 0} 条同款，耗时 ${Date.now() - t0}ms`,
        );
        await agent.back();
      }
    }
  } finally {
    await agent.destroy();
  }

  const report: PrototypeReport = {
    startedAt,
    finishedAt: new Date().toISOString(),
    device: {
      udid: targetDevice.udid,
      brand: targetDevice.brand,
      model: targetDevice.model,
      resolution: targetDevice.resolution,
    },
    model: modelInfo,
    captchaCount,
    douyinCandidates,
    pddResults,
  };

  const reportPath = path.join(OUTPUT_DIR, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8');
  console.log(`\n[T1] 探路验证完成，报告已输出至: ${reportPath}`);
  console.log('[T1] Midscene 可视化操作轨迹报告已自动写入 midscene_run/report/ 目录');
}

main().catch((err) => {
  console.error('[T1] 运行失败:', err);
  process.exitCode = 1;
});
