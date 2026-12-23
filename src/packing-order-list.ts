import {
  ArgumentError,
  CommandExecutionError,
  getBaseUrl,
  requiredString,
} from './shared.ts';
import { normalizeDateTime } from './sales-volume-ranking.ts';
import {
  listArgs,
  queryList,
  queryPages,
  selectionValue,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
  type RowRecord,
} from './query.ts';

export interface PackingOrderListOptions extends QueryPagesOptions {
  project?: string;
  warehouses?: string | string[];
  startDate?: string;
  endDate?: string;
  packingNo?: string;
  stockFrom?: string;
  status?: string | number;
}

export interface PackingHistoryQuery {
  auction_site: string;
  site_type: string;
  status: string;
  time_type: 'out_time';
  scan_date: string;
  [key: string]: unknown;
}

export interface PackingOrderQuery {
  number_field?: string;
  number_value?: string;
  stock_from?: string;
  auction_site?: string;
  site_type?: string;
  status?: string;
  time_type?: string;
  scan_date?: string;
  [key: string]: unknown;
}

export interface PackingOrderPageResult extends QueryPageResult {
  query: PackingOrderQuery;
}

export const args: ArgSpec[] = [
  { name: 'project', type: 'string', help: 'ERP 项目代码，从 ERP 枚举获取；历史范围查询必填' },
  { name: 'warehouses', type: 'string', help: '完整目的仓名称，逗号分隔；历史范围查询必填' },
  { name: 'startDate', type: 'string', help: '扫描出库开始日期或时间；历史范围查询必填' },
  { name: 'endDate', type: 'string', help: '扫描出库结束日期或时间；历史范围查询必填' },
  { name: 'packingNo', type: 'string', help: '精确总单号；可独立查询，或收窄历史范围' },
  { name: 'stockFrom', type: 'string', help: '发货仓代码，仅作为收窄条件' },
  { name: 'status', type: 'string', default: '', help: 'ERP 状态筛选，空白表示全部状态' },
  ...listArgs,
];

export function packingQuery(options: PackingOrderListOptions): PackingOrderQuery {
  const query: PackingOrderQuery = {};
  if (options.packingNo !== undefined) {
    query.number_field = 'packing_num';
    query.number_value = selectionValue(options.packingNo, 'packingNo');
  }
  if (options.stockFrom !== undefined) query.stock_from = selectionValue(options.stockFrom, 'stockFrom');
  const hasHistory = (['project', 'warehouses', 'startDate', 'endDate'] as const).some(
    (key) => options[key] !== undefined,
  );
  if (!query.number_value || hasHistory) Object.assign(query, historyQuery(options));
  else query.status = String(options.status ?? '');
  return query;
}

export function historyQuery(options: PackingOrderListOptions): PackingHistoryQuery {
  const project = requiredString(options.project, 'project');
  const start = normalizeDateTime(options.startDate, 'startDate', false);
  const end = normalizeDateTime(options.endDate, 'endDate', true);
  if (end.timestamp < start.timestamp) throw new ArgumentError('endDate must be greater than or equal to startDate');
  const warehouses = Array.isArray(options.warehouses)
    ? options.warehouses
    : typeof options.warehouses === 'string'
      ? options.warehouses.split(',')
      : [];
  if (
    !warehouses.length
    || warehouses.some((v) => typeof v !== 'string' || !v || /[,;\s]/.test(v))
    || new Set(warehouses).size !== warehouses.length
  ) {
    throw new ArgumentError('warehouses must contain unique complete warehouse names without whitespace');
  }
  return {
    auction_site: project,
    site_type: warehouses.join(','),
    status: String(options.status ?? ''),
    time_type: 'out_time',
    scan_date: `${start.text} & ${end.text}`,
  };
}

export function urlFor(route: string, params: Record<string, unknown> = {}): string {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

function rowKey(query: PackingOrderQuery): (row: RowRecord) => string {
  return (row: RowRecord) => {
    if (
      (query.site_type && (typeof row.site_type !== 'string' || !query.site_type.split(',').includes(row.site_type)))
      || (query.stock_from && row.stock_from !== query.stock_from)
      || (query.number_value && row.packing_num !== query.number_value)
    ) {
      throw new CommandExecutionError('ERP packing list contains a warehouse or packing number outside the requested selection');
    }
    const key = row.packing_num_no ?? row.id;
    if (key === undefined || key === null || String(key).trim() === '') {
      throw new CommandExecutionError('ERP packing list returned a record without a box number or id');
    }
    return String(key);
  };
}

export async function main(options: PackingOrderListOptions = {}): Promise<PackingOrderPageResult> {
  const query = packingQuery(options);
  return { ...(await queryList('/warehouse/packing-order/list', query, options, rowKey(query))), query };
}

export async function* pages(options: PackingOrderListOptions = {}): AsyncGenerator<PackingOrderPageResult, void, void> {
  if (options.fetchAll !== undefined && options.fetchAll !== true) {
    throw new ArgumentError('packingOrderPages always reads all pages; omit fetchAll or use true');
  }
  const query = packingQuery(options);
  for await (const result of queryPages(
    '/warehouse/packing-order/list',
    query,
    { ...options, fetchAll: true },
    rowKey(query),
  )) {
    yield { ...result, query };
  }
}
