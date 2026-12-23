import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonical, digest } from './mcp-job-store.ts';
import { parseSalesCsv } from './sales-volume-csv.ts';
import { monthLabels, type PoolDownloadResult, type SalesExportQuery, type SalesRowLike } from './sales-account-pool.ts';

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const NAME = /^[a-f0-9]{64}\.json$/;

export type SalesCacheConfig = {
  enabled: boolean;
  ttlSeconds: number;
  maxBytes: number;
  maxEntries: number;
  epoch: string;
};

export interface SalesCacheOptions {
  start: string;
  end: string;
  query: SalesExportQuery;
  [key: string]: unknown;
}

export interface SalesCacheLoadContext {
  identity?: unknown;
  forceRefresh?: boolean;
}

export interface SalesCacheInfo {
  hit: boolean;
  stored?: boolean;
  fetchedAt: string;
  expiresAt: string;
  [key: string]: unknown;
}

export interface CachedSalesResult {
  rows: SalesRowLike[];
  taskId: string;
  parts?: number;
}

interface CacheRecord {
  version: number;
  key: string;
  createdAt: number;
  expiresAt: number;
  checksum: string;
  result: CachedSalesResult;
}

export interface CreateSalesCacheOptions {
  rootDir: string;
  config?: unknown;
  now?: () => number;
}

export interface SalesCache {
  load: (
    options: SalesCacheOptions,
    context: SalesCacheLoadContext | undefined,
    download: () => Promise<PoolDownloadResult>,
  ) => Promise<PoolDownloadResult>;
}

export function normalizeCacheConfig(value: unknown = {}): SalesCacheConfig {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || Object.keys(value).some((key) => !['enabled', 'ttlSeconds', 'maxBytes', 'maxEntries', 'epoch'].includes(key))
  ) {
    throw new Error('Invalid salesCache configuration');
  }
  const config = {
    enabled: true,
    ttlSeconds: 900,
    maxBytes: 256 * 1024 * 1024,
    maxEntries: 256,
    epoch: '',
    ...(value as Record<string, unknown>),
  };
  if (
    typeof config.enabled !== 'boolean'
    || typeof config.ttlSeconds !== 'number'
    || !Number.isInteger(config.ttlSeconds)
    || config.ttlSeconds < 1
    || config.ttlSeconds > 86400
    || typeof config.maxBytes !== 'number'
    || !Number.isSafeInteger(config.maxBytes)
    || config.maxBytes < 1024
    || config.maxBytes > 1024 * 1024 * 1024
    || typeof config.maxEntries !== 'number'
    || !Number.isInteger(config.maxEntries)
    || config.maxEntries < 1
    || config.maxEntries > 10000
    || typeof config.epoch !== 'string'
    || config.epoch.length > 200
  ) {
    throw new Error('Invalid salesCache configuration');
  }
  return config as SalesCacheConfig;
}

export function expectedPeriods(options: SalesCacheOptions): string[] {
  const months = monthLabels(options.start, options.end);
  return options.query.date_dimension === 'yearly' ? [...new Set(months.map((month) => month.slice(0, 4)))] : months;
}

export function validateRows(rows: unknown, options: SalesCacheOptions): asserts rows is SalesRowLike[] {
  if (!Array.isArray(rows)) throw new Error('Invalid cached sales rows');
  const expected = expectedPeriods(options);
  const seen = new Set<string>();
  for (const rawRow of rows) {
    const row = rawRow as SalesRowLike;
    const id = canonical([
      row.auction_site || '',
      row.sku,
      options.query.aggregate_by === 'sku-platform' ? row.auction_site_type : '',
    ]);
    if (
      typeof row.sku !== 'string'
      || !row.sku
      || seen.has(id)
      || !Number.isFinite(row.sales_sum)
      || Math.abs(row.sales_sum) > Number.MAX_SAFE_INTEGER
      || (row.mean !== null && !Number.isFinite(row.mean))
      || !Array.isArray(row.statistics_rows)
      || row.statistics_rows.length !== expected.length
    ) {
      throw new Error('Invalid cached sales row');
    }
    seen.add(id);
    const periods = new Set<string>();
    let total = 0;
    for (const period of row.statistics_rows) {
      const label = String(period.date).replace(/^(\d{4})年(?:(\d{1,2})月)?$/, (_, year: string, month?: string) =>
        month ? `${year}-${month.padStart(2, '0')}` : year,
      );
      if (
        !expected.includes(label)
        || periods.has(label)
        || !Number.isFinite(period.value)
        || Math.abs(period.value) > Number.MAX_SAFE_INTEGER
      ) {
        throw new Error('Invalid cached sales period');
      }
      periods.add(label);
      total += period.value;
    }
    if (
      !Number.isFinite(total)
      || Math.abs(total) > Number.MAX_SAFE_INTEGER
      || Math.abs(total - row.sales_sum)
        > Number.EPSILON * Math.max(1, Math.abs(total), Math.abs(row.sales_sum)) * (expected.length + 1)
    ) {
      throw new Error('Invalid cached sales subtotal');
    }
  }
}

export function createSalesCache({ rootDir, config: value, now = Date.now }: CreateSalesCacheOptions): SalesCache {
  const config = normalizeCacheConfig(value);
  const directory = path.join(rootDir, '.sales-cache');
  let gate: Promise<void> = Promise.resolve();
  async function initialize(): Promise<void> {
    await fs.mkdir(directory, { mode: 0o700 });
  }
  async function checkDirectory(): Promise<void> {
    try {
      await initialize();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await fs.lstat(directory);
    if (
      !stat.isDirectory()
      || stat.isSymbolicLink()
      || (process.platform !== 'win32' && (stat.mode & 0o077))
      || (await fs.realpath(directory)) !== path.resolve(directory)
    ) {
      throw new Error('Unsafe sales cache directory');
    }
  }
  async function read(filename: string): Promise<{ record: CacheRecord; size: number }> {
    const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES || (process.platform !== 'win32' && (stat.mode & 0o077))) {
        throw new Error('Unsafe sales cache file');
      }
      const record = JSON.parse(await handle.readFile('utf8')) as CacheRecord;
      if (
        record.version !== 1
        || `${record.key}.json` !== path.basename(filename)
        || !Number.isFinite(record.createdAt)
        || !Number.isFinite(record.expiresAt)
        || record.createdAt > now()
        || record.expiresAt <= record.createdAt
        || record.expiresAt - record.createdAt > 86400000
        || record.checksum !== digest(JSON.stringify(record.result))
      ) {
        throw new Error('Invalid sales cache record');
      }
      return { record, size: stat.size };
    } finally {
      await handle.close();
    }
  }
  async function prune(incoming = 0, incomingCount = 0): Promise<void> {
    const entries: Array<{ record: CacheRecord; size: number; filename: string }> = [];
    for (const name of await fs.readdir(directory)) {
      if (!NAME.test(name)) continue;
      const filename = path.join(directory, name);
      try {
        const entry = await read(filename);
        if (entry.record.expiresAt <= now() || entry.record.createdAt + config.ttlSeconds * 1000 <= now()) {
          throw new Error('Expired');
        }
        entries.push({ ...entry, filename });
      } catch {
        await fs.unlink(filename).catch(() => {});
      }
    }
    entries.sort((a, b) => a.record.createdAt - b.record.createdAt);
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    while (entries.length && (bytes + incoming > config.maxBytes || entries.length + incomingCount > config.maxEntries)) {
      const entry = entries.shift()!;
      await fs.unlink(entry.filename);
      bytes -= entry.size;
    }
  }
  function load(
    options: SalesCacheOptions,
    { identity, forceRefresh = false }: SalesCacheLoadContext = {},
    download: () => Promise<PoolDownloadResult>,
  ): Promise<PoolDownloadResult> {
    const run = async (): Promise<PoolDownloadResult> => {
      if (!config.enabled) return download();
      await checkDirectory();
      await prune();
      const key = digest(
        canonical({
          version: 1,
          identity,
          epoch: config.epoch,
          query: options.query,
          start: options.start,
          end: options.end,
        }),
      );
      const filename = path.join(directory, `${key}.json`);
      if (!forceRefresh) {
        try {
          const { record } = await read(filename);
          validateRows(record.result.rows, options);
          return {
            ...record.result,
            cache: {
              hit: true,
              fetchedAt: new Date(record.createdAt).toISOString(),
              expiresAt: new Date(Math.min(record.expiresAt, record.createdAt + config.ttlSeconds * 1000)).toISOString(),
            },
          };
        } catch {
          await fs.unlink(filename).catch(() => {});
        }
      } else {
        await fs.unlink(filename).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      const exported = await download();
      const rows =
        exported.rows
        || parseSalesCsv(exported.file!, {
          aggregateBy: options.query.aggregate_by,
          expectedPeriods: expectedPeriods(options),
        });
      validateRows(rows, options);
      const result: CachedSalesResult = {
        rows,
        taskId: String(exported.taskId),
        ...(exported.parts ? { parts: exported.parts } : {}),
      };
      const fetchedAt = now();
      const expiresAt = fetchedAt + config.ttlSeconds * 1000;
      const record: CacheRecord = {
        version: 1,
        key,
        createdAt: fetchedAt,
        expiresAt,
        checksum: digest(JSON.stringify(result)),
        result,
      };
      const json = JSON.stringify(record);
      const bytes = Buffer.byteLength(json);
      let stored = false;
      if (now() < expiresAt && bytes <= Math.min(MAX_ENTRY_BYTES, config.maxBytes)) {
        await prune(bytes, 1);
        const temporary = path.join(directory, `${crypto.randomUUID()}.tmp`);
        try {
          await fs.writeFile(temporary, json, { mode: 0o600, flag: 'wx' });
          await fs.rename(temporary, filename);
          stored = true;
        } finally {
          await fs.unlink(temporary).catch(() => {});
        }
      }
      return {
        ...result,
        cache: {
          hit: false,
          stored,
          fetchedAt: new Date(fetchedAt).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
        },
      };
    };
    const pending = gate.then(run);
    gate = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  return { load };
}
