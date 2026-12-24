import { z } from 'zod';
import {
  ArgumentError,
  getBaseUrl,
  loginToken,
  normalizeBaseUrl,
  requestJson,
  resolveToken,
  withErpContext,
  type AuthTokenArgs,
} from './shared.ts';
import { queryData, queryList, type RowRecord } from './query.ts';
import { failure } from './mcp-job-store.ts';

const projectCode = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/);
const positiveId = z.union([z.number().int().positive(), z.string().trim().regex(/^[1-9]\d*$/)]);

const transactionLocks = new Map<string, Promise<void>>();

function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

async function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) throw signal.reason;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function withTransactionLock<T>(
  key: string,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = transactionLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current, () => current);
  transactionLocks.set(key, tail);

  try {
    await awaitWithAbort(previous, signal);
    if (signal?.aborted) throw signal.reason;
    return await operation();
  } finally {
    release();
    if (transactionLocks.get(key) === tail) {
      transactionLocks.delete(key);
    }
  }
}

export const schema = z.strictObject({
  project: projectCode.describe('ERP 项目代码（如 JY / YS / HX / OG），对应 auction_site'),
  platform: z.string().trim().min(1).max(64).describe('平台名称（如 Shopify / Market / AliExpress），对应 auction_site_type'),
  orderId: z
    .union([z.number().int().nonnegative(), z.string().trim().regex(/^\d+$/)])
    .default('0')
    .describe('ERP 系统单号；无关联 ERP 订单时默认 "0"'),
  transactionId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\r\n\t]+$/)
    .describe('交易号（如 PayPal Transaction ID），对应 transaction_id'),
  money: z
    .union([z.number().finite().positive(), z.string().trim().regex(/^\d+(?:\.\d{1,2})?$/)])
    .refine((value) => Number(value) > 0, 'money must be positive')
    .refine(
      (value) => (typeof value === 'number' ? Math.round(value * 100) / 100 === value : true),
      'money must have at most 2 decimal places',
    )
    .describe('佣金金额（正数，最多两位小数；PayPal 批量付款按含手续费总额录入）'),
  currency: z.string().trim().min(1).max(16).describe('币种代码（如 USD / JPY / CNY / EUR），对应 currency'),
  payType: z.string().trim().min(1).max(64).describe('支付方式（如 paypal / Payoneer / 个人报销），对应 pay_type'),
  payDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(isCalendarDate, 'payDate must be a valid YYYY-MM-DD calendar date')
    .describe('交易时间，格式 YYYY-MM-DD，对应 pay_date'),
  useGroup: z.string().trim().min(1).max(64).describe('类型（如 外联 / 社媒 / 广告），对应 use_group'),
  useType: z.string().trim().min(1).max(64).describe('细分（如 联盟佣金 / 测评 / 刷单），对应 use_type'),
  sharedProjects: z
    .array(projectCode)
    .min(1)
    .max(20)
    .optional()
    .describe('佣金分摊项目列表，对应 other_company（逗号拼接）；省略时默认 [project]'),
  remark: z.string().trim().max(1000).default('').describe('备注，对应 remark'),
  allowDuplicate: z
    .boolean()
    .default(false)
    .describe('默认 false：ERP 已存在完全相同 transactionId 时拒绝提交'),
  dryRun: z
    .boolean()
    .default(true)
    .describe('默认预览。核对预览后将此项设为 false 以提交佣金记录'),
});

export type CommissionCreateInput = z.input<typeof schema>;
export type CommissionCreateParams = z.infer<typeof schema>;
export type CommissionCreateOptions = CommissionCreateInput & AuthTokenArgs;

export interface CommissionCreatePayload {
  auction_site: string;
  auction_site_type: string;
  order_id: string;
  transaction_id: string;
  money: string;
  currency: string;
  pay_type: string;
  pay_date: string;
  use_group: string;
  use_type: string;
  other_company: string;
  remark: string;
}

export interface ExistingCommissionSummary {
  id: string;
  orderId: string;
  transactionId: string;
  money: string;
  currency: string;
  project: string;
  platform: string;
  payType: string;
  payDate: string;
  useGroup: string;
  useType: string;
  remark: string;
  verifiedText: string;
  addTime: string;
}

export interface CommissionCreateDryRunResult {
  dryRun: true;
  payload: CommissionCreatePayload;
  duplicateCount: number;
  duplicates: ExistingCommissionSummary[];
  wouldBlock: boolean;
}

export interface CommissionCreateSubmitResult {
  dryRun: false;
  recordId: string;
  verifiedByReadback: true;
  payload: CommissionCreatePayload;
  record: ExistingCommissionSummary;
}

export type CommissionCreateResult = CommissionCreateDryRunResult | CommissionCreateSubmitResult;

export interface CommissionCreateProgress {
  stage: 'submitting' | 'submitted' | 'unconfirmed';
  project: string;
  commission?: {
    transactionId: string;
    recordId: string | null;
  };
}

export interface CommissionCreateContext {
  onProgress?: (progress: CommissionCreateProgress) => unknown | Promise<unknown>;
}

interface AuctionSiteOption {
  company_code?: unknown;
  detail?: unknown;
}

interface CommissionSelectedOptions {
  auction_site?: unknown;
  pay_type?: unknown;
  use_group?: unknown;
  use_type?: unknown;
  currency_list?: unknown;
}

function summarizeRow(row: RowRecord): ExistingCommissionSummary {
  return {
    id: String(row.id ?? ''),
    orderId: String(row.order_id ?? ''),
    transactionId: String(row.transaction_id ?? ''),
    money: String(row.money ?? ''),
    currency: String(row.currency ?? ''),
    project: String(row.auction_site ?? ''),
    platform: String(row.auction_site_type ?? ''),
    payType: String(row.pay_type ?? ''),
    payDate: String(row.pay_date ?? ''),
    useGroup: String(row.use_group ?? ''),
    useType: String(row.use_type ?? ''),
    remark: String(row.remark ?? ''),
    verifiedText: String(row.is_verified_text ?? ''),
    addTime: String(row.add_time ?? ''),
  };
}

function matchChoice(input: string, choices: string[], label: string, caseInsensitive = true): string {
  const trimmed = input.trim();
  const exact = choices.find((item) => item === trimmed);
  if (exact !== undefined) return exact;
  if (caseInsensitive) {
    const lower = trimmed.toLowerCase();
    const matched = choices.find((item) => item.toLowerCase() === lower);
    if (matched !== undefined) return matched;
  }
  throw failure(
    'COMMISSION_PREPARATION_FAILED',
    `${label} "${trimmed}" 不在 ERP 可选列表中（可选：${choices.join(', ')}）。`,
  );
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw failure('COMMISSION_PREPARATION_FAILED', `ERP 佣金选项缺少 ${label} 列表。`);
  }
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function currencyList(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw failure('COMMISSION_PREPARATION_FAILED', 'ERP 佣金选项缺少 currency_list。');
  }
  return Object.keys(value as Record<string, unknown>)
    .map((key) => key.trim())
    .filter((key) => /^[A-Za-z$]+$/.test(key));
}

function formatMoney(value: number | string): string {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw failure('COMMISSION_PREPARATION_FAILED', '佣金金额必须为正数。');
  }
  return num.toFixed(2);
}

function extractRecordId(data: unknown): string | null {
  const direct = positiveId.safeParse(data);
  if (direct.success) return String(direct.data);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const nested = positiveId.safeParse((data as Record<string, unknown>).id);
    if (nested.success) return String(nested.data);
  }
  return null;
}

function uncertainFailure(
  message: string,
  details: { transactionId: string; recordId: string | null; stage: 'submit' | 'readback' },
): Error {
  return Object.assign(failure('COMMISSION_RESULT_UNCERTAIN', message), details);
}

async function withResolvedAuth<T>(
  auth: AuthTokenArgs,
  operation: (token: string) => Promise<T>,
): Promise<T> {
  const explicitToken = String(auth.token ?? '').trim();
  const hasUsername = Boolean(String(auth.username ?? '').trim());
  const hasPassword = Boolean(String(auth.password ?? '').trim());

  if (explicitToken || hasUsername || hasPassword) {
    if (!explicitToken && (!hasUsername || !hasPassword)) {
      throw new ArgumentError('username and password must both be provided when overriding ERP credentials');
    }
    const baseUrl = normalizeBaseUrl(getBaseUrl());
    const token = explicitToken
      || (
        await withErpContext(
          { baseUrl, signal: auth.signal },
          () => loginToken({ username: auth.username, password: auth.password, signal: auth.signal }),
        )
      ).token;
    return withErpContext({ baseUrl, token, signal: auth.signal }, () => operation(token));
  }

  const token = await resolveToken(auth);
  return operation(token);
}

async function plan(
  params: CommissionCreateParams,
  token: string,
  signal?: AbortSignal,
): Promise<{
  payload: CommissionCreatePayload;
  duplicates: ExistingCommissionSummary[];
}> {
  const { data } = await queryData(
    '/marketing/commission-management/list',
    { page: 1, pageSize: 1 },
    { token, signal },
  );
  const selected = data.selected_options as CommissionSelectedOptions | undefined;
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) {
    throw failure('COMMISSION_PREPARATION_FAILED', 'ERP 未返回佣金下拉选项 selected_options。');
  }
  if (!Array.isArray(selected.auction_site)) {
    throw failure('COMMISSION_PREPARATION_FAILED', 'ERP 佣金选项缺少 auction_site 列表。');
  }

  const sites = (selected.auction_site as AuctionSiteOption[])
    .map((entry) => ({
      code: String(entry?.company_code ?? '').trim(),
      platforms: Array.isArray(entry?.detail)
        ? entry.detail.map((item) => String(item ?? '').trim()).filter(Boolean)
        : [],
    }))
    .filter((entry) => entry.code);

  const siteCodes = sites.map((site) => site.code);
  const project = matchChoice(params.project, siteCodes, '项目 (project)');
  const siteOption = sites.find((site) => site.code === project)!;
  const platform = matchChoice(params.platform, siteOption.platforms, `项目 ${project} 的平台 (platform)`);
  const currency = matchChoice(params.currency, currencyList(selected.currency_list), '币种 (currency)');
  const payType = matchChoice(params.payType, stringList(selected.pay_type, 'pay_type'), '支付方式 (payType)');
  const useGroup = matchChoice(params.useGroup, stringList(selected.use_group, 'use_group'), '类型 (useGroup)', false);
  const useType = matchChoice(params.useType, stringList(selected.use_type, 'use_type'), '细分 (useType)', false);

  const rawShared = params.sharedProjects?.length ? params.sharedProjects : [project];
  const sharedProjects = [...new Set(rawShared.map((item) => matchChoice(item, siteCodes, '佣金分摊项目 (sharedProjects)')))];

  const payload: CommissionCreatePayload = {
    auction_site: project,
    auction_site_type: platform,
    order_id: String(params.orderId),
    transaction_id: params.transactionId,
    money: formatMoney(params.money),
    currency,
    pay_type: payType,
    pay_date: params.payDate,
    use_group: useGroup,
    use_type: useType,
    other_company: sharedProjects.join(','),
    remark: params.remark,
  };

  const { list } = await queryList(
    '/marketing/commission-management/list',
    { transaction_id: params.transactionId },
    { token, signal, page: 1, pageSize: 100, fetchAll: true },
  );
  const duplicates = list
    .filter((row) => String(row.transaction_id ?? '').trim() === params.transactionId)
    .map(summarizeRow);

  return { payload, duplicates };
}

async function submitWithVerification(
  params: CommissionCreateParams,
  token: string,
  signal: AbortSignal | undefined,
  onProgress?: CommissionCreateContext['onProgress'],
): Promise<CommissionCreateSubmitResult> {
  const { payload, duplicates } = await plan(params, token, signal);
  const wouldBlock = duplicates.length > 0 && !params.allowDuplicate;
  if (wouldBlock) {
    const existingIds = duplicates.map((item) => item.id).filter(Boolean).join(', ');
    throw failure(
      'COMMISSION_DUPLICATE',
      `ERP 已存在相同交易号 ${params.transactionId} 的佣金记录（ID: ${existingIds || '未知'}）。如需重复录入请显式传 allowDuplicate=true。`,
    );
  }

  const existingIds = new Set(duplicates.map((item) => item.id).filter(Boolean));
  const route = '/marketing/commission-management/create';
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);

  await onProgress?.({ stage: 'submitting', project: payload.auction_site });
  let directId: string | null = null;
  try {
    const json = await requestJson(url.href, {
      method: 'POST',
      headers: { token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      label: route,
      signal,
      retryAuth: false,
    });
    if (json?.code !== undefined && Number(json.code) !== 200) {
      throw new Error('Missing ERP success code');
    }
    directId = extractRecordId(json?.data);
  } catch {
    await onProgress?.({
      stage: 'unconfirmed',
      project: payload.auction_site,
      commission: { transactionId: payload.transaction_id, recordId: null },
    });
    throw uncertainFailure(
      `佣金记录（transactionId=${payload.transaction_id}）提交未确认。请先调用 commission_list 按交易号核对 ERP，再决定是否重试。`,
      { transactionId: payload.transaction_id, recordId: null, stage: 'submit' },
    );
  }

  let matchedRecord: ExistingCommissionSummary | null = null;
  let readbackError: unknown;
  try {
    const { list } = await queryList(
      '/marketing/commission-management/list',
      { transaction_id: payload.transaction_id },
      { token, signal, page: 1, pageSize: 100, fetchAll: true },
    );
    const exactMatches = list
      .filter((row) => String(row.transaction_id ?? '').trim() === payload.transaction_id)
      .map(summarizeRow);
    matchedRecord =
      (directId ? exactMatches.find((row) => row.id === directId) : undefined)
      ?? exactMatches.find((row) => row.id && !existingIds.has(row.id))
      ?? null;
  } catch (error) {
    readbackError = error;
  }

  if (!matchedRecord || !matchedRecord.id) {
    const recordId = directId;
    await onProgress?.({
      stage: 'unconfirmed',
      project: payload.auction_site,
      commission: { transactionId: payload.transaction_id, recordId },
    });
    const idHint = recordId ? `，提交响应返回 ID=${recordId}` : '';
    const reason = readbackError ? '回读请求失败' : '回读未找到新增记录';
    throw uncertainFailure(
      `佣金记录（transactionId=${payload.transaction_id}${idHint}）已收到提交响应但${reason}，状态未确认。请先调用 commission_list 核对 ERP，切勿盲目重试。`,
      { transactionId: payload.transaction_id, recordId, stage: 'readback' },
    );
  }

  const recordId = directId ?? matchedRecord.id;
  await onProgress?.({
    stage: 'submitted',
    project: payload.auction_site,
    commission: { transactionId: payload.transaction_id, recordId },
  });

  return {
    dryRun: false,
    recordId,
    verifiedByReadback: true,
    payload,
    record: matchedRecord,
  };
}

export async function main(
  input: CommissionCreateOptions,
  { onProgress }: CommissionCreateContext = {},
): Promise<CommissionCreateResult> {
  const { token: inputToken, username, password, signal, ...rawParams } = input;
  const params = schema.parse(rawParams);

  return withResolvedAuth({ token: inputToken, username, password, signal }, async (token) => {
    if (params.dryRun) {
      const { payload, duplicates } = await plan(params, token, signal);
      return {
        dryRun: true,
        payload,
        duplicateCount: duplicates.length,
        duplicates,
        wouldBlock: duplicates.length > 0 && !params.allowDuplicate,
      };
    }

    const lockKey = `${normalizeBaseUrl(getBaseUrl())}\0${params.transactionId}`;
    return withTransactionLock(lockKey, signal, () => submitWithVerification(params, token, signal, onProgress));
  });
}
