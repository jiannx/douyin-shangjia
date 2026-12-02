import { execFile, spawn } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { acceptanceEnv, defaultEnvFile, required } from './acceptance-env.js';
import type { TaskStore } from '../src/store/task-store.js';
import { pipelineModules } from '../src/types.js';

const tsx = ['--import', 'tsx'];
const exec = promisify(execFile);
const usage = 'pnpm test:acceptance <config|n8n-up|n8n-import|n8n-down|worker|bridge|chrome|check|evidence|verify> [job-id] [--env path] [--published]';

function child(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(cmd, args, { env, stdio: 'inherit' });
    const onInterrupt = () => proc.kill('SIGINT');
    const onTerminate = () => proc.kill('SIGTERM');
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onTerminate);
    const removeHandlers = () => {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    };
    proc.once('error', error => { removeHandlers(); reject(error); });
    proc.once('exit', (code, signal) => {
      removeHandlers();
      if (code !== 0) process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
      resolve();
    });
  });
}

async function get(url: string, headers?: HeadersInit) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(new URL(url).pathname + ' HTTP ' + response.status);
  return response.json();
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'stage') {
    if (args.includes('--live')) {
      const envIndex = args.indexOf('--env');
      const envAssignment = args.find(arg => arg.startsWith('--env='));
      const file = envIndex < 0 ? envAssignment?.slice('--env='.length) ?? defaultEnvFile : args[envIndex + 1];
      if (!file || file.startsWith('--')) throw new Error('--env 需要验收配置文件路径');
      const { env } = await acceptanceEnv(file);
      return child(process.execPath, [...tsx, 'scripts/verify-stage.ts', ...args], env);
    }
    return child(process.execPath, [...tsx, 'scripts/verify-stage.ts', ...args]);
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { env: { type: 'string' }, published: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (!command || values.help || command === '--help') { console.log(usage); return; }
  const jobId = positionals[0];
  const needsJob = command === 'evidence' || command === 'verify';
  if (needsJob ? positionals.length !== 1 || !/^job_[a-f0-9-]{36}$/.test(jobId) : positionals.length > 0) throw new Error(usage);

  const { env, stackDir, composeProject, workerUrl, gatewayUrl, n8nUrl, chromeUrl, chromePort } = await acceptanceEnv(values.env ?? defaultEnvFile);
  const compose = ['compose', '--env-file', env.STACK_ENV_FILE!, '-p', composeProject];
  await mkdir(stackDir, { recursive: true });
  switch (command) {
    case 'config':
      return child('docker', [...compose, 'config', '--quiet'], env);
    case 'n8n-up':
      return child('docker', [...compose, 'up', '-d'], env);
    case 'n8n-import':
      return child('bash', ['scripts/import-n8n-workflows.sh', ...compose.slice(1)], env);
    case 'n8n-down':
      return child('docker', [...compose, 'down'], env);
    case 'worker':
      required(env, 'INTERNAL_API_TOKEN');
      if (env.EXECUTION_MODE === 'live') {
        required(env, 'ANDROID_DEVICE_ID');
        required(env, 'MIDSCENE_MODEL_API_KEY');
      }
      return child(process.execPath, [...tsx, 'src/server.ts'], env);
    case 'bridge':
      for (const key of ['INTERNAL_API_TOKEN', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_ALLOWED_CHAT_IDS']) required(env, key);
      return child(process.execPath, [...tsx, 'src/feishu/server.ts'], env);
    case 'chrome':
      return child(env.CHROME_BIN ?? (process.platform === 'darwin'
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome'), [
          '--user-data-dir=' + path.join(stackDir, 'chrome'),
          '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + chromePort, 'about:blank',
        ], env);
    case 'check': {
      const checks: Array<[string, () => Promise<unknown>]> = [
        ['Worker', () => get(workerUrl + '/health')],
        ['飞书网关', () => get(gatewayUrl + '/health')],
        ['n8n', () => get(n8nUrl + '/healthz')],
      ];
      if (env.EXECUTION_MODE === 'live') {
        checks.push(['Chrome CDP', () => get(chromeUrl + '/json/version')]);
        checks.push(['ADB', async () => {
          const serial = required(env, 'ANDROID_DEVICE_ID');
          const result = await exec('adb', ['-s', serial, 'get-state'], { env, timeout: 5000 });
          if (result.stdout.trim() !== 'device') throw new Error('所选设备未就绪');
        }]);
      }
      const statuses = await Promise.allSettled(checks.map(([, check]) => check()));
      statuses.forEach((status, i) => console.log(checks[i][0] + (status.status === 'fulfilled' ? ' OK' : ' 未就绪')));
      if (statuses.some(status => status.status === 'rejected')) process.exitCode = 1;
      return;
    }
    case 'evidence':
    case 'verify': {
      if (command === 'verify') {
        const health = await get(workerUrl + '/health');
        if (health.mode !== 'live' || env.EXECUTION_MODE !== 'live') throw new Error('完整真机验收需要 live Worker');
      }
      const detail: NonNullable<ReturnType<TaskStore['describeJob']>> = await get(workerUrl + '/internal/jobs/' + jobId, {
        'X-Worker-Token': required(env, 'INTERNAL_API_TOKEN'),
      });
      const captureDir = path.join(env.CAPTURE_DIR!, jobId);
      const files = await readdir(captureDir).catch(() => []);
      const output = path.join(stackDir, jobId + '-evidence.json');
      await writeFile(output, JSON.stringify({ ...detail, artifacts: files.map(file => path.join(captureDir, file)) }, null, 2));
      console.log(output);
      if (command === 'evidence') return;

      const succeeded = new Set(detail.steps.filter(step => step.status === 'done').map(step => step.module_name));
      const missing = pipelineModules.filter(module => !succeeded.has(module));
      const hasDrafts = detail.batches.length > 0 && detail.batches.every(batch => batch.draft_success_count > 0);
      const published = detail.job.status === 'done' && succeeded.has('M5b_Publish') && detail.batches.every(batch => {
        const approved = JSON.parse(batch.report_json ?? '{}').draft_ids;
        const verified = detail.verified_publications.find(result => result.batch_id === batch.batch_id)?.draft_ids;
        return batch.status === 'published' && batch.confirmed_by === detail.job.owner_id &&
          Array.isArray(approved) && approved.length === batch.draft_success_count &&
          verified?.length === approved.length && approved.every(id => verified.includes(id));
      });
      const binding: { message_id?: string } = await get(gatewayUrl + '/internal/jobs/' + jobId + '/message', {
        'X-Worker-Token': required(env, 'INTERNAL_API_TOKEN'),
      });
      if (!binding.message_id || !detail.items.some(item => item.pdd_floor_price !== null) || !hasDrafts || missing.length ||
          (values.published ? !published : !['awaiting_publish_confirm', 'done'].includes(detail.job.status))) {
        throw new Error('全链路证据不完整，检查已完成阶段、飞书消息 ID、有效底价和 ERP 批次。' +
          (missing.length ? ' 缺少阶段 ' + missing.join('、') : ''));
      }
      console.log(values.published ? '真机闭环已核对至 ERP 上架' : '真机闭环已核对至草稿审批');
      return;
    }
    default: throw new Error(usage);
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
