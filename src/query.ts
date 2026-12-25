import { isDeepStrictEqual } from 'node:util';
import {
  ArgumentError,
  CommandExecutionError,
  getBaseUrl,
  getErpSignal,
  resolveToken,
  positiveInteger,
  requestJson,
  withErpContext,
  type AuthTokenArgs,
} from './shared.ts';
import type { AccountPoolSession, ErpAccountPool } from './account-pool.ts';

export interface ArgSpec {
  name: string;
  type: 'string' | 'int' | 'bool';
  default?: string | number | boolean;
  help: string;
  choices?: string[];
}

export interface QuerySource {
  route: string;
  query: Record<string, unknown>;
  fetchedAt: string;
}

export interface QueryDataOptions extends AuthTokenArgs {
  timeoutMs?: number;
  signal?: AbortSignal;
  pool?: ErpAccountPool;
}

export interface QueryPagesOptions extends QueryDataOptions {
  page?: number;
  pageSize?: number;
  fetchAll?: boolean;
  maxPages?: number;
  concurrency?: number;
}

export interface DuplicatePolicy {
  allowIdenticalWithinPage?: boolean;
}

export type RowRecord = Record<string, unknown>;

export interface QueryPageResult {
  list: RowRecord[];
  page: number;
  pageSize: number;
  totalCount: number;
  fetchedCount: number;
  complete: boolean;
  source: QuerySource;
  [key: string]: unknown;
}

const MAX_CONCURRENCY = 6;
const MAX_REORDER_WINDOW = 8;
const MAX_ACTIVE_CONCURRENT_SCANS = 1;
const MAX_QUEUED_CONCURRENT_SCANS = 3;

interface ScanWaiter {
  maxActive: number;
  grant(): boolean;
}

interface ScanGateState {
  active: number;
  queue: ScanWaiter[];
}

const originScanGates = new Map<string, ScanGateState>();

export const authArgs: ArgSpec[] = [
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
];

export const listArgs: ArgSpec[] = [
  { name: 'page', type: 'int', default: 1, help: '页码' },
  { name: 'pageSize', type: 'int', default: 20, help: '每页数量，1–100' },
  { name: 'fetchAll', type: 'bool', default: false, help: '抓取全部分页，必须从第1页开始' },
  { name: 'maxPages', type: 'int', default: 100, help: '最多分页数，1–1000' },
  ...authArgs,
];

export function enumValue(value: unknown, fallback: string, choices: readonly string[], label: string): string {
  const text = String(value ?? fallback);
  if (!choices.includes(text)) throw new ArgumentError(`${label} must be one of: ${choices.join(', ')}`);
  return text;
}

export function selectionValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new ArgumentError(`${label} must be a non-empty ERP code without whitespace or wildcards`);
  }
  return value;
}

export function optionalString(value: unknown, label: string): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new ArgumentError(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw new ArgumentError(`${label} must not be whitespace-only`);
  return text;
}

export async function queryData(
  route: string,
  query: Record<string, unknown>,
  options: QueryDataOptions = {},
): Promise<{ data: Record<string, unknown>; source: QuerySource }> {
  if (options.pool) {
    const session = await options.pool.pickQuerySession(0, options.signal);
    return withErpContext({ ...session, signal: options.signal }, () =>
      queryData(route, query, { ...options, pool: undefined, token: undefined }),
    );
  }
  const token = await resolveToken(options);
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  const { data } = await requestJson(url.href, {
    headers: { token },
    label: route,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CommandExecutionError(`${route} returned invalid data`);
  }
  return { data: data as Record<string, unknown>, source: { route, query, fetchedAt: new Date().toISOString() } };
}

export function validatePage(
  data: Record<string, unknown> | null | undefined,
  page: number,
  pageSize: number,
  route: string,
): number {
  const count = Number(data?.totalCount);
  if (
    data?.totalCount === null
    || data?.totalCount === undefined
    || String(data.totalCount).trim() === ''
    || !Number.isSafeInteger(count)
    || count < 0
    || !Array.isArray(data.list)
    || data.list.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
    || (data.page !== undefined && Number(data.page) !== page)
    || (data.pageSize !== undefined && Number(data.pageSize) !== pageSize)
    || data.list.length !== Math.min(pageSize, Math.max(0, count - (page - 1) * pageSize))
  ) {
    throw new CommandExecutionError(`${route} returned invalid or incomplete pagination data`);
  }
  return count;
}

function defaultRowKey(row: RowRecord): string {
  return row.id === null || row.id === undefined || row.id === '' ? JSON.stringify(row) : String(row.id);
}

export function checkDuplicateRows(
  rows: RowRecord[],
  seen: Set<string>,
  label: string,
  rowKey: (row: RowRecord) => string = defaultRowKey,
  { allowIdenticalWithinPage = false }: DuplicatePolicy = {},
): void {
  // A repeat across requests can indicate pagination drift even when both rows are identical.
  const onPage = allowIdenticalWithinPage ? new Map<string, RowRecord>() : null;
  for (const row of rows) {
    const key = rowKey(row);
    if (onPage?.has(key)) {
      if (!isDeepStrictEqual(onPage.get(key), row)) {
        throw new CommandExecutionError(`${label} returned conflicting duplicate records on the same page`);
      }
      continue;
    }
    if (seen.has(key)) throw new CommandExecutionError(`${label} returned a duplicate record during pagination`);
    seen.add(key);
    onPage?.set(key, row);
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const text = typeof reason === 'string' && reason.trim() ? `: ${reason.trim()}` : '';
  return new CommandExecutionError(`Pagination aborted${text}`);
}

function linkExternalSignals(
  signals: Array<AbortSignal | undefined | null>,
  onAbort: (error: Error) => void,
): () => void {
  const unique = signals.filter(
    (item, index, list): item is AbortSignal => Boolean(item) && list.indexOf(item) === index,
  );
  const aborted = unique.find((source) => source.aborted);
  if (aborted) {
    onAbort(abortError(aborted.reason));
    return () => {};
  }
  const listeners: Array<[AbortSignal, () => void]> = [];
  for (const source of unique) {
    const handler = () => onAbort(abortError(source.reason));
    source.addEventListener('abort', handler, { once: true });
    listeners.push([source, handler]);
  }
  return () => {
    for (const [source, handler] of listeners) source.removeEventListener('abort', handler);
  };
}

function acquireScanSlot(
  origin: string,
  signals: Array<AbortSignal | undefined | null>,
  maxActive = MAX_ACTIVE_CONCURRENT_SCANS,
  maxQueued = MAX_QUEUED_CONCURRENT_SCANS,
): Promise<() => void> {
  const unique = signals.filter(
    (item, index, list): item is AbortSignal => Boolean(item) && list.indexOf(item) === index,
  );
  for (const source of unique) {
    if (source.aborted) return Promise.reject(abortError(source.reason));
  }
  let state = originScanGates.get(origin);
  if (!state) {
    state = { active: 0, queue: [] };
    originScanGates.set(origin, state);
  }
  const currentState = state;
  const createRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      currentState.active -= 1;
      for (let i = 0; i < currentState.queue.length; ) {
        const next = currentState.queue[i]!;
        if (currentState.active < next.maxActive) {
          currentState.queue.splice(i, 1);
          currentState.active += 1;
          if (!next.grant()) {
            currentState.active -= 1;
            continue;
          }
          continue;
        }
        i += 1;
      }
      if (currentState.active === 0 && currentState.queue.length === 0) originScanGates.delete(origin);
    };
  };
  if (currentState.active < maxActive) {
    currentState.active += 1;
    return Promise.resolve(createRelease());
  }
  if (currentState.queue.length >= maxQueued) {
    return Promise.reject(
      new CommandExecutionError(
        `Too many concurrent full-pagination queries for ${origin} (max ${maxActive} active, ${maxQueued} queued)`,
      ),
    );
  }
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    let unlink = () => {};
    const waiter: ScanWaiter = {
      maxActive,
      grant() {
        if (settled) return false;
        settled = true;
        unlink();
        resolve(createRelease());
        return true;
      },
    };
    currentState.queue.push(waiter);
    unlink = linkExternalSignals(unique, (error) => {
      if (settled) return;
      settled = true;
      unlink();
      const index = currentState.queue.indexOf(waiter);
      if (index !== -1) currentState.queue.splice(index, 1);
      if (currentState.active === 0 && currentState.queue.length === 0) originScanGates.delete(origin);
      reject(error);
    });
  });
}

export async function* queryPages(
  route: string,
  query: Record<string, unknown>,
  options: QueryPagesOptions = {},
  rowKey?: (row: RowRecord) => string,
  duplicatePolicy?: DuplicatePolicy,
): AsyncGenerator<QueryPageResult, void, void> {
  const page = positiveInteger(options.page, 1, 'page');
  const pageSize = positiveInteger(options.pageSize, 20, 'pageSize', 100);
  const maxPages = positiveInteger(options.maxPages, 100, 'maxPages', 1000);
  let concurrency = 1;
  if (options.concurrency !== undefined) {
    if (
      typeof options.concurrency !== 'number'
      || !Number.isInteger(options.concurrency)
      || options.concurrency < 1
      || options.concurrency > MAX_CONCURRENCY
    ) {
      throw new ArgumentError(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
    }
    concurrency = options.concurrency;
  }
  if (options.fetchAll !== undefined && typeof options.fetchAll !== 'boolean') {
    throw new ArgumentError('fetchAll must be true or false');
  }
  if (options.fetchAll && page !== 1) throw new ArgumentError('page must be 1 when fetchAll=true');

  const pool = options.pool;
  let poolSessions: AccountPoolSession[] | null = null;
  let scanOffset = 0;
  let token: string | undefined;
  const externalSignals = [options.signal, getErpSignal()];

  if (pool) {
    const activeExternal = externalSignals.filter((s): s is AbortSignal => Boolean(s));
    const initSignal = activeExternal.length > 1 ? AbortSignal.any(activeExternal) : activeExternal[0];
    poolSessions = await pool.sessions(initSignal);
    scanOffset = pool.nextScanOffset();
  } else {
    token = await resolveToken(options);
  }

  const fetchOnePage = (
    pageNumber: number,
    pageSignal?: AbortSignal,
  ): Promise<{ data: Record<string, unknown>; source: QuerySource }> => {
    if (poolSessions && poolSessions.length > 0) {
      const session = poolSessions[(scanOffset + pageNumber - 1) % poolSessions.length]!;
      return withErpContext({ ...session, signal: pageSignal }, () =>
        queryData(
          route,
          { ...query, page: pageNumber, pageSize },
          { ...options, pool: undefined, token: undefined, signal: pageSignal },
        ),
      );
    }
    return queryData(
      route,
      { ...query, page: pageNumber, pageSize },
      { ...options, pool: undefined, token, signal: pageSignal ?? options.signal },
    );
  };

  if (!options.fetchAll || concurrency === 1) {
    let total: number | undefined;
    let fetchedCount = 0;
    const seen = new Set<string>();
    for (let current = page; ; current += 1) {
      const result = await fetchOnePage(current, options.signal);
      const { data } = result;
      const count = validatePage(data, current, pageSize, route);
      if (total === undefined) {
        total = count;
        if (options.fetchAll && Math.ceil(total / pageSize) > maxPages) {
          throw new ArgumentError(`${route} requires ${Math.ceil(total / pageSize)} pages, exceeding maxPages=${maxPages}`);
        }
      } else if (count !== total) throw new CommandExecutionError(`${route} totalCount changed during pagination`);
      const list = data.list as RowRecord[];
      checkDuplicateRows(list, seen, route, rowKey, duplicatePolicy);
      fetchedCount += list.length;
      yield {
        ...data,
        list,
        page: current,
        pageSize,
        totalCount: total,
        fetchedCount,
        complete: current * pageSize >= total,
        source: result.source,
      };
      if (!options.fetchAll || current * pageSize >= total) break;
    }
    return;
  }

  const origin = new URL(poolSessions ? poolSessions[0]!.baseUrl : getBaseUrl()).origin;
  const maxActiveScans = pool && poolSessions
    ? Math.max(
      1,
      Math.min(poolSessions.length * pool.maxConcurrentScansPerAccount, pool.maxTotalConcurrentScans),
    )
    : MAX_ACTIVE_CONCURRENT_SCANS;
  const maxQueuedScans = pool && poolSessions
    ? Math.max(MAX_QUEUED_CONCURRENT_SCANS, maxActiveScans * 3)
    : MAX_QUEUED_CONCURRENT_SCANS;
  const releaseGate = await acquireScanSlot(origin, externalSignals, maxActiveScans, maxQueuedScans);
  const controller = new AbortController();
  let firstError: unknown = null;
  let notifyConsumer: (() => void) | null = null;
  const notifyWorkers: Array<() => void> = [];
  const ready = new Map<number, { data: Record<string, unknown>; source: QuerySource }>();
  let workers: Array<Promise<void>> = [];
  const wakeConsumer = () => {
    const resume = notifyConsumer;
    notifyConsumer = null;
    resume?.();
  };
  const wakeWorkers = () => {
    while (notifyWorkers.length > 0) notifyWorkers.shift()!();
  };
  const fail = (error: unknown) => {
    if (!firstError) firstError = error;
    if (!controller.signal.aborted) controller.abort(firstError);
    wakeConsumer();
    wakeWorkers();
  };
  const unlinkSignals = linkExternalSignals(externalSignals, fail);
  try {
    if (firstError) throw firstError;
    const firstResult = await fetchOnePage(1, controller.signal);
    const total = validatePage(firstResult.data, 1, pageSize, route);
    const totalPages = Math.ceil(total / pageSize);
    if (totalPages > maxPages) {
      throw new ArgumentError(`${route} requires ${totalPages} pages, exceeding maxPages=${maxPages}`);
    }
    const seen = new Set<string>();
    const firstList = firstResult.data.list as RowRecord[];
    checkDuplicateRows(firstList, seen, route, rowKey, duplicatePolicy);
    let fetchedCount = firstList.length;
    yield {
      ...firstResult.data,
      list: firstList,
      page: 1,
      pageSize,
      totalCount: total,
      fetchedCount,
      complete: pageSize >= total,
      source: firstResult.source,
    };
    if (totalPages <= 1) return;

    const workerCount = Math.min(concurrency, totalPages - 1);
    const maxWindow = Math.min(concurrency * 2, MAX_REORDER_WINDOW);
    let nextToFetch = 2;
    let nextToYield = 2;
    const runWorker = async () => {
      while (!controller.signal.aborted) {
        while (!controller.signal.aborted && nextToFetch <= totalPages && nextToFetch >= nextToYield + maxWindow) {
          await new Promise<void>((resolve) => {
            notifyWorkers.push(resolve);
          });
        }
        if (controller.signal.aborted || nextToFetch > totalPages) return;
        const pageNumber = nextToFetch;
        nextToFetch += 1;
        try {
          const result = await fetchOnePage(pageNumber, controller.signal);
          if (controller.signal.aborted) return;
          const count = validatePage(result.data, pageNumber, pageSize, route);
          if (count !== total) {
            throw new CommandExecutionError(`${route} totalCount changed during pagination`);
          }
          ready.set(pageNumber, result);
          if (pageNumber === nextToYield) wakeConsumer();
        } catch (error) {
          if (!controller.signal.aborted) fail(error);
          return;
        }
      }
    };
    workers = Array.from({ length: workerCount }, () => runWorker());
    while (nextToYield <= totalPages) {
      if (firstError) throw firstError;
      if (!ready.has(nextToYield)) {
        await new Promise<void>((resolve) => {
          notifyConsumer = resolve;
        });
        continue;
      }
      const current = nextToYield;
      const result = ready.get(current)!;
      ready.delete(current);
      const list = result.data.list as RowRecord[];
      checkDuplicateRows(list, seen, route, rowKey, duplicatePolicy);
      fetchedCount += list.length;
      nextToYield += 1;
      wakeWorkers();
      yield {
        ...result.data,
        list,
        page: current,
        pageSize,
        totalCount: total,
        fetchedCount,
        complete: current * pageSize >= total,
        source: result.source,
      };
    }
  } catch (error) {
    fail(error);
    throw firstError || error;
  } finally {
    if (!controller.signal.aborted) controller.abort();
    wakeWorkers();
    await Promise.allSettled(workers);
    ready.clear();
    unlinkSignals();
    releaseGate();
  }
}

export async function queryList(
  route: string,
  query: Record<string, unknown>,
  options: QueryPagesOptions = {},
  rowKey?: (row: RowRecord) => string,
  duplicatePolicy?: DuplicatePolicy,
): Promise<QueryPageResult> {
  let first: QueryPageResult | undefined;
  const rows: RowRecord[] = [];
  for await (const result of queryPages(route, query, options, rowKey, duplicatePolicy)) {
    first ??= result;
    rows.push(...result.list);
  }
  return {
    ...first!,
    list: rows,
    fetchedCount: rows.length,
    complete: first!.page === 1 && rows.length === first!.totalCount,
  };
}

export async function mapBounded<T, R>(
  items: readonly T[],
  worker: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  options: { concurrency?: number; signal?: AbortSignal; maxConcurrency?: number } = {},
): Promise<R[]> {
  const maxConcurrency = options.maxConcurrency ?? MAX_CONCURRENCY;
  let concurrency = Math.min(4, maxConcurrency);
  if (options.concurrency !== undefined) {
    if (
      typeof options.concurrency !== 'number'
      || !Number.isInteger(options.concurrency)
      || options.concurrency < 1
      || options.concurrency > maxConcurrency
    ) {
      throw new ArgumentError(`concurrency must be an integer between 1 and ${maxConcurrency}`);
    }
    concurrency = options.concurrency;
  }
  if (items.length === 0) return [];
  const controller = new AbortController();
  let firstError: unknown = null;
  const fail = (error: unknown) => {
    if (!firstError) firstError = error;
    if (!controller.signal.aborted) controller.abort(firstError);
  };
  const unlink = linkExternalSignals([options.signal, getErpSignal()], fail);
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (!controller.signal.aborted) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!, index, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) fail(error);
        return;
      }
    }
  };

  try {
    if (firstError) throw firstError;
    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    if (firstError) throw firstError;
    return results;
  } finally {
    if (!controller.signal.aborted) controller.abort();
    unlink();
  }
}
