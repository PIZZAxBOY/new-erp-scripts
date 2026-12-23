import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'bun:test';
import { readSession } from '../src/local-session.ts';
import {
  acquireProcessLock,
  createHttpHandler,
  loadConfig,
  readToken,
  startHttpServer,
  validateConfig,
  type BunServeLike,
  type CreateHttpHandlerOptions,
  type HttpHandler,
} from '../src/mcp-http.ts';
import type { RemoteRuntime, RemoteRuntimeOptions } from '../src/mcp-remote-runtime.ts';
import type { JobReceipt, JobSession, JobsManager } from '../src/mcp-jobs.ts';
import type { JobArtifactRecord, JobErrorRecord } from '../src/mcp-job-store.ts';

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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token-for-in-process-http-mcp-only-0001';
const PUBLIC_URL = 'https://mcp.example.invalid/mcp';
const PUBLIC_ORIGIN = 'https://mcp.example.invalid';
const PUBLIC_HOST = 'mcp.example.invalid';
const FIRST_JOB = '00000000-0000-4000-8000-000000000001';
const SECOND_JOB = '00000000-0000-4000-8000-000000000002';
const UNKNOWN_JOB = '00000000-0000-4000-8000-000000000099';
const session: JobSession = {
  baseUrl: 'https://erp.example.invalid',
  username: 'test-owner',
  token: 'synthetic-session-token',
  userId: 12,
};

function configFor(dataDir: string, rootDir = dataDir) {
  return {
    publicUrl: PUBLIC_URL,
    port: 8443,
    tokenFile: path.join(rootDir, 'token'),
    dataDir,
    sessionFiles: [path.join(rootDir, 'session.json')],
  };
}

function toolPayload(result: { content?: unknown }): Record<string, unknown> {
  const items = result.content as Array<{ type: string; text?: string }> | undefined;
  const text = items?.find((item) => item.type === 'text')?.text;
  assert.equal(typeof text, 'string');
  return JSON.parse(text!) as Record<string, unknown>;
}

interface MakeRequestOptions {
  method?: string;
  token?: string | null;
  origin?: string | null;
  host?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  duplex?: 'half';
}

function makeRequest(
  pathname: string,
  {
    method = 'GET',
    token = TOKEN,
    origin = PUBLIC_ORIGIN,
    host = PUBLIC_HOST,
    headers = {},
    body,
    duplex,
  }: MakeRequestOptions = {},
): Request {
  const requestHeaders = new Headers({ host, ...headers });
  if (token !== null) requestHeaders.set('authorization', `Bearer ${token}`);
  if (origin !== null) requestHeaders.set('origin', origin);
  if (body !== undefined && method === 'POST' && !requestHeaders.has('content-type')) {
    requestHeaders.set('content-type', 'application/json');
  }
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers: requestHeaders,
    ...(body === undefined ? {} : { body }),
    ...(duplex ? { duplex } : {}),
  };
  return new Request(`${PUBLIC_ORIGIN}${pathname}`, init);
}

interface MockRecord {
  jobId: string;
  operation: string;
  requestId?: string;
  params?: Record<string, unknown>;
  state: JobReceipt['state'];
  result?: { data?: unknown; artifact?: JobArtifactRecord };
  error?: JobErrorRecord;
}

async function createHarness(after: (cb: Cleanup) => void, options: Partial<CreateHttpHandlerOptions> = {}) {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-http-')));
  const dataDir = path.join(rootDir, 'data');
  await fs.mkdir(dataDir, { mode: 0o700 });
  const config = configFor(dataDir, rootDir);
  const records = new Map<string, MockRecord>();
  const calls = {
    starts: 0,
    statuses: [] as Array<{ jobId: string; owner: JobSession }>,
    lists: 0,
    authClose: 0,
    jobsClose: 0,
    login: 0,
    logout: 0,
  };
  let nextJob = 0;
  const auth = {
    requireSession() { return session; },
    status() { return { state: 'authenticated' as const, loggedIn: true, accounts: 1 }; },
    get login() { calls.login += 1; return async () => ({ ok: true }); },
    get logout() { calls.logout += 1; return async () => ({ ok: true }); },
    async close() { calls.authClose += 1; },
  };
  const now = '2026-01-01T00:00:00Z';
  const jobs: JobsManager = {
    async start(operation, params, owner, opts = {}) {
      calls.starts += 1;
      assert.equal(owner, session);
      const jobId = `00000000-0000-4000-8000-${String(++nextJob).padStart(12, '0')}`;
      const record: MockRecord = { jobId, operation, requestId: opts.requestId, params, state: 'running' };
      records.set(jobId, record);
      return structuredClone({ ...record, createdAt: now, updatedAt: now }) as JobReceipt;
    },
    async status(jobId, owner) {
      calls.statuses.push({ jobId, owner });
      const record = records.get(jobId);
      if (!record) throw Object.assign(new Error('Job not found'), { code: 'NOT_FOUND' });
      if (record.state === 'running') {
        record.state = 'succeeded';
        record.result = { data: { complete: true } };
      }
      return structuredClone({ ...record, createdAt: now, updatedAt: now }) as JobReceipt;
    },
    async list(owner) {
      calls.lists += 1;
      assert.equal(owner, session);
      return {
        jobs: [...records.values()].map(({ result, ...summary }) => ({
          ...summary,
          createdAt: now,
          updatedAt: now,
          hasResult: Boolean(result),
          ...(result?.artifact ? { artifact: result.artifact } : {}),
        })),
      };
    },
    async resume(jobId) { return { jobId, operation: 'packing_detail_export', state: 'running', createdAt: now, updatedAt: now }; },
    async cancel(jobId) { return { jobId, operation: 'product_detail', state: 'cancelled', createdAt: now, updatedAt: now }; },
    async readResult() { throw new Error('not implemented'); },
    async summarizeSales() { throw new Error('not implemented'); },
    async close() { calls.jobsClose += 1; },
  };
  const runtime: RemoteRuntime = { auth, jobs, async close() { await auth.close(); await jobs.close(); } };
  const handler = await createHttpHandler({
    config,
    token: TOKEN,
    runtime,
    ...options,
  });
  after(async () => {
    await handler.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  return { config, rootDir, dataDir, records, calls, runtime, handler };
}

async function connectClient(after: (cb: Cleanup) => void, harness: { handler: HttpHandler }) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  let requestCount = 0;
  const transport = new StreamableHTTPClientTransport(new URL(PUBLIC_URL), {
    authProvider: { token: async () => TOKEN } as never,
    requestInit: { headers: { Origin: PUBLIC_ORIGIN } },
    fetch: async (input, init) => {
      requestCount += 1;
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', PUBLIC_HOST);
      return harness.handler(new Request(request, { headers }));
    },
  });
  const client = new Client({ name: 'remote-mcp-http-test', version: '1.0.0' });
  await client.connect(transport);
  after(async () => { await client.close(); });
  return { client, get requestCount() { return requestCount; } };
}

test('HTTP MCP handshake, discovery, remote auth restrictions, and jobs share runtime across requests', () => withCleanup(async (after) => {
  const harness = await createHarness(after);
  const connection = await connectClient(after, harness);
  const { client } = connection;
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), ['erp_discover', 'erp_execute']);
  const instructions = client.getInstructions();
  assert.ok(instructions);
  assert.match(instructions, /服务管理员/);

  const discovered = toolPayload(await client.callTool({ name: 'erp_discover', arguments: { query: 'auth' } }));
  const names = (discovered.operations as Array<{ name: string }>).map((operation) => operation.name);
  assert.ok(names.includes('auth.status'));
  assert.equal(names.includes('auth.login'), false);
  assert.equal(names.includes('auth.logout'), false);
  const business = toolPayload(await client.callTool({
    name: 'erp_discover',
    arguments: { operation: 'product_detail' },
  }));
  const requirements = (business.requirements as string[]).join(' ');
  assert.match(requirements, /service administrator/);
  assert.doesNotMatch(requirements, /saved personal ERP login/);
  assert.equal(harness.calls.login, 0);
  assert.equal(harness.calls.logout, 0);

  for (const operation of ['auth.login', 'auth.logout']) {
    const denied = await client.callTool({
      name: 'erp_execute',
      arguments: { operation, params: {} },
    });
    assert.equal(denied.isError, true);
    assert.equal((toolPayload(denied).error as { code: string }).code, 'REMOTE_AUTH_MANAGEMENT_DISABLED');
    const text = (denied.content as Array<{ text: string }>)[0].text;
    assert.doesNotMatch(text, /password|auth\.login|auth\.logout/);
  }

  const start = await client.callTool({
    name: 'erp_execute',
    arguments: { operation: 'product_detail', params: { asin: 'B012345678' }, requestId: 'http-job-1' },
  });
  const started = toolPayload(start);
  assert.equal(started.state, 'running');
  assert.equal(harness.calls.starts, 1);
  const afterStart = connection.requestCount;
  const polled = await client.callTool({
    name: 'erp_execute',
    arguments: { operation: 'jobs.status', params: { jobId: started.jobId } },
  });
  assert.equal(toolPayload(polled).state, 'succeeded');
  assert.ok(connection.requestCount > afterStart, 'job polling uses a separate HTTP request');
  assert.equal(harness.calls.statuses.at(-1)?.owner, session);
  assert.equal(harness.calls.authClose, 0);
  assert.equal(harness.calls.jobsClose, 0);

  await client.close();
  await harness.handler.close();
  assert.equal(harness.calls.authClose, 0);
  assert.equal(harness.calls.jobsClose, 0);
  await harness.runtime.close();
  assert.equal(harness.calls.authClose, 1);
  assert.equal(harness.calls.jobsClose, 1);
}));

test('HTTP perimeter enforces Host, Origin, Bearer, query, body, rate and minimal health access', () => withCleanup(async (after) => {
  const harness = await createHarness(after, { maxRequestBytes: 64 });
  const health = await harness.handler(makeRequest('/healthz', { method: 'GET', token: null }));
  assert.deepEqual(await health.json(), { ok: true });
  assert.match(health.headers.get('cache-control') || '', /no-store/);
  assert.equal(health.headers.get('access-control-allow-origin'), null);

  assert.equal((await harness.handler(makeRequest('/mcp', { method: 'POST', token: null, body: '{}' }))).status, 401);
  assert.equal((await harness.handler(makeRequest('/mcp', { method: 'POST', token: 'incorrect-token-for-this-test', body: '{}' }))).status, 401);
  assert.equal((await harness.handler(makeRequest('/mcp', {
    method: 'POST',
    host: 'attacker.example.invalid',
    headers: { 'x-forwarded-host': PUBLIC_HOST },
    body: '{}',
  }))).status, 421);
  assert.equal((await harness.handler(makeRequest('/mcp', { method: 'POST', origin: 'https://other.example.invalid', body: '{}' }))).status, 403);
  assert.equal((await harness.handler(makeRequest('/mcp?token=leaked', { method: 'POST', body: '{}' }))).status, 400);

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(64));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  const oversized = makeRequest('/mcp', { method: 'POST', body, duplex: 'half' });
  assert.equal((await harness.handler(oversized)).status, 413);
  assert.equal(harness.calls.starts, 0);
  assert.equal(harness.calls.statuses.length, 0);
}));

test('HTTP request concurrency and coarse rate limits are bounded', () => withCleanup(async (after) => {
  const inflight = await createHarness(after, { maxInflight: 1, rateCapacity: 10, ratePerSecond: 0 });
  const first = await inflight.handler(makeRequest('/healthz', { token: null }));
  assert.equal(first.status, 200);
  assert.equal((await inflight.handler(makeRequest('/healthz', { token: null }))).status, 503);
  await first.text();
  assert.equal((await inflight.handler(makeRequest('/healthz', { token: null }))).status, 200);

  const rate = await createHarness(after, { rateCapacity: 1, ratePerSecond: 0 });
  assert.equal((await rate.handler(makeRequest('/healthz', { token: null }))).status, 200);
  assert.equal((await rate.handler(makeRequest('/healthz', { token: null }))).status, 429);
}));

test('artifact paths are removed from MCP results and owned complete files download safely', () => withCleanup(async (after) => {
  const harness = await createHarness(after);
  const artifactFile = path.join(harness.dataDir, '.mcp-jobs', FIRST_JOB, 'result.json');
  await fs.mkdir(path.dirname(artifactFile), { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(harness.dataDir, '.mcp-jobs'), 0o700);
  await fs.chmod(path.dirname(artifactFile), 0o700);
  await fs.writeFile(artifactFile, '{"fixture":true}', { mode: 0o600 });
  const artifact: JobArtifactRecord = { path: artifactFile, mediaType: 'application/json', bytes: 16, complete: true };
  harness.records.set(FIRST_JOB, {
    jobId: FIRST_JOB,
    operation: 'product_detail',
    state: 'succeeded',
    result: { artifact },
  });
  harness.records.set(SECOND_JOB, {
    jobId: SECOND_JOB,
    operation: 'product_detail',
    state: 'succeeded',
    result: { artifact: { ...artifact, path: path.join(harness.dataDir, '.mcp-jobs', SECOND_JOB, '..', '..', 'escape', 'result.json') } },
  });
  const incompleteId = '00000000-0000-4000-8000-000000000003';
  harness.records.set(incompleteId, {
    jobId: incompleteId,
    operation: 'product_detail',
    state: 'succeeded',
    result: { artifact: { ...artifact, complete: false } },
  });
  const failedId = '00000000-0000-4000-8000-000000000004';
  harness.records.set(failedId, {
    jobId: failedId,
    operation: 'product_detail',
    state: 'failed',
    error: { code: 'REMOTE_FAILURE', message: 'https://erp.example.invalid/private/path' },
  });

  const { client } = await connectClient(after, harness);
  const status = toolPayload(await client.callTool({
    name: 'erp_execute',
    arguments: { operation: 'jobs.status', params: { jobId: FIRST_JOB } },
  }));
  const statusArtifact = (status.result as { artifact: Record<string, unknown> }).artifact;
  assert.equal(statusArtifact.path, undefined);
  assert.equal(statusArtifact.downloadUrl, `${PUBLIC_ORIGIN}/artifacts/${FIRST_JOB}`);
  const list = toolPayload(await client.callTool({
    name: 'erp_execute',
    arguments: { operation: 'jobs.list', params: { limit: 10 } },
  }));
  const listed = (list.jobs as Array<{ jobId: string; artifact?: Record<string, unknown> }>).find((job) => job.jobId === FIRST_JOB);
  assert.ok(listed?.artifact);
  assert.equal(listed.artifact.path, undefined);
  assert.equal(listed.artifact.downloadUrl, `${PUBLIC_ORIGIN}/artifacts/${FIRST_JOB}`);
  assert.doesNotMatch(JSON.stringify(list), /erp\.example\.invalid|\/private\/path/);
  const failed = await client.callTool({
    name: 'erp_execute',
    arguments: { operation: 'jobs.status', params: { jobId: failedId } },
  });
  assert.equal(failed.isError, true);
  assert.doesNotMatch((failed.content as Array<{ text: string }>)[0].text, /erp\.example\.invalid|\/private\/path/);

  const download = await harness.handler(makeRequest(`/artifacts/${FIRST_JOB}`));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/json');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.match(download.headers.get('content-disposition') || '', /attachment/);
  assert.equal(await download.text(), '{"fixture":true}');
  assert.equal((await harness.handler(makeRequest(`/artifacts/${UNKNOWN_JOB}`))).status, 404);
  assert.equal((await harness.handler(makeRequest(`/artifacts/${SECOND_JOB}`))).status, 404);
  assert.equal((await harness.handler(makeRequest(`/artifacts/${incompleteId}`))).status, 404);
  const statusCount = harness.calls.statuses.length;
  assert.equal((await harness.handler(makeRequest(`/artifacts/${FIRST_JOB}`, { token: null }))).status, 401);
  assert.equal(harness.calls.statuses.length, statusCount, 'missing bearer auth is rejected before job ownership lookup');
}));

async function lockFixture(after: (cb: Cleanup) => void) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-lock-')));
  after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return { dataDir, lockDir: path.join(dataDir, '.remote-mcp.lock') };
}

test('remote MCP recovers after abrupt exit and admits only one concurrent restart', () => withCleanup(async (after) => {
  const { dataDir } = await lockFixture(after);
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
        const { acquireProcessLock } = await import('./src/mcp-http.ts');
        await acquireProcessLock(process.argv[1]);
        process.kill(process.pid, 'SIGKILL');
      `,
      dataDir,
    ],
    { cwd: repoRoot, timeout: 10000 },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => acquireProcessLock(dataDir)));
  const winners = attempts.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireProcessLock>>> => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
  await winners[0].value.release();
  assert.deepEqual(await fs.readdir(dataDir), []);
}));

test('remote MCP recovers a previous boot even when the PID was reused', () => withCleanup(async (after) => {
  const { dataDir, lockDir } = await lockFixture(after);
  const original = await acquireProcessLock(dataDir);
  const [name] = await fs.readdir(lockDir);
  const file = path.join(lockDir, name);
  const owner = JSON.parse(await fs.readFile(file, 'utf8')) as { bootId?: string; [key: string]: unknown };
  assert.ok(owner.bootId);
  await fs.writeFile(file, JSON.stringify({ ...owner, bootId: randomUUID() }));
  const next = await acquireProcessLock(dataDir);
  await original.release();
  await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
  await next.release();
}));

test('remote MCP preserves live, malformed and symlinked owners and reclaims dead legacy locks', () => withCleanup(async (after) => {
  const { dataDir, lockDir } = await lockFixture(after);
  await fs.mkdir(lockDir, { mode: 0o700 });
  const file = path.join(lockDir, 'owner.json');
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(pid);
  const dead = JSON.stringify({ pid, lockId: randomUUID() });
  // An older process may still be between mkdir and the exclusive owner.json write.
  await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
  assert.deepEqual(await fs.readdir(lockDir), []);
  for (const text of [
    '{',
    '{}',
    JSON.stringify({ pid, lockId: 'invalid' }),
    JSON.stringify({ pid: process.pid, lockId: randomUUID() }),
  ]) {
    await fs.writeFile(file, text, { mode: 0o600 });
    await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
    assert.equal(await fs.readFile(file, 'utf8'), text);
  }
  await fs.unlink(file);
  await fs.writeFile(path.join(dataDir, 'other'), dead, { mode: 0o600 });
  await fs.symlink('../other', file);
  await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
  assert.equal(await fs.readlink(file), '../other');
  await fs.unlink(file);
  await fs.writeFile(file, dead, { mode: 0o600 });
  await fs.writeFile(path.join(lockDir, 'unexpected'), '');
  await assert.rejects(acquireProcessLock(dataDir), /process lock already exists/);
  assert.equal(await fs.readFile(file, 'utf8'), dead);
  await fs.unlink(path.join(lockDir, 'unexpected'));
  await (await acquireProcessLock(dataDir)).release();
}));

test('private configuration, sessions, process lock, and Bun loopback binding are enforced', () => withCleanup(async (after) => {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-config-')));
  after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const dataDir = path.join(rootDir, 'data');
  const configFile = path.join(rootDir, 'config.json');
  const tokenFile = path.join(rootDir, 'token');
  const sessionFile = path.join(rootDir, 'session.json');
  const config = { ...configFor(dataDir, rootDir), tokenFile, maxParallelExports: 4 };
  await fs.writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  await fs.writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  await fs.writeFile(sessionFile, JSON.stringify({ version: 1, ...session, userId: 12, expireTime: null }), { mode: 0o600 });
  assert.equal(readToken(tokenFile), TOKEN);
  assert.equal(readSession(sessionFile)?.username, session.username);
  assert.equal(loadConfig(configFile).publicUrl, PUBLIC_URL);
  assert.throws(() => validateConfig({ ...config, publicUrl: 'http://mcp.example.invalid/mcp' }));
  assert.throws(() => validateConfig({ ...config, publicUrl: 'https://user@mcp.example.invalid/mcp' }));
  assert.throws(() => validateConfig({ ...config, publicUrl: `${PUBLIC_URL}?token=secret` }));
  assert.throws(() => validateConfig({ ...config, sessionFiles: [sessionFile, sessionFile] }));
  assert.equal(validateConfig({ ...config, maxParallelExports: undefined }).maxParallelExports, 3);
  assert.equal(
    validateConfig({
      ...config,
      sessionFiles: Array.from({ length: 40 }, (_, i) => path.join(rootDir, `${i}.json`)),
      maxParallelExports: 32,
    }).maxParallelExports,
    32,
  );
  for (const value of [0, -1, 33, 1.5, '4', null]) assert.throws(() => validateConfig({ ...config, maxParallelExports: value }));
  assert.throws(() => validateConfig({ ...config, poolScope: { auctionSite: 'OTHER', productTypeCate: '5' } }));

  const lock = await acquireProcessLock(dataDir);
  await assert.rejects(() => acquireProcessLock(dataDir), /process lock already exists/);
  await lock.release();
  const nextLock = await acquireProcessLock(dataDir);
  await nextLock.release();

  let serveOptions: Parameters<BunServeLike['serve']>[0] | undefined;
  let runtimeOptions: RemoteRuntimeOptions | undefined;
  let runtimeClosed = 0;
  const service = await startHttpServer({
    env: { NEW_ERP_HTTP_CONFIG: configFile },
    bun: {
      serve(options) {
        serveOptions = options;
        return { stop() {} };
      },
    },
    runtimeFactory: async (options) => {
      runtimeOptions = options;
      return {
        auth: {
          requireSession: () => session,
          status: () => ({ state: 'authenticated', loggedIn: true, accounts: 1 }),
          async close() { runtimeClosed += 1; },
        },
        jobs: {
          start: async () => { throw new Error('unused'); },
          status: async () => { throw new Error('unused'); },
          list: async () => ({ jobs: [] }),
          resume: async () => { throw new Error('unused'); },
          cancel: async () => { throw new Error('unused'); },
          readResult: async () => { throw new Error('unused'); },
          summarizeSales: async () => { throw new Error('unused'); },
          async close() { runtimeClosed += 1; },
        },
        async close() { runtimeClosed += 1; },
      };
    },
  });
  assert.ok(serveOptions);
  assert.ok(runtimeOptions);
  assert.equal(serveOptions.hostname, '127.0.0.1');
  assert.equal(serveOptions.port, 8443);
  assert.equal(runtimeOptions.maxParallelExports, 4);
  assert.equal(runtimeOptions.singleAccountDays, 31);
  assert.equal((runtimeOptions.salesCache as { ttlSeconds: number }).ttlSeconds, 900);
  assert.equal((runtimeOptions.salesData as { enabled: boolean }).enabled, true);
  assert.equal((runtimeOptions.salesData as { maxBytes: number }).maxBytes, 10 * 1024 ** 3);
  for (const invalid of [
    { singleAccountDays: 0 },
    { salesCache: { ttlSeconds: -1 } },
    { salesCache: { enabled: 'yes' } },
    { salesData: { enabled: 'yes' } },
    { salesData: { maxBytes: 0 } },
    { salesData: { minFreeBytes: -1 } },
  ]) {
    assert.throws(() => validateConfig({ ...config, ...invalid }));
  }
  await service.close();
  assert.equal(runtimeClosed, 1);
}));

describe('HTTP order submission requires explicit configuration while preview remains available', () => {
  for (const allowOrderCreation of [false, true]) {
    test(String(allowOrderCreation), () => withCleanup(async (after) => {
      const harness = await createHarness(after);
      const handler = await createHttpHandler({
        config: { ...harness.config, allowOrderCreation },
        token: TOKEN,
        runtime: harness.runtime,
      });
      after(() => handler.close());
      const { client } = await connectClient(after, { handler });
      const params = { influencerCode: 'DEMO-CUSTOMER', skus: ['DEMO-SKU'] };
      const execute = (dryRun: boolean) => client.callTool({
        name: 'erp_execute',
        arguments: {
          operation: 'market_order_create',
          requestId: dryRun ? 'preview' : 'order',
          params: { ...params, dryRun },
        },
      });
      assert.equal(toolPayload(await execute(true)).state, 'running');
      const submit = toolPayload(await execute(false));
      if (allowOrderCreation) assert.equal(submit.state, 'running');
      else assert.equal((submit.error as { code: string }).code, 'ORDER_CREATION_DISABLED');
      assert.equal(harness.calls.starts, allowOrderCreation ? 2 : 1);
    }));
  }
});
