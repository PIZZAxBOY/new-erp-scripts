import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spyOn, test } from 'bun:test';
import { createRemoteRuntime } from '../src/mcp-remote-runtime.ts';
import { readCredentials, type CredentialSession } from '../src/remote-accounts.ts';
import { validateConfig, createHttpHandler } from '../src/mcp-http.ts';
import { withErpContext, requestJson, erpFetch } from '../src/shared.ts';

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

function mockFetch(
  after: (cb: Cleanup) => void,
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
) {
  const spy = spyOn(globalThis, 'fetch').mockImplementation(
    ((input: string | URL | Request, init?: RequestInit) => Promise.resolve(impl(input, init))) as unknown as typeof fetch,
  );
  after(() => spy.mockRestore());
  return spy;
}

const baseUrl = 'https://erp.example.invalid';
const password = 'example-private-password';
const json = (value: unknown, status = 200) => Response.json(value, { status });

async function fixture(after: (cb: Cleanup) => void, count = 2) {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-password-pool-')));
  const credentialFiles: string[] = [];
  for (let i = 0; i < count; i++) {
    const filename = path.join(rootDir, `account-${i}.json`);
    await fs.writeFile(filename, JSON.stringify({ baseUrl, username: `example-user-${i}`, password }), { mode: 0o600 });
    credentialFiles.push(filename);
  }
  const runtime = createRemoteRuntime({ rootDir, credentialFiles });
  after(async () => { await runtime.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  return { rootDir, credentialFiles, runtime };
}

test('password pool logs in once per account across concurrent calls, renews expiry and persists no tokens', () => withCleanup(async (after) => {
  const { rootDir, runtime } = await fixture(after);
  let now = Date.now();
  let calls = 0;
  const nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
  after(() => nowSpy.mockRestore());
  mockFetch(after, async (input, init) => {
    assert.equal(new URL(String(input)).searchParams.get('r'), '/user/check-login');
    const body = JSON.parse(String(init?.body)) as { username: string; password: string };
    assert.equal(body.password, password);
    calls++;
    await new Promise((resolve) => setImmediate(resolve));
    return json({
      code: 200,
      data: {
        token: `example-token-${calls}`,
        user_id: body.username,
        expire_time: Math.floor(now / 1000) + 60,
      },
    });
  });
  const statuses = await Promise.all(Array.from({ length: 8 }, () => runtime.auth.status()));
  assert.equal(calls, 2);
  assert.ok(statuses.every((status) => status.loggedIn && status.autoLogin && status.accounts === 2));
  assert.doesNotMatch(JSON.stringify(statuses), /example-token|example-user|example-private-password/);
  now += 61_000;
  await Promise.all([runtime.auth.requireSession(), runtime.auth.status()]);
  assert.equal(calls, 4);
  assert.deepEqual((await fs.readdir(rootDir)).sort(), ['account-0.json', 'account-1.json']);
}));

test('revoked ERP sessions renew once and retry the rejected request, including binary downloads', () => withCleanup(async (after) => {
  const { runtime } = await fixture(after, 1);
  let logins = 0;
  let queries = 0;
  let downloads = 0;
  let validToken: string | undefined;
  let reject = false;
  let rejectDownload = false;
  mockFetch(after, async (input, init) => {
    const route = new URL(String(input)).searchParams.get('r');
    if (route === '/user/check-login') {
      logins++;
      validToken = `example-token-${logins}`;
      return json({ code: 200, data: { token: validToken, user_id: 7 } });
    }
    assert.equal(new Headers(init?.headers).get('token'), validToken);
    if (route === '/download') {
      downloads++;
      if (rejectDownload) { rejectDownload = false; return new Response('', { status: 401 }); }
      return new Response('example-csv');
    }
    queries++;
    if (reject) { reject = false; return json({ code: 401, msg: '请登录' }); }
    return json({ code: 200, data: { ok: true } });
  });
  const session = await runtime.auth.requireSession();
  reject = true;
  await withErpContext(session, async () => {
    const call = () => requestJson(`${baseUrl}/index.php?r=/query`, { headers: { token: session.token } });
    assert.equal(((await call()).data as { ok: boolean }).ok, true);
    assert.equal(((await call()).data as { ok: boolean }).ok, true);
    rejectDownload = true;
    const response = await erpFetch(`${baseUrl}/index.php?r=/download`, { headers: { token: session.token } });
    assert.equal(await response.text(), 'example-csv');
  });
  assert.equal(logins, 3);
  assert.equal(queries, 3);
  assert.equal(downloads, 2);
}));

test('login failure is redacted and concurrent failures do not cause a login storm', () => withCleanup(async (after) => {
  const { runtime } = await fixture(after, 1);
  let calls = 0;
  mockFetch(after, async () => {
    calls++;
    return json({ code: 500, msg: password });
  });
  const results = await Promise.all(Array.from({ length: 5 }, () => runtime.auth.status()));
  assert.equal(calls, 1);
  assert.ok(results.every((status) => status.reason === 'ERP_LOGIN_FAILED' && !status.loggedIn));
  await assert.rejects(Promise.resolve().then(() => runtime.auth.requireSession()), { code: 'LOGIN_REQUIRED' });
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(results), /example-private-password/);
}));

test('simultaneously revoked requests share one renewal and a second rejection is not replayed', () => withCleanup(async (after) => {
  const { runtime } = await fixture(after, 1);
  let logins = 0;
  let queries = 0;
  let alwaysReject = false;
  mockFetch(after, async (input, init) => {
    if (new URL(String(input)).searchParams.get('r') === '/user/check-login') {
      const token = `example-token-${++logins}`;
      await new Promise((resolve) => setImmediate(resolve));
      return json({ code: 200, data: { token, user_id: 7 } });
    }
    queries++;
    const token = new Headers(init?.headers).get('token');
    if (alwaysReject || token === 'example-token-1') return json({ code: 401, msg: '请登录' });
    return json({ code: 200 });
  });
  const session = await runtime.auth.requireSession();
  const query = () => withErpContext(session, () => requestJson(`${baseUrl}/index.php?r=/query`, {
    headers: { token: session.token },
  }));
  await Promise.all(Array.from({ length: 8 }, query));
  assert.equal(logins, 2);
  alwaysReject = true;
  const previousQueries = queries;
  await assert.rejects(query(), /请登录/);
  assert.equal(logins, 3);
  assert.equal(queries - previousQueries, 2);
}));

test('uncertain network errors are not retried and renewed identities cannot change job ownership', () => withCleanup(async (after) => {
  const { runtime } = await fixture(after, 1);
  let calls = 0;
  let logins = 0;
  let userId = 7;
  mockFetch(after, async (input) => {
    if (new URL(String(input)).searchParams.get('r') === '/user/check-login') {
      logins++;
      return json({ code: 200, data: { token: `example-token-${logins}`, user_id: userId } });
    }
    calls++;
    throw new Error('connection lost after submission');
  });
  const session = (await runtime.auth.requireSession()) as CredentialSession;
  await assert.rejects(withErpContext(session, () => requestJson(`${baseUrl}/index.php?r=/export`, {
    headers: { token: session.token },
  })), /connection lost/);
  assert.equal(calls, 1);
  assert.equal(logins, 1);
  userId = 8;
  await assert.rejects(session.getSession(session.token), { code: 'LOGIN_REQUIRED' });
  assert.equal(logins, 2);
}));

test('credential files enforce permissions, HTTPS, unique accounts and exclusive authentication configuration', () => withCleanup(async (after) => {
  const { rootDir, credentialFiles } = await fixture(after, 1);
  const file = credentialFiles[0];
  const config = {
    publicUrl: 'https://mcp.example.invalid/mcp',
    port: 8443,
    tokenFile: path.join(rootDir, 'token'),
    dataDir: rootDir,
    credentialFiles,
  };
  assert.deepEqual(validateConfig(config).credentialFiles, credentialFiles);
  assert.throws(() => validateConfig({ ...config, sessionFiles: [file] }));
  assert.throws(() => validateConfig({ ...config, credentialFiles: [file, file] }));
  assert.throws(() => createRemoteRuntime({ rootDir, credentialFiles: [file, file] }), /distinct/);
  await fs.chmod(file, 0o644);
  assert.throws(() => readCredentials(file), /private ERP account/);
  await fs.chmod(file, 0o600);
  const link = path.join(rootDir, 'link.json');
  await fs.symlink(file, link);
  assert.throws(() => readCredentials(link), /private ERP account/);
  await fs.writeFile(file, JSON.stringify({ baseUrl: 'http://erp.example.invalid', username: 'example-user', password }));
  assert.throws(() => readCredentials(file), /private ERP account/);
}));

test('HTTP MCP authenticates from passwords and runs queries and job helpers without credential fields', () => withCleanup(async (after) => {
  const { rootDir, credentialFiles, runtime } = await fixture(after, 1);
  mockFetch(after, async (input, init) => {
    if (new URL(String(input)).searchParams.get('r') === '/user/check-login') {
      return json({ code: 200, data: { token: 'example-token', user_id: 1 } });
    }
    assert.equal(new Headers(init?.headers).get('token'), 'example-token');
    return json({ code: 200, data: { list: [{ id: 1, sku: 'A', name_cn: 'Example product' }], totalCount: 1 } });
  });
  const token = 'example-mcp-access-token-at-least-32-characters';
  const config = {
    publicUrl: 'https://mcp.example.invalid/mcp',
    port: 8443,
    tokenFile: path.join(rootDir, 'token'),
    dataDir: rootDir,
    credentialFiles,
  };
  const handler = await createHttpHandler({ config, token, runtime });
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'password-pool-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.publicUrl), {
    authProvider: { token: async () => token } as never,
    fetch: (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', 'mcp.example.invalid');
      return handler(new Request(request, { headers }));
    },
  }));
  after(async () => { await client.close(); await handler.close(); });
  const execute = async (operation: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const result = await client.callTool({ name: 'erp_execute', arguments: { operation, params } });
    const content = result.content as Array<{ text: string }>;
    const output = JSON.parse(content[0].text) as Record<string, unknown>;
    assert.doesNotMatch(JSON.stringify(output), /example-token|example-private-password|example-user/);
    return output;
  };
  assert.equal((await execute('auth.status')).autoLogin, true);
  assert.deepEqual((await execute('jobs.list')).jobs, []);
  const job = await execute('game_product_list', { sku: 'A', pageSize: 1 });
  assert.equal(job.state, 'succeeded', JSON.stringify(job));
  assert.equal((await execute('jobs.status', { jobId: job.jobId })).state, 'succeeded');
}));

test('erpFetch composes erpContext signal for direct downloads and aborts 401 retries without killing shared login', () => withCleanup(async (after) => {
  const { runtime } = await fixture(after, 1);
  let logins = 0;
  let downloadCalls = 0;
  let releaseSecondLogin!: () => void;
  const secondLoginStarted = new Promise<void>((resolve) => { releaseSecondLogin = resolve; });
  let finishSecondLogin!: () => void;
  const secondLoginGate = new Promise<void>((resolve) => { finishSecondLogin = resolve; });

  mockFetch(after, async (input, init) => {
    const route = new URL(String(input)).searchParams.get('r');
    if (route === '/user/check-login') {
      logins += 1;
      if (logins === 2) {
        releaseSecondLogin();
        await secondLoginGate;
      }
      return json({ code: 200, data: { token: `example-token-${logins}`, user_id: 7 } });
    }
    if (route === '/local-download') {
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    downloadCalls += 1;
    if (new Headers(init?.headers).get('token') === 'example-token-1') {
      return new Response('', { status: 401 });
    }
    return new Response('ok-after-refresh');
  });

  // 1. Local direct erpFetch (no getSession) still aborts when erpContext signal aborts.
  const localAbort = new AbortController();
  const localPending = withErpContext({ baseUrl, token: 'local-token', signal: localAbort.signal }, () => erpFetch(
    `${baseUrl}/index.php?r=/local-download`,
    { headers: { token: 'local-token' }, redirect: 'error', signal: AbortSignal.timeout(60_000) },
  ));
  localAbort.abort(Object.assign(new Error('local job stopped'), { code: 'JOB_INTERRUPTED' }));
  await assert.rejects(localPending, { code: 'JOB_INTERRUPTED' });

  // 2. Remote direct erpFetch encountering 401 aborts immediately while refresh is pending
  //    without issuing a retry, while a sibling non-aborted call still finishes the shared login.
  const session = await runtime.auth.requireSession();
  const abortedJob = new AbortController();
  const cancelledDownload = withErpContext({ ...session, signal: abortedJob.signal }, () => erpFetch(
    `${baseUrl}/index.php?r=/remote-download`,
    { headers: { token: session.token }, redirect: 'error', signal: AbortSignal.timeout(60_000) },
  ));
  const siblingDownload = withErpContext(session, () => erpFetch(
    `${baseUrl}/index.php?r=/remote-download`,
    { headers: { token: session.token }, redirect: 'error', signal: AbortSignal.timeout(60_000) },
  ));
  await secondLoginStarted;
  abortedJob.abort(Object.assign(new Error('remote job stopped'), { code: 'JOB_INTERRUPTED' }));
  await assert.rejects(cancelledDownload, { code: 'JOB_INTERRUPTED' });
  finishSecondLogin();
  const siblingResponse = await siblingDownload;
  assert.equal(await siblingResponse.text(), 'ok-after-refresh');
  assert.equal(logins, 2);
  // 2 initial 401 calls + 1 retry for siblingDownload only (cancelledDownload must not retry).
  assert.equal(downloadCalls, 3);
}));
