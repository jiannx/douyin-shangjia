import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import express, { type Router } from 'express';

const DEFAULT_MODEL = 'gemini-4-hydrogen-low';
const RPC_TIMEOUT_MS = 20_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const MAX_STDERR_CHARS = 800;

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export type SpawnAcpProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface AgyBridgeOptions {
  token: string;
  agyBin?: string;
  defaultModel?: string;
  spawnImpl?: SpawnAcpProcess;
  requestTimeoutMs?: number;
}

export interface AgyOpenAiBridge {
  router: Router;
  close(): void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

interface AgySessionInfo {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId?: string }>;
  };
}

interface AgyPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

interface AgyPromptResult {
  stopReason?: string;
  usage?: AgyPromptUsage;
}

class BridgeHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function openAiMessagesToAcpBlocks(messages: unknown): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [
    {
      type: 'text',
      text: 'You are acting strictly as a stateless multimodal completion API. Do NOT call any tools, do NOT inspect files, do NOT run commands. Follow the instructions below verbatim and output ONLY the requested response.',
    },
  ];
  if (!Array.isArray(messages)) return blocks;

  for (const rawMessage of messages) {
    if (!rawMessage || typeof rawMessage !== 'object') continue;
    const message = rawMessage as { role?: unknown; content?: unknown };
    const roleTag =
      message.role === 'system'
        ? '[System Instructions]'
        : message.role === 'assistant'
          ? '[Previous Assistant Response]'
          : '[User Message]';

    if (typeof message.content === 'string') {
      blocks.push({ type: 'text', text: `${roleTag}\n${message.content}` });
      continue;
    }

    if (Array.isArray(message.content)) {
      blocks.push({ type: 'text', text: roleTag });
      for (const rawPart of message.content) {
        if (!rawPart || typeof rawPart !== 'object') continue;
        const part = rawPart as { type?: unknown; text?: unknown; image_url?: { url?: unknown } };
        if (part.type === 'text' && typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
          const match = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/s);
          if (match) {
            blocks.push({ type: 'image', mimeType: match[1], data: match[2] });
          }
        }
      }
    }
  }

  return blocks;
}

function mapBridgeError(error: unknown): { status: number; message: string } {
  if (error instanceof BridgeHttpError) {
    return { status: error.status, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/429|RESOURCE_EXHAUSTED|rate.?limit|usage limit|quota/i.test(message)) {
    return { status: 429, message };
  }
  if (/authentication required|unauthenticated|\b401\b/i.test(message)) {
    return { status: 401, message };
  }
  return { status: 502, message };
}

class AgyAcpClient {
  private child?: ChildProcess;
  private lines?: Interface;
  private initPromise?: Promise<void>;
  private nextId = 1;
  private stderrTail = '';
  private cachedModels?: string[];
  private readonly pending = new Map<number, PendingRpc>();
  private readonly sessions = new Map<string, { text: string }>();
  private readonly agyBin: string;
  private readonly defaultModel: string;
  private readonly spawnImpl: SpawnAcpProcess;
  private readonly promptTimeoutMs: number;
  private readonly workDir = path.join(os.tmpdir(), 'douyin-shangjia-agy');

  constructor(options: AgyBridgeOptions) {
    this.agyBin = options.agyBin?.trim() || 'agy';
    this.defaultModel = options.defaultModel?.trim() || DEFAULT_MODEL;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.promptTimeoutMs = options.requestTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
  }

  private withStderr(message: string): string {
    const detail = this.stderrTail.trim();
    return detail ? `${message} (${detail})` : message;
  }

  private writeJsonRpc(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(this.withStderr('agy acp stdin is unavailable'));
    }
    stdin.write(JSON.stringify(payload) + '\n');
  }

  private resetProcess(reason: string): void {
    const error = new Error(this.withStderr(reason));
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
    this.lines?.close();
    this.lines = undefined;
    const child = this.child;
    this.child = undefined;
    this.initPromise = undefined;
    if (child) {
      child.stdin?.destroy();
      child.stderr?.destroy();
      child.kill();
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let message: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string; code?: number };
    };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    // Never allow agent-initiated tool permission requests to run in bridge mode.
    if (message.id !== undefined && typeof message.method === 'string') {
      try {
        this.writeJsonRpc({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } });
      } catch {
        // Ignore write errors during shutdown.
      }
      return;
    }

    if (message.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    if (message.method === 'session/update') {
      const params = message.params as {
        sessionId?: string;
        update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
      } | undefined;
      const session = params?.sessionId ? this.sessions.get(params.sessionId) : undefined;
      if (
        session &&
        params?.update?.sessionUpdate === 'agent_message_chunk' &&
        params.update.content?.type === 'text' &&
        typeof params.update.content.text === 'string'
      ) {
        session.text += params.update.content.text;
      }
    }
  }

  private rpc<T>(method: string, params: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(this.withStderr(`agy acp ${method} timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.writeJsonRpc({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private ensureInitialized(): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.stderrTail = '';
    const child = this.spawnImpl(
      this.agyBin,
      ['acp', '--include-default-customizations=false', '--disable-telemetry'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    if (!child.stdout || !child.stdin) {
      child.kill();
      return Promise.reject(new Error('agy acp child process is missing stdio pipes'));
    }

    this.child = child;
    const lines = createInterface({ input: child.stdout });
    this.lines = lines;
    lines.on('line', line => this.handleLine(line));

    child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
    });
    child.on('error', err => {
      if (this.child === child) this.resetProcess(`agy acp process error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.resetProcess(`agy acp exited (code=${String(code)}, signal=${String(signal)})`);
      }
    });
    child.stdin.on('error', err => {
      if (this.child === child) this.resetProcess(`agy acp stdin error: ${err.message}`);
    });

    const pendingInit = this.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
      .then(() => undefined)
      .catch(error => {
        if (this.child === child) {
          this.resetProcess(error instanceof Error ? error.message : String(error));
        }
        throw error;
      });
    this.initPromise = pendingInit;
    return pendingInit;
  }

  private async createSession(): Promise<AgySessionInfo> {
    await this.ensureInitialized();
    fs.mkdirSync(this.workDir, { recursive: true });
    const session = await this.rpc<AgySessionInfo>('session/new', {
      cwd: this.workDir,
      mcpServers: [],
    });
    const modelIds = session.models?.availableModels
      ?.map(item => item.modelId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (modelIds && modelIds.length > 0) {
      this.cachedModels = modelIds;
    }
    return session;
  }

  async listModels(): Promise<string[]> {
    if (this.cachedModels?.length) return this.cachedModels;
    await this.createSession();
    return this.cachedModels?.length ? this.cachedModels : [this.defaultModel];
  }

  async complete(input: {
    model?: string;
    messages: unknown;
    signal?: AbortSignal;
  }): Promise<{ model: string; content: string; usage?: AgyPromptUsage }> {
    if (input.signal?.aborted) {
      throw new BridgeHttpError(499, 'Client closed request');
    }

    const session = await this.createSession();
    const targetModel = input.model?.trim() || this.defaultModel;
    const available = session.models?.availableModels
      ?.map(item => item.modelId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (available && available.length > 0 && !available.includes(targetModel)) {
      throw new BridgeHttpError(
        400,
        `Unknown model "${targetModel}". Available models: ${available.join(', ')}`,
      );
    }
    if (session.models?.currentModelId !== targetModel) {
      await this.rpc('session/set_model', { sessionId: session.sessionId, modelId: targetModel });
    }

    const state = { text: '' };
    this.sessions.set(session.sessionId, state);

    let abortListener: (() => void) | undefined;
    try {
      const promptPromise = this.rpc<AgyPromptResult>('session/prompt', {
        sessionId: session.sessionId,
        prompt: openAiMessagesToAcpBlocks(input.messages),
      }, this.promptTimeoutMs);

      let promptResult: AgyPromptResult | undefined;
      if (input.signal) {
        promptResult = await Promise.race([
          promptPromise,
          new Promise<never>((_resolve, reject) => {
            abortListener = () => {
              try {
                this.writeJsonRpc({
                  jsonrpc: '2.0',
                  method: 'session/cancel',
                  params: { sessionId: session.sessionId },
                });
              } catch {
                // Ignore cancellation write errors if process already exited.
              }
              reject(new BridgeHttpError(499, 'Client aborted request'));
            };
            if (input.signal!.aborted) abortListener();
            else input.signal!.addEventListener('abort', abortListener, { once: true });
          }),
        ]);
      } else {
        promptResult = await promptPromise;
      }

      return { model: targetModel, content: state.text.trim(), usage: promptResult?.usage };
    } finally {
      this.sessions.delete(session.sessionId);
      if (abortListener && input.signal) {
        input.signal.removeEventListener('abort', abortListener);
      }
    }
  }

  close(): void {
    this.resetProcess('agy bridge closed');
  }
}

export function createAgyOpenAiBridge(options: AgyBridgeOptions): AgyOpenAiBridge {
  const client = new AgyAcpClient(options);
  const expectedToken = Buffer.from(options.token);
  const router = express.Router();

  router.use((req, res, next) => {
    const auth = req.get('authorization') ?? '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    const supplied = Buffer.from(match?.[1] ?? '');
    if (
      expectedToken.length === 0 ||
      supplied.length !== expectedToken.length ||
      !timingSafeEqual(expectedToken, supplied)
    ) {
      res.status(401).json({
        error: { message: 'Unauthorized', type: 'authentication_error' },
      });
      return;
    }
    next();
  });

  router.use(express.json({ limit: '25mb' }));

  router.get('/models', async (_req, res) => {
    try {
      const models = await client.listModels();
      res.json({
        object: 'list',
        data: models.map(id => ({ id, object: 'model' })),
      });
    } catch (error) {
      const mapped = mapBridgeError(error);
      res.status(mapped.status).json({ error: { message: mapped.message } });
    }
  });

  router.post('/chat/completions', async (req, res) => {
    const body = req.body as { model?: unknown; messages?: unknown; stream?: unknown } | undefined;
    if (!body || !Array.isArray(body.messages)) {
      res.status(400).json({ error: { message: 'messages must be a non-empty array' } });
      return;
    }
    if (body.stream === true) {
      res.status(400).json({ error: { message: 'Streaming is not supported by the local agy bridge' } });
      return;
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    const startedAt = performance.now();
    try {
      const requestedModel = typeof body.model === 'string' ? body.model : undefined;
      const result = await client.complete({
        model: requestedModel,
        messages: body.messages,
        signal: controller.signal,
      });
      const durationMs = Math.round(performance.now() - startedAt);
      const rawUsage = result.usage;
      const hasUsage =
        rawUsage !== undefined &&
        (typeof rawUsage.inputTokens === 'number' || typeof rawUsage.totalTokens === 'number');
      const promptTokens = rawUsage?.inputTokens ?? 0;
      const completionTokens = rawUsage?.outputTokens ?? 0;
      const totalTokens = rawUsage?.totalTokens ?? promptTokens + completionTokens;
      const usage = hasUsage
        ? {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
            ...(typeof rawUsage.cachedReadTokens === 'number' && {
              prompt_tokens_details: { cached_tokens: rawUsage.cachedReadTokens },
            }),
          }
        : undefined;

      console.info(
        `[agy-bridge] model=${result.model} ms=${durationMs}${
          usage ? ` in=${usage.prompt_tokens} cached=${rawUsage?.cachedReadTokens ?? 0} out=${usage.completion_tokens}` : ''
        }`,
      );

      res.json({
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: result.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result.content },
            finish_reason: 'stop',
          },
        ],
        ...(usage && { usage }),
      });
    } catch (error) {
      if (!res.headersSent) {
        const mapped = mapBridgeError(error);
        res.status(mapped.status).json({ error: { message: mapped.message } });
      }
    } finally {
      res.off('close', onClose);
    }
  });

  return {
    router,
    close: () => client.close(),
  };
}
