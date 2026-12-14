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
import { assertTestEnvFile, defaultEnvFile, loadWorkerEnv, validateWorkerEnv } from './acceptance-env.js';

const usage = `pnpm start [--test | --env <path>] [--mode mock|web-live|live] [--with-chrome]
pnpm dev [--test | --env <path>] [--mode mock|web-live|live] [--with-chrome]
pnpm status [--test | --env <path>]
pnpm init:env [--test | --env <path>]
pnpm test:stage <M1|M2|M3|M4|M5a|M5b> [...]
pnpm test:acceptance <start|chrome|config|status|evidence|verify> [job_id] [--env <path>] [--published]`;

const exec = promisify(execFile);
type WorkerEnvironment = Awaited<ReturnType<typeof loadWorkerEnv>>;

export function parseWorkerArgs(argv: string[]) {
  const [command, ...args] = argv.filter(arg => arg !== '--');
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, strict: false, tokens: true,
    options: { test: { type: 'boolean' }, env: { type: 'string' }, mode: { type: 'string' },
      'with-chrome': { type: 'boolean' },
      published: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  for (const token of tokens) {
    if (token.kind === 'option' && ['env', 'mode'].includes(token.name) &&
        (!token.value || token.value.startsWith('--'))) throw new Error(token.rawName + ' 缺少参数值');
  }
  const delegated = command === 'test' && positionals[0] === 'stage';
  const consumed = new Set<number>();
  const workerOptions = new Set(['test', 'env', 'mode', 'with-chrome', 'published']);
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (workerOptions.has(token.name)) {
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
    withChrome: values['with-chrome'] === true, published: values.published === true,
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

export async function initWorkerEnv({ file, test, cwd = process.cwd() }: { file: string; test: boolean; cwd?: string }) {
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
  const runtime = await loadWorkerEnv({ file, test, cwd });
  requireInternalToken(runtime.env.INTERNAL_API_TOKEN ?? '');
  if (runtime.executionMode !== 'mock' && /^your_.+_here$/.test(runtime.env.MIDSCENE_MODEL_API_KEY?.trim() ?? '')) {
    console.log('请在 .env 填写 MIDSCENE_MODEL_API_KEY 后再运行 pnpm start');
  }
  console.log(`配置校验通过（${runtime.executionMode}）`);
}

export function startProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  graceMs = 4_000,
) {
  signal?.throwIfAborted();
  const grouped = process.platform !== 'win32';
  const proc = spawn(command, args, { env, stdio: 'inherit', detached: grouped });
  let settled = false;
  let escalateTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = (value: NodeJS.Signals) => {
    if (!proc.pid) return;
    try {
      if (grouped) process.kill(-proc.pid, value);
      else proc.kill(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const forceStop = () => {
    clearTimeout(escalateTimer);
    escalateTimer = undefined;
    if (!settled) kill('SIGKILL');
  };
  const stop = () => {
    if (settled) return;
    kill('SIGTERM');
    if (!escalateTimer) {
      escalateTimer = setTimeout(forceStop, graceMs);
      escalateTimer.unref();
    }
  };
  signal?.addEventListener('abort', stop, { once: true });
  const exited = new Promise<number>((resolve, reject) => {
    proc.once('error', error => {
      settled = true;
      clearTimeout(escalateTimer);
      escalateTimer = undefined;
      reject(error);
    });
    proc.once('close', (code, stopSignal) => {
      settled = true;
      clearTimeout(escalateTimer);
      escalateTimer = undefined;
      resolve(code ?? (stopSignal === 'SIGINT' ? 130 : 143));
    });
  }).finally(() => signal?.removeEventListener('abort', stop));
  // A background child can fail before the foreground command reaches its wait.
  void exited.catch(() => {});
  return { exited, stop, forceStop };
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal, graceMs = 4_000) {
  return startProcess(command, args, env, signal, graceMs);
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const code = await start(command, args, env, signal).exited;
  if (code !== 0) throw new Error(`${command} ${args[0] ?? ''} 退出（${code}）`);
}

function script(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return run(process.execPath, ['--import', 'tsx', file, ...args], env, signal);
}

function startWorker(runtime: WorkerEnvironment, watch: boolean, signal: AbortSignal) {
  const args = watch
    ? ['node_modules/tsx/dist/cli.mjs', 'watch', '--include', 'src', '--include', 'schema.sql', 'src/server.ts']
    : ['--import', 'tsx', 'src/server.ts'];
  const startupId = randomUUID();
  const env = { ...runtime.env, WORKER_START_ID: startupId, WORKER_PARENT_PID: String(process.pid) };
  return { ...start(process.execPath, args, env, signal), startupId };
}

async function checkWorkerPort(runtime: WorkerEnvironment) {
  const port = Number(runtime.env.WORKER_PORT);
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

async function startChrome(runtime: WorkerEnvironment, signal?: AbortSignal) {
  const profile = path.join(runtime.dataDir, 'chrome');
  await mkdir(profile, { recursive: true });
  const chrome = runtime.env.CHROME_BIN ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  return start(chrome, ['--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + runtime.chromePort, '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', 'about:blank'], runtime.env, signal, 3_000);
}

async function get(url: string, signal: AbortSignal, headers?: HeadersInit) {
  const response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  if (!response.ok) throw new Error(new URL(url).pathname + ' HTTP ' + response.status);
  return response.json();
}

async function checkWorker(runtime: WorkerEnvironment, signal: AbortSignal, startupId?: string) {
  const health = await get(runtime.workerUrl + '/health', signal);
  if (startupId && health.startup_id !== startupId) throw new Error('本次启动的 Worker 尚未就绪');
  if (health.ok !== true || health.mode !== runtime.executionMode) {
    throw new Error(`Worker 模式需要 ${runtime.executionMode}，当前为 ${health.mode ?? '未知'}`);
  }
  if (health.job_orchestrator !== 'worker') throw new Error('当前 Worker 版本未启用内置任务编排');
}

async function checkChrome(runtime: WorkerEnvironment, signal: AbortSignal) {
  const version = await get(runtime.chromeUrl + '/json/version', signal);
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

async function status(runtime: WorkerEnvironment, signal: AbortSignal) {
  const checks: Array<[string, () => unknown]> = [
    ['配置', () => validateWorkerEnv(runtime.env, runtime.executionMode)],
    ['Worker', () => checkWorker(runtime, signal)],
  ];
  if (runtime.executionMode !== 'mock') checks.push(['Chrome CDP', () => checkChrome(runtime, signal)]);
  if (runtime.executionMode === 'live') {
    checks.push(['ADB', async () => {
      const configuredId = runtime.env.ANDROID_DEVICE_ID?.trim();
      if (configuredId) {
        const { stdout } = await exec('adb', ['-s', configuredId, 'get-state'],
          { env: runtime.env, timeout: 5000, signal });
        if (stdout.trim() !== 'device') throw new Error('所选设备未就绪');
      } else {
        const { stdout } = await exec('adb', ['devices'], { env: runtime.env, timeout: 5000, signal });
        resolveAdbDeviceId(undefined, stdout);
      }
    }]);
  }
  const results = await Promise.allSettled(checks.map(async ([, check]) => check()));
  results.forEach((result, index) => console.log(checks[index][0] +
    (result.status === 'fulfilled' ? ' OK' : ' 未就绪 · ' + result.reason.message)));
  if (results.some(result => result.status === 'rejected')) throw new Error('运行环境未就绪');
}

async function evidence(runtime: WorkerEnvironment, command: string, jobId: string, publish: boolean, signal: AbortSignal) {
  const { env, dataDir, workerUrl } = runtime;
  if (command === 'verify') {
    const health = await get(workerUrl + '/health', signal);
    if (health.ok !== true || !['web-live', 'live'].includes(health.mode)) throw new Error('全链路验收需要 web-live 或 live Worker');
  }
  const internalHeaders = { 'X-Worker-Token': requireInternalToken(env.INTERNAL_API_TOKEN ?? '') };
  type JobDetail = NonNullable<ReturnType<TaskStore['describeJob']>>;
  const detail: JobDetail = await get(workerUrl + '/internal/jobs/' + jobId, signal, internalHeaders);
  await mkdir(dataDir, { recursive: true });
  const captureDir = path.join(env.CAPTURE_DIR!, jobId);
  const files = await readdir(captureDir).catch(() => []);
  const childDetails = detail.job.fanout_config
    ? await Promise.all(detail.child_jobs.map(child =>
        get(workerUrl + '/internal/jobs/' + child.job.job_id, signal, internalHeaders) as Promise<JobDetail>))
    : [];
  const childArtifacts = (await Promise.all(childDetails.map(async child => {
    const childDir = path.join(env.CAPTURE_DIR!, child.job.job_id);
    const childFiles = await readdir(childDir).catch(() => []);
    return childFiles.map(file => path.join(childDir, file));
  }))).flat();
  const output = path.join(dataDir, jobId + '-evidence.json');
  await writeFile(output, JSON.stringify({
    ...detail,
    ...(childDetails.length ? { child_details: childDetails } : {}),
    artifacts: [...files.map(file => path.join(captureDir, file)), ...childArtifacts],
  }, null, 2));
  console.log(output);
  if (command === 'evidence') return;

  const verifyBatches = (targetDetail: JobDetail, succeeded: Set<string>) => {
    const hasDrafts = targetDetail.batches.length > 0 && targetDetail.batches.every(batch => batch.draft_success_count > 0);
    const published = targetDetail.job.status === 'done' && succeeded.has('M5b_Publish') && targetDetail.batches.every(batch => {
      const auth = targetDetail.publish_authorizations.find(a => a.batch_id === batch.batch_id);
      const approved = auth?.draft_ids ?? JSON.parse(batch.report_json ?? '{}').draft_ids;
      const verified = targetDetail.verified_publications.find(result => result.batch_id === batch.batch_id)?.draft_ids;
      return batch.status === 'published' && batch.confirmed_by === targetDetail.job.owner_id &&
        Array.isArray(approved) && approved.length > 0 &&
        verified?.length === approved.length && approved.every((id: string) => verified.includes(id));
    });
    return { hasDrafts, published };
  };

  if (detail.job.fanout_config) {
    const parentSucceeded = new Set(detail.steps.filter(step => step.status === 'done').map(step => String(step.module_name)));
    const missingParent = detail.job.pipeline.map(step => step.module).filter(module => !parentSucceeded.has(module));
    if (!detail.items.some(item => item.pdd_floor_price !== null) || missingParent.length ||
        childDetails.length !== detail.job.fanout_config.target_shop_ids.length) {
      throw new Error('多店铺母任务证据不完整，检查共享阶段、有效底价和分店铺子任务数量。' +
        (missingParent.length ? ' 缺少阶段 ' + missingParent.join('、') : ''));
    }
    for (const childDetail of childDetails) {
      const childSucceeded = new Set(childDetail.steps.filter(step => step.status === 'done').map(step => String(step.module_name)));
      const missingChild = childDetail.job.pipeline.map(step => step.module).filter(module => !childSucceeded.has(module));
      const { hasDrafts, published } = verifyBatches(childDetail, childSucceeded);
      if (!hasDrafts || missingChild.length ||
          (publish ? !published : !['awaiting_publish_confirm', 'done'].includes(childDetail.job.status))) {
        throw new Error(`目标店铺 ${childDetail.job.target_shop_id ?? childDetail.job.job_id} 全链路证据不完整。` +
          (missingChild.length ? ' 缺少阶段 ' + missingChild.join('、') : ''));
      }
    }
    console.log(publish ? '多店铺全链路已核对至 ERP 上架' : '多店铺全链路已核对至草稿审批');
    return;
  }

  const succeeded = new Set(detail.steps.filter(step => step.status === 'done').map(step => String(step.module_name)));
  const missing = pipelineModules.filter(module => !succeeded.has(module));
  const { hasDrafts, published } = verifyBatches(detail, succeeded);
  if (!detail.items.some(item => item.pdd_floor_price !== null) || !hasDrafts || missing.length ||
      (publish ? !published : !['awaiting_publish_confirm', 'done'].includes(detail.job.status))) {
    throw new Error('全链路证据不完整，检查已完成阶段、有效底价和 ERP 批次。' +
      (missing.length ? ' 缺少阶段 ' + missing.join('、') : ''));
  }
  console.log(publish ? '全链路已核对至 ERP 上架' : '全链路已核对至草稿审批');
  return;
}


export async function main(argv = process.argv.slice(2)) {
  const args = parseWorkerArgs(argv);
  const { command, positionals: [subcommand, jobId], passThrough } = args;
  if (args.help) { console.log(usage); return; }
  const delegated = command === 'test' && subcommand === 'stage';
  const expected = command !== 'test' ? 0 : ['evidence', 'verify'].includes(subcommand) ? 2 : 1;
  if (!delegated && args.positionals.length !== expected) throw new Error(usage);
  const controller = new AbortController();
  const { signal } = controller;
  const managedChildren = new Set<ReturnType<typeof start>>();
  const track = <T extends ReturnType<typeof start>>(child: T): T => {
    managedChildren.add(child);
    void child.exited.finally(() => managedChildren.delete(child));
    return child;
  };
  let stopping = false;
  const onSignal = (sig: NodeJS.Signals) => {
    const code = sig === 'SIGINT' ? 130 : 143;
    if (stopping) {
      for (const child of managedChildren) child.forceStop();
      process.exit(code);
    }
    stopping = true;
    process.exitCode = code;
    if (['start', 'dev', 'chrome'].includes(command)) {
      console.log('正在停止服务（再次按 Ctrl+C 强制退出）...');
    }
    controller.abort();
  };
  const onInterrupt = () => onSignal('SIGINT');
  const onTerminate = () => onSignal('SIGTERM');
  const onHangup = () => onSignal('SIGHUP');
  const onExit = () => {
    for (const child of managedChildren) child.forceStop();
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  process.on('SIGHUP', onHangup);
  process.on('exit', onExit);
  try {
    if (command === 'init') return await initWorkerEnv(args);
    if (command === 'test' && subcommand === 'base') return await run('pnpm', ['check'], process.env, signal);
    if (command === 'test' && subcommand === 'stage') {
      const stageArgs = passThrough.slice(passThrough.indexOf('stage') + 1);
      const env = stageArgs.includes('--live') ? (await loadWorkerEnv(args)).env : process.env;
      return await script('scripts/verify-stage.ts', stageArgs, env, signal);
    }
    if (command === 'test' && !['evidence', 'verify'].includes(subcommand)) throw new Error(usage);
    if (!['start', 'dev', 'status', 'config', 'chrome', 'test'].includes(command)) throw new Error(usage);
    const runtime = await loadWorkerEnv(args);
    const { env } = runtime;
    switch (command) {
      case 'config':
        return validateWorkerEnv(env, runtime.executionMode);
      case 'status':
        return await status(runtime, signal);
      case 'chrome': {
        const chrome = track(await startChrome(runtime, signal));
        const code = await chrome.exited;
        if (code !== 0 && !signal.aborted) throw new Error(`Chrome 退出（${code}）`);
        return;
      }
      case 'start':
      case 'dev': {
        validateWorkerEnv(env, runtime.executionMode);
        await checkWorkerPort(runtime);
        let chrome: Awaited<ReturnType<typeof startChrome>> | undefined;
        try {
          if (args.withChrome || runtime.executionMode !== 'mock') {
            if (!await checkChrome(runtime, signal).then(() => true, () => false)) {
              // Stop Chrome in finally after Worker disconnects so CDP shutdown does not hang.
              chrome = track(await startChrome(runtime));
              await waitReady(() => checkChrome(runtime, signal), 'Chrome CDP', chrome, signal);
            }
          }
          const worker = track(startWorker(runtime, command === 'dev', signal));
          try {
            await waitReady(() => checkWorker(runtime, signal, worker.startupId), 'Worker', worker, signal);
            console.log(`Dashboard ${runtime.workerUrl}/dashboard`);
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
        if (args.positionals.length !== 2 || !/^job_[a-f0-9-]{36}$/.test(jobId)) throw new Error(usage);
        return await evidence(runtime, subcommand, jobId, args.published, signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    process.off('SIGHUP', onHangup);
    process.off('exit', onExit);
  }
}

export function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(reportError);
}
