import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, parseEnv, promisify } from 'node:util';
import { parseExecutionMode } from '../src/domain/execution-mode.js';
import { requireInternalToken } from '../src/internal-token.js';
import type { TaskStore } from '../src/store/task-store.js';
import { pipelineModules } from '../src/types.js';
import { assertTestEnvFile, defaultEnvFile, loadStackEnv, validateWorkerEnv } from './acceptance-env.js';

const usage = `pnpm stack <command> [--test | --env <path>]
  init
  up [--watch] [--with-chrome] [--mode mock|web-live|live]
  status | down
  worker [--watch] [--mode mock|web-live|live]
  chrome
  n8n <subcommand> [...]
  test base
  test docker [--down]
  test stage <M1|M2|M3|M4|M5a|M5b> [...]
  test evidence <job_id>
  test verify <job_id> [--published]`;

const exec = promisify(execFile);
type Stack = Awaited<ReturnType<typeof loadStackEnv>>;

export function parseStackArgs(argv: string[]) {
  const [command, ...args] = argv.filter(arg => arg !== '--');
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, strict: false, tokens: true,
    options: { test: { type: 'boolean' }, env: { type: 'string' }, mode: { type: 'string' },
      watch: { type: 'boolean' }, 'with-chrome': { type: 'boolean' }, down: { type: 'boolean' },
      published: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  for (const token of tokens) {
    if (token.kind === 'option' && ['env', 'mode'].includes(token.name) &&
        (!token.value || token.value.startsWith('--'))) throw new Error(token.rawName + ' 缺少参数值');
  }
  const delegated = command === 'n8n' || (command === 'test' && positionals[0] === 'stage');
  const consumed = new Set<number>();
  const stackOptions = new Set(['test', 'env', 'mode', 'watch', 'with-chrome', 'down', 'published']);
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (stackOptions.has(token.name)) {
      consumed.add(token.index);
      if (token.value !== undefined && !token.inlineValue) consumed.add(token.index + 1);
    } else if (!delegated && token.name !== 'help') {
      throw new Error('未知选项 ' + token.rawName);
    }
  }
  const test = values.test === true || typeof values.env === 'string' || command === 'test';
  return {
    command, positionals, passThrough: args.filter((_, index) => !consumed.has(index)),
    test, file: typeof values.env === 'string' ? values.env : test ? defaultEnvFile : '.env',
    mode: typeof values.mode === 'string' ? parseExecutionMode(values.mode) : undefined,
    help: !command || command === '--help' || command === '-h' || (values.help === true && !delegated),
    watch: values.watch === true, withChrome: values['with-chrome'] === true,
    down: values.down === true, published: values.published === true,
  };
}

export function parseAdbDevices(output: string): string[] {
  return output.split(/\r?\n/).slice(1).flatMap(line => {
    const match = line.trim().match(/^(\S+)\s+device$/);
    return match ? [match[1]] : [];
  });
}

export function resolveAdbDeviceId(configuredId: string | undefined, output: string): string {
  const id = configuredId?.trim();
  if (id) return id;
  const devices = parseAdbDevices(output);
  if (devices.length === 0) throw new Error('未检测到已连接的 Android 真机，请连接并授权 ADB');
  if (devices.length > 1) {
    throw new Error(`检测到多台已连接的 Android 真机：${devices.join('、')}；请在环境配置中填写 ANDROID_DEVICE_ID 指定目标设备`);
  }
  return devices[0];
}

export async function initStack({ file, test, cwd = process.cwd() }: { file: string; test: boolean; cwd?: string }) {
  if (test) await assertTestEnvFile(file, cwd);
  const target = path.resolve(cwd, file);
  const existing = await readFile(target, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const template = test ? '.env.test.example' : '.env.example';
  const contents = existing ?? await readFile(new URL('../' + template, import.meta.url), 'utf8');
  let token = parseEnv(contents).INTERNAL_API_TOKEN;
  try {
    requireInternalToken(token ?? '');
  } catch {
    token = randomBytes(32).toString('hex');
    const assignment = 'INTERNAL_API_TOKEN=' + token;
    // Replace token assignments only. Preserve comments and all other settings.
    const pattern = /^([ \t]*(?:export[ \t]+)?INTERNAL_API_TOKEN[ \t]*=[ \t]*)(?:"[^"]*"|'[^']*'|`[^`]*`|[^\r\n#]*?)([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/gm;
    const updated = pattern.test(contents) ? contents.replace(pattern, (_, prefix, suffix) => prefix + token + suffix)
      : contents + (contents.endsWith('\n') || contents === '' ? '' : '\n') + assignment + '\n';
    await writeFile(target, updated, { mode: 0o600, flag: existing === undefined ? 'wx' : 'w' });
  }
  console.log(`${file} ${existing === undefined ? '已创建' : '已保留现有设置'}`);
  const stack = await loadStackEnv({ file, test, cwd });
  requireInternalToken(stack.env.INTERNAL_API_TOKEN ?? '');
  if (stack.executionMode !== 'mock' && /^your_.+_here$/.test(stack.env.MIDSCENE_MODEL_API_KEY?.trim() ?? '')) {
    console.log('请在 .env 填写 MIDSCENE_MODEL_API_KEY 后再运行 pnpm stack up');
  }
  console.log(`配置校验通过（${stack.executionMode}）`);
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const grouped = process.platform !== 'win32';
  const proc = spawn(command, args, { env, stdio: 'inherit', detached: grouped });
  const kill = (value: NodeJS.Signals) => {
    if (!proc.pid) return;
    try {
      if (grouped) process.kill(-proc.pid, value);
      else proc.kill(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const abort = () => kill('SIGTERM');
  signal?.addEventListener('abort', abort, { once: true });
  const exited = new Promise<number>((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, stopSignal) => resolve(code ?? (stopSignal === 'SIGINT' ? 130 : 143)));
  }).finally(() => signal?.removeEventListener('abort', abort));
  // A background child can fail before the foreground command reaches its wait.
  void exited.catch(() => {});
  return { exited, stop: abort };
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const code = await start(command, args, env, signal).exited;
  if (code !== 0) throw new Error(`${command} ${args[0] ?? ''} 退出（${code}）`);
}

function script(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return run(process.execPath, ['--import', 'tsx', file, ...args], env, signal);
}

function n8n(stack: Stack, args: string[], signal: AbortSignal) {
  if (args.some(arg => /^(--env-file|--project-name|--file)(=|$)|^-[pf]/.test(arg))) {
    throw new Error('请用 --test 或 --env <path> 选择运行环境');
  }
  return script('scripts/n8n-docker.ts', ['--env-file', stack.envFile, '-p', stack.composeProject, ...args], stack.env, signal);
}

function startWorker(stack: Stack, watch: boolean, signal: AbortSignal) {
  const args = watch ? ['node_modules/tsx/dist/cli.mjs', 'watch', 'src/server.ts'] : ['--import', 'tsx', 'src/server.ts'];
  const startupId = randomUUID();
  const env = { ...stack.env, STACK_WORKER_START_ID: startupId };
  return { ...start(process.execPath, args, env, signal), startupId };
}

async function checkWorkerPort(stack: Stack) {
  const port = Number(stack.env.WORKER_PORT);
  const probe = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, () => probe.close(error => error ? reject(error) : resolve()));
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(`Worker 端口 ${port} 已被占用，请先停止使用该端口的进程再启动。`, { cause: error });
    }
    throw error;
  }
}

async function startChrome(stack: Stack, signal: AbortSignal) {
  const profile = path.join(stack.stackDir, 'chrome');
  await mkdir(profile, { recursive: true });
  const chrome = stack.env.CHROME_BIN ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  return start(chrome, ['--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + stack.chromePort, '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', 'about:blank'], stack.env, signal);
}

async function get(url: string, signal: AbortSignal, headers?: HeadersInit) {
  const response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  if (!response.ok) throw new Error(new URL(url).pathname + ' HTTP ' + response.status);
  return response.json();
}

async function checkWorker(stack: Stack, signal: AbortSignal, startupId?: string) {
  const health = await get(stack.workerUrl + '/health', signal);
  if (startupId && health.startup_id !== startupId) throw new Error('本次启动的 Worker 尚未就绪');
  if (health.ok !== true || health.mode !== stack.executionMode) {
    throw new Error(`Worker 模式需要 ${stack.executionMode}，当前为 ${health.mode ?? '未知'}`);
  }
}

async function checkChrome(stack: Stack, signal: AbortSignal) {
  const version = await get(stack.chromeUrl + '/json/version', signal);
  if (!version.webSocketDebuggerUrl) throw new Error('Chrome CDP 未就绪');
}

async function waitReady(check: () => Promise<unknown>, name: string, child: ReturnType<typeof start>, signal: AbortSignal) {
  const ready = new AbortController();
  const waiting = AbortSignal.any([signal, ready.signal]);
  try {
    await Promise.race([
      (async () => {
        for (let attempt = 0; attempt < 60; attempt += 1) {
          waiting.throwIfAborted();
          if (await check().then(() => true, () => false)) return;
          await delay(500, undefined, { signal: waiting });
        }
        throw new Error(name + ' 未就绪');
      })(),
      child.exited.then(code => { throw new Error(`${name} 在就绪前退出（${code}）`); }),
    ]);
  } finally {
    ready.abort();
  }
}

async function status(stack: Stack, signal: AbortSignal, legacy: boolean) {
  const checks: Array<[string, () => unknown]> = [
    ['配置', () => validateWorkerEnv(stack.env, stack.executionMode)],
    ['n8n', () => legacy ? get(stack.n8nUrl + '/healthz', signal) : n8n(stack, ['status'], signal)],
    ['Worker', () => checkWorker(stack, signal)],
  ];
  if (stack.executionMode !== 'mock') checks.push(['Chrome CDP', () => checkChrome(stack, signal)]);
  if (stack.executionMode === 'live') {
    checks.push(['ADB', async () => {
      const configuredId = stack.env.ANDROID_DEVICE_ID?.trim();
      if (configuredId) {
        const { stdout } = await exec('adb', ['-s', configuredId, 'get-state'],
          { env: stack.env, timeout: 5000, signal });
        if (stdout.trim() !== 'device') throw new Error('所选设备未就绪');
      } else {
        const { stdout } = await exec('adb', ['devices'], { env: stack.env, timeout: 5000, signal });
        resolveAdbDeviceId(undefined, stdout);
      }
    }]);
  }
  const results = await Promise.allSettled(checks.map(async ([, check]) => check()));
  results.forEach((result, index) => console.log(checks[index][0] +
    (result.status === 'fulfilled' ? ' OK' : ' 未就绪 · ' + result.reason.message)));
  if (results.some(result => result.status === 'rejected')) throw new Error('运行环境未就绪');
}

async function evidence(stack: Stack, command: string, jobId: string, publish: boolean, signal: AbortSignal) {
  const { env, stackDir, workerUrl } = stack;
  if (command === 'verify') {
    const health = await get(workerUrl + '/health', signal);
    if (health.ok !== true || !['web-live', 'live'].includes(health.mode)) throw new Error('全链路验收需要 web-live 或 live Worker');
  }
  const detail: NonNullable<ReturnType<TaskStore['describeJob']>> = await get(workerUrl + '/internal/jobs/' + jobId, signal, {
    'X-Worker-Token': requireInternalToken(env.INTERNAL_API_TOKEN ?? ''),
  });
  await mkdir(stackDir, { recursive: true });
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
  if (!detail.items.some(item => item.pdd_floor_price !== null) || !hasDrafts || missing.length ||
      (publish ? !published : !['awaiting_publish_confirm', 'done'].includes(detail.job.status))) {
    throw new Error('全链路证据不完整，检查已完成阶段、有效底价和 ERP 批次。' +
      (missing.length ? ' 缺少阶段 ' + missing.join('、') : ''));
  }
  console.log(publish ? '全链路已核对至 ERP 上架' : '全链路已核对至草稿审批');
  return;
}

async function dockerTest(stack: Stack, down: boolean, signal: AbortSignal) {
  validateWorkerEnv(stack.env, 'mock');
  const health = await get(stack.workerUrl + '/health', signal).catch(() => undefined);
  if (health && (health.ok !== true || health.mode !== 'mock')) throw new Error('Docker E2E 需要 mock Worker，请先停止当前 Worker');
  signal.throwIfAborted();
  let worker: ReturnType<typeof startWorker> | undefined;
  try {
    await n8n(stack, ['setup'], signal);
    if (!health) {
      const started = startWorker(stack, false, signal);
      worker = started;
      await waitReady(() => checkWorker(stack, signal, started.startupId), 'Worker', started, signal);
    }
    await script('scripts/e2e-n8n-mock.ts', [], stack.env, signal);
  } finally {
    worker?.stop();
    await worker?.exited.catch(() => {});
    if (down) await n8n(stack, ['down'], new AbortController().signal);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseStackArgs(argv);
  const { command, positionals: [subcommand, jobId], passThrough } = args;
  if (args.help) { console.log(usage); return; }
  const delegated = command === 'n8n' || (command === 'test' && subcommand === 'stage');
  const expected = command !== 'test' ? 0 : ['evidence', 'verify'].includes(subcommand) ? 2 : 1;
  if (!delegated && args.positionals.length !== expected) throw new Error(usage);
  const controller = new AbortController();
  const { signal } = controller;
  const onInterrupt = () => { process.exitCode = 130; controller.abort(); };
  const onTerminate = () => { process.exitCode = 143; controller.abort(); };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  process.once('SIGHUP', onTerminate);
  try {
    if (command === 'init') return await initStack(args);
    if (command === 'test' && subcommand === 'base') return await run('pnpm', ['check'], process.env, signal);
    if (command === 'test' && subcommand === 'stage') {
      const stageArgs = passThrough.slice(passThrough.indexOf('stage') + 1);
      const env = stageArgs.includes('--live') ? (await loadStackEnv(args)).env : process.env;
      return await script('scripts/verify-stage.ts', stageArgs, env, signal);
    }
    if (command === 'n8n' && (!subcommand || subcommand === 'help' || passThrough.includes('--help') || passThrough.includes('-h'))) {
      return await script('scripts/n8n-docker.ts', ['--help'], process.env, signal);
    }
    if (command === 'test' && !['docker', 'evidence', 'verify'].includes(subcommand)) throw new Error(usage);
    if (!['up', 'status', 'check', 'config', 'down', 'worker', 'chrome', 'test', 'n8n'].includes(command)) throw new Error(usage);

    const stack = await loadStackEnv(command === 'test' && subcommand === 'docker' ? { ...args, mode: 'mock' } : args);
    const { env } = stack;
    switch (command) {
      case 'config':
        return await run('docker', ['compose', '--env-file', stack.envFile, '-p', stack.composeProject, 'config', '--quiet'], env, signal);
      case 'status':
      case 'check':
        return await status(stack, signal, command === 'check');
      case 'down':
        return await n8n(stack, ['down'], signal);
      case 'n8n':
        return await n8n(stack, passThrough, signal);
      case 'chrome': {
        const chrome = await startChrome(stack, signal);
        const code = await chrome.exited;
        if (code !== 0 && !signal.aborted) throw new Error(`Chrome 退出（${code}）`);
        return;
      }
      case 'worker':
      case 'up': {
        validateWorkerEnv(env, stack.executionMode);
        await checkWorkerPort(stack);
        let chrome: Awaited<ReturnType<typeof startChrome>> | undefined;
        try {
          if (command === 'up') {
            await n8n(stack, ['setup'], signal);
            if (args.withChrome || stack.executionMode !== 'mock') {
              if (!await checkChrome(stack, signal).then(() => true, () => false)) {
                chrome = await startChrome(stack, signal);
                await waitReady(() => checkChrome(stack, signal), 'Chrome CDP', chrome, signal);
              }
            }
          }
          const worker = startWorker(stack, args.watch, signal);
          try {
            await waitReady(() => checkWorker(stack, signal, worker.startupId), 'Worker', worker, signal);
            console.log(`Dashboard ${stack.workerUrl}/dashboard\nn8n ${stack.n8nUrl}/`);
            const code = await worker.exited;
            if (code !== 0 && !signal.aborted) throw new Error(`Worker 退出（${code}）`);
          } finally {
            worker.stop();
            await worker.exited.catch(() => {});
          }
        } finally {
          chrome?.stop();
          await chrome?.exited.catch(() => {});
        }
        return;
      }
      case 'test':
        if (subcommand === 'docker') return await dockerTest(stack, args.down, signal);
        if (args.positionals.length !== 2 || !/^job_[a-f0-9-]{36}$/.test(jobId)) throw new Error(usage);
        return await evidence(stack, subcommand, jobId, args.published, signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    process.off('SIGHUP', onTerminate);
  }
}

export function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(reportError);
}
