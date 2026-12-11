interface VisionPrompt {
  prompt: string;
  images: { name: string; url: string }[];
}

export interface VisionUsage {
  promptTokens: number;
  completionTokens: number;
}

export class VisionHttpError extends Error {
  constructor(public readonly status: number, body: string) {
    super(`HTTP ${status} ${body}`);
  }
}

export function parseVisionJson<T>(answer: unknown): T {
  return (typeof answer === 'string'
    ? JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    : answer) as T;
}

export interface VisionHttpClient {
  ask(input: VisionPrompt, onUsage: (usage: VisionUsage) => void, signal?: AbortSignal): Promise<string>;
  boolean(input: VisionPrompt, onUsage: (usage: VisionUsage) => void, signal?: AbortSignal): Promise<boolean>;
}

// Midscene 1.18.3 sends a thinking object for these families outside OpenRouter.
const thinkingFamilies = new Set([
  'ant-ling', 'deepseek', 'doubao-seed', 'doubao-vision', 'glm-v',
  'kimi', 'kimi3', 'tencent-hy', 'xiaomi-mimo',
]);

function readTokens(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function createVisionHttpClient(
  env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch,
): VisionHttpClient | undefined {
  const config = (key: string) => env[`MIDSCENE_INSIGHT_MODEL_${key}`]?.trim() || env[`MIDSCENE_MODEL_${key}`]?.trim();
  const base = config('BASE_URL');
  const key = config('API_KEY');
  const model = config('NAME');
  const protocol = config('PROTOCOL');
  const authMode = config('AUTH_MODE');
  if (!base || !key || !model || (protocol && protocol !== 'openai-chat')) return;
  if (['HTTP_PROXY', 'SOCKS_PROXY', 'INIT_CONFIG_JSON', 'EXTRA_BODY_JSON', 'ENDPOINT'].some(config) ||
      (authMode && authMode !== 'api-key')) return;

  let endpoint: URL;
  try {
    endpoint = new URL(base);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return;
  } catch {
    return;
  }
  const family = config('FAMILY')?.toLowerCase();
  const reasoning = config('REASONING_ENABLED')?.toLowerCase();
  const disableThinking = family !== undefined && thinkingFamilies.has(family) &&
    endpoint.hostname !== 'openrouter.ai' && reasoning !== 'true' && reasoning !== 'default';

  const basePath = endpoint.pathname.replace(/\/+$/, '');
  endpoint.pathname = basePath.endsWith('/chat/completions') ? basePath : `${basePath}/chat/completions`;
  const timeout = Number(config('TIMEOUT'));
  const timeoutMs = Number.isSafeInteger(timeout) && timeout >= 0 && timeout <= 2_147_483_647 ? timeout : 180_000;

  const ask = async (
    instruction: string, input: VisionPrompt, onUsage: (usage: VisionUsage) => void, signal?: AbortSignal,
  ): Promise<string> => {
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await request(endpoint.href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: signal && timeoutSignal ? AbortSignal.any([signal, timeoutSignal]) : signal ?? timeoutSignal,
      body: JSON.stringify({
        model, temperature: 0,
        ...(disableThinking ? { thinking: { type: 'disabled' } } : {}),
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: [
            { type: 'text', text: input.prompt },
            ...input.images.map(({ url }) => ({ type: 'image_url', image_url: { url } })),
          ] },
        ],
      }),
    });
    if (!response.ok) throw new VisionHttpError(response.status, await response.text());
    const payload = await response.json();
    if (payload?.usage) onUsage({
      promptTokens: readTokens(payload.usage.prompt_tokens),
      completionTokens: readTokens(payload.usage.completion_tokens),
    });
    const answer = payload?.choices?.[0]?.message?.content;
    if (typeof answer !== 'string' || !answer.trim()) throw new Error('视觉模型未返回有效文本');
    return answer;
  };

  return {
    ask(input, onUsage, signal) {
      return ask('仅输出合法 JSON，不要输出解释、标签或 Markdown 代码块。', input, onUsage, signal);
    },
    async boolean(input, onUsage, signal) {
      const answer = await ask('仅输出 JSON 布尔字面量 true 或 false，不要输出其他字符。', input, onUsage, signal);
      const result = parseVisionJson<unknown>(answer);
      if (typeof result !== 'boolean') throw new Error('未能确定商品主图是否带 Logo');
      return result;
    },
  };
}
