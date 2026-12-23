import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export interface CodedError extends Error {
  code: string;
}

export interface SessionOwnerInput {
  baseUrl?: string;
  userId?: string | number | null;
  username?: string;
}

export interface JobErrorRecord {
  code: string;
  message: string;
}

export interface JobArtifactRecord {
  path: string;
  mediaType: string;
  bytes: number;
  complete: boolean;
  pageCount?: number;
  rowCount?: number;
  downloadUrl?: string;
  [key: string]: unknown;
}

export interface JobResultRecord {
  data?: unknown;
  artifact?: JobArtifactRecord;
  preview?: Record<string, unknown>[];
  rowCount?: number;
  pageCount?: number;
  page?: number;
  pageSize?: number;
  totalCount?: number;
  fetchedCount?: number;
  complete?: boolean;
  taskId?: string;
  boxes?: number;
  encoding?: string;
  [key: string]: unknown;
}

export interface JobRecord {
  jobId: string;
  operation: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  owner: string;
  params?: Record<string, unknown>;
  fingerprint: string;
  process?: { pid: number; instance: string };
  progress?: Record<string, unknown>;
  checkpoint?: { taskId: string };
  result?: JobResultRecord;
  error?: JobErrorRecord;
}

export interface JobStore {
  root: string;
  jobsDir: string;
  init(): Promise<void>;
  jobDir(id: string): string;
  read(id: string): Promise<JobRecord>;
  write(record: JobRecord): Promise<void>;
  privateDir(dir: string): Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

export function digest(value: string | NodeJS.ArrayBufferView): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function failure(code: string, message: string): CodedError {
  return Object.assign(new Error(message), { code });
}

export function ownerOf(session: SessionOwnerInput | null | undefined): string {
  if (!session?.baseUrl || (session.userId == null && !session.username)) {
    throw failure('AUTH_REQUIRED', 'A personal ERP session is required.');
  }
  const url = new URL(session.baseUrl);
  url.hash = '';
  url.search = '';
  if (url.username || url.password) throw failure('AUTH_REQUIRED', 'A personal ERP session is required.');
  return digest(
    canonical([
      url.toString().replace(/\/+$/, ''),
      session.userId != null ? ['id', String(session.userId)] : ['name', session.username],
    ]),
  );
}

export function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

export function createStore(rootDir?: string): JobStore {
  const root = path.resolve(rootDir || process.env.NEW_ERP_EXPORT_DIR || path.join(os.homedir(), 'Downloads', 'new-erp'));
  const jobsDir = path.join(root, '.mcp-jobs');

  async function privateDir(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
  }

  async function init(): Promise<void> {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await privateDir(jobsDir);
    await privateDir(path.join(jobsDir, 'requests'));
    await privateDir(path.join(jobsDir, 'exports'));
  }

  function jobDir(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw failure('NOT_FOUND', 'Job not found.');
    return path.join(jobsDir, id);
  }

  async function read(id: string): Promise<JobRecord> {
    try {
      return JSON.parse(await fs.readFile(path.join(jobDir(id), 'job.json'), 'utf8')) as JobRecord;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw failure('NOT_FOUND', 'Job not found.');
      throw error;
    }
  }

  async function write(record: JobRecord): Promise<void> {
    const dir = jobDir(record.jobId);
    const temp = path.join(dir, `${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, path.join(dir, 'job.json'));
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  return { root, jobsDir, init, jobDir, read, write, privateDir };
}
