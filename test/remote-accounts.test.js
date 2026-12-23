const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createRemoteRuntime } = require('../scripts/mcp-remote-runtime.js');
const { readCredentials } = require('../scripts/remote-accounts.js');
const { validateConfig, createHttpHandler } = require('../scripts/mcp-http.js');
const { withErpContext, requestJson, erpFetch } = require('../scripts/shared.js');

const baseUrl = 'https://erp.example.invalid';
const password = 'example-private-password';
const json = (value, status = 200) => Response.json(value, { status });

async function fixture(t, count = 2) {
  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-password-pool-')));
  const credentialFiles = [];
  for (let i = 0; i < count; i++) {
    const filename = path.join(rootDir, `account-${i}.json`);
    await fs.writeFile(filename, JSON.stringify({ baseUrl, username: `example-user-${i}`, password }), { mode: 0o600 });
    credentialFiles.push(filename);
  }
  const runtime = createRemoteRuntime({ rootDir, credentialFiles });
  t.after(async () => { await runtime.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  return { rootDir, credentialFiles, runtime };
}

test('password pool logs in once per account across concurrent calls, renews expiry and persists no tokens', async t => {
  const { rootDir, runtime } = await fixture(t);
  let now = Date.now(), calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(new URL(input).searchParams.get('r'), '/user/check-login');
    const body = JSON.parse(init.body);
    assert.equal(body.password, password);
    calls++;
    await new Promise(resolve => setImmediate(resolve));
    return json({ code: 200, data: { token: `example-token-${calls}`, user_id: body.username,
      expire_time: Math.floor(now / 1000) + 60 } });
  });
  const statuses = await Promise.all(Array.from({ length: 8 }, () => runtime.auth.status()));
  assert.equal(calls, 2);
  assert.ok(statuses.every(status => status.loggedIn && status.autoLogin && status.accounts === 2));
  assert.doesNotMatch(JSON.stringify(statuses), /example-token|example-user|example-private-password/);
  now += 61_000;
  await Promise.all([runtime.auth.requireSession(), runtime.auth.status()]);
  assert.equal(calls, 4);
  assert.deepEqual((await fs.readdir(rootDir)).sort(), ['account-0.json', 'account-1.json']);
});

test('revoked ERP sessions renew once and retry the rejected request, including binary downloads', async t => {
  const { runtime } = await fixture(t, 1);
  let logins = 0, queries = 0, downloads = 0, validToken;
  let reject = false, rejectDownload = false;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const route = new URL(input).searchParams.get('r');
    if (route === '/user/check-login') {
      logins++;
      validToken = `example-token-${logins}`;
      return json({ code: 200, data: { token: validToken, user_id: 7 } });
    }
    assert.equal(new Headers(init.headers).get('token'), validToken);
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
    assert.equal((await call()).data.ok, true);
    assert.equal((await call()).data.ok, true);
    rejectDownload = true;
    const response = await erpFetch(`${baseUrl}/index.php?r=/download`, { headers: { token: session.token } });
    assert.equal(await response.text(), 'example-csv');
  });
  assert.equal(logins, 3);
  assert.equal(queries, 3);
  assert.equal(downloads, 2);
});

test('login failure is redacted and concurrent failures do not cause a login storm', async t => {
  const { runtime } = await fixture(t, 1);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return json({ code: 500, msg: password });
  });
  const results = await Promise.all(Array.from({ length: 5 }, () => runtime.auth.status()));
  assert.equal(calls, 1);
  assert.ok(results.every(status => status.reason === 'ERP_LOGIN_FAILED' && !status.loggedIn));
  await assert.rejects(runtime.auth.requireSession(), { code: 'LOGIN_REQUIRED' });
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(results), /example-private-password/);
});

test('simultaneously revoked requests share one renewal and a second rejection is not replayed', async t => {
  const { runtime } = await fixture(t, 1);
  let logins = 0, queries = 0, alwaysReject = false;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new URL(input).searchParams.get('r') === '/user/check-login') {
      const token = `example-token-${++logins}`;
      await new Promise(resolve => setImmediate(resolve));
      return json({ code: 200, data: { token, user_id: 7 } });
    }
    queries++;
    const token = new Headers(init.headers).get('token');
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
});

test('uncertain network errors are not retried and renewed identities cannot change job ownership', async t => {
  const { runtime } = await fixture(t, 1);
  let calls = 0, logins = 0, userId = 7;
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).searchParams.get('r') === '/user/check-login') {
      logins++;
      return json({ code: 200, data: { token: `example-token-${logins}`, user_id: userId } });
    }
    calls++;
    throw new Error('connection lost after submission');
  });
  const session = await runtime.auth.requireSession();
  await assert.rejects(withErpContext(session, () => requestJson(`${baseUrl}/index.php?r=/export`, {
    headers: { token: session.token },
  })), /connection lost/);
  assert.equal(calls, 1);
  assert.equal(logins, 1);
  userId = 8;
  await assert.rejects(session.getSession(session.token), { code: 'LOGIN_REQUIRED' });
  assert.equal(logins, 2);
});

test('credential files enforce permissions, HTTPS, unique accounts and exclusive authentication configuration', async t => {
  const { rootDir, credentialFiles } = await fixture(t, 1);
  const file = credentialFiles[0];
  const config = { publicUrl: 'https://mcp.example.invalid/mcp', port: 8443, tokenFile: path.join(rootDir, 'token'),
    dataDir: rootDir, credentialFiles };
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
});

test('HTTP MCP authenticates from passwords and runs queries and job helpers without credential fields', async t => {
  const { rootDir, credentialFiles, runtime } = await fixture(t, 1);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new URL(input).searchParams.get('r') === '/user/check-login') {
      return json({ code: 200, data: { token: 'example-token', user_id: 1 } });
    }
    assert.equal(new Headers(init.headers).get('token'), 'example-token');
    return json({ code: 200, data: { list: [{ id: 1, sku: 'A', name_cn: 'Example product' }], totalCount: 1 } });
  });
  const token = 'example-mcp-access-token-at-least-32-characters';
  const config = { publicUrl: 'https://mcp.example.invalid/mcp', port: 8443, tokenFile: path.join(rootDir, 'token'), dataDir: rootDir, credentialFiles };
  const handler = await createHttpHandler({ config, token, runtime });
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'password-pool-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.publicUrl), {
    authProvider: { token: async () => token },
    fetch: (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', 'mcp.example.invalid');
      return handler(new Request(request, { headers }));
    },
  }));
  t.after(async () => { await client.close(); await handler.close(); });
  const execute = async (operation, params = {}) => {
    const result = await client.callTool({ name: 'erp_execute', arguments: { operation, params } });
    const output = JSON.parse(result.content[0].text);
    assert.doesNotMatch(JSON.stringify(output), /example-token|example-private-password|example-user/);
    return output;
  };
  assert.equal((await execute('auth.status')).autoLogin, true);
  assert.deepEqual((await execute('jobs.list')).jobs, []);
  const job = await execute('game_product_list', { sku: 'A', pageSize: 1 });
  assert.equal(job.state, 'succeeded', JSON.stringify(job));
  assert.equal((await execute('jobs.status', { jobId: job.jobId })).state, 'succeeded');
});

test('erpFetch composes erpContext signal for direct downloads and aborts 401 retries without killing shared login', async t => {
  const { runtime } = await fixture(t, 1);
  let logins = 0;
  let downloadCalls = 0;
  let releaseSecondLogin;
  const secondLoginStarted = new Promise(resolve => { releaseSecondLogin = resolve; });
  let finishSecondLogin;
  const secondLoginGate = new Promise(resolve => { finishSecondLogin = resolve; });

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const route = new URL(input).searchParams.get('r');
    if (route === '/user/check-login') {
      logins += 1;
      if (logins === 2) {
        releaseSecondLogin();
        await secondLoginGate;
      }
      return json({ code: 200, data: { token: `example-token-${logins}`, user_id: 7 } });
    }
    if (route === '/local-download') {
      return new Promise((resolve, reject) => {
        if (init.signal.aborted) { reject(init.signal.reason); return; }
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    downloadCalls += 1;
    if (new Headers(init.headers).get('token') === 'example-token-1') {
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
});
