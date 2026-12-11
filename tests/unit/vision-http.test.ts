import { describe, expect, it, vi } from 'vitest';
import { createVisionHttpClient, parseVisionJson } from '../../src/adapters/vision-http.js';

const env = {
  MIDSCENE_MODEL_BASE_URL: 'https://vision.example/v1/',
  MIDSCENE_MODEL_API_KEY: 'default-key',
  MIDSCENE_MODEL_NAME: 'default-model',
};
const prompt = { prompt: '只依据附图', images: [{ name: '截图', url: 'data:image/jpeg;base64,aW1hZ2U=' }] };
const answer = (content: string) => Response.json({
  choices: [{ message: { content } }], usage: { prompt_tokens: 8, completion_tokens: 2 },
});

describe('OpenAI 兼容视觉 HTTP', () => {
  it('采用 Insight 配置并提交原图数据，返回 JSON 和 token 用量', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(answer('```json\n{"title":"上衣"}\n```'));
    const client = createVisionHttpClient({
      ...env, MIDSCENE_INSIGHT_MODEL_BASE_URL: 'https://insight.example/v1/chat/completions',
      MIDSCENE_INSIGHT_MODEL_NAME: 'insight-model',
    }, fetch)!;
    const usage = vi.fn();
    expect(parseVisionJson(await client.ask(prompt, usage))).toEqual({ title: '上衣' });
    expect(usage).toHaveBeenCalledWith({ promptTokens: 8, completionTokens: 2 });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://insight.example/v1/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer default-key' });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'insight-model', temperature: 0, messages: [
        { role: 'system', content: '仅输出合法 JSON，不要输出解释、标签或 Markdown 代码块。' },
        { role: 'user', content: [
          { type: 'text', text: prompt.prompt }, { type: 'image_url', image_url: { url: prompt.images[0].url } },
        ] },
      ],
    });
  });

  it('严格解析 JSON 和布尔值', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(answer('false'))
      .mockResolvedValueOnce(answer('"false"')).mockResolvedValueOnce(answer('说明文字 {"title":"上衣"}'));
    const client = createVisionHttpClient(env, fetch)!;
    await expect(client.boolean(prompt, vi.fn())).resolves.toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      temperature: 0,
      messages: [
        { role: 'system', content: '仅输出 JSON 布尔字面量 true 或 false，不要输出其他字符。' },
        { role: 'user' },
      ],
    });
    await expect(client.boolean(prompt, vi.fn())).rejects.toThrow('未能确定商品主图是否带 Logo');
    const invalid = await client.ask(prompt, vi.fn());
    expect(() => parseVisionJson(invalid)).toThrow(SyntaxError);
  });

  it.each([
    'ant-ling', 'deepseek', 'doubao-seed', 'doubao-vision', 'glm-v',
    'kimi', 'kimi3', 'tencent-hy', 'xiaomi-mimo',
  ])('%s 默认关闭 thinking', async family => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(answer('false'));
    const client = createVisionHttpClient({ ...env, MIDSCENE_MODEL_FAMILY: family }, fetch)!;
    await expect(client.boolean(prompt, vi.fn())).resolves.toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      thinking: { type: 'disabled' },
    });
  });

  it.each([
    { MIDSCENE_MODEL_FAMILY: 'deepseek', MIDSCENE_MODEL_REASONING_ENABLED: 'true' },
    { MIDSCENE_MODEL_FAMILY: 'deepseek', MIDSCENE_MODEL_REASONING_ENABLED: 'default' },
    {
      MIDSCENE_MODEL_FAMILY: 'gemini', MIDSCENE_INSIGHT_MODEL_FAMILY: 'deepseek',
      MIDSCENE_MODEL_REASONING_ENABLED: 'false', MIDSCENE_INSIGHT_MODEL_REASONING_ENABLED: 'true',
    },
    { MIDSCENE_MODEL_FAMILY: 'gemini' },
    { MIDSCENE_MODEL_FAMILY: 'deepseek', MIDSCENE_INSIGHT_MODEL_FAMILY: 'gemini' },
    { MIDSCENE_MODEL_FAMILY: 'deepseek', MIDSCENE_MODEL_BASE_URL: 'https://openrouter.ai/api/v1' },
    {},
  ])('%j 省略 thinking 字段', async config => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(answer('{}'));
    const client = createVisionHttpClient({ ...env, ...config }, fetch)!;
    await client.ask(prompt, vi.fn());
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).not.toHaveProperty('thinking');
  });

  it.each([402, 429])('保留 HTTP %d 状态和响应退避信息', async status => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"retryDelay":"44s"}', { status }));
    const client = createVisionHttpClient(env, fetch)!;
    await expect(client.ask(prompt, vi.fn())).rejects.toMatchObject({ status, message: expect.stringContaining('44s') });
  });

  it('配置请求超时并支持阶段中止', async () => {
    const fetch: typeof globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const client = createVisionHttpClient({ ...env, MIDSCENE_INSIGHT_MODEL_TIMEOUT: '5' }, fetch)!;
    await expect(client.ask(prompt, vi.fn())).rejects.toMatchObject({ name: 'TimeoutError' });
    const stage = new AbortController();
    const pending = client.ask(prompt, vi.fn(), stage.signal);
    stage.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('缺少配置或协议不兼容时交给原有 agent', () => {
    expect(createVisionHttpClient({})).toBeUndefined();
    expect(createVisionHttpClient({ ...env, MIDSCENE_INSIGHT_MODEL_PROTOCOL: 'openai-responses' })).toBeUndefined();
  });
});
