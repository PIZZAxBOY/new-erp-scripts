import {
  authArgs,
  enumValue,
  queryData,
  type ArgSpec,
  type QueryDataOptions,
  type QuerySource,
} from './query.ts';

type SourceKey = 'inventory' | 'packing' | 'batchWarehouses';

const sources: Record<SourceKey, [string, Record<string, unknown>]> = {
  inventory: ['/warehouse/inventory/inventory-detail-options', { warehouse_type: '1', deal_type: '1' }],
  packing: ['/warehouse/packing-order/selected-options', {}],
  batchWarehouses: ['/warehouse/transfer-order-packing/get-stock-list', {}],
};

export const args: ArgSpec[] = [
  { name: 'source', type: 'string', default: '', help: 'inventory / packing / batchWarehouses（必填）' },
  ...authArgs,
];

export interface ErpOptionsParams extends QueryDataOptions {
  source?: string;
}

export interface ErpOptionsResult {
  data: Record<string, unknown>;
  source: QuerySource;
}

export async function main(options: ErpOptionsParams = {}): Promise<ErpOptionsResult> {
  const key = enumValue(options.source, '', Object.keys(sources), 'source') as SourceKey;
  const [route, query] = sources[key];
  const { data, source } = await queryData(route, query, options);
  return { data, source };
}
