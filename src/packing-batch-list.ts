import { CommandExecutionError, requiredString } from './shared.ts';
import { listArgs, enumValue, selectionValue, queryList, type ArgSpec, type QueryPageResult, type QueryPagesOptions } from './query.ts';

export interface PackingBatchListOptions extends QueryPagesOptions {
  stockFrom?: string;
  status?: string | number;
  batchNo?: string;
  packingNo?: string;
  warehouse?: string;
}

export const args: ArgSpec[] = [
  { name: 'stockFrom', type: 'string', default: '', help: '发货仓代码，从 ERP 枚举获取（必填）' },
  { name: 'status', type: 'string', default: '5', help: '配货状态 dk_status，默认5=已配货待装箱，空字符串=全部' },
  { name: 'batchNo', type: 'string', default: '', help: '批次号 confirmed_no 搜索条件' },
  { name: 'packingNo', type: 'string', help: '精确总单号 packing_no' },
  { name: 'warehouse', type: 'string', default: '', help: '目的仓 site_type' },
  ...listArgs,
];

export async function main(options: PackingBatchListOptions = {}): Promise<QueryPageResult> {
  const query: Record<string, string> = {
    stock_from: requiredString(options.stockFrom, 'stockFrom'),
    dk_status: enumValue(options.status, '5', ['', '1', '2', '3', '4', '5', '6'], 'status'),
  };
  if (options.batchNo) query.confirmed_no = requiredString(options.batchNo, 'batchNo');
  if (options.warehouse) query.site_type = requiredString(options.warehouse, 'warehouse');
  if (options.packingNo !== undefined) query.packing_no = selectionValue(options.packingNo, 'packingNo');
  const result = await queryList('/warehouse/transfer-order-packing/list', query, options);
  if (
    result.list.some(
      (row) =>
        row.stock_from !== query.stock_from
        || (Boolean(query.dk_status) && String(row.dk_status) !== query.dk_status)
        || (Boolean(query.site_type) && row.site_type !== query.site_type)
        || (Boolean(query.packing_no) && row.packing_no !== query.packing_no),
    )
  ) {
    throw new CommandExecutionError('ERP packing batch list returned a warehouse, status or packing number outside the requested selection');
  }
  return result;
}
