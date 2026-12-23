import { ArgumentError, CommandExecutionError, requiredString } from './shared.ts';
import {
  enumValue,
  listArgs,
  queryList,
  selectionValue,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

export interface MarketOrderListOptions extends QueryPagesOptions {
  searchType?: string;
  searchValue?: string;
  project?: string;
  status?: string | number;
  transactionId?: string;
}

export const args: ArgSpec[] = [
  { name: 'searchType', type: 'string', help: '搜索类型：1跟踪号、2转单号、3系统单号（默认）、4红人编码、5邮箱、6 SKU；须配合 searchValue' },
  { name: 'searchValue', type: 'string', help: '搜索内容；按 ERP 原生搜索规则匹配' },
  { name: 'project', type: 'string', help: 'ERP 项目代码，对应 auction_site' },
  { name: 'status', type: 'string', default: '', help: 'ERP 订单状态代码；默认空白表示全部状态' },
  { name: 'transactionId', type: 'string', help: '交易号，对应 transaction_id（不是系统单号）' },
  ...listArgs,
];

const DEFAULT_CONCURRENCY = 4;

export async function main(options: MarketOrderListOptions = {}): Promise<QueryPageResult> {
  const status = String(options.status ?? '');
  if (status !== '' && !/^-?\d+$/.test(status)) {
    throw new ArgumentError('status must be an ERP integer status code or an empty string');
  }
  const query: Record<string, unknown> = { order_status: status };
  if (options.searchType !== undefined || options.searchValue !== undefined) {
    query.search_type = enumValue(options.searchType, '3', ['1', '2', '3', '4', '5', '6'], 'searchType');
    query.search_value = requiredString(options.searchValue, 'searchValue');
  }
  if (options.project !== undefined) query.auction_site = selectionValue(options.project, 'project');
  if (options.transactionId !== undefined) query.transaction_id = requiredString(options.transactionId, 'transactionId');
  const concurrency = options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency;
  return queryList(
    '/marketing/market-order/index',
    query,
    { ...options, concurrency },
    (row) => {
      if (row.id === undefined || row.id === null || String(row.id).trim() === '') {
        throw new CommandExecutionError('ERP market order list returned a record without an id');
      }
      return String(row.id);
    },
    { allowIdenticalWithinPage: true },
  );
}
