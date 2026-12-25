import {
  ArgumentError,
  CommandExecutionError,
  EmptyResultError,
  getBaseUrl,
  requestJson,
  resolveImageUrl,
  resolveToken,
  withErpContext,
  type AuthTokenArgs,
} from './shared.ts';
import { authArgs, mapBounded, queryData, type ArgSpec, type QuerySource, type RowRecord } from './query.ts';
import type { ErpAccountPool } from './account-pool.ts';

const SEARCH_ROUTE = '/products/game-product-list/get-search-sku';
const IMAGE_ROUTE = '/products/game-product-list/image-list';

export interface ImageGroupDefinition {
  dealType: string;
  windowImageType: string | null;
  label: string;
}

export interface ProductImageItem {
  url: string;
  originalUrl: string;
  stockVersion: string | null;
  isMain: boolean;
  isSalesMain: boolean;
}

export interface ProductImageGroup extends ImageGroupDefinition {
  mainImageUrl: string | null;
  salesMainImageUrl: string | null;
  images: ProductImageItem[];
  imageCount: number;
  source: QuerySource;
  rawJson: string | null;
}

export interface ProductImagesOptions extends AuthTokenArgs {
  sku?: string;
  raw?: boolean;
  concurrency?: number;
  pool?: ErpAccountPool;
}

export interface ProductImagesResult {
  sku: string;
  groups: ProductImageGroup[];
  imageCount: number;
  uniqueImageCount: number;
  urls: string[];
  complete: true;
}

const groups: ImageGroupDefinition[] = [
  { dealType: '1', windowImageType: '1', label: 'AMZ橱窗图' },
  { dealType: '1', windowImageType: '2', label: 'AMZ小图' },
  { dealType: '1', windowImageType: '3', label: '国内销售橱窗图' },
  { dealType: '2', windowImageType: null, label: '包装图' },
  { dealType: '3', windowImageType: null, label: '宣传图' },
  { dealType: '4', windowImageType: null, label: '样品图' },
];

export const args: ArgSpec[] = [
  { name: 'sku', type: 'string', help: '必填，单个精确 ERP SKU；查询图片管理页全部六组图片及包装版本' },
  { name: 'raw', type: 'bool', default: false, help: '附带每组图集的原始 JSON' },
  ...authArgs,
];

function imageUrl(value: unknown, optional: true): string | null;
function imageUrl(value: unknown, optional?: false): string;
function imageUrl(value: unknown, optional = false): string | null {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const url = typeof value === 'string' && value.trim() ? resolveImageUrl(value) : null;
  if (!url) throw new CommandExecutionError('ERP image-list returned an invalid image URL; cannot return a complete gallery');
  return url;
}

function imageGroup(
  data: RowRecord,
  group: ImageGroupDefinition,
  source: QuerySource,
  raw: boolean | undefined,
): ProductImageGroup {
  const list = data.image_list as RowRecord | null | undefined;
  if (!list || typeof list !== 'object' || Array.isArray(list)) {
    throw new CommandExecutionError('ERP image-list returned invalid image_list');
  }
  const mainImageUrl = imageUrl(list.img_main, true);
  const salesMainImageUrl = imageUrl(list.sale_main, true);
  const images: ProductImageItem[] = [];
  const add = (paths: unknown, stockVersion: string | null = null) => {
    if (!Array.isArray(paths)) throw new CommandExecutionError('ERP image-list returned invalid image array');
    for (const originalUrl of paths) {
      const url = imageUrl(originalUrl);
      images.push({
        url,
        originalUrl: originalUrl as string,
        stockVersion,
        isMain: url === mainImageUrl,
        isSalesMain: url === salesMainImageUrl,
      });
    }
  };
  if (group.dealType === '2') {
    const versions = list.stock_version_all;
    if (!versions || typeof versions !== 'object') {
      throw new CommandExecutionError('ERP image-list returned invalid stock_version_all');
    }
    for (const [version, paths] of Object.entries(versions)) add(paths, version);
  } else {
    add(list.all);
  }
  return {
    ...group,
    mainImageUrl,
    salesMainImageUrl,
    images,
    imageCount: images.length,
    source,
    rawJson: raw ? JSON.stringify(data) : null,
  };
}

export async function main(options: ProductImagesOptions = {}): Promise<ProductImagesResult> {
  if (typeof options.sku !== 'string' || !options.sku.trim()) {
    throw new ArgumentError('sku must be a non-empty ERP SKU');
  }
  if (options.raw !== undefined && typeof options.raw !== 'boolean') {
    throw new ArgumentError('raw must be true or false');
  }
  const sku = options.sku.trim();
  const pool = options.pool;
  const poolSessions = pool ? await pool.sessions(options.signal) : null;
  const token = poolSessions ? undefined : await resolveToken(options);

  const runSearch = async (): Promise<unknown> => {
    const search = new URL(`${getBaseUrl()}/index.php`);
    search.searchParams.set('r', SEARCH_ROUTE);
    search.searchParams.set('sku', sku);
    const activeToken = token ?? (await resolveToken({ signal: options.signal }));
    const { data } = await requestJson(search.href, {
      headers: { token: activeToken },
      label: SEARCH_ROUTE,
      signal: options.signal,
    });
    return data;
  };

  const matches = poolSessions
    ? await withErpContext({ ...poolSessions[0]!, signal: options.signal }, runSearch)
    : await runSearch();

  if (
    !Array.isArray(matches)
    || matches.some((row) => !row || typeof (row as RowRecord).sku !== 'string' || !((row as RowRecord).sku as string).trim())
  ) {
    throw new CommandExecutionError('ERP get-search-sku returned invalid SKU records');
  }
  if (!matches.some((row) => (row as RowRecord).sku === sku)) {
    throw new EmptyResultError('new-erp product-images', 'No exact ERP SKU found');
  }

  const scanOffset = pool ? pool.nextScanOffset() : 0;
  const result = await mapBounded(
    groups,
    async (group, index, signal) => {
      const query: Record<string, string> = { sku, deal_type: group.dealType };
      if (group.windowImageType) query.window_img_type = group.windowImageType;
      if (poolSessions) {
        return withErpContext(
          { ...poolSessions[(scanOffset + index) % poolSessions.length]!, signal },
          async () => {
            const fetched = await queryData(IMAGE_ROUTE, query, { signal });
            return imageGroup(fetched.data, group, fetched.source, options.raw);
          },
        );
      }
      const fetched = await queryData(IMAGE_ROUTE, query, { token, signal });
      return imageGroup(fetched.data, group, fetched.source, options.raw);
    },
    { concurrency: options.concurrency ?? 4, signal: options.signal, maxConcurrency: 6 },
  );
  const urls = [...new Set(result.flatMap((group) => group.images.map((image) => image.url)))];
  return {
    sku,
    groups: result,
    imageCount: result.reduce((sum, group) => sum + group.imageCount, 0),
    uniqueImageCount: urls.length,
    urls,
    complete: true,
  };
}
