import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ZodType } from 'zod';
import { withErpContext, AuthRequiredError, redactSensitiveText, type ErpSessionRef } from './shared.ts';
import {
  createStore,
  ownerOf,
  canonical,
  digest,
  failure,
  alive,
  type JobArtifactRecord,
  type JobErrorRecord,
  type JobRecord,
  type JobResultRecord,
} from './mcp-job-store.ts';
import { adaptResult, consumePages, StreamFailure } from './mcp-artifacts.ts';
import {
  loadResult,
  resultPage,
  salesSummary,
  type ResultPageOptions,
  type ResultPageOutput,
  type SalesSummaryOutput,
} from './mcp-results.ts';

const WRITE_ERRORS = new Set([
  'ORDER_PREPARATION_FAILED',
  'ORDER_RESULT_UNCERTAIN',
  'COMMISSION_PREPARATION_FAILED',
  'COMMISSION_DUPLICATE',
  'COMMISSION_LOCK_TIMEOUT',
  'COMMISSION_RESULT_UNCERTAIN',
]);
const ACTIVE = new Set<JobRecord['state']>(['queued', 'running']);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface JobSession extends ErpSessionRef {
  baseUrl: string;
  token: string;
  username?: string;
  userId?: string | number | null;
}

export interface JobOperationHooks {
  outputPath: string;
  onProgress: (progress: Record<string, unknown>) => Promise<void>;
}

export interface JobOperationDef {
  name: string;
  effect: 'read' | 'write' | 'export' | 'stream' | string;
  schema: ZodType;
  invoke: (params: Record<string, unknown>, hooks: JobOperationHooks) => unknown;
}

export type GetOperationFn = (
  name: string,
) => JobOperationDef | Promise<JobOperationDef | undefined> | undefined;

export interface CreateJobsOptions {
  rootDir?: string;
  getOperation: GetOperationFn;
  waitMs?: number;
  useExternalExportPool?: boolean;
}

export interface JobReceipt {
  jobId: string;
  operation: string;
  state: JobRecord['state'];
  createdAt: string;
  updatedAt: string;
  progress?: Record<string, unknown>;
  result?: JobResultRecord;
  error?: JobErrorRecord;
  pollAfterMs?: number;
  resultAccess?: {
    read: { operation: 'jobs.read'; params: { jobId: string; offset: number; limit: number } };
    note: string;
    summary?: { operation: 'jobs.sales_summary'; params: { jobId: string } };
  };
}

export interface JobListSummary extends Omit<JobReceipt, 'result'> {
  hasResult: boolean;
  artifact?: JobArtifactRecord;
}

export interface JobsManager {
  start(
    operation: string,
    params: Record<string, unknown>,
    session: JobSession,
    options?: { requestId?: string },
  ): Promise<JobReceipt>;
  status(jobId: string, session: JobSession): Promise<JobReceipt>;
  list(session: JobSession, options?: { limit?: number }): Promise<{ jobs: JobListSummary[] }>;
  resume(jobId: string, session: JobSession, options?: { requestId?: string }): Promise<JobReceipt>;
  cancel(jobId: string, session: JobSession): Promise<JobReceipt>;
  close(): Promise<void>;
  readResult(jobId: string, session: JobSession, options?: ResultPageOptions): Promise<ResultPageOutput & { jobId: string }>;
  summarizeSales(jobId: string, session: JobSession): Promise<SalesSummaryOutput>;
}

interface LocalJobEntry {
  record: JobRecord;
  writes: Promise<void>;
  signal: AbortSignal;
  abort: () => void;
  done?: Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : undefined;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Record<string, unknown>> {
  return Boolean(value && typeof value === 'object' && typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === 'function');
}

export function createJobs({
  rootDir,
  getOperation,
  waitMs = 750,
  useExternalExportPool = false,
}: CreateJobsOptions): JobsManager {
  if (typeof getOperation !== 'function') throw new TypeError('getOperation is required');
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 5000) throw new TypeError('waitMs must be between 0 and 5000');
  const store = createStore(rootDir);
  const instance = crypto.randomUUID();
  const local = new Map<string, LocalJobEntry>();
  const admissions = new Set<Promise<JobReceipt>>();
  let closed = false;

  function receipt(record: JobRecord, note?: JobErrorRecord): JobReceipt {
    const result: Record<string, unknown> = {};
    for (const key of ['jobId', 'operation', 'state', 'createdAt', 'updatedAt', 'progress', 'result', 'error'] as const) {
      if (record[key] !== undefined) result[key] = record[key];
    }
    if (ACTIVE.has(record.state)) result.pollAfterMs = 1000;
    const dataObj = record.result?.data && typeof record.result.data === 'object'
      ? (record.result.data as { list?: unknown })
      : null;
    if (
      record.state === 'succeeded'
      && (record.result?.artifact?.mediaType === 'application/json' || Array.isArray(dataObj?.list))
    ) {
      const resultAccess: NonNullable<JobReceipt['resultAccess']> = {
        read: { operation: 'jobs.read', params: { jobId: record.jobId, offset: 0, limit: 20 } },
        note: 'preview 不是完整数据；使用 jobs.read 的 nextOffset 读取，不会重新导出。',
      };
      if (record.operation === 'sales_volume_ranking') {
        resultAccess.summary = {
          operation: 'jobs.sales_summary',
          params: { jobId: record.jobId },
        };
      }
      result.resultAccess = resultAccess;
    }
    if (note) result.error = note;
    return structuredClone(result) as unknown as JobReceipt;
  }

  async function owned(jobId: string, session: JobSession): Promise<JobRecord> {
    const owner = ownerOf(session);
    const record = await store.read(jobId);
    if (record.owner !== owner) throw failure('NOT_FOUND', 'Job not found.');
    return record;
  }

  function persist(entry: LocalJobEntry): Promise<void> {
    const copy = structuredClone(entry.record);
    const next = entry.writes.catch(() => {}).then(() => store.write(copy));
    entry.writes = next;
    return next;
  }

  async function status(jobId: string, session: JobSession): Promise<JobReceipt> {
    const record = await owned(jobId, session);
    const entry = local.get(jobId);
    if (entry) return receipt(entry.record);
    if (ACTIVE.has(record.state)) {
      if (!alive(record.process?.pid)) {
        record.state = 'interrupted';
        record.updatedAt = new Date().toISOString();
        record.error = { code: 'PROCESS_INTERRUPTED', message: 'The local worker stopped. No automatic retry was made.' };
        await store.write(record);
      } else {
        return receipt(record, {
          code: 'STATE_UNCERTAIN',
          message: 'Another local worker owns this job; its last saved state is shown.',
        });
      }
    }
    return receipt(record);
  }

  async function list(session: JobSession, { limit = 20 }: { limit?: number } = {}): Promise<{ jobs: JobListSummary[] }> {
    const copiedSession = { ...session };
    const owner = ownerOf(copiedSession);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw failure('INVALID_INPUT', 'limit must be an integer between 1 and 100.');
    }
    let entries;
    try {
      entries = await fs.readdir(store.jobsDir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { jobs: [] };
      throw error;
    }
    const records: JobRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
      try {
        const record = await store.read(entry.name);
        if (record.owner === owner) records.push(record);
      } catch (error) {
        if (errorCode(error) !== 'NOT_FOUND') throw error;
      }
    }
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
    const jobs: JobListSummary[] = [];
    for (const record of records.slice(0, limit)) {
      const { result, ...summary } = await status(record.jobId, copiedSession);
      jobs.push({ ...summary, hasResult: Boolean(result), ...(result?.artifact ? { artifact: result.artifact } : {}) });
    }
    return { jobs };
  }

  async function exportLock(entry: LocalJobEntry): Promise<(() => Promise<void>) | null> {
    const lock = path.join(store.jobsDir, 'exports', entry.record.owner);
    const reaper = `${lock}.reaping`;
    const identity = { pid: process.pid, instance, jobId: entry.record.jobId };
    let uncertain = 0;
    const incomplete = () =>
      failure(
        'EXPORT_LOCK_UNCERTAIN',
        'Export coordination is incomplete. No new ERP request was made; inspect the local task history before retrying.',
      );
    function waitForPublication(): void {
      if (++uncertain >= 10) throw incomplete();
    }
    while (!closed && entry.record.state === 'queued') {
      try {
        await fs.access(reaper);
        waitForPublication();
        await pause(20);
        continue;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      try {
        await fs.mkdir(lock, { mode: 0o700 });
        await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
        return async () => {
          const current = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')) as {
            instance?: unknown;
            jobId?: unknown;
          };
          if (current.instance === instance && current.jobId === identity.jobId) {
            await fs.rm(lock, { recursive: true, force: true });
          }
        };
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      let holder: { pid?: unknown; instance?: unknown; jobId?: unknown } | undefined;
      try {
        holder = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')) as {
          pid?: unknown;
          instance?: unknown;
          jobId?: unknown;
        };
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      if (!holder) {
        waitForPublication();
      } else {
        if (
          typeof holder.pid !== 'number'
          || !Number.isSafeInteger(holder.pid)
          || holder.pid < 1
          || typeof holder.instance !== 'string'
          || typeof holder.jobId !== 'string'
        ) {
          throw incomplete();
        }
        uncertain = 0;
      }
      if (holder && !alive(holder.pid)) {
        try {
          await fs.mkdir(reaper, { mode: 0o700 });
        } catch (error) {
          if (errorCode(error) === 'EEXIST') {
            await pause(20);
            continue;
          }
          throw error;
        }
        try {
          const current = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')) as {
            pid?: unknown;
            instance?: unknown;
          };
          if (current.instance === holder.instance && !alive(current.pid)) {
            await fs.rm(lock, { recursive: true, force: true });
          }
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error;
        } finally {
          await fs.rmdir(reaper);
        }
      }
      await pause(20);
    }
    return null;
  }

  async function run(
    entry: LocalJobEntry,
    definition: JobOperationDef,
    session: JobSession,
    params: Record<string, unknown>,
  ): Promise<void> {
    let release: (() => Promise<void>) | null | undefined;
    const active = () => !closed && ACTIVE.has(entry.record.state);
    try {
      if (definition.effect === 'export' && !useExternalExportPool) release = await exportLock(entry);
      if (!active()) return;
      entry.record.state = 'running';
      entry.record.updatedAt = new Date().toISOString();
      await persist(entry);
      if (!active()) return;
      const dir = store.jobDir(entry.record.jobId);
      const outputPath = path.join(dir, entry.record.operation === 'sales_volume_export' ? 'export.csv' : 'export.xlsx');
      const result = await withErpContext({ ...session, signal: entry.signal }, async () => {
        const value = await definition.invoke(structuredClone(params), {
          outputPath,
          onProgress: async (progress) => {
            if (!active()) throw failure('JOB_INTERRUPTED', 'The local worker stopped.');
            const saved: Record<string, unknown> = {};
            for (const key of ['taskId', 'stage', 'status', 'phase', 'boxes'] as const) {
              const prop = progress?.[key];
              if (typeof prop === 'string') saved[key] = prop.slice(0, 200);
              else if (typeof prop === 'number' && Number.isFinite(prop)) saved[key] = prop;
            }
            if (definition.effect === 'write') {
              if (progress.orders !== undefined) saved.orders = structuredClone(progress.orders);
              if (progress.project) saved.project = progress.project;
              if (progress.commission !== undefined) saved.commission = structuredClone(progress.commission);
            }
            if (
              entry.record.operation === 'packing_detail_export'
              && typeof progress?.taskId === 'string'
              && progress.taskId
            ) {
              entry.record.checkpoint = { taskId: progress.taskId };
            }
            entry.record.progress = saved;
            entry.record.updatedAt = new Date().toISOString();
            await persist(entry);
            if (!active()) throw failure('JOB_INTERRUPTED', 'The local worker stopped.');
          },
        });
        if (!active()) return undefined;
        if (isAsyncIterable(value)) return consumePages(value, { dir, active });
        return adaptResult(value, { dir, outputPath });
      });
      if (!active()) return;
      entry.record.state = 'succeeded';
      entry.record.result = result;
      entry.record.updatedAt = new Date().toISOString();
      await persist(entry);
    } catch (error) {
      if (!active()) return;
      entry.record.state = 'failed';
      entry.record.updatedAt = new Date().toISOString();
      const cause = error instanceof StreamFailure ? error.cause : error;
      const causeCode = errorCode(cause);
      entry.record.error = cause instanceof AuthRequiredError || causeCode === 'LOGIN_REQUIRED'
        ? { code: 'LOGIN_REQUIRED', message: 'The ERP session needs browser login.' }
        : {
          code: definition.effect === 'write' && causeCode && WRITE_ERRORS.has(causeCode)
            ? causeCode
            : 'EXECUTION_FAILED',
          message: redactSensitiveText(errorMessage(cause) || 'ERP execution failed.', [session.token, session.username]).slice(0, 1200),
        };
      if (error instanceof StreamFailure) entry.record.result = error.partialResult;
      await persist(entry);
    } finally {
      if (release) await release();
    }
  }

  async function admit(
    operation: string,
    params: Record<string, unknown>,
    session: JobSession,
    { requestId }: { requestId?: string } = {},
  ): Promise<JobReceipt> {
    if (closed) throw failure('JOBS_CLOSED', 'The local worker is closed.');
    const copiedSession = { ...session };
    const owner = ownerOf(copiedSession);
    const definition = await getOperation(operation);
    if (!definition) throw failure('UNKNOWN_OPERATION', 'Unknown ERP operation.');
    const parsed = definition.schema.parse(params) as Record<string, unknown>;
    if (definition.effect === 'export' && requestId === undefined) {
      throw failure('REQUEST_ID_REQUIRED', 'Exports require a stable requestId.');
    }
    if (definition.effect === 'write' && requestId === undefined) {
      throw failure('REQUEST_ID_REQUIRED', 'Order creation and preview require a stable requestId.');
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200)) {
      throw failure('INVALID_INPUT', 'requestId must be a nonempty string of at most 200 characters.');
    }
    await store.init();
    if (closed) throw failure('JOBS_CLOSED', 'The local worker is closed.');
    const fingerprint = digest(canonical({ operation, params: parsed }));
    let claim: string | undefined;
    if (requestId !== undefined) {
      claim = path.join(store.jobsDir, 'requests', digest(canonical([owner, requestId])));
      try {
        await fs.mkdir(claim, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        let saved: { jobId: string; fingerprint: string } | undefined;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          try {
            saved = JSON.parse(await fs.readFile(path.join(claim, 'claim.json'), 'utf8')) as {
              jobId: string;
              fingerprint: string;
            };
            break;
          } catch (readError) {
            if (errorCode(readError) !== 'ENOENT') {
              throw failure('REQUEST_UNCERTAIN', 'The saved request admission is uncertain; it will not be replayed.');
            }
            await pause(10);
          }
        }
        if (!saved) {
          throw failure('REQUEST_UNCERTAIN', 'The saved request admission is uncertain; it will not be replayed.');
        }
        if (saved.fingerprint !== fingerprint) {
          throw failure('REQUEST_CONFLICT', 'requestId was already used for a different call.');
        }
        return status(saved.jobId, copiedSession);
      }
    }
    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();
    const record: JobRecord = {
      jobId,
      operation,
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      owner,
      ...(definition.effect !== 'write' ? { params: parsed } : {}),
      fingerprint,
      process: { pid: process.pid, instance },
    };
    if (operation === 'packing_detail_export' && typeof parsed.taskId === 'string' && parsed.taskId) {
      record.checkpoint = { taskId: parsed.taskId };
    }
    const controller = new AbortController();
    const entry: LocalJobEntry = {
      record,
      writes: Promise.resolve(),
      signal: controller.signal,
      abort: () => controller.abort(failure('JOB_INTERRUPTED', 'The local worker stopped.')),
    };
    await fs.mkdir(store.jobDir(jobId), { mode: 0o700 });
    await persist(entry);
    if (claim) {
      const temporary = path.join(claim, `${crypto.randomUUID()}.tmp`);
      await fs.writeFile(temporary, JSON.stringify({ jobId, fingerprint }), { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, path.join(claim, 'claim.json'));
    }
    local.set(jobId, entry);
    if (closed) {
      record.state = 'interrupted';
      record.error = { code: 'PROCESS_INTERRUPTED', message: 'The local worker stopped. No automatic retry was made.' };
      await persist(entry);
    } else {
      entry.done = run(entry, definition, { ...copiedSession }, parsed).catch(() => {});
      if (waitMs) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          entry.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
        clearTimeout(timer);
      }
    }
    return receipt(record);
  }

  function start(
    operation: string,
    params: Record<string, unknown>,
    session: JobSession,
    options?: { requestId?: string },
  ): Promise<JobReceipt> {
    const pending = admit(operation, params, session, options);
    admissions.add(pending);
    pending.finally(() => admissions.delete(pending)).catch(() => {});
    return pending;
  }

  async function resume(
    jobId: string,
    session: JobSession,
    { requestId }: { requestId?: string } = {},
  ): Promise<JobReceipt> {
    const copiedSession = { ...session };
    const record = await owned(jobId, copiedSession);
    if (ACTIVE.has(record.state) && alive(record.process?.pid)) {
      throw failure('RESUME_UNSUPPORTED', 'This job may still be running.');
    }
    if (record.operation !== 'packing_detail_export' || !record.checkpoint?.taskId) {
      throw failure('RESUME_UNSUPPORTED', 'Only packing jobs with a saved task ID support explicit resume.');
    }
    if (!requestId) throw failure('REQUEST_ID_REQUIRED', 'Resume requires a stable requestId.');
    return start(record.operation, { ...record.params, taskId: record.checkpoint.taskId }, copiedSession, { requestId });
  }

  async function cancel(jobId: string, session: JobSession): Promise<JobReceipt> {
    const record = await owned(jobId, session);
    const entry = local.get(jobId);
    if (record.state === 'queued' && entry?.record.state === 'queued') {
      entry.abort?.();
      entry.record.state = 'cancelled';
      entry.record.updatedAt = new Date().toISOString();
      await persist(entry);
      return receipt(entry.record);
    }
    if (ACTIVE.has(record.state)) {
      return receipt(entry?.record || record, {
        code: 'CANCELLATION_UNSUPPORTED',
        message: 'Running ERP work cannot be cancelled end to end.',
      });
    }
    return receipt(entry?.record || record);
  }

  async function close(): Promise<void> {
    closed = true;
    await Promise.allSettled([...admissions]);
    for (const entry of local.values()) {
      if (!ACTIVE.has(entry.record.state)) continue;
      entry.abort?.();
      entry.record.state = 'interrupted';
      entry.record.updatedAt = new Date().toISOString();
      entry.record.error = {
        code: 'PROCESS_INTERRUPTED',
        message: 'The local worker stopped. ERP work was not cancelled.',
      };
      await persist(entry);
    }
  }

  async function readResult(
    jobId: string,
    session: JobSession,
    options?: ResultPageOptions,
  ): Promise<ResultPageOutput & { jobId: string }> {
    const record = await owned(jobId, session);
    return { jobId, ...resultPage(await loadResult(record, store), options) };
  }

  async function summarizeSales(jobId: string, session: JobSession): Promise<SalesSummaryOutput> {
    const record = await owned(jobId, session);
    return salesSummary(record, await loadResult(record, store));
  }

  return { start, status, list, resume, cancel, close, readResult, summarizeSales };
}
