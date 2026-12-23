import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';

import * as api from '../src/index.ts';
import { withErpContext } from '../src/shared.ts';
import { matchingTask, type SalesDownloadCenterTask } from '../src/sales-volume-export.ts';
import { optionalString, queryList, queryPages } from '../src/query.ts';

function requestUrl(input: string | URL | Request): URL {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
}

async function withMockFetch(
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await fs.realpath(raw);
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const json = (data: unknown): Response => new Response(JSON.stringify({ code: 200, data }));
const context = <T>(operation: () => T): T =>
  withErpContext({ baseUrl: 'https://audit.invalid', token: 'fixture-token' }, operation);
const dates = { startDate: '2026-01-01', endDate: '2026-01-31' };
const start = '2026-01-01 00:00:00';
const end = '2026-01-31 23:59:59';
const query = {
  mode: 'sku',
  aggregate_by: 'sku',
  date_dimension: 'monthly',
  date_range: `${start} & ${end}`,
  index: 'sales-volume',
};
const route = '/statistics/sales-volume/download-list';
const task = (id: string, status = '3', params: Record<string, unknown> = query): SalesDownloadCenterTask => ({
  id,
  status,
  route_url: route.slice(1),
  start_date: start,
  end_date: end,
  add_condition: JSON.stringify({ params }),
  error_reason: 'fixture failure',
});

test('batch products reject malformed and truncated pages instead of returning not-found', async () => {
  let data: unknown;
  await withMockFetch(async () => json(data), async () => {
    await context(async () => {
      for (data of [
        {},
        { list: [] },
        { list: [], totalCount: null },
        { list: [], totalCount: 1 },
        { list: [null], totalCount: 1 },
        { page: 2, pageSize: 20, list: [{ id: 1, sku: 'ABC' }], totalCount: 1 },
      ]) {
        await assert.rejects(api.gameProductBatch({ skus: 'ABC' }), /pagination/);
      }
      data = { page: 1, pageSize: 20, list: [], totalCount: 0 };
      const empty = await api.gameProductBatch({ skus: 'ABC' });
      assert.equal(empty[0].found, false);
      assert.equal(empty[0].totalCount, 0);
      data = { list: [{ id: 1, sku: 'ABC' }], totalCount: '1' };
      const found = await api.gameProductBatch({ skus: 'ABC' });
      assert.equal(found[0].found, true);
      assert.equal(found[0].totalCount, 1);
    });
  });
});

test('single-page sales ranking validates page metadata and expected row count before assigning ranks', async () => {
  const rows = [{ sku: 'A', sales_sum: 5 }, { sku: 'B', sales_sum: 4 }];
  let data: unknown;
  await withMockFetch(async () => json(data), async () => {
    await context(async () => {
      for (data of [
        { page: 1, pageSize: 2, totalCount: 4, list: rows },
        { page: 2, pageSize: 10, totalCount: 4, list: rows },
        { page: 2, pageSize: 2, totalCount: 4, list: rows.slice(0, 1) },
        { page: 2, pageSize: 2, totalCount: null, list: rows },
      ]) {
        await assert.rejects(api.salesVolumeRanking({ ...dates, source: 'list', page: 2, pageSize: 2 }), /pagination/);
      }
      data = { page: 2, pageSize: 2, totalCount: 4, list: rows };
      assert.deepEqual(
        (await api.salesVolumeRanking({ ...dates, source: 'list', page: 2, pageSize: 2 })).map((row) => row.rank),
        [3, 4],
      );
      data = { totalCount: 3, list: rows.slice(0, 1) };
      assert.deepEqual(
        (await api.salesVolumeRanking({ ...dates, source: 'list', page: 2, pageSize: 2 })).map((row) => row.rank),
        [3],
      );
    });
  });
});

test('explicit list sales ranking defaults to top-level materials and Top 10 reads only one page', async () => {
  const queries: URLSearchParams[] = [];
  await withMockFetch(async (input) => {
    const url = requestUrl(input);
    assert.equal(url.searchParams.get('r'), '/statistics/sales-volume/list');
    queries.push(url.searchParams);
    return json({
      page: 1,
      pageSize: 10,
      totalCount: 6276,
      list: Array.from({ length: 10 }, (_, i) => ({ sku: `SKU-${i}`, sales_sum: 100 - i })),
    });
  }, async () => {
    await context(async () => {
      const cases: Array<[Record<string, unknown>, string | null]> = [
        [{}, '5'],
        [{ productTypeCate: '6' }, '6'],
        [{ productTypeCate: '' }, null],
      ];
      for (const [options, expectedType] of cases) {
        const before = queries.length;
        const rows = await api.salesVolumeRanking({
          ...dates,
          source: 'list',
          auctionSite: 'JY',
          pageSize: 10,
          ...options,
        });
        assert.equal(queries.length, before + 1);
        const lastQuery = queries.at(-1);
        assert.ok(lastQuery);
        assert.equal(lastQuery.get('product_type_cate'), expectedType);
        assert.equal(lastQuery.get('auction_site'), 'JY');
        assert.equal(lastQuery.get('page'), '1');
        assert.equal(lastQuery.get('pageSize'), '10');
        assert.equal(rows.length, 10);
        assert.equal(rows[0].sales, 100);
        assert.equal(rows.at(-1)?.rank, 10);
      }
      const before = queries.length;
      await assert.rejects(api.salesVolumeRanking({ ...dates, productTypeCate: 'invalid' }), /productTypeCate/);
      assert.equal(queries.length, before);
    });
  });
});

for (const oldStatus of ['3', '4']) {
  test(`sales export creates a fresh task instead of reusing historical status=${oldStatus}`, async () => {
    await withTempDir('erp-fresh-sales-', async (directory) => {
      const output = path.join(directory, 'sales.csv');
      let submissions = 0;
      const old = task('old', oldStatus);
      await withMockFetch(async (input) => {
        const url = requestUrl(input);
        const current = url.searchParams.get('r');
        if (current === '/settings/download-center/index') return json({ list: submissions ? [old, task('new')] : [old] });
        if (current === route) {
          submissions += 1;
          return json({});
        }
        assert.equal(current, '/settings/download-center/download-file');
        assert.equal(url.searchParams.get('id'), 'new');
        return new Response('sku,sales\nABC,5\n', { headers: { 'content-disposition': 'attachment; filename=sales.csv' } });
      }, async () => {
        const result = await context(() => api.salesVolumeExport({ ...dates, output }));
        assert.equal(submissions, 1);
        assert.equal(result[0].taskId, 'new');
        assert.equal(await fs.readFile(output, 'utf8'), 'sku,sales\nABC,5\n');
      });
    });
  });
}

test('sales export task selection excludes old IDs, other routes and extra filters, and rejects ambiguity', () => {
  const previous = new Set(['old']);
  const unrelated = { ...task('other'), route_url: 'unrelated/export' };
  const filtered = task('filtered', '3', { ...query, sku: 'restricted' });
  assert.equal(matchingTask([task('old'), unrelated, filtered], query, start, end, previous), undefined);
  assert.equal(matchingTask([task('old'), task('new')], query, start, end, previous)?.id, 'new');
  assert.throws(() => matchingTask([task('new-1'), task('new-2')], query, start, end, previous), /multiple matching/);
});

test('sales export does not resubmit after an ambiguous submission error when a new task exists', async () => {
  await withTempDir('erp-uncertain-sales-', async (directory) => {
    let submissions = 0;
    await withMockFetch(async (input) => {
      const current = requestUrl(input).searchParams.get('r');
      if (current === '/settings/download-center/index') return json({ list: submissions ? [task('new', '4')] : [] });
      assert.equal(current, route);
      submissions += 1;
      throw new Error('fixture connection interrupted after submission');
    }, async () => {
      await context(() =>
        assert.rejects(
          api.salesVolumeExport({ ...dates, output: path.join(directory, 'sales.csv') }),
          /fixture failure/,
        ),
      );
      assert.equal(submissions, 1);
    });
  });
});

test('optionalString rejects non-strings and whitespace-only values instead of silently dropping filters', () => {
  assert.equal(optionalString(undefined, 'keyword'), '');
  assert.equal(optionalString(null, 'keyword'), '');
  assert.equal(optionalString('', 'keyword'), '');
  assert.equal(optionalString('  SUP-1  ', 'supplierCode'), 'SUP-1');
  for (const bad of [false, 0, 123, {}, [], '   ']) {
    assert.throws(() => optionalString(bad, 'keyword'), /must/);
  }
});

test('queryPages bounds reorder window, aborts on early exit, keeps defaults sequential and cancels queued waits', async () => {
  const totalRows = 40;
  const pageSize = 2;
  let inflight = 0;
  let maxInflight = 0;
  let maxDispatchedPage = 0;
  const abortedSignals: number[] = [];
  let holdPage2: { promise: Promise<void> } | null = null;
  let holdPage3: { promise: Promise<void> } | null = null;

  await withMockFetch(async (input, init) => {
    const params = requestUrl(input).searchParams;
    const page = Number(params.get('page'));
    const size = Number(params.get('pageSize'));
    maxDispatchedPage = Math.max(maxDispatchedPage, page);
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      const wait = (gate: { promise: Promise<void> }) =>
        new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) {
            abortedSignals.push(page);
            reject(init.signal.reason || new Error('aborted'));
            return;
          }
          const onAbort = () => {
            abortedSignals.push(page);
            reject(init?.signal?.reason || new Error('aborted'));
          };
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          gate.promise.then(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      if (page === 2 && holdPage2) await wait(holdPage2);
      if (page === 3 && holdPage3) await wait(holdPage3);
      if (init?.signal?.aborted) {
        abortedSignals.push(page);
        throw init.signal.reason || new Error('aborted');
      }
      const list = Array.from({ length: size }, (_, i) => ({ id: (page - 1) * size + i + 1 }));
      return json({ page, pageSize: size, totalCount: totalRows, list });
    } finally {
      inflight -= 1;
    }
  }, async () => {
    await context(async () => {
      // 1. Default queryList stays strictly sequential (concurrency = 1).
      const sequential = await queryList('/generic/list', {}, { fetchAll: true, pageSize });
      assert.equal(sequential.fetchedCount, totalRows);
      assert.equal(maxInflight, 1);

      // 2. Sliding-window backpressure stops dispatching past nextToYield + maxWindow - 1 (2 + 8 - 1 = 9)
      // and early break aborts in-flight requests and releases the scan gate cleanly.
      let releasePage2!: () => void;
      let releasePage3!: () => void;
      holdPage2 = { promise: new Promise<void>((resolve) => { releasePage2 = resolve; }) };
      holdPage3 = { promise: new Promise<void>((resolve) => { releasePage3 = resolve; }) };
      maxDispatchedPage = 0;
      abortedSignals.length = 0;

      const iterator = queryPages('/concurrent/list', {}, { fetchAll: true, pageSize, concurrency: 4 });
      const first = await iterator.next();
      assert.equal(first.done, false);
      assert.equal(first.value.page, 1);
      assert.equal(maxDispatchedPage, 1);
      const secondPromise = iterator.next();
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(maxDispatchedPage, 9, `expected reorder window cap at page 9, got ${maxDispatchedPage}`);
      releasePage2();
      const second = await secondPromise;
      assert.equal(second.done, false);
      assert.equal(second.value.page, 2);
      await iterator.return();
      assert.ok(abortedSignals.includes(3), 'expected in-flight page 3 to be aborted on early exit');
      releasePage3();
      holdPage2 = null;
      holdPage3 = null;

      // 3. Aborting a queued concurrent scan rejects immediately without touching ERP and leaves gate healthy.
      let releaseActive!: () => void;
      holdPage2 = { promise: new Promise<void>((resolve) => { releaseActive = resolve; }) };
      const activeScan = queryList('/concurrent/list', {}, { fetchAll: true, pageSize, concurrency: 4 });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const queuedAbort = new AbortController();
      const queuedScan = queryList('/concurrent/list', {}, {
        fetchAll: true,
        pageSize,
        concurrency: 4,
        signal: queuedAbort.signal,
      });
      queuedAbort.abort(new Error('caller cancelled queued scan'));
      await assert.rejects(queuedScan, /caller cancelled queued scan/);
      holdPage2 = null;
      releaseActive();
      const finished = await activeScan;
      assert.equal(finished.fetchedCount, totalRows);
    });
  });
});
