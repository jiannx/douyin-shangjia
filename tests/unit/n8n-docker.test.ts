import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as internalTokenModule from '../../src/internal-token.js';
import { lintN8nWorkflows } from '../../scripts/lint-n8n.js';
import {
  assertSafeResetDir,
  isTransientDockerError,
  N8N_COMMANDS,
  parseCliArgs,
  parseWorkflowList,
  planWorkflowSync,
  resolveEnvFileAndValidate,
  type WorkflowTemplate,
} from '../../scripts/n8n-docker.js';

describe('n8n-docker helpers', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('parses all supported commands, compose flags, options, and logs extra args', () => {
    for (const cmd of N8N_COMMANDS) {
      expect(parseCliArgs([cmd]).command).toBe(cmd);
    }

    const parsedImport = parseCliArgs([
      'import',
      '--env-file',
      '.env.acceptance',
      '-p',
      'acc-proj',
      '--file=docker-compose.yml',
      '--no-publish',
    ]);
    expect(parsedImport).toEqual({
      help: false,
      command: 'import',
      envFileArg: '.env.acceptance',
      composeArgs: ['--env-file', '.env.acceptance', '-p', 'acc-proj', '--file', 'docker-compose.yml'],
      noPublish: true,
      noWait: false,
      yes: false,
      extraArgs: [],
    });

    const parsedUp = parseCliArgs(['up', '--env-file=.env.custom', '--no-wait']);
    expect(parsedUp.envFileArg).toBe('.env.custom');
    expect(parsedUp.noWait).toBe(true);
    expect(parsedUp.composeArgs).toEqual(['--env-file', '.env.custom']);

    const parsedReset = parseCliArgs(['reset', '--', '--yes']);
    expect(parsedReset.command).toBe('reset');
    expect(parsedReset.yes).toBe(true);

    const parsedLogs = parseCliArgs(['logs', '--', '--tail=25', '--timestamps']);
    expect(parsedLogs.command).toBe('logs');
    expect(parsedLogs.extraArgs).toEqual(['--tail=25', '--timestamps']);

    expect(parseCliArgs(['--help']).help).toBe(true);
    expect(parseCliArgs(['-h']).help).toBe(true);

    expect(() => parseCliArgs([])).toThrow('请指定子命令');
    expect(() => parseCliArgs(['unknown-cmd'])).toThrow('未知命令');
    expect(() => parseCliArgs(['up', 'extra'])).toThrow('多余的参数');
    expect(() => parseCliArgs(['up', '--bogus'])).toThrow('未知选项');
    expect(() => parseCliArgs(['up', '--env-file'])).toThrow('缺少参数值');
  });

  it('parses n8n list:workflow output while filtering noise and preserving pipes in names', () => {
    const raw = [
      '',
      '[license SDK] Skipping renewal on init: renewOnInit is disabled in config',
      'abc123_X|douyin-shangjia · 动态主调度流（Orchestrator）\r',
      'def456-Y|工作流 | 含竖线名称',
      'not-a-workflow-line',
    ].join('\n');

    expect(parseWorkflowList(raw)).toEqual([
      { id: 'abc123_X', name: 'douyin-shangjia · 动态主调度流（Orchestrator）' },
      { id: 'def456-Y', name: '工作流 | 含竖线名称' },
    ]);
  });

  it('plans idempotent workflow sync, reusing single IDs and choosing active ID on duplicates', () => {
    const templates: WorkflowTemplate[] = [
      { file: 'a.json', name: 'Flow A', data: { id: 'template-old-id', name: 'Flow A', nodes: [] } },
      { file: 'b.json', name: 'Flow B', data: { name: 'Flow B', nodes: [] } },
      { file: 'c.json', name: 'Flow C', data: { name: 'Flow C', nodes: [] } },
    ];

    const plan = planWorkflowSync(
      templates,
      [
        { id: 'id-b-1', name: 'Flow B' },
        { id: 'id-c-dup1', name: 'Flow C' },
        { id: 'id-c-active', name: 'Flow C' },
        { id: 'id-c-dup2', name: 'Flow C' },
      ],
      new Set(['id-c-active']),
    );

    expect(plan.payload[0]).not.toHaveProperty('id');
    expect(plan.payload[1]).toMatchObject({ id: 'id-b-1', name: 'Flow B' });
    expect(plan.payload[2]).toMatchObject({ id: 'id-c-active', name: 'Flow C' });
    expect(plan.keptIdsByName.get('Flow A')).toBeUndefined();
    expect(plan.keptIdsByName.get('Flow B')).toBe('id-b-1');
    expect(plan.keptIdsByName.get('Flow C')).toBe('id-c-active');
    expect(plan.duplicatesToUnpublish).toEqual([
      { id: 'id-c-dup1', name: 'Flow C' },
      { id: 'id-c-dup2', name: 'Flow C' },
    ]);
    expect(plan.duplicateWarnings).toHaveLength(1);
    expect(plan.duplicateWarnings[0]).toContain('保留 id-c-active');
  });

  it('validates env file presence and INTERNAL_API_TOKEN without leaking secret value', () => {
    const dir = makeTempDir('n8n-docker-env-');

    expect(() => resolveEnvFileAndValidate({ cwd: dir, processEnv: {} })).toThrow('未找到环境配置文件');

    const envPath = path.join(dir, '.env');
    writeFileSync(envPath, 'INTERNAL_API_TOKEN=\nN8N_HOST_PORT=5678\n');
    expect(() => resolveEnvFileAndValidate({ cwd: dir, processEnv: {} })).toThrow('INTERNAL_API_TOKEN');

    const secret = 'super-secret-token-for-test-only-123456';
    writeFileSync(
      envPath,
      `INTERNAL_API_TOKEN=${secret}\nN8N_HOST_PORT=15678\nN8N_DATA_DIR=./data/custom-n8n\n`,
    );

    vi.spyOn(internalTokenModule, 'requireInternalToken').mockImplementationOnce(() => {
      throw new Error('请为 INTERNAL_API_TOKEN 生成独立的随机值');
    });
    expect(() => resolveEnvFileAndValidate({ cwd: dir, processEnv: {} })).toThrow('openssl rand -hex 32');

    const resolved = resolveEnvFileAndValidate({ cwd: dir, processEnv: {} });
    expect(resolved).toEqual({
      envFile: envPath,
      n8nHostPort: '15678',
      n8nDataDir: path.join(dir, 'data/custom-n8n'),
      n8nUrl: 'http://127.0.0.1:15678',
      n8nPublicUrl: 'http://localhost:15678/',
      tokenSha256: createHash('sha256').update(secret).digest('hex'),
    });
    expect(JSON.stringify(resolved)).not.toContain(secret);
  });

  it('detects transient Docker socket / daemon errors', () => {
    expect(
      isTransientDockerError(
        'error during connect: Get "http://%2FUsers%2Fhao%2F.orbstack%2Frun%2Fdocker.sock/v1.54/info": EOF',
      ),
    ).toBe(true);
    expect(isTransientDockerError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock')).toBe(true);
    expect(isTransientDockerError('read: connection reset by peer')).toBe(true);
    expect(isTransientDockerError('manifest for unknown:latest not found')).toBe(false);
  });

  it('guards reset directories to prevent wiping project root, data root, or external paths', () => {
    const projectRoot = '/tmp/mock-repo';
    expect(assertSafeResetDir('./data/n8n', projectRoot)).toBe('/tmp/mock-repo/data/n8n');
    expect(assertSafeResetDir('data/acceptance/stack/n8n', projectRoot)).toBe(
      '/tmp/mock-repo/data/acceptance/stack/n8n',
    );

    expect(() => assertSafeResetDir('.', projectRoot)).toThrow('拒绝清理不安全的目录路径');
    expect(() => assertSafeResetDir('./data', projectRoot)).toThrow('拒绝清理不安全的目录路径');
    expect(() => assertSafeResetDir('./data/acceptance', projectRoot)).toThrow('拒绝清理不安全的目录路径');
    expect(() => assertSafeResetDir('/tmp/outside', projectRoot)).toThrow('拒绝清理不安全的目录路径');
    expect(() => assertSafeResetDir('../escape', projectRoot)).toThrow('拒绝清理不安全的目录路径');
  });

  it('flags duplicate workflow names in lintN8nWorkflows', () => {
    const dir = makeTempDir('n8n-lint-dup-');
    const makeWorkflow = (hookPath: string) =>
      JSON.stringify({
        name: 'Duplicate Name Flow',
        nodes: [
          {
            id: 'n1',
            name: 'Webhook',
            type: 'n8n-nodes-base.webhook',
            parameters: { path: hookPath },
          },
          {
            id: 'n2',
            name: 'IfAuth',
            type: 'n8n-nodes-base.if',
            parameters: { condition: 'INTERNAL_API_TOKEN' },
          },
          {
            id: 'n3',
            name: 'Reject401',
            type: 'n8n-nodes-base.respondToWebhook',
            parameters: { options: { responseCode: 401 } },
          },
        ],
        connections: {},
      });

    writeFileSync(path.join(dir, 'one.json'), makeWorkflow('hook-one'));
    writeFileSync(path.join(dir, 'two.json'), makeWorkflow('hook-two'));

    const result = lintN8nWorkflows(dir);
    expect(result.errors.some(err => err.includes('工作流名称 "Duplicate Name Flow" 与 one.json 重复'))).toBe(true);
  });
});
