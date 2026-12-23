import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { alive } from './mcp-job-store.ts';
import { normalizeParallelExports, normalizeSingleAccountDays } from './sales-account-pool.ts';
import { normalizeCacheConfig } from './sales-export-cache.ts';
import { normalizeDataConfig } from './sales-data-store.ts';
import type { PoolScopeConfig, RemoteRuntime, RemoteRuntimeOptions } from './mcp-remote-runtime.ts';

export const MAX_REQUEST_BYTES = 128 * 1024;
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_INFLIGHT = 32;
const RATE_CAPACITY = 120;
const RATE_PER_SECOND = 2;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_TYPES = new Map<string, string>([
  ['result.json', 'application/json'],
  ['pages.ndjson', 'application/x-ndjson'],
  ['export.csv', 'text/csv'],
  ['export.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
]);

export interface RemoteHttpConfig {
  publicUrl: string;
  allowOrderCreation: boolean;
  publicOrigin: string;
  publicHost: string;
  port: number;
  tokenFile: string;
  dataDir: string;
  sessionFiles?: string[];
  credentialFiles?: string[];
  maxParallelExports: number;
  singleAccountDays: number;
  salesCache: ReturnType<typeof normalizeCacheConfig>;
  salesData: ReturnType<typeof normalizeDataConfig>;
  poolScope?: PoolScopeConfig;
}

export interface ProcessLock {
  dataDir: string;
  release(): Promise<void>;
}

export interface HttpHandler {
  (request: Request): Promise<Response>;
  close(): Promise<void>;
}

export interface CreateHttpHandlerOptions {
  config?: Partial<RemoteHttpConfig>;
  token?: string;
  runtime?: RemoteRuntime;
  maxRequestBytes?: number;
  maxInflight?: number;
  rateCapacity?: number;
  ratePerSecond?: number;
}

export interface BunServeLike {
  serve(options: {
    hostname: string;
    port: number;
    fetch: (request: Request) => Response | Promise<Response>;
  }): { stop(closeActiveConnections?: boolean): void; port?: number };
}

export interface StartHttpServerOptions {
  env?: NodeJS.ProcessEnv;
  bun?: BunServeLike;
  runtimeFactory?: (options: RemoteRuntimeOptions) => RemoteRuntime | Promise<RemoteRuntime>;
}

export interface StartedHttpServer {
  server: ReturnType<BunServeLike['serve']>;
  runtime: RemoteRuntime;
  handler: HttpHandler;
  close(): Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function invalidConfiguration(): Error {
  return new Error('Invalid remote MCP configuration.');
}

export function validateConfig(value: unknown): RemoteHttpConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidConfiguration();
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    'publicUrl',
    'port',
    'tokenFile',
    'dataDir',
    'sessionFiles',
    'credentialFiles',
    'poolScope',
    'maxParallelExports',
    'singleAccountDays',
    'salesCache',
    'salesData',
    'allowOrderCreation',
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) throw invalidConfiguration();
  if (typeof record.publicUrl !== 'string' || record.publicUrl.length > 2048) throw invalidConfiguration();

  let publicUrl: URL;
  try {
    publicUrl = new URL(record.publicUrl);
  } catch {
    throw invalidConfiguration();
  }
  if (
    publicUrl.protocol !== 'https:'
    || publicUrl.username
    || publicUrl.password
    || publicUrl.pathname !== '/mcp'
    || publicUrl.search
    || publicUrl.hash
  ) {
    throw invalidConfiguration();
  }
  if (
    typeof record.port !== 'number'
    || !Number.isInteger(record.port)
    || record.port < 1
    || record.port > 65535
    || typeof record.tokenFile !== 'string'
    || !path.isAbsolute(record.tokenFile)
    || typeof record.dataDir !== 'string'
    || !path.isAbsolute(record.dataDir)
  ) {
    throw invalidConfiguration();
  }
  const accountKeys = (['sessionFiles', 'credentialFiles'] as const).filter((key) => record[key] !== undefined);
  if (accountKeys.length !== 1) throw invalidConfiguration();
  const accountKey = accountKeys[0];
  const files = record[accountKey];
  if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== 'string' || !path.isAbsolute(file))) {
    throw invalidConfiguration();
  }
  const accountFiles = (files as string[]).map((file) => path.resolve(file));
  if (new Set(accountFiles).size !== accountFiles.length) throw invalidConfiguration();
  let maxParallelExports: number;
  try {
    maxParallelExports = normalizeParallelExports(record.maxParallelExports as number | undefined);
  } catch {
    throw invalidConfiguration();
  }
  let singleAccountDays: number;
  let salesCache: ReturnType<typeof normalizeCacheConfig>;
  let salesData: ReturnType<typeof normalizeDataConfig>;
  try {
    singleAccountDays = normalizeSingleAccountDays(record.singleAccountDays as number | undefined);
    salesCache = normalizeCacheConfig(record.salesCache as Record<string, unknown> | undefined);
    salesData = normalizeDataConfig(record.salesData as Record<string, unknown> | undefined);
  } catch {
    throw invalidConfiguration();
  }

  if (record.allowOrderCreation !== undefined && typeof record.allowOrderCreation !== 'boolean') {
    throw invalidConfiguration();
  }

  let poolScope: PoolScopeConfig | undefined;
  if (Object.hasOwn(record, 'poolScope')) {
    const scope = record.poolScope as Record<string, unknown> | null | undefined;
    if (
      !scope
      || typeof scope !== 'object'
      || Array.isArray(scope)
      || Object.keys(scope).length !== 2
      || scope.auctionSite !== 'JY'
      || scope.productTypeCate !== '5'
    ) {
      throw invalidConfiguration();
    }
    poolScope = { auctionSite: 'JY', productTypeCate: '5' };
  }

  return {
    publicUrl: publicUrl.href,
    allowOrderCreation: (record.allowOrderCreation as boolean | undefined) ?? false,
    publicOrigin: publicUrl.origin,
    publicHost: publicUrl.host,
    port: record.port,
    tokenFile: path.resolve(record.tokenFile),
    dataDir: path.resolve(record.dataDir),
    [accountKey]: accountFiles,
    maxParallelExports,
    singleAccountDays,
    salesCache,
    salesData,
    ...(poolScope ? { poolScope } : {}),
  };
}

function readPrivateFile(filename: string, label: string, maxBytes: number): Buffer {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error(`Invalid ${label} file.`);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)) || stat.size > maxBytes) {
      throw new Error();
    }
    const data = fs.readFileSync(descriptor);
    if (data.length > maxBytes) throw new Error();
    return data;
  } catch {
    throw new Error(`Unable to read private ${label} file.`);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function loadConfig(filename: string | undefined = process.env.NEW_ERP_HTTP_CONFIG): RemoteHttpConfig {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw invalidConfiguration();
  let value: unknown;
  try {
    value = JSON.parse(readPrivateFile(filename, 'configuration', 64 * 1024).toString('utf8'));
  } catch {
    throw invalidConfiguration();
  }
  return validateConfig(value);
}

export function readToken(filename: string): string {
  const text = readPrivateFile(filename, 'token', 4096).toString('utf8');
  const token = text.replace(/\r?\n$/, '');
  if (!/^[\x21-\x7e]{32,1024}$/.test(token)) throw new Error('Invalid remote MCP token file.');
  return token;
}

async function ensurePrivateDirectory(directory: string): Promise<string> {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw invalidConfiguration();
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const entry = await fsp.lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw invalidConfiguration();
  const realPath = await fsp.realpath(directory);
  if (realPath === path.parse(realPath).root) throw invalidConfiguration();
  await fsp.chmod(realPath, 0o700);
  const stat = await fsp.lstat(realPath);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw invalidConfiguration();
  return realPath;
}

function currentBootId(): string | null {
  try {
    const value = process.platform === 'darwin'
      ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      : fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
    const id = value.trim().toLowerCase();
    if (UUID_PATTERN.test(id)) return id;
  } catch {
    /* Fall back to checking the PID alone. */
  }
  return null;
}

async function reclaimStaleLock(lockDir: string, bootId: string | null): Promise<boolean> {
  const stat = await fsp.lstat(lockDir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) return false;
  const entries = await fsp.readdir(lockDir);
  if (entries.length !== 1) return false;
  const [name] = entries;
  if (name !== 'owner.json' && !/^owner-[0-9a-f-]{36}\.json$/.test(name)) return false;
  const file = path.join(lockDir, name);
  if (!(await fsp.lstat(file)).isFile()) return false;
  const owner = JSON.parse(readPrivateFile(file, 'lock owner', 1024).toString('utf8')) as {
    pid?: unknown;
    lockId?: unknown;
    bootId?: unknown;
  };
  if (
    typeof owner.pid !== 'number'
    || !Number.isSafeInteger(owner.pid)
    || owner.pid < 1
    || owner.pid > 0x7fffffff
    || typeof owner.lockId !== 'string'
    || !UUID_PATTERN.test(owner.lockId)
    || (owner.bootId != null && (typeof owner.bootId !== 'string' || !UUID_PATTERN.test(owner.bootId)))
  ) {
    return false;
  }
  // Old releases wrote owner.json. New owners have unique paths so two
  // concurrent reapers cannot unlink the winner's newly published record.
  if (name !== 'owner.json' && name !== `owner-${owner.lockId}.json`) return false;
  const previousBoot = Boolean(bootId && owner.bootId && owner.bootId !== bootId);
  if (!previousBoot && alive(owner.pid)) return false;
  await fsp.unlink(file);
  await fsp.rmdir(lockDir);
  return true;
}

export async function acquireProcessLock(directory: string): Promise<ProcessLock> {
  const dataDir = await ensurePrivateDirectory(directory);
  const lockDir = path.join(dataDir, '.remote-mcp.lock');
  const lockId = crypto.randomUUID();
  const bootId = currentBootId();
  const name = `owner-${lockId}.json`;
  const ownerFile = path.join(lockDir, name);
  // mkdir also protects the interval before this or a legacy process writes
  // its owner record. An empty directory is not proof that its owner died.
  try {
    await fsp.mkdir(lockDir, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    const reclaimed = await reclaimStaleLock(lockDir, bootId).catch(() => false);
    if (!reclaimed) {
      throw new Error('Remote MCP process lock already exists; verify the previous process before removing it.');
    }
    await fsp.mkdir(lockDir, { mode: 0o700 });
  }
  try {
    await fsp.writeFile(ownerFile, JSON.stringify({ pid: process.pid, lockId, bootId }), { flag: 'wx', mode: 0o600 });
  } catch {
    await fsp.rmdir(lockDir).catch(() => {});
    throw new Error('Unable to establish the remote MCP process lock.');
  }
  let released = false;
  return {
    dataDir,
    async release() {
      if (released) return;
      released = true;
      try {
        const dirStat = await fsp.lstat(lockDir);
        if (!dirStat.isDirectory() || !(await fsp.lstat(ownerFile)).isFile()) return;
        const owner = JSON.parse(readPrivateFile(ownerFile, 'lock owner', 1024).toString('utf8')) as {
          pid?: unknown;
          lockId?: unknown;
        };
        if (owner.pid !== process.pid || owner.lockId !== lockId) return;
        await fsp.unlink(ownerFile);
        await fsp.rmdir(lockDir);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    },
  };
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function createRateLimiter({
  capacity = RATE_CAPACITY,
  perSecond = RATE_PER_SECOND,
  now = Date.now,
}: { capacity?: number; perSecond?: number; now?: () => number } = {}): () => boolean {
  let tokens = capacity;
  let updatedAt = now();
  return function takeToken(): boolean {
    const current = now();
    tokens = Math.min(capacity, tokens + (Math.max(0, current - updatedAt) * perSecond) / 1000);
    updatedAt = current;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

function secureHeaders(source: HeadersInit): Headers {
  const headers = new Headers(source);
  headers.set('cache-control', 'no-store, private');
  headers.set('pragma', 'no-cache');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  return headers;
}

function jsonResponse(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function responseWithHeaders(response: Response, body: BodyInit | null = response.body): Response {
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: secureHeaders(response.headers),
  });
}

function trackedResponse(response: Response, release: () => void): Response {
  if (!response.body) {
    release();
    return responseWithHeaders(response, null);
  }
  const reader = response.body.getReader();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    release();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          finish();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (error) {
        controller.error(error);
        finish();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
  return responseWithHeaders(response, body);
}

async function boundedRequest(request: Request, maxBytes: number): Promise<Request> {
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) {
    throw Object.assign(new Error(), { status: 400 });
  }
  if (length !== null && Number(length) > maxBytes) throw Object.assign(new Error(), { status: 413 });
  if (!request.body) return request;
  if (request.method === 'GET' || request.method === 'HEAD') {
    await request.body.cancel().catch(() => {});
    throw Object.assign(new Error(), { status: 400 });
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error(), { status: 413 });
      }
      chunks.push(Buffer.from(chunk.value));
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status) throw error;
    throw Object.assign(new Error(), { status: 400 });
  }
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  try {
    return new Request(request.url, {
      method: request.method,
      headers,
      body: Buffer.concat(chunks),
      signal: request.signal,
    });
  } catch {
    throw Object.assign(new Error(), { status: 400 });
  }
}

function isContained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function transformArtifactPaths<T>(value: T, publicUrl: string): T {
  const origin = new URL(publicUrl).origin;
  function visit(current: unknown, jobId: string | undefined, state: string | undefined): unknown {
    if (Array.isArray(current)) return current.map((item) => visit(item, jobId, state));
    if (!current || typeof current !== 'object') return current;
    const record = current as Record<string, unknown>;
    const nextJobId = typeof record.jobId === 'string' && UUID_PATTERN.test(record.jobId) ? record.jobId : jobId;
    const nextState = typeof record.state === 'string' ? record.state : state;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (key === 'artifact' && item && typeof item === 'object' && !Array.isArray(item)) {
        const artifact: Record<string, unknown> = { ...(item as Record<string, unknown>) };
        const filename = typeof artifact.path === 'string' ? path.basename(artifact.path) : '';
        delete artifact.path;
        if (nextState === 'succeeded' && artifact.complete === true && nextJobId && ARTIFACT_TYPES.has(filename)) {
          artifact.downloadUrl = new URL(`/artifacts/${nextJobId}`, origin).href;
        }
        output[key] = artifact;
      } else {
        output[key] = visit(item, nextJobId, nextState);
      }
    }
    return output;
  }
  return visit(value, undefined, undefined) as T;
}

async function artifactResponse(jobId: string, config: RemoteHttpConfig, runtime: RemoteRuntime): Promise<Response> {
  let handle: fsp.FileHandle | undefined;
  try {
    const session = await runtime.auth.requireSession();
    const status = await runtime.jobs.status(jobId, session);
    const artifact = status?.result?.artifact;
    if (status?.state !== 'succeeded' || artifact?.complete !== true || typeof artifact.path !== 'string') {
      return jsonResponse(404, { error: 'not_found' });
    }
    const filename = path.basename(artifact.path);
    const mediaType = ARTIFACT_TYPES.get(filename);
    if (!mediaType) return jsonResponse(404, { error: 'not_found' });

    const root = await fsp.realpath(config.dataDir);
    if (root !== config.dataDir) return jsonResponse(404, { error: 'not_found' });
    const jobsDir = path.join(root, '.mcp-jobs');
    const jobDir = path.join(jobsDir, jobId);
    const file = path.join(jobDir, filename);
    if (path.resolve(artifact.path) !== file) return jsonResponse(404, { error: 'not_found' });
    for (const directory of [root, jobsDir, jobDir]) {
      const stat = await fsp.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) {
        return jsonResponse(404, { error: 'not_found' });
      }
    }
    const realFile = await fsp.realpath(file);
    if (realFile !== file || !isContained(root, realFile)) return jsonResponse(404, { error: 'not_found' });
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    handle = await fsp.open(file, fs.constants.O_RDONLY | noFollow);
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > MAX_ARTIFACT_BYTES) {
      await handle.close();
      return jsonResponse(404, { error: 'not_found' });
    }
    const stream = Readable.toWeb(handle.createReadStream()) as unknown as BodyInit;
    handle = undefined;
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': mediaType,
        'content-disposition': `attachment; filename="${filename}"`,
        'content-length': String(stat.size),
      },
    });
  } catch {
    if (handle) await handle.close().catch(() => {});
    return jsonResponse(404, { error: 'not_found' });
  }
}

export async function createHttpHandler({
  config,
  token,
  runtime,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxInflight = MAX_INFLIGHT,
  rateCapacity = RATE_CAPACITY,
  ratePerSecond = RATE_PER_SECOND,
}: CreateHttpHandlerOptions = {}): Promise<HttpHandler> {
  const settings = validateConfig({
    publicUrl: config?.publicUrl,
    port: config?.port,
    tokenFile: config?.tokenFile,
    dataDir: config?.dataDir,
    sessionFiles: config?.sessionFiles,
    credentialFiles: config?.credentialFiles,
    allowOrderCreation: config?.allowOrderCreation,
    maxParallelExports: config?.maxParallelExports,
    ...(config?.poolScope ? { poolScope: config.poolScope } : {}),
  });
  if (
    typeof token !== 'string'
    || !/^[\x21-\x7e]{32,1024}$/.test(token)
    || !runtime?.auth
    || typeof runtime.auth.requireSession !== 'function'
    || !runtime?.jobs
    || typeof runtime.jobs.status !== 'function'
  ) {
    throw new TypeError('HTTP handler dependencies are invalid.');
  }
  const { createMcpHandler } = await import('@modelcontextprotocol/server');
  const { createServer } = await import('./mcp.ts');
  const mcp = createMcpHandler(
    () => createServer({
      auth: runtime.auth,
      jobs: runtime.jobs,
      remote: true,
      allowOrderCreation: settings.allowOrderCreation,
      transformOutput: (output) => transformArtifactPaths(output, settings.publicUrl),
    }),
    {
      responseMode: 'json',
      maxRequestBodySize: maxRequestBytes,
      maxSubscriptions: maxInflight,
      onerror: () => {},
    },
  );
  const expectedHash = sha256(token);
  const takeRateToken = createRateLimiter({ capacity: rateCapacity, perSecond: ratePerSecond });
  let inflight = 0;

  async function fetchHandler(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return responseWithHeaders(jsonResponse(400, { error: 'bad_request' }), null);
    }
    if (!takeRateToken()) return responseWithHeaders(jsonResponse(429, { error: 'rate_limited' }), null);
    const hostHeader = request.headers.get('host');
    if (
      !hostHeader
      || hostHeader.toLowerCase() !== settings.publicHost.toLowerCase()
      || url.host.toLowerCase() !== settings.publicHost.toLowerCase()
    ) {
      return responseWithHeaders(jsonResponse(421, { error: 'misdirected_request' }), null);
    }
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== settings.publicOrigin) {
      return responseWithHeaders(jsonResponse(403, { error: 'forbidden' }), null);
    }
    if ([...url.searchParams.keys()].some((key) => /(token|authorization|bearer)/i.test(key))) {
      return responseWithHeaders(jsonResponse(400, { error: 'query_auth_not_allowed' }), null);
    }

    const isHealth = url.pathname === '/healthz' && request.method === 'GET';
    if (!isHealth) {
      const match = /^Bearer ([^\s]{1,1024})$/i.exec(request.headers.get('authorization') || '');
      const candidateHash = sha256(match ? match[1] : '');
      const valid = crypto.timingSafeEqual(expectedHash, candidateHash) && Boolean(match);
      if (!valid) return responseWithHeaders(jsonResponse(401, { error: 'unauthorized' }), null);
    }

    if (inflight >= maxInflight) return responseWithHeaders(jsonResponse(503, { error: 'busy' }), null);
    inflight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inflight -= 1;
    };
    try {
      if (isHealth) return trackedResponse(jsonResponse(200, { ok: true }), release);
      if (url.pathname === '/healthz') return trackedResponse(jsonResponse(405, { error: 'method_not_allowed' }), release);
      if (url.pathname.startsWith('/artifacts/')) {
        if (request.method !== 'GET') return trackedResponse(jsonResponse(405, { error: 'method_not_allowed' }), release);
        const match = /^\/artifacts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
        if (!match) return trackedResponse(jsonResponse(404, { error: 'not_found' }), release);
        return trackedResponse(await artifactResponse(match[1], settings, runtime!), release);
      }
      if (url.pathname !== '/mcp') return trackedResponse(jsonResponse(404, { error: 'not_found' }), release);
      const bounded = await boundedRequest(request, maxRequestBytes);
      return trackedResponse(await mcp.fetch(bounded), release);
    } catch (error: unknown) {
      release();
      const errStatus = error && typeof error === 'object' && 'status' in error
        ? (error as { status?: unknown }).status
        : undefined;
      const status = errStatus === 400 || errStatus === 413 ? errStatus : 500;
      return responseWithHeaders(
        jsonResponse(status, { error: status === 413 ? 'request_too_large' : 'request_failed' }),
        null,
      );
    }
  }

  return Object.assign(fetchHandler, {
    close: () => mcp.close(),
  });
}

export async function startHttpServer({
  env = process.env,
  bun = globalThis.Bun as unknown as BunServeLike | undefined,
  runtimeFactory,
}: StartHttpServerOptions = {}): Promise<StartedHttpServer> {
  if (!bun || typeof bun.serve !== 'function') throw new Error('Bun runtime is required.');
  const config = loadConfig(env.NEW_ERP_HTTP_CONFIG);
  const token = readToken(config.tokenFile);
  const lock = await acquireProcessLock(config.dataDir);
  config.dataDir = lock.dataDir;
  let runtime: RemoteRuntime | undefined;
  let handler: HttpHandler | undefined;
  let server: ReturnType<BunServeLike['serve']> | undefined;
  try {
    const createRuntime = runtimeFactory || (await import('./mcp-remote-runtime.ts')).createRemoteRuntime;
    runtime = await createRuntime({
      rootDir: lock.dataDir,
      sessionFiles: config.sessionFiles,
      credentialFiles: config.credentialFiles,
      maxParallelExports: config.maxParallelExports,
      singleAccountDays: config.singleAccountDays,
      salesCache: config.salesCache,
      salesData: config.salesData,
      poolScope: config.poolScope,
    });
    handler = await createHttpHandler({ config, token, runtime });
    server = bun.serve({
      hostname: '127.0.0.1',
      port: config.port,
      fetch: handler,
    });
  } catch {
    try { await handler?.close(); } catch {}
    try { await runtime?.close?.(); } catch {}
    await lock.release().catch(() => {});
    throw new Error('Remote MCP server startup failed; check its private configuration and runtime.');
  }
  const activeServer = server;
  const activeRuntime = runtime;
  const activeHandler = handler;
  let closing: Promise<void> | undefined;
  return {
    server: activeServer,
    runtime: activeRuntime,
    handler: activeHandler,
    close() {
      if (closing) return closing;
      closing = (async () => {
        try {
          activeServer.stop(true);
        } finally {
          try {
            await activeHandler.close();
          } finally {
            try {
              await activeRuntime.close();
            } finally {
              await lock.release();
            }
          }
        }
      })();
      return closing;
    },
  };
}

export async function main(): Promise<void> {
  let service: StartedHttpServer;
  try {
    service = await startHttpServer();
  } catch {
    process.stderr.write('Remote MCP server failed to start; verify its private configuration and runtime.\n');
    process.exitCode = 1;
    return;
  }
  let stopping = false;
  const stop = async (signal: 'SIGINT' | 'SIGTERM') => {
    if (stopping) return;
    stopping = true;
    try {
      await service.close();
      process.exit(signal === 'SIGINT' ? 130 : 143);
    } catch {
      process.exit(1);
    }
  };
  process.once('SIGINT', () => { void stop('SIGINT'); });
  process.once('SIGTERM', () => { void stop('SIGTERM'); });
}
