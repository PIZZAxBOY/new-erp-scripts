import { CommandExecutionError, requiredString } from './shared.ts';
import {
  listArgs,
  enumValue,
  queryList,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

export interface InventoryListOptions extends QueryPagesOptions {
  sku?: string;
  stockCode?: string;
  groupBy?: string;
}

export const args: ArgSpec[] = [
  { name: 'sku', type: 'string', default: '', help: '精确SKU（必填）' },
  { name: 'stockCode', type: 'string', default: '', help: '仓库代码（必填）' },
  { name: 'groupBy', type: 'string', default: 'batch', help: 'batch=按库存批次/BOM分开；warehouse=SKU+仓库汇总' },
  ...listArgs,
];

export async function main(options: InventoryListOptions = {}): Promise<QueryPageResult> {
  const sku = requiredString(options.sku, 'sku');
  const stockCode = requiredString(options.stockCode, 'stockCode');
  const group = enumValue(options.groupBy, 'batch', ['batch', 'warehouse'], 'groupBy');
  const query = {
    warehouse_type: group === 'batch' ? '2' : '1',
    deal_type: '1',
    summary_basis: '1',
    select1_key: '1',
    select2_key: 'sku',
    select_value: sku,
    stock_code: stockCode,
    show_zero_count: '1',
  };
  // Inventory groups can share a product ID; retain distinct batches/BOMs.
  // Note: stock_count.num is on-hand stock; yg_can_stock_count.num includes planned/reserved stock; advice_id != confirmed_no.
  const result = await queryList('/warehouse/inventory/inventory-detail-list', query, options, JSON.stringify);
  if (result.list.some((row) => row.sku !== sku || row.stock_code !== stockCode)) {
    throw new CommandExecutionError('ERP inventory returned a SKU or warehouse outside the requested selection');
  }
  return result;
}
