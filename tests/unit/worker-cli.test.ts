import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerEnv, validateWorkerEnv } from '../../scripts/acceptance-env.js';
import { initWorkerEnv, parseAdbDevices, parseWorkerArgs, resolveAdbDeviceId, startProcess } from '../../scripts/worker.js';
import { parseExecutionMode } from '../../src/domain/execution-mode.js';
import { TaskStore } from '../../src/store/task-store.js';
import { resolveVerifyAndroidDevice } from '../../scripts/verify-stage.js';

const modes = ['mock', 'web-live', 'live'] as const;

describe('Worker CLI', () => {
  it('parses all three execution modes and rejects unknown values', () => {
    for (const mode of modes) expect(parseExecutionMode(mode)).toBe(mode);
    expect(parseExecutionMode()).toBe('mock');
    expect(parseExecutionMode('')).toBe('mock');
    expect(parseExecutionMode(undefined, 'live')).toBe('live');
    expect(() => parseExecutionMode('invalid')).toThrow(/EXECUTION_MODE/);
  });

  it.each([
    ['init'], ['dev', '--test', '--mode', 'web-live', '--with-chrome'],
    ['status', '--env=local.env'], ['start', '--test'],
    ['test', 'base'], ['test', 'stage', 'M3', '--live', '--fixture', 'item.json'],
    ['test', 'verify', 'job_000', '--published'],
  ])('parses %s', (...argv: string[]) => {
    expect(parseWorkerArgs(argv).command).toBe(argv[0]);
  });

  it('selects the test env and forwards stage arguments', () => {
    expect(parseWorkerArgs(['dev', '--test', '--mode=web-live', '--with-chrome'])).toMatchObject({
      mode: 'web-live', test: true, file: '.env.test', withChrome: true,
    });
    expect(parseWorkerArgs(['status', '--env', 'legacy.env'])).toMatchObject({ file: 'legacy.env', test: true });
    expect(parseWorkerArgs(['start'])).toMatchObject({ file: '.env', test: false });
    expect(parseWorkerArgs(['test', 'stage', 'M3', '--fixture', 'item.json', '--env', 'legacy.env']).passThrough)
      .toEqual(['stage', 'M3', '--fixture', 'item.json']);
    expect(() => parseWorkerArgs(['start', '--mode', 'invalid'])).toThrow(/EXECUTION_MODE/);
    expect(() => parseWorkerArgs(['dev', '--env', '--test'])).toThrow(/--env/);
  });

  it('checks live prerequisites before starting any processes', () => {
    const env = { INTERNAL_API_TOKEN: 'test-token', MIDSCENE_MODEL_API_KEY: 'test-key' };
    expect(() => validateWorkerEnv(env, 'web-live')).not.toThrow();
    expect(() => validateWorkerEnv(env, 'live')).not.toThrow();
    expect(() => validateWorkerEnv({ ...env, ANDROID_DEVICE_ID: 'fixture-device' }, 'live')).not.toThrow();
    expect(() => validateWorkerEnv({ INTERNAL_API_TOKEN: 'test-token' }, 'live')).toThrow(/MIDSCENE_MODEL_API_KEY/);
    expect(() => validateWorkerEnv({ ...env, MIDSCENE_MODEL_API_KEY: 'your_gemini_api_key_here' }, 'live')).toThrow(/MIDSCENE_MODEL_API_KEY/);
    expect(() => validateWorkerEnv({ INTERNAL_API_TOKEN: 'test-token' }, 'mock')).not.toThrow();
    expect(() => validateWorkerEnv({ INTERNAL_API_TOKEN: 'test-token' }, 'web-live')).toThrow(/MIDSCENE_MODEL_API_KEY/);
    expect(() => validateWorkerEnv({ MIDSCENE_MODEL_API_KEY: 'test-key' }, 'web-live')).toThrow(/INTERNAL_API_TOKEN/);
  });

  it('parses and resolves an ADB device only when its state is device', () => {
    const output = 'List of devices attached\nserial-1\tdevice\nserial-2 unauthorized\nserial-3\toffline\n';
    expect(parseAdbDevices(output)).toEqual(['serial-1']);
    expect(resolveAdbDeviceId(undefined, output)).toBe('serial-1');
    expect(resolveAdbDeviceId('  configured-id  ', output)).toBe('configured-id');
    expect(() => resolveAdbDeviceId(undefined, 'List of devices attached\n')).toThrow('未检测到已连接的 Android 真机，请连接并授权 ADB');
    expect(() => resolveAdbDeviceId(undefined, 'List of devices attached\na\tdevice\nb\tdevice\n'))
      .toThrow(/a、b.*ANDROID_DEVICE_ID/);
  });

  it('auto-detects a single verify-stage Android device and honors explicit selection', async () => {
    const readDevices = vi.fn(async () => 'List of devices attached\nserial-1\tdevice\n');
    await expect(resolveVerifyAndroidDevice({}, readDevices)).resolves.toBe('serial-1');
    expect(readDevices).toHaveBeenCalledOnce();
    await expect(resolveVerifyAndroidDevice({ ANDROID_DEVICE_ID: '  chosen  ' }, readDevices)).resolves.toBe('chosen');
    expect(readDevices).toHaveBeenCalledOnce();
    await expect(resolveVerifyAndroidDevice({}, async () => 'List of devices attached\na\tdevice\nb\tdevice\n'))
      .rejects.toThrow(/a、b.*ANDROID_DEVICE_ID/);
  });

  it('escalates SIGTERM to SIGKILL when a child process refuses to exit', async () => {
    const controller = new AbortController();
    const child = startProcess(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      process.env,
      controller.signal,
      150,
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    const started = Date.now();
    controller.abort();
    const code = await child.exited;
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(code).toBe(143);
  });
});

describe('Worker configuration on disk', () => {
  let cwd: string;
  const file = '.env.test';
  const read = (name: string) => readFile(path.join(cwd, name), 'utf8');
  const write = (name: string, contents: string) => writeFile(path.join(cwd, name), contents);
  const load = () => loadWorkerEnv({ cwd, file, test: true });
  beforeEach(async () => { cwd = await mkdtemp(path.join(os.tmpdir(), 'worker-env-test-')); });
  afterEach(async () => rm(cwd, { recursive: true, force: true }));

  it('initializes both templates with distinct random tokens and preserves user settings', async () => {
    await initWorkerEnv({ file: '.env', test: false, cwd });
    await initWorkerEnv({ file, test: true, cwd });
    const prodToken = parseEnv(await read('.env')).INTERNAL_API_TOKEN;
    const testToken = parseEnv(await read(file)).INTERNAL_API_TOKEN;
    expect(prodToken).toMatch(/^[a-f0-9]{64}$/);
    expect(testToken).toMatch(/^[a-f0-9]{64}$/);
    expect(testToken).not.toBe(prodToken);
    const custom = 'TEST_PROFILE=custom\r\nINTERNAL_API_TOKEN=  # keep\r\n# MY_SETTING=2\r\n';
    await write(file, custom);
    await initWorkerEnv({ file, test: true, cwd });
    const filled = await read(file);
    expect(filled).toMatch(/^TEST_PROFILE=custom\r\nINTERNAL_API_TOKEN= *[a-f0-9]{64} *# keep\r\n# MY_SETTING=2\r\n$/);
    await initWorkerEnv({ file, test: true, cwd });
    expect(await read(file)).toBe(filled);
  });

  it('defaults production env to live and test env to mock when mode is omitted', async () => {
    await write('.env', 'INTERNAL_API_TOKEN=production-token\n');
    await write(file, 'INTERNAL_API_TOKEN=test-token\n');
    expect((await loadWorkerEnv({ cwd, file: '.env', test: false })).executionMode).toBe('live');
    expect((await load()).executionMode).toBe('mock');
  });

  it('initializes a live .env with the placeholder model key and only validates the token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(initWorkerEnv({ file: '.env', test: false, cwd })).resolves.toBeUndefined();
    expect((await loadWorkerEnv({ cwd, file: '.env', test: false })).executionMode).toBe('live');
    expect(parseEnv(await read('.env')).MIDSCENE_MODEL_API_KEY).toBe('your_gemini_api_key_here');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('请在 .env 填写 MIDSCENE_MODEL_API_KEY'));
  });

  it('rejects .env and aliases and gives an actionable hint for a missing test env', async () => {
    await write('.env', 'INTERNAL_API_TOKEN=production\n');
    await symlink('.env', path.join(cwd, 'alias.env'));
    for (const target of ['.env', 'alias.env']) {
      await expect(loadWorkerEnv({ cwd, file: target, test: true })).rejects.toThrow(/独立配置文件/);
      await expect(initWorkerEnv({ cwd, file: target, test: true })).rejects.toThrow(/独立配置文件/);
    }
    await expect(load()).rejects.toThrow('pnpm init:env --test');
  });

  it.each([['WORKER', 3100], ['CHROME', 9222]])('rejects production %s port %s', async (service, port) => {
    await write(file, `TEST_${service}_PORT=${port}\n`);
    await expect(load()).rejects.toThrow(/独立于日常环境/);
  });

  it('rejects duplicate ports and supports mixed TEST and legacy ACCEPTANCE settings', async () => {
    await write(file, 'TEST_WORKER_PORT=15678\nACCEPTANCE_CHROME_PORT=15678\n');
    await expect(load()).rejects.toThrow(/各自独立/);
    await write(file, [
      'TEST_PROFILE=custom', 'ACCEPTANCE_PROFILE=legacy', 'TEST_WORKER_PORT=13111', 'ACCEPTANCE_WORKER_PORT=13112',
      'ACCEPTANCE_CHROME_PORT=19223', 'ACCEPTANCE_PUBLISH=true',
      'EXECUTION_MODE=web-live', 'DB_PATH=./data/prod.db',
    ].join('\n'));
    const runtime = await load();
    expect(runtime.dataDir).toBe(path.join(cwd, 'data/test/custom'));
    expect(runtime.env).toMatchObject({
      WORKER_PORT: '13111', CHROME_CDP_URL: 'http://127.0.0.1:19223',
      DB_PATH: path.join(runtime.dataDir, 'worker-web-live.db'),
      TEST_STACK: 'true', ACCEPTANCE_STACK: 'true', TEST_PUBLISH: 'true', ACCEPTANCE_PUBLISH: 'true',
    });
  });

  it('isolates SQLite histories across all three modes and rejects a reused database with jobs', async () => {
    await write(file, 'INTERNAL_API_TOKEN=test-token\n');
    const dbPaths = new Set<string>();
    for (const mode of modes) {
      const { env } = await loadWorkerEnv({ cwd, file, test: true, mode });
      const db = env.DB_PATH!;
      dbPaths.add(db);
      const store = TaskStore.openWorker(db, mode);
      try {
        expect(store.getJob('test-job')).toBeNull();
        store.createJob({ job_id: 'test-job', source: 'integration', owner_id: 'test', raw_prompt: mode, pipeline: [] });
        expect(store.getJob('test-job')?.raw_prompt).toBe(mode);
      } finally {
        store.close();
      }
      expect(() => TaskStore.openWorker(db, mode === 'mock' ? 'web-live' : 'mock')).toThrow(/DB_PATH/);
    }
    expect(dbPaths.size).toBe(3);
  });
});
