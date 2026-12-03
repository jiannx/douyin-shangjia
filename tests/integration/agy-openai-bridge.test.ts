import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgyOpenAiBridge, openAiMessagesToAcpBlocks } from '../../src/adapters/agy-openai-bridge.js';

interface FakeAcpOptions {
  onPrompt?: (
    req: { id: number; params: Record<string, unknown> },
    send: (msg: Record<string, unknown>) => void,
    child: FakeChild,
  ) => void;
}

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  requests: Array<{ id?: number; method?: string; params?: Record<string, unknown>; result?: unknown }>;
};

function createFakeAcpFactory(handlers: FakeAcpOptions[] = []) {
  let spawnCount = 0;
  const children: FakeChild[] = [];

  const spawnImpl = vi.fn(() => {
    const index = spawnCount++;
    const handler = handlers[index] ?? handlers.at(-1) ?? {};
    const child = new EventEmitter() as FakeChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.requests = [];
    child.kill = vi.fn(() => {
      child.emit('exit', 0, null);
    });
    children.push(child);

    const send = (msg: Record<string, unknown>) => {
      child.stdout.write(JSON.stringify(msg) + '\n');
    };

    let sessionSeq = 0;
    const rl = createInterface({ input: child.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
      child.requests.push(msg);

      if (!msg.method) return;
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
        });
      } else if (msg.method === 'session/new') {
        sessionSeq += 1;
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `sess-${index}-${sessionSeq}`,
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high' },
                { modelId: 'gemini-4-hydrogen-low' },
              ],
            },
          },
        });
      } else if (msg.method === 'session/set_model') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt' && msg.id !== undefined) {
        if (handler.onPrompt) {
          handler.onPrompt({ id: msg.id, params: msg.params ?? {} }, send, child);
        } else {
          const sessionId = msg.params?.sessionId as string;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } } },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }
    });

    return child as unknown as ChildProcess;
  });

  return { spawnImpl, children };
}

describe('agy ACP OpenAI 桥接', () => {
  let server: Server | undefined;
  let closeBridge: (() => void) | undefined;

  async function mountBridge(options: { token?: string; handlers?: FakeAcpOptions[] } = {}) {
    const fake = createFakeAcpFactory(options.handlers);
    const bridge = createAgyOpenAiBridge({
      token: options.token ?? 'secret-token',
      spawnImpl: fake.spawnImpl,
    });
    closeBridge = bridge.close;
    const app = express();
    app.use('/agy/v1', bridge.router);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    return { baseUrl: `http://127.0.0.1:${addr.port}/agy/v1`, ...fake };
  }

  afterEach(async () => {
    closeBridge?.();
    closeBridge = undefined;
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('鉴权失败返回 401 且不启动 agy 进程', async () => {
    const { baseUrl, spawnImpl } = await mountBridge();

    const missing = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(missing.status).toBe(401);

    const wrong = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(wrong.status).toBe(401);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('转换多模态消息、返回 OpenAI JSON 并复用预热进程，同时拒绝工具权限请求', async () => {
    const blocks = openAiMessagesToAcpBlocks([
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
        ],
      },
    ]);
    expect(blocks.some(block => block.type === 'image' && block.mimeType === 'image/jpeg' && block.data === 'QUJD')).toBe(true);

    const { baseUrl, spawnImpl, children } = await mountBridge({
      handlers: [
        {
          onPrompt(req, send) {
            const sessionId = req.params.sessionId as string;
            // Agent attempts to ask for tool permission -> bridge must cancel it.
            send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { tool: 'run_command' } });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first-' } } },
            });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } },
            });
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 16888,
                  outputTokens: 27,
                  cachedReadTokens: 12000,
                  totalTokens: 16915,
                },
              },
            });
          },
        },
      ],
    });

    const first = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify({
        model: 'gemini-4-hydrogen-low',
        messages: [
          { role: 'system', content: 'Be brief.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Check image' },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
            ],
          },
        ],
      }),
    });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.model).toBe('gemini-4-hydrogen-low');
    expect(firstJson.choices[0].message.content).toBe('first-answer');
    expect(firstJson.usage).toEqual({
      prompt_tokens: 16888,
      completion_tokens: 27,
      total_tokens: 16915,
      prompt_tokens_details: { cached_tokens: 12000 },
    });

    const second = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify({
        model: 'gemini-4-hydrogen-low',
        messages: [{ role: 'user', content: 'Second call' }],
      }),
    });
    expect(second.status).toBe(200);
    expect(spawnImpl).toHaveBeenCalledTimes(1);

    const permissionReply = children[0].requests.find(entry => entry.id === 99 && entry.result);
    expect(permissionReply?.result).toEqual({ outcome: { outcome: 'cancelled' } });

    const setModels = children[0].requests.filter(entry => entry.method === 'session/set_model');
    expect(setModels).toHaveLength(2);
    expect(setModels[0].params?.modelId).toBe('gemini-4-hydrogen-low');

    const promptCall = children[0].requests.find(entry => entry.method === 'session/prompt');
    const promptBlocks = promptCall?.params?.prompt as Array<{ type: string; mimeType?: string; data?: string }>;
    expect(promptBlocks.some(block => block.type === 'image' && block.mimeType === 'image/jpeg' && block.data === 'QUJD')).toBe(true);
  });

  it('映射 429/401 错误并在子进程退出后自动重建', async () => {
    let callNum = 0;
    const { baseUrl, spawnImpl, children } = await mountBridge({
      handlers: [
        {
          onPrompt(req, send) {
            callNum += 1;
            if (callNum === 1) {
              send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'usage limit reached: RESOURCE_EXHAUSTED' } });
            } else {
              send({ jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'authentication required' } });
            }
          },
        },
        {
          onPrompt(req, send) {
            const sessionId = req.params.sessionId as string;
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } },
            });
            send({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 16888,
                  outputTokens: 27,
                  cachedReadTokens: 12000,
                  totalTokens: 16915,
                },
              },
            });
          },
        },
      ],
    });

    const quotaRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(quotaRes.status).toBe(429);

    const authRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(authRes.status).toBe(401);

    // Simulate child crash/exit; next request should transparently respawn a new agy process.
    children[0].emit('exit', 1, null);
    const recoveredRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(recoveredRes.status).toBe(200);
    const recoveredJson = await recoveredRes.json();
    expect(recoveredJson.choices[0].message.content).toBe('recovered');
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });
});
