import type { DatabaseSync } from 'node:sqlite';

export function initializeSchema(db: DatabaseSync, schema: string): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='jobs' AND type='table'").get();
  const tableSql = String(table?.sql ?? '');
  const hasPublishPolicy = Boolean(table && db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='publish_policy'").get());
  const upgrade = Boolean(
    table &&
      (!tableSql.includes("'awaiting_reconciliation'") ||
        (hasPublishPolicy && !tableSql.includes("'auto'"))),
  );
  const legacyOwner = Boolean(table && !db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='owner_id'").get());
  if (upgrade || legacyOwner) db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (upgrade || legacyOwner) {
      const definition = schema.match(/CREATE TABLE IF NOT EXISTS jobs [\s\S]*?\n\);/)?.[0];
      if (!definition) throw new Error('Missing jobs schema');
      db.exec(definition.replace('IF NOT EXISTS jobs', 'jobs_migrated'));
      if (legacyOwner) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS legacy_channel_jobs (
            job_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, owner_id TEXT NOT NULL, message_id TEXT
          );
          INSERT OR IGNORE INTO legacy_channel_jobs
            SELECT job_id, feishu_chat_id, sender_open_id, feishu_message_id FROM jobs WHERE feishu_chat_id <> '';
          INSERT INTO jobs_migrated(job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
            error_msg, created_at, updated_at)
          SELECT job_id, CASE WHEN feishu_chat_id = '' THEN 'dashboard' ELSE 'integration' END,
            sender_open_id, raw_prompt, pipeline_json, current_step, status, error_msg, created_at, updated_at FROM jobs ORDER BY rowid;
        `);
      } else if (hasPublishPolicy) {
        db.exec(`INSERT INTO jobs_migrated(job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
          error_msg, created_at, updated_at, publish_policy)
          SELECT job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
            error_msg, created_at, updated_at, publish_policy FROM jobs ORDER BY rowid`);
      } else {
        db.exec(`INSERT INTO jobs_migrated(job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
          error_msg, created_at, updated_at)
          SELECT job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
            error_msg, created_at, updated_at FROM jobs ORDER BY rowid`);
      }
      db.exec('DROP TABLE jobs; ALTER TABLE jobs_migrated RENAME TO jobs');
    }
    const hadPublishAuthorizations = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_authorizations'").get(),
    );
    const hadPublishItemResults = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_item_results'").get(),
    );
    db.exec(schema);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='publish_policy'").get()) {
      db.exec("ALTER TABLE jobs ADD COLUMN publish_policy TEXT CHECK (publish_policy IN ('draft_only', 'manual_review', 'auto'))");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('stage_executions') WHERE name='transition_json'").get()) {
      db.exec('ALTER TABLE stage_executions ADD COLUMN transition_json TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('stage_executions') WHERE name='claimed_at'").get()) {
      db.exec(`
        ALTER TABLE stage_executions ADD COLUMN claimed_at TEXT;
        ALTER TABLE stage_executions ADD COLUMN callback_url TEXT;
        -- Older Workers did not record when an execution reached the device.
        UPDATE stage_executions SET claimed_at = datetime('now');
      `);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='sourcing_status'").get()) {
      db.exec(`
        ALTER TABLE candidate_items ADD COLUMN sourcing_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (sourcing_status IN ('pending', 'matched', 'no_supplier', 'failed'));
        UPDATE candidate_items SET sourcing_status = 'matched' WHERE supplier_shop_id IS NOT NULL;
      `);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='source_1688_offer_id'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN source_1688_offer_id TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='sourcing_candidates_json'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN sourcing_candidates_json TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='douyin_detail_screenshot_path'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN douyin_detail_screenshot_path TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('draft_attempts') WHERE name='target_shop_id'").get()) {
      db.exec('ALTER TABLE draft_attempts ADD COLUMN target_shop_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_draft_attempts_target_shop ON draft_attempts (target_shop_id)');
    if (!db.prepare("SELECT 1 FROM pragma_table_info('publish_authorizations') WHERE name='snapshot_draft_ids_json'").get()) {
      db.exec("ALTER TABLE publish_authorizations ADD COLUMN snapshot_draft_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!hadPublishAuthorizations) {
      const legacyBatches = db.prepare(`
        SELECT batch_id, job_id, report_json, confirmed_by, confirmed_at
        FROM publish_batches
        WHERE confirmed_at IS NOT NULL AND status IN ('confirmed', 'publishing', 'published')
      `).all() as Array<{
        batch_id: string;
        job_id: string;
        report_json: string | null;
        confirmed_by: string | null;
        confirmed_at: string | null;
      }>;
      const verifiedStmt = db.prepare('SELECT draft_id FROM verified_publications WHERE batch_id = ?');
      const insertAuth = db.prepare(`
        INSERT OR IGNORE INTO publish_authorizations (
          batch_id, job_id, target_shop_id, draft_ids_json, snapshot_draft_ids_json,
          authorized_by, authorization_source, authorized_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'manual', COALESCE(?, datetime('now')), datetime('now'))
      `);
      for (const row of legacyBatches) {
        let parsed: Record<string, unknown> = {};
        try {
          const candidate = JSON.parse(row.report_json ?? '{}');
          if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
            parsed = candidate as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
        const rawDraftIds = Array.isArray(parsed.draft_ids)
          ? parsed.draft_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
          : [];
        const uniqueReportIds = [...new Set(rawDraftIds)];
        const draftIds = uniqueReportIds.length
          ? uniqueReportIds
          : verifiedStmt.all(row.batch_id).map(item => String(item.draft_id));
        const targetShopId = typeof parsed.target_shop_id === 'string' && parsed.target_shop_id.trim()
          ? parsed.target_shop_id.trim()
          : null;
        const encoded = JSON.stringify(draftIds);
        insertAuth.run(
          row.batch_id,
          row.job_id,
          targetShopId,
          encoded,
          encoded,
          row.confirmed_by ?? 'legacy',
          row.confirmed_at,
        );
      }
    }
    if (!hadPublishItemResults) {
      const legacyScopes = db.prepare(`
        SELECT a.batch_id, a.job_id, a.target_shop_id, a.draft_ids_json, b.status AS batch_status
        FROM publish_authorizations a
        JOIN publish_batches b ON b.batch_id = a.batch_id
        WHERE b.status <> 'cancelled'
      `).all() as Array<{
        batch_id: string;
        job_id: string;
        target_shop_id: string | null;
        draft_ids_json: string;
        batch_status: string;
      }>;
      const isVerifiedStmt = db.prepare('SELECT 1 FROM verified_publications WHERE batch_id = ? AND draft_id = ?');
      const insertItem = db.prepare(`
        INSERT OR IGNORE INTO publish_item_results (
          batch_id, job_id, draft_id, target_shop_id, status, douyin_product_id,
          retryable, evidence_source, evidence_detail
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
      `);
      for (const scope of legacyScopes) {
        let draftIds: string[] = [];
        try {
          const parsed = JSON.parse(scope.draft_ids_json);
          if (Array.isArray(parsed)) {
            draftIds = parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
          }
        } catch {
          draftIds = [];
        }
        for (const draftId of draftIds) {
          const verified = scope.batch_status === 'published' || Boolean(isVerifiedStmt.get(scope.batch_id, draftId));
          const status = verified ? 'published' : scope.batch_status === 'publishing' ? 'unverified' : 'pending';
          const douyinProductId = verified ? draftId : null;
          const evidenceSource = verified
            ? 'legacy_verified'
            : scope.batch_status === 'publishing'
              ? 'pre_submit_checkpoint'
              : null;
          const evidenceDetail = verified
            ? '历史已核验上架记录'
            : scope.batch_status === 'publishing'
              ? '历史提交中批次，待核验'
              : null;
          insertItem.run(
            scope.batch_id,
            scope.job_id,
            draftId,
            scope.target_shop_id,
            status,
            douyinProductId,
            evidenceSource,
            evidenceDetail,
          );
        }
      }
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage_result_outbox'").get()) {
      db.exec(`
        INSERT INTO worker_notifications(payload_json) SELECT payload_json FROM stage_result_outbox ORDER BY id;
        DELETE FROM stage_result_outbox;
      `);
    }
    if (upgrade) {
      db.exec(`
        -- Old workers could finish a job while a submitted batch was still unresolved.
        UPDATE jobs SET status='awaiting_reconciliation', error_msg='旧版上架批次缺少完整回执，请重新核对 ERP。'
        WHERE status IN ('done','failed') AND current_step=json_array_length(pipeline_json)
          AND EXISTS (SELECT 1 FROM publish_batches b WHERE b.job_id=jobs.job_id
            AND b.confirmed_at IS NOT NULL AND b.status IN ('publishing','failed'));
        INSERT INTO job_step_logs(job_id,step_index,module_name,status,summary_json)
          SELECT job_id,current_step,'M5b_Publish','failed',json_object('message',error_msg) FROM jobs WHERE status='awaiting_reconciliation';
        INSERT INTO worker_notifications(payload_json)
          SELECT json_object('job_id',job_id,'module','M5b_Publish','step_index',current_step,
            'status',status,'error_msg',error_msg,'summary',json('{}'))
            FROM jobs WHERE status='awaiting_reconciliation' AND source='integration';

        -- The previous worker had no pre-click checkpoint. Recover old interrupted imports conservatively.
        INSERT OR IGNORE INTO draft_attempts(job_id, shop_id, source_ids)
          SELECT j.job_id, c.supplier_shop_id, '[]' FROM jobs j JOIN candidate_items c ON c.job_id=j.job_id
          WHERE j.status='running' AND c.filter_decision='qualified' AND c.supplier_shop_id IS NOT NULL
            AND json_extract(j.pipeline_json,'$[' || j.current_step || '].module')='M5a_Draft'
            AND EXISTS (SELECT 1 FROM job_step_logs l WHERE l.job_id=j.job_id AND l.step_index=j.current_step AND l.status='started')
            AND NOT EXISTS (SELECT 1 FROM publish_batches b WHERE b.job_id=j.job_id AND b.supplier_shop_id=c.supplier_shop_id);
      `);
    }
    if (legacyOwner) db.exec(`
      UPDATE worker_notifications SET payload_json = json_set(payload_json, '$.status', 'job_action')
        WHERE json_extract(payload_json, '$.status') = 'card_action';
      UPDATE worker_notifications SET payload_json = json_remove(payload_json, '$.feishu_image_key')
        WHERE json_type(payload_json, '$.feishu_image_key') IS NOT NULL;
    `);
    if ((upgrade || legacyOwner) && db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库迁移后外键不一致');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    if (upgrade || legacyOwner) db.exec('PRAGMA foreign_keys = ON');
  }
}
