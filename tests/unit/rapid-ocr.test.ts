import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { OcrPool, openRapidOcr } from '../../src/adapters/rapid-ocr.js';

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

  it('Python 解释器不存在时在报错中提示路径与排查建议', async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child);
    const session = openRapidOcr('./data/ocr-venv/bin/python');
    const read = session.read(Buffer.from('img-1'));
    const enoent = Object.assign(new Error('spawn ./data/ocr-venv/bin/python ENOENT'), { code: 'ENOENT' });
    child.emit('error', enoent);
    await expect(read).rejects.toThrow('未找到 Python 解释器 ./data/ocr-venv/bin/python');
  });

  it('串行复用进程，空闲崩溃后重建，释放时拒绝在途和排队请求', async () => {
    const first = createFakeChild();
    const second = createFakeChild();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const pool = new OcrPool(() => openRapidOcr('/fake/python'));
    const write = vi.spyOn(first.stdin, 'write');
    const active = pool.read(Buffer.from('first'));
    const queued = pool.read(Buffer.from('second'));
    expect(write).toHaveBeenCalledTimes(1);
    first.stdout.write('{"lines":[]}\n');
    await expect(active).resolves.toEqual([]);
    expect(write).toHaveBeenCalledTimes(2);
    first.stdout.write('{"lines":[]}\n');
    await expect(queued).resolves.toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    first.emit('exit', 1);
    const afterExit = pool.read(Buffer.from('third'));
    const waiting = pool.read(Buffer.from('fourth'));
    expect(spawnMock).toHaveBeenCalledTimes(2);
    pool.close();
    await expect(afterExit).rejects.toThrow('RapidOCR 进程已停止');
    await expect(waiting).rejects.toThrow('RapidOCR 进程已停止');
    await expect(pool.read(Buffer.from('after close'))).rejects.toThrow('RapidOCR 进程已停止');
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(second.kill).toHaveBeenCalledTimes(1);
  });

  it('队列等待有上限，识别超时后下次识别透明重建', async () => {
    const first = createFakeChild();
    const second = createFakeChild();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const pool = new OcrPool(() => openRapidOcr('/fake/python', { coldTimeoutMs: 10 }), 5);
    const active = expect(pool.read(Buffer.from('first'))).rejects.toThrow('RapidOCR 识别超时');
    const queued = expect(pool.read(Buffer.from('second'))).rejects.toThrow('RapidOCR 等待识别超时');
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([active, queued]);
    const afterTimeout = pool.read(Buffer.from('third'));
    second.stdout.write('{"lines":[]}\n');
    await expect(afterTimeout).resolves.toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    pool.close();
  });
});
