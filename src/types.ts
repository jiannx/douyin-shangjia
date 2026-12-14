import type { OfferCopyActualLocation, OfferCopyStatus } from './domain/offer-copy.js';
import type { PublishPolicy } from './domain/publish-policy.js';
import type { StageDevice } from './domain/stage-device.js';
export type { BatchId, DraftId, JobId, OfferId, SupplierShopId } from './domain/ids.js';
export type { StageDevice } from './domain/stage-device.js';
export type {
  PublishAuthorizationRecord,
  PublishAuthorizationSource,
  PublishScopeGrant,
  ScopeDrift,
} from './domain/publish-authorization.js';
export type {
  NormalizedPublishItemOutcome,
  PublishBatchExecutionResult,
  PublishCheckpointRecord,
  PublishItemEvidenceSource,
  PublishItemReceipt,
  PublishItemRecord,
  PublishItemStatus,
  PublishReconciliationDecision,
  PublishReport,
  PublishReportBatchSummary,
  PublishReportCounts,
  PublishReportItem,
  PublishReportShopSummary,
  VerifyPublishedResult,
} from './domain/publish-verification.js';

export type StageName =
  | 'M1_Discover'
  | 'M2_PriceCheck'
  | 'M3_Sourcing'
  | 'M4_Enrich'
  | 'M5a_Draft'
  | 'M5b_Publish';

export const pipelineModules = ['M1_Discover', 'M2_PriceCheck', 'M3_Sourcing', 'M4_Enrich', 'M5a_Draft'] as const;

export type JobStatus =
  | 'pending_confirm'
  | 'queued'
  | 'running'
  | 'paused_captcha'
  | 'awaiting_reconciliation'
  | 'awaiting_publish_confirm'
  | 'done'
  | 'failed'
  | 'cancelled';

export type PublishBatchStatus =
  | 'drafted'
  | 'confirmed'
  | 'publishing'
  | 'published'
  | 'cancelled'
  | 'failed';

export type ItemFilterDecision =
  | 'pending'
  | 'qualified'
  | 'rejected_margin'
  | 'rejected_duplicate_shop'
  | 'failed';

export interface PipelineStep {
  module: StageName;
  params: Record<string, unknown>;
}

export interface FanoutConfig {
  target_shop_ids: string[];
  downstream_pipeline: PipelineStep[];
  publish_policy: PublishPolicy;
}

export interface JobRecord {
  copy_monitoring?: boolean;
  job_id: string;
  source: 'dashboard' | 'integration';
  owner_id: string;
  raw_prompt: string;
  pipeline: PipelineStep[];
  publish_policy: PublishPolicy | null;
  parent_job_id: string | null;
  target_shop_id: string | null;
  fanout_config: FanoutConfig | null;
  current_step: number;
  status: JobStatus;
  error_msg: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateJobInput {
  job_id: string;
  source?: JobRecord['source'];
  owner_id: string;
  raw_prompt: string;
  pipeline: PipelineStep[];
  publish_policy?: PublishPolicy | null;
  parent_job_id?: string | null;
  target_shop_id?: string | null;
  fanout_config?: FanoutConfig | null;
}

export type SourcingStatus = 'pending' | 'matched' | 'no_supplier' | 'failed';

export interface CandidateItemRecord {
  item_id: string;
  job_id: string;
  source_item_id: string | null;
  douyin_item_id: string | null;
  douyin_title: string;
  douyin_price: number;
  douyin_sales: number;
  image_path: string;
  douyin_detail_screenshot_path: string | null;
  pdd_raw_prices_json: string | null;
  pdd_floor_price: number | null;
  supplier_shop_id: string | null;
  sourcing_candidates_json: string | null;
  source_1688_offer_id: string | null;
  source_1688_price: number | null;
  sourcing_status: SourcingStatus;
  estimated_margin: number | null;
  filter_decision: ItemFilterDecision;
  error_msg: string | null;
  created_at: string;
  updated_at: string;
}

export interface InsertCandidateItemInput {
  item_id: string;
  job_id: string;
  source_item_id?: string | null;
  douyin_item_id?: string | null;
  douyin_title: string;
  douyin_price: number;
  douyin_sales: number;
  image_path: string;
  douyin_detail_screenshot_path?: string;
}

export interface SupplierShopInput {
  shop_id: string;
  shop_name?: string | null;
  shop_url: string;
  supports_dropshipping?: boolean;
  repeat_buyer_rate?: number | null;
  rating_score?: number | null;
  last_job_id?: string | null;
}

export interface SupplierShopRecord {
  shop_id: string;
  shop_name: string | null;
  shop_url: string;
  supports_dropshipping: number;
  repeat_buyer_rate: number | null;
  rating_score: number | null;
  publish_status: 'discovered' | 'drafted' | 'published' | 'skipped' | 'failed';
  last_job_id: string | null;
  last_published_at: string | null;
}

export interface PublishBatchRecord {
  batch_id: string;
  job_id: string;
  supplier_shop_id: string;
  target_top_n: number;
  draft_success_count: number;
  draft_failed_count: number;
  report_json: string | null;
  status: PublishBatchStatus;
  confirmed_by: string | null;
  confirmed_at: string | null;
  published_at: string | null;
  error_msg: string | null;
}

export interface DraftReportCopyItem {
  source_id: string;
  shop_id: string;
  shop_name: string | null;
  status: OfferCopyStatus;
  product_id?: string;
  detail?: string;
  actual_location?: OfferCopyActualLocation;
}

export interface DraftReport {
  job_id: string;
  batch_ids: string[];
  shop_count: number;
  shop_names: string[];
  draft_success_count: number;
  draft_failed_count: number;
  price_range: string;
  avg_margin_pct: number;
  warnings: string[];
  copy_off_shelf_count?: number;
  copy_audit_rejected_count?: number;
  copy_under_review_count?: number;
  copy_unverified_count?: number;
  copy_failed_count?: number;
  copy_items?: DraftReportCopyItem[];
}

export interface StageRunRequest {
  job_id: string;
  step_index: number;
  module: StageName;
  params: Record<string, unknown>;
  execution_id?: number;
}

export interface CaptchaPauseInfo {
  pause_id: number;
  step_index: number;
  module: StageName;
  device: StageDevice | null;
  reason?: string;
  message?: string;
  has_screenshot: boolean;
  pause_image_path?: string;
  created_at: string;
}

export interface StageRunResult {
  job_id: string;
  step_index: number;
  module: StageName;
  status: 'done' | 'awaiting_reconciliation' | 'paused_captcha' | 'awaiting_publish_confirm' | 'failed';
  summary: Record<string, unknown>;
  screenshot_path?: string;
  pause_id?: number;
  device?: StageDevice | null;
  draft_report?: DraftReport;
  publish_policy?: PublishPolicy;
  publish_enabled?: boolean;
  error_msg?: string;
}

export interface JobTransition {
  step_index: number;
  module: StageName;
  execution_id: number;
  action: StageRunResult['status'] | 'continue';
  reason?: string;
}

export interface ActionNotice {
  job_id: string;
  status: 'job_action';
  job_status: JobStatus;
  step_index: number;
  line: string;
}

export type WorkerNotification = StageRunResult | ActionNotice;

export interface JobActionArgs {
  batch_ids?: unknown;
  step_index?: unknown;
  pause_id?: unknown;
  review_id?: unknown;
  extra_minutes?: unknown;
}
