export function discoveryMetrics() {
  return {
    capture_count: 0, capture_ms: 0, ocr_calls: 0, ocr_ms: 0,
    vlm_calls: 0, vlm_ms: 0, vlm_prompt_tokens: 0, vlm_completion_tokens: 0,
    detail_opens: 0, scrolls: 0, id_resolve_ms: 0,
    connect_ms: 0, first_search_ms: 0, native_tab_taps: 0, detail_read_ms: 0, prefetch_wait_ms: 0,
    rejected_sales_count: 0, rejected_duplicate_count: 0, rejected_price_count: 0,
    unavailable_detail_count: 0,
  };
}

export interface NavigationAttempt {
  screens: string[];
  gallery_fast_reads?: number;
  gallery: { candidates: number; differences: number[]; matched: boolean }[];
  fallback?: 'unreadable_screen' | 'no_thumbnails' | 'thumbnail_mismatch' | 'step_limit';
}

export function priceItemMetrics(itemId: string) {
  return {
    item_id: itemId, session_ms: 0, push_ms: 0, local_nav_ms: 0, vision_nav_ms: 0,
    result_ms: 0, extract_ms: 0, link_ms: 0, evidence_ms: 0, cleanup_ms: 0, total_ms: 0,
    link_reads: { unchanged: 0, tree: 0, detail: 0 },
    attempts: [] as NavigationAttempt[],
  };
}

export function priceCheckMetrics() {
  return {
    local_nav_count: 0, vision_nav_count: 0, ui_tree_extract_count: 0,
    ocr_extract_count: 0, vision_extract_count: 0, link_ms: 0, pdd_restarts: 0,
    price_items: [] as ReturnType<typeof priceItemMetrics>[],
  };
}

export function sourcingMetrics() {
  return { offers_checked: 0, search_ms: 0, detail_ms: 0,
    cache_hits: 0, throttle_events: 0, prefetched_count: 0, tail_count: 0,
    list_offers_parsed: 0, detail_fallback_count: 0,
    batch_uploads: 0, visual_dedup_hits: 0, subject_switch_recoveries: 0 };
}

export type DiscoveryMetrics = ReturnType<typeof discoveryMetrics>;
export type PriceCheckMetrics = ReturnType<typeof priceCheckMetrics>;
export type SourcingMetrics = ReturnType<typeof sourcingMetrics>;

export interface ErpBatchTiming {
  operation: 'copy' | 'publish' | 'verify';
  target_shop_id: string | null;
  shop_count: number;
  item_count: number;
  before_submit_ms?: number;
  after_submit_ms?: number;
  total_ms: number;
}

export async function measureErpBatch<Result>(
  timings: ErpBatchTiming[],
  batch: Omit<ErpBatchTiming, 'total_ms'>,
  run: (checkpoint: () => void) => Promise<Result>,
): Promise<Result> {
  const start = performance.now();
  let checkpointTime: number | undefined;
  try {
    return await run(() => { checkpointTime = performance.now(); });
  } finally {
    const end = performance.now();
    timings.push({
      ...batch, total_ms: Math.round(end - start),
      ...(checkpointTime !== undefined && {
        before_submit_ms: Math.round(checkpointTime - start), after_submit_ms: Math.round(end - checkpointTime),
      }),
    });
  }
}
