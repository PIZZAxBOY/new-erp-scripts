import { requiredString } from './shared.ts';
import { listArgs, enumValue, queryList, type ArgSpec, type QueryPageResult, type QueryPagesOptions } from './query.ts';

export interface OuterPackageListOptions extends QueryPagesOptions {
  flowStatus?: string | number;
  sku?: string;
  project?: string;
}

export const args: ArgSpec[] = [
  { name: 'flowStatus', type: 'string', default: '', help: '1外包装SKU、2方装头程、3异装头程、4无BZ版本SKU、5无BZ版本头程（必填）' },
  { name: 'sku', type: 'string', default: '', help: 'ERP SKU搜索条件；可能匹配多个SKU/版本，调用方需精确筛选' },
  { name: 'project', type: 'string', default: '', help: '项目代码，从 ERP 枚举获取' },
  ...listArgs,
];

export function matchesOuterPackageSku(row: unknown, sku: unknown, flowStatus: unknown): boolean {
  const target = requiredString(sku, 'sku');
  const flow = enumValue(flowStatus, '', ['1', '2', '3', '4', '5'], 'flowStatus');
  if (!row || typeof row !== 'object') return false;
  const record = row as Record<string, unknown>;
  if (['1', '4'].includes(flow)) return typeof record.sku === 'string' && record.sku.trim() === target;
  // Flows 2/3/5 target component makeup_sku only; never fall back to outer box row.sku when makeup_sku is blank.
  if (typeof record.makeup_sku !== 'string' || !record.makeup_sku.trim()) return false;
  return record.makeup_sku.split(/[\s,;/]+/).map((part) => part.trim()).filter(Boolean).includes(target);
}

export async function main(options: OuterPackageListOptions = {}): Promise<QueryPageResult> {
  const flow = enumValue(options.flowStatus, '', ['1', '2', '3', '4', '5'], 'flowStatus');
  const query: Record<string, string> = { flow_status: flow };
  if (options.sku) query[['1', '4'].includes(flow) ? 'sku' : 'makeup_sku'] = requiredString(options.sku, 'sku');
  if (options.project) query.auction_site = requiredString(options.project, 'project');
  // Packaging rows can share a product ID and include disabled BOMs/multi-versions; do not auto-pick row 0.
  // Note: pure_weight units here may differ from productDetail; do not sum across endpoints.
  return queryList('/products/outer-package-product/index', query, options, JSON.stringify);
}
