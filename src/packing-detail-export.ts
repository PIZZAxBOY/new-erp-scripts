import fs from 'node:fs/promises';
import erpClient, {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  positiveInteger,
  redactSensitiveText,
  resolveToken,
  requestJson,
} from './shared.ts';
import type { ErpAccountPool } from './account-pool.ts';
import { splitMonths } from './sales-account-pool.ts';
import { mergeXlsx } from './xlsx-merge.ts';
import {
  combineAbortSignals,
  downloadExportWorkbook,
  ensureOutputPathAvailable,
  findReusableActiveTask,
  isExistingTaskMessage,
  resolveExportOutputPath,
  sleepWithSignal,
  throwIfAborted,
  type DownloadCenterTaskRow,
} from './export-center.ts';
import {
  main as packingOrderList,
  args as listArgs,
  packingQuery,
  historyQuery,
  urlFor,
  type PackingOrderListOptions,
  type PackingOrderQuery,
} from './packing-order-list.ts';
import { queryPages, selectionValue, type ArgSpec, type RowRecord } from './query.ts';

export interface PackingExportProgress {
  stage: 'waiting' | 'download';
  boxes: number;
  taskId?: string | null;
  phase?: string;
}

export interface PackingExportResult {
  taskId: string;
  taskIds?: string[];
  query: PackingOrderQuery;
  boxes: number;
  parts?: number;
  file?: Uint8Array | null;
  output?: string | null;
  outputPath?: string | null;
  bytes?: number;
  reused?: boolean;
  [key: string]: unknown;
}

export interface PackingAccountSplitContext {
  index: number;
  count: number;
  beforeSubmit?: () => void | Promise<void>;
}

export interface PackingAccountSplitParams {
  start: string;
  end: string;
  query: PackingOrderQuery;
  run: (range: { start: string; end: string }, ctx: PackingAccountSplitContext) => Promise<PackingExportResult>;
}

export type PackingSplitBy = 'auto' | 'month' | 'warehouse' | 'none';

export interface PackingDetailExportOptions extends PackingOrderListOptions {
  output?: string;
  outputPath?: string;
  pollMs?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  taskId?: string;
  pool?: ErpAccountPool;
  splitBy?: PackingSplitBy;
  singleAccountDays?: number;
  beforeSubmit?: () => void | Promise<void>;
  onProgress?: (progress: PackingExportProgress) => void | Promise<void>;
  accountSplit?: (params: PackingAccountSplitParams) => Promise<PackingExportResult>;
}

const route = '/warehouse/packing-order/down-packing-detail';
const MAX_PACKING_MERGE_BYTES = 128 * 1024 * 1024;

export const args: ArgSpec[] = [
  ...listArgs.filter((arg) => !['page', 'pageSize', 'fetchAll', 'maxPages'].includes(arg.name)),
  { name: 'output', type: 'string', default: '', help: '保存原生 XLSX 的路径（CLI必填，不覆盖已有文件）' },
  { name: 'pollMs', type: 'int', default: 3000, help: '下载任务轮询间隔，毫秒' },
  { name: 'timeoutMs', type: 'int', default: 1200000, help: '等待下载任务完成的时限，毫秒' },
  { name: 'taskId', type: 'string', help: '显式恢复匹配查询的下载任务；不创建新任务' },
];

export async function main(options: PackingDetailExportOptions = {}): Promise<PackingExportResult> {
  // Upstream /warehouse/packing-order/down-packing-detail rejects packingNo-only calls with "请选择项目", so all 4 history scope fields remain required.
  const query: PackingOrderQuery = { ...packingQuery(options), ...historyQuery(options) };
  const pollMs = positiveInteger(options.pollIntervalMs ?? options.pollMs, 3000, 'pollMs');
  const timeoutMs = positiveInteger(options.timeoutMs, 20 * 60_000, 'timeoutMs');
  const resumeId = options.taskId === undefined ? null : selectionValue(options.taskId, 'taskId');
  const output = resolveExportOutputPath(options);
  if (output) {
    await ensureOutputPathAvailable(output);
  }
  const effectiveSignal = combineAbortSignals(options.signal, erpClient.getErpSignal());
  throwIfAborted(effectiveSignal, 'ERP packing export aborted');

  if (typeof options.accountSplit === 'function' && !resumeId) {
    const [start, end] = String(query.scan_date || '').split(' & ');
    const result = await options.accountSplit({
      start,
      end,
      query,
      run: (range, ctx) =>
        main({
          ...options,
          startDate: range.start,
          endDate: range.end,
          output: undefined,
          outputPath: undefined,
          pool: undefined,
          accountSplit: undefined,
          beforeSubmit: ctx.beforeSubmit,
          onProgress:
            ctx.count > 1
              ? (progress) =>
                  options.onProgress?.({ ...progress, taskId: undefined, phase: `part ${ctx.index + 1}/${ctx.count}` })
              : options.onProgress,
        }),
    });
    if (output && Buffer.isBuffer(result.file)) {
      await fs.writeFile(output, result.file, { flag: 'wx', mode: 0o600 });
      const { file, ...rest } = result;
      return { ...rest, output, outputPath: output, bytes: file.length };
    }
    if (output && !Buffer.isBuffer(result.file)) {
      return { ...result, file: undefined, output: null, outputPath: null, bytes: 0 };
    }
    return result;
  }

  if (options.pool) {
    const pool = options.pool;
    const splitBy = options.splitBy ?? 'auto';
    if (!['auto', 'month', 'warehouse', 'none'].includes(splitBy)) {
      throw new ArgumentError('splitBy must be one of: auto, month, warehouse, none');
    }
    const poolSessions = await pool.sessions(effectiveSignal);
    if (resumeId) {
      if (poolSessions.length > 1) {
        throw new ArgumentError('cannot combine taskId resume with a multi-account pool');
      }
      return pool.runExport(
        ({ beforeSubmit }) =>
          main({
            ...options,
            pool: undefined,
            token: undefined,
            beforeSubmit,
          }),
        { signal: effectiveSignal },
      );
    }

    const shardCap = Math.min(poolSessions.length, pool.maxParallelExports);
    const [start, end] = String(query.scan_date || '').split(' & ');
    const warehouses = String(query.site_type || '').split(',').filter(Boolean);

    type ShardSpec = { startDate: string; endDate: string; warehouses: string[] };
    let shards: ShardSpec[] = [];

    if (shardCap >= 2 && splitBy !== 'none') {
      if (splitBy === 'auto' || splitBy === 'month') {
        const ranges = splitMonths(start!, end!, shardCap, options.singleAccountDays ?? 31);
        if (ranges.length >= 2) {
          shards = ranges.map((range) => ({
            startDate: range.start,
            endDate: range.end,
            warehouses,
          }));
        }
      }
      if (shards.length === 0 && (splitBy === 'auto' || splitBy === 'warehouse') && warehouses.length >= 2) {
        const bucketCount = Math.min(warehouses.length, shardCap);
        const buckets: string[][] = Array.from({ length: bucketCount }, () => []);
        warehouses.forEach((warehouse, idx) => {
          buckets[idx % bucketCount]!.push(warehouse);
        });
        shards = buckets.map((bucket) => ({
          startDate: start!,
          endDate: end!,
          warehouses: bucket,
        }));
      }
    }

    if (shards.length <= 1) {
      return pool.runExport(
        ({ beforeSubmit }) =>
          main({
            ...options,
            pool: undefined,
            token: undefined,
            beforeSubmit,
          }),
        { signal: effectiveSignal },
      );
    }

    const shardResults = await Promise.allSettled(
      shards.map((shard, index) =>
        pool.runExport(
          ({ beforeSubmit }) =>
            main({
              ...options,
              startDate: shard.startDate,
              endDate: shard.endDate,
              warehouses: shard.warehouses,
              pool: undefined,
              token: undefined,
              output: undefined,
              outputPath: undefined,
              beforeSubmit,
              onProgress: (progress) =>
                options.onProgress?.({
                  ...progress,
                  taskId: undefined,
                  phase: `part ${index + 1}/${shards.length}`,
                }),
            }),
          { signal: effectiveSignal },
        ),
      ),
    );
    const failed = shardResults.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed) {
      throw new CommandExecutionError(
        `Account pool: a packing export segment failed; no partial export returned (${redactSensitiveText(
          failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
        )})`,
      );
    }
    const completed = shardResults.map((item) => (item as PromiseFulfilledResult<PackingExportResult>).value);
    const partFiles = completed.map((item) => item.file).filter((item): item is Buffer => Buffer.isBuffer(item));
    const totalPartBytes = partFiles.reduce((sum, file) => sum + file.length, 0);
    if (totalPartBytes > MAX_PACKING_MERGE_BYTES) {
      throw new CommandExecutionError(
        `ERP packing export merged segments exceed ${MAX_PACKING_MERGE_BYTES} bytes; narrow the range or disable sharding`,
      );
    }
    const mergedFile = partFiles.length ? mergeXlsx(partFiles) : null;
    const totalBoxes = completed.reduce(
      (sum, item) => sum + (typeof item.boxes === 'number' && Number.isFinite(item.boxes) ? item.boxes : 0),
      0,
    );
    const taskIds = completed.map((item) => String(item.taskId || '')).filter(Boolean);
    if (output && Buffer.isBuffer(mergedFile)) {
      await fs.writeFile(output, mergedFile, { flag: 'wx', mode: 0o600 });
      return {
        taskId: taskIds[0] || '',
        taskIds,
        query,
        boxes: totalBoxes,
        parts: completed.length,
        output,
        outputPath: output,
        bytes: mergedFile.length,
      };
    }
    if (output) {
      return {
        taskId: taskIds[0] || '',
        taskIds,
        query,
        boxes: totalBoxes,
        parts: completed.length,
        output: null,
        outputPath: null,
        bytes: 0,
      };
    }
    return {
      taskId: taskIds[0] || '',
      taskIds,
      query,
      boxes: totalBoxes,
      parts: completed.length,
      file: mergedFile,
    };
  }
  const token = await resolveToken({ ...options, signal: effectiveSignal });
  const listing = await packingOrderList({
    ...options,
    token,
    signal: effectiveSignal,
    page: 1,
    pageSize: 20,
    fetchAll: false,
  });
  const boxes = listing.totalCount;
  if (!boxes && !resumeId) {
    return { taskId: '', query, boxes: 0, ...(output ? { output: null, outputPath: null, bytes: 0 } : { file: null }) };
  }
  const tasks = async (requestTimeoutMs = 120_000): Promise<RowRecord[]> => {
    const { data } = await requestJson(urlFor('/settings/download-center/index', { page: 1, pageSize: 100 }), {
      headers: { token },
      label: 'ERP 下载中心',
      timeoutMs: requestTimeoutMs,
      signal: effectiveSignal,
    });
    if (!Array.isArray(data?.list)) throw new CommandExecutionError('ERP download center returned no task list');
    return data.list as RowRecord[];
  };
  const previous = new Set<string>();
  let beforeRows: RowRecord[] = [];
  let reuseExisting = false;
  if (!resumeId) {
    beforeRows = await tasks();
    for (const row of beforeRows) previous.add(String(row.id));
    await options.beforeSubmit?.();
    try {
      const submitted = (await requestJson(urlFor(route, query), {
        headers: { token },
        label: 'ERP 装箱明细导出',
        signal: effectiveSignal,
      })) as Record<string, unknown>;
      const dataObj = submitted?.data && typeof submitted.data === 'object'
        ? (submitted.data as Record<string, unknown>)
        : null;
      if (isExistingTaskMessage(`${String(submitted?.msg ?? '')} ${String(dataObj?.msg ?? '')}`)) {
        reuseExisting = true;
      }
    } catch (error: unknown) {
      if (error instanceof AuthRequiredError) throw error;
      if (isExistingTaskMessage(error instanceof Error ? error.message : String(error))) {
        reuseExisting = true;
      } else {
        throw error;
      }
    }
  }
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    throwIfAborted(effectiveSignal, 'ERP packing export aborted');
    if (Date.now() >= deadline) throw new CommandExecutionError(`ERP packing export timed out after ${timeoutMs}ms`);
    return Math.max(1, Math.min(120_000, deadline - Date.now()));
  };
  const matchesQuery = (row: RowRecord): boolean => {
    if (row.route_url !== route.slice(1)) return false;
    try {
      const condition = JSON.parse(row.add_condition as string) as Record<string, unknown>;
      if (!condition || typeof condition !== 'object') return false;
      return (
        Object.entries(query).every(([key, value]) => condition[key] === value)
        && Object.entries(condition).every(([key, value]) => key in query || value === null || value === '')
      );
    } catch {
      return false;
    }
  };
  const findOlderTask = async (id: string): Promise<RowRecord | null> => {
    const paging = {
      token,
      signal: effectiveSignal,
      pageSize: 100,
      fetchAll: true,
      maxPages: 1000,
      timeoutMs: remaining(),
    };
    for await (const page of queryPages('/settings/download-center/index', {}, paging)) {
      remaining();
      const match = page.list.find((row) => String(row.id) === id);
      if (match) return match;
      paging.timeoutMs = remaining();
    }
    return null;
  };
  let task: RowRecord | undefined | null;
  let taskId: string | null = resumeId;
  let reused = false;
  let reported = false;
  let pendingInitialTaskCheck = false;

  if (reuseExisting) {
    const currentRows = await tasks(remaining());
    const activeMatch =
      findReusableActiveTask(
        currentRows as DownloadCenterTaskRow[],
        (row) => matchesQuery(row),
        'ERP packing export',
      )
      || findReusableActiveTask(
        beforeRows as DownloadCenterTaskRow[],
        (row) => matchesQuery(row),
        'ERP packing export',
      );
    if (!activeMatch || !activeMatch.id) {
      throw Object.assign(
        new CommandExecutionError('ERP packing export already has a running download task that does not match this query'),
        { code: 'EXPORT_BUSY' },
      );
    }
    taskId = String(activeMatch.id);
    reused = true;
    task = currentRows.find((row) => String(row.id) === taskId) || (activeMatch as RowRecord);
    pendingInitialTaskCheck = true;
  }

  while (Date.now() < deadline) {
    throwIfAborted(effectiveSignal, 'ERP packing export aborted');
    if (pendingInitialTaskCheck && task) {
      pendingInitialTaskCheck = false;
      if (!reported) {
        await options.onProgress?.({ stage: 'waiting', boxes, taskId });
        reported = true;
      }
      if (String(task.status) === '3') break;
      if (String(task.status) === '4') {
        throw new CommandExecutionError(
          `ERP packing export task ${task.id} failed: ${redactSensitiveText(task.error_reason || 'unknown reason', [token])}`,
        );
      }
      await sleepWithSignal(Math.min(pollMs, Math.max(0, deadline - Date.now())), effectiveSignal);
    }

    const rows = await tasks(Math.max(1, Math.min(120_000, deadline - Date.now())));
    if (taskId) {
      task = rows.find((row) => String(row.id) === taskId) || (await findOlderTask(taskId));
      if (!task) throw new CommandExecutionError('ERP packing export task disappeared from download center');
      if (!matchesQuery(task)) {
        throw new CommandExecutionError('ERP packing export task does not match the requested query or route');
      }
    } else {
      const matches = rows.filter((row) => Boolean(row.id) && !previous.has(String(row.id)) && matchesQuery(row));
      if (matches.length > 1) throw new CommandExecutionError('ERP packing export has multiple matching new tasks');
      task = matches[0];
      if (task) taskId = String(task.id);
    }
    if (task && !reported) {
      await options.onProgress?.({ stage: 'waiting', boxes, taskId });
      reported = true;
    }
    if (Date.now() >= deadline) throw new CommandExecutionError(`ERP packing export timed out after ${timeoutMs}ms`);
    if (String(task?.status) === '3') break;
    if (task && String(task.status) === '4') {
      throw new CommandExecutionError(
        `ERP packing export task ${task.id} failed: ${redactSensitiveText(task.error_reason || 'unknown reason', [token])}`,
      );
    }
    await sleepWithSignal(Math.min(pollMs, Math.max(0, deadline - Date.now())), effectiveSignal);
  }
  if (!task || String(task.status) !== '3') {
    throw new CommandExecutionError(`ERP packing export timed out after ${timeoutMs}ms`);
  }
  await options.onProgress?.({ stage: 'download', boxes, taskId: String(task.id) });
  const downloaded = await downloadExportWorkbook({
    downloadUrl: urlFor('/settings/download-center/download-file', { id: task.id }),
    authToken: token,
    label: 'ERP packing export',
    timeoutMs: remaining(),
    signal: effectiveSignal,
    outputPath: output,
    requireAttachmentHeader: true,
    validateZipStructure: false,
  });
  return {
    taskId: String(task.id),
    query,
    boxes,
    ...(reused ? { reused: true } : {}),
    ...(output ? { output, outputPath: output, bytes: downloaded.bytes } : { file: downloaded.file }),
  };
}
