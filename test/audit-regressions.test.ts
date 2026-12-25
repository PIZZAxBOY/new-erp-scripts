import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import shared from '../src/shared.ts';
import * as api from '../src/index.ts';
import { writeTable } from '../src/xlsx-merge.ts';
import { matchingTask } from '../src/sales-volume-export.ts';
import { summarize } from '../src/stocking-assembly-inbound.ts';

function setEnv(values: Record<string, string | undefined>): () => void {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function startServer(handler: http.RequestListener): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function requestUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

function headerValue(headers: HeadersInit | undefined, key: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(key) ?? undefined;
  if (Array.isArray(headers)) {
    const found = headers.find(([name]) => name.toLowerCase() === key.toLowerCase());
    return found?.[1];
  }
  const found = Object.entries(headers).find(([name]) => name.toLowerCase() === key.toLowerCase());
  return found?.[1];
}

function json(data: unknown): Response {
  return new Response(JSON.stringify({ code: 200, data }));
}

test('authenticated JSON requests refuse redirects without forwarding the token', async () => {
  let leakedRequests = 0;
  const destination = await startServer((_request, response) => {
    leakedRequests++;
    response.end('{"code":200}');
  });
  const origin = await startServer((_request, response) => {
    response.writeHead(302, { Location: `${destination.baseUrl}/capture` });
    response.end();
  });
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: origin.baseUrl });
  try {
    await assert.rejects(
      shared.requestJson(`${origin.baseUrl}/index.php`, {
        headers: { token: 'fake-audit-token' },
      }),
      /failed/,
    );
    assert.equal(leakedRequests, 0);
  } finally {
    restoreEnv();
    await origin.close();
    await destination.close();
  }
});

test('JSON timeouts cover both response headers and a streaming response body', async () => {
  const origin = await startServer((request, response) => {
    if (request.url === '/headers') return;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{');
    const timer = setInterval(() => response.write(' '), 10);
    response.on('close', () => clearInterval(timer));
  });
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: origin.baseUrl });
  try {
    for (const route of ['/headers', '/body']) {
      await assert.rejects(shared.requestJson(`${origin.baseUrl}${route}`, { timeoutMs: 80 }), /failed/);
    }
  } finally {
    restoreEnv();
    await origin.close();
  }
}, 3000);

test('empty batch input reports a domain validation error', async () => {
  await assert.rejects(api.gameProductBatch({ skus: ',,,' }), /No SKU input/);
});

test('both product searches expand a live parent category once per call', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    const routes: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      const route = url.searchParams.get('r') || '';
      routes.push(route);
      if (route.endsWith('selected-options')) {
        return json({
          catalog_list: [
            {
              id: 10,
              name_cn: '父类',
              son: [{ id: 11, parent: 10, name_cn: '子类' }],
            },
          ],
        });
      }
      assert.equal(url.searchParams.get('catalog_id'), '10,11');
      return json({ totalCount: 1, list: [{ id: 1, sku: url.searchParams.get('sku') || 'ABC' }] });
    }) as unknown as typeof fetch;

    const list = await api.gameProductList({ catalogId: '10', token: 'fake-token' });
    const batch = await api.gameProductBatch({ catalogId: '10', skus: 'ABC,DEF', token: 'fake-token' });
    assert.equal(list[0].sku, 'ABC');
    assert.deepEqual(
      batch.map((row) => [row.sku, row.found]),
      [
        ['ABC', true],
        ['DEF', true],
      ],
    );
    assert.equal(routes.filter((route) => route.endsWith('selected-options')).length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('sales task reuse excludes extra nonempty filters and accepts exact conditions', () => {
  const start = '2026-01-01 00:00:00';
  const end = '2026-01-31 23:59:59';
  const query = {
    mode: 'domain',
    aggregate_by: 'platform',
    date_dimension: 'monthly',
    date_range: `${start} & ${end}`,
    index: 'sales-volume',
  };
  const task = (params: Record<string, unknown>) => ({
    id: 1,
    route_url: 'statistics/sales-volume/download-list',
    start_date: start,
    end_date: end,
    add_condition: JSON.stringify({ params }),
  });
  for (const filter of ['auction_site_type', 'auction_site', 'catalog_id', 'sku', 'product_type_cate']) {
    assert.equal(matchingTask([task({ ...query, [filter]: 'restricted' })], query, start, end), undefined);
  }
  assert.equal(matchingTask([task(query)], query, start, end)?.id, 1);
  assert.equal(matchingTask([task({ ...query, sku: '', auction_site: null })], query, start, end)?.id, 1);
  const amazon = { ...query, auction_site_type: 'Amazon' };
  assert.equal(matchingTask([task(query)], amazon, start, end), undefined);
  assert.equal(matchingTask([task(amazon)], amazon, start, end)?.id, 1);
});

test('full list and evidence reads reject short pages, repeated IDs and changed totals', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    let mode = 'complete';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      const page = Number(url.searchParams.get('page'));
      const rows: Array<{ id: number | string; sku: string }> = [
        { id: 1, sku: 'ABC' },
        { id: 2, sku: 'ABCD' },
        { id: 3, sku: 'ABC' },
      ];
      let list = rows.slice((page - 1) * 2, page * 2);
      if (mode === 'short') list = list.slice(0, 1);
      if (mode === 'duplicate' && page === 2) list = [{ id: '2', sku: 'ABC' }];
      return json({
        page,
        pageSize: 2,
        totalCount: mode === 'null-total' ? null : mode === 'changed-total' && page === 2 ? 4 : 3,
        list,
      });
    }) as unknown as typeof fetch;

    const options = { token: 'fake-token', pageSize: 2, fetchAll: true };
    const channels = await api.logisticsChannelList(options);
    assert.equal(channels.complete, true);
    const evidence = await api.supplyEvidence({ ...options, source: 'inventory', sku: 'ABC' });
    assert.deepEqual(
      evidence.map((row) => ('id' in row ? row.id : undefined)),
      [1, 3],
    );
    for (mode of ['short', 'duplicate', 'null-total', 'changed-total']) {
      await assert.rejects(api.logisticsChannelList(options), /pagination|duplicate|totalCount/);
      await assert.rejects(api.supplyEvidence({ ...options, source: 'inventory', sku: 'ABC' }), /pagination|duplicate|totalCount/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('distinct inventory batches and packaging versions survive repeated product IDs', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    let duplicate = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      const page = Number(url.searchParams.get('page'));
      return json({
        page,
        pageSize: 1,
        totalCount: 2,
        list: [
          {
            id: 1,
            sku: 'ABC',
            stock_code: 'DEMO-STOCK',
            advice_id: duplicate ? 'batch1' : `batch${page}`,
            pack_version: duplicate ? '1' : String(page),
          },
        ],
      });
    }) as unknown as typeof fetch;

    const options = { token: 'fake-token', pageSize: 1, fetchAll: true, sku: 'ABC' };
    const cases: Array<() => Promise<{ list: unknown[] }>> = [
      () => api.inventoryList({ ...options, stockCode: 'DEMO-STOCK' }),
      () => api.outerPackageList({ ...options, flowStatus: 2 }),
    ];
    for (const invoke of cases) {
      assert.equal((await invoke()).list.length, 2);
      duplicate = true;
      await assert.rejects(invoke(), /duplicate/);
      duplicate = false;
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('inbound totals reject missing quantities and duplicate receipts but retain zero', () => {
  const row = {
    id: 1,
    sku: 'ABC',
    action_name: '入库',
    in_out_remark: '拼装物料组合SKU:ABC',
    purchase_orderid: 'PZ1',
    put_num: '7',
  };
  const tasks = [{ id: 10, sku: 'ABC', pz_no: 'PZ1', type: '2' }];
  for (const put_num of [null, undefined, '', ' ', 'invalid', -1]) {
    assert.throws(() => summarize('ABC', [{ ...row, put_num }], tasks), /invalid put_num/);
  }
  assert.throws(() => summarize('ABC', [row, { ...row, id: '1', put_num: '9' }], tasks), /duplicate/);
  assert.equal(summarize('ABC', [{ ...row, put_num: '0' }], tasks).quantity, 0);
  assert.equal(summarize('ABC', [row], tasks).quantity, 7);
});

test('inbound pagination rejects overlapping receipts before summing them', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      const page = Number(url.searchParams.get('page'));
      assert.equal(url.searchParams.get('r'), '/warehouse/inventory/product-in-out-record');
      const row = (id: number) => ({
        id,
        sku: 'ABC',
        action_name: '入库',
        in_out_remark: '拼装物料组合SKU:ABC',
        purchase_orderid: 'PZ1',
        put_num: '7',
      });
      return json({
        page,
        pageSize: 100,
        totalCount: 101,
        list: page === 1 ? Array.from({ length: 100 }, (_, i) => row(i + 1)) : [row(100)],
      });
    }) as unknown as typeof fetch;

    await assert.rejects(
      api.stockingAssemblyInbound({
        token: 'fake-token',
        sku: 'ABC',
        startDate: '2026-01-01',
        endDate: '2026-01-31',
      }),
      /duplicate/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('sales pagination rejects overlapping SKU rows and keeps separate platforms', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      const page = Number(url.searchParams.get('page'));
      return json({
        totalCount: 2,
        list: [
          {
            sku: 'ABC',
            auction_site: 'JY',
            auction_site_type: page === 1 ? 'Amazon' : 'Shopify',
            sales_sum: page,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const options = {
      source: 'list',
      token: 'fake-token',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      pageSize: 1,
      fetchAll: true,
    };
    await assert.rejects(api.salesVolumeRanking(options), /duplicate/);
    const platforms = await api.salesVolumeRanking({ ...options, aggregateBy: 'sku-platform' });
    assert.deepEqual(
      platforms.map((row) => row.auctionSiteType),
      ['Shopify', 'Amazon'],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('category summary counts all pages and rejects duplicated SKU rows', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalFetch = globalThis.fetch;
  try {
    let duplicate = false;
    const pages: number[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const query = requestUrl(input).searchParams;
      assert.equal(query.has('product_type_cate'), false);
      const page = Number(query.get('page'));
      pages.push(page);
      const rows = [
        { sku: 'ABC', auction_site: 'JY', catalog_name_cn: 'A' },
        { sku: 'DEF', auction_site: 'JY', catalog_name_cn: 'B' },
        { sku: duplicate ? 'ABC' : 'GHI', auction_site: 'JY', catalog_name_cn: 'A' },
      ];
      return json({ totalCount: 3, list: [rows[page - 1]] });
    }) as unknown as typeof fetch;

    const options = {
      token: 'fake-token',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      pageSize: 1,
      concurrency: 2,
    };
    const result = await api.categorySummary(options);
    assert.deepEqual(
      result.map((row) => [row.categoryNameCn, row.skuSalesRowCount]),
      [
        ['A', 2],
        ['B', 1],
      ],
    );
    assert.equal(result[0].fetchedSkuSalesRowCount, 3);
    assert.equal(result[0].fetchedPageCount, 3);
    assert.deepEqual(pages, [1, 2, 3]);
    duplicate = true;
    await assert.rejects(api.categorySummary(options), /duplicate SKU/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test('product and packaging exports use configured tokens, reject ambiguity and pin task IDs', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-auth-regression-')));
  const config = path.join(directory, 'config.json');
  await fs.writeFile(config, JSON.stringify({ token: 'config-token' }));
  const restoreEnv = setEnv({
    NEW_ERP_BASE_URL: 'https://audit.invalid',
    NEW_ERP_CONFIG: config,
    NEW_ERP_TOKEN: '',
    NEW_ERP_USERNAME: '',
    NEW_ERP_PASSWORD: '',
  });
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  try {
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      originalTimeout(callback, delay === 3000 ? 0 : delay, ...args)) as unknown as typeof setTimeout;

    let submitted = false;
    let mode = 'complete';
    let route = '';
    let polls = 0;
    let expectedToken = '';
    const downloads: Array<string | null> = [];
    const sampleXlsx = writeTable([['sku', 'price'], ['DEMO-SKU', '1']]);
    const task = (id: string, status = '3') => ({
      id,
      status,
      route_url: route.slice(1),
      field_selects: '{"basic":["sku","name_cn","price"]}',
      add_condition: route.includes('outer-package')
        ? '{"flow_status":"2"}'
        : '{"data_range_type":"1","inventory_display_mode":"1","export_data_type":"1"}',
    });

    globalThis.fetch = (async (input: string | URL | Request, options?: RequestInit) => {
      const url = requestUrl(input);
      const current = url.searchParams.get('r');
      assert.equal(headerValue(options?.headers, 'token'), expectedToken);
      if (current === route) {
        submitted = true;
        return json({});
      }
      if (current === '/settings/download-center/index') {
        if (!submitted) return json({ list: [] });
        polls++;
        let list: Array<Record<string, unknown>> = [task('ours')];
        if (mode === 'ambiguous') list.unshift(task('other'));
        if (mode === 'pin') list = polls === 1 ? [task('ours', '2')] : [task('other'), task('ours')];
        if (mode === 'malformed') list.unshift({ ...task('bad'), field_selects: 'bad-json', add_condition: 'bad-json' });
        if (mode === 'failed') list = [{ ...task('ours', '4'), error_reason: `denied ${expectedToken}` }];
        return json({ list });
      }
      assert.equal(current, '/settings/download-center/download-file');
      downloads.push(url.searchParams.get('id'));
      return new Response(new Uint8Array(sampleXlsx), { headers: { 'content-disposition': 'attachment' } });
    }) as unknown as typeof fetch;

    const exportCases: Array<{
      exportRoute: string;
      run: (token?: string) => Promise<{ taskId: string }>;
    }> = [
      {
        exportRoute: '/products/game-product-list/product-export',
        run: (token) => api.exportGameProducts(token ? { token } : {}),
      },
      {
        exportRoute: '/products/outer-package-product/export',
        run: (token) => api.exportOuterPackages(token ? { flowStatus: 2, token } : { flowStatus: 2 }),
      },
    ];

    for (const { exportRoute, run } of exportCases) {
      route = exportRoute;
      for (mode of ['complete', 'ambiguous', 'pin', 'malformed']) {
        submitted = false;
        polls = 0;
        downloads.length = 0;
        expectedToken = 'config-token';
        if (mode === 'ambiguous') {
          await assert.rejects(run(), /multiple matching/);
          assert.equal(downloads.length, 0);
        } else {
          assert.equal((await run()).taskId, 'ours');
          assert.deepEqual(downloads, ['ours']);
        }
      }
      process.env.NEW_ERP_TOKEN = 'env-token';
      expectedToken = 'env-token';
      submitted = false;
      mode = 'complete';
      await run();
      expectedToken = 'explicit-token';
      submitted = false;
      await run(expectedToken);
      submitted = false;
      mode = 'failed';
      await assert.rejects(run(expectedToken), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /denied/);
        return !error.message.includes(expectedToken);
      });
      process.env.NEW_ERP_TOKEN = '';
    }
  } finally {
    globalThis.setTimeout = originalTimeout;
    globalThis.fetch = originalFetch;
    restoreEnv();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('all export downloads refuse cross-origin redirects', async () => {
  let leakedRequests = 0;
  let submitted = false;
  let exportRoute = '';
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-redirect-regression-')));
  const destination = await startServer((_request, response) => {
    leakedRequests++;
    response.setHeader('content-disposition', 'attachment');
    response.end('PKleaked');
  });
  const query = {
    auction_site: 'JY',
    site_type: 'DEMO-DEST',
    status: '',
    time_type: 'out_time',
    scan_date: '2026-01-01 00:00:00 & 2026-01-31 23:59:59',
  };
  const start = '2026-01-01 00:00:00';
  const end = '2026-01-31 23:59:59';
  const params = {
    mode: 'sku',
    aggregate_by: 'sku',
    date_dimension: 'monthly',
    date_range: `${start} & ${end}`,
    index: 'sales-volume',
  };
  const marketOrderPayload = {
    is_merge: '0',
    export_field_basic: ['id', 'transaction_id'],
    export_field_product_info: ['sku_str'],
    export_field_receinfo: [],
    export_field_seller_info: [],
    export_field_transaction_info: [],
    export_field_warehouse_info: [],
    search_params: { search_type: '3', order_status: '', created_at: `${start} & ${end}` },
    type: 1,
  };
  const origin = await startServer((request, response) => {
    const route = new URL(request.url || '/', 'http://local').searchParams.get('r');
    if (route === '/settings/download-center/download-file') {
      response.writeHead(302, { Location: `${destination.baseUrl}/capture` });
      response.end();
      return;
    }
    let data: unknown;
    if (route === exportRoute) {
      submitted = true;
      data = {};
      request.resume();
    } else if (route === '/warehouse/packing-order/list') {
      data = { totalCount: 1, list: [{ id: 1, site_type: 'DEMO-DEST' }] };
    } else if (route === '/settings/download-center/index') {
      data = {
        list: submitted
          ? [
              {
                id: 1,
                status: '3',
                route_url: exportRoute.slice(1),
                field_selects: exportRoute.includes('market-order')
                  ? 'id,transaction_id,sku_str'
                  : '{"basic":["sku","name_cn","price"]}',
                add_condition: JSON.stringify(
                  exportRoute.includes('outer-package')
                    ? { flow_status: '2' }
                    : exportRoute.includes('game-product-list')
                      ? { data_range_type: '1', inventory_display_mode: '1', export_data_type: '1' }
                      : exportRoute.includes('packing-order/down-packing-detail')
                        ? query
                        : exportRoute.includes('market-order')
                          ? marketOrderPayload
                          : { params },
                ),
                start_date: start,
                end_date: end,
              },
            ]
          : [],
      };
    } else {
      response.statusCode = 404;
      response.end('{}');
      return;
    }
    response.end(JSON.stringify({ code: 200, data }));
  });
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: origin.baseUrl });
  try {
    const redirectCases: Array<{ route: string; run: () => Promise<unknown> }> = [
      {
        route: '/products/game-product-list/product-export',
        run: () => api.exportGameProducts({ token: 'fake-audit-token' }),
      },
      {
        route: '/products/outer-package-product/export',
        run: () => api.exportOuterPackages({ token: 'fake-audit-token', flowStatus: 2 }),
      },
      {
        route: '/warehouse/packing-order/down-packing-detail',
        run: () => api.exportPackingDetails({
          token: 'fake-audit-token',
          project: 'JY',
          warehouses: ['DEMO-DEST'],
          startDate: '2026-01-01',
          endDate: '2026-01-31',
        }),
      },
      {
        route: '/statistics/sales-volume/download-list',
        run: () => api.salesVolumeExport({
          token: 'fake-audit-token',
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          output: path.join(directory, 'sales.csv'),
        }),
      },
      {
        route: '/marketing/market-order/export',
        run: () => api.marketOrderExport({
          token: 'fake-audit-token',
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          fields: ['id', 'transaction_id', 'sku_str'],
        }),
      },
      {
        route: '/warehouse/packing-order/down-freeze',
        run: () => api.exportPackingFreeze({ token: 'fake-audit-token' }),
      },
      {
        route: '/products/product-declare-archive/export',
        run: () => api.exportProductDeclarationArchive({ token: 'fake-audit-token' }),
      },
    ];
    for (const { route, run } of redirectCases) {
      exportRoute = route;
      submitted = false;
      await assert.rejects(run());
    }
    assert.equal(leakedRequests, 0);
    await assert.rejects(fs.access(path.join(directory, 'sales.csv')), { code: 'ENOENT' });
  } finally {
    restoreEnv();
    await origin.close();
    await destination.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('all export polls abort within the remaining deadline instead of waiting a full request timeout', async () => {
  const restoreEnv = setEnv({ NEW_ERP_BASE_URL: 'https://audit.invalid' });
  const originalDateNow = Date.now;
  const originalTimeout = globalThis.setTimeout;
  const originalFetch = globalThis.fetch;
  const keepAlive = setInterval(() => {}, 1000);
  try {
    let clock = 0;
    let route = '';
    let calls = 0;
    let aborted = false;
    Date.now = () => clock;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      assert.ok((delay ?? 0) <= 25, `poll sleep exceeds the remaining deadline: ${delay}`);
      return originalTimeout(callback, 0, ...args);
    }) as unknown as typeof setTimeout;

    const start = '2026-01-01 00:00:00';
    const end = '2026-01-31 23:59:59';
    const params = {
      mode: 'sku',
      aggregate_by: 'sku',
      date_dimension: 'monthly',
      date_range: `${start} & ${end}`,
      index: 'sales-volume',
    };
    const packing = {
      auction_site: 'JY',
      site_type: 'DEMO-DEST',
      status: '',
      time_type: 'out_time',
      scan_date: `${start} & ${end}`,
    };
    const marketOrderPayload = {
      is_merge: '0',
      export_field_basic: ['id', 'transaction_id'],
      export_field_product_info: ['sku_str'],
      export_field_receinfo: [],
      export_field_seller_info: [],
      export_field_transaction_info: [],
      export_field_warehouse_info: [],
      search_params: { search_type: '3', order_status: '', created_at: `${start} & ${end}` },
      type: 1,
    };

    globalThis.fetch = (async (input: string | URL | Request, options?: RequestInit) => {
      const current = requestUrl(input).searchParams.get('r');
      if (current === route) return json({});
      if (current === '/warehouse/packing-order/list') return json({ totalCount: 1, list: [{ id: 1, site_type: 'DEMO-DEST' }] });
      assert.equal(current, '/settings/download-center/index');
      calls++;
      if (calls === 1) return json({ list: [] });
      if (calls === 2) {
        clock = 20 * 60_000 - 25;
        return json({
          list: [
            {
              id: 'ours',
              status: '2',
              route_url: route.slice(1),
              start_date: start,
              end_date: end,
              field_selects: route.includes('market-order')
                ? 'id,transaction_id,sku_str'
                : '{"basic":["sku","name_cn","price"]}',
              add_condition: JSON.stringify(
                route === '/statistics/sales-volume/download-list'
                  ? { params }
                  : route.includes('game-product-list')
                    ? { data_range_type: '1', inventory_display_mode: '1', export_data_type: '1' }
                    : route.includes('packing-order/down-packing-detail')
                      ? packing
                      : route.includes('market-order')
                        ? marketOrderPayload
                        : { flow_status: '2' },
              ),
            },
          ],
        });
      }
      const signal = options?.signal;
      assert.ok(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const pollCases: Array<{ exportRoute: string; run: () => Promise<unknown> }> = [
      {
        exportRoute: '/products/game-product-list/product-export',
        run: () => api.exportGameProducts({ token: 'fake-token' }),
      },
      {
        exportRoute: '/products/outer-package-product/export',
        run: () => api.exportOuterPackages({ token: 'fake-token', flowStatus: 2 }),
      },
      {
        exportRoute: '/warehouse/packing-order/down-packing-detail',
        run: () => api.exportPackingDetails({
          token: 'fake-token',
          project: 'JY',
          warehouses: ['DEMO-DEST'],
          startDate: '2026-01-01',
          endDate: '2026-01-31',
        }),
      },
      {
        exportRoute: '/statistics/sales-volume/download-list',
        run: () => api.salesVolumeExport({
          token: 'fake-token',
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          output: path.join(os.tmpdir(), `erp-deadline-${process.pid}.csv`),
        }),
      },
      {
        exportRoute: '/marketing/market-order/export',
        run: () => api.marketOrderExport({
          token: 'fake-token',
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          fields: ['id', 'transaction_id', 'sku_str'],
        }),
      },
      {
        exportRoute: '/warehouse/packing-order/down-freeze',
        run: () => api.exportPackingFreeze({ token: 'fake-token' }),
      },
      {
        exportRoute: '/products/product-declare-archive/export',
        run: () => api.exportProductDeclarationArchive({ token: 'fake-token' }),
      },
    ];

    for (const { exportRoute, run } of pollCases) {
      route = exportRoute;
      calls = 0;
      clock = 0;
      aborted = false;
      await assert.rejects(run(), /timed out|timeout|aborted/i);
      assert.equal(calls, 3);
      assert.equal(aborted, true);
    }
  } finally {
    clearInterval(keepAlive);
    Date.now = originalDateNow;
    globalThis.setTimeout = originalTimeout;
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
}, 3000);
