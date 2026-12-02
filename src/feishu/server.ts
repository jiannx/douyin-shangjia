import 'dotenv/config';
import path from 'node:path';
import { requireInternalToken } from '../internal-token.js';
import { createFeishuGateway } from './gateway.js';
import { FeishuGatewayStore } from './gateway-store.js';
import { createFeishuImageUploader } from './image-uploader.js';
import { startFeishuWsBridge } from './ws-bridge.js';

const port = Number(process.env.FEISHU_GATEWAY_PORT ?? 3101);
const token = requireInternalToken();
const allowedChats = process.env.FEISHU_ALLOWED_CHAT_IDS ?? '';
if (!allowedChats.split(',').some(chat => chat.trim())) throw new Error('请设置 FEISHU_ALLOWED_CHAT_IDS');
if (!process.env.FEISHU_APP_ID || process.env.FEISHU_APP_ID.includes('xxxx') || !process.env.FEISHU_APP_SECRET) {
  throw new Error('请先在 .env 中填写飞书自建应用凭证');
}

const gatewayDb = process.env.FEISHU_DB_PATH ?? 'data/feishu-gateway.db';
const legacyDb = process.env.FEISHU_LEGACY_DB_PATH ?? process.env.DB_PATH ?? 'data/shangjia.db';
if (legacyDb && path.resolve(gatewayDb) === path.resolve(legacyDb)) throw new Error('飞书网关和 Worker 必须使用不同的数据库');
const store = new FeishuGatewayStore(gatewayDb);
// Only the first startup of an upgraded installation reads the old bindings.
if (legacyDb) store.importLegacy(legacyDb);
const gateway = createFeishuGateway(store, {
  token, allowedChats,
  workerUrl: process.env.WORKER_BASE_URL ?? `http://127.0.0.1:${process.env.WORKER_PORT ?? 3100}`,
  n8nUrl: process.env.N8N_WEBHOOK_BASE_URL ?? 'http://localhost:5678/webhook',
  resultUrl: process.env.N8N_STAGE_RESULT_URL,
  uploadImage: createFeishuImageUploader(),
});
let stop = () => {};
const server = gateway.app.listen(port, process.env.FEISHU_GATEWAY_HOST ?? '0.0.0.0', () => {
  stop = gateway.start();
  startFeishuWsBridge();
  console.log(`[FeishuGateway] listening on port ${port}`);
});
const shutdown = () => {
  stop();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
