import {
  ArgumentError,
  CommandExecutionError,
  asNumberOrNull,
  resolveToken,
  requiredString,
  type AuthTokenArgs,
} from './shared.ts';
import { queryList, checkDuplicateRows, type ArgSpec, type RowRecord } from './query.ts';
import { normalizeDateTime } from './sales-volume-ranking.ts';

export interface StockingAssemblyInboundOptions extends AuthTokenArgs {
  sku?: string;
  startDate?: string;
  endDate?: string;
}

export interface StockingAssemblyInboundRecord {
  inventoryId: unknown;
  taskId: unknown;
  orderNo: unknown;
  actionTime: unknown;
  stockCode: unknown;
  quantity: number;
}

export interface StockingAssemblyInboundSummary {
  quantity: number;
  records: StockingAssemblyInboundRecord[];
}

export interface StockingAssemblyInboundResult extends StockingAssemblyInboundSummary {
  sku: string;
  startDate: string;
  endDate: string;
  metric: '备货拼装实际入库';
}

export const args: ArgSpec[] = [
  { name: 'sku', type: 'string', default: '', help: '精确匹配的 SKU' },
  { name: 'startDate', type: 'string', default: '', help: '入库开始日期 YYYY-MM-DD' },
  { name: 'endDate', type: 'string', default: '', help: '入库结束日期 YYYY-MM-DD' },
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
];

export function summarize(
  sku: string,
  inventory: RowRecord[],
  tasks: RowRecord[],
): StockingAssemblyInboundSummary {
  checkDuplicateRows(inventory, new Set(), 'inventory');
  const byOrder = new Map<string, RowRecord>(
    tasks
      .filter((row) => row.sku === sku && String(row.type) === '2')
      .map((row): [string, RowRecord] => [String(row.pz_no || row.confirmed_no), row]),
  );
  const records: StockingAssemblyInboundRecord[] = inventory.flatMap((row) => {
    const task = byOrder.get(String(row.purchase_orderid || ''));
    if (
      row.sku !== sku
      || row.action_name !== '入库'
      || !String(row.in_out_remark || '').startsWith('拼装物料组合SKU:')
      || !task
    ) {
      return [];
    }
    const quantity = asNumberOrNull(row.put_num);
    if (quantity === null || quantity < 0) {
      throw new CommandExecutionError(`invalid put_num on inventory row ${row.id}`);
    }
    return [
      {
        inventoryId: row.id,
        taskId: task.id,
        orderNo: row.purchase_orderid,
        actionTime: row.action_time,
        stockCode: row.stock_code,
        quantity,
      },
    ];
  });
  return { quantity: records.reduce((sum, row) => sum + row.quantity, 0), records };
}

export async function main(options: StockingAssemblyInboundOptions = {}): Promise<StockingAssemblyInboundResult> {
  const sku = requiredString(options.sku, 'sku');
  const start = normalizeDateTime(options.startDate, 'startDate', false);
  const end = normalizeDateTime(options.endDate, 'endDate', true);
  if (end.timestamp < start.timestamp) throw new ArgumentError('endDate must be greater than or equal to startDate');
  const token = await resolveToken(options);
  const pagination = { token, fetchAll: true, pageSize: 100, maxPages: 1000 };
  const { list: inventory } = await queryList(
    '/warehouse/inventory/product-in-out-record',
    { sku, sku_type: 1, action_time: `${start.text} & ${end.text}` },
    pagination,
  );
  const candidates = inventory.filter(
    (row) =>
      row.sku === sku
      && row.action_name === '入库'
      && String(row.in_out_remark || '').startsWith('拼装物料组合SKU:'),
  );
  const tasks = candidates.length
    ? (await queryList('/warehouse/produce-task/wait-assemble-list', { sku, type: 2 }, pagination)).list
    : [];
  return {
    sku,
    startDate: start.text,
    endDate: end.text,
    metric: '备货拼装实际入库',
    ...summarize(sku, candidates, tasks),
  };
}
