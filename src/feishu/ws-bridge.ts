import 'dotenv/config';
import * as lark from '@larksuiteoapi/node-sdk';

const FEISHU_APP_ID = process.env.FEISHU_APP_ID;
const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET;
const INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN;
const N8N_WEBHOOK_BASE_URL = (
  process.env.N8N_WEBHOOK_BASE_URL ?? 'http://localhost:5678/webhook'
).replace(/\/$/, '');

async function forward(url: string, payload: unknown): Promise<void> {
  const res = await fetch(url, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Worker-Token': INTERNAL_API_TOKEN ?? '',
  }, body: JSON.stringify(payload), signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`事件接收失败：HTTP ${res.status}`);
}

export function startFeishuWsBridge(): lark.WSClient {
  if (!FEISHU_APP_ID || !FEISHU_APP_SECRET || FEISHU_APP_ID.includes('xxxx')) {
    throw new Error('请先在 .env 中配置真实的 FEISHU_APP_ID 和 FEISHU_APP_SECRET');
  }
  if (!INTERNAL_API_TOKEN) throw new Error('请配置 INTERNAL_API_TOKEN');

  const eventDispatcher = new lark.EventDispatcher({}).register({
    // 1. 接收飞书单聊/群聊消息事件 -> 转发至本地 n8n Workflow A
    'im.message.receive_v1': async (data) => {
      const eventId =
        (data as { event_id?: string }).event_id ??
        data.message?.message_id;

      if (!eventId) throw new Error('飞书事件缺少稳定标识');
      const worker = process.env.WORKER_BASE_URL ?? `http://localhost:${process.env.WORKER_PORT ?? 3100}`;
      await forward(worker + '/internal/events/receive', {
        header: { event_id: eventId, event_type: 'im.message.receive_v1' },
        event: data,
      });
    },

    // 2. 接收飞书互动卡片按钮点击 -> 转发至本地 n8n 卡片回调路由并立即返回 Toast
    'card.action.trigger': async (data: Record<string, unknown>) => {
      await forward(N8N_WEBHOOK_BASE_URL + '/feishu-card-action', {
        event: data,
      });
      return {
        toast: {
          type: 'info',
          content: '指令已收到，正在处理...',
        },
      };
    },
  });

  const wsClient = new lark.WSClient({
    appId: FEISHU_APP_ID,
    appSecret: FEISHU_APP_SECRET,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.info,
  });

  wsClient.start({ eventDispatcher });
  console.log(
    `[feishu-ws-bridge] 飞书 WebSocket 长连接已启动，转发目标: ${N8N_WEBHOOK_BASE_URL}`,
  );
  return wsClient;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startFeishuWsBridge();
}
