import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import erpClient, {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  positiveInteger,
  requiredString,
  type AuthTokenArgs,
} from './shared.ts';
import type { ErpAccountPool } from './account-pool.ts';

export const DOWNLOAD_CENTER_ROUTE = '/settings/download-center/index';
export const DOWNLOAD_FILE_ROUTE = '/settings/download-center/download-file';
export const DEFAULT_EXPORT_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_EXPORT_TIMEOUT_MS = 20 * 60_000;
export const MAX_EXPORT_DOWNLOAD_BYTES = 512 * 1024 * 1024;

const EXISTING_TASK_PATTERN = /已存在下载任务/;
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_EOCD_SEARCH_BYTES = 65_557;
const RELATIVE_ERP_ROUTE_PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)*$/;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32Update(crc: number, chunk: Uint8Array): number {
  let current = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i += 1) {
    const byte = chunk[i] ?? 0;
    current = (CRC_TABLE[(current ^ byte) & 0xff] ?? 0) ^ (current >>> 8);
  }
  return (current ^ 0xffffffff) >>> 0;
}

export interface DownloadCenterTaskRow {
  id?: string | number;
  status?: string | number;
  route_url?: string;
  field_selects?: string;
  add_condition?: string;
  error_reason?: string;
  down_file?: string;
  [key: string]: unknown;
}

export interface DownloadCenterExportProgress {
  stage: 'submitting' | 'waiting' | 'downloading';
  taskId: string;
  status: string;
  reused?: boolean;
}

export interface DownloadCenterExportOptions extends AuthTokenArgs {
  timeoutMs?: number;
  pollIntervalMs?: number;
  outputPath?: string;
  output?: string;
  onProgress?: (progress: DownloadCenterExportProgress) => void | Promise<void>;
  signal?: AbortSignal;
  pool?: ErpAccountPool;
  beforeSubmit?: () => void | Promise<void>;
}

export interface ExportWorkbookBufferResult {
  taskId: string;
  file: Uint8Array;
  bytes: number;
  reused?: boolean;
}

export interface ExportWorkbookFileResult {
  taskId: string;
  outputPath: string;
  output: string;
  bytes: number;
  file?: undefined;
  reused?: boolean;
}

export type ExportWorkbookResult = ExportWorkbookBufferResult | ExportWorkbookFileResult;

export interface RunDownloadCenterExportParams {
  label: string;
  options: DownloadCenterExportOptions;
  submit: (
    authToken: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown> | undefined | null>;
  matchesTask: (row: DownloadCenterTaskRow) => boolean;
  maxBytes?: number;
  requireAttachmentHeader?: boolean;
  validateZipStructure?: boolean;
}

interface BinaryReader {
  readonly size: number;
  readSlice(offset: number, length: number): Promise<Buffer>;
}

interface ZipEntryInfo {
  name: string;
  method: number;
  crc32: number;
  compSize: number;
  uncompSize: number;
  localHeaderOffset: number;
}

type ArchiveInspection =
  | { kind: 'xlsx' }
  | { kind: 'single-xlsx-zip'; entry: ZipEntryInfo };

export function erpIndexUrl(targetRoute: string, params: Record<string, unknown> = {}): string {
  const result = new URL(`${erpClient.getBaseUrl()}/index.php`);
  result.searchParams.set('r', targetRoute);
  for (const [key, value] of Object.entries(params)) {
    result.searchParams.set(key, String(value));
  }
  return result.href;
}

export function normalizeRouteUrl(routeUrl: unknown): string {
  return typeof routeUrl === 'string' ? routeUrl.trim().replace(/^\/+/, '') : '';
}

export function validateRelativeErpRoute(route: unknown, label = 'route'): string {
  if (typeof route !== 'string') {
    throw new ArgumentError(`${label} must be a valid relative ERP route path starting with "/"`);
  }
  const trimmed = route.trim();
  if (
    !trimmed
    || trimmed.length > 200
    || trimmed.includes('..')
    || trimmed.includes('://')
    || !RELATIVE_ERP_ROUTE_PATTERN.test(trimmed)
  ) {
    throw new ArgumentError(`${label} must be a valid relative ERP route path starting with "/"`);
  }
  return trimmed;
}

export function combineAbortSignals(...signals: Array<AbortSignal | undefined | null>): AbortSignal | undefined {
  const unique = signals.filter(
    (item, index, list): item is AbortSignal => Boolean(item) && list.indexOf(item) === index,
  );
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

export function abortErrorFromSignal(signal: AbortSignal, fallbackMessage = 'ERP export aborted'): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const text = typeof reason === 'string' && reason.trim() ? `: ${reason.trim()}` : '';
  return new CommandExecutionError(`${fallbackMessage}${text}`);
}

export function throwIfAborted(signal?: AbortSignal, fallbackMessage?: string): void {
  if (signal?.aborted) {
    throw abortErrorFromSignal(signal, fallbackMessage);
  }
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorFromSignal(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveExportOutputPath(options: { outputPath?: string; output?: string }): string | null {
  const hasOutputPath = options.outputPath !== undefined && options.outputPath !== '';
  const hasOutput = options.output !== undefined && options.output !== '';
  if (hasOutputPath && hasOutput) {
    const resolvedA = path.resolve(requiredString(options.outputPath, 'outputPath'));
    const resolvedB = path.resolve(requiredString(options.output, 'output'));
    if (resolvedA !== resolvedB) {
      throw new ArgumentError('outputPath and output cannot point to different paths');
    }
    return resolvedA;
  }
  if (hasOutputPath) return path.resolve(requiredString(options.outputPath, 'outputPath'));
  if (hasOutput) return path.resolve(requiredString(options.output, 'output'));
  return null;
}

export async function ensureOutputPathAvailable(outputPath: string): Promise<void> {
  try {
    await fsp.access(outputPath);
    throw new ArgumentError(`output already exists: ${outputPath}`);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
  }
}

export function isExistingTaskMessage(value: unknown): boolean {
  return EXISTING_TASK_PATTERN.test(String(value ?? ''));
}

function bufferReader(buffer: Buffer): BinaryReader {
  return {
    size: buffer.length,
    async readSlice(offset: number, length: number): Promise<Buffer> {
      if (offset < 0 || length < 0 || offset + length > buffer.length) {
        throw new CommandExecutionError('ZIP archive read out of bounds');
      }
      return buffer.subarray(offset, offset + length);
    },
  };
}

function fileHandleReader(handle: fsp.FileHandle, size: number): BinaryReader {
  return {
    size,
    async readSlice(offset: number, length: number): Promise<Buffer> {
      if (offset < 0 || length < 0 || offset + length > size) {
        throw new CommandExecutionError('ZIP archive read out of bounds');
      }
      const target = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const { bytesRead } = await handle.read(target, totalRead, length - totalRead, offset + totalRead);
        if (bytesRead === 0) throw new CommandExecutionError('Unexpected EOF while reading ZIP archive');
        totalRead += bytesRead;
      }
      return target;
    },
  };
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandExecutionError(`${label} contains an out-of-range ZIP64 value`);
  }
  return Number(value);
}

async function inspectZipArchive(reader: BinaryReader, label: string): Promise<ArchiveInspection> {
  if (reader.size < 22) {
    throw new CommandExecutionError(`${label} is not a valid XLSX or ZIP workbook`);
  }
  const head = await reader.readSlice(0, 4);
  if (head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) {
    throw new CommandExecutionError(`${label} is not a valid XLSX or ZIP workbook`);
  }

  const tailSize = Math.min(reader.size, MAX_EOCD_SEARCH_BYTES);
  const tailOffset = reader.size - tailSize;
  const tail = await reader.readSlice(tailOffset, tailSize);

  let eocdTailPos = -1;
  for (let pos = tail.length - 22; pos >= 0; pos -= 1) {
    if (tail.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === tail.length) {
        eocdTailPos = pos;
        break;
      }
    }
  }
  if (eocdTailPos < 0) {
    throw new CommandExecutionError(`${label} is not a valid XLSX or ZIP workbook`);
  }

  const eocdAbsOffset = tailOffset + eocdTailPos;
  let entryCount = tail.readUInt16LE(eocdTailPos + 10);
  let cdSize = tail.readUInt32LE(eocdTailPos + 12);
  let cdOffset = tail.readUInt32LE(eocdTailPos + 16);

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocdAbsOffset < 20) {
      throw new CommandExecutionError(`${label} has a malformed ZIP64 locator`);
    }
    const locator = await reader.readSlice(eocdAbsOffset - 20, 20);
    if (locator.readUInt32LE(0) !== 0x07064b50) {
      throw new CommandExecutionError(`${label} has a malformed ZIP64 locator`);
    }
    const zip64EocdOffset = toSafeNumber(locator.readBigUInt64LE(8), label);
    if (zip64EocdOffset + 56 > reader.size) {
      throw new CommandExecutionError(`${label} has a malformed ZIP64 directory`);
    }
    const zip64Eocd = await reader.readSlice(zip64EocdOffset, 56);
    if (zip64Eocd.readUInt32LE(0) !== 0x06064b50) {
      throw new CommandExecutionError(`${label} has a malformed ZIP64 directory`);
    }
    if (entryCount === 0xffff) entryCount = toSafeNumber(zip64Eocd.readBigUInt64LE(32), label);
    if (cdSize === 0xffffffff) cdSize = toSafeNumber(zip64Eocd.readBigUInt64LE(40), label);
    if (cdOffset === 0xffffffff) cdOffset = toSafeNumber(zip64Eocd.readBigUInt64LE(48), label);
  }

  if (
    entryCount <= 0
    || cdSize <= 0
    || cdSize > MAX_CENTRAL_DIRECTORY_BYTES
    || cdOffset + cdSize > reader.size
  ) {
    throw new CommandExecutionError(`${label} has an invalid ZIP central directory`);
  }

  const cd = await reader.readSlice(cdOffset, cdSize);
  const entries: ZipEntryInfo[] = [];
  let cursor = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== 0x02014b50) {
      throw new CommandExecutionError(`${label} has a corrupted ZIP central directory`);
    }
    const method = cd.readUInt16LE(cursor + 10);
    const entryCrc = cd.readUInt32LE(cursor + 16);
    let compSize = cd.readUInt32LE(cursor + 20);
    let uncompSize = cd.readUInt32LE(cursor + 24);
    const nameLen = cd.readUInt16LE(cursor + 28);
    const extraLen = cd.readUInt16LE(cursor + 30);
    const commentLen = cd.readUInt16LE(cursor + 32);
    let localHeaderOffset = cd.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cd.length) {
      throw new CommandExecutionError(`${label} has a truncated ZIP entry`);
    }

    const rawName = cd.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const normalizedName = rawName.replaceAll('\\', '/').replace(/^\/+/, '');

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      const extraStart = cursor + 46 + nameLen;
      const extraEnd = extraStart + extraLen;
      let extraPos = extraStart;
      let foundZip64 = false;
      while (extraPos + 4 <= extraEnd) {
        const headerId = cd.readUInt16LE(extraPos);
        const fieldSize = cd.readUInt16LE(extraPos + 2);
        const fieldStart = extraPos + 4;
        const fieldEnd = fieldStart + fieldSize;
        if (fieldEnd > extraEnd) break;
        if (headerId === 0x0001) {
          let zip64Pos = fieldStart;
          if (uncompSize === 0xffffffff) {
            if (zip64Pos + 8 > fieldEnd) throw new CommandExecutionError(`${label} has a truncated ZIP64 extra field`);
            uncompSize = toSafeNumber(cd.readBigUInt64LE(zip64Pos), label);
            zip64Pos += 8;
          }
          if (compSize === 0xffffffff) {
            if (zip64Pos + 8 > fieldEnd) throw new CommandExecutionError(`${label} has a truncated ZIP64 extra field`);
            compSize = toSafeNumber(cd.readBigUInt64LE(zip64Pos), label);
            zip64Pos += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (zip64Pos + 8 > fieldEnd) throw new CommandExecutionError(`${label} has a truncated ZIP64 extra field`);
            localHeaderOffset = toSafeNumber(cd.readBigUInt64LE(zip64Pos), label);
          }
          foundZip64 = true;
          break;
        }
        extraPos = fieldEnd;
      }
      if (!foundZip64) {
        throw new CommandExecutionError(`${label} is missing ZIP64 metadata`);
      }
    }

    entries.push({
      name: normalizedName,
      method,
      crc32: entryCrc,
      compSize,
      uncompSize,
      localHeaderOffset,
    });
    cursor = recordEnd;
  }

  const lowerNames = new Set(entries.map((entry) => entry.name.toLowerCase()));
  const isXlsx =
    lowerNames.has('[content_types].xml')
    && (lowerNames.has('xl/workbook.xml')
      || [...lowerNames].some((name) => /^xl\/worksheets\/.+\.xml$/.test(name)));
  if (isXlsx) {
    return { kind: 'xlsx' };
  }

  const realFiles = entries.filter((entry) => {
    if (!entry.name || entry.name.endsWith('/')) return false;
    if (entry.name.startsWith('__MACOSX/')) return false;
    const base = path.posix.basename(entry.name);
    return !base.startsWith('._');
  });
  const xlsxFiles = realFiles.filter((entry) => /\.xlsx$/i.test(entry.name));
  if (realFiles.length === 1 && xlsxFiles.length === 1) {
    return { kind: 'single-xlsx-zip', entry: xlsxFiles[0]! };
  }

  throw new CommandExecutionError(`${label} is not a valid XLSX or single-XLSX ZIP archive`);
}

async function resolveEntryDataRange(
  reader: BinaryReader,
  entry: ZipEntryInfo,
  label: string,
  maxBytes: number,
): Promise<{ dataStart: number; compSize: number }> {
  if (entry.method !== 0 && entry.method !== 8) {
    throw new CommandExecutionError(`${label} ZIP uses unsupported compression method ${entry.method}`);
  }
  if (entry.compSize <= 0) {
    throw new CommandExecutionError(`${label} ZIP entry is empty`);
  }
  if (entry.uncompSize > maxBytes) {
    throw new CommandExecutionError(`${label} extracted XLSX exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  if (entry.localHeaderOffset + 30 > reader.size) {
    throw new CommandExecutionError(`${label} ZIP local header is truncated`);
  }
  const localHeader = await reader.readSlice(entry.localHeaderOffset, 30);
  if (localHeader.readUInt32LE(0) !== 0x04034b50) {
    throw new CommandExecutionError(`${label} ZIP local header is corrupted`);
  }
  const localNameLen = localHeader.readUInt16LE(26);
  const localExtraLen = localHeader.readUInt16LE(28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + entry.compSize > reader.size) {
    throw new CommandExecutionError(`${label} ZIP entry data is truncated`);
  }
  return { dataStart, compSize: entry.compSize };
}

async function inflateBufferBounded(
  compressed: Buffer,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const inflater = zlib.createInflateRaw();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      inflater.destroy();
      reject(error);
    };
    const onAbort = () => finishError(abortErrorFromSignal(signal!));
    if (signal?.aborted) {
      finishError(abortErrorFromSignal(signal));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    inflater.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        finishError(
          new CommandExecutionError(`${label} extracted XLSX exceeds maximum allowed size (${maxBytes} bytes)`),
        );
        return;
      }
      chunks.push(chunk);
    });
    inflater.on('error', (error: Error) => {
      finishError(new CommandExecutionError(`${label} ZIP extraction failed: ${error.message}`));
    });
    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(Buffer.concat(chunks, total));
    });
    inflater.end(compressed);
  });
}

async function extractSingleXlsxFromBuffer(
  archive: Buffer,
  entry: ZipEntryInfo,
  label: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const reader = bufferReader(archive);
  const { dataStart, compSize } = await resolveEntryDataRange(reader, entry, label, maxBytes);
  const compressed = archive.subarray(dataStart, dataStart + compSize);
  let extracted: Buffer;
  if (entry.method === 0) {
    if (compressed.length > maxBytes) {
      throw new CommandExecutionError(`${label} extracted XLSX exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    extracted = Buffer.from(compressed);
  } else {
    extracted = await inflateBufferBounded(compressed, maxBytes, label, signal);
  }
  const actualCrc = crc32Update(0, extracted);
  if (actualCrc !== entry.crc32) {
    throw new CommandExecutionError(`${label} extracted XLSX failed CRC32 verification`);
  }
  const inner = await inspectZipArchive(bufferReader(extracted), label);
  if (inner.kind !== 'xlsx') {
    throw new CommandExecutionError(`${label} ZIP entry is not a valid XLSX workbook`);
  }
  return extracted;
}

async function writeFullChunk(handle: fsp.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new CommandExecutionError('Failed to write export file chunk to disk');
    }
    offset += bytesWritten;
  }
}

async function extractSingleXlsxFromFile(
  zipPath: string,
  zipHandle: fsp.FileHandle,
  zipSize: number,
  entry: ZipEntryInfo,
  destTempPath: string,
  label: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<number> {
  const reader = fileHandleReader(zipHandle, zipSize);
  const { dataStart, compSize } = await resolveEntryDataRange(reader, entry, label, maxBytes);
  const destHandle = await fsp.open(destTempPath, 'wx+', 0o600);
  const sourceStream = fs.createReadStream(zipPath, {
    start: dataStart,
    end: dataStart + compSize - 1,
  });
  const stream: AsyncIterable<Uint8Array> =
    entry.method === 8 ? sourceStream.pipe(zlib.createInflateRaw()) : sourceStream;

  let extractedBytes = 0;
  let runningCrc = 0;
  try {
    for await (const rawChunk of stream) {
      throwIfAborted(signal);
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk);
      extractedBytes += chunk.byteLength;
      if (extractedBytes > maxBytes) {
        throw new CommandExecutionError(`${label} extracted XLSX exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      runningCrc = crc32Update(runningCrc, chunk);
      await writeFullChunk(destHandle, chunk);
    }
    if (runningCrc !== entry.crc32) {
      throw new CommandExecutionError(`${label} extracted XLSX failed CRC32 verification`);
    }
    const inner = await inspectZipArchive(fileHandleReader(destHandle, extractedBytes), label);
    if (inner.kind !== 'xlsx') {
      throw new CommandExecutionError(`${label} ZIP entry is not a valid XLSX workbook`);
    }
    return extractedBytes;
  } catch (error) {
    sourceStream.destroy();
    if (stream !== sourceStream && 'destroy' in stream && typeof stream.destroy === 'function') {
      stream.destroy();
    }
    throw error;
  } finally {
    await destHandle.close().catch(() => {});
  }
}

async function commitTempFileNoOverwrite(tempPath: string, targetPath: string): Promise<void> {
  await fsp.chmod(tempPath, 0o600);
  try {
    await fsp.link(tempPath, targetPath);
    await fsp.unlink(tempPath);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EEXIST') {
      throw new ArgumentError(`output already exists: ${targetPath}`);
    }
    if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
      await ensureOutputPathAvailable(targetPath);
      await fsp.rename(tempPath, targetPath);
      return;
    }
    throw error;
  }
}

function checkAuthJsonPayload(headBytes: Buffer, host: string, label: string, secrets: unknown[]): void {
  const text = headBytes.toString('utf8').trim();
  if (!text.startsWith('{')) return;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (Number(parsed?.code) === 401 || /请登录/.test(String(parsed?.msg ?? ''))) {
      throw new AuthRequiredError(
        host,
        erpClient.redactSensitiveText(String(parsed.msg || `${label} requires login`), secrets),
      );
    }
  } catch (error) {
    if (error instanceof AuthRequiredError) throw error;
  }
}

export async function downloadExportWorkbook(params: {
  downloadUrl: string;
  authToken: string;
  label: string;
  timeoutMs: number;
  signal?: AbortSignal;
  outputPath?: string | null;
  maxBytes?: number;
  requireAttachmentHeader?: boolean;
  validateZipStructure?: boolean;
}): Promise<{ file?: Uint8Array; outputPath?: string; bytes: number }> {
  const {
    downloadUrl,
    authToken,
    label,
    timeoutMs,
    signal,
    outputPath = null,
    maxBytes = MAX_EXPORT_DOWNLOAD_BYTES,
    requireAttachmentHeader = false,
    validateZipStructure = true,
  } = params;

  throwIfAborted(signal);
  const downloadSignal = combineAbortSignals(signal, AbortSignal.timeout(Math.max(1, timeoutMs)));
  const response = await erpClient.erpFetch(downloadUrl, {
    headers: { token: authToken },
    redirect: 'error',
    signal: downloadSignal,
  });

  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    throw new AuthRequiredError(new URL(downloadUrl).host, `${label} download requires login`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new CommandExecutionError(`${label} download failed: HTTP ${response.status}`);
  }
  if (requireAttachmentHeader && !/attachment/i.test(response.headers.get('content-disposition') || '')) {
    await response.body?.cancel().catch(() => {});
    throw new CommandExecutionError(`${label} download failed: HTTP ${response.status}`);
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== '') {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new CommandExecutionError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }

  const host = new URL(downloadUrl).host;

  if (!outputPath) {
    let rawBuffer: Buffer;
    if (!response.body) {
      rawBuffer = Buffer.from(await response.arrayBuffer());
      if (rawBuffer.length > maxBytes) {
        throw new CommandExecutionError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          throwIfAborted(downloadSignal);
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new CommandExecutionError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
          }
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      rawBuffer = Buffer.concat(chunks, total);
    }

    if (rawBuffer.length < 2 || rawBuffer[0] !== 0x50 || rawBuffer[1] !== 0x4b) {
      if (rawBuffer.length <= 4096) checkAuthJsonPayload(rawBuffer, host, label, [authToken]);
      throw new CommandExecutionError(`${label} is not an XLSX file`);
    }
    if (!validateZipStructure) {
      return { file: rawBuffer, bytes: rawBuffer.length };
    }

    const inspection = await inspectZipArchive(bufferReader(rawBuffer), label);
    if (inspection.kind === 'xlsx') {
      return { file: rawBuffer, bytes: rawBuffer.length };
    }
    const extracted = await extractSingleXlsxFromBuffer(
      rawBuffer,
      inspection.entry,
      label,
      maxBytes,
      downloadSignal,
    );
    return { file: extracted, bytes: extracted.length };
  }

  // Streaming write to disk without buffering the entire file in memory.
  await ensureOutputPathAvailable(outputPath);
  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  const downloadTemp = path.join(dir, `.${base}.${crypto.randomUUID()}.download.tmp`);
  const extractTemp = path.join(dir, `.${base}.${crypto.randomUUID()}.xlsx.tmp`);

  let downloadHandle: fsp.FileHandle | null = null;
  let downloadedBytes = 0;
  let committed = false;

  try {
    downloadHandle = await fsp.open(downloadTemp, 'wx+', 0o600);
    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > maxBytes) {
        throw new CommandExecutionError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      await writeFullChunk(downloadHandle, buf);
      downloadedBytes = buf.length;
    } else {
      const reader = response.body.getReader();
      try {
        for (;;) {
          throwIfAborted(downloadSignal);
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloadedBytes += value.byteLength;
          if (downloadedBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new CommandExecutionError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
          }
          await writeFullChunk(downloadHandle, value);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }

    if (downloadedBytes < 2) {
      throw new CommandExecutionError(`${label} is not an XLSX file`);
    }
    const magic = await fileHandleReader(downloadHandle, downloadedBytes).readSlice(0, Math.min(downloadedBytes, 4096));
    if (magic[0] !== 0x50 || magic[1] !== 0x4b) {
      if (downloadedBytes <= 4096) checkAuthJsonPayload(magic, host, label, [authToken]);
      throw new CommandExecutionError(`${label} is not an XLSX file`);
    }

    if (!validateZipStructure) {
      await downloadHandle.close();
      downloadHandle = null;
      await commitTempFileNoOverwrite(downloadTemp, outputPath);
      committed = true;
      return { outputPath, bytes: downloadedBytes };
    }

    const inspection = await inspectZipArchive(fileHandleReader(downloadHandle, downloadedBytes), label);
    if (inspection.kind === 'xlsx') {
      await downloadHandle.close();
      downloadHandle = null;
      await commitTempFileNoOverwrite(downloadTemp, outputPath);
      committed = true;
      return { outputPath, bytes: downloadedBytes };
    }

    const extractedBytes = await extractSingleXlsxFromFile(
      downloadTemp,
      downloadHandle,
      downloadedBytes,
      inspection.entry,
      extractTemp,
      label,
      maxBytes,
      downloadSignal,
    );
    await downloadHandle.close();
    downloadHandle = null;
    await fsp.unlink(downloadTemp).catch(() => {});
    await commitTempFileNoOverwrite(extractTemp, outputPath);
    committed = true;
    return { outputPath, bytes: extractedBytes };
  } finally {
    if (downloadHandle) {
      await downloadHandle.close().catch(() => {});
    }
    if (!committed) {
      await fsp.unlink(downloadTemp).catch(() => {});
      await fsp.unlink(extractTemp).catch(() => {});
    }
  }
}

export async function fetchDownloadCenterTasks(
  authToken: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<DownloadCenterTaskRow[]> {
  const { data } = await erpClient.requestJson(erpIndexUrl(DOWNLOAD_CENTER_ROUTE, { page: 1, pageSize: 100 }), {
    headers: { token: authToken },
    label: 'ERP 下载中心',
    timeoutMs,
    signal,
  });
  if (!Array.isArray(data?.list)) {
    throw new CommandExecutionError('ERP 下载中心未返回任务列表');
  }
  return data.list as DownloadCenterTaskRow[];
}

export function findReusableActiveTask(
  rows: DownloadCenterTaskRow[],
  matchesTask: (row: DownloadCenterTaskRow) => boolean,
  label: string,
): DownloadCenterTaskRow | undefined {
  const matches = rows.filter((row) => {
    if (!row || !row.id) return false;
    const status = String(row.status ?? '');
    if (status !== '1' && status !== '2') return false;
    return matchesTask(row);
  });
  if (matches.length > 1) {
    throw new CommandExecutionError(`${label}存在多个匹配的活动任务 (multiple matching active tasks)`);
  }
  return matches[0];
}

export async function runDownloadCenterExport({
  label,
  options,
  submit,
  matchesTask,
  maxBytes = MAX_EXPORT_DOWNLOAD_BYTES,
  requireAttachmentHeader = false,
  validateZipStructure = true,
}: RunDownloadCenterExportParams): Promise<ExportWorkbookResult> {
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_EXPORT_TIMEOUT_MS, 'timeoutMs');
  const pollIntervalMs = positiveInteger(options.pollIntervalMs, DEFAULT_EXPORT_POLL_INTERVAL_MS, 'pollIntervalMs');
  const outputPath = resolveExportOutputPath(options);
  if (outputPath) {
    await ensureOutputPathAvailable(outputPath);
  }

  if (options.pool) {
    return options.pool.runExport(
      async ({ beforeSubmit }) =>
        runDownloadCenterExport({
          label,
          options: { ...options, pool: undefined, token: undefined, beforeSubmit },
          submit,
          matchesTask,
          maxBytes,
          requireAttachmentHeader,
          validateZipStructure,
        }),
      { signal: options.signal },
    );
  }

  const effectiveSignal = combineAbortSignals(options.signal, erpClient.getErpSignal());
  throwIfAborted(effectiveSignal);

  const auth = await erpClient.resolveToken({ ...options, signal: effectiveSignal });
  throwIfAborted(effectiveSignal);

  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    throwIfAborted(effectiveSignal);
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new CommandExecutionError(`${label}等待超时`);
    }
    return Math.max(1, Math.min(120_000, left));
  };

  const reportProgress = async (
    stage: DownloadCenterExportProgress['stage'],
    task?: DownloadCenterTaskRow,
    reused = false,
  ): Promise<void> => {
    if (!options.onProgress) return;
    await options.onProgress({
      stage,
      taskId: task?.id !== undefined && task?.id !== null ? String(task.id) : '',
      status: String(task?.status ?? ''),
      ...(reused ? { reused: true } : {}),
    });
  };

  await reportProgress('submitting');
  const beforeRows = await fetchDownloadCenterTasks(auth, remaining(), effectiveSignal);
  const existingIds = new Set(beforeRows.map((row) => String(row.id)));

  await options.beforeSubmit?.();

  let reuseExisting = false;
  try {
    const submitted = await submit(auth, remaining(), effectiveSignal);
    const dataObj = submitted?.data && typeof submitted.data === 'object'
      ? (submitted.data as Record<string, unknown>)
      : null;
    const msgText = `${String(submitted?.msg ?? '')} ${String(dataObj?.msg ?? '')}`;
    if (isExistingTaskMessage(msgText)) {
      reuseExisting = true;
    }
  } catch (error: unknown) {
    if (error instanceof AuthRequiredError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (isExistingTaskMessage(message)) {
      reuseExisting = true;
    } else {
      throw error;
    }
  }

  let task: DownloadCenterTaskRow | undefined;
  let taskId: string | undefined;
  let reused = false;
  let lastReportedStatus: string | undefined;
  let reportedWaiting = false;

  if (reuseExisting) {
    const currentRows = await fetchDownloadCenterTasks(auth, remaining(), effectiveSignal);
    const activeMatch =
      findReusableActiveTask(currentRows, matchesTask, label)
      || findReusableActiveTask(beforeRows, matchesTask, label);
    if (!activeMatch || !activeMatch.id) {
      throw Object.assign(
        new CommandExecutionError(`${label}已存在下载任务，但下载中心未找到匹配的活动任务`),
        { code: 'EXPORT_BUSY' },
      );
    }
    taskId = String(activeMatch.id);
    reused = true;
    task = currentRows.find((row) => String(row.id) === taskId) || activeMatch;
  }

  let pendingInitialTaskCheck = reused;

  while (Date.now() < deadline) {
    throwIfAborted(effectiveSignal);
    if (pendingInitialTaskCheck && task) {
      pendingInitialTaskCheck = false;
      const status = String(task.status ?? '');
      if (status === '3') break;
      if (status === '4') {
        throw new CommandExecutionError(
          `${label}失败：${erpClient.redactSensitiveText(task.error_reason || task.id, [auth])}`,
        );
      }
      if (!reportedWaiting || lastReportedStatus !== status) {
        await reportProgress('waiting', task, reused);
        reportedWaiting = true;
        lastReportedStatus = status;
      }
      const wait = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (wait <= 0) break;
      await sleepWithSignal(wait, effectiveSignal);
    }

    const rows = await fetchDownloadCenterTasks(auth, remaining(), effectiveSignal);
    if (taskId) {
      task = rows.find((row) => String(row.id) === taskId);
      if (!task) {
        throw new CommandExecutionError(`${label}任务已从下载中心消失`);
      }
    } else {
      const matches = rows.filter((row) => Boolean(row.id) && !existingIds.has(String(row.id)) && matchesTask(row));
      if (matches.length > 1) {
        throw new CommandExecutionError(`${label}存在多个匹配的新任务 (multiple matching new tasks)`);
      }
      task = matches[0];
      if (task) taskId = String(task.id);
    }
    if (Date.now() >= deadline) {
      throw new CommandExecutionError(`${label}等待超时`);
    }
    if (task) {
      const status = String(task.status ?? '');
      if (status === '3') break;
      if (status === '4') {
        throw new CommandExecutionError(
          `${label}失败：${erpClient.redactSensitiveText(task.error_reason || task.id, [auth])}`,
        );
      }
      if (!reportedWaiting || lastReportedStatus !== status) {
        await reportProgress('waiting', task, reused);
        reportedWaiting = true;
        lastReportedStatus = status;
      }
    }
    const wait = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (wait <= 0) break;
    await sleepWithSignal(wait, effectiveSignal);
  }

  if (!task || String(task.status) !== '3') {
    throw new CommandExecutionError(`${label}等待超时`);
  }

  await reportProgress('downloading', task, reused);
  const downloaded = await downloadExportWorkbook({
    downloadUrl: erpIndexUrl(DOWNLOAD_FILE_ROUTE, { id: task.id }),
    authToken: auth,
    label,
    timeoutMs: remaining(),
    signal: effectiveSignal,
    outputPath,
    maxBytes,
    requireAttachmentHeader,
    validateZipStructure,
  });

  if (outputPath) {
    return {
      taskId: String(task.id),
      outputPath,
      output: outputPath,
      bytes: downloaded.bytes,
      ...(reused ? { reused: true } : {}),
    };
  }
  return {
    taskId: String(task.id),
    file: downloaded.file!,
    bytes: downloaded.bytes,
    ...(reused ? { reused: true } : {}),
  };
}
