import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { parseExecutionMode, type ExecutionMode } from '../src/domain/execution-mode.js';
import { requireInternalToken } from '../src/internal-token.js';

export const acceptanceRoot = path.resolve('data/test');
export const defaultEnvFile = '.env.test';

const hostVariables = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'LANG', 'LC_ALL', 'TERM',
  'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG',
  'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_PORT'];

function port(value: string | number, key: string, test: boolean) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1024 || number > 65535 || (test && [3100, 5678, 9222].includes(number))) {
    throw new Error(key + (test ? ' 必须是独立于日常环境的端口' : ' 端口无效'));
  }
  return number;
}

export async function assertTestEnvFile(file: string, cwd = process.cwd()) {
  const production = path.resolve(cwd, '.env');
  const selected = path.resolve(cwd, file);
  if (selected === production ||
      await realpath(selected).catch(() => selected) === await realpath(production).catch(() => production)) {
    throw new Error('测试环境必须使用独立配置文件（不能使用 .env）');
  }
}

export async function loadStackEnv(options: { file: string; test: boolean; mode?: ExecutionMode; cwd?: string }) {
  const { file, test, mode, cwd = process.cwd() } = options;
  if (test) await assertTestEnvFile(file, cwd);
  const envFile = await realpath(path.resolve(cwd, file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`未找到配置文件 ${file}，请运行 pnpm stack init${file !== defaultEnvFile && test
      ? ` --env "${file}"` : test ? ' --test' : ''}`);
  });
  const settings = parseEnv(await readFile(envFile, 'utf8'));
  const executionMode = mode ?? parseExecutionMode(settings.EXECUTION_MODE, test ? 'mock' : 'live');
  const setting = (key: string) => settings['TEST_' + key] ?? settings['ACCEPTANCE_' + key];
  const profile = test ? setting('PROFILE') || 'stack' : '';
  if (test && (!/^[a-z][a-z0-9-]{0,24}$/.test(profile) || profile === 'runs')) throw new Error('TEST_PROFILE 无效');
  const workerPort = port(test ? setting('WORKER_PORT') ?? 13100 : settings.WORKER_PORT ?? 3100, 'Worker', test);
  const n8nPort = port(test ? setting('N8N_PORT') ?? 15678 : settings.N8N_HOST_PORT ?? 5678, 'n8n', test);
  const chromeUrl = test ? 'http://127.0.0.1:' + port(setting('CHROME_PORT') ?? 19222, 'Chrome', true)
    : settings.CHROME_CDP_URL || 'http://127.0.0.1:9222';
  const chromePort = port(new URL(chromeUrl).port || 9222, 'Chrome', test);
  if (test && new Set([workerPort, n8nPort, chromePort]).size !== 3) throw new Error('Worker、n8n 和 Chrome 端口必须各自独立');

  const workerUrl = 'http://127.0.0.1:' + workerPort;
  const n8nUrl = 'http://127.0.0.1:' + n8nPort;
  const stackDir = test ? path.resolve(cwd, 'data/test', profile) : path.resolve(cwd, 'data');
  const publish = String(setting('PUBLISH') === 'true');
  const defaults = {
    WORKER_BASE_URL: workerUrl,
    DB_PATH: path.join(stackDir, 'shangjia.db'),
    CAPTURE_DIR: path.join(stackDir, 'captures'),
    N8N_DATA_DIR: path.join(stackDir, 'n8n'),
    N8N_PUBLIC_URL: n8nUrl + '/',
    N8N_WEBHOOK_BASE_URL: n8nUrl + '/webhook',
    N8N_STAGE_RESULT_URL: n8nUrl + '/webhook/stage-result',
    ALIBABA_1688_ENTRY_URL: 'https://www.1688.com/',
  };
  const env: NodeJS.ProcessEnv = {
    ...(test ? Object.fromEntries(hostVariables.map(key => [key, process.env[key]])) : process.env),
    ...defaults,
    ...settings,
    ...(test && {
      ...defaults,
      ALIBABA_1688_ENTRY_URL: settings.ALIBABA_1688_ENTRY_URL || defaults.ALIBABA_1688_ENTRY_URL,
      DB_PATH: path.join(stackDir, executionMode === 'mock' ? 'worker.db' : `worker-${executionMode}.db`),
      TEST_STACK: 'true', ACCEPTANCE_STACK: 'true', TEST_PUBLISH: publish, ACCEPTANCE_PUBLISH: publish,
    }),
    ...(!test && { TEST_STACK: 'false', ACCEPTANCE_STACK: 'false' }),
    EXECUTION_MODE: executionMode,
    DOTENV_CONFIG_PATH: envFile,
    STACK_ENV_FILE: envFile,
    WORKER_PORT: String(workerPort),
    N8N_HOST_PORT: String(n8nPort),
    CHROME_CDP_URL: chromeUrl,
  };
  return { env, envFile, executionMode, stackDir, composeProject: test ? 'douyin-shangjia-test-' + profile : 'douyin-shangjia',
    workerUrl, n8nUrl, chromeUrl, chromePort };
}

export function acceptanceEnv(file = defaultEnvFile) {
  return loadStackEnv({ file, test: true });
}

export function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error('请在环境配置中填写 ' + key);
  return value;
}

export function validateWorkerEnv(env: NodeJS.ProcessEnv, mode = parseExecutionMode(env.EXECUTION_MODE)) {
  requireInternalToken(env.INTERNAL_API_TOKEN ?? '');
  if (mode !== 'mock' && /^your_.+_here$/.test(required(env, 'MIDSCENE_MODEL_API_KEY'))) {
    throw new Error('请填写有效的 MIDSCENE_MODEL_API_KEY');
  }
}
