import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePublishPolicy } from '../../src/domain/publish-policy.js';
import { TaskStore } from '../../src/store/task-store.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

describe('publish-policy & schema migration', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves draft_only, manual_review, and auto while rejecting invalid or conflicting options', () => {
    const withDraft = [{ module: 'M5a_Draft' as const, params: {} }];
    const withLegacyFalse = [{ module: 'M5a_Draft' as const, params: { publish_after_review: false } }];
    const withLegacyTrue = [{ module: 'M5a_Draft' as const, params: { publish_after_review: true } }];
    const withoutDraft = [{ module: 'M1_Discover' as const, params: {} }];

    expect(resolvePublishPolicy(withDraft, 'draft_only')).toBe('draft_only');
    expect(resolvePublishPolicy(withDraft, 'manual_review')).toBe('manual_review');
    expect(resolvePublishPolicy(withDraft, 'auto')).toBe('auto');
    expect(resolvePublishPolicy(withDraft)).toBe('manual_review');
    expect(resolvePublishPolicy(withLegacyFalse)).toBe('draft_only');
    expect(resolvePublishPolicy(withoutDraft)).toBeNull();

    expect(() => resolvePublishPolicy(withDraft, 'unknown')).toThrow('上架策略必须为 draft_only、manual_review 或 auto');
    expect(() => resolvePublishPolicy(withoutDraft, 'auto')).toThrow('上架策略需要先选择草稿阶段');
    expect(() => resolvePublishPolicy(withLegacyFalse, 'auto')).toThrow('上架策略与 publish_after_review 冲突');
    expect(() => resolvePublishPolicy(withLegacyTrue, 'auto')).toThrow('上架策略与 publish_after_review 冲突');
  });

  it('upgrades existing SQLite jobs CHECK constraint to allow auto while preserving existing rows and policies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-policy-mig-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'legacy.db');

    const oldSchema = fs
      .readFileSync(path.resolve('schema.sql'), 'utf8')
      .replace(
        "CHECK (publish_policy IN ('draft_only', 'manual_review', 'auto'))",
        "CHECK (publish_policy IN ('draft_only', 'manual_review'))",
      );

    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(oldSchema);
      db.prepare(`
        INSERT INTO jobs (job_id, source, owner_id, raw_prompt, pipeline_json, status, publish_policy)
        VALUES (?, 'dashboard', 'dash-user', '旧草稿单', '[{"module":"M5a_Draft","params":{}}]', 'done', 'draft_only')
      `).run('job_11111111-1111-4111-8111-000000000001');
      db.prepare(`
        INSERT INTO jobs (job_id, source, owner_id, raw_prompt, pipeline_json, status, publish_policy)
        VALUES (?, 'integration', 'n8n-user', '旧审批单', '[{"module":"M5a_Draft","params":{}}]', 'awaiting_publish_confirm', 'manual_review')
      `).run('job_22222222-2222-4222-8222-000000000002');
      db.prepare(`
        INSERT INTO supplier_shops (shop_id, shop_url) VALUES ('shop_legacy', 'https://legacy.1688.com')
      `).run();
      db.prepare(`
        INSERT INTO publish_batches (batch_id, job_id, supplier_shop_id, report_json, status)
        VALUES ('batch_legacy', 'job_22222222-2222-4222-8222-000000000002', 'shop_legacy', '{"erp":"doudian","draft_ids":["d1"]}', 'drafted')
      `).run();
    } finally {
      db.close();
    }

    const store = TaskStore.openWorker(dbPath, 'live');
    try {
      expect(store.getJob('job_11111111-1111-4111-8111-000000000001')?.publish_policy).toBe('draft_only');
      expect(store.getJob('job_22222222-2222-4222-8222-000000000002')?.publish_policy).toBe('manual_review');

      const autoJob = store.createJob({
        job_id: 'job_33333333-3333-4333-8333-000000000003',
        source: 'integration',
        owner_id: 'scheduler',
        raw_prompt: '自动上架单',
        pipeline: [{ module: 'M5a_Draft', params: { erp: 'doudian', copy_mode: 'matched_offers' } }],
        publish_policy: 'auto',
      });
      expect(autoJob.publish_policy).toBe('auto');
    } finally {
      store.close();
    }

    const checkDb = new DatabaseSync(dbPath);
    try {
      const fkViolations = checkDb.prepare('PRAGMA foreign_key_check').all();
      expect(fkViolations).toEqual([]);
    } finally {
      checkDb.close();
    }
  });
});
