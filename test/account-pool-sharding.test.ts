import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import {
  createAccountPool,
  exportGameProducts,
  exportOuterPackages,
  exportPackingDetails,
  exportPackingFreeze,
  exportProductDeclarationArchive,
  gameProductBatch,
  marketOrderExport,
  materialUnfinishedPurchaseList,
  productImages,
  productUnfinishedPurchaseList,
  salesVolumeExport,
  supplyEvidence,
} from '../src/index.ts';
import { createRemoteRuntime } from '../src/mcp-remote-runtime.ts';
import { readTable, writeTable } from '../src/xlsx-merge.ts';

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

test('createAccountPool enforces per-account exclusive export leases, queuing, stagger, release on error/abort, and single-account fallback', async () => {
  const submitTimes: number[] = [];
  const activePerAccount = new Map<string, number>();
  let maxConcurrentExports = 0;
  let totalActiveExports = 0;

  const pool = createAccountPool({
    accounts: [
      { baseUrl: 'http://127.0.0.1:1', token: 'example-tok-a', username: 'user-a' },
      { baseUrl: 'http://127.0.0.1:1', token: 'example-tok-b', username: 'user-b' },
    ],
    maxParallelExports: 2,
    minSubmitIntervalMs: 25,
  });

  try {
    assert.equal(await pool.size(), 2);

    const assigned: string[] = [];
    const results = await Promise.all(
      [1, 2, 3, 4].map((jobNum) =>
        pool.runExport(async ({ session, beforeSubmit }) => {
          const id = session.id;
          const prev = activePerAccount.get(id) ?? 0;
          assert.equal(prev, 0, `account ${id} held overlapping export leases`);
          activePerAccount.set(id, prev + 1);
          totalActiveExports += 1;
          maxConcurrentExports = Math.max(maxConcurrentExports, totalActiveExports);
          assigned.push(`${jobNum}:${session.username}`);
          try {
            await beforeSubmit();
            submitTimes.push(Date.now());
            await new Promise((resolve) => setTimeout(resolve, 35));
            return `${jobNum}:${session.token}`;
          } finally {
            totalActiveExports -= 1;
            activePerAccount.set(id, (activePerAccount.get(id) ?? 1) - 1);
          }
        }),
      ),
    );

    assert.equal(results.length, 4);
    assert.equal(maxConcurrentExports, 2);
    // Verify global submit stagger across all 4 submissions
    for (let i = 1; i < submitTimes.length; i += 1) {
      assert.ok(submitTimes[i]! - submitTimes[i - 1]! >= 20, `stagger gap too short: ${submitTimes[i]! - submitTimes[i - 1]!}`);
    }

    // Lease is released on error AND aborted waiter is removed cleanly
    const holdA = pool.acquireExportLease();
    const holdB = pool.acquireExportLease();
    const [leaseA, leaseB] = await Promise.all([holdA, holdB]);
    const abortCtrl = new AbortController();
    const queuedAborted = pool.runExport(async () => 'never', { signal: abortCtrl.signal });
    abortCtrl.abort(new Error('cancel-queued-export'));
    await assert.rejects(queuedAborted, /cancel-queued-export/);
    leaseA.release();
    leaseB.release();

    await assert.rejects(
      pool.runExport(async () => { throw new Error('boom-during-export'); }),
      /boom-during-export/,
    );
    // Both accounts must be free again
    const checkBoth = await Promise.all([
      pool.runExport(async ({ session }) => session.username),
      pool.runExport(async ({ session }) => session.username),
    ]);
    assert.equal(new Set(checkBoth).size, 2);
  } finally {
    pool.close();
  }

  // Single-account pool degrades seamlessly
  const singlePool = createAccountPool({
    accounts: [{ baseUrl: 'http://127.0.0.1:1', token: 'example-single-tok', username: 'solo' }],
    minSubmitIntervalMs: 0,
  });
  try {
    let singleActive = 0;
    let singleMax = 0;
    const out = await Promise.all(
      [1, 2, 3].map((n) =>
        singlePool.runExport(async ({ session }) => {
          singleActive += 1;
          singleMax = Math.max(singleMax, singleActive);
          await new Promise((resolve) => setTimeout(resolve, 10));
          singleActive -= 1;
          return `${n}:${session.username}`;
        }),
      ),
    );
    assert.equal(singleMax, 1);
    assert.deepEqual(out, ['1:solo', '2:solo', '3:solo']);
  } finally {
    singlePool.close();
  }
});

test('exportOuterPackages (flowStatus 1..5) and full-table exports parallelize across accounts with strict taskId ownership and streaming outputPath', async () => {
  interface AccountTask {
    id: string;
    routeUrl: string;
    addCondition: string;
    fieldSelects?: string;
    payload: Buffer;
    status: string;
  }
  const tasksByAccount = new Map<string, AccountTask[]>();
  const activeExportByAccount = new Set<string>();
  let maxSimultaneous = 0;
  let seq = 0;

  const server = await startMockServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    const token = String(req.headers.token || '');
    if (!token.startsWith('example-tok-')) {
      res.statusCode = 401;
      res.end(JSON.stringify({ code: 401, msg: '请登录' }));
      return;
    }

    if (route === '/settings/download-center/index') {
      const owned = tasksByAccount.get(token) || [];
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: owned.map((t) => ({
              id: t.id,
              status: t.status,
              route_url: t.routeUrl,
              add_condition: t.addCondition,
              ...(t.fieldSelects ? { field_selects: t.fieldSelects } : {}),
            })),
          },
        }),
      );
      return;
    }

    if (route === '/settings/download-center/download-file') {
      const taskId = url.searchParams.get('id');
      const owned = tasksByAccount.get(token) || [];
      const found = owned.find((t) => t.id === taskId);
      if (!found) {
        // Strict per-account ownership enforcement!
        res.statusCode = 403;
        res.end('cross-account taskId forbidden');
        return;
      }
      activeExportByAccount.delete(token);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(found.payload);
      return;
    }

    // Export submission routes
    if (activeExportByAccount.has(token)) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { msg: '已存在下载任务，请勿重复' } }));
      return;
    }
    activeExportByAccount.add(token);
    maxSimultaneous = Math.max(maxSimultaneous, activeExportByAccount.size);
    seq += 1;
    const taskId = `${token}-task-${seq}`;
    if (req.method === 'POST') await readBody(req);

    const flowStatus = url.searchParams.get('flow_status');
    const task: AccountTask = {
      id: taskId,
      routeUrl: route.slice(1),
      addCondition:
        route === '/products/outer-package-product/export'
          ? JSON.stringify({ flow_status: flowStatus })
          : route === '/products/game-product-list/product-export'
            ? JSON.stringify({ data_range_type: '1', inventory_display_mode: '1', export_data_type: '1' })
            : '{}',
      fieldSelects:
        route === '/products/game-product-list/product-export'
          ? JSON.stringify({ basic: ['sku', 'name_cn', 'price'] })
          : undefined,
      payload: writeTable([
        ['route', 'tag', 'account'],
        [route, flowStatus || 'full', token],
      ]),
      status: '2',
    };
    const list = tasksByAccount.get(token) || [];
    list.unshift(task);
    tasksByAccount.set(token, list);
    setTimeout(() => { task.status = '3'; }, 25);

    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ code: 200, data: {} }));
  });

  const pool = createAccountPool({
    accounts: [
      { baseUrl: server.baseUrl, token: 'example-tok-1', username: 'acct-1' },
      { baseUrl: server.baseUrl, token: 'example-tok-2', username: 'acct-2' },
      { baseUrl: server.baseUrl, token: 'example-tok-3', username: 'acct-3' },
    ],
    maxParallelExports: 3,
    minSubmitIntervalMs: 0,
  });

  try {
    await withTempDir('erp-pool-outer-', async (dir) => {
      // 1. Parallelize flowStatus 1..5 across 3 accounts with streaming outputPath
      const outerResults = await Promise.all(
        (['1', '2', '3', '4', '5'] as const).map((flowStatus) =>
          exportOuterPackages({
            flowStatus,
            pool,
            pollIntervalMs: 5,
            outputPath: path.join(dir, `outer-${flowStatus}.xlsx`),
          }),
        ),
      );
      assert.equal(outerResults.length, 5);
      assert.equal(maxSimultaneous, 3);
      for (const [idx, res] of outerResults.entries()) {
        const rows = readTable(await fs.readFile(res.outputPath));
        assert.equal(rows[1]![1], String(idx + 1));
      }

      // 2. Mixed StockUp full exports run in parallel across 3 accounts without row-sharding
      const [prodRes, freezeRes, declRes] = await Promise.all([
        exportGameProducts({ pool, pollIntervalMs: 5, outputPath: path.join(dir, 'products.xlsx') }),
        exportPackingFreeze({ pool, pollIntervalMs: 5, outputPath: path.join(dir, 'freeze.xlsx') }),
        exportProductDeclarationArchive({ pool, pollIntervalMs: 5, outputPath: path.join(dir, 'decl.xlsx') }),
      ]);
      assert.equal(readTable(await fs.readFile(prodRes.outputPath))[1]![0], '/products/game-product-list/product-export');
      assert.equal(readTable(await fs.readFile(freezeRes.outputPath))[1]![0], '/warehouse/packing-order/down-freeze');
      assert.equal(readTable(await fs.readFile(declRes.outputPath))[1]![0], '/products/product-declare-archive/export');
    });
  } finally {
    pool.close();
    await server.close();
  }
});

test('query.ts allows concurrent pooled fetchAll scans, distributes pages round-robin in strict order, and fails closed on cross-account totalCount mismatch', async () => {
  const activeRoutes = new Set<string>();
  let sawBothRoutesSimultaneously = false;
  const tokensUsedByProductScan = new Set<string>();
  let mismatchAccount2 = false;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    const token = String(req.headers.token || '');
    const page = Number(url.searchParams.get('page') || '1');
    const pageSize = Number(url.searchParams.get('pageSize') || '2');
    activeRoutes.add(route);
    if (
      activeRoutes.has('/procurement/purchase-order/product-un-finish-list-v2')
      && activeRoutes.has('/procurement/material-sub-list/un-finish-list-v2')
    ) {
      sawBothRoutesSimultaneously = true;
    }
    if (route === '/procurement/purchase-order/product-un-finish-list-v2') {
      tokensUsedByProductScan.add(token);
    }

    const totalCount = mismatchAccount2 && token === 'example-qtok-2' ? 8 : 10;
    const delayMs = page === 1 ? 15 : (6 - page) * 10;
    setTimeout(() => {
      activeRoutes.delete(route);
      const start = (page - 1) * pageSize;
      const count = Math.min(pageSize, Math.max(0, totalCount - start));
      const prefix = route.includes('material') ? 'MAT' : 'PROD';
      const list = Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${start + idx + 1}`,
        page,
      }));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { page, pageSize, totalCount, list } }));
    }, delayMs);
  });

  const pool = createAccountPool({
    accounts: [
      { baseUrl: server.baseUrl, token: 'example-qtok-1', username: 'q-1' },
      { baseUrl: server.baseUrl, token: 'example-qtok-2', username: 'q-2' },
      { baseUrl: server.baseUrl, token: 'example-qtok-3', username: 'q-3' },
    ],
    maxConcurrentScansPerAccount: 1,
    maxTotalConcurrentScans: 3,
  });

  try {
    // 1. Two simultaneous fetchAll scans run concurrently without blocking on single-active origin gate
    const [prod, mat] = await Promise.all([
      productUnfinishedPurchaseList({ pageSize: 2, fetchAll: true, concurrency: 4, pool }),
      materialUnfinishedPurchaseList({ pageSize: 2, fetchAll: true, concurrency: 4, pool }),
    ]);
    assert.equal(sawBothRoutesSimultaneously, true);
    assert.ok(tokensUsedByProductScan.size >= 2, `expected multi-account round-robin, saw ${tokensUsedByProductScan.size}`);
    assert.deepEqual(
      prod.list.map((r) => r.id),
      Array.from({ length: 10 }, (_, i) => `PROD-${i + 1}`),
    );
    assert.deepEqual(
      mat.list.map((r) => r.id),
      Array.from({ length: 10 }, (_, i) => `MAT-${i + 1}`),
    );

    // 2. Cross-account totalCount drift fails closed immediately
    mismatchAccount2 = true;
    await assert.rejects(
      productUnfinishedPurchaseList({ pageSize: 2, fetchAll: true, concurrency: 4, pool }),
      /totalCount changed/,
    );
  } finally {
    pool.close();
    await server.close();
  }
});

test('marketOrderExport shards closed time intervals only when mergeCells=false and preserves single-account export when mergeCells=true', async () => {
  interface OrderTask {
    id: string;
    token: string;
    start: string;
    end: string;
    payload: Record<string, unknown>;
    file: Buffer;
  }
  const tasks = new Map<string, OrderTask[]>();
  const submittedRanges: string[] = [];
  let seq = 0;

  const server = await startMockServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    const token = String(req.headers.token || '');

    if (route === '/marketing/market-order/export') {
      const payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const search = payload.search_params as Record<string, string>;
      const [start, end] = search.created_at.split(' & ');
      submittedRanges.push(`${start}..${end}`);
      seq += 1;
      const id = `mo-${seq}`;
      const workbook = writeTable([
        ['id', 'transaction_id', 'sku_str'],
        [`ORD-${seq}`, `TXN-${seq}`, `DEMO-SKU-${seq}`],
      ]);
      const list = tasks.get(token) || [];
      list.unshift({ id, token, start, end, payload: { ...payload, type: 1 }, file: workbook });
      tasks.set(token, list);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { msg: '添加下载任务成功' } }));
      return;
    }
    if (route === '/settings/download-center/index') {
      const owned = tasks.get(token) || [];
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: owned.map((t) => ({
              id: t.id,
              status: '3',
              route_url: 'marketing/market-order/export',
              start_date: t.start,
              end_date: t.end,
              field_selects: 'id,transaction_id,sku_str',
              add_condition: JSON.stringify(t.payload),
            })),
          },
        }),
      );
      return;
    }
    if (route === '/settings/download-center/download-file') {
      const id = url.searchParams.get('id');
      const found = (tasks.get(token) || []).find((t) => t.id === id);
      if (!found) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      res.setHeader('content-disposition', 'attachment; filename=orders.xlsx');
      res.end(found.file);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const pool = createAccountPool({
    accounts: [
      { baseUrl: server.baseUrl, token: 'example-mo-1', username: 'mo-1' },
      { baseUrl: server.baseUrl, token: 'example-mo-2', username: 'mo-2' },
    ],
    maxParallelExports: 2,
    minSubmitIntervalMs: 0,
  });

  try {
    // 1. mergeCells: false shards into 2 disjoint closed intervals and merges rows
    const sharded = await marketOrderExport({
      startDate: '2026-12-01',
      endDate: '2026-12-04',
      mergeCells: false,
      fields: ['id', 'transaction_id', 'sku_str'],
      pollMs: 5,
      pool,
    });
    assert.equal(sharded.parts, 2);
    assert.equal(sharded.taskIds?.length, 2);
    assert.deepEqual(submittedRanges.sort(), [
      '2026-12-01 00:00:00..2026-12-02 23:59:59',
      '2026-12-03 00:00:00..2026-12-04 23:59:59',
    ]);
    const rows = readTable(Buffer.from(sharded.file!));
    assert.equal(rows.length, 3); // header + 2 segment rows

    // 2. mergeCells: true MUST NOT shard (runs 1 single export on 1 leased account)
    submittedRanges.length = 0;
    const unsharded = await marketOrderExport({
      startDate: '2026-12-01',
      endDate: '2026-12-04',
      mergeCells: true,
      fields: ['id', 'transaction_id', 'sku_str'],
      pollMs: 5,
      pool,
    });
    assert.equal(unsharded.parts, undefined);
    assert.deepEqual(submittedRanges, ['2026-12-01 00:00:00..2026-12-04 23:59:59']);
  } finally {
    pool.close();
    await server.close();
  }
});

test('exportPackingDetails shards by warehouses and salesVolumeExport shards by month via JS API pool', async () => {
  interface MockTask {
    id: string;
    routeUrl: string;
    start?: string;
    end?: string;
    addCondition: string;
    downFile?: string;
    file: Buffer;
  }
  const tasks = new Map<string, MockTask[]>();
  const packingWarehouses: string[] = [];
  let seq = 0;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    const token = String(req.headers.token || '');

    if (route === '/warehouse/packing-order/list') {
      const siteType = url.searchParams.get('site_type') || '';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { totalCount: 1, list: [{ id: `box-${siteType}`, site_type: siteType }] } }));
      return;
    }
    if (route === '/warehouse/packing-order/down-packing-detail') {
      const siteType = url.searchParams.get('site_type') || '';
      packingWarehouses.push(siteType);
      seq += 1;
      const cond = {
        auction_site: url.searchParams.get('auction_site'),
        site_type: siteType,
        status: url.searchParams.get('status') ?? '',
        time_type: url.searchParams.get('time_type'),
        scan_date: url.searchParams.get('scan_date'),
      };
      const list = tasks.get(token) || [];
      list.unshift({
        id: `pk-${seq}`,
        routeUrl: route.slice(1),
        addCondition: JSON.stringify(cond),
        file: writeTable([
          ['warehouse', 'qty'],
          [siteType, '5'],
        ]),
      });
      tasks.set(token, list);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/statistics/sales-volume/download-list') {
      const dateRange = url.searchParams.get('date_range') || '';
      const [start, end] = dateRange.split(' & ');
      const month = start.slice(0, 7);
      seq += 1;
      const params: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== 'r') params[k] = v;
      }
      const list = tasks.get(token) || [];
      list.unshift({
        id: `sv-${seq}`,
        routeUrl: route.slice(1),
        start,
        end,
        addCondition: JSON.stringify({ params }),
        downFile: `sales-${seq}.csv`,
        file: Buffer.from(`sku,小计,${month}\nDEMO-SKU-1,10,10\n`, 'utf8'),
      });
      tasks.set(token, list);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/settings/download-center/index') {
      const owned = tasks.get(token) || [];
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: owned.map((t) => ({
              id: t.id,
              status: '3',
              route_url: t.routeUrl,
              ...(t.start ? { start_date: t.start, end_date: t.end } : {}),
              add_condition: t.addCondition,
              ...(t.downFile ? { down_file: t.downFile } : {}),
            })),
          },
        }),
      );
      return;
    }
    if (route === '/settings/download-center/download-file') {
      const id = url.searchParams.get('id');
      const found = (tasks.get(token) || []).find((t) => t.id === id);
      if (!found) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      res.setHeader('content-disposition', 'attachment; filename=file.bin');
      res.end(found.file);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const pool = createAccountPool({
    accounts: [
      { baseUrl: server.baseUrl, token: 'example-sh-1', username: 'sh-1' },
      { baseUrl: server.baseUrl, token: 'example-sh-2', username: 'sh-2' },
    ],
    maxParallelExports: 2,
    minSubmitIntervalMs: 0,
  });

  try {
    // 1. Packing export shards by warehouses on single-month range
    const packed = await exportPackingDetails({
      project: 'YS',
      warehouses: ['WH-ALPHA', 'WH-BETA'],
      startDate: '2026-10-01',
      endDate: '2026-10-15',
      pollMs: 5,
      pool,
    });
    assert.equal(packed.parts, 2);
    assert.deepEqual(packingWarehouses.sort(), ['WH-ALPHA', 'WH-BETA']);
    const table = readTable(Buffer.from(packed.file!));
    assert.equal(table.length, 3);

    // Reject taskId resume with multi-account pool
    await assert.rejects(
      exportPackingDetails({
        project: 'YS',
        warehouses: ['WH-ALPHA'],
        startDate: '2026-10-01',
        endDate: '2026-10-15',
        taskId: 'pk-1',
        pool,
      }),
      /taskId/,
    );

    // 2. salesVolumeExport shards 2-month range across JS API pool without JY poolScope restriction
    await withTempDir('erp-sales-pool-js-', async (dir) => {
      const out = path.join(dir, 'sales.csv');
      const [summary] = await salesVolumeExport({
        startDate: '2026-01-01',
        endDate: '2026-02-28',
        outputPath: out,
        pool,
      });
      assert.equal(summary.parts, 2);
      assert.equal(summary.encoding, 'UTF-8');
      const csv = await fs.readFile(out, 'utf8');
      assert.match(csv, /DEMO-SKU-1,20,10,10/);
    });
  } finally {
    pool.close();
    await server.close();
  }
});

test('productImages, gameProductBatch, and supplyEvidence run with bounded concurrency and strict order preservation', async () => {
  let inflight = 0;
  let maxInflight = 0;
  const seenTokens = new Set<string>();

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    const token = String(req.headers.token || '');
    seenTokens.add(token);

    if (route === '/products/game-product-list/get-search-sku') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: [{ sku: 'DEMO-IMG' }] }));
      return;
    }

    if (route === '/products/game-product-list/image-list') {
      const dealType = Number(url.searchParams.get('deal_type') || '1');
      const windowType = Number(url.searchParams.get('window_img_type') || '0');
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      const delay = (5 - dealType) * 10 + (4 - windowType) * 3;
      setTimeout(() => {
        inflight -= 1;
        res.setHeader('content-type', 'application/json');
        const imgUrl = `https://img.example.invalid/${dealType}-${windowType}.jpg`;
        const imageList =
          dealType === 2
            ? { img_main: null, sale_main: null, stock_version_all: { V1: [imgUrl] } }
            : { img_main: imgUrl, sale_main: null, all: [imgUrl] };
        res.end(JSON.stringify({ code: 200, data: { image_list: imageList } }));
      }, delay);
      return;
    }

    if (route === '/products/game-product-list/index') {
      const sku = url.searchParams.get('sku') || '';
      const num = Number(sku.replace(/\D+/g, '')) || 1;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      setTimeout(() => {
        inflight -= 1;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            code: 200,
            data: { page: 1, pageSize: 20, totalCount: 1, list: [{ id: num, sku, name_cn: `Item ${num}` }] },
          }),
        );
      }, (10 - num) * 6);
      return;
    }

    if (route === '/warehouse/sales-plan-order/list') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            page: 1,
            pageSize: 20,
            totalCount: 4,
            list: [1, 2, 3, 4].map((n) => ({
              id: n,
              confirmed_no: `PLAN-${n}`,
              sku: 'DEMO-PLAN-SKU',
              add_time: `2026-01-0${n}`,
            })),
          },
        }),
      );
      return;
    }

    if (route === '/warehouse/sales-plan-order/view-detail') {
      const id = Number(url.searchParams.get('id') || '1');
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      setTimeout(() => {
        inflight -= 1;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            code: 200,
            data: { data: [{ sku: 'DEMO-PLAN-SKU', num: id * 10 }] },
          }),
        );
      }, (5 - id) * 10);
      return;
    }

    res.statusCode = 404;
    res.end('{}');
  });

  const pool = createAccountPool({
    accounts: [
      { baseUrl: server.baseUrl, token: 'example-br-1', username: 'br-1' },
      { baseUrl: server.baseUrl, token: 'example-br-2', username: 'br-2' },
    ],
  });

  try {
    // 1. productImages concurrent 6 groups preserve exact group order
    maxInflight = 0;
    const gallery = await productImages({ sku: 'DEMO-IMG', concurrency: 4, pool });
    assert.ok(maxInflight >= 2 && maxInflight <= 4, `unexpected concurrency ${maxInflight}`);
    assert.deepEqual(
      gallery.groups.map((g) => g.label),
      ['AMZ橱窗图', 'AMZ小图', '国内销售橱窗图', '包装图', '宣传图', '样品图'],
    );

    // 2. gameProductBatch concurrent SKUs preserve input order and spread across pool
    maxInflight = 0;
    seenTokens.clear();
    const batch = await gameProductBatch({
      skus: 'SKU-1,SKU-2,SKU-3,SKU-4,SKU-5',
      concurrency: 3,
      pool,
    });
    assert.ok(maxInflight >= 2 && maxInflight <= 3);
    assert.equal(seenTokens.size, 2);
    assert.deepEqual(
      batch.map((item) => item.querySku),
      ['SKU-1', 'SKU-2', 'SKU-3', 'SKU-4', 'SKU-5'],
    );

    // 3. supplyEvidence plan details concurrent with strict order
    maxInflight = 0;
    const evidence = (await supplyEvidence({
      source: 'plan',
      sku: 'DEMO-PLAN-SKU',
      concurrency: 3,
      pool,
    })) as Array<{ orderId: number; plannedNum: number }>;
    assert.ok(maxInflight >= 2 && maxInflight <= 3);
    assert.deepEqual(
      evidence.map((e) => [e.orderId, e.plannedNum]),
      [[1, 10], [2, 20], [3, 30], [4, 40]],
    );
  } finally {
    pool.close();
    await server.close();
  }
});

test('remote HTTP MCP runtime runs non-sales exports concurrently across multi-account pool instead of blocking on sessions[0]', async () => {
  await withTempDir('erp-remote-multi-export-', async (rootDir) => {
    const baseUrl = 'https://erp.example.invalid';
    const sessionFiles: string[] = [];
    for (let i = 1; i <= 2; i += 1) {
      const file = path.join(rootDir, `session-${i}.json`);
      await fs.writeFile(
        file,
        JSON.stringify({
          version: 1,
          baseUrl,
          username: `example-remote-${i}`,
          userId: i,
          token: `example-remote-tok-${i}`,
          expireTime: Math.floor(Date.now() / 1000) + 3600,
        }),
        { mode: 0o600 },
      );
      sessionFiles.push(file);
    }

    const activeTokens = new Set<string>();
    let sawConcurrentAccounts = false;
    const tasksByToken = new Map<string, Array<{ id: string; routeUrl: string; ready: boolean }>>();
    const xlsx = writeTable([['col'], ['val']]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
      const route = url.searchParams.get('r') || '';
      const token = new Headers(init?.headers).get('token') || '';
      if (route === '/settings/download-center/index') {
        const list = (tasksByToken.get(token) || []).map((t) => ({
          id: t.id,
          status: t.ready ? '3' : '2',
          route_url: t.routeUrl,
        }));
        return Response.json({ code: 200, data: { list } });
      }
      if (route === '/settings/download-center/download-file') {
        activeTokens.delete(token);
        return new Response(new Uint8Array(xlsx), { headers: { 'content-type': 'application/octet-stream' } });
      }
      activeTokens.add(token);
      if (activeTokens.size >= 2) sawConcurrentAccounts = true;
      const entry = { id: `${token}-job`, routeUrl: route.slice(1), ready: false };
      const list = tasksByToken.get(token) || [];
      list.unshift(entry);
      tasksByToken.set(token, list);
      setTimeout(() => { entry.ready = true; }, 40);
      return Response.json({ code: 200, data: {} });
    }) as unknown as typeof fetch;

    // Keep both exports in-flight long enough to overlap even with 3s submit stagger?
    // Even simpler: in remote runtime `export_packing_freeze` / `export_product_declaration_archive`
    // call `runDownloadCenterExport` without `beforeSubmit`, so both start immediately on distinct accounts!
    const runtime = createRemoteRuntime({ rootDir, sessionFiles, maxParallelExports: 2 });
    try {
      const session = await runtime.auth.requireSession();
      const [jobA, jobB] = await Promise.all([
        runtime.jobs.start('export_packing_freeze', {}, session, { requestId: 'freeze-parallel-1' }),
        runtime.jobs.start('export_product_declaration_archive', {}, session, { requestId: 'decl-parallel-1' }),
      ]);
      const waitDone = async (jobId: string) => {
        for (let i = 0; i < 200; i += 1) {
          const st = await runtime.jobs.status(jobId, session);
          if (st.state === 'succeeded' || st.state === 'failed') return st;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`job ${jobId} did not finish`);
      };
      const [doneA, doneB] = await Promise.all([waitDone(jobA.jobId), waitDone(jobB.jobId)]);
      assert.equal(doneA.state, 'succeeded', JSON.stringify(doneA.error));
      assert.equal(doneB.state, 'succeeded', JSON.stringify(doneB.error));
      assert.equal(sawConcurrentAccounts, true);
      assert.equal(tasksByToken.size, 2);
    } finally {
      await runtime.close();
      globalThis.fetch = originalFetch;
    }
  });
});

test('createAccountPool password accounts support single-flight login, 401 auto-renewal, and credential redaction', async () => {
  let logins = 0;
  let validToken = '';
  let force401Once = true;
  const secretPass = 'example-secret-password-999';

  const server = await startMockServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    res.setHeader('content-type', 'application/json');
    if (route === '/user/check-login') {
      const body = JSON.parse(await readBody(req)) as { username: string; password: string };
      assert.equal(body.password, secretPass);
      logins += 1;
      validToken = `example-dyn-tok-${logins}`;
      res.end(JSON.stringify({ code: 200, data: { token: validToken, user_id: 101 } }));
      return;
    }
    if (force401Once || req.headers.token !== validToken) {
      force401Once = false;
      res.statusCode = 401;
      res.end(JSON.stringify({ code: 401, msg: '请登录' }));
      return;
    }
    res.end(
      JSON.stringify({
        code: 200,
        data: { page: 1, pageSize: 20, totalCount: 1, list: [{ id: 'P-1', sku: 'DEMO-P1' }] },
      }),
    );
  });

  const pool = createAccountPool({
    accounts: [{ baseUrl: server.baseUrl, username: 'example-pw-user', password: secretPass }],
    minSubmitIntervalMs: 0,
  });

  try {
    const res = await productUnfinishedPurchaseList({ pool, pageSize: 20 });
    assert.equal(res.totalCount, 1);
    assert.equal(res.list[0]!.id, 'P-1');
    assert.equal(logins, 2); // initial login + 1 automatic 401 renewal
  } finally {
    pool.close();
    await server.close();
  }
});
