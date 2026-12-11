export function discoveryMetrics() {
  return {
    capture_count: 0, capture_ms: 0, ocr_calls: 0, ocr_ms: 0,
    vlm_calls: 0, vlm_ms: 0, vlm_prompt_tokens: 0, vlm_completion_tokens: 0,
    detail_opens: 0, scrolls: 0, id_resolve_ms: 0,
    rejected_sales_count: 0, rejected_duplicate_count: 0, rejected_price_count: 0,
    unavailable_detail_count: 0,
  };
}

export function priceCheckMetrics() {
  return {
    local_nav_count: 0, vision_nav_count: 0, ui_tree_extract_count: 0,
    ocr_extract_count: 0, vision_extract_count: 0, link_ms: 0, pdd_restarts: 0,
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
