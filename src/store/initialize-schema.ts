import type { DatabaseSync } from 'node:sqlite';

export function initializeSchema(db: DatabaseSync, schema: string): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='jobs' AND type='table'").get();
  const upgrade = table && !String(table.sql).includes("'awaiting_reconciliation'");
  if (upgrade) db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (upgrade) {
      const definition = schema.match(/CREATE TABLE IF NOT EXISTS jobs [\s\S]*?\n\);/)?.[0];
      if (!definition) throw new Error('Missing jobs schema');
      db.exec(definition.replace('IF NOT EXISTS jobs', 'jobs_migrated'));
      db.exec('INSERT INTO jobs_migrated SELECT * FROM jobs ORDER BY rowid');
      db.exec('DROP TABLE jobs; ALTER TABLE jobs_migrated RENAME TO jobs');
    }
    db.exec(schema);
    if (upgrade) {
      db.exec(`
        INSERT INTO worker_notifications(payload_json) SELECT payload_json FROM stage_result_outbox ORDER BY id;
        DELETE FROM stage_result_outbox;

        -- Old workers could finish a job while a submitted batch was still unresolved.
        UPDATE jobs SET status='awaiting_reconciliation', error_msg='旧版上架批次缺少完整回执，请重新核对 ERP。'
        WHERE status IN ('done','failed') AND current_step=json_array_length(pipeline_json)
          AND EXISTS (SELECT 1 FROM publish_batches b WHERE b.job_id=jobs.job_id
            AND b.confirmed_at IS NOT NULL AND b.status IN ('publishing','failed'));
        INSERT INTO job_step_logs(job_id,step_index,module_name,status,summary_json)
          SELECT job_id,current_step,'M5b_Publish','failed',json_object('message',error_msg) FROM jobs WHERE status='awaiting_reconciliation';
        INSERT INTO worker_notifications(payload_json)
          SELECT json_object('job_id',job_id,'module','M5b_Publish','step_index',current_step,
            'status',status,'error_msg',error_msg,'summary',json('{}')) FROM jobs WHERE status='awaiting_reconciliation';

        -- The previous worker had no pre-click checkpoint. Recover old interrupted imports conservatively.
        INSERT OR IGNORE INTO draft_attempts(job_id, shop_id, source_ids)
          SELECT j.job_id, c.supplier_shop_id, '[]' FROM jobs j JOIN candidate_items c ON c.job_id=j.job_id
          WHERE j.status='running' AND c.filter_decision='qualified' AND c.supplier_shop_id IS NOT NULL
            AND json_extract(j.pipeline_json,'$[' || j.current_step || '].module')='M5a_Draft'
            AND EXISTS (SELECT 1 FROM job_step_logs l WHERE l.job_id=j.job_id AND l.step_index=j.current_step AND l.status='started')
            AND NOT EXISTS (SELECT 1 FROM publish_batches b WHERE b.job_id=j.job_id AND b.supplier_shop_id=c.supplier_shop_id);
      `);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库迁移后外键不一致');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    if (upgrade) db.exec('PRAGMA foreign_keys = ON');
  }
}
