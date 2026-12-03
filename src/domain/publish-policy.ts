import type { PipelineStep } from '../types.js';

export type PublishPolicy = 'draft_only' | 'manual_review' | 'auto';

export function resolvePublishPolicy(pipeline: readonly PipelineStep[], requested?: unknown): PublishPolicy | null {
  if (requested !== undefined && requested !== 'draft_only' && requested !== 'manual_review' && requested !== 'auto') {
    throw new Error('上架策略必须为 draft_only、manual_review 或 auto。');
  }
  const draft = pipeline.find(step => step.module === 'M5a_Draft');
  if (!draft) {
    if (requested !== undefined) throw new Error('上架策略需要先选择草稿阶段。');
    return null;
  }
  const legacy = draft.params.publish_after_review;
  const legacyPolicy = legacy === false ? 'draft_only' : 'manual_review';
  if (requested !== undefined && typeof legacy === 'boolean' && requested !== legacyPolicy) {
    throw new Error('上架策略与 publish_after_review 冲突。');
  }
  return requested ?? legacyPolicy;
}
