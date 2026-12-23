const { isDeepStrictEqual } = require('node:util');
const {
  ArgumentError, CommandExecutionError, getBaseUrl, getErpSignal, resolveToken, positiveInteger, requestJson,
} = require('./shared.js');

const MAX_CONCURRENCY = 6;
const MAX_REORDER_WINDOW = 8;
const MAX_ACTIVE_CONCURRENT_SCANS = 1;
const MAX_QUEUED_CONCURRENT_SCANS = 3;
const originScanGates = new Map();

const authArgs = [
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
];
const listArgs = [
  { name: 'page', type: 'int', default: 1, help: '页码' },
  { name: 'pageSize', type: 'int', default: 20, help: '每页数量，1–100' },
  { name: 'fetchAll', type: 'bool', default: false, help: '抓取全部分页，必须从第1页开始' },
  { name: 'maxPages', type: 'int', default: 100, help: '最多分页数，1–1000' },
  ...authArgs,
];

function enumValue(value, fallback, choices, label) {
  const text = String(value ?? fallback);
  if (!choices.includes(text)) throw new ArgumentError(`${label} must be one of: ${choices.join(', ')}`);
  return text;
}

function selectionValue(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new ArgumentError(`${label} must be a non-empty ERP code without whitespace or wildcards`);
  }
  return value;
}

function optionalString(value, label) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new ArgumentError(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw new ArgumentError(`${label} must not be whitespace-only`);
  return text;
}

async function queryData(route, query, options = {}) {
  const token = await resolveToken(options);
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  const { data } = await requestJson(url.href, {
    headers: { token }, label: route, timeoutMs: options.timeoutMs, signal: options.signal,
  });
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CommandExecutionError(`${route} returned invalid data`);
  }
  return { data, source: { route, query, fetchedAt: new Date().toISOString() } };
}

function validatePage(data, page, pageSize, route) {
  const count = Number(data?.totalCount);
  if (data?.totalCount === null || data?.totalCount === undefined || String(data.totalCount).trim() === ''
    || !Number.isSafeInteger(count) || count < 0 || !Array.isArray(data.list)
    || data.list.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
    || (data.page !== undefined && Number(data.page) !== page)
    || (data.pageSize !== undefined && Number(data.pageSize) !== pageSize)
    || data.list.length !== Math.min(pageSize, Math.max(0, count - (page - 1) * pageSize))) {
    throw new CommandExecutionError(`${route} returned invalid or incomplete pagination data`);
  }
  return count;
}

function defaultRowKey(row) {
  return row.id === null || row.id === undefined || row.id === '' ? JSON.stringify(row) : String(row.id);
}

function checkDuplicateRows(rows, seen, label, rowKey = defaultRowKey, { allowIdenticalWithinPage = false } = {}) {
  // A repeat across requests can indicate pagination drift even when both rows are identical.
  const onPage = allowIdenticalWithinPage ? new Map() : null;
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

function abortError(reason) {
  if (reason instanceof Error) return reason;
  const text = typeof reason === 'string' && reason.trim() ? `: ${reason.trim()}` : '';
  return new CommandExecutionError(`Pagination aborted${text}`);
}

function linkExternalSignals(signals, onAbort) {
  const unique = signals.filter((item, index, list) => item && list.indexOf(item) === index);
  const aborted = unique.find((source) => source.aborted);
  if (aborted) {
    onAbort(abortError(aborted.reason));
    return () => {};
  }
  const listeners = [];
  for (const source of unique) {
    const handler = () => onAbort(abortError(source.reason));
    source.addEventListener('abort', handler, { once: true });
    listeners.push([source, handler]);
  }
  return () => {
    for (const [source, handler] of listeners) source.removeEventListener('abort', handler);
  };
}

function acquireScanSlot(origin, signals) {
  const unique = signals.filter((item, index, list) => item && list.indexOf(item) === index);
  for (const source of unique) {
    if (source.aborted) return Promise.reject(abortError(source.reason));
  }
  let state = originScanGates.get(origin);
  if (!state) {
    state = { active: 0, queue: [] };
    originScanGates.set(origin, state);
  }
  const createRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (state.queue.length > 0) {
        const next = state.queue.shift();
        if (next.grant()) return;
      }
      state.active -= 1;
      if (state.active === 0 && state.queue.length === 0) originScanGates.delete(origin);
    };
  };
  if (state.active < MAX_ACTIVE_CONCURRENT_SCANS) {
    state.active += 1;
    return Promise.resolve(createRelease());
  }
  if (state.queue.length >= MAX_QUEUED_CONCURRENT_SCANS) {
    return Promise.reject(new CommandExecutionError(
      `Too many concurrent full-pagination queries for ${origin} (max ${MAX_ACTIVE_CONCURRENT_SCANS} active, ${MAX_QUEUED_CONCURRENT_SCANS} queued)`,
    ));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let unlink = () => {};
    const waiter = {
      grant() {
        if (settled) return false;
        settled = true;
        unlink();
        resolve(createRelease());
        return true;
      },
    };
    state.queue.push(waiter);
    unlink = linkExternalSignals(unique, (error) => {
      if (settled) return;
      settled = true;
      unlink();
      const index = state.queue.indexOf(waiter);
      if (index !== -1) state.queue.splice(index, 1);
      if (state.active === 0 && state.queue.length === 0) originScanGates.delete(origin);
      reject(error);
    });
  });
}

async function* queryPages(route, query, options = {}, rowKey, duplicatePolicy) {
  const page = positiveInteger(options.page, 1, 'page');
  const pageSize = positiveInteger(options.pageSize, 20, 'pageSize', 100);
  const maxPages = positiveInteger(options.maxPages, 100, 'maxPages', 1000);
  let concurrency = 1;
  if (options.concurrency !== undefined) {
    if (typeof options.concurrency !== 'number' || !Number.isInteger(options.concurrency)
      || options.concurrency < 1 || options.concurrency > MAX_CONCURRENCY) {
      throw new ArgumentError(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
    }
    concurrency = options.concurrency;
  }
  if (options.fetchAll !== undefined && typeof options.fetchAll !== 'boolean') {
    throw new ArgumentError('fetchAll must be true or false');
  }
  if (options.fetchAll && page !== 1) throw new ArgumentError('page must be 1 when fetchAll=true');
  const token = await resolveToken(options);
  if (!options.fetchAll || concurrency === 1) {
    let total;
    let fetchedCount = 0;
    const seen = new Set();
    for (let current = page; ; current += 1) {
      const result = await queryData(route, { ...query, page: current, pageSize }, { ...options, token });
      const { data } = result;
      const count = validatePage(data, current, pageSize, route);
      if (total === undefined) {
        total = count;
        if (options.fetchAll && Math.ceil(total / pageSize) > maxPages) {
          throw new ArgumentError(`${route} requires ${Math.ceil(total / pageSize)} pages, exceeding maxPages=${maxPages}`);
        }
      } else if (count !== total) throw new CommandExecutionError(`${route} totalCount changed during pagination`);
      checkDuplicateRows(data.list, seen, route, rowKey, duplicatePolicy);
      fetchedCount += data.list.length;
      yield { ...data, page: current, pageSize, totalCount: total, fetchedCount,
        complete: current * pageSize >= total, source: result.source };
      if (!options.fetchAll || current * pageSize >= total) break;
    }
    return;
  }

  const origin = new URL(getBaseUrl()).origin;
  const externalSignals = [options.signal, getErpSignal()];
  const releaseGate = await acquireScanSlot(origin, externalSignals);
  const controller = new AbortController();
  let firstError = null;
  let notifyConsumer = null;
  const notifyWorkers = [];
  const ready = new Map();
  let workers = [];
  const wakeConsumer = () => {
    const resume = notifyConsumer;
    notifyConsumer = null;
    resume?.();
  };
  const wakeWorkers = () => {
    while (notifyWorkers.length > 0) notifyWorkers.shift()();
  };
  const fail = (error) => {
    if (!firstError) firstError = error;
    if (!controller.signal.aborted) controller.abort(firstError);
    wakeConsumer();
    wakeWorkers();
  };
  const unlinkSignals = linkExternalSignals(externalSignals, fail);
  try {
    if (firstError) throw firstError;
    const firstResult = await queryData(
      route,
      { ...query, page: 1, pageSize },
      { ...options, token, signal: controller.signal },
    );
    const total = validatePage(firstResult.data, 1, pageSize, route);
    const totalPages = Math.ceil(total / pageSize);
    if (totalPages > maxPages) {
      throw new ArgumentError(`${route} requires ${totalPages} pages, exceeding maxPages=${maxPages}`);
    }
    const seen = new Set();
    checkDuplicateRows(firstResult.data.list, seen, route, rowKey, duplicatePolicy);
    let fetchedCount = firstResult.data.list.length;
    yield {
      ...firstResult.data,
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
          await new Promise((resolve) => { notifyWorkers.push(resolve); });
        }
        if (controller.signal.aborted || nextToFetch > totalPages) return;
        const pageNumber = nextToFetch;
        nextToFetch += 1;
        try {
          const result = await queryData(
            route,
            { ...query, page: pageNumber, pageSize },
            { ...options, token, signal: controller.signal },
          );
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
        await new Promise((resolve) => { notifyConsumer = resolve; });
        continue;
      }
      const current = nextToYield;
      const result = ready.get(current);
      ready.delete(current);
      checkDuplicateRows(result.data.list, seen, route, rowKey, duplicatePolicy);
      fetchedCount += result.data.list.length;
      nextToYield += 1;
      wakeWorkers();
      yield {
        ...result.data,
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

async function queryList(route, query, options = {}, rowKey, duplicatePolicy) {
  let first;
  const rows = [];
  for await (const result of queryPages(route, query, options, rowKey, duplicatePolicy)) {
    first ??= result;
    rows.push(...result.list);
  }
  return { ...first, list: rows, fetchedCount: rows.length,
    complete: first.page === 1 && rows.length === first.totalCount };
}

module.exports = { authArgs, listArgs, enumValue, selectionValue, optionalString, queryData, queryList, queryPages, validatePage, checkDuplicateRows };
