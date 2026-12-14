import { describe, expect, it } from 'vitest';
import {
  authenticateExternalWebhookCaller,
  canonicalWebhookFingerprint,
  deterministicWebhookJobId,
  extractExternalWebhookToken,
  parseExternalWebhookClients,
} from '../../src/domain/webhook-auth.js';

describe('webhook-auth & request fingerprint', () => {
  const internalToken = 'internal-secret-token-xyz';

  it('parses valid external clients and rejects duplicates or internal token reuse', () => {
    expect(parseExternalWebhookClients(undefined, internalToken)).toEqual([]);
    expect(parseExternalWebhookClients('  ', internalToken)).toEqual([]);

    const clients = parseExternalWebhookClients(
      JSON.stringify([
        { caller_id: 'erp-main', token: 'ext-token-1', allow_auto_publish: true, allowed_target_shop_ids: ['shop-a'] },
        { caller_id: 'viewer', token: 'ext-token-2', allow_auto_publish: false },
      ]),
      internalToken,
    );
    expect(clients).toHaveLength(2);
    expect(clients[0]).toEqual({
      caller_id: 'erp-main',
      token: 'ext-token-1',
      allow_auto_publish: true,
      allowed_target_shop_ids: ['shop-a'],
    });
    expect(clients[1]).toEqual({
      caller_id: 'viewer',
      token: 'ext-token-2',
      allow_auto_publish: false,
    });

    expect(() =>
      parseExternalWebhookClients(
        JSON.stringify([{ caller_id: 'bad', token: internalToken, allow_auto_publish: true }]),
        internalToken,
      ),
    ).toThrow('INTERNAL_API_TOKEN');

    expect(() =>
      parseExternalWebhookClients(
        JSON.stringify([
          { caller_id: 'dup', token: 't1', allow_auto_publish: true },
          { caller_id: 'dup', token: 't2', allow_auto_publish: false },
        ]),
        internalToken,
      ),
    ).toThrow('重复');

    expect(() =>
      parseExternalWebhookClients(
        JSON.stringify([
          { caller_id: 'a', token: 'same-secret', allow_auto_publish: true },
          { caller_id: 'b', token: 'same-secret', allow_auto_publish: false },
        ]),
        internalToken,
      ),
    ).toThrow('token 不能重复');
  });

  it('extracts and authenticates external credentials while rejecting internal token', () => {
    const clients = parseExternalWebhookClients(
      JSON.stringify([
        { caller_id: 'caller-a', token: 'tok-a', allow_auto_publish: true },
        { caller_id: 'caller-b', token: 'tok-b', allow_auto_publish: false },
      ]),
      internalToken,
    );

    expect(extractExternalWebhookToken({ webhookToken: ' tok-a ' })).toBe('tok-a');
    expect(extractExternalWebhookToken({ authorization: 'Bearer  tok-b ' })).toBe('tok-b');
    expect(extractExternalWebhookToken({ authorization: 'Basic abc' })).toBeNull();

    expect(authenticateExternalWebhookCaller(clients, 'tok-a', internalToken)?.caller_id).toBe('caller-a');
    expect(authenticateExternalWebhookCaller(clients, 'tok-b', internalToken)?.caller_id).toBe('caller-b');
    expect(authenticateExternalWebhookCaller(clients, internalToken, internalToken)).toBeNull();
    expect(authenticateExternalWebhookCaller(clients, 'unknown', internalToken)).toBeNull();
    expect(authenticateExternalWebhookCaller(clients, null, internalToken)).toBeNull();
  });

  it('computes canonical fingerprints sensitive to execution, policy, and target shop scope', () => {
    const basePipeline = [
      { module: 'M1_Discover' as const, params: { keyword: '夹克', limit: 10, sales_min: 10, sales_max: 1000 } },
      { module: 'M5a_Draft' as const, params: { erp: 'doudian', copy_mode: 'matched_offers', target_shop_id: 'shop-1' } },
    ];
    const reorderedPipeline = [
      { module: 'M1_Discover' as const, params: { sales_max: 1000, sales_min: 10, limit: 10, keyword: '夹克' } },
      { module: 'M5a_Draft' as const, params: { target_shop_id: 'shop-1', copy_mode: 'matched_offers', erp: 'doudian' } },
    ];

    const fp1 = canonicalWebhookFingerprint({
      raw_prompt: '夹克',
      pipeline: basePipeline,
      publish_policy: 'auto',
      target_shop_id: 'shop-1',
    });
    const fp2 = canonicalWebhookFingerprint({
      raw_prompt: '夹克',
      pipeline: reorderedPipeline,
      publish_policy: 'auto',
      target_shop_id: 'shop-1',
    });
    expect(fp1).toBe(fp2);

    expect(
      canonicalWebhookFingerprint({
        raw_prompt: '夹克',
        pipeline: basePipeline,
        publish_policy: 'manual_review',
        target_shop_id: 'shop-1',
      }),
    ).not.toBe(fp1);

    expect(
      canonicalWebhookFingerprint({
        raw_prompt: '夹克',
        pipeline: basePipeline,
        publish_policy: 'auto',
        target_shop_id: 'shop-2',
      }),
    ).not.toBe(fp1);

    expect(deterministicWebhookJobId('caller-a', 'evt-1')).toBe(deterministicWebhookJobId('caller-a', 'evt-1'));
    expect(deterministicWebhookJobId('caller-a', 'evt-1')).not.toBe(deterministicWebhookJobId('caller-b', 'evt-1'));

    const fanoutA = {
      raw_prompt: '夹克',
      pipeline: basePipeline.slice(0, 1),
      publish_policy: null,
      target_shop_id: null,
      target_shop_ids: ['shop-b', 'shop-a'],
      fanout_config: {
        target_shop_ids: ['shop-b', 'shop-a'],
        downstream_pipeline: [basePipeline[1]],
        publish_policy: 'manual_review' as const,
      },
    };
    const fanoutB = {
      ...fanoutA,
      target_shop_ids: ['shop-a', 'shop-b'],
      fanout_config: {
        ...fanoutA.fanout_config,
        target_shop_ids: ['shop-a', 'shop-b'],
      },
    };
    expect(canonicalWebhookFingerprint(fanoutA)).toBe(canonicalWebhookFingerprint(fanoutB));
    expect(canonicalWebhookFingerprint({
      ...fanoutA,
      target_shop_ids: ['shop-a', 'shop-c'],
      fanout_config: { ...fanoutA.fanout_config, target_shop_ids: ['shop-a', 'shop-c'] },
    })).not.toBe(canonicalWebhookFingerprint(fanoutA));
    expect(canonicalWebhookFingerprint({
      ...fanoutA,
      fanout_config: { ...fanoutA.fanout_config, publish_policy: 'auto' },
    })).not.toBe(canonicalWebhookFingerprint(fanoutA));
  });
});
