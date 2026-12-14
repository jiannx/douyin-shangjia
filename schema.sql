-- SQLite Schema for douyin-shangjia
-- 运行时必须开启 WAL 模式与忙等待超时：
-- PRAGMA journal_mode = WAL;
-- PRAGMA busy_timeout = 5000;
-- PRAGMA foreign_keys = ON;

-- 任务主表（Job）与真机串行排队状态
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'dashboard' CHECK (source IN ('dashboard', 'integration')),
  owner_id TEXT NOT NULL,
  raw_prompt TEXT NOT NULL,
  pipeline_json TEXT NOT NULL,           -- 声明式 Stage 数组 JSON
  current_step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_confirm'
    CHECK (status IN ('pending_confirm', 'queued', 'running', 'paused_captcha', 'awaiting_publish_confirm', 'awaiting_reconciliation', 'done', 'failed', 'cancelled')),
  error_msg TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  publish_policy TEXT CHECK (publish_policy IN ('draft_only', 'manual_review', 'auto')),
  parent_job_id TEXT REFERENCES jobs(job_id) ON DELETE CASCADE,
  target_shop_id TEXT,
  fanout_config_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs (status, created_at);

-- 3. 1688 源头店铺表（SupplierShop，支持全局历史去重）
CREATE TABLE IF NOT EXISTS supplier_shops (
  shop_id TEXT PRIMARY KEY,              -- 从 1688 店铺链接提取的唯一标识
  shop_name TEXT,
  shop_url TEXT NOT NULL UNIQUE,
  supports_dropshipping INTEGER NOT NULL DEFAULT 1, -- 是否支持一件代发 (1=是, 0=否)
  repeat_buyer_rate REAL,                -- 回头率（0.0 - 1.0）
  rating_score REAL,                     -- 综合评分
  publish_status TEXT NOT NULL DEFAULT 'discovered'
    CHECK (publish_status IN ('discovered', 'drafted', 'published', 'skipped', 'failed')),
  last_job_id TEXT REFERENCES jobs(job_id),
  last_published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_supplier_shops_status ON supplier_shops (publish_status);

-- 4. 抖音候选商品与比价明细表（CandidateItem）
CREATE TABLE IF NOT EXISTS candidate_items (
  item_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  source_item_id TEXT,
  douyin_item_id TEXT,
  douyin_title TEXT NOT NULL,
  douyin_price REAL NOT NULL,
  douyin_sales INTEGER NOT NULL,         -- 详情页核验后的已售销量
  image_path TEXT NOT NULL,              -- 本地保存的首张高清主图路径
  douyin_detail_screenshot_path TEXT,    -- 核对售价和销量时的手机全屏截图
  pdd_raw_prices_json TEXT,              -- 拼多多以图搜款原始价格列表 JSON（便于审计与单测复现）
  pdd_floor_price REAL,                  -- 剔除异常低价后的有效底价（FloorPrice）
  supplier_shop_id TEXT REFERENCES supplier_shops(shop_id),
  sourcing_candidates_json TEXT,
  source_1688_offer_id TEXT,
  source_1688_price REAL,
  sourcing_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (sourcing_status IN ('pending', 'matched', 'no_supplier', 'failed')),
  estimated_margin REAL,                 -- 预估毛利率
  filter_decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (filter_decision IN ('pending', 'qualified', 'rejected_margin', 'rejected_duplicate_shop', 'failed')),
  error_msg TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_candidate_items_job ON candidate_items (job_id, filter_decision);

-- 5. 阶段执行日志表（便于排错、耗时统计与断点审计）
CREATE TABLE IF NOT EXISTS job_step_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  module_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'paused_captcha', 'resumed', 'done', 'failed')),
  summary_json TEXT,
  screenshot_path TEXT,                  -- 验证码或异常时的现场截图路径
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_job_step_logs_job ON job_step_logs (job_id, step_index);

-- 持久化阶段执行记录、结果和任务流转。
CREATE TABLE IF NOT EXISTS stage_executions (
  execution_id INTEGER PRIMARY KEY REFERENCES job_step_logs(id) ON DELETE CASCADE,
  claimed_at TEXT,
  result_json TEXT,
  transitioned_at TEXT,
  transition_json TEXT
);

-- 6. 铺货批次表（PublishBatch，支撑 M5a 进草稿出报告 -> M5b 确认后异步正式上架）
CREATE TABLE IF NOT EXISTS publish_batches (
  batch_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  supplier_shop_id TEXT NOT NULL REFERENCES supplier_shops(shop_id),
  target_top_n INTEGER NOT NULL DEFAULT 30,
  draft_success_count INTEGER NOT NULL DEFAULT 0,
  draft_failed_count INTEGER NOT NULL DEFAULT 0,
  report_json TEXT,                      -- 草稿汇总报告 JSON（价格带、平均毛利、异常项）
  status TEXT NOT NULL DEFAULT 'drafted'
    CHECK (status IN ('drafted', 'confirmed', 'publishing', 'published', 'cancelled', 'failed')),
  confirmed_by TEXT,                     -- 飞书点击“确认上架”的操作人 open_id
  confirmed_at TEXT,
  published_at TEXT,
  error_msg TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_publish_batches_job ON publish_batches (job_id, status);

-- A durable receipt prevents another import while an ERP mutation has an unknown outcome.
CREATE TABLE IF NOT EXISTS draft_attempts (
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  shop_id TEXT NOT NULL REFERENCES supplier_shops(shop_id),
  target_shop_id TEXT,
  source_ids TEXT NOT NULL,
  receipt TEXT,
  PRIMARY KEY (job_id, shop_id)
);

CREATE TABLE IF NOT EXISTS copy_monitors (
  job_id TEXT PRIMARY KEY REFERENCES jobs(job_id) ON DELETE CASCADE,
  started_ms INTEGER NOT NULL,
  deadline_ms INTEGER NOT NULL,
  checked_ms INTEGER,
  next_ms INTEGER,
  baseline_json TEXT NOT NULL,
  items_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS douyin_discovery_progress (
  job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
  started_at_ms INTEGER NOT NULL,
  deadline_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  logo_rejected_count INTEGER NOT NULL DEFAULT 0,
  recent_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS verified_publications (
  batch_id TEXT NOT NULL REFERENCES publish_batches(batch_id),
  draft_id TEXT NOT NULL,
  PRIMARY KEY (batch_id, draft_id)
);

-- 7. 上架授权范围表（PublishAuthorization，绑定目标店铺、铺货批次与具体草稿商品 ID）
CREATE TABLE IF NOT EXISTS publish_authorizations (
  batch_id TEXT PRIMARY KEY REFERENCES publish_batches(batch_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  target_shop_id TEXT,
  draft_ids_json TEXT NOT NULL,
  snapshot_draft_ids_json TEXT NOT NULL,
  authorized_by TEXT NOT NULL,
  authorization_source TEXT NOT NULL DEFAULT 'manual'
    CHECK (authorization_source IN ('manual', 'auto')),
  authorized_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_publish_authorizations_job ON publish_authorizations (job_id);

-- 8. 正式上架提交前检查点表（点击上架前持久化，用于重启后先核验再决策）
CREATE TABLE IF NOT EXISTS publish_checkpoints (
  batch_id TEXT PRIMARY KEY REFERENCES publish_batches(batch_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  target_shop_id TEXT,
  draft_ids_json TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_publish_checkpoints_job ON publish_checkpoints (job_id);

-- 9. 正式上架逐件核验与对账结果表（覆盖授权范围内全部商品）
CREATE TABLE IF NOT EXISTS publish_item_results (
  batch_id TEXT NOT NULL REFERENCES publish_batches(batch_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL,
  target_shop_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'submitted', 'published', 'failed', 'unverified')),
  douyin_product_id TEXT,
  failure_reason TEXT,
  retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
  evidence_source TEXT,
  evidence_detail TEXT,
  reconciled_by TEXT,
  reconciled_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (batch_id, draft_id)
);

CREATE INDEX IF NOT EXISTS idx_publish_item_results_job ON publish_item_results (job_id, batch_id);

-- 10. 正式上架结果报表快照表（支持过程结果与最终定稿持久查询）
CREATE TABLE IF NOT EXISTS publish_reports (
  job_id TEXT PRIMARY KEY REFERENCES jobs(job_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'finalized')),
  report_json TEXT NOT NULL,
  finalized_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS worker_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload_json TEXT NOT NULL
);

-- 11. 外部 Webhook 幂等去重记录（按经验证的调用方 + event_id 作用域防重与冲突检测）
CREATE TABLE IF NOT EXISTS webhook_requests (
  caller_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  request_fingerprint TEXT NOT NULL,
  publish_policy TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (caller_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_requests_job ON webhook_requests (job_id);

-- 12. 目标店铺维度的供货店铺历史去重表（替代全局 supplier_shops.publish_status 拦截）
CREATE TABLE IF NOT EXISTS shop_supplier_history (
  target_shop_id TEXT NOT NULL,
  supplier_shop_id TEXT NOT NULL REFERENCES supplier_shops(shop_id),
  publish_status TEXT NOT NULL DEFAULT 'drafted'
    CHECK (publish_status IN ('drafted', 'published')),
  last_copy_mode TEXT NOT NULL DEFAULT 'shop_top_offers'
    CHECK (last_copy_mode IN ('matched_offers', 'shop_top_offers', 'whole_shop')),
  last_job_id TEXT REFERENCES jobs(job_id),
  last_published_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (target_shop_id, supplier_shop_id)
);

CREATE INDEX IF NOT EXISTS idx_shop_supplier_history_supplier ON shop_supplier_history (supplier_shop_id);
