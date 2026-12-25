import { ArgumentError } from './shared.ts';
import {
  listArgs,
  queryList,
  queryPages,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

const ROUTE = '/procurement/purchase-order/product-un-finish-list-v2';
const DEFAULT_CONCURRENCY = 4;

export type ProductUnfinishedPurchaseListOptions = QueryPagesOptions;

export const args: ArgSpec[] = listArgs;

export async function main(options: ProductUnfinishedPurchaseListOptions = {}): Promise<QueryPageResult> {
  const concurrency = options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency;
  return queryList(ROUTE, {}, { ...options, concurrency });
}

export async function* pages(
  options: ProductUnfinishedPurchaseListOptions = {},
): AsyncGenerator<QueryPageResult, void, void> {
  if (options.fetchAll !== undefined && options.fetchAll !== true) {
    throw new ArgumentError('productUnfinishedPurchasePages always reads all pages; omit fetchAll or use true');
  }
  const concurrency = options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency;
  yield* queryPages(ROUTE, {}, { ...options, fetchAll: true, concurrency });
}
