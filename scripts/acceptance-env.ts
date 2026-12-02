import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';

export const acceptanceRoot = path.resolve('data/acceptance');
export const defaultEnvFile = '.env.acceptance';

// Keep host tooling available without inheriting production application settings.
const hostVariables = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'LANG', 'LC_ALL', 'TERM',
  'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'];

function port(settings: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const value = Number(settings[key] ?? fallback);
  if (!Number.isInteger(value) || value < 1024 || value > 65535 || [3100, 3101, 5678, 9222].includes(value)) {
    throw new Error(key + ' 必须是独立于日常环境的端口');
  }
  return value;
}

export async function acceptanceEnv(file: string) {
  const envFile = await realpath(file);
  const productionFile = await realpath('.env').catch(() => path.resolve('.env'));
  if (envFile === productionFile) throw new Error('请选择独立的验收配置文件');
  const settings = parseEnv(await readFile(envFile, 'utf8'));
  const workerPort = port(settings, 'ACCEPTANCE_WORKER_PORT', 13100);
  const gatewayPort = port(settings, 'ACCEPTANCE_FEISHU_GATEWAY_PORT', 13101);
  const n8nPort = port(settings, 'ACCEPTANCE_N8N_PORT', 15678);
  const chromePort = port(settings, 'ACCEPTANCE_CHROME_PORT', 19222);
  if (new Set([workerPort, gatewayPort, n8nPort, chromePort]).size !== 4) throw new Error('Worker、飞书网关、n8n 和 Chrome 端口必须各自独立');

  const workerUrl = 'http://127.0.0.1:' + workerPort;
  const gatewayUrl = 'http://127.0.0.1:' + gatewayPort;
  const n8nUrl = 'http://127.0.0.1:' + n8nPort;
  const chromeUrl = 'http://127.0.0.1:' + chromePort;
  const profile = settings.ACCEPTANCE_PROFILE || 'stack';
  if (!/^[a-z][a-z0-9-]{0,24}$/.test(profile) || profile === 'runs') throw new Error('ACCEPTANCE_PROFILE 无效');
  const stackDir = path.join(acceptanceRoot, profile);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(hostVariables.map(key => [key, process.env[key]]).filter(([, value]) => value !== undefined)),
    ...settings,
    DOTENV_CONFIG_PATH: envFile,
    STACK_ENV_FILE: envFile,
    WORKER_PORT: String(workerPort),
    WORKER_BASE_URL: workerUrl,
    DB_PATH: path.join(stackDir, 'worker.db'),
    FEISHU_GATEWAY_PORT: String(gatewayPort),
    FEISHU_GATEWAY_BASE_URL: gatewayUrl,
    FEISHU_DB_PATH: path.join(stackDir, 'feishu-gateway.db'),
    FEISHU_LEGACY_DB_PATH: path.join(stackDir, 'worker.db'),
    CAPTURE_DIR: path.join(stackDir, 'captures'),
    N8N_DATA_DIR: path.join(stackDir, 'n8n'),
    N8N_HOST_PORT: String(n8nPort),
    N8N_PUBLIC_URL: n8nUrl + '/',
    N8N_WEBHOOK_BASE_URL: n8nUrl + '/webhook',
    N8N_STAGE_RESULT_URL: n8nUrl + '/webhook/stage-result',
    CHROME_CDP_URL: chromeUrl,
    ACCEPTANCE_STACK: 'true',
  };
  if (settings.EXECUTION_MODE && !['mock', 'live'].includes(settings.EXECUTION_MODE)) {
    throw new Error('EXECUTION_MODE 只能是 mock 或 live');
  }
  return { env, stackDir, composeProject: 'douyin-shangjia-acceptance-' + profile, workerUrl, gatewayUrl, n8nUrl, chromeUrl, chromePort };
}

export function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error('请在验收配置中填写 ' + key);
  return value;
}
