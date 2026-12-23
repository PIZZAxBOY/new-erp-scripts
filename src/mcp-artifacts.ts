import fs from 'node:fs/promises';
import path from 'node:path';
import type { JobArtifactRecord, JobResultRecord } from './mcp-job-store.ts';

const JSON_BUDGET = 10000;
const PREVIEW_BUDGET = 2200;

type Primitive = string | number | boolean | null;

const isPrimitive = (value: unknown): value is Primitive =>
  value === null || ['string', 'boolean', 'number'].includes(typeof value);

const clipped = (value: string, bytes: number): string => Buffer.from(value).subarray(0, bytes).toString('utf8');

export class StreamFailure extends Error {
  partialResult: JobResultRecord;

  constructor(partialResult: JobResultRecord, cause: unknown) {
    super('Page stream did not finish.', { cause });
    this.partialResult = partialResult;
  }
}

function preview(value: unknown): Record<string, Primitive>[] {
  const objectValue = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  const rows: unknown[] = Array.isArray(value)
    ? value
    : Array.isArray(objectValue?.list)
      ? (objectValue.list as unknown[])
      : [value];
  const list: Record<string, Primitive>[] = [];
  for (const row of rows.slice(0, 3)) {
    const fields: Array<[string, Primitive]> = [];
    function visit(item: unknown, prefix = '', depth = 0): void {
      if (!item || typeof item !== 'object' || depth > 3) return;
      for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
        const name = prefix ? `${prefix}.${key}` : key;
        if (/^rawJson$/i.test(key)) continue;
        if (isPrimitive(val)) {
          fields.push([name, typeof val === 'string' && !/(?:url|asin|sku)$/i.test(key) ? clipped(val, 180) : val]);
        } else if (!Array.isArray(val)) {
          visit(val, name, depth + 1);
        }
      }
    }
    if (isPrimitive(row)) fields.push(['value', typeof row === 'string' ? clipped(row, 180) : row]);
    else visit(row);
    const identity: Array<[string, Primitive]> = [];
    for (const pattern of [/(^|\.)asin$/i, /(^|\.)sku$/i, /(^|\.)image.?url$/i]) {
      const field = fields.find(([key]) => pattern.test(key));
      if (field) identity.push(field);
    }
    const ordered = [...identity, ...fields.filter((field) => !identity.includes(field))];
    const item: Record<string, Primitive> = {};
    for (const [key, val] of ordered) {
      item[key] = val;
      if (Buffer.byteLength(JSON.stringify([...list, item])) > PREVIEW_BUDGET) delete item[key];
    }
    if (Object.keys(item).length) list.push(item);
  }
  return list;
}

async function metadata(
  file: string,
  mediaType: string,
  extra: Record<string, unknown> = {},
): Promise<JobArtifactRecord> {
  const stat = await fs.stat(file);
  await fs.chmod(file, 0o600);
  return { path: file, mediaType, bytes: stat.size, complete: true, ...extra };
}

async function exclusive(
  file: string,
  value: string | Buffer,
  mediaType: string,
  extra?: Record<string, unknown>,
): Promise<JobArtifactRecord> {
  await fs.writeFile(file, value, { flag: 'wx', mode: 0o600 });
  return metadata(file, mediaType, extra);
}

export async function adaptResult(
  value: unknown,
  { dir, outputPath }: { dir: string; outputPath: string },
): Promise<JobResultRecord> {
  const recordValue = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (Buffer.isBuffer(value) || Buffer.isBuffer(recordValue?.file)) {
    const buffer = Buffer.isBuffer(value) ? value : (recordValue!.file as Buffer);
    const artifact = await exclusive(
      path.join(dir, 'export.xlsx'),
      buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    return {
      artifact,
      ...(typeof recordValue?.taskId === 'string' ? { taskId: recordValue.taskId } : {}),
      ...(typeof recordValue?.boxes === 'number' && Number.isFinite(recordValue.boxes) ? { boxes: recordValue.boxes } : {}),
    };
  }
  const outputCandidate = Array.isArray(value) && value.length === 1 ? value[0] : value;
  const output = outputCandidate && typeof outputCandidate === 'object'
    ? (outputCandidate as Record<string, unknown>)
    : null;
  if (output?.output && output.output === outputPath) {
    const artifact = await metadata(
      outputPath,
      outputPath.endsWith('.csv') ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    return {
      artifact,
      ...(typeof output.taskId === 'string' ? { taskId: output.taskId } : {}),
      ...(typeof output.boxes === 'number' && Number.isFinite(output.boxes) ? { boxes: output.boxes } : {}),
      ...(typeof output.encoding === 'string' && output.encoding ? { encoding: output.encoding } : {}),
    };
  }
  const data = Array.isArray(value) ? { list: value } : value;
  const json = JSON.stringify(data ?? null);
  if (Buffer.byteLength(json) <= JSON_BUDGET) return { data: data ?? null };
  const artifact = await exclusive(path.join(dir, 'result.json'), json, 'application/json');
  const result: JobResultRecord = { artifact, preview: preview(data) };
  const dataObject = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  if (Array.isArray(dataObject?.list)) result.rowCount = dataObject.list.length;
  for (const field of ['page', 'pageSize', 'totalCount', 'fetchedCount', 'complete'] as const) {
    const fieldValue = dataObject?.[field];
    if (isPrimitive(fieldValue) && fieldValue !== undefined) (result as Record<string, unknown>)[field] = fieldValue;
  }
  return result;
}

export async function consumePages(
  iterator: AsyncIterable<Record<string, unknown>>,
  { dir, active }: { dir: string; active: () => boolean },
): Promise<JobResultRecord> {
  const file = path.join(dir, 'pages.ndjson');
  const handle = await fs.open(file, 'wx', 0o600);
  let pageCount = 0;
  let rowCount = 0;
  let last: Record<string, unknown> = {};
  let error: unknown;
  try {
    for await (const page of iterator) {
      if (!active()) throw new Error('Job stopped');
      await handle.writeFile(`${JSON.stringify(page)}\n`);
      pageCount += 1;
      rowCount += Array.isArray(page?.list) ? page.list.length : 0;
      last = page;
    }
  } catch (cause) {
    error = cause;
  } finally {
    await handle.close();
  }
  const artifact = await metadata(file, 'application/x-ndjson', { complete: !error, pageCount, rowCount });
  const result: JobResultRecord = { artifact, pageCount, rowCount };
  for (const field of ['page', 'pageSize', 'totalCount', 'fetchedCount', 'complete'] as const) {
    const fieldValue = last?.[field];
    if (isPrimitive(fieldValue) && fieldValue !== undefined) (result as Record<string, unknown>)[field] = fieldValue;
  }
  if (error) {
    delete result.complete;
    throw new StreamFailure(result, error);
  }
  return result;
}
