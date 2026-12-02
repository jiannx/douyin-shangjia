export const DEFAULT_DISCOVERY_MINUTES = 10;
export const MAX_DISCOVERY_MINUTES = 1440;
export const DISCOVERY_TIMEOUT_MESSAGE = '抖音选品超时';

export interface DiscoveryEvent {
  kind: 'searching' | 'checking' | 'turning_page' | 'search_retry' | 'rate_limit_wait' |
    'accepted' | 'rejected_logo' | 'rejected_price' | 'rejected_sales' | 'rejected_duplicate' | 'unavailable_detail';
  title?: string;
}

export interface DiscoveryProgress {
  started_at_ms: number;
  deadline_ms: number;
  finished_at_ms: number | null;
  recent: Array<DiscoveryEvent & { at_ms: number }>;
  rejected_count: number;
  logo_rejected_count: number;
}

export function describeDouyinDiscovery(summary: Record<string, unknown> | undefined): string | undefined {
  if (typeof summary?.target_count !== 'number' || typeof summary.discovered_count !== 'number') return;
  const reasons = new Map<string, string>([
    ['no_results', '抖音商品页没有搜索结果'], ['no_qualified_items', '筛选后没有合格商品'],
    ['search_exhausted', '已到商品结果末尾'], ['search_limit', '达到翻页或详情打开次数上限'],
    ['budget_exhausted', typeof summary.detail === 'string' ? summary.detail : '达到搜索预算上限'],
    ['time_limit_reached', '抖音选品超时'],
    ['search_interrupted', typeof summary.detail === 'string' ? `搜索中断。${summary.detail}` : '搜索中断'],
    ['rate_limited', '视觉模型 API 限流（429），请在配额恢复后继续'],
    ['model_payment_required', '视觉模型 API 计费异常（402），请检查模型项目的计费状态后继续'],
  ]);
  const reason = summary.stop_reason === 'model_payment_required' && typeof summary.detail === 'string' ? summary.detail
    : typeof summary.stop_reason === 'string' ? reasons.get(summary.stop_reason) : undefined;
  const count = `抖音选品目标 ${summary.target_count} 款，实际取得 ${summary.discovered_count} 款。`;
  const zero = summary.discovered_count === 0 && ['no_results', 'no_qualified_items'].includes(String(summary.stop_reason))
    ? '本次在选品阶段结束。' : '';
  return `${count}${reason ? (reason.endsWith('。') ? reason : `${reason}。`) : ''}${zero}`;
}
