import type { DatabaseSync } from 'node:sqlite';

export function initializeSchema(db: DatabaseSync, schema: string): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='jobs' AND type='table'").get();
  const upgrade = table && !String(table.sql).includes("'awaiting_reconciliation'");
  const legacyOwner = table && !db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='owner_id'").get();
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
      } else {
        db.exec(`INSERT INTO jobs_migrated(job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
          error_msg, created_at, updated_at)
          SELECT job_id, source, owner_id, raw_prompt, pipeline_json, current_step, status,
            error_msg, created_at, updated_at FROM jobs ORDER BY rowid`);
      }
      db.exec('DROP TABLE jobs; ALTER TABLE jobs_migrated RENAME TO jobs');
    }
    db.exec(schema);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='publish_policy'").get()) {
      db.exec("ALTER TABLE jobs ADD COLUMN publish_policy TEXT CHECK (publish_policy IN ('draft_only', 'manual_review'))");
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
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='source_1688_offer_id'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN source_1688_offer_id TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidate_items') WHERE name='douyin_detail_screenshot_path'").get()) {
      db.exec('ALTER TABLE candidate_items ADD COLUMN douyin_detail_screenshot_path TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('draft_attempts') WHERE name='target_shop_id'").get()) {
      db.exec('ALTER TABLE draft_attempts ADD COLUMN target_shop_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_draft_attempts_target_shop ON draft_attempts (target_shop_id)');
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
