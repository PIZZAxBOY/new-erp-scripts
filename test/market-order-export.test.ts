import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, test } from 'bun:test';

import {
  buildExportRequest,
  normalizeExportFields,
  matchesTask,
  matchingTask,
  FIELD_GROUPS,
  DEFAULT_FIELDS,
  type ExportFieldGroup,
  type MarketOrderDownloadCenterTask,
  type MarketOrderExportOptions,
  type MarketOrderExportPayload,
  type MarketOrderExportProgress,
  type MarketOrderExportRequest,
} from '../src/market-order-export.ts';
import { marketOrderExport } from '../src/index.ts';

async function startServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function makeTempDir(prefix: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await fs.realpath(raw);
  return {
    dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function makeTaskRow(
  request: MarketOrderExportRequest,
  overrides: Partial<MarketOrderDownloadCenterTask> = {},
): MarketOrderDownloadCenterTask {
  return {
    id: '9001',
    route_url: 'marketing/market-order/export',
    start_date: request.start,
    end_date: request.end,
    extension: 'xlsx',
    field_selects: request.selectedFields.join(','),
    add_condition: JSON.stringify({
      ...request.payload,
      type: 1,
    }),
    status: '3',
    error_reason: '',
    ...overrides,
  };
}

test('buildExportRequest normalizes dates, filters, mergeCells and grouped/flat fields', () => {
  const defaulted = buildExportRequest({ startDate: '2026-12-23', endDate: '2026-12-23' });
  assert.equal(defaulted.start, '2026-12-23 00:00:00');
  assert.equal(defaulted.end, '2026-12-23 23:59:59');
  assert.equal(defaulted.payload.is_merge, '0');
  assert.equal(defaulted.payload.type, '4');
  assert.deepEqual(defaulted.payload.search_params, {
    search_type: '3',
    order_status: '',
    created_at: '2026-12-23 00:00:00 & 2026-12-23 23:59:59',
  });
  assert.deepEqual(defaulted.payload.export_field_basic, [...DEFAULT_FIELDS.basic]);
  assert.deepEqual(defaulted.payload.export_field_product_info, [...DEFAULT_FIELDS.product_info]);
  assert.deepEqual(defaulted.payload.export_field_receinfo, [...DEFAULT_FIELDS.receinfo]);
  assert.deepEqual(defaulted.payload.export_field_seller_info, [...DEFAULT_FIELDS.seller_info]);
  assert.deepEqual(defaulted.payload.export_field_transaction_info, [...DEFAULT_FIELDS.transaction_info]);
  assert.deepEqual(defaulted.payload.export_field_warehouse_info, [...DEFAULT_FIELDS.warehouse_info]);

  const customFlat = buildExportRequest({
    timeType: 'input_date',
    startDate: '2026-12-20 08:30:00',
    endDate: '2026-12-23 18:00:00',
    project: 'DEMO',
    status: '2',
    searchType: '4',
    searchValue: 'DEMO-INF-01',
    transactionId: 'DEMO-TX-01',
    mergeCells: false,
    fields: ['sku_str', 'id', 'country', 'buyer_id', 'gross', 'track_number', 'transaction_id'],
  });
  assert.equal(customFlat.payload.is_merge, '1');
  assert.deepEqual(customFlat.payload.search_params, {
    search_type: '4',
    search_value: 'DEMO-INF-01',
    order_status: '2',
    input_date: '2026-12-20 08:30:00 & 2026-12-23 18:00:00',
    auction_site: 'DEMO',
    transaction_id: 'DEMO-TX-01',
  });
  assert.deepEqual(customFlat.payload.export_field_basic, ['id', 'transaction_id']);
  assert.deepEqual(customFlat.payload.export_field_product_info, ['sku_str']);
  assert.deepEqual(customFlat.payload.export_field_receinfo, ['country']);
  assert.deepEqual(customFlat.payload.export_field_seller_info, ['buyer_id']);
  assert.deepEqual(customFlat.payload.export_field_transaction_info, ['gross']);
  assert.deepEqual(customFlat.payload.export_field_warehouse_info, ['track_number']);

  const customGrouped = normalizeExportFields({
    basic: ['id', 'custom_erp_field'],
    product_info: ['sku_str'],
  });
  assert.deepEqual(customGrouped, {
    basic: ['id', 'custom_erp_field'],
    product_info: ['sku_str'],
    receinfo: [],
    seller_info: [],
    transaction_info: [],
    warehouse_info: [],
  });

  // Verify every documented field across all 6 groups can be auto-grouped cleanly.
  const allKnown = Object.values(FIELD_GROUPS).flat();
  const routed = normalizeExportFields(allKnown);
  for (const [group, fields] of Object.entries(FIELD_GROUPS) as Array<[ExportFieldGroup, readonly string[]]>) {
    assert.deepEqual(routed[group], [...fields], group);
  }
});

test('matchesTask ignores ERP type rewrite (4 -> 1) and enforces exact scope and fields', () => {
  const request = buildExportRequest({
    startDate: '2026-12-23',
    endDate: '2026-12-23',
    project: 'DEMO',
    fields: ['id', 'transaction_id', 'sku_str', 'qty_str'],
  });

  const valid = makeTaskRow(request);
  assert.equal(matchesTask(valid, request), true);

  // Different group concatenation order in field_selects still matches when add_condition arrays match.
  assert.equal(matchesTask(makeTaskRow(request, { field_selects: 'sku_str,qty_str,id,transaction_id' }), request), true);

  // Extra null/empty search_params keys are ignored.
  const withEmptyFilter = makeTaskRow(request, {
    add_condition: JSON.stringify({
      ...request.payload,
      type: 1,
      search_params: { ...request.searchParams, transaction_id: '', search_value: null },
    }),
  });
  assert.equal(matchesTask(withEmptyFilter, request), true);

  // Reject mismatches across route, dates, fields, is_merge, search_params, and malformed JSON.
  const rejects = [
    makeTaskRow(request, { route_url: 'other/route/export' }),
    makeTaskRow(request, { start_date: '2026-12-22 00:00:00' }),
    makeTaskRow(request, { end_date: '2026-12-24 23:59:59' }),
    makeTaskRow(request, { field_selects: 'id,transaction_id,sku_str' }),
    makeTaskRow(request, { field_selects: 'id,transaction_id,sku_str,qty_str,price' }),
    makeTaskRow(request, { add_condition: 'not-valid-json' }),
    makeTaskRow(request, {
      add_condition: JSON.stringify({ ...request.payload, type: 1, is_merge: '1' }),
    }),
    makeTaskRow(request, {
      add_condition: JSON.stringify({
        ...request.payload,
        type: 1,
        export_field_basic: ['id'],
        export_field_product_info: ['transaction_id', 'sku_str', 'qty_str'],
      }),
    }),
    makeTaskRow(request, {
      add_condition: JSON.stringify({
        ...request.payload,
        type: 1,
        search_params: { ...request.searchParams, auction_site: 'OTHER' },
      }),
    }),
    makeTaskRow(request, {
      add_condition: JSON.stringify({
        ...request.payload,
        type: 1,
        search_params: { ...request.searchParams, transaction_id: 'EXTRA-TX' },
      }),
    }),
  ];
  for (const row of rejects) {
    assert.equal(matchesTask(row, request), false);
  }

  // Previous tasks are ignored, and multiple matching new tasks throw.
  assert.equal(matchingTask([valid], request, new Set(['9001'])), undefined);
  assert.throws(
    () => matchingTask([valid, makeTaskRow(request, { id: '9002' })], request, new Set()),
    /multiple matching new tasks/,
  );
});

describe('marketOrderExport submits, polls, pins task ID, reports progress and downloads XLSX', () => {
  let dir = '';
  let cleanupDir: (() => Promise<void>) | undefined;
  let closeServer: (() => Promise<void>) | undefined;
  let previousBaseUrl: string | undefined;

  const calls: Array<{
    method: string | undefined;
    route: string | null;
    token: string | string[] | undefined;
    contentType: string | undefined;
  }> = [];
  let submittedBody: MarketOrderExportPayload | null = null;
  let polls = 0;
  let mode = 'normal';

  beforeAll(async () => {
    const temp = await makeTempDir('erp-market-export-');
    dir = temp.dir;
    cleanupDir = temp.cleanup;

    const srv = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const route = url.searchParams.get('r');
      calls.push({
        method: req.method,
        route,
        token: req.headers.token,
        contentType: req.headers['content-type'],
      });

      if (route === '/marketing/market-order/export') {
        let raw = '';
        req.on('data', (chunk) => { raw += String(chunk); });
        req.on('end', () => {
          submittedBody = JSON.parse(raw) as MarketOrderExportPayload;
          if (mode === 'busy-200') {
            res.end(JSON.stringify({ code: 200, data: { msg: '已存在下载任务，请勿重复操作' }, msg: 'ok' }));
            return;
          }
          if (mode === 'busy-0') {
            res.end(JSON.stringify({ code: 0, data: [], msg: '已存在任务，请勿重复操作' }));
            return;
          }
          res.end(JSON.stringify({ code: 200, data: { msg: '添加下载任务成功，请稍后到下载中心查看' }, msg: 'ok' }));
        });
        return;
      }

      if (route === '/settings/download-center/index') {
        if (!submittedBody) {
          res.end(JSON.stringify({ code: 200, data: { list: [{ id: '8000', route_url: 'marketing/market-order/export', status: '3' }] } }));
          return;
        }
        polls += 1;
        const dateRange = submittedBody.search_params.input_date || submittedBody.search_params.created_at;
        const [startDate, endDate] = dateRange.split(' & ');
        const reqInfo = buildExportRequest({
          timeType: submittedBody.search_params.input_date ? 'input_date' : 'created_at',
          startDate,
          endDate,
          project: submittedBody.search_params.auction_site,
          status: submittedBody.search_params.order_status,
          mergeCells: submittedBody.is_merge === '0',
          fields: {
            basic: submittedBody.export_field_basic,
            product_info: submittedBody.export_field_product_info,
            receinfo: submittedBody.export_field_receinfo,
            seller_info: submittedBody.export_field_seller_info,
            transaction_info: submittedBody.export_field_transaction_info,
            warehouse_info: submittedBody.export_field_warehouse_info,
          },
        });
        if (mode === 'failed') {
          res.end(JSON.stringify({
            code: 200,
            data: { list: [makeTaskRow(reqInfo, { id: '9100', status: '4', error_reason: 'denied demo-secret-token' })] },
          }));
          return;
        }
        if (mode === 'disappeared') {
          const list = polls === 1 ? [makeTaskRow(reqInfo, { id: '9200', status: '2' })] : [];
          res.end(JSON.stringify({ code: 200, data: { list } }));
          return;
        }
        if (mode === 'pin') {
          const list = polls === 1
            ? [makeTaskRow(reqInfo, { id: '9300', status: '2' })]
            : [makeTaskRow(reqInfo, { id: '9301', status: '3' }), makeTaskRow(reqInfo, { id: '9300', status: '3' })];
          res.end(JSON.stringify({ code: 200, data: { list } }));
          return;
        }
        const list = polls === 1
          ? [{ id: '8000', route_url: 'marketing/market-order/export', status: '3' }, makeTaskRow(reqInfo, { id: '9001', status: '2' })]
          : [makeTaskRow(reqInfo, { id: '9001', status: '3' })];
        res.end(JSON.stringify({ code: 200, data: { list } }));
        return;
      }

      if (route === '/settings/download-center/download-file') {
        if (mode === 'bad-disposition') {
          res.end('PKsample-xlsx');
          return;
        }
        if (mode === 'not-xlsx') {
          res.setHeader('content-disposition', 'attachment; filename=orders.xlsx');
          res.end('<html>not-xlsx</html>');
          return;
        }
        if (mode === 'http-206') {
          res.writeHead(206, { 'content-disposition': 'attachment; filename=orders.xlsx' });
          res.end('PKpartial');
          return;
        }
        if (mode === 'http-500') {
          res.writeHead(500, { 'content-disposition': 'attachment; filename=orders.xlsx' });
          res.end('PKerror');
          return;
        }
        res.setHeader('content-disposition', 'attachment; filename=market-orders.xlsx');
        res.end(`PK-xlsx-for-${url.searchParams.get('id')}`);
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });

    closeServer = srv.close;
    previousBaseUrl = process.env.NEW_ERP_BASE_URL;
    process.env.NEW_ERP_BASE_URL = srv.baseUrl;
  });

  afterAll(async () => {
    if (previousBaseUrl === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = previousBaseUrl;
    if (closeServer) await closeServer();
    if (cleanupDir) await cleanupDir();
  });

  test('invalid inputs fail before any network call', async () => {
    const existingFile = path.join(dir, 'existing.xlsx');
    await fs.writeFile(existingFile, 'PKexisting', { mode: 0o600 });
    const badInputs: Array<Record<string, unknown>> = [
      { startDate: '', endDate: '2026-12-23' },
      { startDate: '2026-12-23', endDate: '' },
      { startDate: '2026-12-24', endDate: '2026-12-23' },
      { startDate: '2026-02-30', endDate: '2026-03-01' },
      { startDate: '2026-12-23', endDate: '2026-12-23', timeType: 'ship_time' },
      { startDate: '2026-12-23', endDate: '2026-12-23', status: 'invalid' },
      { startDate: '2026-12-23', endDate: '2026-12-23', searchType: '4' },
      { startDate: '2026-12-23', endDate: '2026-12-23', searchType: '9', searchValue: 'x' },
      { startDate: '2026-12-23', endDate: '2026-12-23', project: 'bad project' },
      { startDate: '2026-12-23', endDate: '2026-12-23', transactionId: '   ' },
      { startDate: '2026-12-23', endDate: '2026-12-23', mergeCells: '0' },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: [] },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: ['id', 'id'] },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: ['unknown_flat_field'] },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: { bad_group: ['id'] } },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: { basic: [] } },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: { basic: ['id'], product_info: ['id'] } },
      { startDate: '2026-12-23', endDate: '2026-12-23', fields: { basic: ['bad,field'] } },
      { startDate: '2026-12-23', endDate: '2026-12-23', output: existingFile },
    ];
    for (const input of badInputs) {
      const before = calls.length;
      await assert.rejects(
        marketOrderExport({ token: 'demo-secret-token', pollMs: 1, ...input } as MarketOrderExportOptions),
      );
      assert.equal(calls.length, before, `expected no HTTP calls for ${JSON.stringify(input)}`);
    }
  });

  test('returns Buffer when output is omitted and reports progress stages', async () => {
    submittedBody = null;
    polls = 0;
    mode = 'normal';
    const stages: MarketOrderExportProgress[] = [];
    const result = await marketOrderExport({
      token: 'demo-secret-token',
      startDate: '2026-12-23',
      endDate: '2026-12-23',
      project: 'DEMO',
      mergeCells: false,
      fields: ['id', 'transaction_id', 'sku_str', 'qty_str'],
      pollMs: 1,
      onProgress: (p) => { stages.push(p); },
    });
    assert.equal(result.taskId, '9001');
    assert.equal(result.mergeCells, false);
    assert.ok(Buffer.isBuffer(result.file));
    assert.equal(result.file.toString(), 'PK-xlsx-for-9001');
    assert.deepEqual(submittedBody, {
      is_merge: '1',
      export_field_basic: ['id', 'transaction_id'],
      export_field_product_info: ['sku_str', 'qty_str'],
      export_field_receinfo: [],
      export_field_seller_info: [],
      export_field_transaction_info: [],
      export_field_warehouse_info: [],
      search_params: {
        search_type: '3',
        order_status: '',
        created_at: '2026-12-23 00:00:00 & 2026-12-23 23:59:59',
        auction_site: 'DEMO',
      },
      type: '4',
    });
    assert.deepEqual(stages, [
      { stage: 'submitting', taskId: '', status: '' },
      { stage: 'waiting', taskId: '9001', status: '2' },
      { stage: 'downloading', taskId: '9001', status: '3' },
    ]);
    const postCall = calls.find((call) => call.route === '/marketing/market-order/export');
    assert.ok(postCall);
    assert.equal(postCall.method, 'POST');
    assert.equal(postCall.contentType, 'application/json;charset=UTF-8');
  });

  test('writes 0o600 XLSX file when output is provided and pins task ID across polls', async () => {
    submittedBody = null;
    polls = 0;
    mode = 'pin';
    const outFile = path.join(dir, 'market-orders.xlsx');
    const result = await marketOrderExport({
      token: 'demo-secret-token',
      timeType: 'input_date',
      startDate: '2026-12-23',
      endDate: '2026-12-23',
      output: outFile,
      pollMs: 1,
    });
    assert.equal(result.taskId, '9300');
    assert.equal(result.output, outFile);
    assert.equal('file' in result, false);
    assert.equal(result.bytes, Buffer.byteLength('PK-xlsx-for-9300'));
    assert.equal(await fs.readFile(outFile, 'utf8'), 'PK-xlsx-for-9300');
    assert.equal((await fs.stat(outFile)).mode & 0o777, 0o600);
  });

  test('throws EXPORT_BUSY when ERP reports an already running export task', async () => {
    for (const busyMode of ['busy-200', 'busy-0']) {
      submittedBody = null;
      polls = 0;
      mode = busyMode;
      await assert.rejects(
        marketOrderExport({ token: 'demo-secret-token', startDate: '2026-12-23', endDate: '2026-12-23', pollMs: 1 }),
        (error: unknown) =>
          error instanceof Error
          && (error as Error & { code?: string }).code === 'EXPORT_BUSY'
          && /running market order export/.test(error.message),
      );
      assert.equal(polls, 0);
    }
  });

  test('redacts tokens on failed tasks and rejects disappeared or invalid downloads', async () => {
    submittedBody = null;
    polls = 0;
    mode = 'failed';
    await assert.rejects(
      marketOrderExport({ token: 'demo-secret-token', startDate: '2026-12-23', endDate: '2026-12-23', pollMs: 1 }),
      (error: unknown) =>
        error instanceof Error
        && /denied/.test(error.message)
        && !error.message.includes('demo-secret-token'),
    );

    submittedBody = null;
    polls = 0;
    mode = 'disappeared';
    await assert.rejects(
      marketOrderExport({ token: 'demo-secret-token', startDate: '2026-12-23', endDate: '2026-12-23', pollMs: 1 }),
      /disappeared/,
    );

    const badModes: Array<[string, RegExp]> = [
      ['bad-disposition', /download failed/],
      ['http-206', /download failed: HTTP 206/],
      ['http-500', /download failed: HTTP 500/],
      ['not-xlsx', /not an XLSX/],
    ];
    for (const [badMode, pattern] of badModes) {
      submittedBody = null;
      polls = 0;
      mode = badMode;
      await assert.rejects(
        marketOrderExport({ token: 'demo-secret-token', startDate: '2026-12-23', endDate: '2026-12-23', pollMs: 1 }),
        pattern,
      );
    }
  });
});
