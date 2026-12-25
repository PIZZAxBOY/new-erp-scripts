import { withErpContext, CommandExecutionError, type ErpContextInput } from './shared.ts';
import { normalizeDateTime } from './sales-volume-ranking.ts';
import { parseSalesCsv, type SalesCsvPeriodRow } from './sales-volume-csv.ts';
import type { ErpAccountPool } from './account-pool.ts';

export interface SplitRange {
  start: string;
  end: string;
}

export interface SalesRowLike {
  sku: string | null;
  sales_sum: number;
  auction_site?: string | null;
  auction_site_type?: string | null;
  name_cn?: string | null;
  catalog_name_cn?: string | null;
  mean?: number | null;
  country_cn?: string | null;
  image_url?: string | null;
  full_image_url?: string | null;
  statistics_rows: SalesCsvPeriodRow[];
  csv?: Record<string, string>;
}

export interface SalesExportPart {
  start: string;
  end: string;
  rows: SalesRowLike[];
}

export interface SplitWorkerContext {
  session: ErpContextInput;
  range: SplitRange;
  index: number;
  count: number;
  beforeSubmit: () => Promise<void>;
}

export interface CreateSplitOptions {
  pool?: ErpAccountPool;
  getSessions?: () => Promise<ErpContextInput[]> | ErpContextInput[];
  maxParallelExports?: number;
  singleAccountDays?: number;
  isActive?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  failureMessage?: string;
}

export interface SplitInvocationOptions {
  accounts?: number;
  signal?: AbortSignal;
}

export type SplitFunction = <T>(
  start: string,
  end: string,
  worker: (context: SplitWorkerContext) => Promise<T> | T,
  options?: SplitInvocationOptions,
) => Promise<T[]>;

export interface SalesExportQuery extends Record<string, unknown> {
  aggregate_by?: string;
  date_dimension?: string;
  date_range?: string;
  auction_site?: string;
}

export interface PoolDownloadOptions {
  token?: string;
  query: SalesExportQuery;
  start: string;
  end: string;
  onProgress?: (progress: Record<string, unknown>) => unknown | Promise<unknown>;
  beforeSubmit?: () => Promise<void>;
  [key: string]: unknown;
}

export interface PoolDownloadResult {
  taskId: string | number;
  taskIds?: string[];
  file?: Uint8Array;
  fileIdentity?: string | null;
  rows?: SalesRowLike[];
  parts?: number;
  fetchedAt?: number;
  cache?: Record<string, unknown>;
  localData?: Record<string, unknown>;
}

export interface CreatePoolOptions extends Omit<CreateSplitOptions, 'failureMessage'> {
  scope?: unknown;
  download: (options: PoolDownloadOptions) => Promise<PoolDownloadResult>;
}

function invalid(message: string): CommandExecutionError {
  return new CommandExecutionError(`Account pool: ${message}`);
}

export function normalizeParallelExports(value: unknown = 3): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 32) {
    throw invalid('maxParallelExports must be an integer from 1 to 32');
  }
  return value;
}

const format = (timestamp: number): string => new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ');

export function normalizeSingleAccountDays(value: unknown = 31): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 366) {
    throw invalid('singleAccountDays must be an integer from 1 to 366');
  }
  return value;
}

export function splitMonths(start: string, end: string, count: number, singleAccountDays = 31): SplitRange[] {
  normalizeSingleAccountDays(singleAccountDays);
  const from = normalizeDateTime(start, 'startDate', false).timestamp;
  const to = normalizeDateTime(end, 'endDate', true).timestamp;
  if (to < from || !Number.isSafeInteger(count) || count < 1) throw invalid('invalid split range or account count');
  const first = new Date(from);
  const last = new Date(to);
  const months = (last.getUTCFullYear() - first.getUTCFullYear()) * 12 + last.getUTCMonth() - first.getUTCMonth() + 1;
  if (months > 1200) throw invalid('date range exceeds 100 years');
  const duration = to + 1000 - from;
  const minimum = 14 * 86400000;
  const candidates: number[] = [];
  for (let i = 1; i < months; i++) {
    const boundary = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 1);
    if (boundary - from >= minimum && to + 1000 - boundary >= minimum) candidates.push(boundary);
  }
  const size = duration <= singleAccountDays * 86400000 ? 1 : Math.min(count, candidates.length + 1);
  const boundaries = [from];
  let next = 0;
  for (let i = 1; i < size; i++) {
    const target = from + (duration * i) / size;
    const lastIndex = candidates.length - (size - i);
    let chosen = next;
    for (let j = next + 1; j <= lastIndex; j++) {
      if (Math.abs(candidates[j] - target) < Math.abs(candidates[chosen] - target)) chosen = j;
    }
    boundaries.push(candidates[chosen]);
    next = chosen + 1;
  }
  boundaries.push(to + 1000);
  return Array.from({ length: size }, (_, i) => ({
    start: format(boundaries[i]),
    end: format(boundaries[i + 1] - 1000),
  }));
}

export function monthLabels(start: string, end: string): string[] {
  const from = new Date(`${start.slice(0, 10)}T00:00:00Z`);
  const until = end.slice(0, 7);
  const labels: string[] = [];
  let value = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1);
  while (new Date(value).toISOString().slice(0, 7) <= until) {
    labels.push(new Date(value).toISOString().slice(0, 7));
    const d = new Date(value);
    value = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return labels;
}

function monthLabel(value: string): string {
  const match = /^(\d{4})(?:-(\d{2})|年(\d{1,2})月)$/.exec(value);
  if (!match) throw invalid('CSV must contain monthly period columns');
  const month = Number(match[2] || match[3]);
  if (month < 1 || month > 12) throw invalid('invalid monthly period');
  return `${match[1]}-${String(month).padStart(2, '0')}`;
}

function add(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(a + b)) {
    throw invalid('non-integer or unsafe sales total');
  }
  return a + b;
}

function rowIdentity(row: SalesRowLike, aggregate: string): string {
  if (aggregate === 'platform') {
    if (!row.auction_site_type) throw invalid('missing or duplicate platform within a segment');
    return row.auction_site_type;
  }
  if (aggregate === 'sku-platform') {
    if (!row.sku || !row.auction_site_type) throw invalid('missing or duplicate SKU within a segment');
    return `${row.sku}\0${row.auction_site_type}`;
  }
  if (!row.sku) throw invalid('missing or duplicate SKU within a segment');
  return row.sku;
}

export function mergeParts(parts: SalesExportPart[], dimension?: string, aggregate = 'sku'): SalesRowLike[] {
  const merged = new Map<string, SalesRowLike & { periods: Map<string, number> }>();
  const covered = new Set<string>();
  for (const part of parts) {
    const expected = monthLabels(part.start, part.end);
    for (const month of expected) {
      if (covered.has(month)) throw invalid('overlapping split periods');
      covered.add(month);
    }
    const seen = new Set<string>();
    for (const row of part.rows) {
      const identity = rowIdentity(row, aggregate);
      if (seen.has(identity)) {
        throw invalid(
          aggregate === 'platform' ? 'missing or duplicate platform within a segment' : 'missing or duplicate SKU within a segment',
        );
      }
      seen.add(identity);
      const periods = new Map<string, number>();
      let sum = 0;
      for (const p of row.statistics_rows) {
        const label = monthLabel(p.date);
        if (periods.has(label) || !expected.includes(label)) throw invalid('duplicate or unexpected CSV period');
        periods.set(label, p.value);
        sum = add(sum, p.value);
      }
      if (periods.size !== expected.length || sum !== row.sales_sum) throw invalid('missing periods or subtotal mismatch');
      let result = merged.get(identity);
      if (!result) {
        result = { ...row, sales_sum: 0, mean: null, csv: undefined, periods: new Map<string, number>() };
        merged.set(identity, result);
      }
      result.sales_sum = add(result.sales_sum, row.sales_sum);
      for (const [month, value] of periods) result.periods.set(month, value);
    }
  }
  const months = [...covered].sort();
  return [...merged.values()].map(({ periods, ...row }) => {
    const values = new Map<string, number>();
    for (const month of months) {
      const label = dimension === 'yearly' ? month.slice(0, 4) : month;
      values.set(label, add(values.get(label) || 0, periods.get(month) || 0));
    }
    return { ...row, statistics_rows: [...values].map(([date, value]) => ({ date, value })) };
  });
}

export function splitTimeRange(
  start: string,
  end: string,
  count: number,
  singleAccountDays = 1,
): SplitRange[] {
  normalizeSingleAccountDays(singleAccountDays);
  const from = normalizeDateTime(start, 'startDate', false).timestamp;
  const to = normalizeDateTime(end, 'endDate', true).timestamp;
  if (to < from || !Number.isSafeInteger(count) || count < 1) {
    throw invalid('invalid split range or account count');
  }
  const totalSeconds = Math.floor((to - from) / 1000) + 1;
  const singleThresholdSeconds = singleAccountDays * 86_400;
  if (count === 1 || totalSeconds <= singleThresholdSeconds) {
    return [{ start: format(from), end: format(to) }];
  }
  const minSegmentSeconds = 86_400;
  const segments = Math.min(count, Math.max(1, Math.floor(totalSeconds / minSegmentSeconds)));
  if (segments <= 1) {
    return [{ start: format(from), end: format(to) }];
  }
  const boundaries: number[] = [from];
  for (let i = 1; i < segments; i += 1) {
    const offsetSeconds = Math.floor((totalSeconds * i) / segments);
    boundaries.push(from + offsetSeconds * 1000);
  }
  boundaries.push(to + 1000);
  return Array.from({ length: segments }, (_, i) => ({
    start: format(boundaries[i]!),
    end: format(boundaries[i + 1]! - 1000),
  }));
}

export function createSplit({
  pool,
  getSessions,
  maxParallelExports,
  singleAccountDays,
  isActive = () => true,
  now = Date.now,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  failureMessage = 'a segment failed; no partial export returned',
}: CreateSplitOptions): SplitFunction {
  if (!pool && !getSessions) throw invalid('pool or getSessions is required');
  const concurrency = normalizeParallelExports(
    maxParallelExports !== undefined ? maxParallelExports : pool?.maxParallelExports,
  );
  const smallRangeDays = normalizeSingleAccountDays(singleAccountDays);
  let gate = Promise.resolve();
  let nextSubmit = 0;
  function localBeforeSubmit(): Promise<void> {
    const pending = gate.then(async () => {
      while (now() < nextSubmit) await sleep(nextSubmit - now());
      if (!isActive()) throw invalid('service is shutting down; no new export submitted');
      nextSubmit = now() + 3000;
    });
    gate = pending.catch(() => {});
    return pending;
  }
  return async function split<T>(
    start: string,
    end: string,
    worker: (context: SplitWorkerContext) => Promise<T> | T,
    { accounts = 1, signal }: SplitInvocationOptions = {},
  ): Promise<T[]> {
    if (pool) {
      const sessions = await pool.sessions(signal);
      if (!sessions.length) throw invalid('no ERP account is configured');
      const count = Math.min(sessions.length, concurrency, pool.maxParallelExports, accounts);
      const ranges = splitMonths(start, end, count, smallRangeDays);
      const runWithPool = (range: SplitRange, index: number) =>
        pool.runExport(
          async ({ session, beforeSubmit }) =>
            worker({
              session,
              range,
              index,
              count: ranges.length,
              beforeSubmit,
            }),
          { signal },
        );
      if (ranges.length === 1) return [await runWithPool(ranges[0]!, 0)];
      const results = await Promise.allSettled(ranges.map(runWithPool));
      if (results.some((result) => result.status === 'rejected')) throw invalid(failureMessage);
      return results.map((result) => (result as PromiseFulfilledResult<T>).value);
    }

    const sessions = await getSessions!();
    if (!sessions.length) throw invalid('no ERP account is configured');
    const count = Math.min(sessions.length, concurrency, accounts);
    const ranges = splitMonths(start, end, count, smallRangeDays);
    const run = (range: SplitRange, index: number) =>
      withErpContext(sessions[index], () =>
        worker({
          session: sessions[index],
          range,
          index,
          count: ranges.length,
          beforeSubmit: localBeforeSubmit,
        }),
      );
    if (ranges.length === 1) return [await run(ranges[0], 0)];
    const results = await Promise.allSettled(ranges.map(run));
    if (results.some((result) => result.status === 'rejected')) throw invalid(failureMessage);
    return results.map((result) => (result as PromiseFulfilledResult<T>).value);
  };
}

function canSplitSales(query: SalesExportQuery, sort: string): boolean {
  return sort !== 'mean' && ['sku', 'sku-platform', 'platform'].includes(query.aggregate_by || 'sku');
}

export function createPool({
  pool,
  getSessions,
  scope,
  download,
  maxParallelExports,
  singleAccountDays,
  isActive,
  now,
  sleep,
}: CreatePoolOptions): (
  options: PoolDownloadOptions,
  context?: { sort?: string },
) => Promise<PoolDownloadResult> {
  const split = createSplit({
    pool,
    getSessions,
    maxParallelExports,
    singleAccountDays,
    isActive,
    now,
    sleep,
    failureMessage: 'a segment failed; no partial ranking returned',
  });
  return async function loadExport(
    options: PoolDownloadOptions,
    { sort = 'sales' }: { sort?: string } = {},
  ): Promise<PoolDownloadResult> {
    const { query, start, end, onProgress } = options;
    const aggregate = query.aggregate_by || 'sku';
    const results = await split(
      start,
      end,
      async ({ session, range, index, count, beforeSubmit }) => {
        if (count === 1) return download({ ...options, token: session.token, beforeSubmit });
        const partQuery: SalesExportQuery = {
          ...query,
          date_dimension: 'monthly',
          date_range: `${range.start} & ${range.end}`,
        };
        const result = await download({
          token: session.token,
          query: partQuery,
          ...range,
          beforeSubmit,
          onProgress: (progress) => onProgress?.({ ...progress, phase: `part ${index + 1}/${count}` }),
        });
        if (typeof result.fileIdentity !== 'string' || !result.fileIdentity) {
          throw invalid('cannot verify distinct output files');
        }
        return {
          ...range,
          ...result,
          rows: parseSalesCsv(result.file!, {
            aggregateBy: aggregate,
            expectedPeriods: monthLabels(range.start, range.end),
          }),
        };
      },
      { accounts: scope && canSplitSales(query, sort) ? Number.POSITIVE_INFINITY : 1 },
    );
    if (results.length === 1) return results[0];
    if (new Set(results.map((part) => part.fileIdentity)).size !== results.length) {
      throw invalid('ERP output-file collision; discard all segments');
    }
    const mergedParts = results as Array<PoolDownloadResult & SalesExportPart>;
    return {
      rows: mergeParts(mergedParts, query.date_dimension, aggregate),
      taskId: results[0].taskId,
      taskIds: results.map((part) => String(part.taskId)),
      parts: results.length,
    };
  };
}
