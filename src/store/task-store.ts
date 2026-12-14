import type { ExecutionMode } from '../domain/execution-mode.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { initializeSchema } from './initialize-schema.js';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import {
  buildDraftReportSummary,
  copyMonitorDeadline,
  nextCopyCheck,
  type OfferCopyReceipt,
  MatchedDraftPreSubmitConflictError,
  matchedDraftResult,
  type DraftReportShopEntry,
  type MatchedOfferEntry,
} from '../domain/offer-copy.js';
import {
  normalizeDraftIdList,
  validatePublishScopes,
  type BatchDraftSnapshot,
  type PublishAuthorizationRecord,
  type PublishAuthorizationSource,
  type PublishScopeGrant,
  type ScopeDrift,
} from '../domain/publish-authorization.js';
import {
  buildPublishReport,
  isPublishItemTerminal,
  type NormalizedPublishItemOutcome,
  type PublishCheckpointRecord,
  type PublishItemEvidenceSource,
  type PublishItemRecord,
  type PublishItemStatus,
  type PublishReconciliationDecision,
  type PublishReport,
} from '../domain/publish-verification.js';
import { resolvePublishPolicy, type PublishPolicy } from '../domain/publish-policy.js';
import { normalizeChildPipeline, normalizePipeline } from '../domain/pipeline.js';
import { canonicalWebhookFingerprint, deterministicWebhookJobId } from '../domain/webhook-auth.js';
import { sourcingResourceKey, stageDevice, stageResourceKey, type StageDevice } from '../domain/stage-device.js';
import { DISCOVERY_TIMEOUT_MESSAGE, MAX_DISCOVERY_MINUTES, type DiscoveryEvent, type DiscoveryProgress } from '../domain/discovery-progress.js';
import { is1688OfferId } from '../domain/sourcing-1688.js';
import type {
  CandidateItemRecord,
  CaptchaPauseInfo,
  CreateJobInput,
  DraftReport,
  FanoutConfig,
  InsertCandidateItemInput,
  ItemFilterDecision,
  JobActionArgs,
  JobRecord,
  JobStatus,
  JobTransition,
  PipelineStep,
  PublishBatchRecord,
  PublishBatchStatus,
  StageName,
  StageRunResult,
  StageRunRequest,
  WorkerNotification,
  SupplierShopInput,
  SupplierShopRecord,
} from '../types.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

interface JobRow {
  job_id: string;
  source: JobRecord['source'];
  owner_id: string;
  raw_prompt: string;
  pipeline_json: string;
  publish_policy: JobRecord['publish_policy'];
  parent_job_id: string | null;
  target_shop_id: string | null;
  fanout_config_json: string | null;
  current_step: number;
  status: JobStatus;
  error_msg: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskStoreOptions {
  schemaPath?: string;
  legacyDefaultTargetShopId?: string | null;
  resolveShopCdpUrl?: (targetShopId: string) => string | undefined;
}

interface StageDispatch extends StageRunRequest {
  claimed?: boolean;
  saved_result?: StageRunResult;
  blocked_by_device?: StageDevice;
}

interface EnrichDecisionWrite {
  item_id: string;
  decision: ItemFilterDecision;
  estimated_margin: number | null;
  reason?: string | null;
  selected_supplier?: { shop: SupplierShopInput; price: number | null; offer_id?: string | null } |
    { shop_id: string; shop_name: string | null; shop_url: string; supports_dropshipping: boolean;
      repeat_buyer_rate: number | null; rating_score: number | null; offer_id: string | null;
      unit_price: number | null; promoted_from_pool: boolean };
}

export class WorkerDatabaseInUseError extends Error {
  constructor(dbPath: string, cause: unknown) {
    super(`DB_PATH=${path.resolve(dbPath)} 已被另一个 Worker 占用，请先停止该 Worker。`, { cause });
  }
}

export class TaskStore {
  readonly dbPath: string;
  private readonly db: DatabaseSyncType;
  private readonly legacyDefaultTargetShopId: string | null;
  private workerLock?: DatabaseSyncType;
  private resolveShopCdpUrl?: (targetShopId: string) => string | undefined;
  private checkShopPermission?: (targetShopId: string, policy: PublishPolicy) => { ok: true } | { ok: false; reason: string };

  static openWorker(
    dbPath: string,
    mode: ExecutionMode,
    options: Omit<TaskStoreOptions, 'schemaPath'> & { schemaPath?: string } = {},
  ): TaskStore {
    // A separate SQLite lock file allows ordinary reads and releases ownership on process exit.
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const lock = new DatabaseSync(dbPath + '.worker-lock');
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      lock.close();
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
        throw new WorkerDatabaseInUseError(dbPath, error);
      }
      throw error;
    }
    let store: TaskStore | undefined;
    try {
      store = new TaskStore(dbPath, options);
      store.db.exec('CREATE TABLE IF NOT EXISTS worker_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const previous = store.db.prepare("SELECT value FROM worker_settings WHERE name='execution_mode'").get();
      if (previous && previous.value !== mode && store.db.prepare(
        "SELECT 1 FROM jobs LIMIT 1"
      ).get()) throw new Error(`数据库含 ${previous.value} 模式的任务，请使用对应模式或另一 DB_PATH`);
      store.db.prepare("INSERT OR REPLACE INTO worker_settings VALUES('execution_mode',?)").run(mode);
      // Reset claims only after taking ownership from the previous Worker.
      store.releaseInterruptedStageExecutions();
      store.workerLock = lock;
      return store;
    } catch (error) {
      store?.close();
      lock.close();
      throw error;
    }
  }

  constructor(
    dbPath: string,
    schemaPathOrOptions: string | TaskStoreOptions = path.resolve(process.cwd(), 'schema.sql'),
  ) {
    this.dbPath = dbPath;
    const opts: TaskStoreOptions = typeof schemaPathOrOptions === 'string'
      ? { schemaPath: schemaPathOrOptions }
      : schemaPathOrOptions;
    const schemaPath = opts.schemaPath ?? path.resolve(process.cwd(), 'schema.sql');
    this.legacyDefaultTargetShopId = opts.legacyDefaultTargetShopId?.trim() || null;
    this.resolveShopCdpUrl = opts.resolveShopCdpUrl;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');

    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
    initializeSchema(this.db, schemaSql, { legacyDefaultTargetShopId: opts.legacyDefaultTargetShopId });
  }

  setShopCdpResolver(resolver: ((targetShopId: string) => string | undefined) | undefined): void {
    this.resolveShopCdpUrl = resolver;
  }

  setShopPermissionChecker(
    checker: ((targetShopId: string, policy: PublishPolicy) => { ok: true } | { ok: false; reason: string }) | undefined,
  ): void {
    this.checkShopPermission = checker;
  }

  close(): void {
    this.db.close();
    this.workerLock?.close();
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createJob(input: CreateJobInput): JobRecord {
    const policy = input.fanout_config ? null : resolvePublishPolicy(input.pipeline, input.publish_policy ?? undefined);
    const stmt = this.db.prepare(`
      INSERT INTO jobs (
        job_id, source, owner_id, raw_prompt, pipeline_json, publish_policy,
        parent_job_id, target_shop_id, fanout_config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      input.job_id,
      input.source ?? 'dashboard',
      input.owner_id,
      input.raw_prompt,
      JSON.stringify(input.pipeline),
      policy,
      input.parent_job_id ?? null,
      input.target_shop_id ?? null,
      input.fanout_config ? JSON.stringify(input.fanout_config) : null,
    );
    const created = this.getJob(input.job_id);
    if (!created) {
      throw new Error(`Failed to load newly created job: ${input.job_id}`);
    }
    return created;
  }

  createAndStartJob(input: CreateJobInput): JobRecord {
    return this.withTransaction(() => {
      this.createJob(input);
      this.enqueueOrStart(input.job_id);
      return this.getJob(input.job_id)!;
    });
  }

  createOrDeduplicateWebhookJob(input: {
    caller_id: string;
    event_id?: string;
    raw_prompt: string;
    pipeline: PipelineStep[];
    publish_policy: PublishPolicy | null;
    target_shop_id?: string | null;
    target_shop_ids?: readonly string[];
    fanout_config?: FanoutConfig | null;
  }, publishEnabled = true):
    | { status: 'created'; job: JobRecord }
    | { status: 'deduplicated'; job: JobRecord }
    | { status: 'conflict'; error: string } {
    return this.withTransaction(() => {
      const eventId = input.event_id?.trim() || undefined;
      const fingerprint = canonicalWebhookFingerprint({
        raw_prompt: input.raw_prompt,
        pipeline: input.pipeline,
        publish_policy: input.publish_policy,
        target_shop_id: input.target_shop_id ?? null,
        target_shop_ids: input.target_shop_ids,
        fanout_config: input.fanout_config,
      });

      if (eventId) {
        const existing = this.db
          .prepare('SELECT job_id, request_fingerprint FROM webhook_requests WHERE caller_id = ? AND event_id = ?')
          .get(input.caller_id, eventId) as { job_id: string; request_fingerprint: string } | undefined;
        if (existing) {
          if (existing.request_fingerprint !== fingerprint) {
            return {
              status: 'conflict' as const,
              error: '相同 event_id 已存在但任务参数、上架策略或授权范围不一致',
            };
          }
          let existingJob = this.getJob(existing.job_id);
          if (!existingJob) {
            throw new Error(`Missing deduplicated job: ${existing.job_id}`);
          }
          if (existingJob.status === 'pending_confirm') {
            this.enqueueOrStart(existing.job_id, publishEnabled);
            existingJob = this.getJob(existing.job_id)!;
          }
          return { status: 'deduplicated' as const, job: existingJob };
        }
      }

      const jobId = eventId
        ? deterministicWebhookJobId(input.caller_id, eventId)
        : `job_${randomUUID()}`;
      const policy = input.fanout_config ? null : resolvePublishPolicy(input.pipeline, input.publish_policy ?? undefined);
      this.db
        .prepare(`
          INSERT INTO jobs (
            job_id, source, owner_id, raw_prompt, pipeline_json, publish_policy,
            parent_job_id, target_shop_id, fanout_config_json
          ) VALUES (?, 'integration', ?, ?, ?, ?, NULL, ?, ?)
        `)
        .run(
          jobId,
          `webhook:${input.caller_id}`,
          input.raw_prompt,
          JSON.stringify(input.pipeline),
          policy,
          input.target_shop_id ?? null,
          input.fanout_config ? JSON.stringify(input.fanout_config) : null,
        );
      if (eventId) {
        this.db
          .prepare(`
            INSERT INTO webhook_requests (caller_id, event_id, job_id, request_fingerprint, publish_policy)
            VALUES (?, ?, ?, ?, ?)
          `)
          .run(input.caller_id, eventId, jobId, fingerprint, input.fanout_config ? input.fanout_config.publish_policy : policy);
      }
      this.enqueueOrStart(jobId, publishEnabled);
      const created = this.getJob(jobId);
      if (!created) {
        throw new Error(`Failed to load newly created webhook job: ${jobId}`);
      }
      return { status: 'created' as const, job: created };
    });
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE job_id = ?`)
      .get(jobId) as JobRow | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  listJobs(status: JobStatus | undefined, limit: number, offset: number): JobRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM jobs ${status ? 'WHERE status = ?' : ''}
      ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
    `).all(...(status ? [status, limit, offset] : [limit, offset])) as unknown as JobRow[];
    return rows.map(row => this.mapJobRow(row));
  }

  listChildJobs(parentJobId: string): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs WHERE parent_job_id = ? ORDER BY rowid ASC')
      .all(parentJobId) as unknown as JobRow[];
    return rows.map(row => this.mapJobRow(row));
  }

  describeJob(jobId: string) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const items = this.listJobItems(jobId);
    const batches = this.listJobPublishBatches(jobId);
    const draftAttempts = this.db.prepare('SELECT * FROM draft_attempts WHERE job_id=? ORDER BY shop_id').all(jobId);
    const shopIds = new Set([
      ...items.flatMap(item => item.supplier_shop_id ? [item.supplier_shop_id] : []),
      ...batches.map(batch => batch.supplier_shop_id),
      ...draftAttempts.map(attempt => String(attempt.shop_id)),
    ]);
    const childJobs = this.listChildJobs(jobId).map(child => ({
      job: child,
      batches: this.listJobPublishBatches(child.job_id),
      publish_report: this.getPublishReport(child.job_id),
      draft_report: this.getDraftReport(child.job_id),
      pause: this.currentPauseDetails(child),
      failure_id: this.currentFailureId(child),
    }));
    const parentJob = job.parent_job_id ? this.getJob(job.parent_job_id) : null;
    return {
      job, items, batches,
      publish_authorizations: this.listJobPublishAuthorizations(jobId),
      publish_scope_drifts: this.detectPublishScopeDrifts(jobId),
      publish_checkpoints: this.listJobPublishCheckpoints(jobId),
      publish_items: this.listJobPublishItemResults(jobId),
      publish_report: this.getPublishReport(jobId),
      draft_report: this.getDraftReport(jobId),
      pause: this.currentPauseDetails(job),
      failure_id: this.currentFailureId(job),
      retry_discovery: this.retryDiscoveryStep(job) !== undefined,
      discovery_progress: this.getDiscoveryProgress(jobId),
      shops: [...shopIds].map(id => this.getSupplierShop(id)),
      steps: this.db.prepare('SELECT * FROM job_step_logs WHERE job_id=? ORDER BY id').all(jobId),
      draft_attempts: draftAttempts,
      copy_monitor: this.copyMonitor(jobId),
      verified_publications: batches.map(batch => ({ batch_id: batch.batch_id, draft_ids: this.verifiedIds(batch.batch_id) })),
      child_jobs: childJobs,
      parent_job: parentJob,
    };
  }

  resolveItemEvidenceSource(jobId: string, itemId: string): { jobId: string; itemId: string; item: CandidateItemRecord } | null {
    const job = this.getJob(jobId);
    if (!job) return null;
    const item = this.db
      .prepare('SELECT * FROM candidate_items WHERE job_id = ? AND item_id = ?')
      .get(jobId, itemId) as CandidateItemRecord | undefined;
    if (!item) return null;
    if (job.parent_job_id && item.source_item_id) {
      const parentItem = this.db
        .prepare('SELECT item_id FROM candidate_items WHERE job_id = ? AND item_id = ?')
        .get(job.parent_job_id, item.source_item_id) as { item_id: string } | undefined;
      if (parentItem) {
        return { jobId: job.parent_job_id, itemId: parentItem.item_id, item };
      }
    }
    return { jobId, itemId, item };
  }

  private getDraftReport(jobId: string): DraftReport | null {
    const row = this.db.prepare(`
      SELECT COALESCE(json_extract(l.summary_json, '$.draft_report'), json_extract(e.result_json, '$.draft_report')) AS report
      FROM job_step_logs l LEFT JOIN stage_executions e ON e.execution_id = l.id
      WHERE l.job_id = ? AND l.module_name = 'M5a_Draft' AND report IS NOT NULL
      ORDER BY l.id DESC LIMIT 1
    `).get(jobId);
    return typeof row?.report === 'string' ? JSON.parse(row.report) as DraftReport : null;
  }

  updateJobStatus(
    jobId: string,
    status: JobStatus,
    extra?: { current_step?: number; error_msg?: string | null },
  ): void {
    const current = this.getJob(jobId);
    if (!current) {
      throw new Error(`Job not found: ${jobId}`);
    }
    this.db
      .prepare(`
        UPDATE jobs
        SET status = ?,
            current_step = ?,
            error_msg = ?,
            updated_at = datetime('now')
        WHERE job_id = ?
      `)
      .run(
        status,
        extra?.current_step ?? current.current_step,
        extra?.error_msg !== undefined ? extra.error_msg : current.error_msg,
        jobId,
      );
  }

  enqueueOrStartJob(jobId: string): 'running' | 'queued' {
    return this.withTransaction(() => this.enqueueOrStart(jobId));
  }

  continueCompletedJob(
    jobId: string,
    addedSteps: PipelineStep[],
    requestedPublishPolicy: PublishPolicy | undefined,
    publishEnabled: boolean,
  ): { status: 'updated'; job: JobRecord } | { status: 'conflict'; reason: string } {
    return this.withTransaction(() => {
      const job = this.getJob(jobId);
      if (!job || job.status !== 'done' || job.current_step !== job.pipeline.length) {
        return { status: 'conflict' as const, reason: '任务当前状态不支持继续执行，请刷新页面后重试。' };
      }
      if (job.fanout_config !== null || job.parent_job_id !== null) {
        return { status: 'conflict' as const, reason: '多店铺任务或铺货子任务不支持继续追加后续阶段。' };
      }
      if (this.pendingExecution(jobId)) {
        return { status: 'conflict' as const, reason: '任务仍有阶段等待执行或流转，请稍后重试。' };
      }
      if (!addedSteps.length) return { status: 'conflict' as const, reason: '请至少选择一个要继续执行的后续阶段。' };
      const items = this.listJobItems(jobId);
      if (!items.length) return { status: 'conflict' as const, reason: '任务没有候选商品，无法继续执行后续阶段。' };
      if (job.pipeline.some(step => step.module === 'M4_Enrich') &&
          addedSteps.some(step => step.module === 'M5a_Draft') &&
          !items.some(item => item.filter_decision === 'qualified')) {
        return { status: 'conflict' as const, reason: '当前没有毛利达标商品，无法继续复制到抖店草稿箱。' };
      }
      let combined: PipelineStep[];
      let nextPolicy: PublishPolicy | null;
      let draftTarget: string | null = null;
      try {
        combined = normalizePipeline([...job.pipeline, ...addedSteps]);
        if (JSON.stringify(combined.slice(0, job.pipeline.length)) !== JSON.stringify(job.pipeline)) {
          return { status: 'conflict' as const, reason: '后续阶段计划会改变已完成步骤，无法继续。' };
        }
        const rawTarget = combined.find(step => step.module === 'M5a_Draft')?.params.target_shop_id;
        draftTarget = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null;
        if (job.target_shop_id && draftTarget && job.target_shop_id !== draftTarget) {
          return { status: 'conflict' as const, reason: '任务已绑定其他目标店铺，无法更改。' };
        }
        nextPolicy = resolvePublishPolicy(combined, requestedPublishPolicy ?? job.publish_policy ?? undefined);
        if (job.publish_policy !== null && nextPolicy !== job.publish_policy) {
          return { status: 'conflict' as const, reason: '任务开始后不能修改上架策略。' };
        }
      } catch (error) {
        return { status: 'conflict' as const, reason: error instanceof Error ? error.message : String(error) };
      }
      const oldLen = job.pipeline.length;
      this.db.prepare(`UPDATE jobs SET pipeline_json = ?, publish_policy = ?, target_shop_id = COALESCE(target_shop_id, ?),
        current_step = ?, error_msg = NULL, updated_at = datetime('now') WHERE job_id = ?`)
        .run(JSON.stringify(combined), nextPolicy, draftTarget, oldLen, jobId);
      this.appendStepLog({ job_id: jobId, step_index: oldLen, module_name: addedSteps[0].module,
        status: 'resumed', summary: { message: '已追加后续阶段并继续执行' } });
      this.enqueueOrStart(jobId, publishEnabled);
      const updated = this.getJob(jobId);
      if (!updated) throw new Error(`Failed to load continued Job: ${jobId}`);
      return { status: 'updated' as const, job: updated };
    });
  }

  private jobTargetShopId(job: JobRecord): string | null {
    if (job.target_shop_id) return job.target_shop_id;
    const draft = job.pipeline.find(step => step.module === 'M5a_Draft');
    if (typeof draft?.params.target_shop_id === 'string' && draft.params.target_shop_id.trim()) {
      return draft.params.target_shop_id.trim();
    }
    return null;
  }

  resourceKeyForStage(jobId: string, module: StageName): string | null {
    const job = this.getJob(jobId);
    const targetShopId = job ? this.jobTargetShopId(job) : null;
    const shopCdpUrl = targetShopId ? this.resolveShopCdpUrl?.(targetShopId) : undefined;
    return stageResourceKey(module, { shopCdpUrl });
  }

  private jobResourceKey(job: JobRecord, module: StageName): string | null {
    const targetShopId = this.jobTargetShopId(job);
    const shopCdpUrl = targetShopId ? this.resolveShopCdpUrl?.(targetShopId) : undefined;
    return stageResourceKey(module, { shopCdpUrl });
  }

  private pauseResourceKey(job: JobRecord, stageModule: StageName): string | null {
    const pause = this.currentPause(job.job_id, job.current_step);
    if (pause?.summary_json) {
      try {
        const parsed = JSON.parse(pause.summary_json) as { resource_key?: unknown };
        if (typeof parsed.resource_key === 'string' && parsed.resource_key.trim()) {
          return parsed.resource_key.trim();
        }
      } catch {
        // Ignore malformed pause summary.
      }
    }
    return this.jobResourceKey(job, stageModule);
  }

  pausedDeviceJob(device: StageDevice, excludeJobId?: string, targetResourceKey?: string | null): JobRecord | null {
    const paused = this.db.prepare("SELECT * FROM jobs WHERE status = 'paused_captcha' ORDER BY rowid ASC")
      .all() as unknown as JobRow[];
    for (const row of paused) {
      const job = this.mapJobRow(row);
      if (job.job_id === excludeJobId) continue;
      const stage = this.stageAtCurrentStep(job);
      if (!stage || stageDevice(stage.module) !== device) continue;
      if (targetResourceKey !== undefined && targetResourceKey !== null) {
        if (this.pauseResourceKey(job, stage.module) === targetResourceKey) return job;
      } else {
        return job;
      }
    }
    return null;
  }

  hasReservedDeviceStage(device: StageDevice, targetResourceKey?: string | null): boolean {
    const jobs = this.db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'paused_captcha')")
      .all() as unknown as JobRow[];
    return jobs.some(row => targetResourceKey
      ? this.jobUsesResource(row, targetResourceKey)
      : this.jobUsesDevice(row, device));
  }

  private canRunStageNow(job: JobRecord, stage = this.stageAtCurrentStep(job), publishEnabled = true): boolean {
    if (!stage) return false;
    const device = stageDevice(stage.module);
    const resourceKey = this.jobResourceKey(job, stage.module);
    if (!device || !resourceKey) return true;
    if (this.pausedDeviceJob(device, job.job_id, resourceKey)) return false;
    if (stage.module === 'M5a_Draft' && stage.params.copy_mode === 'shop_top_offers') {
      const sourcingKey = sourcingResourceKey();
      if (sourcingKey !== resourceKey && this.pausedDeviceJob(device, job.job_id, sourcingKey)) return false;
    }
    const retainsDevice = job.status === 'running' && stage.step_index === job.current_step;
    // Older workers could reserve more than one stage on a device. Recover
    // those running jobs in order once their interrupted claims are released.
    const running = this.db.prepare(`
      SELECT r.* FROM jobs r JOIN jobs self ON self.job_id = ?
      WHERE r.status = 'running' AND r.job_id != self.job_id
        AND (NOT ? OR (r.created_at, r.rowid) < (self.created_at, self.rowid))
    `).all(job.job_id, Number(retainsDevice)) as unknown as JobRow[];
    if (running.some(row => this.jobUsesResource(row, resourceKey, publishEnabled))) return false;

    // A reserved stage or captcha resume retains ownership of its device.
    if (job.status === 'paused_captcha' || retainsDevice) return true;
    const earlier = this.db.prepare(`
      SELECT q.* FROM jobs q JOIN jobs self ON self.job_id = ?
      WHERE q.status = 'queued' AND (q.created_at, q.rowid) < (self.created_at, self.rowid)
    `).all(job.job_id) as unknown as JobRow[];
    return !earlier.some(row => this.jobUsesResource(row, resourceKey, publishEnabled));
  }

  private jobUsesDevice(row: JobRow, device: StageDevice, publishEnabled = true): boolean {
    const stage = this.stageAtCurrentStep(this.mapJobRow(row));
    return Boolean(stage && (publishEnabled || stage.module !== 'M5b_Publish') && stageDevice(stage.module) === device);
  }

  private jobUsesResource(row: JobRow, resourceKey: string, publishEnabled = true): boolean {
    const mapped = this.mapJobRow(row);
    const stage = this.stageAtCurrentStep(mapped);
    if (!stage || (!publishEnabled && stage.module === 'M5b_Publish')) return false;
    const key = mapped.status === 'paused_captcha'
      ? this.pauseResourceKey(mapped, stage.module)
      : this.jobResourceKey(mapped, stage.module);
    return key === resourceKey;
  }

  private enqueueOrStart(jobId: string, publishEnabled = true): 'running' | 'queued' {
    const job = this.getJob(jobId);
    const nextStatus = job && this.canRunStageNow(job, undefined, publishEnabled) ? 'running' : 'queued';
    this.updateJobStatus(jobId, nextStatus, { error_msg: null });
    return nextStatus;
  }

  listJobPublishAuthorizations(jobId: string): PublishAuthorizationRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM publish_authorizations WHERE job_id = ? ORDER BY rowid ASC
    `).all(jobId) as Array<{
      batch_id: string;
      job_id: string;
      target_shop_id: string | null;
      draft_ids_json: string;
      snapshot_draft_ids_json: string;
      authorized_by: string;
      authorization_source: PublishAuthorizationSource;
      authorized_at: string;
      updated_at: string;
    }>;
    return rows.map(row => this.mapPublishAuthorizationRow(row));
  }

  getPublishAuthorization(batchId: string): PublishAuthorizationRecord | null {
    const row = this.db.prepare('SELECT * FROM publish_authorizations WHERE batch_id = ?').get(batchId) as {
      batch_id: string;
      job_id: string;
      target_shop_id: string | null;
      draft_ids_json: string;
      snapshot_draft_ids_json: string;
      authorized_by: string;
      authorization_source: PublishAuthorizationSource;
      authorized_at: string;
      updated_at: string;
    } | undefined;
    return row ? this.mapPublishAuthorizationRow(row) : null;
  }

  private mapPublishAuthorizationRow(row: {
    batch_id: string;
    job_id: string;
    target_shop_id: string | null;
    draft_ids_json: string;
    snapshot_draft_ids_json: string;
    authorized_by: string;
    authorization_source: PublishAuthorizationSource;
    authorized_at: string;
    updated_at: string;
  }): PublishAuthorizationRecord {
    return {
      batch_id: row.batch_id,
      job_id: row.job_id,
      target_shop_id: row.target_shop_id,
      draft_ids: JSON.parse(row.draft_ids_json) as string[],
      snapshot_draft_ids: JSON.parse(row.snapshot_draft_ids_json) as string[],
      authorized_by: row.authorized_by,
      authorization_source: row.authorization_source,
      authorized_at: row.authorized_at,
      updated_at: row.updated_at,
    };
  }

  private mapPublishCheckpointRow(row: {
    batch_id: string;
    job_id: string;
    target_shop_id: string | null;
    draft_ids_json: string;
    attempt_no: number;
    created_at: string;
    updated_at: string;
  }): PublishCheckpointRecord {
    return {
      batch_id: row.batch_id,
      job_id: row.job_id,
      target_shop_id: row.target_shop_id,
      draft_ids: JSON.parse(row.draft_ids_json) as string[],
      attempt_no: Number(row.attempt_no),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listJobPublishCheckpoints(jobId: string): PublishCheckpointRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM publish_checkpoints WHERE job_id = ? ORDER BY rowid ASC',
    ).all(jobId) as Array<{
      batch_id: string;
      job_id: string;
      target_shop_id: string | null;
      draft_ids_json: string;
      attempt_no: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map(row => this.mapPublishCheckpointRow(row));
  }

  getPublishCheckpoint(batchId: string): PublishCheckpointRecord | null {
    const row = this.db.prepare('SELECT * FROM publish_checkpoints WHERE batch_id = ?').get(batchId) as {
      batch_id: string;
      job_id: string;
      target_shop_id: string | null;
      draft_ids_json: string;
      attempt_no: number;
      created_at: string;
      updated_at: string;
    } | undefined;
    return row ? this.mapPublishCheckpointRow(row) : null;
  }

  private mapPublishItemRow(row: {
    batch_id: string;
    job_id: string;
    draft_id: string;
    target_shop_id: string | null;
    status: PublishItemStatus;
    douyin_product_id: string | null;
    failure_reason: string | null;
    retryable: number;
    evidence_source: PublishItemEvidenceSource | null;
    evidence_detail: string | null;
    reconciled_by: string | null;
    reconciled_at: string | null;
    updated_at: string;
  }): PublishItemRecord {
    return {
      batch_id: row.batch_id,
      job_id: row.job_id,
      draft_id: row.draft_id,
      target_shop_id: row.target_shop_id,
      status: row.status,
      douyin_product_id: row.douyin_product_id,
      failure_reason: row.failure_reason,
      retryable: Boolean(row.retryable),
      evidence_source: row.evidence_source,
      evidence_detail: row.evidence_detail,
      reconciled_by: row.reconciled_by,
      reconciled_at: row.reconciled_at,
      updated_at: row.updated_at,
    };
  }

  listJobPublishItemResults(jobId: string): PublishItemRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM publish_item_results WHERE job_id = ? ORDER BY rowid ASC',
    ).all(jobId) as Array<{
      batch_id: string;
      job_id: string;
      draft_id: string;
      target_shop_id: string | null;
      status: PublishItemStatus;
      douyin_product_id: string | null;
      failure_reason: string | null;
      retryable: number;
      evidence_source: PublishItemEvidenceSource | null;
      evidence_detail: string | null;
      reconciled_by: string | null;
      reconciled_at: string | null;
      updated_at: string;
    }>;
    return rows.map(row => this.mapPublishItemRow(row));
  }

  listBatchPublishItemResults(batchId: string): PublishItemRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM publish_item_results WHERE batch_id = ? ORDER BY rowid ASC',
    ).all(batchId) as Array<{
      batch_id: string;
      job_id: string;
      draft_id: string;
      target_shop_id: string | null;
      status: PublishItemStatus;
      douyin_product_id: string | null;
      failure_reason: string | null;
      retryable: number;
      evidence_source: PublishItemEvidenceSource | null;
      evidence_detail: string | null;
      reconciled_by: string | null;
      reconciled_at: string | null;
      updated_at: string;
    }>;
    return rows.map(row => this.mapPublishItemRow(row));
  }

  private ensurePublishItemRows(
    jobId: string,
    batchId: string,
    targetShopId: string | null,
    draftIds: readonly string[],
  ): PublishItemRecord[] {
    const verifiedSet = new Set(this.verifiedIds(batchId));
    const existing = this.listBatchPublishItemResults(batchId);
    const allowed = new Set(draftIds);
    const deleteRemoved = this.db.prepare('DELETE FROM publish_item_results WHERE batch_id = ? AND draft_id = ?');
    for (const row of existing) {
      if (!allowed.has(row.draft_id)) {
        deleteRemoved.run(batchId, row.draft_id);
      }
    }
    this.db.prepare(`
      UPDATE publish_item_results
      SET target_shop_id = ?, updated_at = datetime('now')
      WHERE batch_id = ? AND target_shop_id IS NOT ?
    `).run(targetShopId, batchId, targetShopId);

    const insertMissing = this.db.prepare(`
      INSERT OR IGNORE INTO publish_item_results (
        batch_id, job_id, draft_id, target_shop_id, status, douyin_product_id,
        retryable, evidence_source, evidence_detail
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    `);
    const syncVerified = this.db.prepare(`
      UPDATE publish_item_results
      SET status = 'published',
          douyin_product_id = COALESCE(douyin_product_id, ?),
          failure_reason = NULL,
          retryable = 0,
          evidence_source = COALESCE(evidence_source, 'legacy_verified'),
          evidence_detail = COALESCE(evidence_detail, '已核验上架记录'),
          updated_at = datetime('now')
      WHERE batch_id = ? AND draft_id = ? AND status IN ('pending', 'submitted', 'unverified')
    `);
    for (const draftId of draftIds) {
      const isVerified = verifiedSet.has(draftId);
      insertMissing.run(
        batchId,
        jobId,
        draftId,
        targetShopId,
        isVerified ? 'published' : 'pending',
        isVerified ? draftId : null,
        isVerified ? 'legacy_verified' : null,
        isVerified ? '已核验上架记录' : null,
      );
      if (isVerified) {
        syncVerified.run(draftId, batchId, draftId);
      }
    }
    return this.listBatchPublishItemResults(batchId);
  }

  ensurePublishItemResults(
    jobId: string,
    batchId: string,
    targetShopId: string | null,
    draftIds: readonly string[],
  ): PublishItemRecord[] {
    return this.withTransaction(() => {
      const rows = this.ensurePublishItemRows(jobId, batchId, targetShopId, draftIds);
      this.refreshPublishReportRow(jobId);
      return rows;
    });
  }

  recordPublishSubmitCheckpoint(
    jobId: string,
    batchId: string,
    targetShopId: string | null,
    draftIds: readonly string[],
  ): void {
    this.withTransaction(() => {
      const auth = this.getPublishAuthorization(batchId);
      this.ensurePublishItemRows(jobId, batchId, targetShopId, auth?.draft_ids ?? draftIds);
      this.db.prepare(`
        UPDATE publish_batches SET status = 'publishing', error_msg = NULL, updated_at = datetime('now')
        WHERE batch_id = ?
      `).run(batchId);
      this.db.prepare(`
        INSERT INTO publish_checkpoints (
          batch_id, job_id, target_shop_id, draft_ids_json, attempt_no, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))
        ON CONFLICT(batch_id) DO UPDATE SET
          target_shop_id = excluded.target_shop_id,
          draft_ids_json = excluded.draft_ids_json,
          attempt_no = publish_checkpoints.attempt_no + 1,
          updated_at = datetime('now')
      `).run(batchId, jobId, targetShopId, JSON.stringify(draftIds));
      const markSubmitted = this.db.prepare(`
        UPDATE publish_item_results
        SET status = 'submitted',
            failure_reason = NULL,
            retryable = 0,
            evidence_source = 'pre_submit_checkpoint',
            evidence_detail = '已在触发抖店提交前保存检查点，等待核验结果。',
            updated_at = datetime('now')
        WHERE batch_id = ? AND draft_id = ? AND status <> 'published'
      `);
      for (const draftId of draftIds) {
        markSubmitted.run(batchId, draftId);
      }
      this.refreshPublishReportRow(jobId);
    });
  }

  applyPublishItemReceipts(
    jobId: string,
    batchId: string,
    targetShopId: string | null,
    outcomes: readonly NormalizedPublishItemOutcome[],
  ): void {
    this.withTransaction(() => {
      const upsert = this.db.prepare(`
        INSERT INTO publish_item_results (
          batch_id, job_id, draft_id, target_shop_id, status, douyin_product_id,
          failure_reason, retryable, evidence_source, evidence_detail, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(batch_id, draft_id) DO UPDATE SET
          target_shop_id = excluded.target_shop_id,
          status = CASE WHEN publish_item_results.status = 'published' THEN 'published' ELSE excluded.status END,
          douyin_product_id = CASE
            WHEN publish_item_results.status = 'published' THEN COALESCE(publish_item_results.douyin_product_id, excluded.douyin_product_id)
            ELSE excluded.douyin_product_id
          END,
          failure_reason = CASE WHEN publish_item_results.status = 'published' THEN NULL ELSE excluded.failure_reason END,
          retryable = CASE WHEN publish_item_results.status = 'published' THEN 0 ELSE excluded.retryable END,
          evidence_source = CASE
            WHEN publish_item_results.status = 'published' THEN COALESCE(publish_item_results.evidence_source, excluded.evidence_source)
            ELSE excluded.evidence_source
          END,
          evidence_detail = CASE
            WHEN publish_item_results.status = 'published' THEN COALESCE(publish_item_results.evidence_detail, excluded.evidence_detail)
            ELSE excluded.evidence_detail
          END,
          updated_at = datetime('now')
      `);
      const insertVerified = this.db.prepare('INSERT OR IGNORE INTO verified_publications VALUES(?, ?)');
      for (const outcome of outcomes) {
        upsert.run(
          batchId,
          jobId,
          outcome.draft_id,
          targetShopId,
          outcome.status,
          outcome.douyin_product_id,
          outcome.failure_reason,
          outcome.retryable ? 1 : 0,
          outcome.evidence_source,
          outcome.evidence_detail,
        );
        if (outcome.status === 'published') {
          insertVerified.run(batchId, outcome.draft_id);
        }
      }
      this.refreshPublishReportRow(jobId);
    });
  }

  markSubmittedItemsUnverified(
    jobId: string,
    batchId: string,
    draftIds: readonly string[],
    detail: string,
    source: PublishItemEvidenceSource,
  ): void {
    this.withTransaction(() => {
      const stmt = this.db.prepare(`
        UPDATE publish_item_results
        SET status = 'unverified',
            retryable = 0,
            evidence_source = ?,
            evidence_detail = ?,
            updated_at = datetime('now')
        WHERE batch_id = ? AND draft_id = ? AND status IN ('submitted', 'unverified')
      `);
      for (const draftId of draftIds) {
        stmt.run(source, detail, batchId, draftId);
      }
      this.refreshPublishReportRow(jobId);
    });
  }

  private refreshPublishReportRow(jobId: string): PublishReport | null {
    const authorizations = this.listJobPublishAuthorizations(jobId);
    const authByBatch = new Map(authorizations.map(auth => [auth.batch_id, auth]));
    const scopedBatches = this.listJobPublishBatches(jobId)
      .filter(batch => batch.status !== 'cancelled' && authByBatch.has(batch.batch_id));
    if (scopedBatches.length === 0) {
      this.db.prepare('DELETE FROM publish_reports WHERE job_id = ?').run(jobId);
      return null;
    }
    const existing = this.db.prepare('SELECT finalized_at FROM publish_reports WHERE job_id = ?').get(jobId) as {
      finalized_at: string | null;
    } | undefined;
    const report = buildPublishReport({
      job_id: jobId,
      batches: scopedBatches.map(batch => ({
        batch,
        authorization: authByBatch.get(batch.batch_id)!,
        supplier_shop_name: this.getSupplierShop(batch.supplier_shop_id)?.shop_name ?? batch.supplier_shop_id,
        items: this.listBatchPublishItemResults(batch.batch_id),
      })),
      existingFinalizedAt: existing?.finalized_at ?? null,
    });
    this.db.prepare(`
      INSERT INTO publish_reports (job_id, status, report_json, finalized_at, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(job_id) DO UPDATE SET
        status = excluded.status,
        report_json = excluded.report_json,
        finalized_at = excluded.finalized_at,
        updated_at = datetime('now')
    `).run(jobId, report.status, JSON.stringify(report), report.finalized_at);
    return report;
  }

  refreshPublishReport(jobId: string): PublishReport | null {
    return this.withTransaction(() => this.refreshPublishReportRow(jobId));
  }

  getPublishReport(jobId: string): PublishReport | null {
    const authorizations = this.listJobPublishAuthorizations(jobId);
    if (!authorizations.length) return null;
    const row = this.db.prepare('SELECT report_json FROM publish_reports WHERE job_id = ?').get(jobId) as {
      report_json: string;
    } | undefined;
    if (row) {
      try {
        return JSON.parse(row.report_json) as PublishReport;
      } catch {
        // Recompute corrupted snapshot cleanly.
      }
    }
    return this.refreshPublishReport(jobId);
  }

  /** Startup only, while the previous Worker is fenced by the exclusive lock. */
  releaseInterruptedStageExecutions(): number {
    const res = this.db.prepare(`
      UPDATE stage_executions SET claimed_at = NULL
      WHERE result_json IS NULL AND claimed_at IS NOT NULL
    `).run();
    return Number(res.changes ?? 0);
  }

  releaseExecutionClaim(executionId: number): number {
    const res = this.db.prepare(`
      UPDATE stage_executions SET claimed_at = NULL
      WHERE execution_id = ? AND result_json IS NULL AND claimed_at IS NOT NULL
    `).run(executionId);
    return Number(res.changes ?? 0);
  }

  releaseInterruptedPublishExecutions(): number {
    return this.releaseInterruptedStageExecutions();
  }

  reconcilePublishItems(
    jobId: string,
    batchId: string,
    operator: string,
    decisions: PublishReconciliationDecision[],
  ): { ok: true; finalized: boolean; report: PublishReport } | { ok: false; error: string } {
    return this.withTransaction(() => {
      const job = this.getJob(jobId);
      if (!job || job.status !== 'awaiting_reconciliation' || job.current_step !== job.pipeline.length ||
          job.owner_id !== operator) {
        return { ok: false, error: '当前任务状态不支持人工上架对账，或操作人无权限。' };
      }
      const batch = this.getPublishBatch(batchId);
      const auth = this.getPublishAuthorization(batchId);
      if (!batch || batch.job_id !== jobId || batch.status === 'cancelled' || !auth || auth.authorized_by !== operator) {
        return { ok: false, error: '找不到对应的已授权铺货批次。' };
      }
      if (!decisions.length) {
        return { ok: false, error: '请至少选择一件商品填写人工对账结论。' };
      }

      const allowedIds = new Set(auth.draft_ids);
      const seen = new Set<string>();
      const existingRows = this.ensurePublishItemRows(jobId, batchId, auth.target_shop_id, auth.draft_ids);
      const byDraftId = new Map(existingRows.map(row => [row.draft_id, row]));

      const normalized: Array<{
        draftId: string;
        status: PublishItemStatus;
        douyinProductId: string | null;
        reason: string | null;
        retryable: number;
        evidence: string;
      }> = [];

      for (const entry of decisions) {
        const draftId = entry.draft_id.trim();
        if (!draftId || !allowedIds.has(draftId)) {
          return { ok: false, error: `商品 ${entry.draft_id} 不在当前批次的已授权范围内。` };
        }
        if (seen.has(draftId)) {
          return { ok: false, error: `商品 ${draftId} 提交了重复的对账记录。` };
        }
        seen.add(draftId);

        const current = byDraftId.get(draftId);
        if (!current || !(current.status === 'unverified' || current.status === 'submitted' ||
            (current.status === 'failed' && current.retryable))) {
          return { ok: false, error: `商品 ${draftId} 已得出最终结论，不能重复修改。` };
        }

        const evidence = entry.evidence.trim();
        if (!evidence) {
          return { ok: false, error: `请填写商品 ${draftId} 的人工核验依据。` };
        }

        if (entry.decision === 'published') {
          const productId = entry.douyin_product_id?.trim() ?? '';
          if (!productId) {
            return { ok: false, error: `商品 ${draftId} 确认为已上架时必须填写实际抖店商品 ID。` };
          }
          normalized.push({
            draftId, status: 'published', douyinProductId: productId, reason: null, retryable: 0, evidence,
          });
        } else if (entry.decision === 'failed' || entry.decision === 'failed_retryable') {
          const reason = entry.reason?.trim() ?? '';
          if (!reason) {
            return { ok: false, error: `商品 ${draftId} 确认为失败时必须填写未上架原因。` };
          }
          normalized.push({
            draftId,
            status: 'failed',
            douyinProductId: null,
            reason,
            retryable: entry.decision === 'failed_retryable' ? 1 : 0,
            evidence,
          });
        } else {
          normalized.push({
            draftId, status: 'pending', douyinProductId: null, reason: null, retryable: 1, evidence,
          });
        }
      }

      const updateItem = this.db.prepare(`
        UPDATE publish_item_results
        SET status = ?,
            douyin_product_id = ?,
            failure_reason = ?,
            retryable = ?,
            evidence_source = 'manual_reconciliation',
            evidence_detail = ?,
            reconciled_by = ?,
            reconciled_at = datetime('now'),
            updated_at = datetime('now')
        WHERE batch_id = ? AND draft_id = ?
      `);
      const insertVerified = this.db.prepare('INSERT OR IGNORE INTO verified_publications VALUES(?, ?)');

      for (const item of normalized) {
        updateItem.run(
          item.status,
          item.douyinProductId,
          item.reason,
          item.retryable,
          item.evidence,
          operator,
          batchId,
          item.draftId,
        );
        if (item.status === 'published') {
          insertVerified.run(batchId, item.draftId);
        }
      }

      const batchItems = this.listBatchPublishItemResults(batchId);
      const batchResolved = batchItems.length >= auth.draft_ids.length && auth.draft_ids.every(id => {
        const row = batchItems.find(item => item.draft_id === id);
        return Boolean(row && isPublishItemTerminal(row));
      });
      if (batchResolved) {
        const anyPublished = batchItems.some(item => item.status === 'published');
        this.db.prepare(`
          UPDATE publish_batches
          SET status = ?,
              published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, datetime('now')) ELSE published_at END,
              error_msg = ?,
              updated_at = datetime('now')
          WHERE batch_id = ?
        `).run(
          anyPublished ? 'published' : 'failed',
          anyPublished ? 'published' : 'failed',
          anyPublished ? null : '批次商品全部明确失败',
          batchId,
        );
        if (anyPublished) {
          this.markSupplierShopPublishedLocked(batchId);
        }
      }

      const report = this.refreshPublishReportRow(jobId);
      if (!report) {
        return { ok: false, error: '当前任务缺少有效的上架授权范围。' };
      }

      if (report.status === 'finalized') {
        this.updateJobStatus(jobId, 'done', { error_msg: null });
        this.appendStepLog({
          job_id: jobId,
          step_index: job.pipeline.length,
          module_name: 'M5b_Publish',
          status: 'done',
          summary: {
            reconciled_by: operator,
            published_products: report.counts.published,
            failed_products: report.counts.failed,
            finalized: true,
          },
        });
      }

      return { ok: true, finalized: report.status === 'finalized', report };
    });
  }

  private batchSnapshot(batch: PublishBatchRecord): BatchDraftSnapshot | null {
    const draft = this.getBatchDraft(batch);
    if (draft) {
      return {
        batch_id: batch.batch_id,
        supplier_shop_id: batch.supplier_shop_id,
        status: batch.status,
        erp: draft.erp,
        target_shop_id: draft.targetShopId ?? null,
        draft_ids: draft.draftIds,
      };
    }
    try {
      const parsed = JSON.parse(batch.report_json ?? '{}') as Record<string, unknown>;
      const draftIds = Array.isArray(parsed.draft_ids)
        ? parsed.draft_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
        : [];
      const erp = parsed.erp === 'miaoshou' ? 'miaoshou' : 'doudian';
      const rawAttemptTarget = this.draftAttempt(batch.job_id, batch.supplier_shop_id)?.target_shop_id;
      const attemptTarget = typeof rawAttemptTarget === 'string' && rawAttemptTarget.trim()
        ? rawAttemptTarget.trim()
        : null;
      const targetShopId = typeof parsed.target_shop_id === 'string' && parsed.target_shop_id.trim()
        ? parsed.target_shop_id.trim()
        : attemptTarget;
      return {
        batch_id: batch.batch_id,
        supplier_shop_id: batch.supplier_shop_id,
        status: batch.status,
        erp,
        target_shop_id: targetShopId,
        draft_ids: draftIds,
      };
    } catch {
      return null;
    }
  }

  detectPublishScopeDrifts(jobId: string): ScopeDrift[] {
    const authorizations = this.listJobPublishAuthorizations(jobId);
    if (!authorizations.length) return [];
    const batches = this.listJobPublishBatches(jobId)
      .filter(batch => batch.status !== 'cancelled')
      .map(batch => this.batchSnapshot(batch))
      .filter((snapshot): snapshot is BatchDraftSnapshot => snapshot !== null);
    const validation = validatePublishScopes({ batches, authorizations });
    if (!validation.ok) return validation.drifts;
    const job = this.getJob(jobId);
    if (job?.status === 'awaiting_publish_confirm') {
      const latest = this.db.prepare(
        'SELECT module_name, summary_json FROM job_step_logs WHERE job_id = ? ORDER BY id DESC LIMIT 1',
      ).get(jobId) as { module_name: string; summary_json: string | null } | undefined;
      if (latest?.module_name === 'M5b_Publish' && typeof latest.summary_json === 'string') {
        try {
          const summary = JSON.parse(latest.summary_json) as { scope_drifts?: unknown };
          if (Array.isArray(summary.scope_drifts) && summary.scope_drifts.length > 0) {
            return summary.scope_drifts as ScopeDrift[];
          }
        } catch {
          // Ignore malformed step summary JSON.
        }
      }
    }
    return [];
  }

  private authorizeAutoPublishLocked(jobId: string): boolean {
    const job = this.getJob(jobId);
    if (!job || job.publish_policy !== 'auto') return false;
    const activeBatches = this.listJobPublishBatches(jobId).filter(batch => batch.status !== 'cancelled');
    if (activeBatches.length === 0) return false;
    if (this.checkShopPermission) {
      const targetIds = new Set<string>();
      const jobTarget = this.jobTargetShopId(job);
      if (jobTarget) targetIds.add(jobTarget);
      for (const batch of activeBatches) {
        const draft = this.getBatchDraft(batch);
        if (draft?.targetShopId) targetIds.add(draft.targetShopId);
      }
      for (const targetId of targetIds) {
        if (!this.checkShopPermission(targetId, 'auto').ok) return false;
      }
    }
    const authByBatch = new Map(this.listJobPublishAuthorizations(jobId).map(auth => [auth.batch_id, auth]));

    const pendingGrants: Array<{
      batchId: string;
      targetShopId: string | null;
      draftIds: string[];
    }> = [];
    for (const batch of activeBatches) {
      if (authByBatch.has(batch.batch_id) || batch.status !== 'drafted') continue;
      const draft = this.getBatchDraft(batch);
      if (!draft || draft.draftIds.length === 0) return false;
      pendingGrants.push({
        batchId: batch.batch_id,
        targetShopId: draft.targetShopId ?? null,
        draftIds: [...draft.draftIds],
      });
    }

    const confirmBatch = this.db.prepare(`
      UPDATE publish_batches
      SET status = 'confirmed', confirmed_by = ?, confirmed_at = COALESCE(confirmed_at, datetime('now')),
          error_msg = NULL, updated_at = datetime('now')
      WHERE batch_id = ? AND status = 'drafted'
    `);
    const insertAuth = this.db.prepare(`
      INSERT INTO publish_authorizations (
        batch_id, job_id, target_shop_id, draft_ids_json, snapshot_draft_ids_json,
        authorized_by, authorization_source, authorized_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'auto', datetime('now'), datetime('now'))
    `);
    for (const grant of pendingGrants) {
      confirmBatch.run(job.owner_id, grant.batchId);
      const encoded = JSON.stringify(grant.draftIds);
      insertAuth.run(grant.batchId, jobId, grant.targetShopId, encoded, encoded, job.owner_id);
      this.ensurePublishItemRows(jobId, grant.batchId, grant.targetShopId, grant.draftIds);
    }

    const updatedBatches = this.listJobPublishBatches(jobId).filter(batch => batch.status !== 'cancelled');
    const updatedAuths = this.listJobPublishAuthorizations(jobId);
    if (!updatedBatches.some(batch => Boolean(batch.confirmed_at)) || updatedAuths.length === 0) {
      return false;
    }
    this.refreshPublishReportRow(jobId);
    return true;
  }

  validateApprovalRequest(
    jobId: string,
    batchIds: string[],
    operator: string,
    publish: boolean,
    scopes?: PublishScopeGrant[],
  ): boolean {
    return this.planApproval(jobId, batchIds, operator, publish, scopes) !== null;
  }

  resolveDraftApproval(
    jobId: string,
    batchIds: string[],
    operator: string,
    publish: boolean,
    scopes?: PublishScopeGrant[],
    authorizationSource: PublishAuthorizationSource = 'manual',
  ): boolean {
    return this.withTransaction(() =>
      this.resolveApproval(jobId, batchIds, operator, publish, scopes, authorizationSource),
    );
  }

  private planApproval(
    jobId: string,
    batchIds: string[],
    operator: string,
    publish: boolean,
    scopes?: PublishScopeGrant[],
  ) {
    const job = this.getJob(jobId);
    if (job?.status !== 'awaiting_publish_confirm' || job.owner_id !== operator) return null;
    if (publish && job.publish_policy === 'draft_only') return null;
    const eligible = this.listJobPublishBatches(jobId).filter(
      batch => batch.status === 'drafted' || batch.status === 'confirmed',
    );
    if (!publish) {
      if (eligible.length !== batchIds.length || new Set(batchIds).size !== eligible.length ||
          !eligible.every(batch => batchIds.includes(batch.batch_id))) {
        return null;
      }
      return { mode: 'cancel' as const, eligible };
    }
    if (eligible.length === 0) {
      if (batchIds.length > 0 || (scopes && scopes.length > 0)) return null;
      return { mode: 'mock_empty' as const };
    }

    let grants: PublishScopeGrant[];
    if (scopes !== undefined) {
      if (!scopes.length) return null;
      const grantBatchIds = scopes.map(scope => scope.batch_id);
      if (new Set(grantBatchIds).size !== grantBatchIds.length) return null;
      if (batchIds.length > 0 &&
          (new Set(batchIds).size !== grantBatchIds.length || !grantBatchIds.every(id => batchIds.includes(id)))) {
        return null;
      }
      grants = scopes;
    } else {
      if (!batchIds.length || new Set(batchIds).size !== batchIds.length) return null;
      grants = batchIds.map(batch_id => ({ batch_id }));
    }

    const eligibleById = new Map(eligible.map(batch => [batch.batch_id, batch]));
    const approved: Array<{
      batch: PublishBatchRecord;
      targetShopId: string | null;
      approvedDraftIds: string[];
      snapshotDraftIds: string[];
    }> = [];
    for (const grant of grants) {
      const batch = eligibleById.get(grant.batch_id);
      if (!batch) return null;
      const draft = this.getBatchDraft(batch);
      if (!draft) return null;
      const actualTargetShopId = draft.targetShopId ?? null;
      if (grant.target_shop_id !== undefined) {
        if (typeof grant.target_shop_id === 'string' && !grant.target_shop_id.trim()) return null;
        const requested = grant.target_shop_id === null ? null : grant.target_shop_id.trim();
        if (requested !== actualTargetShopId) return null;
      }
      const approvedDraftIds = grant.draft_ids !== undefined ? normalizeDraftIdList(grant.draft_ids) : [...draft.draftIds];
      if (!approvedDraftIds || approvedDraftIds.some(id => !draft.draftIds.includes(id))) return null;
      approved.push({
        batch,
        targetShopId: actualTargetShopId,
        approvedDraftIds,
        snapshotDraftIds: [...draft.draftIds],
      });
    }

    const approvedIds = new Set(approved.map(entry => entry.batch.batch_id));
    const cancelled = eligible.filter(batch => !approvedIds.has(batch.batch_id));
    return { mode: 'publish' as const, job, approved, cancelled };
  }

  private resolveApproval(
    jobId: string,
    batchIds: string[],
    operator: string,
    publish: boolean,
    scopes?: PublishScopeGrant[],
    authorizationSource: PublishAuthorizationSource = 'manual',
  ): boolean {
    const plan = this.planApproval(jobId, batchIds, operator, publish, scopes);
    if (!plan) return false;

    if (plan.mode === 'cancel') {
      const cancelBatch = this.db.prepare(`
        UPDATE publish_batches SET status = 'cancelled', confirmed_by = NULL,
           confirmed_at = NULL, error_msg = NULL, updated_at = datetime('now')
        WHERE batch_id = ? AND status IN ('drafted', 'confirmed')
      `);
      const deleteAuth = this.db.prepare('DELETE FROM publish_authorizations WHERE batch_id = ?');
      const deleteItems = this.db.prepare('DELETE FROM publish_item_results WHERE batch_id = ?');
      const deleteCheckpoint = this.db.prepare('DELETE FROM publish_checkpoints WHERE batch_id = ?');
      for (const batch of plan.eligible) {
        cancelBatch.run(batch.batch_id);
        deleteAuth.run(batch.batch_id);
        deleteItems.run(batch.batch_id);
        deleteCheckpoint.run(batch.batch_id);
      }
      this.db.prepare('DELETE FROM publish_reports WHERE job_id = ?').run(jobId);
      this.updateJobStatus(jobId, 'done', { error_msg: null });
      return true;
    }

    if (plan.mode === 'mock_empty') {
      this.updateJobStatus(jobId, 'done', { error_msg: null });
      return true;
    }

    const confirmBatch = this.db.prepare(`
      UPDATE publish_batches
      SET status = 'confirmed', confirmed_by = ?, confirmed_at = datetime('now'),
          error_msg = NULL, updated_at = datetime('now')
      WHERE batch_id = ? AND status IN ('drafted', 'confirmed')
    `);
    const cancelBatch = this.db.prepare(`
      UPDATE publish_batches
      SET status = 'cancelled', confirmed_by = NULL, confirmed_at = NULL,
          error_msg = NULL, updated_at = datetime('now')
      WHERE batch_id = ? AND status IN ('drafted', 'confirmed')
    `);
    const upsertAuth = this.db.prepare(`
      INSERT INTO publish_authorizations (
        batch_id, job_id, target_shop_id, draft_ids_json, snapshot_draft_ids_json,
        authorized_by, authorization_source, authorized_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(batch_id) DO UPDATE SET
        target_shop_id = excluded.target_shop_id,
        draft_ids_json = excluded.draft_ids_json,
        snapshot_draft_ids_json = excluded.snapshot_draft_ids_json,
        authorized_by = excluded.authorized_by,
        authorization_source = excluded.authorization_source,
        authorized_at = datetime('now'),
        updated_at = datetime('now')
    `);
    const deleteAuth = this.db.prepare('DELETE FROM publish_authorizations WHERE batch_id = ?');
    const deleteItems = this.db.prepare('DELETE FROM publish_item_results WHERE batch_id = ?');
    const deleteCheckpoint = this.db.prepare('DELETE FROM publish_checkpoints WHERE batch_id = ?');
    for (const entry of plan.approved) {
      confirmBatch.run(operator, entry.batch.batch_id);
      upsertAuth.run(
        entry.batch.batch_id,
        jobId,
        entry.targetShopId,
        JSON.stringify(entry.approvedDraftIds),
        JSON.stringify(entry.snapshotDraftIds),
        operator,
        authorizationSource,
      );
      const existingRows = this.listBatchPublishItemResults(entry.batch.batch_id);
      if (existingRows.length > 0) {
        const approvedSet = new Set(entry.approvedDraftIds);
        const prunePending = this.db.prepare(
          "DELETE FROM publish_item_results WHERE batch_id = ? AND draft_id = ? AND status = 'pending'",
        );
        for (const row of existingRows) {
          if (!approvedSet.has(row.draft_id)) {
            prunePending.run(entry.batch.batch_id, row.draft_id);
          }
        }
      }
    }
    for (const batch of plan.cancelled) {
      cancelBatch.run(batch.batch_id);
      deleteAuth.run(batch.batch_id);
      deleteItems.run(batch.batch_id);
      deleteCheckpoint.run(batch.batch_id);
    }
    this.refreshPublishReportRow(jobId);

    const latestLog = this.db.prepare(
      'SELECT step_index, module_name, status FROM job_step_logs WHERE job_id = ? ORDER BY id DESC LIMIT 1',
    ).get(jobId) as { step_index: number; module_name: string; status: string } | undefined;
    if (
      this.executionAtStage(jobId, plan.job.pipeline.length, 'M5b_Publish') ||
      (latestLog?.step_index === plan.job.pipeline.length &&
        latestLog.module_name === 'M5b_Publish' &&
        latestLog.status !== 'resumed')
    ) {
      this.appendStepLog({
        job_id: jobId,
        step_index: plan.job.pipeline.length,
        module_name: 'M5b_Publish',
        status: 'resumed',
      });
    }
    this.enqueueOrStart(jobId);
    return true;
  }

  applyJobAction(job: JobRecord, action: string, args: JobActionArgs, mock: boolean): boolean {
    return this.withTransaction(() => {
      let line: string;
      switch (action) {
        case 'confirm_job':
          if (job.status !== 'pending_confirm') return false;
          line = this.enqueueOrStart(job.job_id) === 'queued' ? '设备忙碌，任务已排队。' : '任务已开始。';
          break;
        case 'cancel_job': {
          if (job.status === 'paused_captcha') {
            if (args.step_index !== job.current_step ||
                typeof args.pause_id !== 'number' || this.currentPauseId(job.job_id, job.current_step) !== args.pause_id) return false;
          } else if (!['pending_confirm', 'queued', 'running', 'failed'].includes(job.status)) return false;
          if (this.listJobPublishBatches(job.job_id).some(b => b.confirmed_at)) return false;
          const pending = this.pendingExecution(job.job_id);
          const wasRunning = job.status === 'running';
          this.updateJobStatus(job.job_id, 'cancelled', {
            error_msg: wasRunning ? '任务已手动终止。' : null,
          });
          if (pending) {
            const cancelledJob = this.getJob(job.job_id)!;
            this.db.prepare("UPDATE stage_executions SET transitioned_at = datetime('now'), transition_json = ? WHERE execution_id = ?")
              .run(JSON.stringify({ action: 'cancelled', reason: '任务已手动终止。', job: cancelledJob }), pending.execution_id);
          }
          this.finishDiscoveryProgress(job.job_id);
          line = wasRunning ? '任务已终止。' : '任务已取消。';
          break;
        }
        case 'resume_captcha':
          if (job.status !== 'paused_captcha' || args.step_index !== job.current_step || typeof args.pause_id !== 'number' ||
              this.currentPauseId(job.job_id, job.current_step) !== args.pause_id) return false;
          this.appendStepLog({ job_id: job.job_id, step_index: job.current_step, module_name: job.pipeline[job.current_step]?.module ?? 'M5b_Publish', status: 'resumed' });
          this.enqueueOrStart(job.job_id);
          line = '继续执行暂停的阶段。';
          break;
        case 'retry_failed':
        case 'extend_discovery': {
          if (typeof args.review_id !== 'number' || this.currentFailureId(job) !== args.review_id) return false;
          const discoveryStep = this.retryDiscoveryStep(job);
          const failure = this.db.prepare('SELECT summary_json FROM job_step_logs WHERE id = ?').get(args.review_id);
          const missingPriceEvidence = job.pipeline[job.current_step]?.module === 'M4_Enrich' &&
            job.pipeline[job.current_step - 1]?.params.scope === 'deferred_enrich' &&
            typeof failure?.summary_json === 'string' &&
            JSON.parse(failure.summary_json).stop_reason === 'missing_deferred_price_evidence';
          const retryStep = action === 'retry_failed' && missingPriceEvidence
            ? job.current_step - 1 : discoveryStep ?? job.current_step;
          const stage = this.stageAtCurrentStep({ ...job, current_step: retryStep })!;
          const progress = stage.module === 'M1_Discover' ? this.getDiscoveryProgress(job.job_id) : undefined;
          if (action === 'extend_discovery') {
            const minutes = args.extra_minutes;
            const now = Date.now();
            if (!progress || now < progress.deadline_ms || typeof minutes !== 'number' ||
                !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DISCOVERY_MINUTES) return false;
            this.db.prepare('UPDATE douyin_discovery_progress SET deadline_ms = ?, finished_at_ms = NULL WHERE job_id = ?')
              .run(now + minutes * 60_000, job.job_id);
          } else if (progress) {
            if (Date.now() >= progress.deadline_ms) return false;
            this.db.prepare('UPDATE douyin_discovery_progress SET finished_at_ms = NULL WHERE job_id = ?').run(job.job_id);
          }
          if (retryStep !== job.current_step) this.updateJobStatus(job.job_id, 'failed', { current_step: retryStep });
          if (missingPriceEvidence) this.appendStepLog({
            job_id: job.job_id, step_index: job.current_step, module_name: 'M4_Enrich', status: 'resumed',
          });
          this.appendStepLog({ job_id: job.job_id, step_index: stage.step_index, module_name: stage.module, status: 'resumed' });
          line = this.enqueueOrStart(job.job_id) === 'queued'
            ? '设备忙碌，任务已排队。' : '继续执行暂停的阶段。';
          break;
        }
        case 'proceed_partial_discovery': {
          const currentJob = this.getJob(job.job_id);
          if (!currentJob || currentJob.status !== 'failed' ||
              currentJob.pipeline[currentJob.current_step]?.module !== 'M1_Discover' ||
              typeof args.review_id !== 'number' || this.currentFailureId(currentJob) !== args.review_id ||
              this.pendingExecution(currentJob.job_id)) return false;
          const items = this.listJobItems(currentJob.job_id);
          if (!items.length) return false;
          const failure = this.db.prepare('SELECT summary_json FROM job_step_logs WHERE id = ?').get(args.review_id);
          const failureSummary = typeof failure?.summary_json === 'string' ? JSON.parse(failure.summary_json) : {};
          this.finishDiscoveryProgress(currentJob.job_id);
          this.appendStepLog({
            job_id: currentJob.job_id,
            step_index: currentJob.current_step,
            module_name: 'M1_Discover',
            status: 'done',
            summary: {
              keyword: currentJob.pipeline[currentJob.current_step].params.keyword,
              target_count: currentJob.pipeline[currentJob.current_step].params.limit,
              discovered_count: items.length,
              ...(typeof failureSummary.stop_reason === 'string' && { stop_reason: failureSummary.stop_reason }),
              accepted_partial: true,
              message: `人工确认按现有 ${items.length} 款候选商品继续。`,
            },
          });
          const nextStep = currentJob.current_step + 1;
          if (nextStep >= currentJob.pipeline.length) {
            this.updateJobStatus(currentJob.job_id, 'done', { current_step: currentJob.pipeline.length, error_msg: null });
          } else {
            this.updateJobStatus(currentJob.job_id, 'failed', { current_step: nextStep, error_msg: null });
            this.enqueueOrStart(currentJob.job_id);
          }
          line = nextStep >= currentJob.pipeline.length
            ? `已按现有 ${items.length} 款结束选品，可追加后续阶段。`
            : `已按现有 ${items.length} 款继续后续阶段。`;
          break;
        }
        case 'reconcile_publish': {
          if (job.status !== 'awaiting_reconciliation' || job.current_step !== job.pipeline.length ||
              typeof args.review_id !== 'number' || this.latestLogId(job.job_id) !== args.review_id) return false;
          const latest = this.db.prepare(
            'SELECT step_index, module_name, status FROM job_step_logs WHERE job_id = ? ORDER BY id DESC LIMIT 1',
          ).get(job.job_id) as { step_index: number; module_name: string; status: string } | undefined;
          if (
            this.executionAtStage(job.job_id, job.pipeline.length, 'M5b_Publish') ||
            (latest?.step_index === job.pipeline.length &&
              latest.module_name === 'M5b_Publish' &&
              latest.status !== 'resumed')
          ) {
            this.appendStepLog({
              job_id: job.job_id,
              step_index: job.pipeline.length,
              module_name: 'M5b_Publish',
              status: 'resumed',
            });
          }
          this.enqueueOrStart(job.job_id);
          line = '重新核对 ERP 上架结果。';
          break;
        }
        case 'refresh_draft_receipts': {
          const m5aIndex = job.pipeline.findIndex(step => step.module === 'M5a_Draft');
          if (m5aIndex < 0) return false;
          const draftStep = job.pipeline[m5aIndex]!;
          const copyMode = draftStep.params.copy_mode;
          const isOfferCopy =
            draftStep.params.erp === 'doudian' &&
            (copyMode === 'matched_offers' || copyMode === 'shop_top_offers');
          if (!isOfferCopy) return false;
          if (typeof args.review_id !== 'number' || this.latestLogId(job.job_id) !== args.review_id) return false;

          let fromDone = false;
          if (job.status === 'awaiting_reconciliation' && job.current_step === m5aIndex) {
            if (!this.listPendingDraftAttempts(job.job_id).length) return false;
            const monitor = this.copyMonitor(job.job_id);
            if (!monitor?.next || monitor.deadline <= Date.now()) {
              this.startCopyMonitor(job.job_id, monitor?.baseline, monitor?.items);
            }
          } else if (job.status === 'done' && job.current_step >= m5aIndex + 1) {
            const batches = this.listJobPublishBatches(job.job_id);
            if (batches.some(batch => batch.status === 'confirmed' || batch.status === 'publishing' || batch.status === 'published')) {
              return false;
            }
            const report = this.getDraftReport(job.job_id);
            const hasRefreshable = (report?.copy_under_review_count ?? 0) > 0 || (report?.copy_unverified_count ?? 0) > 0;
            if (!hasRefreshable) return false;
            fromDone = true;
            this.db.prepare("UPDATE jobs SET current_step = ?, updated_at = datetime('now') WHERE job_id = ?")
              .run(m5aIndex, job.job_id);
          } else {
            return false;
          }

          this.appendStepLog({
            job_id: job.job_id,
            step_index: m5aIndex,
            module_name: 'M5a_Draft',
            status: 'resumed',
            summary: {
              refresh_copy_status: true,
              refresh_from_done: fromDone,
              message: '重新查询复制日志与抖店全部商品结果。',
            },
          });
          this.enqueueOrStart(job.job_id);
          line = '正在重新查询店长搬家与抖店复制结果。';
          break;
        }
        case 'finalize_draft_report': {
          const m5aIndex = job.pipeline.findIndex(step => step.module === 'M5a_Draft');
          if (job.status !== 'awaiting_reconciliation' || m5aIndex < 0 || job.current_step !== m5aIndex) return false;
          if (typeof args.review_id !== 'number' || this.latestLogId(job.job_id) !== args.review_id) return false;
          const pending = this.listPendingDraftAttempts(job.job_id);
          if (!pending.length) return false;

          const draftStep = job.pipeline[m5aIndex]!;
          const erp = draftStep.params.erp === 'doudian' ? 'doudian' : 'miaoshou';
          const stepCopyMode = draftStep.params.copy_mode;
          const useOfferCopy =
            stepCopyMode === 'matched_offers' || (erp === 'doudian' && stepCopyMode === 'shop_top_offers');
          const expectedLocation: 'draft' | 'off_shelf' =
            job.publish_policy === 'manual_review' || job.publish_policy === 'auto' ? 'off_shelf' : 'draft';

          for (const { shopId, sourceIds } of pending) {
            const attempt = this.draftAttempt(job.job_id, shopId);
            const attemptTarget = typeof attempt?.target_shop_id === 'string' ? attempt.target_shop_id.trim() : '';
            if (attemptTarget) {
              const copyMode = stepCopyMode === 'shop_top_offers' ? 'shop_top_offers' : 'matched_offers';
              const partial = this.copyMonitor(job.job_id)?.items ?? [];
              const unverifiedItems = sourceIds.map(source_id => partial.find(item => item.source_id === source_id) ?? ({
                source_id,
                status: 'unverified' as const,
                detail: '已结束等待，暂未从复制日志或抖店列表核实，可点击「重新查询复制结果」再次核实',
              }));
              const receipt = matchedDraftResult(attemptTarget, sourceIds, unverifiedItems, { expectedLocation });
              if (!receipt) return false;
              this.finishDraftLocked(job.job_id, shopId, receipt, copyMode);
            } else {
              this.finishDraftLocked(
                job.job_id,
                shopId,
                {
                  draft_ids: [],
                  draft_success_count: 0,
                  draft_failed_count: sourceIds.length,
                  warnings: ['已结束等待，整店复制结果暂未核实'],
                },
                'whole_shop',
              );
            }
          }

          const qualifiedShops = this.listQualifiedShopsForJob(job.job_id);
          const batches = this.listJobPublishBatches(job.job_id);
          const attempts = this.listJobDraftAttempts(job.job_id);
          const entries: DraftReportShopEntry[] = [];
          for (const shop of qualifiedShops) {
            const batch = batches.find(item => item.supplier_shop_id === shop.shop_id);
            const attempt = attempts.find(item => item.shop_id === shop.shop_id);
            if (batch) {
              const parsed = JSON.parse(batch.report_json ?? '{}') as DraftReportShopEntry['draft'];
              entries.push({
                shopId: shop.shop_id,
                shopName: shop.shop_name,
                batchId: batch.batch_id,
                draft: {
                  ...parsed,
                  draft_success_count: batch.draft_success_count,
                  draft_failed_count: batch.draft_failed_count,
                },
                douyinPrice: shop.douyin_price,
                estimatedMargin: shop.estimated_margin,
              });
            } else if (attempt?.receipt) {
              const parsed = JSON.parse(attempt.receipt) as DraftReportShopEntry['draft'];
              entries.push({
                shopId: shop.shop_id,
                shopName: shop.shop_name,
                batchId: `${job.job_id}_shop_${shop.shop_id}`,
                draft: parsed,
                douyinPrice: shop.douyin_price,
                estimatedMargin: shop.estimated_margin,
              });
            }
          }

          const built = buildDraftReportSummary({
            jobId: job.job_id,
            useOfferCopy,
            entries,
          });
          this.appendStepLog({
            job_id: job.job_id,
            step_index: m5aIndex,
            module_name: 'M5a_Draft',
            status: 'done',
            summary: {
              batch_ids: built.batchIds,
              shop_count: built.shopNames.length,
              draft_success_count: built.totalSuccess,
              draft_failed_count: built.totalFailed,
              warnings: built.warnings,
              ...built.copyCounts,
              ...(useOfferCopy && { copy_items: built.copyItems }),
              draft_report: built.draftReport,
              finalized_manually: true,
              message: '已生成最终复制结果报告并结束。',
            },
          });
          this.clearCopyMonitor(job.job_id);
          this.updateJobStatus(job.job_id, 'done', { current_step: m5aIndex + 1, error_msg: null });
          line = '已生成最终复制结果报告并结束。';
          break;
        }
        case 'confirm_publish':
        case 'keep_draft_only': {
          const ids = args.batch_ids;
          const publish = action === 'confirm_publish';
          if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') || (publish && !mock && !ids.length) ||
              !this.resolveApproval(job.job_id, ids, job.owner_id, publish)) return false;
          line = publish ? (ids.length ? '上架已审批，等待执行。' : '模拟上架确认完成。') : '商品保留在草稿箱。';
          break;
        }
        default: return false;
      }
      const updated = this.getJob(job.job_id)!;
      if (job.source === 'integration') {
        this.notify({ job_id: job.job_id, status: 'job_action', job_status: updated.status, step_index: updated.current_step, line });
      }
      return true;
    });
  }

  latestLogId(jobId: string): number | undefined {
    const row = this.db.prepare('SELECT id FROM job_step_logs WHERE job_id=? ORDER BY id DESC LIMIT 1').get(jobId);
    return row ? Number(row.id) : undefined;
  }

  dequeueNextJob(publishEnabled = true): JobRecord | null {
    const row = this.withTransaction((): JobRow | undefined => {
      const queued = this.db
        .prepare(`
          SELECT * FROM jobs
          WHERE status = 'queued'
          ORDER BY created_at ASC, rowid ASC
        `)
        .all() as unknown as JobRow[];

      const next = queued.find(candidate => {
        const mapped = this.mapJobRow(candidate);
        const stage = this.stageAtCurrentStep(mapped);
        return Boolean(stage && (publishEnabled || stage.module !== 'M5b_Publish') && this.canRunStageNow(mapped, stage, publishEnabled));
      });
      if (!next) {
        return undefined;
      }
      this.db
        .prepare(`UPDATE jobs SET status = 'running', updated_at = datetime('now') WHERE job_id = ?`)
        .run(next.job_id);
      return { ...next, status: 'running' };
    });

    return row ? this.mapJobRow(row) : null;
  }

  getRunningJob(): JobRecord | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE status = 'running' ORDER BY rowid LIMIT 1`)
      .get() as JobRow | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  // ===========================================================================
  // CandidateItem CRUD（M1–M4 流转核心）
  // ===========================================================================

  insertCandidateItem(input: InsertCandidateItemInput): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO candidate_items (
          item_id, job_id, source_item_id, douyin_item_id, douyin_title, douyin_price, douyin_sales, image_path, douyin_detail_screenshot_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.item_id,
        input.job_id,
        input.source_item_id ?? null,
        input.douyin_item_id ?? null,
        input.douyin_title,
        input.douyin_price,
        input.douyin_sales,
        input.image_path,
        input.douyin_detail_screenshot_path ?? null,
      );
  }

  listJobItems(jobId: string): CandidateItemRecord[] {
    return this.db
      .prepare(`SELECT * FROM candidate_items WHERE job_id = ? ORDER BY rowid ASC`)
      .all(jobId) as unknown as CandidateItemRecord[];
  }

  nextPendingSourcingItem(jobId: string): CandidateItemRecord | undefined {
    return this.db.prepare(`
      SELECT * FROM candidate_items WHERE job_id = ? AND sourcing_status = 'pending'
      ORDER BY rowid LIMIT 1
    `).get(jobId) as unknown as CandidateItemRecord | undefined;
  }

  updateItemPddPrice(itemId: string, rawPrices: unknown, floorPrice: number | null): void {
    this.db
      .prepare(`
        UPDATE candidate_items
        SET pdd_raw_prices_json = ?,
            pdd_floor_price = ?,
            updated_at = datetime('now')
        WHERE item_id = ?
      `)
      .run(JSON.stringify(rawPrices), floorPrice, itemId);
  }

  updateItemSourcing(itemId: string, supplierShopId: string | null, source1688Price: number | null, offerId?: string, candidates?: unknown): void {
    const persistCandidates = candidates !== undefined;
    this.db
      .prepare(`
        UPDATE candidate_items
        SET supplier_shop_id = ?,
            source_1688_offer_id = ?,
            source_1688_price = ?,
            sourcing_candidates_json = CASE WHEN ? THEN ? ELSE sourcing_candidates_json END,
            sourcing_status = ?,
            error_msg = CASE WHEN sourcing_status = 'failed' THEN NULL ELSE error_msg END,
            updated_at = datetime('now')
        WHERE item_id = ?
      `)
      .run(supplierShopId, supplierShopId && is1688OfferId(offerId) ? offerId : null, source1688Price,
        persistCandidates ? 1 : 0, persistCandidates ? candidates === null ? null : JSON.stringify(candidates) : null,
        supplierShopId === null ? 'no_supplier' : 'matched', itemId);
  }

  recordItemSourcingResult(itemId: string, result:
    | { status: 'matched'; shop: SupplierShopInput; price: number | null; offerId?: string; candidates?: unknown }
    | { status: 'no_supplier'; candidates?: unknown }
    | { status: 'failed'; error: string },
  ): void {
    this.withTransaction(() => {
      if (!this.db.prepare('SELECT 1 FROM candidate_items WHERE item_id = ?').get(itemId)) {
        throw new Error(`CandidateItem not found: ${itemId}`);
      }
      if (result.status === 'failed') {
        this.db.prepare(`
          UPDATE candidate_items SET sourcing_status = 'failed', error_msg = ?, updated_at = datetime('now')
          WHERE item_id = ? AND sourcing_status <> 'matched'
        `).run(result.error, itemId);
      } else if (result.status === 'matched') {
        this.upsertSupplierShop(result.shop);
        this.updateItemSourcing(itemId, result.shop.shop_id, result.price, result.offerId, result.candidates);
      } else {
        const candidates = Array.isArray(result.candidates) && result.candidates.length === 0 ? null : result.candidates ?? null;
        this.updateItemSourcing(itemId, null, null, undefined, candidates);
      }
    });
  }

  updateItemEnrichDecision(
    itemId: string,
    decision: ItemFilterDecision,
    estimatedMargin: number | null,
    errorMsg?: string | null,
  ): void {
    this.prepareEnrichDecision().run(decision, estimatedMargin, errorMsg ?? null, itemId);
  }

  evaluateAndApplyEnrichDecisions<T extends { decisions: readonly EnrichDecisionWrite[] }>(evaluate: () => T | null): T | null {
    return this.withTransaction(() => {
      const result = evaluate();
      if (result) this.writeEnrichDecisions(result.decisions);
      return result;
    });
  }

  applyEnrichDecisions(decisions: readonly EnrichDecisionWrite[]): void {
    if (!decisions.length) return;
    this.withTransaction(() => this.writeEnrichDecisions(decisions));
  }

  private writeEnrichDecisions(decisions: readonly EnrichDecisionWrite[]): void {
    const update = this.prepareEnrichDecision();
    for (const { item_id, decision, estimated_margin, reason, selected_supplier } of decisions) {
      if (selected_supplier) {
        const shop = 'shop' in selected_supplier ? selected_supplier.shop : {
          shop_id: selected_supplier.shop_id, shop_name: selected_supplier.shop_name,
          shop_url: selected_supplier.shop_url, supports_dropshipping: selected_supplier.supports_dropshipping,
          repeat_buyer_rate: selected_supplier.repeat_buyer_rate, rating_score: selected_supplier.rating_score,
        };
        this.upsertSupplierShop(shop);
        this.db.prepare(`UPDATE candidate_items SET supplier_shop_id = ?, source_1688_offer_id = ?,
          source_1688_price = ?, sourcing_status = 'matched' WHERE item_id = ?`)
          .run(shop.shop_id,
            is1688OfferId(selected_supplier.offer_id) ? selected_supplier.offer_id : null,
            'shop' in selected_supplier ? selected_supplier.price : selected_supplier.unit_price, item_id);
      }
      update.run(decision, estimated_margin, reason ?? null, item_id);
    }
  }

  private prepareEnrichDecision() {
    return this.db.prepare(`
      UPDATE candidate_items
      SET filter_decision = ?,
          estimated_margin = ?,
          error_msg = COALESCE(?, error_msg),
          updated_at = datetime('now')
      WHERE item_id = ?
    `);
  }

  // ===========================================================================
  // SupplierShop & PublishBatch（M3 / M4 / M5a / M5b）
  // ===========================================================================

  isShopAlreadyPublishedOrDrafted(
    shopId: string,
    targetShopId?: string | null,
    copyMode?: string,
  ): boolean {
    const cleanTarget = targetShopId?.trim() || null;
    // Unresolved legacy whole-shop attempt (target_shop_id IS NULL):
    // - in-flight (receipt IS NULL) conservatively blocks all targets;
    // - completed only blocks when no legacy default target shop is known or when targeting that shop.
    const unresolvedWholeShop = this.db.prepare(`
      SELECT a.receipt FROM draft_attempts a
      WHERE a.shop_id = ? AND a.target_shop_id IS NULL
        AND (a.receipt IS NULL OR json_array_length(a.receipt, '$.draft_ids') > 0 OR EXISTS (
          SELECT 1 FROM json_each(a.receipt, '$.items') r WHERE json_extract(r.value, '$.status') = 'off_shelf'
        ))
      LIMIT 1
    `).get(shopId) as { receipt: string | null } | undefined;
    if (unresolvedWholeShop) {
      if (unresolvedWholeShop.receipt === null) return true;
      if (!this.legacyDefaultTargetShopId || !cleanTarget || cleanTarget === this.legacyDefaultTargetShopId) {
        return true;
      }
    }

    if (!cleanTarget) {
      const legacy = this.db.prepare(`
        SELECT 1 FROM supplier_shops
        WHERE shop_id = ? AND (
          publish_status IN ('drafted', 'published')
          OR EXISTS (
            SELECT 1 FROM shop_supplier_history h WHERE h.supplier_shop_id = supplier_shops.shop_id
          )
          OR EXISTS (
            SELECT 1 FROM draft_attempts a WHERE a.shop_id = supplier_shops.shop_id
              AND (a.receipt IS NULL OR json_array_length(a.receipt, '$.draft_ids') > 0 OR EXISTS (
                SELECT 1 FROM json_each(a.receipt, '$.items') r WHERE json_extract(r.value, '$.status') = 'off_shelf'
              ))
          )
        )
        LIMIT 1
      `).get(shopId);
      return Boolean(legacy);
    }

    // Any in-flight draft attempt for (target_shop_id, supplier_shop_id) blocks concurrent submission.
    const pendingAttempt = this.db.prepare(`
      SELECT 1 FROM draft_attempts
      WHERE target_shop_id = ? AND shop_id = ? AND receipt IS NULL
      LIMIT 1
    `).get(cleanTarget, shopId);
    if (pendingAttempt) return true;

    if (copyMode === 'matched_offers') {
      // Matched-offer mode allows other offers from the same supplier unless a shop-wide mode occupied it.
      const shopWideHistory = this.db.prepare(`
        SELECT 1 FROM shop_supplier_history
        WHERE target_shop_id = ? AND supplier_shop_id = ?
          AND last_copy_mode IN ('shop_top_offers', 'whole_shop')
        LIMIT 1
      `).get(cleanTarget, shopId);
      return Boolean(shopWideHistory);
    }

    const history = this.db.prepare(`
      SELECT 1 FROM shop_supplier_history
      WHERE target_shop_id = ? AND supplier_shop_id = ?
      LIMIT 1
    `).get(cleanTarget, shopId);
    if (history) return true;

    const existingAttempt = this.db.prepare(`
      SELECT 1 FROM draft_attempts a
      WHERE a.target_shop_id = ? AND a.shop_id = ?
        AND (a.receipt IS NULL OR json_array_length(a.receipt, '$.draft_ids') > 0 OR EXISTS (
          SELECT 1 FROM json_each(a.receipt, '$.items') r
          WHERE json_extract(r.value, '$.status') IN ('draft', 'off_shelf', 'audit_rejected', 'under_review', 'unverified')
        ))
      LIMIT 1
    `).get(cleanTarget, shopId);
    return Boolean(existingAttempt);
  }

  rejectQualifiedItemsForProcessedShop(jobId: string, shopId: string): void {
    this.db.prepare(`
      UPDATE candidate_items SET filter_decision = 'rejected_duplicate_shop', error_msg = '供货店铺已处理或有导入待核对'
      WHERE job_id = ? AND supplier_shop_id = ? AND filter_decision = 'qualified'
    `).run(jobId, shopId);
  }

  getSupplierShop(shopId: string): SupplierShopRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM supplier_shops WHERE shop_id = ?`)
      .get(shopId) as SupplierShopRecord | undefined;
    return row ?? null;
  }

  upsertSupplierShop(shop: SupplierShopInput): void {
    this.db
      .prepare(`
        INSERT INTO supplier_shops (
          shop_id, shop_name, shop_url, supports_dropshipping, repeat_buyer_rate, rating_score, last_job_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_id) DO UPDATE SET
          shop_name = COALESCE(excluded.shop_name, supplier_shops.shop_name),
          supports_dropshipping = excluded.supports_dropshipping,
          repeat_buyer_rate = COALESCE(excluded.repeat_buyer_rate, supplier_shops.repeat_buyer_rate),
          rating_score = COALESCE(excluded.rating_score, supplier_shops.rating_score),
          last_job_id = COALESCE(excluded.last_job_id, supplier_shops.last_job_id),
          updated_at = datetime('now')
      `)
      .run(
        shop.shop_id,
        shop.shop_name ?? null,
        shop.shop_url,
        shop.supports_dropshipping === false ? 0 : 1,
        shop.repeat_buyer_rate ?? null,
        shop.rating_score ?? null,
        shop.last_job_id ?? null,
      );
  }

  listQualifiedShopsForJob(jobId: string): Array<SupplierShopRecord & { estimated_margin: number | null; douyin_price: number }> {
    return this.db
      .prepare(`
        SELECT s.*, c.estimated_margin, c.douyin_price
        FROM candidate_items c
        JOIN supplier_shops s ON s.shop_id = c.supplier_shop_id
        WHERE c.job_id = ? AND c.filter_decision = 'qualified'
        GROUP BY s.shop_id
        ORDER BY c.estimated_margin DESC
      `)
      .all(jobId) as unknown as Array<
      SupplierShopRecord & { estimated_margin: number | null; douyin_price: number }
    >;
  }

  draftAttempt(jobId: string, shopId: string) {
    return this.db.prepare('SELECT source_ids, receipt, target_shop_id FROM draft_attempts WHERE job_id=? AND shop_id=?').get(jobId, shopId);
  }

  beginDraft(jobId: string, shopId: string, sourceIds: string[]): void {
    this.withTransaction(() => {
      if (this.isShopAlreadyPublishedOrDrafted(shopId)) throw new Error('供货店铺已处理或有导入待核对');
      this.db.prepare('INSERT INTO draft_attempts(job_id,shop_id,source_ids) VALUES(?,?,?)').run(jobId, shopId, JSON.stringify(sourceIds));
    });
  }

  listQualifiedOfferIds(jobId: string, supplierShopId: string): string[] {
    return this.db.prepare(`SELECT source_1688_offer_id FROM candidate_items WHERE job_id=? AND supplier_shop_id=?
      AND filter_decision='qualified' ORDER BY estimated_margin DESC, item_id`).all(jobId, supplierShopId)
      .map(row => row.source_1688_offer_id).filter(is1688OfferId);
  }

  isOfferCopyBlocked(targetShopId: string, sourceId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM draft_attempts a, json_each(a.source_ids) s
      WHERE a.target_shop_id=? AND s.value=? AND (a.receipt IS NULL OR EXISTS (
        SELECT 1 FROM json_each(a.receipt, '$.items') r WHERE json_extract(r.value, '$.source_id')=s.value
          AND json_extract(r.value, '$.status') IN ('draft', 'off_shelf', 'audit_rejected', 'under_review', 'unverified')
      )) LIMIT 1`).get(targetShopId, sourceId);
  }

  listJobDraftAttempts(jobId: string): Array<{
    job_id: string;
    shop_id: string;
    target_shop_id: string | null;
    source_ids: string;
    receipt: string | null;
  }> {
    return this.db
      .prepare('SELECT job_id, shop_id, target_shop_id, source_ids, receipt FROM draft_attempts WHERE job_id = ? ORDER BY shop_id')
      .all(jobId) as Array<{
        job_id: string;
        shop_id: string;
        target_shop_id: string | null;
        source_ids: string;
        receipt: string | null;
      }>;
  }

  copyMonitor(jobId: string) {
    const row = this.db.prepare('SELECT * FROM copy_monitors WHERE job_id=?').get(jobId);
    if (!row) return;
    return {
      started: Number(row.started_ms), deadline: Number(row.deadline_ms),
      checked: row.checked_ms === null ? null : Number(row.checked_ms),
      next: row.next_ms === null ? null : Number(row.next_ms),
      baseline: JSON.parse(String(row.baseline_json)) as string[],
      items: JSON.parse(String(row.items_json)) as OfferCopyReceipt[],
    };
  }

  startCopyMonitor(jobId: string, baseline: string[] = [], items: OfferCopyReceipt[] = []) {
    const now = Date.now();
    const deadline = copyMonitorDeadline(now);
    this.db.prepare(`INSERT OR REPLACE INTO copy_monitors
      (job_id, started_ms, deadline_ms, next_ms, baseline_json, items_json) VALUES(?,?,?,?,?,?)`)
      .run(jobId, now, deadline, nextCopyCheck(now, deadline, now), JSON.stringify(baseline), JSON.stringify(items));
  }

  updateCopyMonitor(jobId: string, items: OfferCopyReceipt[], checked: boolean, stop: boolean) {
    const monitor = this.copyMonitor(jobId);
    if (!monitor) return;
    const now = Date.now();
    const next = stop ? null : nextCopyCheck(monitor.started, monitor.deadline, now);
    this.db.prepare('UPDATE copy_monitors SET checked_ms=?, next_ms=?, items_json=? WHERE job_id=?')
      .run(checked ? now : monitor.checked, next, JSON.stringify(items), jobId);
    return next;
  }

  clearCopyMonitor(jobId: string) {
    this.db.prepare('DELETE FROM copy_monitors WHERE job_id=?').run(jobId);
  }

  enqueueDueCopyChecks(now = Date.now()) {
    const due = this.db.prepare(`SELECT m.job_id, m.deadline_ms FROM copy_monitors m JOIN jobs j USING(job_id)
      WHERE j.status='awaiting_reconciliation' AND m.next_ms <= ?`).all(now);
    for (const row of due) {
      this.withTransaction(() => {
        const job = this.getJob(String(row.job_id));
        if (job?.status !== 'awaiting_reconciliation' || job.pipeline[job.current_step]?.module !== 'M5a_Draft' ||
            !this.listPendingDraftAttempts(job.job_id).length) return;
        if (now >= Number(row.deadline_ms)) {
          this.db.prepare('UPDATE copy_monitors SET next_ms=NULL WHERE job_id=?').run(job.job_id);
          this.updateJobStatus(job.job_id, 'awaiting_reconciliation', { error_msg: '已停止自动监测，重新同步后可继续。' });
          return;
        }
        this.appendStepLog({ job_id: job.job_id, step_index: job.current_step, module_name: 'M5a_Draft',
          status: 'resumed', summary: { refresh_copy_status: true, message: '自动同步复制结果' } });
        this.enqueueOrStart(job.job_id);
      });
    }
  }

  latestDraftRefreshIntent(jobId: string, stepIndex: number): { refresh: boolean; fromDone: boolean } {
    const row = this.db.prepare(`
      SELECT status, summary_json
      FROM job_step_logs
      WHERE job_id = ? AND step_index = ? AND module_name = 'M5a_Draft' AND status <> 'started'
      ORDER BY id DESC LIMIT 1
    `).get(jobId, stepIndex) as { status?: string; summary_json?: string | null } | undefined;
    if (!row || row.status !== 'resumed' || typeof row.summary_json !== 'string') {
      return { refresh: false, fromDone: false };
    }
    try {
      const parsed = JSON.parse(row.summary_json) as { refresh_copy_status?: unknown; refresh_from_done?: unknown };
      return {
        refresh: parsed.refresh_copy_status === true,
        fromDone: parsed.refresh_from_done === true,
      };
    } catch {
      return { refresh: false, fromDone: false };
    }
  }

  listPendingDraftAttempts(jobId: string): MatchedOfferEntry[] {
    return this.db.prepare('SELECT shop_id, source_ids FROM draft_attempts WHERE job_id=? AND receipt IS NULL ORDER BY shop_id')
      .all(jobId).map(row => ({ shopId: String(row.shop_id), sourceIds: JSON.parse(String(row.source_ids)) }));
  }

  beginMatchedDraft(
    jobId: string,
    shopId: string,
    targetShopId: string,
    sourceIds: string[],
    copyMode: 'matched_offers' | 'shop_top_offers' | 'whole_shop' = 'matched_offers',
  ): void {
    this.beginMatchedDraftBatch(jobId, targetShopId, [{ shopId, sourceIds }], copyMode);
  }

  beginMatchedDraftBatch(
    jobId: string,
    targetShopId: string,
    entries: readonly MatchedOfferEntry[],
    copyMode: 'matched_offers' | 'shop_top_offers' | 'whole_shop' = 'matched_offers',
    monitor?: { baseline?: string[]; skipped?: OfferCopyReceipt[] },
  ): void {
    this.withTransaction(() => {
      const job = this.getJob(jobId);
      if (job && (job.status === 'cancelled' || (job.status !== 'running' && job.status !== 'pending_confirm'))) {
        throw new Error(`任务状态已变更为 ${job.status}，停止提交复制`);
      }
      const shops = new Set<string>();
      const sources = new Set<string>();
      for (const { shopId, sourceIds } of entries) {
        if (shops.has(shopId)) throw new Error(`重复供货店铺 ${shopId}`);
        shops.add(shopId);
        if (this.isShopAlreadyPublishedOrDrafted(shopId, targetShopId, copyMode) || this.draftAttempt(jobId, shopId)) {
          throw new MatchedDraftPreSubmitConflictError('shop', shopId);
        }
        if (!sourceIds.length) throw new Error(`供货店铺 ${shopId} 缺少来源商品`);
        for (const id of sourceIds) {
          if (!is1688OfferId(id) || sources.has(id)) throw new Error(`来源商品 ID 无效或重复：${id}`);
          sources.add(id);
          if (this.isOfferCopyBlocked(targetShopId, id)) throw new MatchedDraftPreSubmitConflictError('source', id);
        }
      }
      const insert = this.db.prepare('INSERT INTO draft_attempts(job_id,shop_id,target_shop_id,source_ids) VALUES(?,?,?,?)');
      for (const { shopId, sourceIds } of entries) insert.run(jobId, shopId, targetShopId, JSON.stringify(sourceIds));
      if (monitor) this.startCopyMonitor(jobId, monitor.baseline, monitor.skipped);
    });
  }

  reconcileMatchedDraftReceipt(jobId: string, shopId: string, targetShopId: string, items: unknown): boolean {
    return this.withTransaction(() => {
      const job = this.getJob(jobId);
      const attempt = this.draftAttempt(jobId, shopId);
      const draftStep = job?.pipeline[job.current_step];
      if (!job || job.status !== 'awaiting_reconciliation' || draftStep?.module !== 'M5a_Draft' ||
          !attempt || attempt.receipt || attempt.target_shop_id !== targetShopId) return false;
      const expectedLocation: 'draft' | 'off_shelf' =
        job.publish_policy === 'manual_review' || job.publish_policy === 'auto' ? 'off_shelf' : 'draft';
      const receipt = matchedDraftResult(targetShopId, JSON.parse(String(attempt.source_ids)), items, {
        expectedLocation,
        allowExpectedOffShelfAsDraft: expectedLocation === 'off_shelf',
      });
      if (!receipt) return false;
      const copyMode = draftStep.params.copy_mode === 'shop_top_offers' ? 'shop_top_offers' : 'matched_offers';
      this.finishDraftLocked(jobId, shopId, receipt, copyMode);
      this.appendStepLog({ job_id: jobId, step_index: job.current_step, module_name: 'M5a_Draft', status: 'resumed' });
      this.enqueueOrStart(jobId);
      return true;
    });
  }

  reconcileDraftReceipt(jobId: string, shopId: string, sourceIds: string[], draftIds: string[]): boolean {
    return this.withTransaction(() => {
      const job = this.getJob(jobId);
      const attempt = this.draftAttempt(jobId, shopId);
      if (!job || job.status !== 'awaiting_reconciliation' || job.pipeline[job.current_step]?.module !== 'M5a_Draft' ||
          !attempt || attempt.target_shop_id || attempt.receipt || !sourceIds.length || draftIds.length > sourceIds.length) return false;
      const expected = JSON.parse(String(attempt.source_ids)) as string[];
      const cap = Number(job.pipeline[job.current_step].params.top_n ?? 30);
      if (sourceIds.length > cap || (expected.length && (expected.length !== sourceIds.length || expected.some(id => !sourceIds.includes(id))))) return false;
      this.finishDraftLocked(jobId, shopId, { draft_ids: draftIds, draft_success_count: draftIds.length,
        draft_failed_count: sourceIds.length - draftIds.length, warnings: ['已人工核对 ERP 导入回执'] }, 'whole_shop');
      this.appendStepLog({ job_id: jobId, step_index: job.current_step, module_name: 'M5a_Draft', status: 'resumed' });
      this.enqueueOrStart(jobId);
      return true;
    });
  }

  private resolveCopyModeForJob(
    jobId: string,
    targetShopId: string | null,
    explicit?: 'matched_offers' | 'shop_top_offers' | 'whole_shop',
  ): 'matched_offers' | 'shop_top_offers' | 'whole_shop' {
    if (explicit) return explicit;
    const job = this.getJob(jobId);
    const mode = job?.pipeline.find(step => step.module === 'M5a_Draft')?.params.copy_mode;
    if (mode === 'matched_offers' || mode === 'shop_top_offers' || mode === 'whole_shop') return mode;
    return targetShopId ? 'matched_offers' : 'whole_shop';
  }

  private upsertShopSupplierHistoryLocked(
    targetShopId: string,
    supplierShopId: string,
    status: 'drafted' | 'published',
    copyMode: 'matched_offers' | 'shop_top_offers' | 'whole_shop',
    jobId: string,
    publishedAt: string | null = null,
  ): void {
    this.db.prepare(`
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
    `).run(targetShopId, supplierShopId, status, copyMode, jobId, publishedAt);
  }

  private recordDraftHistoryLocked(
    jobId: string,
    shopId: string,
    receipt: unknown,
    explicitCopyMode?: 'matched_offers' | 'shop_top_offers' | 'whole_shop',
  ): void {
    if (!receipt || typeof receipt !== 'object') return;
    const rec = receipt as { target_shop_id?: unknown; draft_ids?: unknown; items?: Array<{ status?: unknown }> };
    const hasSuccess = (Array.isArray(rec.draft_ids) && rec.draft_ids.length > 0) ||
      (Array.isArray(rec.items) && rec.items.some(i =>
        i?.status === 'draft' ||
        i?.status === 'off_shelf' ||
        i?.status === 'audit_rejected' ||
        i?.status === 'under_review' ||
        i?.status === 'unverified',
      ));
    if (!hasSuccess) return;

    const attempt = this.draftAttempt(jobId, shopId);
    const attemptTarget = typeof attempt?.target_shop_id === 'string' && attempt.target_shop_id.trim()
      ? attempt.target_shop_id.trim()
      : null;
    const receiptTarget = typeof rec.target_shop_id === 'string' && rec.target_shop_id.trim()
      ? rec.target_shop_id.trim()
      : null;
    const jobTarget = this.getJob(jobId)?.target_shop_id ?? null;
    const targetShopId = attemptTarget ?? receiptTarget ?? jobTarget;
    const copyMode = this.resolveCopyModeForJob(jobId, targetShopId, explicitCopyMode);
    if (targetShopId) {
      this.upsertShopSupplierHistoryLocked(targetShopId, shopId, 'drafted', copyMode, jobId);
    } else {
      this.db.prepare(`
        UPDATE supplier_shops
        SET publish_status = CASE WHEN publish_status = 'published' THEN 'published' ELSE 'drafted' END,
            last_job_id = ?, updated_at = datetime('now')
        WHERE shop_id = ?
      `).run(jobId, shopId);
    }
  }

  private markSupplierShopPublishedLocked(batchId: string): void {
    const batch = this.db
      .prepare('SELECT job_id, supplier_shop_id, report_json, published_at FROM publish_batches WHERE batch_id = ?')
      .get(batchId) as {
        job_id: string;
        supplier_shop_id: string;
        report_json: string | null;
        published_at: string | null;
      } | undefined;
    if (!batch) return;
    const auth = this.getPublishAuthorization(batchId);
    let reportTarget: string | null = null;
    try {
      const parsed = JSON.parse(batch.report_json ?? '{}') as { target_shop_id?: unknown };
      if (typeof parsed.target_shop_id === 'string' && parsed.target_shop_id.trim()) {
        reportTarget = parsed.target_shop_id.trim();
      }
    } catch {
      // Ignore malformed report JSON.
    }
    const job = this.getJob(batch.job_id);
    const targetShopId = auth?.target_shop_id?.trim() || reportTarget || job?.target_shop_id || null;
    const copyMode = this.resolveCopyModeForJob(batch.job_id, targetShopId);
    if (targetShopId) {
      this.upsertShopSupplierHistoryLocked(
        targetShopId,
        batch.supplier_shop_id,
        'published',
        copyMode,
        batch.job_id,
        batch.published_at ?? new Date().toISOString(),
      );
    } else {
      this.db.prepare(`
        UPDATE supplier_shops
        SET publish_status = 'published', last_published_at = datetime('now'), updated_at = datetime('now')
        WHERE shop_id = ?
      `).run(batch.supplier_shop_id);
    }
  }

  finishDraft(
    jobId: string,
    shopId: string,
    receipt: unknown,
    copyMode?: 'matched_offers' | 'shop_top_offers' | 'whole_shop',
  ): void {
    this.withTransaction(() => this.finishDraftLocked(jobId, shopId, receipt, copyMode));
  }

  private finishDraftLocked(
    jobId: string,
    shopId: string,
    receipt: unknown,
    copyMode?: 'matched_offers' | 'shop_top_offers' | 'whole_shop',
  ): void {
    this.db.prepare('UPDATE draft_attempts SET receipt=? WHERE job_id=? AND shop_id=?').run(JSON.stringify(receipt), jobId, shopId);
    this.recordDraftHistoryLocked(jobId, shopId, receipt, copyMode);
  }

  recordVerified(batchId: string, ids: string[]): void {
    this.withTransaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO verified_publications VALUES(?,?)');
      const syncItem = this.db.prepare(`
        UPDATE publish_item_results
        SET status = 'published',
            douyin_product_id = COALESCE(douyin_product_id, ?),
            failure_reason = NULL,
            retryable = 0,
            evidence_source = COALESCE(evidence_source, 'legacy_verified'),
            evidence_detail = COALESCE(evidence_detail, '已核验上架记录'),
            updated_at = datetime('now')
        WHERE batch_id = ? AND draft_id = ? AND status <> 'published'
      `);
      for (const id of ids) {
        insert.run(batchId, id);
        syncItem.run(id, batchId, id);
      }
      const batch = this.getPublishBatch(batchId);
      if (batch) this.refreshPublishReportRow(batch.job_id);
    });
  }

  verifiedIds(batchId: string): string[] {
    return this.db.prepare('SELECT draft_id FROM verified_publications WHERE batch_id=?').all(batchId).map(row => String(row.draft_id));
  }

  createPublishBatch(input: {
    batch_id: string;
    job_id: string;
    supplier_shop_id: string;
    target_top_n?: number;
    draft_success_count: number;
    draft_failed_count: number;
    report_json: Record<string, unknown>;
  }): void {
    this.withTransaction(() => {
      this.db
        .prepare(`
          INSERT INTO publish_batches (
            batch_id, job_id, supplier_shop_id, target_top_n,
            draft_success_count, draft_failed_count, report_json, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'drafted')
        `)
        .run(
          input.batch_id,
          input.job_id,
          input.supplier_shop_id,
          input.target_top_n ?? 30,
          input.draft_success_count,
          input.draft_failed_count,
          JSON.stringify(input.report_json),
        );

      const reportTarget = typeof input.report_json.target_shop_id === 'string' && input.report_json.target_shop_id.trim()
        ? input.report_json.target_shop_id.trim()
        : null;
      const targetShopId = reportTarget ?? this.getJob(input.job_id)?.target_shop_id ?? null;
      const copyMode = this.resolveCopyModeForJob(input.job_id, targetShopId);
      if (targetShopId) {
        this.upsertShopSupplierHistoryLocked(targetShopId, input.supplier_shop_id, 'drafted', copyMode, input.job_id);
      } else {
        this.db
          .prepare(`
            UPDATE supplier_shops
            SET publish_status = CASE WHEN publish_status = 'published' THEN 'published' ELSE 'drafted' END,
                last_job_id = ?, updated_at = datetime('now')
            WHERE shop_id = ?
          `)
          .run(input.job_id, input.supplier_shop_id);
      }
    });
  }

  updateDraftPublishBatch(
    batchId: string,
    input: {
      draft_success_count: number;
      draft_failed_count: number;
      report_json: Record<string, unknown>;
    },
  ): void {
    this.withTransaction(() => {
      this.db
        .prepare(`
          UPDATE publish_batches
          SET draft_success_count = ?,
              draft_failed_count = ?,
              report_json = ?,
              updated_at = datetime('now')
          WHERE batch_id = ? AND status = 'drafted' AND confirmed_at IS NULL
        `)
        .run(
          input.draft_success_count,
          input.draft_failed_count,
          JSON.stringify(input.report_json),
          batchId,
        );
    });
  }

  listJobPublishBatches(jobId: string): PublishBatchRecord[] {
    return this.db
      .prepare(`SELECT * FROM publish_batches WHERE job_id = ? ORDER BY rowid ASC`)
      .all(jobId) as unknown as PublishBatchRecord[];
  }

  getPublishBatch(batchId: string): PublishBatchRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM publish_batches WHERE batch_id = ?`)
      .get(batchId) as PublishBatchRecord | undefined;
    return row ?? null;
  }

  getBatchDraft(batch: PublishBatchRecord): { erp: 'miaoshou' | 'doudian'; draftIds: string[]; targetShopId?: string } | null {
    try {
      const { draft_ids: draftIds, erp, target_shop_id: targetShopId, items } = JSON.parse(batch.report_json ?? '{}');
      if ((erp !== 'miaoshou' && erp !== 'doudian') || !Array.isArray(draftIds) || !draftIds.length ||
          draftIds.length !== batch.draft_success_count || !draftIds.every((id) => typeof id === 'string' && id.trim()) ||
          new Set(draftIds).size !== draftIds.length) return null;
      if (targetShopId !== undefined) {
        const attempt = this.draftAttempt(batch.job_id, batch.supplier_shop_id);
        if (erp !== 'doudian' || typeof targetShopId !== 'string' || attempt?.target_shop_id !== targetShopId) return null;
        const receipt = matchedDraftResult(targetShopId, JSON.parse(String(attempt.source_ids)), items);
        if (!receipt || receipt.draft_ids.length !== draftIds.length || draftIds.some(id => !receipt.draft_ids.includes(id))) return null;
        return { erp, draftIds, targetShopId };
      }
      if (this.draftAttempt(batch.job_id, batch.supplier_shop_id)?.target_shop_id) return null;
      return { erp, draftIds };
    } catch {
      return null;
    }
  }

  updatePublishBatchStatus(
    batchId: string,
    status: PublishBatchStatus,
    extra?: { confirmed_by?: string; error_msg?: string | null },
  ): void {
    this.withTransaction(() => {
      const confirmedAt = status === 'confirmed' ? new Date().toISOString() : null;
      const publishedAt = status === 'published' ? new Date().toISOString() : null;

      this.db
        .prepare(`
          UPDATE publish_batches
          SET status = ?,
              confirmed_by = COALESCE(?, confirmed_by),
              confirmed_at = COALESCE(confirmed_at, ?),
              published_at = COALESCE(?, published_at),
              error_msg = COALESCE(?, error_msg),
              updated_at = datetime('now')
          WHERE batch_id = ?
        `)
        .run(
          status,
          extra?.confirmed_by ?? null,
          confirmedAt,
          publishedAt,
          extra?.error_msg ?? null,
          batchId,
        );

      if (status === 'published') {
        this.markSupplierShopPublishedLocked(batchId);
      }
    });
  }

  appendStepLog(input: {
    job_id: string;
    step_index: number;
    module_name: string;
    status: 'started' | 'paused_captcha' | 'resumed' | 'done' | 'failed';
    summary?: Record<string, unknown>;
    screenshot_path?: string;
  }): number {
    const result = this.db
      .prepare(`
        INSERT INTO job_step_logs (job_id, step_index, module_name, status, summary_json, screenshot_path)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.job_id,
        input.step_index,
        input.module_name,
        input.status,
        input.summary ? JSON.stringify(input.summary) : null,
        input.screenshot_path ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  currentPauseId(jobId: string, stepIndex: number): number | undefined {
    return this.currentPause(jobId, stepIndex)?.id;
  }

  currentPauseScreenshot(jobId: string, stepIndex: number, pauseId: number): string | null | undefined {
    const pause = this.currentPause(jobId, stepIndex);
    if (pause?.id === pauseId) return pause.screenshot_path;
  }

  currentPauseDetails(job: JobRecord): CaptchaPauseInfo | null {
    if (job.status !== 'paused_captcha') return null;
    const pause = this.currentPause(job.job_id, job.current_step);
    if (!pause) return null;
    let summary: Record<string, unknown> = {};
    try {
      const parsed: unknown = pause.summary_json ? JSON.parse(pause.summary_json) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) summary = parsed as Record<string, unknown>;
    } catch {
      summary = {};
    }
    const moduleName = pause.module_name as StageName;
    const hasScreenshot = typeof pause.screenshot_path === 'string' && pause.screenshot_path.length > 0;
    return {
      pause_id: pause.id,
      step_index: job.current_step,
      module: moduleName,
      device: stageDevice(moduleName),
      reason: typeof summary.reason === 'string' ? summary.reason : undefined,
      message: typeof summary.message === 'string' ? summary.message : (job.error_msg ?? undefined),
      has_screenshot: hasScreenshot,
      ...(hasScreenshot && { pause_image_path: `/api/jobs/${encodeURIComponent(job.job_id)}/pause-image/${pause.id}` }),
      created_at: pause.created_at,
    };
  }

  private currentPause(jobId: string, stepIndex: number) {
    const row = this.db.prepare(`
      SELECT id, module_name, status, summary_json, screenshot_path, created_at
      FROM job_step_logs WHERE job_id = ? AND step_index = ? ORDER BY id DESC LIMIT 1
    `).get(jobId, stepIndex) as {
      id: number;
      module_name: string;
      status: string;
      summary_json: string | null;
      screenshot_path: string | null;
      created_at: string;
    } | undefined;
    if (row?.status === 'paused_captcha') return row;
  }

  currentFailureId(job: JobRecord): number | undefined {
    if (job.status !== 'failed') return;
    const stage = this.stageAtCurrentStep(job);
    if (!stage) return;
    const row = this.db.prepare(`SELECT id, step_index, module_name, status FROM job_step_logs
      WHERE job_id=? ORDER BY id DESC LIMIT 1`).get(job.job_id);
    if (row?.status === 'failed' && row.step_index === stage.step_index && row.module_name === stage.module) return Number(row.id);
  }

  latestDiscoverySummary(jobId: string): Record<string, unknown> | undefined {
    const row = this.db.prepare(`SELECT summary_json FROM job_step_logs WHERE job_id=? AND module_name='M1_Discover'
      AND status='done' ORDER BY id DESC LIMIT 1`).get(jobId);
    return typeof row?.summary_json === 'string' ? JSON.parse(row.summary_json) : undefined;
  }

  getDiscoveryProgress(jobId: string): DiscoveryProgress | undefined {
    const row = this.db.prepare('SELECT * FROM douyin_discovery_progress WHERE job_id = ?').get(jobId);
    if (!row) return;
    const { recent_json, job_id, ...progress } = row as unknown as
      Omit<DiscoveryProgress, 'recent'> & { recent_json: string; job_id: string };
    return { ...progress, recent: JSON.parse(recent_json) };
  }

  beginDiscoveryProgress(jobId: string, minutes: number): number {
    const now = Date.now();
    return Number(this.db.prepare(`
      INSERT INTO douyin_discovery_progress(job_id, started_at_ms, deadline_ms) VALUES(?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET finished_at_ms = NULL
      RETURNING deadline_ms
    `).get(jobId, now, now + minutes * 60_000)?.deadline_ms);
  }

  recordDiscoveryEvent(jobId: string, event: DiscoveryEvent): void {
    const progress = this.getDiscoveryProgress(jobId);
    const now = Date.now();
    if (!progress || progress.finished_at_ms !== null || now >= progress.deadline_ms) return;
    const recent = [...progress.recent.slice(-7), { ...event, title: event.title?.slice(0, 120), at_ms: now }];
    this.db.prepare(`UPDATE douyin_discovery_progress SET recent_json = ?,
      rejected_count = rejected_count + ?, logo_rejected_count = logo_rejected_count + ? WHERE job_id = ?`)
      .run(JSON.stringify(recent), Number(event.kind.startsWith('rejected_')), Number(event.kind === 'rejected_logo'), jobId);
  }

  private finishDiscoveryProgress(jobId: string): void {
    this.db.prepare('UPDATE douyin_discovery_progress SET finished_at_ms = ? WHERE job_id = ? AND finished_at_ms IS NULL')
      .run(Date.now(), jobId);
  }

  discoveryTimeout(stage: StageRunRequest): StageRunResult {
    return {
      job_id: stage.job_id, step_index: stage.step_index, module: 'M1_Discover', status: 'failed',
      error_msg: DISCOVERY_TIMEOUT_MESSAGE,
      summary: { stop_reason: 'time_limit_reached', target_count: Number(stage.params.limit ?? 10),
        discovered_count: this.listJobItems(stage.job_id).length,
        logo_rejected_count: this.getDiscoveryProgress(stage.job_id)?.logo_rejected_count ?? 0 },
    };
  }

  expireWaitingDiscovery(notify: boolean): void {
    const expired = this.db.prepare(`SELECT jobs.job_id FROM jobs JOIN douyin_discovery_progress USING(job_id)
      WHERE jobs.status IN ('paused_captcha', 'queued') AND finished_at_ms IS NULL AND deadline_ms <= ?
        AND json_extract(jobs.pipeline_json, '$[' || jobs.current_step || '].module') = 'M1_Discover'`).all(Date.now());
    if (!expired.length) return;
    this.withTransaction(() => {
      for (const { job_id } of expired) {
        const job = this.getJob(String(job_id))!;
        const stage = this.stageAtCurrentStep(job)!;
        const result = this.discoveryTimeout(stage);
        this.finishDiscoveryProgress(job.job_id);
        this.appendStepLog({ job_id: job.job_id, step_index: stage.step_index, module_name: stage.module, status: 'failed',
          summary: { ...result.summary, message: result.error_msg } });
        this.updateJobStatus(job.job_id, 'failed', { error_msg: result.error_msg });
        if (notify && job.source === 'integration') this.notify(result);
      }
    });
  }

  private retryDiscoveryStep(job: JobRecord): number | undefined {
    if (job.status !== 'failed') return;
    const index = job.pipeline.findIndex(step => step.module === 'M1_Discover');
    if (index < 0 || index >= job.current_step) return;
    const summary = this.latestDiscoverySummary(job.job_id);
    if (summary?.accepted_partial === true) return;
    if (typeof summary?.target_count !== 'number' || typeof summary.discovered_count !== 'number' ||
        summary.discovered_count === 0 || summary.discovered_count >= summary.target_count) return;
    if (this.db.prepare(`SELECT 1 FROM draft_attempts WHERE job_id=? UNION ALL
        SELECT 1 FROM publish_batches WHERE job_id=? LIMIT 1`).get(job.job_id, job.job_id)) return;
    return index;
  }

  currentStage(job: JobRecord): StageRunRequest | null {
    return job.status === 'running' ? this.stageAtCurrentStep(job) : null;
  }

  private admitStageHandoff(jobId: string, previousModule: StageRunRequest['module'], publishEnabled?: boolean): void {
    const job = this.getJob(jobId)!;
    const next = this.currentStage(job);
    if (next && this.jobResourceKey(job, previousModule) !== this.jobResourceKey(job, next.module) &&
        !this.canRunStageNow({ ...job, status: 'queued' }, next, publishEnabled)) {
      this.updateJobStatus(jobId, 'queued');
    }
  }

  private stageAtCurrentStep(job: JobRecord): StageRunRequest | null {
    const step = job.pipeline[job.current_step];
    if (step && step.module !== 'M5b_Publish') return { ...step, job_id: job.job_id, step_index: job.current_step };
    if (job.current_step === job.pipeline.length && job.publish_policy !== 'draft_only' &&
        this.listJobPublishBatches(job.job_id).some(b => b.confirmed_at)) {
      return { job_id: job.job_id, step_index: job.current_step, module: 'M5b_Publish', params: {} };
    }
    return null;
  }

  requireStage(req: Pick<StageRunRequest, 'job_id' | 'step_index' | 'module'>): StageRunRequest {
    const job = this.getJob(req.job_id);
    const stage = job && this.currentStage(job);
    if (!stage || req.step_index !== stage.step_index || req.module !== stage.module) throw new Error('任务阶段已失效');
    return stage;
  }

  startStage(req: StageRunRequest): { stage: StageRunRequest; attempt: number } {
    return this.withTransaction(() => {
      const stage = this.requireStage(req);
      const device = stageDevice(stage.module);
      if (device) {
        const job = this.getJob(req.job_id)!;
        const resourceKey = this.jobResourceKey(job, stage.module);
        if (this.pausedDeviceJob(device, req.job_id, resourceKey)) {
          throw new Error('设备处于验证码暂停，等待原任务解除');
        }
        if (stage.module === 'M5a_Draft' && stage.params.copy_mode === 'shop_top_offers') {
          const sourcingKey = sourcingResourceKey();
          if (sourcingKey !== resourceKey && this.pausedDeviceJob(device, req.job_id, sourcingKey)) {
            throw new Error('设备处于验证码暂停，等待原任务解除');
          }
        }
      }
      if (req.execution_id !== undefined) {
        const execution = this.pendingExecution(req.job_id);
        if (execution?.execution_id !== req.execution_id || execution.result_json !== null || this.latestLogId(req.job_id) !== req.execution_id) {
          throw new Error('阶段执行记录已失效');
        }
        const claim = this.db.prepare("UPDATE stage_executions SET claimed_at = datetime('now') WHERE execution_id = ? AND claimed_at IS NULL")
          .run(req.execution_id);
        if (!claim.changes) throw new Error('阶段执行记录已领取');
        return { stage, attempt: req.execution_id };
      }
      const attempt = this.appendStepLog({ job_id: req.job_id, step_index: req.step_index, module_name: req.module, status: 'started' });
      return { stage, attempt };
    });
  }

  completeStage(result: StageRunResult, notify: boolean, attempt: number, publishEnabled = true): void {
    this.withTransaction(() => {
      const job = this.getJob(result.job_id);
      if (!job) throw new Error(`Job not found: ${result.job_id}`);
      const stage = this.requireStage(result);
      if (this.latestLogId(job.job_id) !== attempt) throw new Error('阶段执行记录已失效');
      const managed = this.pendingExecution(job.job_id)?.execution_id === attempt;
      if (result.module === 'M1_Discover' && result.status !== 'paused_captcha') this.finishDiscoveryProgress(result.job_id);
      if (result.module === 'M5a_Draft' && job.publish_policy) result.publish_policy = job.publish_policy;
      if (result.module === 'M5a_Draft' && job.publish_policy === 'draft_only' && result.status === 'awaiting_publish_confirm') {
        result.summary = { ...result.summary, message: result.summary.mock ? '模拟草稿阶段已完成。' : '草稿已保存，任务已完成。' };
      }
      let autoPublishAuthorized = false;
      if (!managed && result.module === 'M5a_Draft' && result.status === 'awaiting_publish_confirm') {
        if (job.publish_policy === 'draft_only') {
          result.status = 'done';
        } else if (job.publish_policy === 'auto') {
          if (result.publish_enabled === false) {
            result.error_msg = result.error_msg ?? '当前环境未开启正式上架，自动上架任务已停在草稿核验阶段，未向抖店提交。';
          } else if (result.summary.mock && this.listJobPublishBatches(job.job_id).length === 0) {
            result.status = 'done';
            result.summary = { ...result.summary, message: '模拟自动上架已完成。' };
          } else if (this.authorizeAutoPublishLocked(job.job_id)) {
            autoPublishAuthorized = true;
            result.status = 'done';
            result.summary = { ...result.summary, auto_publish_authorized: true };
          }
        }
      }
      if (result.status === 'done' && result.module === 'M5b_Publish') {
        const activeBatches = this.listJobPublishBatches(job.job_id).filter(batch => batch.status !== 'cancelled');
        const authByBatch = new Map(this.listJobPublishAuthorizations(job.job_id).map(auth => [auth.batch_id, auth]));
        const isBatchFinalized = (batch: PublishBatchRecord) => {
          const auth = authByBatch.get(batch.batch_id);
          if (!auth) return false;
          const itemRows = this.listBatchPublishItemResults(batch.batch_id);
          if (batch.status === 'published') {
            return itemRows.length === 0 || itemRows.every(isPublishItemTerminal);
          }
          if (batch.status === 'failed') {
            return itemRows.length >= auth.draft_ids.length &&
              auth.draft_ids.every(id => {
                const row = itemRows.find(item => item.draft_id === id);
                return Boolean(row && isPublishItemTerminal(row));
              });
          }
          return false;
        };
        if (!activeBatches.length || activeBatches.some(batch => !isBatchFinalized(batch))) {
          throw new Error('存在未核验的发布批次');
        }
        this.refreshPublishReportRow(job.job_id);
      }
      const pausedResourceKey = result.status === 'paused_captcha'
        ? (typeof result.summary.resource_key === 'string' && result.summary.resource_key.trim()
          ? result.summary.resource_key.trim()
          : this.jobResourceKey(job, result.module) ?? undefined)
        : undefined;
      const logId = this.appendStepLog({
        job_id: result.job_id, step_index: result.step_index, module_name: result.module,
        status: result.status === 'awaiting_publish_confirm' ? 'done' : result.status === 'awaiting_reconciliation' ? 'failed' : result.status,
        summary: {
          ...result.summary,
          ...(pausedResourceKey && { resource_key: pausedResourceKey }),
          ...(result.status === 'failed' && result.error_msg && { message: result.error_msg }),
          ...(!managed && result.draft_report && { draft_report: result.draft_report }),
        },
        screenshot_path: result.screenshot_path,
      });
      if (result.status === 'paused_captcha') {
        result.pause_id = logId;
        result.device = result.device ?? stageDevice(result.module);
      }
      if (managed) {
        this.db.prepare('UPDATE stage_executions SET result_json = ? WHERE execution_id = ?')
          .run(JSON.stringify(result), attempt);
        if (!this.advanceStageLocked(job, result, attempt, publishEnabled)) {
          throw new Error('无法提交阶段结果对应的任务流转');
        }
        return;
      }
      const nextStep = result.step_index + 1;
      if (result.status === 'paused_captcha') {
        this.updateJobStatus(result.job_id, 'paused_captcha');
      } else if (autoPublishAuthorized) {
        this.updateJobStatus(result.job_id, 'running', {
          current_step: job.pipeline.length,
          error_msg: null,
        });
      } else if (result.status === 'awaiting_publish_confirm') {
        this.updateJobStatus(result.job_id, 'awaiting_publish_confirm', {
          current_step: job.pipeline.length,
          error_msg: result.error_msg ?? null,
        });
      } else if (result.status === 'awaiting_reconciliation') {
        this.updateJobStatus(job.job_id, result.status, { error_msg: result.error_msg });
      } else if (result.status === 'failed') {
        this.updateJobStatus(result.job_id, 'failed', { error_msg: result.error_msg ?? 'Unknown stage error' });
      } else if (result.module === 'M5b_Publish') {
        this.updateJobStatus(result.job_id, 'done');
      } else {
        const emptyDiscovery = result.module === 'M1_Discover' && result.summary.discovered_count === 0;
        const done = emptyDiscovery || nextStep >= job.pipeline.length;
        this.updateJobStatus(result.job_id, done ? 'done' : 'running', { current_step: nextStep });
        if (done && !emptyDiscovery && job.fanout_config && !job.parent_job_id) {
          const fanoutMsg = this.maybeFanoutChildJobsLocked(job, result, publishEnabled);
          if (fanoutMsg) this.updateJobStatus(result.job_id, 'done', { error_msg: fanoutMsg });
        }
      }
      this.admitStageHandoff(job.job_id, stage.module, result.publish_enabled);
      if (notify && job.source === 'integration') {
        this.notify(result);
      }
    });
  }

  private pendingExecution(jobId: string) {
    return this.db.prepare(`
      SELECT e.execution_id, e.result_json FROM stage_executions e
      JOIN job_step_logs l ON l.id = e.execution_id
      WHERE l.job_id = ? AND e.transitioned_at IS NULL
      ORDER BY l.id DESC LIMIT 1
    `).get(jobId);
  }

  private executionAtStage(jobId: string, stepIndex: number, module: StageRunRequest['module']) {
    return this.db.prepare(`
      SELECT e.execution_id, e.result_json, e.claimed_at, e.transitioned_at FROM stage_executions e
      JOIN job_step_logs l ON l.id = e.execution_id
      WHERE l.job_id = ? AND l.step_index = ? AND l.module_name = ?
        AND NOT EXISTS (SELECT 1 FROM job_step_logs r WHERE r.job_id = l.job_id AND r.step_index = l.step_index
          AND r.module_name = l.module_name AND r.status = 'resumed' AND r.id > l.id)
      ORDER BY l.id DESC LIMIT 1
    `).get(jobId, stepIndex, module);
  }

  listRecoverableStages(publishEnabled: boolean): Array<Pick<StageRunRequest, 'job_id' | 'module' | 'step_index'>> {
    const active = this.db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'queued') ORDER BY created_at, rowid").all() as unknown as JobRow[];
    return active.flatMap(row => {
      const job = this.mapJobRow(row);
      const stage = this.stageAtCurrentStep(job);
      if (!stage) return [];
      const { job_id, module, step_index } = stage;
      const candidate = { job_id, module, step_index };
      const execution = this.executionAtStage(job_id, step_index, module);
      if (!publishEnabled && module === 'M5b_Publish') {
        return typeof execution?.result_json === 'string' && execution.transitioned_at === null
          ? [candidate] : [];
      }
      const canRun = this.canRunStageNow(job, stage, publishEnabled);
      if (execution) {
        if (execution.transitioned_at !== null) return [];
        if (execution.result_json !== null) return [candidate];
        return execution.claimed_at === null && canRun ? [candidate] : [];
      }
      if (!canRun) return [];
      const latest = this.db.prepare(`
        SELECT step_index, status FROM job_step_logs WHERE job_id = ? ORDER BY id DESC LIMIT 1
      `).get(job_id);
      if (latest?.step_index === step_index) {
        return latest.status === 'resumed' || latest.status === 'started' ? [candidate] : [];
      }
      if (module === 'M5b_Publish') return [candidate];
      if (step_index === 0 && !latest) return [candidate];
      if (latest?.step_index !== step_index - 1 || latest.status !== 'done') return [];
      const previousModule = job.pipeline[step_index - 1].module;
      const previous = this.executionAtStage(job_id, step_index - 1, previousModule);
      return !previous || previous.transitioned_at ? [candidate] : [];
    });
  }

  recoverStageTransition(jobId: string, stepIndex: number, module: StageName, publishEnabled: boolean): boolean {
    return this.withTransaction(() => {
      const job = this.getJob(jobId);
      const execution = this.executionAtStage(jobId, stepIndex, module);
      if (!job || execution?.transitioned_at !== null || typeof execution.result_json !== 'string') return false;
      const result = JSON.parse(execution.result_json) as StageRunResult;
      if (!this.advanceStageLocked(job, result, Number(execution.execution_id), publishEnabled)) {
        throw new Error('已保存的阶段结果与当前任务状态不符');
      }
      return true;
    });
  }

  private advanceStageLocked(job: JobRecord, result: StageRunResult, executionId: number, publishEnabled: boolean): boolean {
    const allowPublish = publishEnabled && result.publish_enabled !== false;
    const hasNext = result.step_index + 1 < job.pipeline.length;
    let action: JobTransition['action'] = result.status === 'done' && hasNext ? 'continue' : result.status;
    let reason: string | undefined;
    if (result.status === 'done' && result.module === 'M1_Discover' && result.summary.discovered_count === 0) {
      action = 'done';
      reason = '抖音选品未发现符合条件的商品。';
    } else if (result.status === 'done' && result.module === 'M4_Enrich' &&
        (!Array.isArray(result.summary.qualified_shop_ids) || !result.summary.qualified_shop_ids.length)) {
      action = 'done';
      reason = '毛利筛选后没有达标店铺。';
    } else if (result.module === 'M5a_Draft' && result.status === 'awaiting_publish_confirm') {
      if (job.publish_policy === 'draft_only') action = 'done';
      if (job.publish_policy === 'auto' && allowPublish) {
        action = result.summary.mock && this.listJobPublishBatches(job.job_id).length === 0 ? 'done' : 'continue';
      }
    }
    const transition = { step_index: result.step_index, module: result.module, execution_id: executionId, action, reason };
    if (this.commitJobTransitionLocked(job.job_id, transition, allowPublish)) return true;
    if (action === 'continue' && result.module === 'M5a_Draft' && job.publish_policy === 'auto' &&
        result.status === 'awaiting_publish_confirm') {
      return Boolean(this.commitJobTransitionLocked(job.job_id, {
        ...transition, action: 'awaiting_publish_confirm', reason: '草稿范围无法自动授权，请核对后审批。',
      }, allowPublish));
    }
    return false;
  }

  private commitJobTransitionLocked(jobId: string, transition: JobTransition, publishEnabled: boolean): JobRecord | null {
    const { action, reason } = transition;
    const previous = this.db.prepare(`
      SELECT e.transition_json FROM stage_executions e JOIN job_step_logs l ON l.id = e.execution_id
      WHERE l.id = ? AND l.job_id = ? AND l.step_index = ? AND l.module_name = ?
    `).get(transition.execution_id, jobId, transition.step_index, transition.module);
    if (typeof previous?.transition_json === 'string') {
      const saved: { action: JobTransition['action']; reason?: string; job: JobRecord } = JSON.parse(previous.transition_json);
      return saved.action === action && saved.reason === reason ? saved.job : null;
    }
    const job = this.getJob(jobId);
    const stage = job && this.currentStage(job);
    const execution = this.pendingExecution(jobId);
    if (!job || !stage || stage.step_index !== transition.step_index || stage.module !== transition.module ||
        execution?.execution_id !== transition.execution_id || typeof execution.result_json !== 'string') return null;
    const result: StageRunResult = JSON.parse(execution.result_json);
    if (result.step_index !== stage.step_index || result.module !== stage.module) return null;

    const nextStep = stage.step_index + 1;
    const hasNext = nextStep < job.pipeline.length;
    const draftOnly = stage.module === 'M5a_Draft' && job.publish_policy === 'draft_only';
    const autoPublish = stage.module === 'M5a_Draft' && job.publish_policy === 'auto';
    let currentStep = stage.step_index;
    let status: JobStatus;
    let errorMsg: string | null = null;
    if (action === 'continue') {
      const autoHandoff = autoPublish && result.status === 'awaiting_publish_confirm' && !hasNext;
      if (!((result.status === 'done' && hasNext) || autoHandoff)) return null;
      if (autoHandoff && (!publishEnabled || !this.authorizeAutoPublishLocked(jobId))) return null;
      status = 'running';
      currentStep = nextStep;
    } else if (action === 'done') {
      const mockAutoEmpty =
        autoPublish &&
        result.status === 'awaiting_publish_confirm' &&
        Boolean(result.summary.mock) &&
        this.listJobPublishBatches(jobId).length === 0 &&
        publishEnabled;
      if (result.status !== 'done' && !(draftOnly && result.status === 'awaiting_publish_confirm') && !mockAutoEmpty) {
        return null;
      }
      if (hasNext && !reason) return null;
      status = 'done';
      if (stage.module !== 'M5b_Publish') currentStep = nextStep;
      errorMsg = reason ?? null;
    } else {
      if (result.status !== action ||
          (action === 'awaiting_publish_confirm' &&
           ((stage.module !== 'M5a_Draft' && stage.module !== 'M5b_Publish') || draftOnly))) {
        return null;
      }
      status = action;
      if (action === 'awaiting_publish_confirm') currentStep = job.pipeline.length;
      errorMsg =
        result.error_msg ??
        (action === 'awaiting_publish_confirm' ? reason : undefined) ??
        (action === 'awaiting_publish_confirm' && autoPublish && !publishEnabled
          ? '当前环境未开启正式上架，自动上架任务已停在草稿核验阶段，未向抖店提交。'
          : action === 'failed'
            ? 'Unknown stage error'
            : null);
    }

    this.updateJobStatus(jobId, status, { current_step: currentStep, error_msg: errorMsg });
    if (status === 'done' && job.fanout_config && !job.parent_job_id && !reason) {
      const fanoutMsg = this.maybeFanoutChildJobsLocked(job, result, publishEnabled);
      if (fanoutMsg) {
        this.updateJobStatus(jobId, 'done', { error_msg: fanoutMsg });
      }
    }
    if (action === 'continue') this.admitStageHandoff(jobId, stage.module, publishEnabled);
    const committed = this.getJob(jobId)!;
    this.db.prepare("UPDATE stage_executions SET transitioned_at = datetime('now'), transition_json = ? WHERE execution_id = ?")
      .run(JSON.stringify({ action, reason, job: committed }), transition.execution_id);
    return committed;
  }

  private maybeFanoutChildJobsLocked(
    parentJob: JobRecord,
    result: StageRunResult,
    publishEnabled: boolean,
  ): string | null {
    if (result.module === 'M1_Discover' && result.summary.discovered_count === 0) return null;
    const items = this.listJobItems(parentJob.job_id);
    const hasSourcing = parentJob.pipeline.some(step => step.module === 'M3_Sourcing');
    const eligible = items.length > 0
      ? !hasSourcing || items.some(item => item.sourcing_status === 'matched')
      : Boolean(result.summary.mock);
    if (!eligible) {
      return '选品或寻源后没有可用商品，未创建分店铺货任务。';
    }
    this.fanoutChildJobsLocked(parentJob, items, publishEnabled);
    return null;
  }

  private fanoutChildJobsLocked(
    parentJob: JobRecord,
    items: CandidateItemRecord[],
    publishEnabled: boolean,
  ): void {
    const fanout = parentJob.fanout_config;
    if (!fanout || this.listChildJobs(parentJob.job_id).length > 0) return;
    const downstream = normalizeChildPipeline(fanout.downstream_pipeline);

    const insertJob = this.db.prepare(`
      INSERT INTO jobs (
        job_id, source, owner_id, raw_prompt, pipeline_json, publish_policy,
        parent_job_id, target_shop_id, fanout_config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    const insertItem = this.db.prepare(`
      INSERT INTO candidate_items (
        item_id, job_id, source_item_id, douyin_item_id, douyin_title, douyin_price, douyin_sales,
        image_path, douyin_detail_screenshot_path, pdd_raw_prices_json, pdd_floor_price,
        supplier_shop_id, sourcing_candidates_json, source_1688_offer_id, source_1688_price,
        sourcing_status, estimated_margin, filter_decision, error_msg
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL)
    `);

    for (const targetShopId of fanout.target_shop_ids) {
      const childJobId = `job_${randomUUID()}`;
      const childPipeline = downstream.map(step => step.module === 'M5a_Draft'
        ? { module: step.module, params: { ...step.params, target_shop_id: targetShopId } }
        : { module: step.module, params: { ...step.params } });
      insertJob.run(
        childJobId,
        parentJob.source,
        parentJob.owner_id,
        parentJob.raw_prompt,
        JSON.stringify(childPipeline),
        fanout.publish_policy,
        parentJob.job_id,
        targetShopId,
      );
      items.forEach((item, index) => {
        insertItem.run(
          `${childJobId}_item_${index + 1}`,
          childJobId,
          item.item_id,
          item.douyin_item_id ?? null,
          item.douyin_title,
          item.douyin_price,
          item.douyin_sales,
          item.image_path,
          item.douyin_detail_screenshot_path ?? null,
          item.pdd_raw_prices_json ?? null,
          item.pdd_floor_price ?? null,
          item.supplier_shop_id ?? null,
          item.sourcing_candidates_json ?? null,
          item.source_1688_offer_id ?? null,
          item.source_1688_price ?? null,
          item.sourcing_status,
        );
      });
      this.enqueueOrStart(childJobId, publishEnabled);
    }
  }

  private notify(notification: WorkerNotification): void {
    this.db.prepare('INSERT INTO worker_notifications(payload_json) VALUES(?)').run(JSON.stringify(notification));
  }

  nextStageResult(afterId = 0): { id: number; result: WorkerNotification } | null {
    const row = this.db.prepare('SELECT * FROM worker_notifications WHERE id > ? ORDER BY id LIMIT 1')
      .get(afterId) as { id: number; payload_json: string } | undefined;
    return row ? { id: row.id, result: JSON.parse(row.payload_json) as WorkerNotification } : null;
  }

  acknowledgeStageResult(id: number): void {
    this.db.prepare('DELETE FROM worker_notifications WHERE id = ?').run(id);
  }

  reserveStage(
    { job_id, module, step_index }: Pick<StageRunRequest, 'job_id' | 'module' | 'step_index'>,
    publishEnabled = true,
  ): StageDispatch {
    return this.withTransaction(() => {
      const job = this.getJob(job_id);
      if (!job) throw new Error(`Job not found: ${job_id}`);
      if (job.status === 'cancelled') throw new Error('任务已取消，无法执行阶段');
      const stage = this.stageAtCurrentStep(job);
      if (!stage || stage.module !== module || stage.step_index !== step_index ||
          (job.status !== 'running' && job.status !== 'queued')) {
        throw new Error('任务阶段已失效');
      }
      if (module === 'M5b_Publish' && !publishEnabled) throw new Error('当前环境未开启正式上架');
      const current = this.executionAtStage(job_id, step_index, module);
      if (typeof current?.result_json === 'string') {
        return { ...stage, execution_id: Number(current.execution_id), saved_result: JSON.parse(current.result_json) as StageRunResult };
      }
      const device = stageDevice(module);
      if (device && !this.canRunStageNow(job, stage, publishEnabled)) {
        if (!current) this.updateJobStatus(job_id, 'queued');
        return { ...stage, blocked_by_device: device };
      }
      if (current) {
        if (job.status === 'queued' && current.claimed_at === null) this.updateJobStatus(job_id, 'running', { error_msg: null });
        return { ...stage, execution_id: Number(current.execution_id), claimed: current.claimed_at !== null };
      }
      if (this.pendingExecution(job_id)) throw new Error('任务已有阶段等待执行或流转');
      this.updateJobStatus(job_id, 'running', { error_msg: null });
      const executionId = this.appendStepLog({ job_id, step_index, module_name: module, status: 'started' });
      this.db.prepare('INSERT INTO stage_executions (execution_id) VALUES (?)').run(executionId);
      return { ...stage, execution_id: executionId };
    });
  }

  private mapJobRow(row: JobRow): JobRecord {
    const pipeline = JSON.parse(row.pipeline_json) as PipelineStep[];
    const fanoutConfig = row.fanout_config_json ? JSON.parse(row.fanout_config_json) as FanoutConfig : null;
    return {
      job_id: row.job_id,
      source: row.source,
      owner_id: row.owner_id,
      raw_prompt: row.raw_prompt,
      pipeline,
      publish_policy: row.publish_policy ?? (fanoutConfig ? null : resolvePublishPolicy(pipeline)),
      parent_job_id: row.parent_job_id ?? null,
      target_shop_id: row.target_shop_id ?? null,
      fanout_config: fanoutConfig,
      current_step: row.current_step,
      status: row.status,
      ...(row.status === 'awaiting_reconciliation' && pipeline[row.current_step]?.module === 'M5a_Draft' &&
        this.listPendingDraftAttempts(row.job_id).length && pipeline[row.current_step]?.params.erp === 'doudian' &&
        ['matched_offers', 'shop_top_offers'].includes(String(pipeline[row.current_step]?.params.copy_mode)) &&
        { copy_monitoring: Boolean(this.copyMonitor(row.job_id)?.next) }),
      error_msg: row.error_msg,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }
}
