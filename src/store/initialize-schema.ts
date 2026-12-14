import type { DatabaseSync } from 'node:sqlite';

export interface SchemaInitOptions {
  legacyDefaultTargetShopId?: string | null;
}

export function initializeSchema(db: DatabaseSync, schema: string, options: SchemaInitOptions = {}): void {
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
    const hadShopSupplierHistory = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shop_supplier_history'").get(),
    );
    db.exec(schema);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='publish_policy'").get()) {
      db.exec("ALTER TABLE jobs ADD COLUMN publish_policy TEXT CHECK (publish_policy IN ('draft_only', 'manual_review', 'auto'))");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='parent_job_id'").get()) {
      db.exec('ALTER TABLE jobs ADD COLUMN parent_job_id TEXT REFERENCES jobs(job_id) ON DELETE CASCADE');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='target_shop_id'").get()) {
      db.exec('ALTER TABLE jobs ADD COLUMN target_shop_id TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='fanout_config_json'").get()) {
      db.exec('ALTER TABLE jobs ADD COLUMN fanout_config_json TEXT');
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_parent_target
        ON jobs (parent_job_id, target_shop_id)
        WHERE parent_job_id IS NOT NULL AND target_shop_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_jobs_parent
        ON jobs (parent_job_id)
        WHERE parent_job_id IS NOT NULL;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='source_item_id'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN source_item_id TEXT');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_candidate_items_source
        ON candidate_items (source_item_id)
        WHERE source_item_id IS NOT NULL;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('stage_executions') WHERE name='transition_json'").get()) {
      db.exec('ALTER TABLE stage_executions ADD COLUMN transition_json TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('stage_executions') WHERE name='claimed_at'").get()) {
      db.exec(`
        ALTER TABLE stage_executions ADD COLUMN claimed_at TEXT;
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
    if (!hadShopSupplierHistory) {
      const legacyTarget = options.legacyDefaultTargetShopId?.trim() || null;
      const upsertHistory = db.prepare(`
        INSERT INTO shop_supplier_history (
          target_shop_id, supplier_shop_id, publish_status, last_copy_mode, last_job_id, last_published_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(target_shop_id, supplier_shop_id) DO UPDATE SET
          publish_status = CASE
            WHEN shop_supplier_history.publish_status = 'published' OR excluded.publish_status = 'published' THEN 'published'
            ELSE 'drafted'
          END,
          last_copy_mode = CASE
            WHEN excluded.last_copy_mode IN ('shop_top_offers', 'whole_shop') THEN excluded.last_copy_mode
            ELSE shop_supplier_history.last_copy_mode
          END,
          last_job_id = COALESCE(excluded.last_job_id, shop_supplier_history.last_job_id),
          last_published_at = COALESCE(excluded.last_published_at, shop_supplier_history.last_published_at),
          updated_at = datetime('now')
      `);
      const attempts = db.prepare(`
        SELECT a.job_id, a.shop_id, a.target_shop_id, a.receipt, j.pipeline_json
        FROM draft_attempts a
        JOIN jobs j ON j.job_id = a.job_id
        WHERE a.receipt IS NOT NULL
      `).all() as Array<{
        job_id: string;
        shop_id: string;
        target_shop_id: string | null;
        receipt: string;
        pipeline_json: string;
      }>;
      for (const row of attempts) {
        const target = row.target_shop_id?.trim() || legacyTarget;
        if (!target) continue;
        let hasSuccess = false;
        try {
          const parsed = JSON.parse(row.receipt) as { draft_ids?: unknown[]; items?: Array<{ status?: unknown }> };
          hasSuccess = (Array.isArray(parsed.draft_ids) && parsed.draft_ids.length > 0) ||
            (Array.isArray(parsed.items) && parsed.items.some(i => i?.status === 'draft' || i?.status === 'off_shelf'));
        } catch {
          hasSuccess = false;
        }
        if (!hasSuccess) continue;
        let copyMode: 'matched_offers' | 'shop_top_offers' | 'whole_shop' = row.target_shop_id ? 'matched_offers' : 'whole_shop';
        try {
          const steps = JSON.parse(row.pipeline_json) as Array<{ module?: string; params?: { copy_mode?: string } }>;
          const rawMode = steps.find(s => s.module === 'M5a_Draft')?.params?.copy_mode;
          if (rawMode === 'matched_offers' || rawMode === 'shop_top_offers' || rawMode === 'whole_shop') {
            copyMode = rawMode;
          }
        } catch {
          // Ignore malformed legacy pipeline JSON.
        }
        upsertHistory.run(target, row.shop_id, 'drafted', copyMode, row.job_id, null);
      }

      const batches = db.prepare(`
        SELECT b.batch_id, b.job_id, b.supplier_shop_id, b.status, b.report_json, b.published_at,
               a.target_shop_id AS auth_target
        FROM publish_batches b
        LEFT JOIN publish_authorizations a ON a.batch_id = b.batch_id
        WHERE b.status IN ('drafted', 'confirmed', 'publishing', 'published')
      `).all() as Array<{
        batch_id: string;
        job_id: string;
        supplier_shop_id: string;
        status: string;
        report_json: string | null;
        published_at: string | null;
        auth_target: string | null;
      }>;
      for (const batch of batches) {
        let reportTarget: string | null = null;
        try {
          const parsed = JSON.parse(batch.report_json ?? '{}') as { target_shop_id?: unknown };
          if (typeof parsed.target_shop_id === 'string' && parsed.target_shop_id.trim()) {
            reportTarget = parsed.target_shop_id.trim();
          }
        } catch {
          // Ignore malformed report_json.
        }
        const target = batch.auth_target?.trim() || reportTarget || legacyTarget;
        if (!target) continue;
        const status = batch.status === 'published' ? 'published' : 'drafted';
        upsertHistory.run(target, batch.supplier_shop_id, status, reportTarget ? 'matched_offers' : 'whole_shop', batch.job_id, batch.published_at);
      }

      if (legacyTarget) {
        const legacyShops = db.prepare(`
          SELECT shop_id, publish_status, last_job_id, last_published_at
          FROM supplier_shops
          WHERE publish_status IN ('drafted', 'published')
        `).all() as Array<{
          shop_id: string;
          publish_status: 'drafted' | 'published';
          last_job_id: string | null;
          last_published_at: string | null;
        }>;
        for (const s of legacyShops) {
          upsertHistory.run(legacyTarget, s.shop_id, s.publish_status, 'whole_shop', s.last_job_id, s.last_published_at);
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
