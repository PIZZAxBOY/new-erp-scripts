import { ArgumentError, CommandExecutionError } from './shared.ts';
import { authArgs, selectionValue, queryData, type ArgSpec, type QueryDataOptions, type QuerySource } from './query.ts';

export interface PackingDetailOptions extends QueryDataOptions {
  packingNumNo?: string;
  stockFrom?: string;
  status?: string | number;
  siteType?: string;
}

export interface PackingDetailResult extends Record<string, unknown> {
  source: QuerySource;
}

export const args: ArgSpec[] = [
  { name: 'packingNumNo', type: 'string', help: '原箱号 packing_num_no（必填）' },
  { name: 'stockFrom', type: 'string', help: '发货仓代码（必填）' },
  { name: 'status', type: 'string', help: '列表中的原箱状态，允许0（必填）' },
  { name: 'siteType', type: 'string', help: '列表中的完整目的仓代码（必填）' },
  ...authArgs,
];

export async function main(options: PackingDetailOptions = {}): Promise<PackingDetailResult> {
  const query: Record<string, string> = {
    packing_num_no: selectionValue(options.packingNumNo, 'packingNumNo'),
    stock_from: selectionValue(options.stockFrom, 'stockFrom'),
    site_type: selectionValue(options.siteType, 'siteType'),
  };
  if (!['string', 'number'].includes(typeof options.status) || !/^-?\d+$/.test(String(options.status))) {
    throw new ArgumentError('status must be the integer status from the packing list');
  }
  query.status = String(options.status);
  const { data, source } = await queryData('/warehouse/transfer-order-packing/packing-detail', query, options);
  if (
    data.packing_num_no !== query.packing_num_no
    || data.stock_from !== query.stock_from
    || (data.site_type !== undefined && data.site_type !== query.site_type)
    || !Array.isArray(data.packing_sku)
    || data.packing_sku.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw new CommandExecutionError('ERP packing detail does not match the requested box or warehouse, or has invalid packing_sku');
  }
  return { ...data, source };
}
