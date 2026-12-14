import { createHash, timingSafeEqual } from 'node:crypto';
import type { PublishPolicy } from './publish-policy.js';
import type { FanoutConfig, PipelineStep } from '../types.js';

export interface ExternalWebhookClient {
  caller_id: string;
  token: string;
  allow_auto_publish: boolean;
  allowed_target_shop_ids?: string[];
}

const CALLER_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function constantTimeEqual(left: string, right: string): boolean {
  return timingSafeEqual(sha256(left), sha256(right));
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalSort(item));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = canonicalSort(v);
    }
    return sorted;
  }
  return value;
}

/**
 * Parses and validates configured external Webhook callers.
 */
export function parseExternalWebhookClients(
  raw: string | undefined,
  internalToken?: string,
): ExternalWebhookClient[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('EXTERNAL_WEBHOOK_CLIENTS_JSON 必须是合法的 JSON 数组。');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('EXTERNAL_WEBHOOK_CLIENTS_JSON 必须是 JSON 数组。');
  }

  const trimmedInternal = internalToken?.trim() || undefined;
  const seenCallers = new Set<string>();
  const seenTokens: string[] = [];
  const clients: ExternalWebhookClient[] = [];

  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('外部 Webhook 客户端配置项必须是对象。');
    }
    const rec = item as Record<string, unknown>;
    const callerId = typeof rec.caller_id === 'string' ? rec.caller_id.trim() : '';
    if (!CALLER_ID_PATTERN.test(callerId)) {
      throw new Error('外部 Webhook caller_id 格式无效。');
    }
    if (seenCallers.has(callerId)) {
      throw new Error(`存在重复的外部 Webhook caller_id: ${callerId}`);
    }
    seenCallers.add(callerId);

    const token = typeof rec.token === 'string' ? rec.token.trim() : '';
    if (!token) {
      throw new Error(`外部 Webhook 客户端 ${callerId} 缺少非空 token。`);
    }
    if (trimmedInternal && constantTimeEqual(token, trimmedInternal)) {
      throw new Error('外部 Webhook 凭证不能与 INTERNAL_API_TOKEN 相同。');
    }
    if (seenTokens.some(existing => constantTimeEqual(existing, token))) {
      throw new Error('外部 Webhook 客户端 token 不能重复。');
    }
    seenTokens.push(token);

    if (typeof rec.allow_auto_publish !== 'boolean') {
      throw new Error(`外部 Webhook 客户端 ${callerId} 的 allow_auto_publish 必须是布尔值。`);
    }

    let allowedTargetShopIds: string[] | undefined;
    if (rec.allowed_target_shop_ids !== undefined) {
      if (!Array.isArray(rec.allowed_target_shop_ids) || rec.allowed_target_shop_ids.length === 0) {
        throw new Error(`外部 Webhook 客户端 ${callerId} 的 allowed_target_shop_ids 必须是非空数组。`);
      }
      const trimmedShops = rec.allowed_target_shop_ids.map(id =>
        typeof id === 'string' ? id.trim() : '',
      );
      if (trimmedShops.some(id => !id) || new Set(trimmedShops).size !== trimmedShops.length) {
        throw new Error(`外部 Webhook 客户端 ${callerId} 的 allowed_target_shop_ids 包含无效或重复店铺 ID。`);
      }
      allowedTargetShopIds = trimmedShops;
    }

    clients.push({
      caller_id: callerId,
      token,
      allow_auto_publish: rec.allow_auto_publish,
      ...(allowedTargetShopIds && { allowed_target_shop_ids: allowedTargetShopIds }),
    });
  }

  return clients;
}

/**
 * Extracts an external Webhook bearer or header credential from HTTP headers.
 */
export function extractExternalWebhookToken(headers: {
  webhookToken?: string;
  authorization?: string;
}): string | null {
  const direct = typeof headers.webhookToken === 'string' ? headers.webhookToken.trim() : '';
  if (direct) return direct;
  const auth = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
  const bearerMatch = auth.match(/^Bearer\s+(.+)$/i);
  const bearer = bearerMatch?.[1]?.trim() ?? '';
  return bearer || null;
}

/**
 * Authenticates an external Webhook token in constant time while rejecting the internal API token.
 */
export function authenticateExternalWebhookCaller(
  clients: readonly ExternalWebhookClient[],
  suppliedToken: string | null,
  internalToken?: string,
): ExternalWebhookClient | null {
  const token = suppliedToken?.trim() ?? '';
  if (!token || clients.length === 0) return null;
  const trimmedInternal = internalToken?.trim() || undefined;
  const isInternalToken = trimmedInternal ? constantTimeEqual(token, trimmedInternal) : false;

  let matched: ExternalWebhookClient | null = null;
  for (const client of clients) {
    if (constantTimeEqual(client.token, token)) {
      matched = client;
    }
  }
  return isInternalToken ? null : matched;
}

/**
 * Computes a deterministic request fingerprint covering execution, publish policy, and target shop scope.
 */
export function canonicalWebhookFingerprint(input: {
  raw_prompt: string;
  pipeline: readonly PipelineStep[];
  publish_policy: PublishPolicy | null;
  target_shop_id: string | null;
  target_shop_ids?: readonly string[];
  fanout_config?: FanoutConfig | null;
}): string {
  const sortedTargets = input.target_shop_ids?.length
    ? [...new Set(input.target_shop_ids.map(id => id.trim()).filter(Boolean))].sort()
    : undefined;
  const normalizedFanout = input.fanout_config
    ? {
        target_shop_ids: [...new Set(input.fanout_config.target_shop_ids)].sort(),
        downstream_pipeline: input.fanout_config.downstream_pipeline,
        publish_policy: input.fanout_config.publish_policy,
      }
    : undefined;
  const payload = canonicalSort({
    raw_prompt: input.raw_prompt,
    pipeline: input.pipeline,
    publish_policy: input.publish_policy,
    target_shop_id: input.target_shop_id,
    ...(sortedTargets && sortedTargets.length > 1 ? { target_shop_ids: sortedTargets } : {}),
    ...(normalizedFanout ? { fanout_config: normalizedFanout } : {}),
  });
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Derives a caller-scoped deterministic job ID for `(caller_id, event_id)` deduplication.
 */
export function deterministicWebhookJobId(callerId: string, eventId: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['webhook', callerId, eventId]), 'utf8')
    .digest('hex');
  return `job_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
