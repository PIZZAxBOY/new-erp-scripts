import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'bun:test';

import * as api from '../src/index.ts';
import { packingQuery, type PackingOrderListOptions } from '../src/packing-order-list.ts';
import type { PackingDetailExportOptions, PackingExportProgress } from '../src/packing-detail-export.ts';
import type { PackingDetailOptions } from '../src/packing-detail.ts';

const history = { project: 'YS', warehouses: ['DEMO-DEST-UK'], startDate: '2026-09-01', endDate: '2026-09-30' };
const selection = { token: 'test-token', packingNo: 'ORDER-1', stockFrom: 'DEMO-FROM' };

interface FixtureRow {
  id?: string;
  packing_num_no?: string;
  packing_num: string;
  packing_no: string;
  stock_from: string;
  site_type: string;
  status: string;
  dk_status: string;
  sku: string;
  pack_version: string;
  num: string;
}

const row = (id: number): FixtureRow => ({
  id: String(id),
  packing_num_no: `BOX-${id}`,
  packing_num: 'ORDER-1',
  packing_no: 'ORDER-1',
  stock_from: 'DEMO-FROM',
  site_type: 'DEMO-DEST-UK',
  status: '1',
  dk_status: '5',
  sku: 'SKU-A',
  pack_version: '2',
  num: '0',
});

async function withMockERP(
  handler: (query: Record<string, string>, options?: RequestInit) => unknown | Promise<unknown>,
  fn: (calls: Array<Record<string, string>>) => Promise<void>,
): Promise<void> {
  const previous = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = 'https://packing-test.invalid';
  const originalFetch = globalThis.fetch;
  const calls: Array<Record<string, string>> = [];
  globalThis.fetch = (async (input: string | URL | Request, options?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const query = Object.fromEntries(new URL(href).searchParams);
    calls.push(query);
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(new Headers(options?.headers).get('token'), 'test-token');
    const data = await handler(query, options);
    return data instanceof Response ? data : new Response(JSON.stringify({ code: 200, data }));
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previous;
  }
}

interface PageFixture {
  page: number;
  pageSize: number;
  totalCount: string | null;
  summary: string;
  list: FixtureRow[];
}

function pageData(query: Record<string, string>, totalCount = 5): PageFixture {
  const page = Number(query.page);
  const pageSize = Number(query.pageSize);
  return {
    page,
    pageSize,
    totalCount: String(totalCount),
    summary: 'ERP原文',
    list: Array.from(
      { length: Math.min(pageSize, Math.max(0, totalCount - (page - 1) * pageSize)) },
      (_, i) => row((page - 1) * pageSize + i + 1),
    ),
  };
}

test('packing order queries preserve single-page shape and add scoped fetchAll', async () => {
  await withMockERP((q) => pageData(q), async (calls) => {
    const first = await api.packingOrderList({ ...selection, ...history, pageSize: 2 });
    assert.equal(first.list.length, 2);
    assert.equal(first.totalCount, 5);
    assert.equal(first.fetchedCount, 2);
    assert.equal(first.complete, false);
    assert.equal(first.summary, 'ERP原文');
    assert.deepEqual(first.query, {
      number_field: 'packing_num',
      number_value: 'ORDER-1',
      stock_from: 'DEMO-FROM',
      auction_site: 'YS',
      site_type: 'DEMO-DEST-UK',
      status: '',
      time_type: 'out_time',
      scan_date: '2026-09-01 00:00:00 & 2026-09-30 23:59:59',
    });
    const full = await api.packingOrderList({ ...selection, pageSize: 2, fetchAll: true });
    assert.equal(full.list.length, 5);
    assert.equal(full.complete, true);
    assert.equal(full.fetchedCount, 5);
    assert.equal(full.source.query.page, 1);
    assert.deepEqual(full.query, {
      number_field: 'packing_num',
      number_value: 'ORDER-1',
      stock_from: 'DEMO-FROM',
      status: '',
    });
    assert.equal(calls.length, 4);
    assert.ok(!JSON.stringify(full).includes('test-token'));
    assert.equal((await api.packingOrderList({ ...selection, page: 3, pageSize: 2 })).complete, false);
  });
});

test('packing history pages are lazy, serial, bounded and stop immediately on return', async () => {
  let active = 0;
  let peak = 0;
  await withMockERP(
    async (q) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active -= 1;
      return pageData(q);
    },
    async (calls) => {
      const iterator = api.packingOrderPages({ ...selection, pageSize: 2 });
      assert.equal(calls.length, 0);
      const firstResult = await iterator.next();
      assert.equal(firstResult.done, false);
      const first = firstResult.value;
      assert.equal(first.page, 1);
      assert.equal(first.complete, false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(calls.length, 1);
      const secondResult = await iterator.next();
      assert.equal(secondResult.done, false);
      const second = secondResult.value;
      assert.equal(second.list.length, 2);
      assert.equal(second.fetchedCount, 4);
      assert.equal(first.list[0].id, '1');
      await iterator.return();
      assert.equal(calls.length, 2);
      const pages: Array<Awaited<ReturnType<typeof api.packingOrderList>>> = [];
      for await (const page of api.packingOrderPages({ ...selection, pageSize: 2 })) pages.push(page);
      assert.deepEqual(
        pages.map((p) => [p.page, p.list.length, p.fetchedCount, p.complete]),
        [[1, 2, 2, false], [2, 2, 4, false], [3, 1, 5, true]],
      );
      assert.equal(peak, 1);
    },
  );
});

test('packing list and streaming reject broken pagination, duplicates, changed counts and scope', async () => {
  let mode = '';
  await withMockERP(
    (q) => {
      const data = pageData(q);
      if (mode === 'short') data.list.pop();
      if (mode === 'page') data.page += 1;
      if (mode === 'pageSize') data.pageSize += 1;
      if (mode === 'total') data.totalCount = null;
      if (mode === 'changed' && data.page > 1) data.totalCount = '6';
      if (mode === 'duplicate' && data.page > 1) data.list[0] = row(1);
      if (mode === 'stock') data.list[0].stock_from = 'OTHER';
      if (mode === 'packing') data.list[0].packing_num = 'OTHER';
      if (mode === 'warehouse') data.list[0].site_type = 'OTHER';
      if (mode === 'identity') {
        delete data.list[0].id;
        delete data.list[0].packing_num_no;
      }
      return data;
    },
    async () => {
      for (mode of ['short', 'page', 'pageSize', 'total', 'changed', 'duplicate', 'stock', 'packing', 'warehouse', 'identity']) {
        const options = { ...selection, ...history, pageSize: 2 };
        await assert.rejects(
          api.packingOrderList({ ...options, fetchAll: true }),
          /pagination|totalCount|duplicate|outside|without/,
        );
        await assert.rejects(async () => {
          for await (const _unused of api.packingOrderPages(options)) {
            void _unused;
          }
        }, /pagination|totalCount|duplicate|outside|without/);
      }
    },
  );
});

test('new scope and pagination options fail before requests; maxPages fails after first page', async () => {
  await withMockERP((q) => pageData(q), async (calls) => {
    const invalidInputs: Array<Record<string, unknown>> = [
      {},
      { stockFrom: 'DEMO-FROM' },
      { packingNo: '' },
      { packingNo: null },
      { packingNo: '*' },
      { packingNo: ' ORDER-1' },
      { packingNo: ['ORDER-1'] },
      { packingNo: 'ORDER-1', stockFrom: '' },
      { packingNo: 'ORDER-1', project: 'YS' },
      { ...history, packingNo: '' },
      { ...history, stockFrom: null },
      { ...selection, fetchAll: 'true' },
      { ...selection, fetchAll: true, page: 2 },
      { ...selection, pageSize: 101 },
      { ...selection, maxPages: 1001 },
    ];
    for (const options of invalidInputs) {
      await assert.rejects(api.packingOrderList({ token: 'test-token', ...options } as PackingOrderListOptions));
    }
    await assert.rejects(async () => {
      for await (const _unused of api.packingOrderPages({ ...selection, fetchAll: false })) {
        void _unused;
      }
    });
    for (const fn of [api.packingBatchList, api.planDeliveryOrderList]) {
      await assert.rejects(fn({ ...selection, packingNo: '' }));
    }
    await assert.rejects(api.planDeliveryOrderList({ token: 'test-token', stockFrom: 'DEMO-FROM' }));
    assert.equal(calls.length, 0);
    await assert.rejects(
      api.packingOrderList({ ...selection, pageSize: 2, fetchAll: true, maxPages: 2 }),
      /exceeding maxPages=2/,
    );
    assert.equal(calls.length, 1);
    calls.length = 0;
    await assert.rejects(async () => {
      for await (const _unused of api.packingOrderPages({ ...selection, pageSize: 2, maxPages: 2 })) {
        void _unused;
      }
    }, /exceeding maxPages=2/);
    assert.equal(calls.length, 1);
  });
});

test('empty packing history yields one complete page without export work', async () => {
  await withMockERP((q) => pageData(q, 0), async (calls) => {
    let count = 0;
    for await (const page of api.packingOrderPages(selection)) {
      count += 1;
      assert.equal(page.complete, true);
      assert.equal(page.totalCount, 0);
      assert.deepEqual(page.list, []);
    }
    assert.equal(count, 1);
    assert.equal(calls.length, 1);
  });
});

test('batch packingNo and historical delivery mappings preserve raw fields and strict scope', async () => {
  let mode = '';
  await withMockERP(
    (q) => {
      const data = pageData(q);
      if (mode === 'packing') data.list[0].packing_no = 'OTHER';
      if (mode === 'stock') data.list[0].stock_from = 'OTHER';
      if (mode === 'id') delete data.list[0].id;
      if (mode === 'duplicate' && data.page > 1) data.list[0].id = '1';
      if (mode === 'changed' && data.page > 1) data.totalCount = '6';
      if (mode === 'short') data.list.pop();
      return data;
    },
    async (calls) => {
      for (const fn of [api.packingBatchList, api.planDeliveryOrderList]) {
        mode = '';
        const result = await fn({ ...selection, status: '', pageSize: 2, fetchAll: true });
        assert.equal(result.totalCount, 5);
        assert.equal(result.complete, true);
        assert.equal(result.source.query.packing_no, 'ORDER-1');
        assert.equal(result.source.query.stock_from, 'DEMO-FROM');
        assert.equal(result.list[0].pack_version, '2');
        assert.equal(result.list[0].num, '0');
        for (mode of ['packing', 'stock', 'changed', 'short']) {
          await assert.rejects(
            fn({ ...selection, status: '', pageSize: 2, fetchAll: true }),
            /outside|totalCount|pagination/,
          );
        }
      }
      for (mode of ['id', 'duplicate']) {
        await assert.rejects(
          api.planDeliveryOrderList({ ...selection, pageSize: 2, fetchAll: true }),
          /without|duplicate/,
        );
      }
      assert.ok(calls.some((q) => q.r === '/sales/plan-delivery-order/list'));
    },
  );
});

test('packing detail validates box and warehouses and retains zero, versions and measurements', async () => {
  let mode = '';
  await withMockERP(
    (q) => ({
      packing_num_no: mode === 'box' ? 'OTHER' : q.packing_num_no,
      stock_from: mode === 'stock' ? 'OTHER' : q.stock_from,
      site_type: mode === 'site' ? 'OTHER' : q.site_type,
      packing_sku: mode === 'shape' ? {} : [{ sku: 'SKU-A', num: '0', bom_number: '17' }],
      packing_long: '0.00',
      this_box_total_weight: null,
    }),
    async (calls) => {
      const options: PackingDetailOptions = {
        token: 'test-token',
        packingNumNo: 'BOX-1',
        stockFrom: 'DEMO-FROM',
        siteType: 'DEMO-DEST-UK',
        status: 0,
      };
      const detail = await api.packingDetail(options);
      assert.deepEqual(detail.packing_sku, [{ sku: 'SKU-A', num: '0', bom_number: '17' }]);
      assert.equal(detail.packing_long, '0.00');
      assert.equal(detail.this_box_total_weight, null);
      assert.equal(detail.source.query.status, '0');
      assert.equal(detail.source.query.site_type, 'DEMO-DEST-UK');
      for (mode of ['box', 'stock', 'site', 'shape']) {
        await assert.rejects(api.packingDetail(options), /does not match/);
      }
      const count = calls.length;
      const invalidCases: Array<Record<string, unknown>> = [
        { packingNumNo: '' },
        { stockFrom: '' },
        { siteType: '' },
        { status: '' },
        { status: null },
        { status: false },
        { status: '1,2' },
      ];
      for (const invalid of invalidCases) {
        await assert.rejects(api.packingDetail({ ...options, ...invalid } as PackingDetailOptions));
      }
      assert.equal(calls.length, count);
    },
  );
});

test('packing export keeps full history scope, adds exact filters and accepts in-memory polling options', async () => {
  let submitted = false;
  let polls = 0;
  const query = {
    number_field: 'packing_num',
    number_value: 'ORDER-1',
    stock_from: 'DEMO-FROM',
    auction_site: 'YS',
    site_type: 'DEMO-DEST-UK',
    status: '',
    time_type: 'out_time',
    scan_date: '2026-09-01 00:00:00 & 2026-09-30 23:59:59',
  };
  const task = (id: string, condition: Record<string, unknown> = query, status = '3') => ({
    id,
    status,
    route_url: 'warehouse/packing-order/down-packing-detail',
    add_condition: JSON.stringify(condition),
  });
  await withMockERP(
    (q) => {
      if (q.r.endsWith('/list')) return pageData(q, 1);
      if (q.r.endsWith('/down-packing-detail')) {
        assert.deepEqual(q, { r: '/warehouse/packing-order/down-packing-detail', ...query });
        submitted = true;
        return {};
      }
      if (q.r.endsWith('/index')) {
        if (!submitted) return { list: [task('old')] };
        return {
          list: [
            task('old'),
            task('extra-filter', { ...query, sku: 'OTHER' }),
            task('wrong-packing', { ...query, number_value: 'OTHER' }),
            task('new', query, ++polls === 1 ? '2' : '3'),
          ],
        };
      }
      assert.equal(q.id, 'new');
      return new Response('PK-in-memory-xlsx', { headers: { 'content-disposition': 'attachment; filename=test.xlsx' } });
    },
    async (calls) => {
      const options = { ...selection, ...history, pollMs: 1, timeoutMs: 600000 };
      for (const invalid of [
        { ...selection },
        { ...options, pollMs: 0 },
        { ...options, timeoutMs: -1 },
        { ...options, packingNo: '' },
        { ...options, stockFrom: '' },
      ]) {
        await assert.rejects(api.exportPackingDetails(invalid));
      }
      assert.equal(calls.length, 0);
      const result = await api.exportPackingDetails(options);
      assert.equal(result.taskId, 'new');
      assert.ok(Buffer.isBuffer(result.file));
      assert.equal(result.file.toString(), 'PK-in-memory-xlsx');
      assert.equal(result.boxes, 1);
      assert.deepEqual(result.query, query);
      assert.equal(polls, 2);
      assert.equal(calls.filter((q) => q.r.endsWith('/down-packing-detail')).length, 1);
    },
  );
});

test('explicit packing export taskId resumes a matching task and reports it without submitting', async () => {
  const query = packingQuery({ ...selection, ...history });
  let polls = 0;
  const progress: PackingExportProgress[] = [];
  await withMockERP(
    (q) => {
      if (q.r.endsWith('/list')) return pageData(q, 1);
      if (q.r.endsWith('/index')) {
        return {
          list: [{
            id: 'saved',
            status: ++polls === 1 ? '2' : '3',
            route_url: 'warehouse/packing-order/down-packing-detail',
            add_condition: JSON.stringify(query),
          }],
        };
      }
      assert.ok(!q.r.endsWith('/down-packing-detail'));
      assert.equal(q.id, 'saved');
      return new Response('PK-resumed', { headers: { 'content-disposition': 'attachment' } });
    },
    async (calls) => {
      const result = await api.exportPackingDetails({
        ...selection,
        ...history,
        taskId: 'saved',
        pollMs: 1,
        accountSplit: () => { throw new Error('resume must not split across accounts'); },
        onProgress: (event) => { progress.push(event); },
      });
      assert.equal(result.taskId, 'saved');
      assert.ok(Buffer.isBuffer(result.file));
      assert.equal(result.file.toString(), 'PK-resumed');
      assert.deepEqual(progress, [
        { stage: 'waiting', boxes: 1, taskId: 'saved' },
        { stage: 'download', boxes: 1, taskId: 'saved' },
      ]);
      assert.equal(calls.filter((q) => q.r.endsWith('/down-packing-detail')).length, 0);
    },
  );
});

test('packing export rejects mismatched, disappeared, failed and changed resumed tasks', async () => {
  const query = packingQuery({ ...selection, ...history });
  let mode = '';
  let polls = 0;
  await withMockERP(
    (q) => {
      if (q.r.endsWith('/list')) return pageData(q, 1);
      assert.ok(q.r.endsWith('/index'), 'resume must not submit or download on failure');
      polls += 1;
      const condition = mode === 'query' || (mode === 'changed' && polls > 1)
        ? { ...query, number_value: 'OTHER' }
        : mode === 'extra-filter'
          ? { ...query, sku: 'OTHER' }
          : query;
      const list = mode === 'missing'
        ? []
        : [{
          id: 'saved',
          status: mode === 'failed' ? '4' : '2',
          route_url: mode === 'route' ? 'other/export' : 'warehouse/packing-order/down-packing-detail',
          add_condition: mode === 'malformed' ? 'not-json' : JSON.stringify(condition),
        }];
      return { page: Number(q.page), pageSize: Number(q.pageSize), totalCount: list.length, list };
    },
    async (calls) => {
      for (mode of ['query', 'extra-filter', 'route', 'malformed', 'missing', 'failed', 'changed']) {
        polls = 0;
        await assert.rejects(
          api.exportPackingDetails({ ...selection, ...history, taskId: 'saved', pollMs: 1 }),
          /does not match|disappeared|failed/,
        );
      }
      const count = calls.length;
      const invalidCases: Array<Record<string, unknown>> = [
        { taskId: '' },
        { taskId: null },
        { taskId: '*' },
        { project: undefined },
      ];
      for (const invalid of invalidCases) {
        await assert.rejects(
          api.exportPackingDetails({ ...selection, ...history, taskId: 'saved', ...invalid } as PackingDetailExportOptions),
        );
      }
      assert.equal(calls.length, count);
    },
  );
});

test('packing export finds an older explicit task by bounded serial download-center pagination', async () => {
  const query = packingQuery({ ...selection, ...history });
  await withMockERP(
    (q) => {
      if (q.r.endsWith('/list')) return pageData(q, 1);
      if (q.r.endsWith('/index')) {
        const data = pageData(q, 101);
        return {
          ...data,
          list: data.list.map((r) => ({
            id: r.id,
            status: '3',
            route_url: 'warehouse/packing-order/down-packing-detail',
            add_condition: JSON.stringify(query),
          })),
        };
      }
      assert.ok(!q.r.endsWith('/down-packing-detail'));
      assert.equal(q.id, '101');
      return new Response('PK-older', { headers: { 'content-disposition': 'attachment' } });
    },
    async (calls) => {
      const result = await api.exportPackingDetails({ ...selection, ...history, taskId: '101' });
      assert.ok(Buffer.isBuffer(result.file));
      assert.equal(result.file.toString(), 'PK-older');
      assert.deepEqual(calls.filter((q) => q.r.endsWith('/index')).map((q) => q.page), ['1', '1', '2']);
    },
  );
});

test('new packing exports expose taskId before a polling failure so an explicit retry does not submit again', async () => {
  const query = packingQuery({ ...selection, ...history });
  let submitted = false;
  let polls = 0;
  let recovered = false;
  let saved: string | null | undefined;
  await withMockERP(
    (q) => {
      if (q.r.endsWith('/list')) return pageData(q, 1);
      if (q.r.endsWith('/down-packing-detail')) {
        submitted = true;
        return {};
      }
      if (q.r.endsWith('/index')) {
        if (!submitted) return { list: [] };
        if (++polls === 2) throw new Error('simulated poll interruption');
        return {
          list: [{
            id: 'checkpoint',
            status: recovered ? '3' : '2',
            route_url: 'warehouse/packing-order/down-packing-detail',
            add_condition: JSON.stringify(query),
          }],
        };
      }
      return new Response('PK-recovered', { headers: { 'content-disposition': 'attachment' } });
    },
    async (calls) => {
      await assert.rejects(
        api.exportPackingDetails({
          ...selection,
          ...history,
          pollMs: 1,
          onProgress: (event) => {
            if (event.stage === 'waiting') saved = event.taskId;
          },
        }),
        /simulated poll interruption/,
      );
      assert.equal(saved, 'checkpoint');
      recovered = true;
      const result = await api.exportPackingDetails({ ...selection, ...history, taskId: saved });
      assert.ok(Buffer.isBuffer(result.file));
      assert.equal(result.file.toString(), 'PK-recovered');
      assert.equal(calls.filter((q) => q.r.endsWith('/down-packing-detail')).length, 1);
    },
  );
});

test('packing export honors a custom poll deadline', async () => {
  let clock = 0;
  let submitted = false;
  const originalDateNow = Date.now;
  Date.now = () => clock;
  try {
    await withMockERP(
      (q) => {
        if (q.r.endsWith('/list')) return pageData(q, 1);
        if (q.r.endsWith('/down-packing-detail')) {
          submitted = true;
          return {};
        }
        if (!submitted) return { list: [] };
        clock = 25;
        return { list: [] };
      },
      async () => {
        await assert.rejects(
          api.exportPackingDetails({ ...selection, ...history, pollMs: 2, timeoutMs: 25 }),
          /timed out after 25ms/,
        );
      },
    );
  } finally {
    Date.now = originalDateNow;
  }
});

test('pageSize 100 uses 10 requests versus 50 at default 20 for the same 1000 fixture boxes', async () => {
  await withMockERP((q) => pageData(q, 1000), async (calls) => {
    const read = async (options: { pageSize?: number }) => {
      let count = 0;
      let sum = 0;
      for await (const page of api.packingOrderPages({ ...selection, ...options })) {
        count += page.list.length;
        sum += page.list.reduce((n, r) => n + Number(r.id), 0);
        assert.ok(page.list.length <= (options.pageSize ?? 20));
      }
      return { count, sum };
    };
    const defaultResult = await read({});
    assert.equal(calls.length, 50);
    assert.ok(calls.every((q) => q.pageSize === '20'));
    calls.length = 0;
    const largerResult = await read({ pageSize: 100 });
    assert.equal(calls.length, 10);
    assert.deepEqual(largerResult, defaultResult);
    assert.deepEqual(defaultResult, { count: 1000, sum: 500500 });
    // 本地固定1000箱：默认20条/页=50次请求；100条/页=10次，减少80%。仅验证请求数，不是ERP实测速率。
  });
});

test('packing page, delivery and detail APIs map options and preserve pagination', async () => {
  const server = http.createServer((request, response) => {
    const q = Object.fromEntries(new URL(request.url || '/', 'http://local').searchParams);
    const data = q.r.endsWith('/packing-detail')
      ? { packing_num_no: q.packing_num_no, stock_from: q.stock_from, packing_sku: [] }
      : pageData(q, 3);
    response.end(JSON.stringify({ code: 200, data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const previousUrl = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${address.port}`;
  try {
    const options = { packingNo: 'ORDER-1', stockFrom: 'DEMO-FROM', pageSize: 2, token: 'test-token' };
    const pages: Array<Awaited<ReturnType<typeof api.packingOrderList>>> = [];
    for await (const page of api.packingOrderPages(options)) pages.push(page);
    assert.deepEqual(pages.map((p) => [p.page, p.list.length, p.complete]), [[1, 2, false], [2, 1, true]]);
    const delivery = await api.planDeliveryOrderList({ ...options, fetchAll: true });
    assert.equal(delivery.list.length, 3);
    assert.equal(delivery.complete, true);
    const detail = await api.packingDetail({
      packingNumNo: 'BOX-1',
      stockFrom: 'DEMO-FROM',
      siteType: 'DEMO-DEST-UK',
      status: 0,
      token: 'test-token',
    });
    assert.equal(detail.packing_num_no, 'BOX-1');
  } finally {
    if (previousUrl === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previousUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
