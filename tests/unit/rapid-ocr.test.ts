import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { openRapidOcr } from '../../src/adapters/rapid-ocr.js';

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    child.emit('exit', 0);
  });
  return child;
}

describe('RapidOCR 子进程管理', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('冷启动默认 30 秒超时，预热后默认 20 秒超时，并在报错中附带 stderr 末尾', async () => {
    const coldChild = createFakeChild();
    spawnMock.mockReturnValueOnce(coldChild);
    const coldSession = openRapidOcr('/fake/python');
    const coldRead = coldSession.read(Buffer.from('img-1'));
    const coldRejection = coldRead.catch(error => error);
    coldChild.stderr.write('x'.repeat(700) + 'cold-stderr-tail');

    await vi.advanceTimersByTimeAsync(29_999);
    expect(coldChild.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const coldError = await coldRejection;
    expect(coldError).toBeInstanceOf(Error);
    expect(coldError.message).toContain('RapidOCR 识别超时');
    expect(coldError.message).toContain('cold-stderr-tail');
    expect(coldError.message.length).toBeLessThan(650);
    expect(coldChild.kill).toHaveBeenCalledTimes(1);

    const warmChild = createFakeChild();
    spawnMock.mockReturnValueOnce(warmChild);
    const warmSession = openRapidOcr('/fake/python');
    const firstRead = warmSession.read(Buffer.from('img-1'));
    warmChild.stdout.write(JSON.stringify({ lines: [] }) + '\n');
    await expect(firstRead).resolves.toEqual([]);

    const secondRead = warmSession.read(Buffer.from('img-2'));
    const secondRejection = secondRead.catch(error => error);
    warmChild.stderr.write('warm-stderr-tail');

    await vi.advanceTimersByTimeAsync(19_999);
    expect(warmChild.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const warmError = await secondRejection;
    expect(warmError).toBeInstanceOf(Error);
    expect(warmError.message).toContain('RapidOCR 识别超时');
    expect(warmError.message).toContain('warm-stderr-tail');
    expect(warmChild.kill).toHaveBeenCalledTimes(1);
  });

  it('子进程异常输出或提前退出时保留 stderr 诊断信息', async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child);
    const session = openRapidOcr('/fake/python');

    const invalidRead = session.read(Buffer.from('img-1'));
    child.stderr.write('bad-json-stderr');
    child.stdout.write('{"error":"RuntimeError"}\n');
    await expect(invalidRead).rejects.toThrow('RapidOCR 未返回有效识别结果（bad-json-stderr）');

    const exitRead = session.read(Buffer.from('img-2'));
    child.stderr.write('\ncrash-stderr');
    child.emit('exit', 1);
    await expect(exitRead).rejects.toThrow('RapidOCR 进程已停止（bad-json-stderr\ncrash-stderr）');
  });
});
