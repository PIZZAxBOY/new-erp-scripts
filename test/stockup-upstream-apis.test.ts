import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import {
  erpClient,
  exportGameProducts,
  exportOuterPackages,
  exportPackingDetails,
  exportPackingFreeze,
  exportProductDeclarationArchive,
  materialUnfinishedPurchaseList,
  materialUnfinishedPurchasePages,
  productUnfinishedPurchaseList,
  productUnfinishedPurchasePages,
  type DownloadCenterExportProgress,
} from '../src/index.ts';
import {
  downloadExportWorkbook,
  MAX_EXPORT_DOWNLOAD_BYTES,
  validateRelativeErpRoute,
} from '../src/export-center.ts';
import { matchesGameProductExportTask, buildGameProductExportRequest } from '../src/game-product-export.ts';
import { describeOperation, getOperation, listOperations } from '../src/mcp-catalog.ts';
import { readTable, writeTable, zipFiles } from '../src/xlsx-merge.ts';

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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function buildStoredZip(entries: Array<[string, Buffer]>): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name);
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0, 10); // store
    record.writeUInt32LE(sum, 16);
    record.writeUInt32LE(data.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(nameBuf.length, 28);
    record.writeUInt32LE(offset, 42);
    central.push(record, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

test('exportGameProducts supports inventoryTypes, fieldSections, strict task matching, streaming outputPath and progress', async () => {
  const xlsx = writeTable([
    ['sku', 'name_cn', 'ds_stock', 'weight'],
    ['DEMO-SKU-1', '测试商品', '42', '0.5'],
  ]);
  let capturedBody = '';
  let polls = 0;
  let submitted = false;

  const server = await startMockServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      res.setHeader('content-type', 'application/json');
      if (!submitted) {
        res.end(JSON.stringify({ code: 200, data: { list: [] } }));
        return;
      }
      polls += 1;
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: [
              // Non-matching: wrong inventory_type order
              {
                id: 'wrong-order',
                status: '3',
                route_url: 'products/game-product-list/product-export',
                field_selects: JSON.stringify({
                  basic: ['sku', 'name_cn'],
                  inventory: ['ds_stock'],
                  attribute: ['weight'],
                }),
                add_condition: JSON.stringify({
                  data_range_type: '1',
                  inventory_display_mode: '1',
                  export_data_type: '1',
                  inventory_type: ['YOZS', 'DS', 'SZYO'],
                }),
              },
              // Non-matching: extra auction_site filter
              {
                id: 'wrong-site',
                status: '3',
                route_url: 'products/game-product-list/product-export',
                field_selects: JSON.stringify({
                  basic: ['sku', 'name_cn'],
                  inventory: ['ds_stock'],
                  attribute: ['weight'],
                }),
                add_condition: JSON.stringify({
                  data_range_type: '1',
                  inventory_display_mode: '1',
                  export_data_type: '1',
                  inventory_type: ['DS', 'YOZS', 'SZYO'],
                  auction_site: 'JY',
                }),
              },
              // Matching task: status 2 on first poll, status 3 on second poll
              {
                id: 'good-99',
                status: polls === 1 ? '2' : '3',
                route_url: 'products/game-product-list/product-export',
                field_selects: JSON.stringify({
                  basic: ['sku', 'name_cn'],
                  inventory: ['ds_stock'],
                  attribute: ['weight'],
                }),
                add_condition: JSON.stringify({
                  data_range_type: '1',
                  inventory_display_mode: '1',
                  export_data_type: '1',
                  inventory_type: ['DS', 'YOZS', 'SZYO'],
                  auction_site: '',
                }),
              },
            ],
          },
        }),
      );
      return;
    }
    if (route === '/products/game-product-list/product-export') {
      capturedBody = await readRequestBody(req);
      submitted = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { msg: '添加下载任务成功' } }));
      return;
    }
    if (route === '/settings/download-center/download-file') {
      assert.equal(url.searchParams.get('id'), 'good-99');
      // Deliberately omit Content-Disposition attachment header to verify PK/ZIP validation compatibility.
      res.setHeader('content-type', 'application/octet-stream');
      res.end(xlsx);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    await withTempDir('erp-game-export-', async (dir) => {
      const outputPath = path.join(dir, 'inventory.xlsx');
      const events: DownloadCenterExportProgress[] = [];
      const result = await erpClient.withErpContext(
        { baseUrl: server.baseUrl, token: 'test-token' },
        () =>
          exportGameProducts({
            inventoryTypes: ['DS', 'YOZS', 'SZYO'],
            fieldSections: {
              basic: ['sku', 'name_cn'],
              inventory: ['ds_stock'],
              attribute: ['weight'],
            },
            timeoutMs: 60 * 60_000,
            pollIntervalMs: 5,
            outputPath,
            onProgress: (p) => { events.push(p); },
          }),
      );

      assert.equal(result.taskId, 'good-99');
      assert.equal(result.outputPath, outputPath);
      assert.equal(result.output, outputPath);
      assert.equal(result.bytes, xlsx.length);
      assert.equal(result.file, undefined);
      assert.deepEqual(await fs.readFile(outputPath), xlsx);
      assert.equal((await fs.stat(outputPath)).mode & 0o777, 0o600);
      assert.deepEqual(
        events.map((e) => e.stage),
        ['submitting', 'waiting', 'downloading'],
      );
      assert.match(capturedBody, /request_data\[data_range_type\][\s\S]*?1/);
      assert.match(capturedBody, /request_data\[inventory_type\]\[0\][\s\S]*?DS/);
      assert.match(capturedBody, /request_data\[inventory_type\]\[1\][\s\S]*?YOZS/);
      assert.match(capturedBody, /request_data\[inventory_type\]\[2\][\s\S]*?SZYO/);
      assert.match(capturedBody, /request_data\[export_filed\]\[basic\]\[0\][\s\S]*?sku/);
      assert.match(capturedBody, /request_data\[export_filed\]\[inventory\]\[0\][\s\S]*?ds_stock/);
      assert.match(capturedBody, /request_data\[export_filed\]\[attribute\]\[0\][\s\S]*?weight/);

      // Cannot overwrite existing outputPath
      await assert.rejects(
        erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
          exportGameProducts({ outputPath }),
        ),
        /already exists/,
      );
    });

    // Reject conflicting fields + fieldSections.basic before network
    await assert.rejects(
      exportGameProducts({ fields: ['sku'], fieldSections: { basic: ['sku'] } }),
      /cannot specify both/,
    );
    await assert.rejects(
      exportGameProducts({ fieldSections: { basic: [], sales: [] } }),
      /at least one export field/,
    );
  } finally {
    await server.close();
  }
});

test('matchesGameProductExportTask strictly checks add_condition and field_selects', () => {
  const req = buildGameProductExportRequest({
    inventoryTypes: ['DS', 'YOZS'],
    fieldSections: { basic: ['sku'], sales: ['sale_7d'] },
  });
  const baseRow = {
    id: '1',
    status: '3',
    route_url: 'products/game-product-list/product-export',
    field_selects: JSON.stringify({ basic: ['sku'], sales: ['sale_7d'] }),
    add_condition: JSON.stringify({
      data_range_type: '1',
      inventory_display_mode: '1',
      export_data_type: '1',
      inventory_type: ['DS', 'YOZS'],
    }),
  };
  assert.equal(matchesGameProductExportTask(baseRow, req), true);
  assert.equal(
    matchesGameProductExportTask(
      {
        ...baseRow,
        add_condition: JSON.stringify({
          data_range_type: '2',
          inventory_display_mode: '1',
          export_data_type: '1',
          inventory_type: ['DS', 'YOZS'],
        }),
      },
      req,
    ),
    false,
  );
  assert.equal(
    matchesGameProductExportTask(
      {
        ...baseRow,
        add_condition: JSON.stringify({
          data_range_type: '1',
          inventory_display_mode: '1',
          export_data_type: '1',
          inventory_type: ['YOZS', 'DS'],
        }),
      },
      req,
    ),
    false,
  );
  assert.equal(
    matchesGameProductExportTask(
      {
        ...baseRow,
        add_condition: JSON.stringify({
          data_range_type: '1',
          inventory_display_mode: '1',
          export_data_type: '1',
          inventory_type: ['DS', 'YOZS'],
          auction_site: 'DEMO',
        }),
      },
      req,
    ),
    false,
  );
  assert.equal(
    matchesGameProductExportTask(
      { ...baseRow, field_selects: JSON.stringify({ basic: ['sku'], sales: ['sale_30d'] }) },
      req,
    ),
    false,
  );
});

test('exportPackingFreeze unpacks single-xlsx ZIP (deflated & stored, memory & streaming), supports route override and rejects unsafe routes', async () => {
  const innerXlsx = writeTable([
    ['sku', 'frozen_qty'],
    ['DEMO-SKU-F1', '18'],
  ]);
  const deflatedZip = zipFiles([
    ['__MACOSX/._freeze.xlsx', Buffer.from('junk')],
    ['freeze_20261225.xlsx', innerXlsx],
  ]);
  const storedZip = buildStoredZip([['nested/freeze_stored.xlsx', innerXlsx]]);

  let responsePayload: Buffer = deflatedZip;
  let activeRoute = '/warehouse/packing-order/down-freeze';
  let submitted = false;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: submitted
              ? [{ id: 'frz-1', status: '3', route_url: activeRoute.slice(1) }]
              : [],
          },
        }),
      );
      return;
    }
    if (route === activeRoute) {
      submitted = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/settings/download-center/download-file') {
      // No attachment header
      res.setHeader('content-type', 'application/zip');
      res.end(responsePayload);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    // Reject unsafe routes before any request
    for (const badRoute of [
      '',
      'warehouse/packing-order/down-freeze',
      '//evil.invalid/down-freeze',
      'https://evil.invalid/down-freeze',
      '/warehouse/../admin/export',
      '/warehouse/down-freeze?foo=1',
      '/warehouse/down-freeze#frag',
      '/warehouse/down freeze',
    ]) {
      assert.throws(() => validateRelativeErpRoute(badRoute), /relative ERP route/);
      await assert.rejects(
        erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
          exportPackingFreeze({ route: badRoute }),
        ),
        /relative ERP route/,
      );
    }

    // 1. In-memory deflated ZIP extraction
    const memResult = await erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
      exportPackingFreeze({ pollIntervalMs: 5 }),
    );
    assert.equal(memResult.taskId, 'frz-1');
    assert.deepEqual(readTable(Buffer.from(memResult.file)), [
      ['sku', 'frozen_qty'],
      ['DEMO-SKU-F1', '18'],
    ]);

    // 2. Streaming stored ZIP extraction to outputPath + custom safe route override
    await withTempDir('erp-freeze-export-', async (dir) => {
      submitted = false;
      activeRoute = '/warehouse/packing-order/down-freeze-v2';
      responsePayload = storedZip;
      const out = path.join(dir, 'freeze.xlsx');
      const fileResult = await erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
        exportPackingFreeze({ route: activeRoute, outputPath: out, pollIntervalMs: 5 }),
      );
      assert.equal(fileResult.taskId, 'frz-1');
      assert.equal(fileResult.outputPath, out);
      assert.equal(fileResult.bytes, innerXlsx.length);
      assert.deepEqual(readTable(await fs.readFile(out)), [
        ['sku', 'frozen_qty'],
        ['DEMO-SKU-F1', '18'],
      ]);

      // 3. Reject invalid ZIPs (multi-xlsx, non-xlsx, corrupt inner xlsx, HTML) and leave no temp/output files
      const badPayloads: Array<[string, Buffer]> = [
        ['multi-xlsx', zipFiles([['a.xlsx', innerXlsx], ['b.xlsx', innerXlsx]])],
        ['no-xlsx', zipFiles([['readme.txt', Buffer.from('hello')]])],
        ['corrupt-inner', zipFiles([['bad.xlsx', Buffer.from('not-an-xlsx')]])],
        ['html-error', Buffer.from('<html>error</html>')],
      ];
      for (const [name, payload] of badPayloads) {
        submitted = false;
        responsePayload = payload;
        const badOut = path.join(dir, `${name}.xlsx`);
        await assert.rejects(
          erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
            exportPackingFreeze({ route: activeRoute, outputPath: badOut, pollIntervalMs: 5 }),
          ),
          /XLSX|ZIP/,
        );
        const remaining = await fs.readdir(dir);
        assert.deepEqual(remaining, ['freeze.xlsx'], `temp files leaked for ${name}`);
      }
    });
  } finally {
    await server.close();
  }
});

test('reusing existing download task on 已存在下载任务 works across exports and fails closed when unrelated', async () => {
  const xlsx = writeTable([['sku', 'country'], ['DEMO-DEC', 'US']]);
  let pollCount = 0;
  let submitMode: 'msg' | 'data-msg' | 'error-code' = 'data-msg';
  let activeTaskMatches = true;
  let initialStatus = '1';

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      pollCount += 1;
      res.setHeader('content-type', 'application/json');
      const taskStatus = pollCount <= 2 ? initialStatus : '3';
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: [
              {
                id: 'existing-77',
                status: taskStatus,
                route_url: activeTaskMatches
                  ? 'products/product-declare-archive/export'
                  : 'other/unrelated/export',
              },
            ],
          },
        }),
      );
      return;
    }
    if (route === '/products/product-declare-archive/export') {
      res.setHeader('content-type', 'application/json');
      if (submitMode === 'msg') {
        res.end(JSON.stringify({ code: 200, msg: '已存在下载任务，请稍后查看', data: {} }));
      } else if (submitMode === 'data-msg') {
        res.end(JSON.stringify({ code: 200, data: { msg: '已存在下载任务，请勿重复操作' } }));
      } else {
        res.end(JSON.stringify({ code: 400, msg: '已存在下载任务' }));
      }
      return;
    }
    if (route === '/settings/download-center/download-file') {
      assert.equal(url.searchParams.get('id'), 'existing-77');
      res.end(xlsx);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    for (const [mode, status] of [
      ['msg', '1'],
      ['data-msg', '2'],
      ['error-code', '2'],
    ] as const) {
      pollCount = 0;
      submitMode = mode;
      initialStatus = status;
      activeTaskMatches = true;
      const progress: DownloadCenterExportProgress[] = [];
      const result = await erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
        exportProductDeclarationArchive({
          pollIntervalMs: 5,
          onProgress: (p) => { progress.push(p); },
        }),
      );
      assert.equal(result.taskId, 'existing-77');
      assert.equal(result.reused, true);
      assert.deepEqual(Buffer.from(result.file), xlsx);
      assert.ok(progress.some((p) => p.stage === 'waiting' && p.reused === true));
    }

    // Unrelated active task must NOT be downloaded; fails with EXPORT_BUSY
    pollCount = 0;
    submitMode = 'data-msg';
    activeTaskMatches = false;
    await assert.rejects(
      erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
        exportProductDeclarationArchive({ pollIntervalMs: 5 }),
      ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { code?: string }).code, 'EXPORT_BUSY');
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('401 auto-renewal via withErpContext getSession works for exports (submit, poll, download) and redacts secrets on error', async () => {
  const xlsx = writeTable([['sku'], ['DEMO-OUTER']]);
  let sessionCalls = 0;
  let tokenVersion = 0;
  let validToken = 'example-token-v1';
  let submitted = false;
  let failDownload401Once = true;
  let forceFailedTask = false;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    const token = req.headers.token;
    if (token !== validToken) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 401, msg: '请登录' }));
      return;
    }
    if (route === '/products/outer-package-product/export') {
      submitted = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/settings/download-center/index') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: submitted
              ? [
                  {
                    id: 'outer-88',
                    status: forceFailedTask ? '4' : '3',
                    route_url: 'products/outer-package-product/export',
                    add_condition: JSON.stringify({ flow_status: '3' }),
                    error_reason: forceFailedTask ? `upstream error leaking ${validToken}` : '',
                  },
                ]
              : [],
          },
        }),
      );
      return;
    }
    if (route === '/settings/download-center/download-file') {
      if (failDownload401Once) {
        failDownload401Once = false;
        validToken = 'example-token-v2';
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      res.end(xlsx);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    let currentToken = 'example-token-v0-stale';
    const getSession = async (rejectedToken?: string) => {
      sessionCalls += 1;
      if (rejectedToken && rejectedToken === currentToken) {
        tokenVersion += 1;
        currentToken = `example-token-v${tokenVersion}`;
      }
      return { token: currentToken, baseUrl: server.baseUrl };
    };

    // Call withErpContext WITHOUT pre-populated token; getSession renews stale v0 -> v1, then v1 -> v2 on download 401!
    const result = await erpClient.withErpContext({ baseUrl: server.baseUrl, getSession }, () =>
      exportOuterPackages({ flowStatus: '3', pollIntervalMs: 5 }),
    );
    assert.equal(result.taskId, 'outer-88');
    assert.deepEqual(Buffer.from(result.file), xlsx);
    assert.ok(sessionCalls >= 3);
    assert.equal(currentToken, 'example-token-v2');

    // Secret token is redacted if export task fails
    submitted = false;
    forceFailedTask = true;
    await assert.rejects(
      erpClient.withErpContext({ baseUrl: server.baseUrl, token: validToken }, () =>
        exportOuterPackages({ flowStatus: '3', pollIntervalMs: 5 }),
      ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /\[REDACTED\]/);
        assert.equal(err.message.includes(validToken), false);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('download size cap rejects >512 MiB Content-Length and chunked stream / zip-bomb overflow without leaking temp files', async () => {
  const bigXlsx = writeTable([
    ['col1', 'col2'],
    ...Array.from({ length: 120 }, (_, i) => [`DEMO-ROW-${i}`, 'X'.repeat(80)]),
  ]);
  const bigZip = zipFiles([['big.xlsx', bigXlsx]]);
  let mode: 'huge-header' | 'chunked-overflow' | 'zip-bomb' = 'huge-header';
  let submitted = false;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: submitted
              ? [{ id: 'sz-1', status: '3', route_url: 'products/product-declare-archive/export' }]
              : [],
          },
        }),
      );
      return;
    }
    if (route === '/products/product-declare-archive/export') {
      submitted = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/settings/download-center/download-file') {
      if (mode === 'huge-header') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(MAX_EXPORT_DOWNLOAD_BYTES + 1),
        });
        res.end();
        return;
      }
      if (mode === 'chunked-overflow') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(Buffer.alloc(1024, 0x50));
        res.write(Buffer.alloc(1024, 0x4b));
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(bigZip);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    await withTempDir('erp-size-cap-', async (dir) => {
      // 1. >512 MiB Content-Length rejected through public export API
      mode = 'huge-header';
      const out1 = path.join(dir, 'huge.xlsx');
      await assert.rejects(
        erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
          exportProductDeclarationArchive({ outputPath: out1, pollIntervalMs: 5 }),
        ),
        /maximum allowed size/,
      );
      assert.deepEqual(await fs.readdir(dir), []);

      // 2. Chunked stream overflow (no Content-Length) rejected & temp cleaned up
      mode = 'chunked-overflow';
      const out2 = path.join(dir, 'chunked.xlsx');
      await assert.rejects(
        downloadExportWorkbook({
          downloadUrl: `${server.baseUrl}/index.php?r=/settings/download-center/download-file&id=sz-1`,
          authToken: 'test-token',
          label: 'size-test',
          timeoutMs: 10_000,
          outputPath: out2,
          maxBytes: 1500,
        }),
        /maximum allowed size/,
      );
      assert.deepEqual(await fs.readdir(dir), []);

      // 3. Zip bomb (compressed fits, decompressed exceeds maxBytes) rejected & temp cleaned up
      mode = 'zip-bomb';
      assert.ok(bigZip.length < bigXlsx.length);
      const out3 = path.join(dir, 'bomb.xlsx');
      await assert.rejects(
        downloadExportWorkbook({
          downloadUrl: `${server.baseUrl}/index.php?r=/settings/download-center/download-file&id=sz-1`,
          authToken: 'test-token',
          label: 'zip-bomb-test',
          timeoutMs: 10_000,
          outputPath: out3,
          maxBytes: bigZip.length + 100,
        }),
        /maximum allowed size/,
      );
      assert.deepEqual(await fs.readdir(dir), []);
    });
  } finally {
    await server.close();
  }
});

test('AbortSignal cancels export during poll wait and exportPackingDetails reuses existing task and honors signal', async () => {
  const packingQuery = {
    auction_site: 'YS',
    site_type: 'DEMO-DEST',
    status: '',
    time_type: 'out_time',
    scan_date: '2026-09-01 00:00:00 & 2026-09-30 23:59:59',
  };
  let packingPolls = 0;

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r');
    res.setHeader('content-type', 'application/json');
    if (route === '/products/product-declare-archive/export') {
      res.end(JSON.stringify({ code: 200, data: {} }));
      return;
    }
    if (route === '/warehouse/packing-order/list') {
      res.end(JSON.stringify({ code: 200, data: { totalCount: 1, list: [{ id: 'b1', site_type: 'DEMO-DEST' }] } }));
      return;
    }
    if (route === '/warehouse/packing-order/down-packing-detail') {
      res.end(JSON.stringify({ code: 200, data: { msg: '已存在下载任务，请稍后' } }));
      return;
    }
    if (route === '/settings/download-center/index') {
      packingPolls += 1;
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            list: [
              {
                id: 'never-done',
                status: '2',
                route_url: 'products/product-declare-archive/export',
              },
              {
                id: 'packing-existing-1',
                status: packingPolls <= 2 ? '2' : '3',
                route_url: 'warehouse/packing-order/down-packing-detail',
                add_condition: JSON.stringify(packingQuery),
              },
            ],
          },
        }),
      );
      return;
    }
    if (route === '/settings/download-center/download-file') {
      res.setHeader('content-disposition', 'attachment; filename=packing.xlsx');
      res.end('PKnative-reused');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    // 1. External AbortSignal aborts polling sleep immediately
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('user-cancelled-export')), 25);
    await assert.rejects(
      erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
        exportProductDeclarationArchive({
          pollIntervalMs: 10_000,
          timeoutMs: 60_000,
          signal: controller.signal,
        }),
      ),
      /user-cancelled-export/,
    );

    // 2. exportPackingDetails reuses existing matching task + supports outputPath + pollIntervalMs
    await withTempDir('erp-packing-reuse-', async (dir) => {
      packingPolls = 0;
      const out = path.join(dir, 'reused-packing.xlsx');
      const result = await erpClient.withErpContext({ baseUrl: server.baseUrl, token: 'test-token' }, () =>
        exportPackingDetails({
          project: 'YS',
          warehouses: ['DEMO-DEST'],
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          pollIntervalMs: 5,
          outputPath: out,
        }),
      );
      assert.equal(result.taskId, 'packing-existing-1');
      assert.equal(result.reused, true);
      assert.equal(result.outputPath, out);
      assert.equal(await fs.readFile(out, 'utf8'), 'PKnative-reused');
    });
  } finally {
    await server.close();
  }
});

test('unfinished purchase list and pages APIs fetch concurrently in strict page order, renew 401 and honor AbortSignal', async () => {
  const totalPages = 5;
  const pageSize = 2;
  const totalCount = totalPages * pageSize;
  const inFlight = new Map<string, number>();
  const maxInFlight = new Map<string, number>();
  let expiredOnce = true;
  let currentValidToken = 'example-purchase-v1';

  const server = await startMockServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.searchParams.get('r') || '';
    if (req.headers.token !== currentValidToken) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 401, msg: '请登录' }));
      return;
    }
    const page = Number(url.searchParams.get('page') || '1');
    const size = Number(url.searchParams.get('pageSize') || '20');
    if (expiredOnce && page === 3 && route === '/procurement/purchase-order/product-un-finish-list-v2') {
      expiredOnce = false;
      currentValidToken = 'example-purchase-v2';
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 401, msg: '请登录' }));
      return;
    }
    const nowActive = (inFlight.get(route) || 0) + 1;
    inFlight.set(route, nowActive);
    maxInFlight.set(route, Math.max(maxInFlight.get(route) || 0, nowActive));

    // Deliberately make earlier pages slower than later pages to prove reorder stability!
    const delayMs = page === 1 ? 5 : (totalPages - page + 1) * 12;
    setTimeout(() => {
      inFlight.set(route, (inFlight.get(route) || 1) - 1);
      const startIndex = (page - 1) * size;
      const count = Math.min(size, Math.max(0, totalCount - startIndex));
      const prefix = route.includes('material-sub-list') ? 'MAT' : 'PROD';
      const list = Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${startIndex + idx + 1}`,
        sku: `DEMO-${prefix}-${startIndex + idx + 1}`,
        page,
      }));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { page, pageSize: size, totalCount, list } }));
    }, delayMs);
  });

  try {
    let token = currentValidToken;
    const getSession = async (rejected?: string) => {
      if (rejected && rejected === token) token = currentValidToken;
      return { token, baseUrl: server.baseUrl };
    };

    // 1. Product unfinished purchases (concurrent list with 401 renewal mid-scan)
    const productResult = await erpClient.withErpContext({ baseUrl: server.baseUrl, getSession }, () =>
      productUnfinishedPurchaseList({ pageSize, fetchAll: true }),
    );
    assert.equal(productResult.totalCount, totalCount);
    assert.equal(productResult.fetchedCount, totalCount);
    assert.equal(productResult.complete, true);
    assert.deepEqual(
      productResult.list.map((row) => row.id),
      Array.from({ length: totalCount }, (_, i) => `PROD-${i + 1}`),
    );
    assert.ok((maxInFlight.get('/procurement/purchase-order/product-un-finish-list-v2') || 0) >= 2);

    // 2. Material unfinished purchases (concurrent pages async generator in strict order)
    const materialPages: number[] = [];
    const materialIds: string[] = [];
    await erpClient.withErpContext({ baseUrl: server.baseUrl, token: currentValidToken }, async () => {
      for await (const page of materialUnfinishedPurchasePages({ pageSize, concurrency: 4 })) {
        materialPages.push(page.page);
        for (const row of page.list) materialIds.push(String(row.id));
      }
    });
    assert.deepEqual(materialPages, [1, 2, 3, 4, 5]);
    assert.deepEqual(
      materialIds,
      Array.from({ length: totalCount }, (_, i) => `MAT-${i + 1}`),
    );
    assert.ok((maxInFlight.get('/procurement/material-sub-list/un-finish-list-v2') || 0) >= 2);

    // 3. Single-page materialUnfinishedPurchaseList
    const singlePage = await erpClient.withErpContext({ baseUrl: server.baseUrl, token: currentValidToken }, () =>
      materialUnfinishedPurchaseList({ page: 2, pageSize, fetchAll: false }),
    );
    assert.equal(singlePage.page, 2);
    assert.equal(singlePage.complete, false);
    assert.deepEqual(singlePage.list.map((row) => row.id), ['MAT-3', 'MAT-4']);

    // 4. Reject fetchAll: false on pages generators
    await assert.rejects(
      async () => {
        for await (const _ of productUnfinishedPurchasePages({ fetchAll: false })) { /* noop */ }
      },
      /always reads all pages/,
    );
    await assert.rejects(
      async () => {
        for await (const _ of materialUnfinishedPurchasePages({ fetchAll: false })) { /* noop */ }
      },
      /always reads all pages/,
    );

    // 5. AbortSignal cancels multi-page scan
    const controller = new AbortController();
    controller.abort(new Error('cancel-purchase-scan'));
    await assert.rejects(
      erpClient.withErpContext({ baseUrl: server.baseUrl, token: currentValidToken }, () =>
        productUnfinishedPurchaseList({ pageSize, fetchAll: true, signal: controller.signal }),
      ),
      /cancel-purchase-scan/,
    );
  } finally {
    await server.close();
  }
});

test('MCP catalog exposes new exports, purchase queries, and enhanced export_game_products schema', async () => {
  assert.ok(listOperations('调库 冻结').some((op) => op.name === 'export_packing_freeze'));
  assert.ok(listOperations('申报 归档').some((op) => op.name === 'export_product_declaration_archive'));
  assert.ok(listOperations('成品采购').some((op) => op.name === 'product_unfinished_purchase_list'));
  assert.ok(listOperations('素材采购').some((op) => op.name === 'material_unfinished_purchase_list'));

  const gameExportOp = await getOperation('export_game_products');
  const parsedSections = gameExportOp.schema.parse({
    inventoryTypes: ['DS', 'YOZS', 'SZYO'],
    fieldSections: { basic: ['sku'], inventory: ['ds_stock'] },
  }) as { inventoryTypes: string[]; fieldSections: Record<string, string[]>; disused: boolean };
  assert.deepEqual(parsedSections.inventoryTypes, ['DS', 'YOZS', 'SZYO']);
  assert.deepEqual(parsedSections.fieldSections, { basic: ['sku'], inventory: ['ds_stock'] });
  assert.equal(parsedSections.disused, false);
  assert.equal(
    gameExportOp.schema.safeParse({ fields: ['sku'], fieldSections: { basic: ['sku'] } }).success,
    false,
  );

  const describedGameExport = await describeOperation('export_game_products');
  assert.equal((describedGameExport.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);

  const freezeDesc = await describeOperation('export_packing_freeze');
  assert.equal(freezeDesc.effect, 'export');
  assert.equal((freezeDesc.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);
  assert.equal('route' in ((freezeDesc.inputSchema as { properties?: Record<string, unknown> }).properties || {}), false);
});
