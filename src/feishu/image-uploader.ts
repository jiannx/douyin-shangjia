import fs from 'node:fs';
import path from 'node:path';

export type FeishuImageUploader = (image: string | Blob) => Promise<string | null>;

const DEFAULT_TOKEN_TTL_SECONDS = 7200;
const TOKEN_REFRESH_BUFFER_MS = 300_000;

/**
 * 将本地验证码截图上传至飞书开放平台，换取可用于互动卡片 img_key 的 image_key
 * API: POST https://open.feishu.cn/open-apis/im/v1/images
 */
export function createFeishuImageUploader(
  appId = process.env.FEISHU_APP_ID,
  appSecret = process.env.FEISHU_APP_SECRET,
): FeishuImageUploader {
  let cached: { token: string; expiresAt: number } | null = null;

  async function getTenantToken(forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
      return cached.token;
    }
    const tokenRes = await fetch(
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(4_000),
      },
    );
    if (!tokenRes.ok) {
      throw new Error(`Feishu token request failed (${tokenRes.status})`);
    }
    const tokenJson = (await tokenRes.json()) as { tenant_access_token?: string; expire?: number };
    if (!tokenJson.tenant_access_token) {
      cached = null;
      return null;
    }
    const ttlMs = (typeof tokenJson.expire === 'number' && tokenJson.expire > 0
      ? tokenJson.expire
      : DEFAULT_TOKEN_TTL_SECONDS) * 1000;
    const bufferMs = Math.min(TOKEN_REFRESH_BUFFER_MS, Math.floor(ttlMs / 2));
    cached = { token: tokenJson.tenant_access_token, expiresAt: Date.now() + ttlMs - bufferMs };
    return cached.token;
  }

  async function postImage(image: Blob, fileName: string, token: string): Promise<Response> {
    const form = new FormData();
    form.append('image_type', 'message');
    form.append('image', image, fileName);
    return fetch('https://open.feishu.cn/open-apis/im/v1/images', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
      signal: AbortSignal.timeout(8_000),
    });
  }

  return async (input: string | Blob): Promise<string | null> => {
    if (!appId || !appSecret || appId.includes('xxxx')) {
      return null;
    }
    const fromFile = typeof input === 'string';
    if (fromFile && !fs.existsSync(input)) return null;

    let token = await getTenantToken();
    if (!token) return null;

    const image = fromFile ? new Blob([new Uint8Array(fs.readFileSync(input))], { type: 'image/png' }) : input;
    const fileName = fromFile ? path.basename(input) : 'pause.png';
    let uploadRes = await postImage(image, fileName, token);
    if (uploadRes.status === 401) {
      cached = null;
      token = await getTenantToken(true);
      if (!token) return null;
      uploadRes = await postImage(image, fileName, token);
    }
    if (!uploadRes.ok) {
      throw new Error(`Feishu image upload failed (${uploadRes.status})`);
    }

    const uploadJson = (await uploadRes.json()) as { data?: { image_key?: string } };
    return uploadJson.data?.image_key ?? null;
  };
}
