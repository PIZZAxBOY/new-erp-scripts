import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import {
  exportGameProducts,
  exportOuterPackages,
  exportPackingDetails,
  packingOrderList,
  salesVolumeRanking,
} from '../src/index.ts';
import { summarize } from '../src/stocking-assembly-inbound.ts';
import { writeTable } from '../src/xlsx-merge.ts';
import type { PackingExportProgress } from '../src/packing-detail-export.ts';
import type { PackingOrderListOptions } from '../src/packing-order-list.ts';

const root = path.resolve(import.meta.dir, '..');
const srcRoot = path.join(root, 'src');

test('outer package export submits flow status and downloads the matching task', async () => {
  const sampleXlsx = writeTable([['sku', 'flow_status'], ['DEMO-PACK', '2']]);
  let submitted = false;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      response.end(
        JSON.stringify({
          code: 200,
          data: {
            list: submitted
              ? [
                  {
                    id: 43,
                    route_url: 'products/outer-package-product/export',
                    add_condition: '{"flow_status":"2"}',
                    status: '3',
                  },
                ]
              : [],
          },
        }),
      );
    } else if (route === '/products/outer-package-product/export') {
      assert.equal(url.searchParams.get('flow_status'), '2');
      submitted = true;
      response.end(JSON.stringify({ code: 200, data: {} }));
    } else if (route === '/settings/download-center/download-file') {
      response.setHeader('content-disposition', 'attachment; filename=pack.xlsx');
      response.end(sampleXlsx);
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const previous = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const result = await exportOuterPackages({ token: 'test-token', flowStatus: '2' });
    assert.equal(result.taskId, '43');
    assert.deepEqual(Buffer.from(result.file), sampleXlsx);
    await assert.rejects(exportOuterPackages({ token: 'test-token', flowStatus: '9' }), /flowStatus/);
  } finally {
    if (previous === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('product export submits selected fields and downloads the completed task', async () => {
  const sampleXlsx = writeTable([['sku', 'price'], ['DEMO-SKU', '12.5']]);
  let submitted = false;
  let exportRoute = '/products/game-product-list/product-export';
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      response.end(
        JSON.stringify({
          code: 200,
          data: {
            list: submitted
              ? [
                  {
                    id: 42,
                    route_url: exportRoute.slice(1),
                    field_selects: '{"basic":["sku","price"]}',
                    add_condition: '{"data_range_type":"1","inventory_display_mode":"1","export_data_type":"1"}',
                    status: '3',
                  },
                ]
              : [],
          },
        }),
      );
    } else if (route === exportRoute) {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        assert.match(body, /request_data\[export_filed\]\[basic\]\[0\]/);
        assert.match(body, /sku/);
        submitted = true;
        response.end(JSON.stringify({ code: 200, data: {} }));
      });
    } else if (route === '/settings/download-center/download-file') {
      response.setHeader('content-disposition', 'attachment; filename=products.xlsx');
      response.end(sampleXlsx);
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const previous = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const result = await exportGameProducts({ token: 'test-token', fields: ['sku', 'price'] });
    assert.equal(result.taskId, '42');
    assert.deepEqual(Buffer.from(result.file), sampleXlsx);
    submitted = false;
    exportRoute = '/products/game-product-list/disuse-product-export';
    const retired = await exportGameProducts({ token: 'test-token', fields: ['sku', 'price'], disused: true });
    assert.equal(retired.taskId, '42');
    assert.deepEqual(Buffer.from(retired.file), sampleXlsx);
  } finally {
    if (previous === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('stocking inbound counts only linked backup assembly receipts for the exact SKU', () => {
  const inventory = [
    { id: 1, sku: 'DEMO-SKU-002', action_name: '入库', in_out_remark: '拼装物料组合SKU:DEMO-SKU-002_1', purchase_orderid: 'PZ1', put_num: '467' },
    { id: 2, sku: 'DEMO-SKU-002', action_name: '入库', in_out_remark: '其他--采购进货', purchase_orderid: 'PZ1', put_num: '500' },
    { id: 3, sku: 'DEMO-SKU-002WS', action_name: '入库', in_out_remark: '拼装物料组合SKU:DEMO-SKU-002WS_1', purchase_orderid: 'PZ1', put_num: '100' },
    { id: 4, sku: 'DEMO-SKU-002', action_name: '入库', in_out_remark: '拼装物料组合SKU:DEMO-SKU-002_2', purchase_orderid: 'PZ2', put_num: '200' },
  ];
  const tasks = [
    { id: 10, sku: 'DEMO-SKU-002', pz_no: 'PZ1', type: '2' },
    { id: 11, sku: 'DEMO-SKU-002', pz_no: 'PZ2', type: '1' },
  ];
  const result = summarize('DEMO-SKU-002', inventory, tasks);
  assert.equal(result.quantity, 467);
  assert.deepEqual(
    result.records.map((row) => row.inventoryId),
    [1],
  );
});

function runApi(
  script: string,
  options: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const filename = path.join(srcRoot, script);
  const code = `
    const { main } = await import(${JSON.stringify(filename)});
    try {
      const value = await main(${JSON.stringify(options)});
      process.stdout.write(JSON.stringify(value));
    } catch (error) {
      process.stderr.write(String(error?.message || error));
      process.exitCode = error?.exitCode || 1;
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { cwd: root, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('packing APIs preserve scope and export only the matching native task', async () => {
  const options: PackingOrderListOptions = {
    token: 'test-token',
    project: 'YS',
    warehouses: ['DEMO-DEST', 'OVERSEAS'],
    startDate: '2026-09-01',
    endDate: '2026-09-30',
  };
  const query = {
    auction_site: 'YS',
    site_type: 'DEMO-DEST,OVERSEAS',
    status: '',
    time_type: 'out_time',
    scan_date: '2026-09-01 00:00:00 & 2026-09-30 23:59:59',
  };
  let mode = 'complete';
  let submitted = false;
  let polls = 0;
  let clock = 0;
  const calls: string[] = [];
  const originalDateNow = Date.now;
  const originalTimeout = globalThis.setTimeout;
  Date.now = () => clock;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    originalTimeout(callback, delay === 3000 ? 0 : delay, ...args)) as unknown as typeof setTimeout;

  const task = (id: string, condition: Record<string, string> = query, status = '3') => ({
    id,
    route_url: 'warehouse/packing-order/down-packing-detail',
    add_condition: JSON.stringify(condition),
    status,
  });
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const route = url.searchParams.get('r') || '';
    calls.push(route);
    assert.equal(request.headers.token, 'test-token');
    if (route === '/warehouse/packing-order/list') {
      for (const [key, value] of Object.entries(query)) assert.equal(url.searchParams.get(key), value);
      assert.equal(url.searchParams.has('dest_type'), false);
      const list = mode === 'empty' ? [] : [{ id: 'box1', site_type: mode === 'foreign' ? 'OTHER' : 'OVERSEAS' }];
      const totalCount = mode === 'bad-total' ? null : mode === 'empty' ? 0 : 1;
      response.end(JSON.stringify({ code: 200, data: { list, totalCount } }));
    } else if (route === '/warehouse/packing-order/down-packing-detail') {
      for (const [key, value] of Object.entries(query)) assert.equal(url.searchParams.get(key), value);
      assert.equal(url.searchParams.has('page'), false);
      submitted = true;
      response.end(JSON.stringify({ code: 200, data: {} }));
    } else if (route === '/settings/download-center/index') {
      const list: Array<Record<string, unknown>> = [task('old')];
      if (submitted) {
        polls++;
        list.push(task('other', { ...query, auction_site: 'JY' }), { ...task('malformed'), add_condition: 'not-json' });
        if (mode === 'timeout') clock += 20 * 60_000;
        else {
          const status = mode === 'failed' ? '4' : mode === 'pending' && polls === 1 ? '2' : '3';
          list.push({ ...task('new', query, status), error_reason: '暂无数据' });
          if (mode === 'ambiguous') list.push(task('new2'));
        }
      }
      response.end(JSON.stringify({ code: 200, data: { list } }));
    } else if (route === '/settings/download-center/download-file') {
      assert.equal(url.searchParams.get('id'), 'new');
      if (mode !== 'missing-attachment') response.setHeader('content-disposition', 'attachment; filename=packing.xlsx');
      response.end(mode === 'bad-file' ? 'not an xlsx' : 'PKnative-xlsx');
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const previousUrl = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-packing-test-')));
  const reset = (value: string) => {
    mode = value;
    submitted = false;
    polls = 0;
    calls.length = 0;
    clock = 0;
  };
  try {
    const listing = await packingOrderList(options);
    assert.equal(listing.list[0].site_type, 'OVERSEAS');
    assert.equal(listing.totalCount, 1);
    assert.deepEqual(listing.query, query);
    assert.deepEqual(calls, ['/warehouse/packing-order/list']);
    reset('pending');
    const progress: PackingExportProgress[] = [];
    const result = await exportPackingDetails({ ...options, onProgress: (value) => { progress.push(value); } });
    assert.equal(result.taskId, 'new');
    assert.equal(result.file?.toString(), 'PKnative-xlsx');
    assert.equal(result.boxes, 1);
    assert.deepEqual(result.query, query);
    assert.deepEqual(
      progress.map((row) => row.stage),
      ['waiting', 'download'],
    );
    assert.equal(polls, 2);
    assert.equal(calls.filter((route) => route.endsWith('/down-packing-detail')).length, 1);
    reset('empty');
    const empty = await exportPackingDetails(options);
    assert.equal(empty.file, null);
    assert.equal(empty.boxes, 0);
    assert.equal(empty.taskId, '');
    assert.deepEqual(calls, ['/warehouse/packing-order/list']);
    reset('complete');
    const output = path.join(directory, 'packing.xlsx');
    const written = await exportPackingDetails({ ...options, output });
    assert.equal(written.bytes, 13);
    assert.equal((await fs.readFile(output)).toString(), 'PKnative-xlsx');
    assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
    calls.length = 0;
    await assert.rejects(exportPackingDetails({ ...options, output }), /already exists/);
    assert.equal(calls.length, 0);
    reset('empty');
    const emptyOutput = path.join(directory, 'empty.xlsx');
    assert.equal((await exportPackingDetails({ ...options, output: emptyOutput })).output, null);
    await assert.rejects(fs.access(emptyOutput), { code: 'ENOENT' });
    const scenarios: Array<[string, RegExp]> = [
      ['foreign', /outside/],
      ['bad-total', /pagination/],
      ['failed', /暂无数据/],
      ['ambiguous', /multiple matching/],
      ['timeout', /timed out/],
      ['bad-file', /not an XLSX/],
      ['missing-attachment', /download failed/],
    ];
    for (const [scenario, message] of scenarios) {
      reset(scenario);
      await assert.rejects(exportPackingDetails(options), message);
      assert.equal(
        calls.filter((route) => route.endsWith('/down-packing-detail')).length,
        ['foreign', 'bad-total'].includes(scenario) ? 0 : 1,
      );
    }
    const invalidInputs: Array<Record<string, unknown>> = [
      { warehouses: [] },
      { warehouses: ['DEMO-DEST', 'DEMO-DEST'] },
      { warehouses: ' DEMO-DEST' },
      { warehouses: 'DEMO-DEST,' },
      { warehouses: 'DEMO-DEST;OVERSEAS' },
      { startDate: '2026-02-30' },
      { endDate: '2026-08-01' },
      { project: '' },
      { pageSize: 101 },
    ];
    for (const invalid of invalidInputs) {
      calls.length = 0;
      await assert.rejects(
        packingOrderList({ ...options, ...invalid } as unknown as PackingOrderListOptions),
        /warehouses|Date|project|pageSize/,
      );
      assert.equal(calls.length, 0);
    }
  } finally {
    Date.now = originalDateNow;
    globalThis.setTimeout = originalTimeout;
    if (previousUrl === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previousUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('invalid business input fails before contacting the ERP', async () => {
  await assert.rejects(
    salesVolumeRanking({ startDate: 'not-a-date', endDate: '2026-01-01' }),
    /startDate/,
  );
});

test('the JavaScript API logs in and queries the ERP with native Node APIs', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-cli-login-test-')));
  await fs.writeFile(path.join(directory, 'config.json'), '{}');
  const calls: Array<{ url: URL; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      calls.push({ url, headers: request.headers, body });
      response.setHeader('content-type', 'application/json');
      if (url.searchParams.get('r') === '/user/check-login') {
        response.end(JSON.stringify({ code: 200, data: { token: 'mock-token' } }));
        return;
      }
      response.end(
        JSON.stringify({
          code: 200,
          data: {
            page: 1,
            pageSize: 20,
            totalCount: 1,
            list: [
              {
                id: 42,
                sku: 'ABC',
                name_cn: '测试产品',
                price: '12.5',
                pure_weight: '0.8',
                sale_in_7_days: '3',
                sale_in_30_days: '9',
                sku_info: { product_type_text: '顶级物料' },
              },
            ],
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  try {
    const address = server.address() as AddressInfo;
    const result = await runApi(
      'game-product-list.ts',
      { sku: 'ABC', username: 'user', password: 'pass' },
      {
        ...process.env,
        NEW_ERP_BASE_URL: `http://127.0.0.1:${address.port}`,
        NEW_ERP_TOKEN: '',
        NEW_ERP_CONFIG: path.join(directory, 'config.json'),
        NEW_ERP_SESSION_FILE: path.join(directory, 'session.json'),
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.searchParams.get('r'), '/user/check-login');
    assert.equal(calls[1].url.searchParams.get('r'), '/products/game-product-list/index');
    assert.equal(calls[1].headers.token, 'mock-token');
    assert.deepEqual(JSON.parse(result.stdout), [
      {
        id: 42,
        sku: 'ABC',
        nameCn: '测试产品',
        productType: '顶级物料',
        skuType: null,
        packVersion: null,
        bomStatus: null,
        saleStatus: null,
        purchaser: null,
        developer: null,
        stockUser: null,
        price: 12.5,
        pureWeight: 0.8,
        saleIn7Days: 3,
        saleIn30Days: 9,
        totalCount: 1,
        imageUrl: null,
        rawJson: null,
      },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sales command expands a parent catalog from the ERP without catalog map config', async () => {
  const calls: URL[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    calls.push(url);
    response.setHeader('content-type', 'application/json');
    if (url.searchParams.get('r') === '/products/game-product-list/selected-options') {
      response.end(
        JSON.stringify({
          code: 200,
          data: {
            catalog_list: [
              {
                id: 10,
                name_cn: '父类',
                son: [{ id: 11, parent: 10, name_cn: '子类' }],
              },
            ],
          },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        code: 200,
        data: {
          totalCount: 1,
          list: [{ sku: 'ABC', catalog_name_cn: '子类', sales_sum: 1, mean: 1 }],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  try {
    const result = await runApi(
      'sales-volume-ranking.ts',
      {
        source: 'list',
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        catalogId: '10',
        token: 'mock-token',
      },
      {
        ...process.env,
        NEW_ERP_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls[0].searchParams.get('r'), '/products/game-product-list/selected-options');
    assert.equal(calls[1].searchParams.get('catalog_id'), '10,11');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('sales SKU search removes ERP prefix matches and sends platform options', async () => {
  const calls: URL[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    calls.push(url);
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        code: 200,
        data: {
          totalCount: 2,
          list: [
            { sku: 'ABC', auction_site_type: 'Amazon', sales_sum: 3 },
            { sku: 'ABCD', auction_site_type: 'Amazon', sales_sum: 7 },
          ],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const result = await runApi(
      'sales-volume-ranking.ts',
      {
        source: 'list',
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        sku: 'ABC',
        aggregateBy: 'sku-platform',
        auctionSiteType: 'Amazon',
        token: 'mock-token',
      },
      { ...process.env, NEW_ERP_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls[0].searchParams.get('aggregate_by'), 'sku-platform');
    assert.equal(calls[0].searchParams.get('auction_site_type'), 'Amazon');
    assert.equal(calls[0].searchParams.get('sku'), 'ABC');
    const parsed = JSON.parse(result.stdout) as Array<{ sku: string; sales: number; totalCount: number }>;
    assert.deepEqual(
      parsed.map((row) => [row.sku, row.sales, row.totalCount]),
      [['ABC', 3, 1]],
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('plan evidence reads detail and keeps only exact SKU rows', async () => {
  const calls: URL[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    calls.push(url);
    response.setHeader('content-type', 'application/json');
    const data = url.searchParams.get('r') === '/warehouse/sales-plan-order/view-detail'
      ? { data: [{ sku: 'ABC', num: 4 }, { sku: 'ABCD', num: 40 }, { sku: 'ABC', num: 5 }] }
      : { totalCount: 1, list: [{ id: 7, confirmed_no: 'P7', sku: 'ABCD', num: 49, add_time: '2026-01-03' }] };
    response.end(JSON.stringify({ code: 200, data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const result = await runApi(
      'supply-evidence.ts',
      {
        source: 'plan',
        sku: 'ABC',
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        token: 'mock-token',
      },
      { ...process.env, NEW_ERP_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls[0].searchParams.get('add_time'), '2026-01-01 00:00:00 & 2026-01-31 23:59:59');
    assert.equal(calls[1].searchParams.get('id'), '7');
    assert.equal(calls[1].searchParams.get('confirmed_no'), 'P7');
    const parsed = JSON.parse(result.stdout) as Array<{ plannedNum: number }>;
    assert.deepEqual(
      parsed.map((row) => row.plannedNum),
      [4, 5],
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('an optional config file supplies the ERP base URL and env wins for the API', async () => {
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        code: 200,
        data: {
          product_basic_info: { id: 42, sku: 'ABC', name_cn: '测试产品' },
          product_sku_version_list: [],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  const tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'new-erp-config-')));
  const configPath = path.join(tempDir, 'config.json');
  const address = server.address() as AddressInfo;
  await fs.writeFile(
    configPath,
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${address.port}`,
    }),
  );

  try {
    const result = await runApi(
      'product-detail.ts',
      { id: 42, token: 'mock-token' },
      {
        ...process.env,
        NEW_ERP_CONFIG: configPath,
        NEW_ERP_BASE_URL: '',
        NEW_ERP_TOKEN: '',
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as Array<{ id: number }>)[0].id, 42);

    await fs.writeFile(configPath, JSON.stringify({ baseUrl: 'http://127.0.0.1:1' }));
    const overrideResult = await runApi(
      'product-detail.ts',
      { id: 42, token: 'mock-token' },
      {
        ...process.env,
        NEW_ERP_CONFIG: configPath,
        NEW_ERP_BASE_URL: `http://127.0.0.1:${address.port}`,
        NEW_ERP_TOKEN: '',
      },
    );

    assert.equal(overrideResult.status, 0, overrideResult.stderr);
    assert.equal((JSON.parse(overrideResult.stdout) as Array<{ id: number }>)[0].id, 42);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
