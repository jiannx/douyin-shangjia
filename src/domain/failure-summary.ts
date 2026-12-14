import { is1688OfferId } from './sourcing-1688.js';

export type FailureStageKind = 'copy_failed' | 'audit_rejected' | 'publish_failed';

export interface FailureSummaryEntry {
  sourceId?: string;
  productId?: string;
  shopId: string;
  shopName?: string | null;
  shopUrl?: string | null;
  stage: FailureStageKind;
  detail?: string | null;
  itemTitle?: string | null;
  targetShopLabel?: string | null;
}

export interface FailureSummaryItem {
  sourceId?: string;
  productId?: string;
  offerUrl?: string;
  stage: FailureStageKind;
  category: string;
  cleanDetail: string;
  actionHint: string;
  itemTitle?: string;
  targetShopLabel?: string;
}

export interface IssueCountSummary {
  category: string;
  count: number;
}

export interface SupplierFailureGroup {
  shopId: string;
  shopName: string;
  shopUrl?: string;
  issueCounts: IssueCountSummary[];
  items: FailureSummaryItem[];
  copyText: string;
}

export interface SupplierFailureSummary {
  totalFailed: number;
  issueCounts: IssueCountSummary[];
  shops: SupplierFailureGroup[];
  fullCopyText: string;
}

function defaultDetailForStage(stage: FailureStageKind): string {
  if (stage === 'audit_rejected') return '平台审核驳回';
  if (stage === 'publish_failed') return '正式上架失败';
  return '复制失败';
}

export function classifyFailureIssue(
  rawDetail: string | null | undefined,
  stage: FailureStageKind,
): { category: string; cleanDetail: string; actionHint: string } {
  const collapsed = (rawDetail ?? '').replace(/\s+/g, ' ').trim();
  const strippedCode = collapsed.replace(/^\d{5,}\s*[:：]\s*/, '');
  const cleaned = strippedCode
    .replace(/[。，,；;]?\s*(?:可前往【搬家配置[^】]*】[^。；;\n]*|请\[编辑重试\][^。；;\n]*)[。；;]?$/g, '')
    .trim();
  const cleanDetail = cleaned || defaultDetailForStage(stage);

  const attrField =
    cleanDetail.match(/商品属性\[([^\]]+)\]必填/)?.[1]?.trim() ||
    cleanDetail.match(/(?:缺少|未填写|未提供)\s*([^\s，。；,]+)/)?.[1]?.trim() ||
    cleanDetail.match(/请上传\s*([^\s，。；,]+)/)?.[1]?.trim();
  if (attrField) {
    return {
      category: `缺少${attrField}`,
      cleanDetail,
      actionHint: `请补充提供「${attrField}」`,
    };
  }
  if (/尺码表|臀围|胸围|腰围|衣长|肩宽|袖长|裤长|码数/.test(cleanDetail)) {
    return {
      category: '尺码表参数异常',
      cleanDetail,
      actionHint: '请核对并修正商品尺码表数据',
    };
  }
  if (/资质|品牌授权|类目|商标|3C|质检|检测报告/i.test(cleanDetail)) {
    return {
      category: '资质或类目不符',
      cleanDetail,
      actionHint: '请核对并提供对应资质或授权材料',
    };
  }
  if (/主图|白底图|详情图|图片|SKU图|颜色图/i.test(cleanDetail)) {
    return {
      category: '图片资料不合规或缺失',
      cleanDetail,
      actionHint: '请补充或调整合规商品图片',
    };
  }
  if (/必填项|属性|参数/.test(cleanDetail)) {
    return {
      category: '商品必填属性缺失',
      cleanDetail,
      actionHint: '请补全商品必填属性信息',
    };
  }
  if (/跳过|已复制过|抓取商品失败/.test(cleanDetail)) {
    return {
      category: '搬家抓取或跳过异常',
      cleanDetail,
      actionHint: '请确认 1688 商品链接有效且支持正常铺货',
    };
  }
  if (stage === 'audit_rejected') {
    return {
      category: '抖店审核驳回',
      cleanDetail,
      actionHint: '请根据平台驳回原因协助补充或修改商品资料',
    };
  }
  if (stage === 'publish_failed') {
    return {
      category: '正式上架被拒',
      cleanDetail,
      actionHint: '请核对商品资料与资质后重新上架',
    };
  }
  return {
    category: '商品资料异常',
    cleanDetail,
    actionHint: '请协助核对并处理以上问题',
  };
}

function summarizeIssueCounts(items: ReadonlyArray<{ category: string }>): IssueCountSummary[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
}

function formatIssueSummary(counts: readonly IssueCountSummary[]): string {
  return counts.map(({ category, count }) => `${category}（${count}款）`).join('、');
}

function formatItemLabel(item: FailureSummaryItem): string {
  const idPart = item.sourceId && is1688OfferId(item.sourceId)
    ? `1688 商品 ${item.sourceId}（${item.offerUrl}）`
    : item.sourceId
      ? `商品 ${item.sourceId}`
      : `商品 ${item.productId ?? '未知'}`;
  const titlePart = item.itemTitle ? ` · ${item.itemTitle}` : '';
  const targetPart = item.targetShopLabel ? `（目标店铺：${item.targetShopLabel}）` : '';
  return `${idPart}${titlePart}${targetPart}`;
}

function formatProblemLine(item: FailureSummaryItem): string {
  return item.cleanDetail === item.category ? item.category : `${item.category}｜${item.cleanDetail}`;
}

function buildShopCopyText(shopName: string, issueCounts: readonly IssueCountSummary[], items: readonly FailureSummaryItem[]): string {
  const lines = [
    `您好，贵店（${shopName}）有以下 ${items.length} 款商品同步到抖店失败，麻烦协助核对并补充资料：`,
  ];
  if (items.length > 1) {
    lines.push(`主要问题汇总：${formatIssueSummary(issueCounts)}`);
  }
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${formatItemLabel(item)}`);
    lines.push(`   问题：${formatProblemLine(item)}`);
    lines.push(`   处理建议：${item.actionHint}`);
  });
  return lines.join('\n');
}

export function buildSupplierFailureSummary(input: {
  jobTitle: string;
  targetShopLabel?: string | null;
  entries: readonly FailureSummaryEntry[];
}): SupplierFailureSummary | null {
  if (!input.entries.length) return null;

  const seen = new Set<string>();
  const groupOrder: string[] = [];
  const groupsMap = new Map<string, {
    shopId: string;
    shopName: string;
    shopUrl?: string;
    items: FailureSummaryItem[];
  }>();

  for (const raw of input.entries) {
    const shopId = raw.shopId.trim() || 'unknown_shop';
    const shopName = raw.shopName?.trim() || (shopId === 'unknown_shop' ? '未识别供货店铺' : shopId);
    const shopUrl = raw.shopUrl?.trim() || undefined;
    const sourceId = raw.sourceId?.trim() || undefined;
    const productId = raw.productId?.trim() || undefined;
    const itemTitle = raw.itemTitle?.trim() || undefined;
    const targetShopLabel = raw.targetShopLabel?.trim() || undefined;
    const classified = classifyFailureIssue(raw.detail, raw.stage);

    const dedupeKey = `${shopId}|${sourceId ?? ''}|${productId ?? ''}|${raw.stage}|${classified.cleanDetail}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let group = groupsMap.get(shopId);
    if (!group) {
      group = { shopId, shopName, shopUrl, items: [] };
      groupsMap.set(shopId, group);
      groupOrder.push(shopId);
    } else {
      if (shopName !== shopId && group.shopName === group.shopId) group.shopName = shopName;
      if (!group.shopUrl && shopUrl) group.shopUrl = shopUrl;
    }

    const offerUrl = sourceId && is1688OfferId(sourceId)
      ? `https://detail.1688.com/offer/${sourceId}.html`
      : undefined;
    group.items.push({
      ...(sourceId && { sourceId }),
      ...(productId && { productId }),
      ...(offerUrl && { offerUrl }),
      stage: raw.stage,
      ...classified,
      ...(itemTitle && { itemTitle }),
      ...(targetShopLabel && { targetShopLabel }),
    });
  }

  const shops: SupplierFailureGroup[] = groupOrder.map(shopId => {
    const group = groupsMap.get(shopId)!;
    const issueCounts = summarizeIssueCounts(group.items);
    return {
      shopId: group.shopId,
      shopName: group.shopName,
      ...(group.shopUrl && { shopUrl: group.shopUrl }),
      issueCounts,
      items: group.items,
      copyText: buildShopCopyText(group.shopName, issueCounts, group.items),
    };
  });

  const allItems = shops.flatMap(shop => shop.items);
  const issueCounts = summarizeIssueCounts(allItems);
  const totalFailed = allItems.length;
  const headerTarget = input.targetShopLabel?.trim() ? `（目标店铺：${input.targetShopLabel.trim()}）` : '';
  const summaryLines = [
    `【失败商品汇总报告】${input.jobTitle}${headerTarget}`,
    `共 ${shops.length} 家供货店铺、${totalFailed} 款商品失败（主要问题：${formatIssueSummary(issueCounts)}）`,
  ];
  shops.forEach((shop, index) => {
    summaryLines.push('');
    const shopUrlPart = shop.shopUrl ? `（${shop.shopUrl}）` : '';
    summaryLines.push(`${index + 1}. ${shop.shopName}${shopUrlPart}｜失败 ${shop.items.length} 款`);
    for (const item of shop.items) {
      summaryLines.push(`- ${formatItemLabel(item)}：${formatProblemLine(item)}`);
    }
  });

  return {
    totalFailed,
    issueCounts,
    shops,
    fullCopyText: summaryLines.join('\n'),
  };
}
