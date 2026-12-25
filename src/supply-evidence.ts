import {
  ArgumentError,
  CommandExecutionError,
  resolveToken,
  positiveInteger,
  requiredString,
  withErpContext,
} from './shared.ts';
import { mapBounded, queryData, queryList, type ArgSpec, type QueryPagesOptions, type RowRecord } from './query.ts';
import { normalizeDateTime } from './sales-volume-ranking.ts';

const SOURCES = {
  plan: '/warehouse/sales-plan-order/list',
  move: '/sales/move-plan-order/list',
  inventory: '/warehouse/inventory/product-in-out-record',
  assembly: '/procurement/plan-assembly/index',
  cargo: '/warehouse/cargo-flow/list',
} as const;

export type SupplyEvidenceSource = keyof typeof SOURCES;

export interface SupplyEvidenceOptions extends QueryPagesOptions {
  source?: string;
  sku?: string;
  startDate?: string;
  endDate?: string;
}

export interface SupplyEvidencePlanDetail {
  source: 'plan' | 'move';
  orderId: unknown;
  confirmedNo: unknown;
  addTime: unknown;
  sku: string;
  plannedNum: unknown;
  detail: RowRecord;
}

export const args: ArgSpec[] = [
  { name: 'source', type: 'string', choices: Object.keys(SOURCES), default: '', help: '单据来源：plan 销售计划、move 搬运计划、inventory 成品出入库、assembly 组装计划、cargo 货物流转' },
  { name: 'sku', type: 'string', default: '', help: '精确匹配的 SKU（必填）' },
  { name: 'startDate', type: 'string', default: '', help: '开始日期；仅 plan/move/inventory 支持，须与 endDate 同时填写' },
  { name: 'endDate', type: 'string', default: '', help: '结束日期；仅 plan/move/inventory 支持，须与 startDate 同时填写' },
  { name: 'page', type: 'int', default: 1, help: '页码' },
  { name: 'pageSize', type: 'int', default: 20, help: '每页记录数，1-100' },
  { name: 'fetchAll', type: 'bool', default: false, help: '抓取所有页，最多 maxPages 页' },
  { name: 'maxPages', type: 'int', default: 100, help: '最多抓取页数，1-1000' },
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
];

export async function main(
  options: SupplyEvidenceOptions = {},
): Promise<SupplyEvidencePlanDetail[] | RowRecord[]> {
  const source = String(options.source ?? '').trim();
  const route = Object.hasOwn(SOURCES, source) ? SOURCES[source as SupplyEvidenceSource] : undefined;
  if (!route) throw new ArgumentError(`source must be one of: ${Object.keys(SOURCES).join(', ')}`);
  const sku = requiredString(options.sku, 'sku');
  const hasStart = Boolean(options.startDate);
  const hasEnd = Boolean(options.endDate);
  if (hasStart !== hasEnd) throw new ArgumentError('startDate and endDate must be supplied together');
  if (hasStart && !['plan', 'move', 'inventory'].includes(source)) {
    throw new ArgumentError(`${source} does not support a reliable date filter`);
  }
  let start: { text: string; timestamp: number } | undefined;
  let end: { text: string; timestamp: number } | undefined;
  if (hasStart) {
    const parsedStart = normalizeDateTime(options.startDate, 'startDate', false);
    const parsedEnd = normalizeDateTime(options.endDate, 'endDate', true);
    if (parsedEnd.timestamp < parsedStart.timestamp) {
      throw new ArgumentError('endDate must be greater than or equal to startDate');
    }
    start = parsedStart;
    end = parsedEnd;
  }
  const page = positiveInteger(options.page, 1, 'page', 100000);
  const pageSize = positiveInteger(options.pageSize, 20, 'pageSize', 100);
  const maxPages = positiveInteger(options.maxPages, 100, 'maxPages', 1000);
  if (options.fetchAll && page !== 1) throw new ArgumentError('page must be 1 when fetchAll=true');
  const pool = options.pool;
  const poolSessions = pool ? await pool.sessions(options.signal) : null;
  const token = poolSessions ? undefined : await resolveToken(options);
  const query: Record<string, unknown> = { sku };
  if (start && end) {
    const range = `${start.text} & ${end.text}`;
    if (source === 'plan' || source === 'move') query.add_time = range;
    if (source === 'inventory') {
      query.sku_type = 1;
      query.action_time = range;
    }
  } else if (source === 'inventory') {
    query.sku_type = 1;
  }

  const { list: rows } = await queryList(route, query, {
    ...options,
    token,
    page,
    pageSize,
    maxPages,
  });

  if (source === 'plan' || source === 'move') {
    const scanOffset = pool ? pool.nextScanOffset() : 0;
    const grouped = await mapBounded(
      rows,
      async (row, index, signal) => {
        if (row.id == null || !row.confirmed_no) throw new CommandExecutionError('plan row missing id or confirmed_no');
        const fetched = poolSessions
          ? await withErpContext(
            { ...poolSessions[(scanOffset + index) % poolSessions.length]!, signal },
            () =>
              queryData(
                '/warehouse/sales-plan-order/view-detail',
                { id: row.id, confirmed_no: row.confirmed_no },
                { signal },
              ),
          )
          : await queryData(
            '/warehouse/sales-plan-order/view-detail',
            { id: row.id, confirmed_no: row.confirmed_no },
            { token, signal },
          );
        const detail = fetched.data;
        if (!Array.isArray(detail?.data)) throw new CommandExecutionError(`plan ${row.confirmed_no} returned no detail data`);
        return (detail.data as RowRecord[])
          .filter((entry) => String(entry?.sku ?? '').trim() === sku)
          .map(
            (item): SupplyEvidencePlanDetail => ({
              source,
              orderId: row.id,
              confirmedNo: row.confirmed_no,
              addTime: row.add_time,
              sku,
              plannedNum: item.num,
              detail: item,
            }),
          );
      },
      { concurrency: options.concurrency ?? 4, signal: options.signal, maxConcurrency: 6 },
    );
    return grouped.flat();
  }
  if (source === 'cargo') {
    return rows.filter((row) => String((row?.product_info as RowRecord | undefined)?.sku ?? '').trim() === sku);
  }
  return rows.filter((row) => String(row?.sku ?? '').trim() === sku);
}
