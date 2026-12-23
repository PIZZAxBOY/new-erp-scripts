import { requiredString } from './shared.ts';
import {
  listArgs,
  queryList,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

export interface ProductDeclarationListOptions extends QueryPagesOptions {
  sku?: string;
  country?: string;
}

export const args: ArgSpec[] = [
  { name: 'sku', type: 'string', default: '', help: 'ERP SKU搜索条件，调用方需核验精确SKU' },
  { name: 'country', type: 'string', default: '', help: 'ERP国家代码，如 US/IT' },
  ...listArgs,
];

export async function main(options: ProductDeclarationListOptions = {}): Promise<QueryPageResult> {
  const query: Record<string, string> = {};
  if (options.sku) query.sku = requiredString(options.sku, 'sku');
  if (options.country) query.country = requiredString(options.country, 'country');
  return queryList('/products/product-declare-info/index', query, options);
}
