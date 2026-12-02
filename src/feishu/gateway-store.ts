import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

interface InboxEvent {
  event_id: string;
  chat_id: string;
  sender_open_id: string;
  payload_json: string;
  response_json: string | null;
  completed: number;
  retry_after: number;
  job_id: string | null;
  request_json: string | null;
}

interface CardBinding {
  job_id: string;
  chat_id: string;
  sender_open_id: string;
  message_id: string | null;
}

export class FeishuGatewayStore {
  private readonly db: DatabaseSyncType;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS feishu_events (
        event_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender_open_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_inbox (
        event_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender_open_id TEXT NOT NULL,
        payload_json TEXT NOT NULL, response_json TEXT, completed INTEGER NOT NULL DEFAULT 0,
        retry_after INTEGER NOT NULL DEFAULT 0, job_id TEXT, request_json TEXT
      );
      CREATE TABLE IF NOT EXISTS card_bindings (
        job_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender_open_id TEXT NOT NULL, message_id TEXT
      );
      CREATE TABLE IF NOT EXISTS imported_legacy_files (filename TEXT PRIMARY KEY);
    `);
  }

  close() { this.db.close(); }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  importLegacy(filename: string) {
    const file = path.resolve(filename);
    if (!existsSync(file) || this.db.prepare('SELECT 1 FROM imported_legacy_files WHERE filename=?').get(file)) return;
    const legacy = new DatabaseSync(file, { readOnly: true });
    try {
      const has = (table: string) => legacy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      const bindings = (has('legacy_channel_jobs') ? legacy.prepare(`SELECT job_id, channel_id AS chat_id,
        owner_id AS sender_open_id, message_id FROM legacy_channel_jobs`).all()
        : legacy.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='feishu_chat_id'").get()
          ? legacy.prepare(`SELECT job_id, feishu_chat_id AS chat_id, sender_open_id, feishu_message_id AS message_id
              FROM jobs WHERE feishu_chat_id <> ''`).all() : []) as unknown as CardBinding[];
      const events = has('feishu_inbox') ? legacy.prepare('SELECT * FROM feishu_inbox').all() as unknown as InboxEvent[] : [];
      const seen = has('feishu_events') ? legacy.prepare('SELECT event_id, chat_id, sender_open_id FROM feishu_events').all() : [];
      this.transaction(() => {
        for (const binding of bindings) this.bindJob(binding.job_id, binding.chat_id, binding.sender_open_id, binding.message_id);
        const insert = this.db.prepare(`INSERT OR IGNORE INTO feishu_inbox
          (event_id, chat_id, sender_open_id, payload_json, response_json, completed, retry_after, job_id) VALUES (?,?,?,?,?,?,?,?)`);
        for (const event of events) {
          const jobId = event.response_json && JSON.parse(event.response_json).job?.job_id;
          insert.run(event.event_id, event.chat_id, event.sender_open_id, event.payload_json, event.response_json,
            event.completed, event.retry_after, jobId || null);
        }
        const mark = this.db.prepare('INSERT OR IGNORE INTO feishu_events VALUES (?,?,?)');
        for (const event of seen) mark.run(event.event_id, event.chat_id, event.sender_open_id);
        this.db.prepare('INSERT OR IGNORE INTO imported_legacy_files VALUES (?)').run(file);
      });
    } finally {
      legacy.close();
    }
  }

  recordEvent(eventId: string, chatId: string, owner: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO feishu_events VALUES (?,?,?)').run(eventId, chatId, owner).changes === 1;
  }

  receiveEvent(eventId: string, chatId: string, owner: string, payload: unknown) {
    this.db.prepare('INSERT OR IGNORE INTO feishu_inbox(event_id,chat_id,sender_open_id,payload_json) VALUES (?,?,?,?)')
      .run(eventId, chatId, owner, JSON.stringify(payload));
  }

  incomingEvent(eventId: string): InboxEvent | undefined {
    return this.db.prepare('SELECT * FROM feishu_inbox WHERE event_id=?').get(eventId) as unknown as InboxEvent | undefined;
  }

  nextIncomingEvent(): { id: string; payload: unknown } | undefined {
    return this.transaction(() => {
      const event = this.db.prepare(`SELECT * FROM feishu_inbox WHERE completed=0 AND retry_after<=unixepoch()
        ORDER BY rowid LIMIT 1`).get() as unknown as InboxEvent | undefined;
      if (!event) return;
      this.db.prepare('UPDATE feishu_inbox SET retry_after=unixepoch()+120 WHERE event_id=?').run(event.event_id);
      return { id: event.event_id, payload: JSON.parse(event.payload_json) };
    });
  }

  reserveRequest<T>(eventId: string, request: T): { jobId: string; request: T } {
    const row = this.db.prepare(`UPDATE feishu_inbox SET job_id=COALESCE(job_id, ?), request_json=COALESCE(request_json, ?)
      WHERE event_id=? RETURNING job_id, request_json`).get('job_' + randomUUID(), JSON.stringify(request), eventId);
    if (!row?.job_id) throw new Error('Missing Feishu event');
    return { jobId: String(row.job_id), request: JSON.parse(String(row.request_json)) };
  }

  binding(jobId: string): CardBinding | undefined {
    return this.db.prepare('SELECT * FROM card_bindings WHERE job_id=?').get(jobId) as unknown as CardBinding | undefined;
  }

  bindJob(jobId: string, chatId: string, owner: string, messageId: string | null = null) {
    this.db.prepare('INSERT OR IGNORE INTO card_bindings VALUES (?,?,?,?)').run(jobId, chatId, owner, messageId);
  }

  decideEvent(eventId: string, response: Record<string, unknown>): Record<string, unknown> {
    const row = this.db.prepare(`UPDATE feishu_inbox SET response_json=COALESCE(response_json, ?) WHERE event_id=? RETURNING response_json`)
      .get(JSON.stringify(response), eventId);
    if (!row) throw new Error('Missing Feishu event');
    return JSON.parse(String(row.response_json));
  }

  bindMessage(jobId: string, messageId: string): boolean {
    return this.db.prepare(`UPDATE card_bindings SET message_id=? WHERE job_id=? AND (message_id IS NULL OR message_id=?)`)
      .run(messageId, jobId, messageId).changes === 1;
  }

  finishEvent(eventId: string, messageId: string): boolean {
    return this.transaction(() => {
      const event = this.incomingEvent(eventId);
      if (!event?.response_json) return false;
      const jobId = JSON.parse(event.response_json).job?.job_id;
      if (jobId && !this.bindMessage(jobId, messageId)) return false;
      this.db.prepare('UPDATE feishu_inbox SET completed=1 WHERE event_id=?').run(eventId);
      return true;
    });
  }
}
