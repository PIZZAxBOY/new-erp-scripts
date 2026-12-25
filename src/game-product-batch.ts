import {
  asNumberOrNull,
  ArgumentError,
  EmptyResultError,
  expandCatalogIds,
  fetchCatalogRows,
  getBaseUrl,
  resolveImageUrl,
  resolveToken,
  positiveInteger,
  requestJson,
  requiredString,
  withErpContext,
  type AuthTokenArgs,
} from './shared.ts';
import { mapBounded, validatePage, type ArgSpec, type RowRecord } from './query.ts';
import type { ErpAccountPool } from './account-pool.ts';

export interface GameProductBatchOptions extends AuthTokenArgs {
  skus?: string;
  productTypeCate?: string | number;
  catalogId?: string | number;
  pageSize?: number;
  concurrency?: number;
  pool?: ErpAccountPool;
}

export interface GameProductBatchItem {
  querySku: string;
  found: boolean;
  id: unknown;
  sku: unknown;
  nameCn: unknown;
  productType: unknown;
  skuType: unknown;
  packVersion: unknown;
  bomStatus: unknown;
  saleStatus: unknown;
  developer: unknown;
  stockUser: unknown;
  price: number | null;
  pureWeight: number | null;
  totalCount: number;
  imageUrl: string | null;
  rawJson: null;
}

function parseSkus(value: unknown): string[] {
  const raw = requiredString(value, 'skus');
  return [...new Set(raw.split(/[\s,，;；|]+/).map((item) => item.trim()).filter(Boolean))];
}

const PRODUCT_TYPE_CATE_MAP: Record<string, string> = {
  '1': '非物料',
  '4': '所有物料',
  '5': '顶级物料',
  '6': '二级物料',
};

function productTypeCateValue(value: unknown): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (Object.hasOwn(PRODUCT_TYPE_CATE_MAP, text)) return text;
  const found = Object.entries(PRODUCT_TYPE_CATE_MAP).find(([, label]) => label === text);
  if (found) return found[0];
  throw new ArgumentError('productTypeCate must be one of 1/4/5/6 or 非物料/所有物料/顶级物料/二级物料');
}

async function queryOneSku({
  token,
  querySku,
  pageSize,
  productTypeCate,
  catalogId,
  signal,
}: {
  token: string;
  querySku: string;
  pageSize: number;
  productTypeCate: string | null;
  catalogId: string | null;
  signal?: AbortSignal;
}): Promise<GameProductBatchItem[]> {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', '/products/game-product-list/index');
  url.searchParams.set('page', '1');
  url.searchParams.set('pageSize', String(pageSize));
  url.searchParams.set('sku', querySku);
  if (productTypeCate) url.searchParams.set('product_type_cate', productTypeCate);
  if (catalogId) url.searchParams.set('catalog_id', catalogId);

  const json = await requestJson(url.href, {
    label: `new-erp game-product-batch sku=${querySku}`,
    headers: { token },
    signal,
  });

  const totalCount = validatePage(json?.data, 1, pageSize, 'new-erp game-product-batch');
  const rows = json.data.list as RowRecord[];
  if (rows.length === 0) {
    return [{
      querySku,
      found: false,
      id: null,
      sku: null,
      nameCn: null,
      productType: null,
      skuType: null,
      packVersion: null,
      bomStatus: null,
      saleStatus: null,
      developer: null,
      stockUser: null,
      price: null,
      pureWeight: null,
      totalCount: 0,
      imageUrl: null,
      rawJson: null,
    }];
  }

  return rows.map((row) => {
    const skuInfo = (row?.sku_info ?? {}) as RowRecord;
    return {
      querySku,
      found: true,
      id: row?.id ?? null,
      sku: row?.sku ?? skuInfo?.sku ?? null,
      nameCn: row?.name_cn ?? null,
      productType: skuInfo?.product_type_text ?? null,
      skuType: skuInfo?.is_3rd_sku_name ?? null,
      packVersion: skuInfo?.pack_version ?? null,
      bomStatus: skuInfo?.bom_status ?? null,
      saleStatus: row?.sale_status_text ?? row?.sale_status ?? null,
      developer: row?.product_develper_name ?? null,
      stockUser: row?.stock_user_name ?? null,
      price: asNumberOrNull(row?.price),
      pureWeight: asNumberOrNull(row?.pure_weight),
      totalCount,
      imageUrl: resolveImageUrl(row?.full_image_url, row?.image_url),
      rawJson: null,
    };
  });
}

export const args: ArgSpec[] = [
  { name: 'skus', type: 'string', default: '', help: '多个 SKU，用逗号/空格/换行/分号/竖线分隔' },
  { name: 'productTypeCate', type: 'string', default: '', help: '产品类型：1/4/5/6，也可传中文' },
  { name: 'catalogId', type: 'string', default: '', help: '产品目录 ID；多个用逗号/空格分隔，单个父类目自动展开' },
  { name: 'pageSize', type: 'int', default: 20, help: '每个 SKU 返回数量，1-100' },
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
];

export async function main(argsValue: GameProductBatchOptions = {}): Promise<GameProductBatchItem[]> {
  const skus = parseSkus(argsValue.skus);
  if (skus.length === 0) throw new EmptyResultError('new-erp game-product-batch', 'No SKU input');
  const productTypeCate = productTypeCateValue(argsValue.productTypeCate);
  expandCatalogIds(argsValue.catalogId);
  const pageSize = positiveInteger(argsValue.pageSize, 20, 'pageSize', 100);
  const pool = argsValue.pool;
  const poolSessions = pool ? await pool.sessions(argsValue.signal) : null;
  const token = poolSessions ? undefined : await resolveToken(argsValue);
  const catalogRows = argsValue.catalogId
    ? poolSessions
      ? await withErpContext({ ...poolSessions[0]!, signal: argsValue.signal }, async () => {
        const activeToken = await resolveToken({ signal: argsValue.signal });
        return fetchCatalogRows(activeToken);
      })
      : await fetchCatalogRows(token!)
    : [];
  const catalogId = expandCatalogIds(argsValue.catalogId, catalogRows);

  const scanOffset = pool ? pool.nextScanOffset() : 0;
  const grouped = await mapBounded(
    skus,
    async (querySku, index, signal) => {
      if (poolSessions) {
        const session = poolSessions[(scanOffset + index) % poolSessions.length]!;
        return withErpContext({ ...session, signal }, async () => {
          const activeToken = await resolveToken({ signal });
          return queryOneSku({ token: activeToken, querySku, pageSize, productTypeCate, catalogId, signal });
        });
      }
      return queryOneSku({ token: token!, querySku, pageSize, productTypeCate, catalogId, signal });
    },
    { concurrency: argsValue.concurrency ?? 4, signal: argsValue.signal, maxConcurrency: 6 },
  );
  const outputRows = grouped.flat();
  if (outputRows.length === 0) throw new EmptyResultError('new-erp game-product-batch', 'No products found');
  return outputRows;
}
