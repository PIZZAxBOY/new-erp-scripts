import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { z } from 'zod/v4';
import { createJobs, type JobSession } from '../src/mcp-jobs.ts';
import type { JobRecord } from '../src/mcp-job-store.ts';
import { salesSummary, resultPage } from '../src/mcp-results.ts';
import { createServer } from '../src/mcp.ts';

type Cleanup = () => void | Promise<void>;

async function withCleanup(fn: (after: (cb: Cleanup) => void) => Promise<void> | void): Promise<void> {
  const cleanups: Cleanup[] = [];
  const after = (cb: Cleanup) => { cleanups.push(cb); };
  let primaryError: unknown;
  let hasPrimary = false;
  try {
    await fn(after);
  } catch (error) {
    primaryError = error;
    hasPrimary = true;
  }
  let cleanupError: unknown;
  let hasCleanupError = false;
  for (const cb of cleanups.reverse()) {
    try {
      await cb();
    } catch (error) {
      if (!hasCleanupError) {
        cleanupError = error;
        hasCleanupError = true;
      }
    }
  }
  if (hasPrimary) throw primaryError;
  if (hasCleanupError) throw cleanupError;
}

const session: JobSession = { baseUrl: 'https://erp.invalid', userId: 7, token: 'example-token' };
const params: Record<string, unknown> = {
  source: 'export',
  startDate: '2025-01-15',
  endDate: '2025-12-20',
  aggregateBy: 'sku',
  auctionSite: 'YS',
  productTypeCate: '5',
  dateDimension: 'monthly',
  fetchAll: true,
};

interface SalesRow {
  sku: string;
  source: string;
  totalCount: number;
  sales: number;
  periodValues: string;
}

function rows(count = 40): SalesRow[] {
  return Array.from({ length: count }, (_, index) => ({
    sku: `SKU-${index}`,
    source: 'export',
    totalCount: count,
    sales: 12 * index,
    periodValues: JSON.stringify(
      Array.from({ length: 12 }, (_, m) => ({ date: `2025-${String(m + 1).padStart(2, '0')}`, value: index })),
    ),
  }));
}

function record(query: Record<string, unknown> = params): JobRecord {
  return {
    jobId: 'fixture',
    operation: 'sales_volume_ranking',
    state: 'succeeded',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    owner: 'fixture',
    fingerprint: 'fixture',
    params: query,
  };
}

async function setup(after: (cb: Cleanup) => void, value: SalesRow[] = rows()) {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-results-')));
  let calls = 0;
  const jobs = createJobs({
    rootDir,
    getOperation: (name) => ({
      name,
      effect: 'export',
      schema: z.record(z.string(), z.unknown()),
      invoke: () => { calls++; return value; },
    }),
  });
  after(async () => {
    await jobs.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  const job = await jobs.start('sales_volume_ranking', params, session, { requestId: 'fixture' });
  assert.equal(job.state, 'succeeded');
  return { rootDir, jobs, job, calls: () => calls };
}

test('complete historical artifacts are paged intact and summarized without a new export, including MCP routing', () => withCleanup(async (after) => {
  const original = rows();
  const { jobs, job, calls } = await setup(after, original);
  assert.ok(job.result?.artifact);
  assert.equal(job.resultAccess?.read.operation, 'jobs.read');
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const server = await createServer({
    remote: true,
    jobs,
    auth: {
      requireSession: () => session,
      status: () => ({ loggedIn: true }),
      close: async () => {},
    },
  });
  const client = new Client({ name: 'results-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ type: string; text?: string }>;
    return JSON.parse(content[0].text!) as Record<string, unknown>;
  };
  const discover = await call('erp_discover', { operation: 'jobs.read' });
  const inputSchema = discover.inputSchema as { properties: Record<string, unknown> };
  assert.ok(inputSchema.properties.fields);
  let offset: number | null = 0;
  const collected: unknown[] = [];
  do {
    const page = await call('erp_execute', { operation: 'jobs.read', params: { jobId: job.jobId, offset, limit: 7 } });
    collected.push(...(page.list as unknown[]));
    offset = page.nextOffset as number | null;
  } while (offset !== null);
  assert.deepEqual(collected, original);
  const summary = await call('erp_execute', { operation: 'jobs.sales_summary', params: { jobId: job.jobId } });
  assert.equal(summary.skuCount, 40);
  assert.equal(summary.totalSales, 9360);
  assert.deepEqual((summary.periods as Array<{ sales: number }>).map((p) => p.sales), Array(12).fill(780));
  assert.equal((summary.query as { startDate: string }).startDate, '2025-01-15');
  assert.equal(calls(), 1);
  assert.deepEqual(
    (await jobs.readResult(job.jobId, session, { fields: ['sku', 'periodValues'], limit: 1 })).list,
    [{ sku: original[0].sku, periodValues: original[0].periodValues }],
  );
  await assert.rejects(jobs.readResult(job.jobId, { ...session, userId: 8 }), { code: 'NOT_FOUND' });
  await assert.rejects(jobs.summarizeSales(job.jobId, { ...session, userId: 8 }), { code: 'NOT_FOUND' });
}));

test('inline results work and byte budgets reduce rows without truncating fields', () => withCleanup(async (after) => {
  const { jobs, job } = await setup(after, rows(2));
  assert.ok(job.result?.data);
  assert.equal((await jobs.summarizeSales(job.jobId, session)).totalSales, 12);
  const large = { list: Array.from({ length: 5 }, () => ({ sku: 'A', detail: '中'.repeat(3000) })) };
  const page = resultPage(large, { limit: 5 });
  assert.equal(page.returnedCount, 2);
  assert.equal(page.nextOffset, 2);
  assert.equal((page.list[0].detail as string).length, 3000);
  assert.throws(() => resultPage({ list: [{ detail: 'x'.repeat(25000) }] }), { code: 'RESULT_ROW_TOO_LARGE' });
  assert.deepEqual(resultPage({ list: [{ sku: 'A', detail: 'x'.repeat(25000) }] }, { fields: ['sku'] }).list, [{ sku: 'A' }]);
  assert.throws(() => resultPage(large, { offset: -1 }), { code: 'INVALID_INPUT' });
}));

test('summary fails closed for partial results, duplicate SKU, missing periods, subtotal mismatch and unsafe sums', () => {
  assert.throws(() => salesSummary(record(), { list: rows().slice(0, 2) }), { code: 'SALES_SUMMARY_INCOMPLETE' });
  assert.throws(() => salesSummary(record({ ...params, source: 'list' }), { list: rows() }), { code: 'SALES_SUMMARY_INCOMPLETE' });
  assert.throws(() => salesSummary(record({ ...params, aggregateBy: 'sku-platform' }), { list: rows() }), { code: 'SALES_SUMMARY_INCOMPLETE' });
  const mutations: Array<(r: SalesRow[]) => void> = [
    (r) => { r[1].sku = r[0].sku; },
    (r) => { r[0].periodValues = '[]'; },
    (r) => { r[0].sales = 1; },
    (r) => { r[0].periodValues = 'invalid'; },
    (r) => { r[0].periodValues = JSON.stringify(Array(12).fill({ date: '2025-01', value: 0 })); },
    (r) => {
      const parsed = JSON.parse(r[0].periodValues) as Array<{ date: string; value: number }>;
      r[0].periodValues = JSON.stringify(parsed.map((p) => ({ ...p, value: Number.MAX_SAFE_INTEGER })));
    },
  ];
  for (const mutate of mutations) {
    const value = rows();
    mutate(value);
    assert.throws(() => salesSummary(record(), { list: value }), { code: 'SALES_SUMMARY_INVALID' });
  }
});

test('yearly labels and signed values retain exact totals', () => {
  const result = salesSummary(record({ ...params, dateDimension: 'yearly' }), {
    list: [{ sku: 'A', source: 'export', totalCount: 1, sales: -2, periodValues: '[{"date":"2025年","value":-2}]' }],
  });
  assert.deepEqual(result.periods, [{ date: '2025', sales: -2 }]);
});

test('artifact access rejects unsafe paths, symlinks, incomplete and unsuccessful jobs', () => withCleanup(async (after) => {
  const { rootDir, jobs, job } = await setup(after);
  const dir = path.join(rootDir, '.mcp-jobs', job.jobId);
  const jobPath = path.join(dir, 'job.json');
  const saved = JSON.parse(await fs.readFile(jobPath, 'utf8')) as JobRecord;
  const cases: Array<[(r: JobRecord) => void, string]> = [
    [(r) => { r.state = 'failed'; }, 'RESULT_NOT_READY'],
    [(r) => { r.result!.artifact!.complete = false; }, 'RESULT_UNSAFE'],
    [(r) => { r.result!.artifact!.path = path.join(rootDir, 'outside.json'); }, 'RESULT_UNSAFE'],
    [(r) => { r.result!.artifact!.bytes++; }, 'RESULT_UNSAFE'],
  ];
  for (const [change, code] of cases) {
    const modified = structuredClone(saved);
    change(modified);
    await fs.writeFile(jobPath, JSON.stringify(modified));
    await assert.rejects(jobs.readResult(job.jobId, session), { code });
  }
  await fs.writeFile(jobPath, JSON.stringify(saved));
  if (process.platform !== 'win32') {
    await fs.rename(path.join(dir, 'result.json'), path.join(dir, 'real.json'));
    await fs.symlink(path.join(dir, 'real.json'), path.join(dir, 'result.json'));
    await assert.rejects(jobs.readResult(job.jobId, session), { code: 'RESULT_UNSAFE' });
  }
}));
