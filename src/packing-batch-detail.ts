import { CommandExecutionError, requiredString } from './shared.ts';
import { authArgs, queryData, type ArgSpec, type QueryDataOptions, type QuerySource } from './query.ts';

export interface PackingBatchDetailOptions extends QueryDataOptions {
  stockFrom?: string;
  batchNo?: string;
}

export interface PackingBatchDetailResult extends Record<string, unknown> {
  source: QuerySource;
}

export const args: ArgSpec[] = [
  { name: 'stockFrom', type: 'string', default: '', help: '发货仓代码（必填）' },
  { name: 'batchNo', type: 'string', default: '', help: '批次号 confirmed_no（必填）' },
  ...authArgs,
];

export async function main(options: PackingBatchDetailOptions = {}): Promise<PackingBatchDetailResult> {
  const query = {
    stock_from: requiredString(options.stockFrom, 'stockFrom'),
    confirmed_no: requiredString(options.batchNo, 'batchNo'),
  };
  const { data, source } = await queryData('/warehouse/transfer-order-packing/view-detail', query, options);
  if (
    data.confirmed_no !== query.confirmed_no
    || data.stock_from !== query.stock_from
    || !Array.isArray(data.provider)
    || data.provider.some((group) => !Array.isArray(group))
  ) {
    throw new CommandExecutionError('ERP packing batch detail does not match the requested batch or has invalid provider groups');
  }
  return { ...data, source };
}
