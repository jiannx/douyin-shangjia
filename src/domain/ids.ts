declare const brandSymbol: unique symbol;

type Brand<T, Name extends string> = T & { readonly [brandSymbol]: Name };

export type JobId = Brand<string, 'JobId'>;
export type SupplierShopId = Brand<string, 'SupplierShopId'>;
export type OfferId = Brand<string, 'OfferId'>;
export type BatchId = Brand<string, 'BatchId'>;
export type DraftId = Brand<string, 'DraftId'>;

const JOB_ID_RE = /^job_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OFFER_ID_RE = /^\d{8,20}$/;

export function isJobId(value: unknown): value is JobId {
  return typeof value === 'string' && JOB_ID_RE.test(value);
}

export function parseJobId(value: unknown): JobId {
  if (!isJobId(value)) {
    throw new Error('job_id 格式无效，应为 job_<UUID>');
  }
  return value;
}

export function parseSupplierShopId(value: unknown): SupplierShopId {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error('shop_id 无效，应为 1-128 字符的非空供货店铺标识');
  }
  return value.trim() as SupplierShopId;
}

export function isOfferId(value: unknown): value is OfferId {
  return typeof value === 'string' && OFFER_ID_RE.test(value.trim());
}

export function parseOfferId(value: unknown): OfferId {
  if (!isOfferId(value)) {
    throw new Error('offer_id 无效，应为 8-20 位纯数字 1688 商品 ID');
  }
  return value.trim() as OfferId;
}

export function parseBatchId(value: unknown): BatchId {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) {
    throw new Error('batch_id 无效，应为非空铺货批次 ID');
  }
  return value.trim() as BatchId;
}

export function parseDraftId(value: unknown): DraftId {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error('draft_id 无效，应为非空 ERP 草稿商品 ID');
  }
  return value.trim() as DraftId;
}
