import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, test } from 'bun:test';

import { queryList } from '../src/query.ts';
import { marketOrderList } from '../src/index.ts';
import type { MarketOrderListOptions } from '../src/market-order-list.ts';

describe('market orders use the read-only ERP route and retain raw records and metadata', () => {
  const calls: Array<{
    method: string | undefined;
    token: string | string[] | undefined;
    query: URLSearchParams;
  }> = [];
  const rows: Array<Record<string, unknown>> = [1, 2, 3].map((id) => ({
    id: String(id),
    transaction_id: 'DEMO-TX',
    sku_qty: [{ sku: 'DEMO-SKU', qty: '2' }],
    order_status: '0',
    track_number: '',
    product_all_info: [{ sku: 'DEMO-SKU', sale_price: '1.2500' }],
    commission: null,
  }));
  let mode = '';
  let server: http.Server;
  let previous: string | undefined;
  let previousSession: string | undefined;
  let previousConfig: string | undefined;
  const options = { token: 'test-token', pageSize: 2 };

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const query = new URL(request.url || '/', `http://${request.headers.host}`).searchParams;
      calls.push({ method: request.method, token: request.headers.token, query });
      if (mode === 'denied') {
        response.writeHead(403);
        response.end(JSON.stringify({ code: 403, msg: 'no permission' }));
        return;
      }
      const page = Number(query.get('page'));
      const pageSize = Number(query.get('pageSize'));
      const list: Array<Record<string, unknown>> = mode === 'empty'
        ? []
        : rows.slice((page - 1) * pageSize, page * pageSize);
      if (mode === 'duplicate' && page > 1) list[0] = rows[0];
      if (mode === 'overlap' && page > 1) list[0] = rows[1];
      if (mode === 'identical' && page === 1) list[1] = Object.fromEntries(Object.entries(rows[0]).reverse());
      if (mode === 'conflict' && page === 1) list[1] = { ...rows[0], sku_qty: [{ sku: 'DEMO-SKU', qty: '3' }] };
      if (mode === 'missing-id') list[0] = { sku_qty: [] };
      const data = {
        page,
        pageSize,
        totalCount: mode === 'empty' ? 0 : mode === 'changed-total' && page === 1 ? 4 : 3,
        list: mode === 'short-page' ? [] : list,
        order_status_map: { 0: '示例状态' },
      };
      response.end(JSON.stringify({ code: 200, data }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    previous = process.env.NEW_ERP_BASE_URL;
    previousSession = process.env.NEW_ERP_SESSION_FILE;
    previousConfig = process.env.NEW_ERP_CONFIG;
    process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${address.port}`;
    process.env.NEW_ERP_SESSION_FILE = path.join(os.tmpdir(), 'erp-market-order-list-missing-session.json');
    process.env.NEW_ERP_CONFIG = path.join(os.tmpdir(), 'erp-market-order-list-missing-config.json');
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previous;
    if (previousSession === undefined) delete process.env.NEW_ERP_SESSION_FILE;
    else process.env.NEW_ERP_SESSION_FILE = previousSession;
    if (previousConfig === undefined) delete process.env.NEW_ERP_CONFIG;
    else process.env.NEW_ERP_CONFIG = previousConfig;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('defaults, filters, full pagination and single-page completeness', async () => {
    const first = await marketOrderList({ token: 'test-token' });
    assert.equal(first.page, 1);
    assert.equal(first.pageSize, 20);
    assert.equal(calls[0].query.get('order_status'), '');
    assert.equal(calls[0].query.has('search_type'), false);
    const result = await marketOrderList({
      ...options,
      fetchAll: true,
      searchType: '6',
      searchValue: 'DEMO-SKU',
      project: 'DEMO',
      status: 0,
      transactionId: 'DEMO-TX',
    });
    assert.deepEqual(result.list, rows);
    assert.equal(result.totalCount, 3);
    assert.equal(result.fetchedCount, 3);
    assert.equal(result.complete, true);
    assert.deepEqual(result.order_status_map, { 0: '示例状态' });
    assert.deepEqual(result.source.query, {
      order_status: '0',
      search_type: '6',
      search_value: 'DEMO-SKU',
      auction_site: 'DEMO',
      transaction_id: 'DEMO-TX',
      page: 1,
      pageSize: 2,
    });
    assert.ok(!JSON.stringify(result.source).includes('test-token'));
    assert.ok(calls.every(({ method, token, query }) =>
      method === 'GET' && token === 'test-token' && query.get('r') === '/marketing/market-order/index'));
    assert.equal((await marketOrderList(options)).complete, false);
    assert.equal((await marketOrderList({ ...options, page: 2 })).complete, false);
    const searched = await marketOrderList({ ...options, searchValue: '1', status: '-1' });
    assert.equal(searched.source.query.search_type, '3');
    assert.equal(searched.source.query.order_status, '-1');
  });

  test('identical orders on one page retain both raw rows and ERP counts', async () => {
    mode = 'identical';
    try {
      const page = await marketOrderList(options);
      assert.deepEqual(page.list, [rows[0], rows[0]]);
      assert.equal(page.totalCount, 3);
      assert.equal(page.fetchedCount, 2);
      assert.equal(page.complete, false);
      const all = await marketOrderList({ ...options, fetchAll: true });
      assert.deepEqual(all.list, [rows[0], rows[0], rows[2]]);
      assert.equal(all.totalCount, 3);
      assert.equal(all.fetchedCount, 3);
      assert.equal(all.complete, true);
    } finally {
      mode = '';
    }
  });

  test('generic lists remain strict and nested order conflicts fail even on a single page', async () => {
    try {
      mode = 'identical';
      await assert.rejects(queryList('/other/list', {}, options), /duplicate/);
      mode = 'conflict';
      for (const fetchAll of [false, true]) {
        await assert.rejects(marketOrderList({ ...options, fetchAll }), /conflicting/);
      }
    } finally {
      mode = '';
    }
  });

  test('invalid input fails before any request', async () => {
    const invalidInputs: Array<Record<string, unknown>> = [
      { searchType: '7', searchValue: 'x' },
      { searchType: '3' },
      { searchValue: '' },
      { project: '' },
      { status: 'bad' },
      { transactionId: '' },
      { pageSize: 101 },
      { fetchAll: true, page: 2 },
      { fetchAll: 'true' },
      { concurrency: 0 },
      { concurrency: 7 },
      { concurrency: null },
      { concurrency: '4' },
    ];
    for (const input of invalidInputs) {
      const before = calls.length;
      await assert.rejects(marketOrderList({ ...options, ...input } as MarketOrderListOptions));
      assert.equal(calls.length, before);
    }
  });

  test('pagination, missing IDs and permission failures are not empty results', async () => {
    try {
      await assert.rejects(marketOrderList({ ...options, fetchAll: true, maxPages: 1 }), /exceeding/);
      const scenarios: Array<[string, RegExp]> = [
        ['duplicate', /duplicate/],
        ['overlap', /duplicate/],
        ['changed-total', /totalCount changed/],
        ['short-page', /pagination/],
        ['missing-id', /without an id/],
        ['denied', /403|permission/],
      ];
      for (const [scenario, error] of scenarios) {
        mode = scenario;
        await assert.rejects(marketOrderList({ ...options, fetchAll: true }), error);
      }
      mode = 'empty';
      const empty = await marketOrderList({ ...options, fetchAll: true });
      assert.deepEqual(empty.list, []);
      assert.equal(empty.totalCount, 0);
      assert.equal(empty.complete, true);
    } finally {
      mode = '';
    }
  });
});

describe('market orders fetch pages concurrently in order, tolerate slow pages, fail fast and gate overlapping scans', () => {
  const rows: Array<Record<string, unknown>> = Array.from({ length: 100 }, (_, index) => ({
    id: String(index + 1),
    transaction_id: `DEMO-TX-${index + 1}`,
    sku_qty: [{ sku: 'DEMO-SKU', qty: '1' }],
    order_status: '0',
  }));
  rows[75] = Object.fromEntries(Object.entries(rows[74]).reverse());

  let inflight = 0;
  let maxInflight = 0;
  let page1Done = false;
  let dispatchedBeforePage1Done = false;
  let mode = 'normal';
  let page2Gate: { promise: Promise<void> } | null = null;
  let completedWhilePage2Stalled = 0;
  const abortedPages: number[] = [];
  const requestedPages: number[] = [];
  let server: http.Server;
  let previous: string | undefined;
  let previousSession: string | undefined;
  let previousConfig: string | undefined;
  const baseOptions = { token: 'test-token', pageSize: 10 };

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const query = new URL(request.url || '/', `http://${request.headers.host}`).searchParams;
      const page = Number(query.get('page'));
      const pageSize = Number(query.get('pageSize'));
      requestedPages.push(page);
      if (page > 1 && !page1Done) dispatchedBeforePage1Done = true;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        inflight -= 1;
      };
      response.on('close', () => {
        if (!response.writableEnded) abortedPages.push(page);
        finish();
      });

      const respond = () => {
        if (response.destroyed || response.writableEnded) { finish(); return; }
        if (mode === 'rate-limit' && page === 3) {
          response.writeHead(429, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ code: 429, msg: 'too many requests' }));
          finish();
          return;
        }
        const list = rows.slice((page - 1) * pageSize, page * pageSize);
        const totalCount = mode === 'drift' && page === 5 ? rows.length + 1 : rows.length;
        if (page === 1) page1Done = true;
        if (page > 2 && page2Gate) completedWhilePage2Stalled += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          code: 200,
          data: { page, pageSize, totalCount, list, order_status_map: { 0: '示例状态' } },
        }));
        finish();
      };

      if (mode === 'stall-page-2' && page === 2 && page2Gate) {
        page2Gate.promise.then(respond);
        return;
      }
      if (mode === 'rate-limit' && page > 1 && page !== 3) {
        const timer = setTimeout(respond, 5000);
        response.on('close', () => clearTimeout(timer));
        return;
      }
      const delayMs = page === 1 ? 5 : Math.max(1, (11 - page) * 4);
      const timer = setTimeout(respond, delayMs);
      response.on('close', () => clearTimeout(timer));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    previous = process.env.NEW_ERP_BASE_URL;
    previousSession = process.env.NEW_ERP_SESSION_FILE;
    previousConfig = process.env.NEW_ERP_CONFIG;
    process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${address.port}`;
    process.env.NEW_ERP_SESSION_FILE = path.join(os.tmpdir(), 'erp-market-order-list-missing-session.json');
    process.env.NEW_ERP_CONFIG = path.join(os.tmpdir(), 'erp-market-order-list-missing-config.json');
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previous;
    if (previousSession === undefined) delete process.env.NEW_ERP_SESSION_FILE;
    else process.env.NEW_ERP_SESSION_FILE = previousSession;
    if (previousConfig === undefined) delete process.env.NEW_ERP_CONFIG;
    else process.env.NEW_ERP_CONFIG = previousConfig;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('out-of-order and stalled page still preserve exact page order, metadata and same-page duplicates', async () => {
    let releasePage2!: () => void;
    page2Gate = { promise: new Promise<void>((resolve) => { releasePage2 = resolve; }) };
    mode = 'stall-page-2';
    try {
      const pending = marketOrderList({ ...baseOptions, fetchAll: true });
      while (completedWhilePage2Stalled < 4) await new Promise((resolve) => setTimeout(resolve, 10));
      const singlePage = await marketOrderList(baseOptions);
      assert.equal(singlePage.list.length, 10);
      assert.equal(singlePage.complete, false);
      const stalled = completedWhilePage2Stalled;
      page2Gate = null;
      releasePage2();
      const result = await pending;
      assert.equal(dispatchedBeforePage1Done, false);
      assert.ok(stalled >= 4, `expected sliding window to complete later pages while page 2 stalled, got ${stalled}`);
      assert.equal(maxInflight >= 2 && maxInflight <= 5, true, `unexpected maxInflight=${maxInflight}`);
      assert.equal(result.page, 1);
      assert.equal(result.totalCount, 100);
      assert.equal(result.fetchedCount, 100);
      assert.equal(result.complete, true);
      assert.deepEqual(result.order_status_map, { 0: '示例状态' });
      assert.deepEqual(result.list, rows);
    } finally {
      page2Gate = null;
      mode = 'normal';
    }
  });

  test('HTTP 429 and totalCount drift fail fast and abort sibling page requests', async () => {
    abortedPages.length = 0;
    requestedPages.length = 0;
    try {
      mode = 'rate-limit';
      await assert.rejects(marketOrderList({ ...baseOptions, fetchAll: true }), /429|too many requests/);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(requestedPages.length <= 6, `expected fail-fast without fetching all pages, got ${requestedPages.length}`);
      assert.ok(abortedPages.length >= 1, 'expected sibling in-flight requests to be aborted');
      mode = 'drift';
      await assert.rejects(marketOrderList({ ...baseOptions, fetchAll: true }), /totalCount changed/);
    } finally {
      mode = 'normal';
    }
  });

  test('per-origin scan gate caps total inflight requests across overlapping scans and bounds queue depth', async () => {
    maxInflight = 0;
    const scans = Array.from({ length: 4 }, () => marketOrderList({ ...baseOptions, fetchAll: true }));
    const results = await Promise.all(scans);
    assert.equal(results.length, 4);
    assert.ok(results.every((result) => result.fetchedCount === 100 && result.complete === true));
    assert.ok(maxInflight <= 4, `expected per-origin gate to keep inflight <= 4, got ${maxInflight}`);

    let releasePage2!: () => void;
    page2Gate = { promise: new Promise<void>((resolve) => { releasePage2 = resolve; }) };
    mode = 'stall-page-2';
    let active: Promise<Awaited<ReturnType<typeof marketOrderList>>> | null = null;
    let queued: Array<Promise<Awaited<ReturnType<typeof marketOrderList>>>> = [];
    try {
      active = marketOrderList({ ...baseOptions, fetchAll: true });
      while (inflight === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      queued = Array.from({ length: 3 }, () => marketOrderList({ ...baseOptions, fetchAll: true }));
      await assert.rejects(marketOrderList({ ...baseOptions, fetchAll: true }), /Too many concurrent full-pagination/);
      page2Gate = null;
      mode = 'normal';
      releasePage2();
      const settled = await Promise.all([active, ...queued]);
      active = null;
      queued = [];
      assert.ok(settled.every((result) => result.fetchedCount === 100));
    } finally {
      page2Gate = null;
      mode = 'normal';
      releasePage2();
      if (active || queued.length) await Promise.allSettled([active, ...queued].filter(Boolean));
    }
  });
});
