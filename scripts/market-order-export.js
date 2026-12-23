const fs = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const {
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
} = require('./shared.js');
const { enumValue, selectionValue } = require('./query.js');
const { normalizeDateTime } = require('./sales-volume-ranking.js');

const EXPORT_ROUTE = '/marketing/market-order/export';
const DOWNLOAD_CENTER_ROUTE = '/settings/download-center/index';
const DOWNLOAD_FILE_ROUTE = '/settings/download-center/download-file';
const BUSY_PATTERN = /已存在(?:下载)?任务|请勿重复/;

const GROUP_NAMES = Object.freeze([
  'basic',
  'product_info',
  'receinfo',
  'seller_info',
  'transaction_info',
  'warehouse_info',
]);

const FIELD_GROUPS = Object.freeze({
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

const FIELD_TO_GROUP = new Map();
for (const group of GROUP_NAMES) {
  for (const field of FIELD_GROUPS[group]) FIELD_TO_GROUP.set(field, group);
}

const DEFAULT_FIELDS = Object.freeze({
  basic: Object.freeze(['id', 'transaction_id', 'auction_site', 'order_status', 'list_date', 'created_at']),
  product_info: Object.freeze(['sku_str', 'qty_str']),
  receinfo: Object.freeze(['country']),
  seller_info: Object.freeze(['buyer_id']),
  transaction_info: Object.freeze([]),
  warehouse_info: Object.freeze(['is_register', 'track_number']),
});

function normalizeFieldName(value, label) {
  if (typeof value !== 'string') throw new ArgumentError(`${label} must be a non-empty string`);
  const text = value.trim();
  if (!text || /[,\s\x00-\x1f]/.test(text)) {
    throw new ArgumentError(`${label} must be a non-empty ERP field name without whitespace or commas`);
  }
  return text;
}

function normalizeExportFields(fields) {
  const grouped = Object.fromEntries(GROUP_NAMES.map((group) => [group, []]));
  if (fields === undefined) {
    for (const group of GROUP_NAMES) grouped[group] = [...DEFAULT_FIELDS[group]];
    return grouped;
  }
  const seen = new Set();
  const addField = (group, rawField, label) => {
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
  for (const [group, list] of Object.entries(fields)) {
    if (!GROUP_NAMES.includes(group)) {
      throw new ArgumentError(`unknown export field group: ${group} (expected one of: ${GROUP_NAMES.join(', ')})`);
    }
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new ArgumentError(`fields.${group} must be an array of field names`);
    for (let index = 0; index < list.length; index += 1) {
      addField(group, list[index], `fields.${group}[${index}]`);
    }
  }
  if (seen.size === 0) throw new ArgumentError('fields must select at least one export field');
  return grouped;
}

function flattenExportFields(grouped) {
  return GROUP_NAMES.flatMap((group) => grouped[group]);
}

function buildExportRequest(options = {}) {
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

  const searchParams = {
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
  const payload = {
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

const fieldNameSchema = z.string().trim().min(1)
  .regex(/^[^,\s\x00-\x1f]+$/, 'field name must not contain whitespace, commas, or control characters');
const groupedFieldsSchema = z.strictObject({
  basic: z.array(fieldNameSchema).optional(),
  product_info: z.array(fieldNameSchema).optional(),
  receinfo: z.array(fieldNameSchema).optional(),
  seller_info: z.array(fieldNameSchema).optional(),
  transaction_info: z.array(fieldNameSchema).optional(),
  warehouse_info: z.array(fieldNameSchema).optional(),
});

const schema = z.strictObject({
  startDate: z.string().trim().min(1).describe('开始日期或时间（必填，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss；纯日期补 00:00:00）'),
  endDate: z.string().trim().min(1).describe('结束日期或时间（必填，YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss；纯日期补 23:59:59）'),
  timeType: z.enum(['created_at', 'input_date']).default('created_at').describe('时间维度：created_at（下单时间，默认）或 input_date（导入时间）'),
  project: z.string().optional().describe('ERP 项目代码，对应 auction_site'),
  status: z.string().default('').describe('ERP 订单状态代码；默认空白表示全部状态'),
  searchType: z.enum(['1', '2', '3', '4', '5', '6']).optional().describe('搜索类型：1跟踪号、2转单号、3系统单号（默认）、4红人编码、5邮箱、6 SKU；须配合 searchValue'),
  searchValue: z.string().optional().describe('搜索内容；按 ERP 原生搜索规则匹配'),
  transactionId: z.string().optional().describe('交易号，对应 transaction_id（不是系统单号）'),
  mergeCells: z.boolean().default(true).describe('是否合并同一订单单元格；默认 true（合并，ERP is_merge="0"），false 为不合并（is_merge="1"）'),
  fields: z.union([z.array(fieldNameSchema).min(1), groupedFieldsSchema]).optional()
    .describe('导出字段：已知字段名数组（自动归入分组）或按 6 个分组（basic/product_info/receinfo/seller_info/transaction_info/warehouse_info）指定的对象（支持自定义 ERP 字段）；省略时使用默认核心字段'),
}).superRefine((value, context) => {
  try {
    buildExportRequest(value);
  } catch (error) {
    context.addIssue({ code: 'custom', message: error.message });
  }
});

function urlFor(route, params = {}) {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

function sameFieldList(actual, expected) {
  if (actual === undefined || actual === null) return expected.length === 0;
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((item, index) => String(item) === expected[index]);
}

function sameFieldSelects(fieldSelects, expectedFields) {
  if (typeof fieldSelects !== 'string') return false;
  const actual = fieldSelects.split(',').map((item) => item.trim()).filter(Boolean);
  if (actual.length !== expectedFields.length) return false;
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expectedFields].sort();
  return sortedActual.every((item, index) => item === sortedExpected[index]);
}

function matchesTask(row, expected) {
  if (!row || !row.id) return false;
  if (row.route_url !== EXPORT_ROUTE.slice(1)) return false;
  if (row.start_date !== expected.start || row.end_date !== expected.end) return false;
  if (!sameFieldSelects(row.field_selects, expected.selectedFields)) return false;
  let condition;
  try {
    if (typeof row.add_condition !== 'string') return false;
    condition = JSON.parse(row.add_condition);
  } catch {
    return false;
  }
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
  // ERP rewrites submitted string type ("4") to numeric 1 in download-center add_condition; never compare type.
  if (String(condition.is_merge ?? '') !== String(expected.payload.is_merge)) return false;
  for (const group of GROUP_NAMES) {
    const key = `export_field_${group}`;
    if (!sameFieldList(condition[key], expected.payload[key])) return false;
  }
  const actualSearch = condition.search_params;
  if (!actualSearch || typeof actualSearch !== 'object' || Array.isArray(actualSearch)) return false;
  for (const [key, value] of Object.entries(expected.searchParams)) {
    if (String(actualSearch[key] ?? '') !== String(value)) return false;
  }
  for (const [key, value] of Object.entries(actualSearch)) {
    if (!(key in expected.searchParams) && value !== null && value !== undefined && value !== '') {
      return false;
    }
  }
  return true;
}

function matchingTask(rows, expected, previous = new Set()) {
  const matches = rows.filter((row) => row?.id && !previous.has(String(row.id)) && matchesTask(row, expected));
  if (matches.length > 1) {
    throw new CommandExecutionError('ERP market order export has multiple matching new tasks');
  }
  return matches[0];
}

function sleep(ms, signal) {
  const erpSignal = getErpSignal();
  const effectiveSignal = signal && erpSignal && signal !== erpSignal
    ? AbortSignal.any([signal, erpSignal])
    : (signal || erpSignal);
  if (effectiveSignal?.aborted) return Promise.reject(effectiveSignal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      effectiveSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(effectiveSignal.reason);
    };
    effectiveSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchTasks(token, timeoutMs, signal) {
  const { data } = await requestJson(urlFor(DOWNLOAD_CENTER_ROUTE, { page: 1, pageSize: 100 }), {
    headers: { token },
    label: 'ERP 下载中心',
    timeoutMs,
    signal,
  });
  if (!Array.isArray(data?.list)) {
    throw new CommandExecutionError('ERP download center returned no task list');
  }
  return data.list;
}

async function main(options = {}) {
  const request = buildExportRequest(options);
  const pollMs = positiveInteger(options.pollMs, 3000, 'pollMs');
  const timeoutMs = positiveInteger(options.timeoutMs, 20 * 60_000, 'timeoutMs');
  const output = options.output ? path.resolve(requiredString(options.output, 'output')) : null;
  if (output) {
    try {
      await fs.access(output);
      throw new ArgumentError(`output already exists: ${output}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const token = await resolveToken(options);
  const signal = options.signal;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new CommandExecutionError(`ERP market order export timed out after ${timeoutMs}ms`);
    return Math.max(1, Math.min(120_000, left));
  };
  const progress = async (stage, task) => options.onProgress?.({
    stage,
    taskId: task ? String(task.id) : '',
    status: String(task?.status ?? ''),
  });

  await progress('submitting');
  const previous = new Set((await fetchTasks(token, remaining(), signal)).map((row) => String(row.id)));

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
  } catch (error) {
    if (error?.code === 'EXPORT_BUSY') throw error;
    if (BUSY_PATTERN.test(String(error?.message || ''))) {
      throw Object.assign(
        new CommandExecutionError('ERP already has a running market order export; no new task was created'),
        { code: 'EXPORT_BUSY' },
      );
    }
    throw error;
  }

  let task;
  let taskId;
  let lastStatus;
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
  const response = await erpFetch(urlFor(DOWNLOAD_FILE_ROUTE, { id: task.id }), {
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
    taskId: String(task.id),
    query: request.searchParams,
    fields: request.fields,
    mergeCells: request.mergeCells,
    ...(output ? { output, bytes: file.length } : { file }),
  };
}

module.exports = {
  main,
  schema,
  buildExportRequest,
  normalizeExportFields,
  matchesTask,
  matchingTask,
  FIELD_GROUPS,
  DEFAULT_FIELDS,
};
