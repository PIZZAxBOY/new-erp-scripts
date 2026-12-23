import { test, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSalesCsv } from '../src/sales-volume-csv.ts';
import { main as ranking, type SalesVolumeRankingRow } from '../src/sales-volume-ranking.ts';
import { withErpContext } from '../src/shared.ts';
import { createJobs, type JobReceipt } from '../src/mcp-jobs.ts';
import { getOperation } from '../src/mcp-catalog.ts';

const dates = { startDate: '2020-01-01', endDate: '2026-10-31' };
const session = { baseUrl: 'https://csv.invalid', token: 'fixture-token', username: 'fixture-user' };
const json = (data: unknown): Response => new Response(JSON.stringify({ code: 200, data }));
const attachment = (text: string): Response =>
  new Response(text, { headers: { 'content-disposition': 'attachment; filename=sales.csv' } });

function inputUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

// Synthetic contracts, not samples captured from an authenticated ERP account.
function exportFixture(
  csv: string,
  { status = '3', download }: { status?: string; download?: () => Response | Promise<Response> } = {},
) {
  const submissions: Array<Record<string, string>> = [];
  const tasks: Array<Record<string, unknown>> = [];
  const downloads: Array<string | null> = [];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const query = inputUrl(input).searchParams;
    const route = query.get('r');
    if (route === '/settings/download-center/index') return json({ list: tasks });
    if (route === '/settings/download-center/download-file') {
      downloads.push(query.get('id'));
      return download ? download() : attachment(csv);
    }
    assert.equal(route, '/statistics/sales-volume/download-list', 'must not request the slow list endpoint');
    const params = Object.fromEntries(query);
    delete params.r;
    submissions.push(params);
    const [start, end] = params.date_range.split(' & ');
    tasks.push({
      id: submissions.length,
      status,
      route_url: route!.slice(1),
      start_date: start,
      end_date: end,
      add_condition: JSON.stringify({ params }),
      error_reason: 'fixture-token failed',
    });
    return json({});
  }) as unknown as typeof fetch);
  return { submissions, downloads, restore: () => fetchSpy.mockRestore() };
}

test('CSV parses BOM, quotes, CRLF, multiline, numeric totals and GBK without inventing values', () => {
  const [row] = parseSalesCsv(
    Buffer.from('\uFEFFSKU,品名,小计,均值,2026-01\r\n001,"中,文""名\r\n第二行","1,234",2.5,7\r\n'),
  );
  assert.equal(row.sku, '001');
  assert.equal(row.name_cn, '中,文"名\r\n第二行');
  assert.equal(row.sales_sum, 1234);
  assert.equal(row.mean, 2.5);
  assert.deepEqual(row.statistics_rows, [{ date: '2026-01', value: 7 }]);
  const gbk = Buffer.concat([Buffer.from('sku,name_cn,sales_sum\nA,'), Buffer.from('d6d0cec4', 'hex'), Buffer.from(',9\n')]);
  assert.equal(parseSalesCsv(gbk)[0].name_cn, '中文');
  assert.equal(parseSalesCsv(gbk)[0].mean, null);
});

test('CSV rejects unsupported, ambiguous, truncated and invalid data instead of plausible rankings', () => {
  for (const csv of [
    '',
    '<html>login</html>',
    'SKU,2026-01\nA,2',
    'SKU,小计,销量\nA,1,2',
    'SKU,小计,SKU\nA,1,A',
    'SKU,小计\nA',
    'SKU,小计\nA,',
    'SKU,小计\nA,NaN',
    'SKU,小计\nA,9007199254740992',
    'SKU,小计\nA,"1,2"',
    'SKU,小计\n,3',
    'SKU,小计\nA,"3',
  ]) {
    assert.throws(() => parseSalesCsv(Buffer.from(csv)), /sales CSV/);
  }
  assert.throws(() => parseSalesCsv(Buffer.from('SKU,小计\nA,2'), { aggregateBy: 'sku-platform' }), /platform/);
  assert.deepEqual(parseSalesCsv(Buffer.from('SKU,小计\n')), []);
});

test('long-range ranking defaults to one filtered CSV export, sorts globally, then pages', async () => {
  const fixture = exportFixture('项目,SKU,品名,小计,均值\nJY,C,丙,10,2\nJY,A,甲,30,3\nJY,B,乙,30,4\n');
  try {
    const result = await withErpContext(session, () =>
      ranking({ ...dates, auctionSite: 'EXR', page: 2, pageSize: 1, raw: true }),
    );
    assert.deepEqual(fixture.submissions, [
      {
        mode: 'sku',
        aggregate_by: 'sku',
        date_dimension: 'monthly',
        date_range: '2020-01-01 00:00:00 & 2026-10-31 23:59:59',
        index: 'sales-volume',
        auction_site: 'JY',
        product_type_cate: '5',
      },
    ]);
    assert.deepEqual(fixture.downloads, ['1']);
    assert.deepEqual(
      result.map(({ sku, sales, rank, totalCount, source, taskId }) => ({ sku, sales, rank, totalCount, source, taskId })),
      [{ sku: 'B', sales: 30, rank: 2, totalCount: 3, source: 'export', taskId: '1' }],
    );
    assert.ok(result[0].rawJson);
    assert.equal((JSON.parse(result[0].rawJson) as { csv: Record<string, string> }).csv['小计'], '30');
    const ascending = await withErpContext(session, () => ranking({ ...dates, sort: 'mean', order: 'asc', pageSize: 1 }));
    assert.equal(ascending[0].sku, 'C');
  } finally {
    fixture.restore();
  }
});

test('CSV ranking preserves explicit material types, platform and yearly filters and exact SKU selection', async () => {
  const fixture = exportFixture('项目,SKU,平台,小计\nJY,ABC,Amazon,3\nJY,ABCD,Amazon,90\nJY,ABC,Shopify,5\n');
  try {
    for (const type of ['6', '']) {
      const rows = await withErpContext(session, () =>
        ranking({
          ...dates,
          sku: 'ABC',
          aggregateBy: 'sku-platform',
          auctionSiteType: 'Amazon,Shopify',
          dateDimension: 'yearly',
          productTypeCate: type,
          pageSize: 1,
        }),
      );
      assert.deepEqual(
        rows.map((row) => [row.sku, row.sales, row.totalCount]),
        [
          ['ABC', 5, 2],
          ['ABC', 3, 2],
        ],
      );
      assert.equal(fixture.submissions.at(-1)?.product_type_cate, type || undefined);
      assert.equal(fixture.submissions.at(-1)?.date_dimension, 'yearly');
      assert.equal(fixture.submissions.at(-1)?.auction_site_type, 'Amazon,Shopify');
      assert.equal(fixture.submissions.at(-1)?.sku, 'ABC');
    }
  } finally {
    fixture.restore();
  }
});

test('CSV duplicate and empty results fail, and failed exports are not returned as success', async () => {
  const duplicateFixture = exportFixture('SKU,小计\nA,1\nA,2');
  try {
    await assert.rejects(withErpContext(session, () => ranking(dates)), /duplicate/);
  } finally {
    duplicateFixture.restore();
  }

  const emptyFixture = exportFixture('SKU,小计\n');
  try {
    await assert.rejects(withErpContext(session, () => ranking(dates)), /No SKU sales/);
  } finally {
    emptyFixture.restore();
  }

  const failedFixture = exportFixture('', { status: '4' });
  try {
    await assert.rejects(
      withErpContext(session, () => ranking(dates)),
      (error: unknown) => error instanceof Error && /failed/.test(error.message) && !error.message.includes(session.token),
    );
    assert.deepEqual(failedFixture.downloads, []);
  } finally {
    failedFixture.restore();
  }
});

test('MCP ranking returns a running receipt during CSV download and requestId reuses the same job', async () => {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sales-csv-jobs-')));
  let release!: (value: Response) => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const download = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fixture = exportFixture('', {
    download: () => {
      reached();
      return download;
    },
  });
  const jobs = createJobs({ rootDir, getOperation, waitMs: 0 });
  try {
    await assert.rejects(jobs.start('sales_volume_ranking', dates, session), /stable requestId/);
    const started = await jobs.start('sales_volume_ranking', dates, session, { requestId: 'range-top' });
    await waiting;
    const running = await jobs.status(started.jobId, session);
    assert.equal(running.state, 'running');
    assert.equal(running.progress?.stage, 'downloading');
    const retry = await jobs.start('sales_volume_ranking', dates, session, { requestId: 'range-top' });
    assert.equal(retry.jobId, started.jobId);
    assert.equal(fixture.submissions.length, 1);
    release(attachment('SKU,小计\nA,5'));
    let result: JobReceipt | undefined;
    for (let i = 0; i < 100; i += 1) {
      result = await jobs.status(started.jobId, session);
      if (result.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(result?.state, 'succeeded');
    assert.equal((result?.result?.data as { list: SalesVolumeRankingRow[] }).list[0].sales, 5);
  } finally {
    release(attachment('SKU,小计\nA,5'));
    await jobs.close();
    fixture.restore();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('HTTP 200 duplicate-task message fails immediately instead of polling for a nonexistent task', async () => {
  let requests = 0;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    requests++;
    const route = inputUrl(input).searchParams.get('r');
    if (route === '/settings/download-center/index') return json({ list: [] });
    assert.equal(route, '/statistics/sales-volume/download-list');
    return new Response(JSON.stringify({ code: 200, msg: '已存在下载任务，请勿重复操作' }));
  }) as unknown as typeof fetch);
  try {
    await assert.rejects(withErpContext(session, () => ranking(dates)), /already has a running export/);
    assert.equal(requests, 2);
  } finally {
    fetchSpy.mockRestore();
  }
});
