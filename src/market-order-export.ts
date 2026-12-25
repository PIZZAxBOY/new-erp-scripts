import fs from 'node:fs/promises';
import { z } from 'zod';
import {
  ArgumentError,
  CommandExecutionError,
  erpFetch,
  getBaseUrl,
  getErpSignal,
  positiveInteger,
  redactSensitiveText,
  requestJson,
  requiredString,
  resolveToken,
  type AuthTokenArgs,
} from './shared.ts';
import { enumValue, selectionValue } from './query.ts';
import { normalizeDateTime } from './sales-volume-ranking.ts';
import type { ErpAccountPool } from './account-pool.ts';
import { ensureOutputPathAvailable, resolveExportOutputPath } from './export-center.ts';
import { splitTimeRange } from './sales-account-pool.ts';
import { mergeXlsx } from './xlsx-merge.ts';

const EXPORT_ROUTE = '/marketing/market-order/export';
const DOWNLOAD_CENTER_ROUTE = '/settings/download-center/index';
const DOWNLOAD_FILE_ROUTE = '/settings/download-center/download-file';
const BUSY_PATTERN = /已存在(?:下载)?任务|请勿重复/;
const MAX_MARKET_ORDER_MERGE_BYTES = 128 * 1024 * 1024;

export type ExportFieldGroup =
  | 'basic'
  | 'product_info'
  | 'receinfo'
  | 'seller_info'
  | 'transaction_info'
  | 'warehouse_info';

export type GroupedExportFields = Record<ExportFieldGroup, string[]>;

export type GroupedExportFieldsInput = Partial<Record<ExportFieldGroup, string[]>>;

const GROUP_NAMES: readonly ExportFieldGroup[] = Object.freeze([
  'basic',
  'product_info',
  'receinfo',
  'seller_info',
  'transaction_info',
  'warehouse_info',
]);

export const FIELD_GROUPS: Readonly<Record<ExportFieldGroup, readonly string[]>> = Object.freeze({
  basic: Object.freeze([
    'id',
    'transaction_id',
    'auction_site',
    'auction_site_type',
    'domain',
    'item_no',
    'order_status',
    'list_date',
    'created_at',
    'paid_time',
    'confirmed_order_date',
    'wait_print_date',
    'ship_confirm_date',
    'wait_complete_date',
    'if_input_user',
    'is_merged',
    'label',
    'sys_remark',
  ]),
  product_info: Object.freeze([
    'sku_str',
    'qty_str',
    'product_name_str',
    'item_id_str',
    'item_title_str',
    'price',
    'product_basic_price_str',
    'img_url',
  ]),
  receinfo: Object.freeze([
    'country',
    'name',
  ]),
  seller_info: Object.freeze([
    'buyer_id',
    'buyer_name',
    'from_email',
    'note',
  ]),
  transaction_info: Object.freeze([
    'all_cost_money',
    'commission',
    'cost',
    'currency',
    'fee',
    'gross',
    'insurance_amount',
    'insure_cost',
    'item_price_str',
    'net',
    'payment_type',
    'shippingamt',
  ]),
  warehouse_info: Object.freeze([
    'convey_number',
    'declare_weight',
    'descript',
    'is_register',
    'order_stock_from',
    'scan_weight',
    'ship_remark',
    'ship_weight',
    'shipping_cost',
    'subscription_number',
    'track_number',
    'warehouse_currency',
  ]),
});

const FIELD_TO_GROUP = new Map<string, ExportFieldGroup>();
for (const group of GROUP_NAMES) {
  for (const field of FIELD_GROUPS[group]) FIELD_TO_GROUP.set(field, group);
}

export const DEFAULT_FIELDS: Readonly<Record<ExportFieldGroup, readonly string[]>> = Object.freeze({
  basic: Object.freeze(['id', 'transaction_id', 'auction_site', 'order_status', 'list_date', 'created_at']),
  product_info: Object.freeze(['sku_str', 'qty_str']),
  receinfo: Object.freeze(['country']),
  seller_info: Object.freeze(['buyer_id']),
  transaction_info: Object.freeze([]),
  warehouse_info: Object.freeze(['is_register', 'track_number']),
});

export interface MarketOrderExportPayload {
  is_merge: '0' | '1';
  export_field_basic: string[];
  export_field_product_info: string[];
  export_field_receinfo: string[];
  export_field_seller_info: string[];
  export_field_transaction_info: string[];
  export_field_warehouse_info: string[];
  search_params: Record<string, string>;
  type: '4';
}

export interface MarketOrderExportRequest {
  start: string;
  end: string;
  timeType: string;
  mergeCells: boolean;
  fields: GroupedExportFields;
  selectedFields: string[];
  searchParams: Record<string, string>;
  payload: MarketOrderExportPayload;
}

export interface MarketOrderExportProgress {
  stage: 'submitting' | 'waiting' | 'downloading';
  taskId: string;
  status: string;
  phase?: string;
}

export interface MarketOrderExportOptions extends AuthTokenArgs {
  startDate?: string;
  endDate?: string;
  timeType?: string;
  project?: string;
  status?: string | number;
  searchType?: string;
  searchValue?: string;
  transactionId?: string;
  mergeCells?: boolean;
  fields?: string[] | GroupedExportFieldsInput;
  pollMs?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  output?: string;
  outputPath?: string;
  pool?: ErpAccountPool;
  singleAccountDays?: number;
  beforeSubmit?: () => void | Promise<void>;
  onProgress?: (progress: MarketOrderExportProgress) => unknown | Promise<unknown>;
}

export interface MarketOrderDownloadCenterTask {
  id?: string | number;
  status?: string | number;
  route_url?: string;
  start_date?: string;
  end_date?: string;
  field_selects?: string;
  add_condition?: string;
  error_reason?: string;
  [key: string]: unknown;
}

export interface MarketOrderExportResult {
  taskId: string;
  taskIds?: string[];
  parts?: number;
  query: Record<string, string>;
  fields: GroupedExportFields;
  mergeCells: boolean;
  output?: string;
  outputPath?: string;
  bytes?: number;
  file?: Uint8Array;
}

function normalizeFieldName(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ArgumentError(`${label} must be a non-empty string`);
  const text = value.trim();
  if (!text || /[,\s\x00-\x1f]/.test(text)) {
    throw new ArgumentError(`${label} must be a non-empty ERP field name without whitespace or commas`);
  }
  return text;
}

export function normalizeExportFields(fields?: unknown): GroupedExportFields {
  const grouped = Object.fromEntries(GROUP_NAMES.map((group) => [group, [] as string[]])) as GroupedExportFields;
  if (fields === undefined) {
    for (const group of GROUP_NAMES) grouped[group] = [...DEFAULT_FIELDS[group]];
    return grouped;
  }
  const seen = new Set<string>();
  const addField = (group: ExportFieldGroup, rawField: unknown, label: string) => {
    const field = normalizeFieldName(rawField, label);
    if (seen.has(field)) throw new ArgumentError(`duplicate export field: ${field}`);
    seen.add(field);
    grouped[group].push(field);
  };
  if (Array.isArray(fields)) {
    if (fields.length === 0) throw new ArgumentError('fields must select at least one export field');
    for (let index = 0; index < fields.length; index += 1) {
      const field = normalizeFieldName(fields[index], `fields[${index}]`);
      const group = FIELD_TO_GROUP.get(field);
      if (!group) {
        throw new ArgumentError(
          `unknown export field "${field}" cannot be auto-grouped; pass fields as an object keyed by ${GROUP_NAMES.join('/')}`,
        );
      }
      addField(group, field, `fields[${index}]`);
    }
    return grouped;
  }
  if (!fields || typeof fields !== 'object') {
    throw new ArgumentError('fields must be an array of field names or an object keyed by export field group');
  }
  for (const [group, list] of Object.entries(fields as Record<string, unknown>)) {
    if (!GROUP_NAMES.includes(group as ExportFieldGroup)) {
      throw new ArgumentError(`unknown export field group: ${group} (expected one of: ${GROUP_NAMES.join(', ')})`);
    }
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new ArgumentError(`fields.${group} must be an array of field names`);
    for (let index = 0; index < list.length; index += 1) {
      addField(group as ExportFieldGroup, list[index], `fields.${group}[${index}]`);
    }
  }
  if (seen.size === 0) throw new ArgumentError('fields must select at least one export field');
  return grouped;
}

function flattenExportFields(grouped: GroupedExportFields): string[] {
  return GROUP_NAMES.flatMap((group) => grouped[group]);
}

export function buildExportRequest(options: MarketOrderExportOptions = {}): MarketOrderExportRequest {
  const start = normalizeDateTime(options.startDate, 'startDate', false);
  const end = normalizeDateTime(options.endDate, 'endDate', true);
  if (end.timestamp < start.timestamp) {
    throw new ArgumentError('endDate must be greater than or equal to startDate');
  }
  const timeType = enumValue(options.timeType, 'created_at', ['created_at', 'input_date'], 'timeType');
  const status = String(options.status ?? '');
  if (status !== '' && !/^-?\d+$/.test(status)) {
    throw new ArgumentError('status must be an ERP integer status code or an empty string');
  }
  if (options.mergeCells !== undefined && typeof options.mergeCells !== 'boolean') {
    throw new ArgumentError('mergeCells must be true or false');
  }
  const mergeCells = options.mergeCells ?? true;

  const searchParams: Record<string, string> = {
    search_type: '3',
    order_status: status,
    [timeType]: `${start.text} & ${end.text}`,
  };
  if (options.searchType !== undefined || options.searchValue !== undefined) {
    searchParams.search_type = enumValue(options.searchType, '3', ['1', '2', '3', '4', '5', '6'], 'searchType');
    searchParams.search_value = requiredString(options.searchValue, 'searchValue');
  }
  if (options.project !== undefined) searchParams.auction_site = selectionValue(options.project, 'project');
  if (options.transactionId !== undefined) searchParams.transaction_id = requiredString(options.transactionId, 'transactionId');

  const fields = normalizeExportFields(options.fields);
  const selectedFields = flattenExportFields(fields);
  const payload: MarketOrderExportPayload = {
    is_merge: mergeCells ? '0' : '1',
    export_field_basic: fields.basic,
    export_field_product_info: fields.product_info,
    export_field_receinfo: fields.receinfo,
    export_field_seller_info: fields.seller_info,
    export_field_transaction_info: fields.transaction_info,
    export_field_warehouse_info: fields.warehouse_info,
    search_params: searchParams,
    type: '4',
  };
  return { start: start.text, end: end.text, timeType, mergeCells, fields, selectedFields, searchParams, payload };
}

const fieldNameSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^,\s\x00-\x1f]+$/, 'field name must not contain whitespace, commas, or control characters');

const groupedFieldsSchema = z.strictObject({
  basic: z.array(fieldNameSchema).optional(),
  product_info: z.array(fieldNameSchema).optional(),
  receinfo: z.array(fieldNameSchema).optional(),
  seller_info: z.array(fieldNameSchema).optional(),
  transaction_info: z.array(fieldNameSchema).optional(),
  warehouse_info: z.array(fieldNameSchema).optional(),
});

export const schema = z
  .strictObject({
    startDate: z
      .string()
      .trim()
      .min(1)
      .describe('开始日期或时间（必填，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss；纯日期补 00:00:00）'),
    endDate: z
      .string()
      .trim()
      .min(1)
      .describe('结束日期或时间（必填，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss；纯日期补 23:59:59）'),
    timeType: z
      .enum(['created_at', 'input_date'])
      .default('created_at')
      .describe('时间维度：created_at（下单时间，默认）或 input_date（导入时间）'),
    project: z.string().optional().describe('ERP 项目代码，对应 auction_site'),
    status: z.string().default('').describe('ERP 订单状态代码；默认空白表示全部状态'),
    searchType: z
      .enum(['1', '2', '3', '4', '5', '6'])
      .optional()
      .describe('搜索类型：1跟踪号、2转单号、3系统单号（默认）、4红人编码、5邮箱、6 SKU；须配合 searchValue'),
    searchValue: z.string().optional().describe('搜索内容；按 ERP 原生搜索规则匹配'),
    transactionId: z.string().optional().describe('交易号，对应 transaction_id（不是系统单号）'),
    mergeCells: z
      .boolean()
      .default(true)
      .describe('是否合并同一订单单元格；默认 true（合并，ERP is_merge="0"），false 为不合并（is_merge="1"）'),
    fields: z
      .union([z.array(fieldNameSchema).min(1), groupedFieldsSchema])
      .optional()
      .describe(
        '导出字段：已知字段名数组（自动归入分组）或按 6 个分组（basic/product_info/receinfo/seller_info/transaction_info/warehouse_info）指定的对象（支持自定义 ERP 字段）；省略时使用默认核心字段',
      ),
  })
  .superRefine((value, context) => {
    try {
      buildExportRequest(value);
    } catch (error) {
      context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
    }
  });

function urlFor(route: string, params: Record<string, unknown> = {}): string {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

function sameFieldList(actual: unknown, expected: readonly string[]): boolean {
  if (actual === undefined || actual === null) return expected.length === 0;
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((item, index) => String(item) === expected[index]);
}

function sameFieldSelects(fieldSelects: unknown, expectedFields: readonly string[]): boolean {
  if (typeof fieldSelects !== 'string') return false;
  const actual = fieldSelects
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (actual.length !== expectedFields.length) return false;
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expectedFields].sort();
  return sortedActual.every((item, index) => item === sortedExpected[index]);
}

export function matchesTask(
  row: MarketOrderDownloadCenterTask | null | undefined,
  expected: MarketOrderExportRequest,
): boolean {
  if (!row || !row.id) return false;
  if (row.route_url !== EXPORT_ROUTE.slice(1)) return false;
  if (row.start_date !== expected.start || row.end_date !== expected.end) return false;
  if (!sameFieldSelects(row.field_selects, expected.selectedFields)) return false;
  let condition: Record<string, unknown>;
  try {
    if (typeof row.add_condition !== 'string') return false;
    const parsed: unknown = JSON.parse(row.add_condition);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    condition = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  // ERP rewrites submitted string type ("4") to numeric 1 in download-center add_condition; never compare type.
  if (String(condition.is_merge ?? '') !== String(expected.payload.is_merge)) return false;
  for (const group of GROUP_NAMES) {
    const key = `export_field_${group}` as keyof MarketOrderExportPayload;
    if (!sameFieldList(condition[key], expected.payload[key] as string[])) return false;
  }
  const actualSearch = condition.search_params;
  if (!actualSearch || typeof actualSearch !== 'object' || Array.isArray(actualSearch)) return false;
  const searchRecord = actualSearch as Record<string, unknown>;
  for (const [key, value] of Object.entries(expected.searchParams)) {
    if (String(searchRecord[key] ?? '') !== String(value)) return false;
  }
  for (const [key, value] of Object.entries(searchRecord)) {
    if (!(key in expected.searchParams) && value !== null && value !== undefined && value !== '') {
      return false;
    }
  }
  return true;
}

export function matchingTask(
  rows: MarketOrderDownloadCenterTask[],
  expected: MarketOrderExportRequest,
  previous: Set<string> = new Set(),
): MarketOrderDownloadCenterTask | undefined {
  const matches = rows.filter((row) => row?.id && !previous.has(String(row.id)) && matchesTask(row, expected));
  if (matches.length > 1) {
    throw new CommandExecutionError('ERP market order export has multiple matching new tasks');
  }
  return matches[0];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const erpSignal = getErpSignal();
  const effectiveSignal =
    signal && erpSignal && signal !== erpSignal ? AbortSignal.any([signal, erpSignal]) : (signal || erpSignal);
  if (effectiveSignal?.aborted) return Promise.reject(effectiveSignal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      effectiveSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(effectiveSignal?.reason);
    };
    effectiveSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchTasks(
  token: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<MarketOrderDownloadCenterTask[]> {
  const { data } = await requestJson(urlFor(DOWNLOAD_CENTER_ROUTE, { page: 1, pageSize: 100 }), {
    headers: { token },
    label: 'ERP 下载中心',
    timeoutMs,
    signal,
  });
  if (!Array.isArray(data?.list)) {
    throw new CommandExecutionError('ERP download center returned no task list');
  }
  return data.list as MarketOrderDownloadCenterTask[];
}

export async function main(options: MarketOrderExportOptions = {}): Promise<MarketOrderExportResult> {
  const request = buildExportRequest(options);
  const pollMs = positiveInteger(options.pollIntervalMs ?? options.pollMs, 3000, 'pollMs');
  const timeoutMs = positiveInteger(options.timeoutMs, 20 * 60_000, 'timeoutMs');
  const output = resolveExportOutputPath(options);
  if (output) {
    await ensureOutputPathAvailable(output);
  }

  if (options.pool) {
    const pool = options.pool;
    const poolSessions = await pool.sessions(options.signal);
    const shardCap = Math.min(poolSessions.length, pool.maxParallelExports);

    // Only shard across closed time intervals when mergeCells === false; mergeCells === true preserves Excel merged cells on one account.
    if (!request.mergeCells && shardCap >= 2) {
      const ranges = splitTimeRange(request.start, request.end, shardCap, options.singleAccountDays ?? 1);
      if (ranges.length >= 2) {
        const segmentResults = await Promise.allSettled(
          ranges.map((range, index) =>
            pool.runExport(
              ({ beforeSubmit }) =>
                main({
                  ...options,
                  startDate: range.start,
                  endDate: range.end,
                  pool: undefined,
                  token: undefined,
                  output: undefined,
                  outputPath: undefined,
                  beforeSubmit,
                  onProgress: (progress) =>
                    options.onProgress?.({
                      ...progress,
                      phase: `part ${index + 1}/${ranges.length}`,
                    }),
                }),
              { signal: options.signal },
            ),
          ),
        );
        const failed = segmentResults.find((item): item is PromiseRejectedResult => item.status === 'rejected');
        if (failed) {
          throw new CommandExecutionError(
            `Account pool: a market order export segment failed; no partial export returned (${redactSensitiveText(
              failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
            )})`,
          );
        }
        const completed = segmentResults.map((item) => (item as PromiseFulfilledResult<MarketOrderExportResult>).value);
        const partFiles = completed
          .map((item) => item.file)
          .filter((item): item is Uint8Array => item instanceof Uint8Array)
          .map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item)));
        const totalPartBytes = partFiles.reduce((sum, file) => sum + file.length, 0);
        if (totalPartBytes > MAX_MARKET_ORDER_MERGE_BYTES) {
          throw new CommandExecutionError(
            `ERP market order export merged segments exceed ${MAX_MARKET_ORDER_MERGE_BYTES} bytes; narrow the date range`,
          );
        }
        const merged = mergeXlsx(partFiles);
        if (!merged) {
          throw new CommandExecutionError('ERP market order export merge produced no workbook');
        }
        const taskIds = completed.map((item) => String(item.taskId)).filter(Boolean);
        if (output) {
          await fs.writeFile(output, merged, { flag: 'wx', mode: 0o600 });
          return {
            taskId: taskIds[0] || '',
            taskIds,
            parts: completed.length,
            query: request.searchParams,
            fields: request.fields,
            mergeCells: request.mergeCells,
            output,
            outputPath: output,
            bytes: merged.length,
          };
        }
        return {
          taskId: taskIds[0] || '',
          taskIds,
          parts: completed.length,
          query: request.searchParams,
          fields: request.fields,
          mergeCells: request.mergeCells,
          file: merged,
          bytes: merged.length,
        };
      }
    }

    return pool.runExport(
      ({ beforeSubmit }) =>
        main({
          ...options,
          pool: undefined,
          token: undefined,
          beforeSubmit,
        }),
      { signal: options.signal },
    );
  }

  const token = await resolveToken(options);
  const signal = options.signal;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new CommandExecutionError(`ERP market order export timed out after ${timeoutMs}ms`);
    return Math.max(1, Math.min(120_000, left));
  };
  const progress = async (stage: MarketOrderExportProgress['stage'], task?: MarketOrderDownloadCenterTask) =>
    options.onProgress?.({
      stage,
      taskId: task ? String(task.id) : '',
      status: String(task?.status ?? ''),
    });

  await progress('submitting');
  const previous = new Set((await fetchTasks(token, remaining(), signal)).map((row) => String(row.id)));
  await options.beforeSubmit?.();

  try {
    const submitted = await requestJson(urlFor(EXPORT_ROUTE), {
      method: 'POST',
      headers: {
        token,
        'Content-Type': 'application/json;charset=UTF-8',
      },
      body: JSON.stringify(request.payload),
      label: 'ERP 市场订单导出',
      timeoutMs: remaining(),
      signal,
    });
    if (BUSY_PATTERN.test(`${submitted?.msg || ''} ${submitted?.data?.msg || ''}`)) {
      throw Object.assign(
        new CommandExecutionError('ERP already has a running market order export; no new task was created'),
        { code: 'EXPORT_BUSY' },
      );
    }
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string } | null;
    if (err?.code === 'EXPORT_BUSY') throw error;
    if (BUSY_PATTERN.test(String(err?.message || ''))) {
      throw Object.assign(
        new CommandExecutionError('ERP already has a running market order export; no new task was created'),
        { code: 'EXPORT_BUSY' },
      );
    }
    throw error;
  }

  let task: MarketOrderDownloadCenterTask | undefined;
  let taskId: string | undefined;
  let lastStatus: string | undefined;
  let reportedWaiting = false;
  while (Date.now() < deadline) {
    const rows = await fetchTasks(token, remaining(), signal);
    if (taskId) {
      task = rows.find((row) => String(row.id) === taskId);
      if (!task) throw new CommandExecutionError('ERP market order export task disappeared from download center');
    } else {
      task = matchingTask(rows, request, previous);
      if (task) taskId = String(task.id);
    }
    if (Date.now() >= deadline) {
      throw new CommandExecutionError(`ERP market order export timed out after ${timeoutMs}ms`);
    }
    if (task) {
      const status = String(task.status ?? '');
      if (status === '3') break;
      if (status === '4') {
        throw new CommandExecutionError(
          `ERP market order export task ${task.id} failed: ${redactSensitiveText(task.error_reason || 'unknown reason', [token])}`,
        );
      }
      if (!reportedWaiting || lastStatus !== status) {
        await progress('waiting', task);
        reportedWaiting = true;
        lastStatus = status;
      }
    }
    const wait = Math.min(pollMs, Math.max(0, deadline - Date.now()));
    if (wait <= 0) break;
    await sleep(wait, signal);
  }
  if (String(task?.status) !== '3') {
    throw new CommandExecutionError(`ERP market order export timed out after ${timeoutMs}ms`);
  }

  await progress('downloading', task);
  const downloadTimeout = remaining();
  const downloadSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(downloadTimeout)])
    : AbortSignal.timeout(downloadTimeout);
  const response = await erpFetch(urlFor(DOWNLOAD_FILE_ROUTE, { id: task!.id }), {
    headers: { token },
    redirect: 'error',
    signal: downloadSignal,
  });
  if (response.status !== 200 || !/attachment/i.test(response.headers.get('content-disposition') || '')) {
    await response.body?.cancel().catch(() => {});
    throw new CommandExecutionError(`ERP market order export download failed: HTTP ${response.status}`);
  }
  const file = Buffer.from(await response.arrayBuffer());
  if (file.length < 2 || file.subarray(0, 2).toString() !== 'PK') {
    throw new CommandExecutionError('ERP market order export is not an XLSX file');
  }
  if (output) {
    await fs.writeFile(output, file, { flag: 'wx', mode: 0o600 });
  }
  return {
    taskId: String(task!.id),
    query: request.searchParams,
    fields: request.fields,
    mergeCells: request.mergeCells,
    ...(output ? { output, bytes: file.length } : { file }),
  };
}
