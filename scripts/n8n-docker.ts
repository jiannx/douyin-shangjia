import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { requireInternalToken } from '../src/internal-token.js';

const execFileAsync = promisify(execFile);

export const N8N_COMMANDS = [
  'setup',
  'up',
  'down',
  'restart',
  'import',
  'publish',
  'status',
  'logs',
  'pull',
  'reset',
] as const;

export type N8nCommand = (typeof N8N_COMMANDS)[number];

export interface ParsedCliArgs {
  help: boolean;
  command?: N8nCommand;
  envFileArg?: string;
  composeArgs: string[];
  noPublish: boolean;
  noWait: boolean;
  yes: boolean;
  extraArgs: string[];
}

export interface WorkflowEntry {
  id: string;
  name: string;
}

export interface WorkflowTemplate {
  file: string;
  name: string;
  data: Record<string, unknown>;
}

export interface WorkflowSyncPlan {
  payload: Array<Record<string, unknown>>;
  keptIdsByName: Map<string, string>;
  duplicatesToUnpublish: Array<{ id: string; name: string }>;
  duplicateWarnings: string[];
}

export interface EnvValidationResult {
  envFile: string;
  n8nHostPort: string;
  n8nDataDir: string;
  n8nUrl: string;
  n8nPublicUrl: string;
  tokenSha256: string;
}

const USAGE = [
  '用法: tsx scripts/n8n-docker.ts <command> [options]',
  '',
  '命令:',
  '  setup     一键准备 n8n：校验环境 → 启动容器 → 等待就绪 → 幂等导入并发布全部工作流 → 重载校验',
  '  up        启动或重建 n8n 容器（校验 Docker 与 .env，默认等待 /healthz 就绪）',
  '  down      停止并移除当前 Compose 容器',
  '  restart   强制重建 n8n 容器以同步最新 .env 并等待 /healthz 就绪',
  '  import    幂等导入 n8n/ 下全部工作流并默认自动发布（可用 --no-publish 仅导入）',
  '  publish   发布已导入工作流、按需同步 .env 重建/重启容器并校验 Webhook 激活状态',
  '  status    检查 Docker 引擎、容器健康、Token 一致性与工作流导入/发布状态',
  '  logs      查看 n8n 容器日志（默认 --tail=100 -f；可透传参数，如 -- --tail=50）',
  '  pull      拉取最新 n8n Docker 镜像',
  '  reset     清空本地 n8n 数据目录（危险操作，需显式传入 --yes）',
  '',
  '通用选项:',
  '  --env-file <path>      指定环境文件（默认读取 STACK_ENV_FILE 或 .env）',
  '  -p, --project-name     指定 Compose 项目名',
  '  -f, --file             指定 Compose 配置文件',
  '  --no-publish           仅用于 import：导入后不自动发布',
  '  --no-wait              仅用于 up/restart：不等待 /healthz 就绪',
  '  --yes                  仅用于 reset：确认清空本地 n8n 数据目录',
  '  -h, --help             显示帮助信息',
].join('\n');

const TRANSIENT_DOCKER_RE =
  /\bEOF\b|connection reset|connection refused|cannot connect to the docker daemon|error during connect|broken pipe/i;

export function isTransientDockerError(text: string): boolean {
  return TRANSIENT_DOCKER_RE.test(text);
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const composeArgs: string[] = [];
  const extraArgs: string[] = [];
  let command: N8nCommand | undefined;
  let envFileArg: string | undefined;
  let noPublish = false;
  let noWait = false;
  let yes = false;
  let help = false;

  const isCommand = (value: string): value is N8nCommand =>
    (N8N_COMMANDS as readonly string[]).includes(value);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;

    if ((arg === '-h' || arg === '--help') && command !== 'logs') {
      help = true;
      continue;
    }

    if (arg === '--env-file' || arg === '-p' || arg === '--project-name' || arg === '-f' || arg === '--file') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`${arg} 缺少参数值\n\n${USAGE}`);
      }
      composeArgs.push(arg, value);
      if (arg === '--env-file') envFileArg = value;
      i += 1;
      continue;
    }

    if (arg.startsWith('--env-file=')) {
      const value = arg.slice('--env-file='.length);
      if (!value) throw new Error(`--env-file 缺少路径\n\n${USAGE}`);
      composeArgs.push('--env-file', value);
      envFileArg = value;
      continue;
    }

    if (arg.startsWith('--project-name=')) {
      const value = arg.slice('--project-name='.length);
      if (!value) throw new Error(`--project-name 缺少名称\n\n${USAGE}`);
      composeArgs.push('--project-name', value);
      continue;
    }

    if (arg.startsWith('--file=')) {
      const value = arg.slice('--file='.length);
      if (!value) throw new Error(`--file 缺少路径\n\n${USAGE}`);
      composeArgs.push('--file', value);
      continue;
    }

    if (arg === '--no-publish') {
      noPublish = true;
      continue;
    }

    if (arg === '--no-wait') {
      noWait = true;
      continue;
    }

    if (arg === '--yes') {
      yes = true;
      continue;
    }

    if (command === 'logs') {
      extraArgs.push(arg);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`未知选项: ${arg}\n\n${USAGE}`);
    }

    if (!command) {
      if (!isCommand(arg)) {
        throw new Error(`未知命令: ${arg}\n\n${USAGE}`);
      }
      command = arg;
      continue;
    }

    throw new Error(`多余的参数: ${arg}\n\n${USAGE}`);
  }

  if (!help && !command) {
    throw new Error(`请指定子命令\n\n${USAGE}`);
  }

  return { help, command, envFileArg, composeArgs, noPublish, noWait, yes, extraArgs };
}

export function parseWorkflowList(output: string): WorkflowEntry[] {
  const entries: WorkflowEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const match = /^([A-Za-z0-9_-]+)\|(.+)$/.exec(line);
    if (!match) continue;
    entries.push({ id: match[1], name: match[2].trim() });
  }
  return entries;
}

export function planWorkflowSync(
  templates: WorkflowTemplate[],
  existing: WorkflowEntry[],
  activeIds: Set<string>,
): WorkflowSyncPlan {
  const existingByName = new Map<string, string[]>();
  for (const item of existing) {
    const ids = existingByName.get(item.name);
    if (ids) {
      ids.push(item.id);
    } else {
      existingByName.set(item.name, [item.id]);
    }
  }

  const payload: Array<Record<string, unknown>> = [];
  const keptIdsByName = new Map<string, string>();
  const duplicatesToUnpublish: Array<{ id: string; name: string }> = [];
  const duplicateWarnings: string[] = [];

  for (const template of templates) {
    const ids = existingByName.get(template.name) ?? [];
    if (ids.length === 0) {
      const cloned = { ...template.data };
      delete cloned.id;
      payload.push(cloned);
      continue;
    }

    const activeMatch = ids.find(id => activeIds.has(id));
    const keptId = activeMatch ?? ids[0];
    keptIdsByName.set(template.name, keptId);
    payload.push({ ...template.data, id: keptId });

    if (ids.length > 1) {
      const extras = ids.filter(id => id !== keptId);
      for (const extraId of extras) {
        duplicatesToUnpublish.push({ id: extraId, name: template.name });
      }
      duplicateWarnings.push(
        `发现同名重复工作流 "${template.name}"（共 ${ids.length} 条），保留 ${keptId}，将停用多余副本：${extras.join(', ')}`,
      );
    }
  }

  return { payload, keptIdsByName, duplicatesToUnpublish, duplicateWarnings };
}

export function resolveEnvFileAndValidate(options?: {
  envFileArg?: string;
  processEnv?: NodeJS.ProcessEnv;
  cwd?: string;
}): EnvValidationResult {
  const cwd = options?.cwd ?? process.cwd();
  const procEnv = options?.processEnv ?? process.env;
  const rawEnvPath = options?.envFileArg || procEnv.STACK_ENV_FILE || '.env';
  const envFile = path.resolve(cwd, rawEnvPath);

  if (!existsSync(envFile)) {
    throw new Error(
      `未找到环境配置文件: ${envFile}\n` +
        '修复步骤：\n' +
        '  1. cp .env.example .env\n' +
        '  2. 将 openssl rand -hex 32 的输出填入 INTERNAL_API_TOKEN',
    );
  }

  const settings = parseEnv(readFileSync(envFile, 'utf8'));
  let token: string;
  try {
    token = requireInternalToken(settings.INTERNAL_API_TOKEN);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${envFile} 配置无效：${reason}\n` +
        `请运行 openssl rand -hex 32 并将输出填入 ${envFile} 的 INTERNAL_API_TOKEN。`,
    );
  }

  const n8nHostPort = (procEnv.N8N_HOST_PORT || settings.N8N_HOST_PORT || '5678').trim();
  const n8nDataDirRaw = (procEnv.N8N_DATA_DIR || settings.N8N_DATA_DIR || './data/n8n').trim();
  const n8nDataDir = path.resolve(cwd, n8nDataDirRaw);
  const n8nUrl = `http://127.0.0.1:${n8nHostPort}`;
  const n8nPublicUrl = (
    procEnv.N8N_PUBLIC_URL ||
    settings.N8N_PUBLIC_URL ||
    `http://localhost:${n8nHostPort}/`
  ).trim();
  const tokenSha256 = createHash('sha256').update(token.trim()).digest('hex');

  return {
    envFile,
    n8nHostPort,
    n8nDataDir,
    n8nUrl,
    n8nPublicUrl,
    tokenSha256,
  };
}

export function assertSafeResetDir(targetDir: string, projectRoot = process.cwd()): string {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetDir);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const protectedDirs = new Set([
    resolvedRoot,
    path.join(resolvedRoot, 'data'),
    path.join(resolvedRoot, 'data', 'acceptance'),
    path.join(resolvedRoot, 'data', 'test'),
  ]);

  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || protectedDirs.has(resolvedTarget)) {
    throw new Error(`拒绝清理不安全的目录路径: ${resolvedTarget}（仅允许项目内独立的 n8n 数据子目录）`);
  }

  return resolvedTarget;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildComposeEnv(envFile?: string): NodeJS.ProcessEnv {
  if (!envFile) return process.env;
  return { ...process.env, STACK_ENV_FILE: envFile };
}

function extractCommandError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const errWithIo = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
  const parts = [errWithIo.message];
  if (errWithIo.stderr) parts.push(String(errWithIo.stderr));
  if (errWithIo.stdout) parts.push(String(errWithIo.stdout));
  return parts.join('\n').trim();
}

async function runCmd(
  cmd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; input?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  if (options.input !== undefined) {
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd, args, {
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      proc.stdout.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
      proc.stderr.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));
      proc.once('error', reject);
      proc.once('close', code => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          const err = new Error(`Command failed (${code}): ${cmd} ${args.join(' ')}`) as Error & {
            stdout: string;
            stderr: string;
          };
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        }
      });
      proc.stdin.end(options.input);
    });
  }

  const res = await execFileAsync(cmd, args, {
    env: options.env ?? process.env,
    timeout: options.timeout ?? 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
}

function runInherit(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { env, stdio: 'inherit' });
    const onSigint = () => proc.kill('SIGINT');
    const onSigterm = () => proc.kill('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    const cleanup = () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    };
    proc.once('error', err => {
      cleanup();
      reject(err);
    });
    proc.once('exit', (code, signal) => {
      cleanup();
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} ${args.join(' ')} 退出异常 (code=${code ?? signal})`));
      }
    });
  });
}

async function ensureDockerReady(): Promise<string> {
  const maxAttempts = 3;
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { stdout } = await runCmd('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 });
      const version = stdout.trim();
      if (version) return version;
    } catch (error) {
      lastError = extractCommandError(error);
      if (attempt < maxAttempts && isTransientDockerError(lastError)) {
        console.log(`[n8n] Docker 引擎正在连接或唤醒，等待重试 (${attempt}/${maxAttempts})...`);
        await sleep(1500);
        continue;
      }
      break;
    }
  }

  throw new Error(
    `Docker 引擎不可用，无法执行容器操作。\n` +
      `原始错误: ${lastError}\n` +
      `建议处理：如使用 OrbStack 请先运行 orb start（或确认 OrbStack / Docker Desktop 已启动并运行 orb status）后再重试。`,
  );
}

async function waitForN8nHealth(n8nUrl: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${n8nUrl}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      lastReason = `HTTP ${res.status}`;
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  throw new Error(
    `等待 n8n 就绪超时 (${n8nUrl}/healthz，最后响应: ${lastReason})。\n` +
      '请执行 pnpm n8n:logs 检查容器启动日志。',
  );
}

async function isN8nContainerRunning(composeArgs: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  const { stdout } = await runCmd('docker', ['compose', ...composeArgs, 'ps', '--status', 'running', '--services'], {
    env,
    timeout: 10_000,
  });
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .includes('n8n');
}

async function getContainerTokenSha256(composeArgs: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const script =
    "const c=require('crypto');const v=(process.env.INTERNAL_API_TOKEN||'').trim();" +
    "process.stdout.write(v?c.createHash('sha256').update(v).digest('hex'):'EMPTY')";
  const { stdout } = await runCmd(
    'docker',
    ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'node', '-e', script],
    { env, timeout: 10_000 },
  );
  return stdout.trim();
}

function loadLocalTemplates(dir = path.resolve('n8n')): WorkflowTemplate[] {
  if (!existsSync(dir)) {
    throw new Error(`工作流目录不存在: ${dir}`);
  }
  const files = readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`未在 ${dir} 找到任何工作流 JSON 模板`);
  }

  const seenNames = new Map<string, string>();
  const templates: WorkflowTemplate[] = [];
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const data = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name) {
      throw new Error(`工作流模板 ${file} 缺少顶层 name 字段`);
    }
    if (seenNames.has(name)) {
      throw new Error(`工作流模板 ${file} 与 ${seenNames.get(name)} 存在重复名称 "${name}"，无法按名幂等同步`);
    }
    seenNames.set(name, file);
    templates.push({ file, name, data });
  }
  return templates;
}

async function listWorkflows(
  composeArgs: string[],
  env: NodeJS.ProcessEnv,
  activeOnly = false,
): Promise<WorkflowEntry[]> {
  const args = ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'n8n', 'list:workflow'];
  if (activeOnly) args.push('--active=true');
  const { stdout, stderr } = await runCmd('docker', args, { env, timeout: 20_000 });
  return parseWorkflowList(`${stdout}\n${stderr}`);
}

async function unpublishWorkflow(composeArgs: string[], env: NodeJS.ProcessEnv, id: string): Promise<void> {
  await runCmd(
    'docker',
    ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'n8n', 'unpublish:workflow', `--id=${id}`],
    { env, timeout: 20_000 },
  );
}

async function publishAndReload(
  composeArgs: string[],
  env: NodeJS.ProcessEnv,
  envInfo: EnvValidationResult,
  templates: WorkflowTemplate[],
): Promise<void> {
  const existing = await listWorkflows(composeArgs, env, false);
  const active = await listWorkflows(composeArgs, env, true);
  const activeIds = new Set(active.map(w => w.id));
  const plan = planWorkflowSync(templates, existing, activeIds);

  for (const warning of plan.duplicateWarnings) {
    console.warn(`[n8n] 警告: ${warning}`);
  }
  for (const dup of plan.duplicatesToUnpublish) {
    await unpublishWorkflow(composeArgs, env, dup.id);
  }

  const missing = templates.filter(t => !plan.keptIdsByName.has(t.name));
  if (missing.length > 0) {
    throw new Error(
      `以下工作流尚未导入 n8n：${missing.map(m => m.name).join('、')}。请先执行 pnpm n8n:import。`,
    );
  }

  for (let i = 0; i < templates.length; i += 1) {
    const template = templates[i];
    const id = plan.keptIdsByName.get(template.name)!;
    console.log(`[n8n] 发布 (${i + 1}/${templates.length}): ${template.name} [${id}]`);
    const { stdout, stderr } = await runCmd(
      'docker',
      ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'n8n', 'publish:workflow', `--id=${id}`],
      { env, timeout: 20_000 },
    );
    const combined = `${stdout}\n${stderr}`;
    if (/Error publishing workflow|not found/i.test(combined)) {
      throw new Error(`发布工作流 "${template.name}" (${id}) 失败:\n${combined.trim()}`);
    }
  }

  const containerTokenSha = await getContainerTokenSha256(composeArgs, env);
  if (containerTokenSha !== envInfo.tokenSha256) {
    console.log('[n8n] 检测到容器环境变量与当前环境文件不一致，正在重建容器以同步配置...');
    await runInherit('docker', ['compose', ...composeArgs, 'up', '-d'], env);
  } else {
    console.log('[n8n] 正在重启 n8n 容器以加载生产 Webhook 路由...');
    await runInherit('docker', ['compose', ...composeArgs, 'restart', 'n8n'], env);
  }

  await waitForN8nHealth(envInfo.n8nUrl);

  const activeAfter = await listWorkflows(composeArgs, env, true);
  const activeNames = new Set(activeAfter.map(w => w.name));
  const unpublished = templates.filter(t => !activeNames.has(t.name));
  if (unpublished.length > 0) {
    throw new Error(
      `以下工作流发布校验未通过（仍未激活）：${unpublished.map(u => u.name).join('、')}。请执行 pnpm n8n:status 排查。`,
    );
  }

  console.log(`[n8n] 已发布并激活全部 ${templates.length} 条工作流，Webhook 路由已就绪。`);
}

async function runUp(composeArgs: string[], env: NodeJS.ProcessEnv, envInfo: EnvValidationResult, waitHealth: boolean) {
  console.log(`[n8n] 启动容器（环境文件: ${envInfo.envFile}）...`);
  await runInherit('docker', ['compose', ...composeArgs, 'up', '-d'], env);
  if (waitHealth) {
    console.log(`[n8n] 等待健康检查 ${envInfo.n8nUrl}/healthz ...`);
    await waitForN8nHealth(envInfo.n8nUrl);
    console.log(`[n8n] 容器已就绪 (${envInfo.n8nPublicUrl})`);
  }
}

async function runImport(
  composeArgs: string[],
  env: NodeJS.ProcessEnv,
  envInfo: EnvValidationResult,
  autoPublish: boolean,
) {
  if (!(await isN8nContainerRunning(composeArgs, env))) {
    throw new Error('n8n 容器未运行，请先执行 pnpm n8n:up 或 pnpm n8n:setup。');
  }
  await waitForN8nHealth(envInfo.n8nUrl);

  const templates = loadLocalTemplates();
  const existing = await listWorkflows(composeArgs, env, false);
  const active = await listWorkflows(composeArgs, env, true);
  const activeIds = new Set(active.map(w => w.id));
  const plan = planWorkflowSync(templates, existing, activeIds);

  for (const warning of plan.duplicateWarnings) {
    console.warn(`[n8n] 警告: ${warning}`);
  }
  for (const dup of plan.duplicatesToUnpublish) {
    await unpublishWorkflow(composeArgs, env, dup.id);
  }

  const tmpPath = '/tmp/douyin-shangjia-import.json';
  const payloadJson = JSON.stringify(plan.payload, null, 2);

  console.log(`[n8n] 正在幂等导入 ${templates.length} 条工作流模板...`);
  try {
    await runCmd(
      'docker',
      ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'sh', '-c', `cat > ${tmpPath}`],
      { env, input: payloadJson, timeout: 20_000 },
    );

    const { stdout, stderr } = await runCmd(
      'docker',
      ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'n8n', 'import:workflow', `--input=${tmpPath}`],
      { env, timeout: 30_000 },
    );
    const combined = `${stdout}\n${stderr}`;
    if (/Failed to find owner/i.test(combined)) {
      throw new Error(
        `n8n 尚未完成首次管理员初始化，无法导入工作流。\n` +
          `请先在浏览器打开 ${envInfo.n8nPublicUrl} 完成管理员账号创建，然后重新执行 pnpm n8n:import。`,
      );
    }
    if (/An error occurred while importing workflows/i.test(combined)) {
      throw new Error(`导入工作流失败:\n${combined.trim()}`);
    }
  } finally {
    await runCmd(
      'docker',
      ['compose', ...composeArgs, 'exec', '-T', 'n8n', 'rm', '-f', tmpPath],
      { env, timeout: 10_000 },
    ).catch(() => {});
  }

  const afterImport = await listWorkflows(composeArgs, env, false);
  const importedNames = new Set(afterImport.map(w => w.name));
  const missing = templates.filter(t => !importedNames.has(t.name));
  if (missing.length > 0) {
    throw new Error(`导入后仍缺少工作流：${missing.map(m => m.name).join('、')}`);
  }
  console.log(`[n8n] 已幂等同步 ${templates.length} 条工作流。`);

  if (autoPublish) {
    await publishAndReload(composeArgs, env, envInfo, templates);
  }
}

async function runStatus(composeArgs: string[], parsed: ParsedCliArgs) {
  const issues: string[] = [];
  const dockerVersion = await ensureDockerReady();
  console.log(`[status] Docker 引擎: OK (Server ${dockerVersion})`);

  let envInfo: EnvValidationResult | undefined;
  try {
    envInfo = resolveEnvFileAndValidate({ envFileArg: parsed.envFileArg });
    console.log(`[status] 环境配置 (${envInfo.envFile}): OK (INTERNAL_API_TOKEN 已配置)`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log(`[status] 环境配置: 异常 -> ${msg.split('\n')[0]}`);
    issues.push(msg);
  }

  const env = buildComposeEnv(envInfo?.envFile ?? parsed.envFileArg);
  const running = await isN8nContainerRunning(composeArgs, env);
  console.log(`[status] n8n 容器运行状态: ${running ? 'Running' : 'Not Running'}`);
  if (running) {
    const { stdout: psOut } = await runCmd('docker', ['compose', ...composeArgs, 'ps'], { env, timeout: 10_000 });
    for (const line of psOut.trim().split(/\r?\n/)) {
      console.log(`         ${line}`);
    }
  } else {
    issues.push('n8n 容器未运行，请执行 pnpm n8n:setup 或 pnpm n8n:up');
  }

  if (running && envInfo) {
    try {
      const res = await fetch(`${envInfo.n8nUrl}/healthz`, { signal: AbortSignal.timeout(3_000) });
      console.log(`[status] /healthz (${envInfo.n8nUrl}): ${res.ok ? 'OK (HTTP 200)' : `异常 (HTTP ${res.status})`}`);
      if (!res.ok) issues.push(`n8n /healthz 返回 HTTP ${res.status}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`[status] /healthz (${envInfo.n8nUrl}): 不可达 (${reason})`);
      issues.push(`n8n /healthz 不可达: ${reason}`);
    }

    const containerTokenSha = await getContainerTokenSha256(composeArgs, env);
    if (containerTokenSha === 'EMPTY') {
      console.log('[status] 容器 Token 同步: 异常 (容器内 INTERNAL_API_TOKEN 为空)');
      issues.push('容器内 INTERNAL_API_TOKEN 为空，请执行 pnpm n8n:restart 或 pnpm n8n:up 重建容器');
    } else if (containerTokenSha !== envInfo.tokenSha256) {
      console.log('[status] 容器 Token 同步: 不一致 (容器内配置落后于环境文件)');
      issues.push('容器内 INTERNAL_API_TOKEN 与当前环境文件不一致，请执行 pnpm n8n:restart 重建容器');
    } else {
      console.log('[status] 容器 Token 同步: OK');
    }

    const templates = loadLocalTemplates();
    const all = await listWorkflows(composeArgs, env, false);
    const active = await listWorkflows(composeArgs, env, true);
    const allByName = new Map<string, string[]>();
    for (const item of all) {
      const list = allByName.get(item.name);
      if (list) list.push(item.id);
      else allByName.set(item.name, [item.id]);
    }
    const activeNames = new Set(active.map(w => w.name));

    const missingImport = templates.filter(t => !allByName.has(t.name));
    const unpublished = templates.filter(t => allByName.has(t.name) && !activeNames.has(t.name));
    const duplicated = templates.filter(t => (allByName.get(t.name)?.length ?? 0) > 1);

    console.log(
      `[status] 工作流状态: 模板 ${templates.length} 条 | 已导入 ${templates.length - missingImport.length}/${templates.length} | 已发布 ${templates.length - unpublished.length - missingImport.length}/${templates.length} | 容器总记录 ${all.length}`,
    );
    if (missingImport.length > 0) {
      console.log(`         缺少导入: ${missingImport.map(m => m.name).join('、')}`);
      issues.push('存在未导入工作流，请执行 pnpm n8n:import');
    }
    if (unpublished.length > 0) {
      console.log(`         未发布: ${unpublished.map(u => u.name).join('、')}`);
      issues.push('存在未发布工作流，请执行 pnpm n8n:publish');
    }
    if (duplicated.length > 0) {
      for (const d of duplicated) {
        console.log(`         重复副本: ${d.name} (${allByName.get(d.name)!.join(', ')})`);
      }
      issues.push('存在同名重复工作流，请执行 pnpm n8n:publish 停用多余副本');
    }
  }

  if (issues.length > 0) {
    console.error('\n[status] 发现异常:');
    for (const issue of issues) {
      console.error(`  - ${issue}`);
    }
    process.exitCode = 1;
  }
}

async function runReset(composeArgs: string[], parsed: ParsedCliArgs) {
  const procEnv = process.env;
  const rawEnvPath = parsed.envFileArg || procEnv.STACK_ENV_FILE || '.env';
  const envFile = path.resolve(process.cwd(), rawEnvPath);
  const settings = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  const rawDataDir = (procEnv.N8N_DATA_DIR || settings.N8N_DATA_DIR || './data/n8n').trim();
  const safeTargetDir = assertSafeResetDir(rawDataDir, process.cwd());

  if (!parsed.yes) {
    throw new Error(
      `reset 将停止容器并彻底清空 n8n 本地数据目录（含管理员账号与工作流）：${safeTargetDir}\n` +
        '如确认执行，请运行：pnpm n8n:reset -- --yes',
    );
  }

  await ensureDockerReady();
  const env = buildComposeEnv(existsSync(envFile) ? envFile : parsed.envFileArg);
  await runInherit('docker', ['compose', ...composeArgs, 'down'], env);
  rmSync(safeTargetDir, { recursive: true, force: true });
  mkdirSync(safeTargetDir, { recursive: true });
  console.log(`[n8n] 已清空并重建目录 ${safeTargetDir}。请执行 pnpm n8n:setup 重新初始化。`);
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  const command = parsed.command!;
  if (command === 'down') {
    await ensureDockerReady();
    const envFile = parsed.envFileArg || process.env.STACK_ENV_FILE;
    await runInherit('docker', ['compose', ...parsed.composeArgs, 'down'], buildComposeEnv(envFile));
    return;
  }

  if (command === 'logs') {
    await ensureDockerReady();
    const envFile = parsed.envFileArg || process.env.STACK_ENV_FILE;
    const logArgs = parsed.extraArgs.length > 0 ? [...parsed.extraArgs, 'n8n'] : ['--tail=100', '-f', 'n8n'];
    await runInherit('docker', ['compose', ...parsed.composeArgs, 'logs', ...logArgs], buildComposeEnv(envFile));
    return;
  }

  if (command === 'pull') {
    await ensureDockerReady();
    const envFile = parsed.envFileArg || process.env.STACK_ENV_FILE;
    await runInherit('docker', ['compose', ...parsed.composeArgs, 'pull'], buildComposeEnv(envFile));
    return;
  }

  if (command === 'reset') {
    await runReset(parsed.composeArgs, parsed);
    return;
  }

  if (command === 'status') {
    await runStatus(parsed.composeArgs, parsed);
    return;
  }

  const envInfo = resolveEnvFileAndValidate({ envFileArg: parsed.envFileArg });
  const env = buildComposeEnv(envInfo.envFile);
  await ensureDockerReady();

  switch (command) {
    case 'up':
      await runUp(parsed.composeArgs, env, envInfo, !parsed.noWait);
      return;
    case 'restart':
      console.log(`[n8n] 强制重建容器以同步 ${envInfo.envFile} ...`);
      await runInherit('docker', ['compose', ...parsed.composeArgs, 'up', '-d', '--force-recreate'], env);
      if (!parsed.noWait) {
        await waitForN8nHealth(envInfo.n8nUrl);
      }
      console.log(`[n8n] 容器已重启并就绪 (${envInfo.n8nPublicUrl})`);
      return;
    case 'import':
      await runImport(parsed.composeArgs, env, envInfo, !parsed.noPublish);
      return;
    case 'publish': {
      if (!(await isN8nContainerRunning(parsed.composeArgs, env))) {
        throw new Error('n8n 容器未运行，请先执行 pnpm n8n:up 或 pnpm n8n:setup。');
      }
      await waitForN8nHealth(envInfo.n8nUrl);
      const templates = loadLocalTemplates();
      await publishAndReload(parsed.composeArgs, env, envInfo, templates);
      return;
    }
    case 'setup':
      await runUp(parsed.composeArgs, env, envInfo, true);
      await runImport(parsed.composeArgs, env, envInfo, true);
      console.log('\n[n8n] setup 完成！下一步可执行：');
      console.log('  1. EXECUTION_MODE=mock pnpm dev');
      console.log('  2. pnpm test:e2e:mock');
      return;
  }
}

const isEntryPoint = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
})();

if (isEntryPoint) {
  main().catch(error => {
    console.error(`[n8n] 失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
