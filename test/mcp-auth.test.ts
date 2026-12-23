import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { createAuth } from '../src/mcp-auth.ts';

type Cleanup = () => void | Promise<void>;

function assertListenerClosed(url: string): Promise<void> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: hostname, port: Number(port) });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Expected listener at ${url} to be closed`));
    });
    socket.once('error', () => {
      socket.destroy();
      resolve();
    });
  });
}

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

async function isolate(after: (cb: Cleanup) => void): Promise<string> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-mcp-auth-')));
  const keys = ['NEW_ERP_SESSION_FILE', 'NEW_ERP_CONFIG', 'NEW_ERP_BASE_URL', 'NEW_ERP_USERNAME', 'NEW_ERP_PASSWORD', 'NEW_ERP_TOKEN'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  for (const key of keys) delete process.env[key];
  process.env.NEW_ERP_SESSION_FILE = path.join(directory, 'session.json');
  process.env.NEW_ERP_CONFIG = path.join(directory, 'config.json');
  await fs.writeFile(process.env.NEW_ERP_CONFIG, '{}');
  after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('MCP starts a private login page immediately and reuses one pending attempt', () => withCleanup(async (after) => {
  await isolate(after);
  const auth = createAuth({ openBrowser: false });
  after(() => auth.close());
  assert.equal(auth.status().loggedIn, false);
  assert.throws(() => auth.requireSession(), { code: 'LOGIN_REQUIRED' });
  const login = await auth.login();
  assert.equal(login.state, 'login_pending');
  assert.equal((await auth.login()).url, login.url);
  assert.equal(auth.status().url, login.url);
  const password = 'fixture-private-password';
  const token = 'fixture-private-token';
  const erp = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      assert.deepEqual(JSON.parse(body), { username: 'fixture-user', password });
      response.end(JSON.stringify({ code: 200, data: { token } }));
    });
  });
  await new Promise<void>((resolve) => erp.listen(0, '127.0.0.1', resolve));
  after(() => { erp.closeAllConnections(); erp.close(); });
  const address = erp.address() as AddressInfo;
  const page = await (await fetch(login.url)).text();
  const csrf = page.match(/name="csrf" value="([a-f0-9]+)"/)?.[1];
  assert.ok(csrf);
  const response = await fetch(login.url, {
    method: 'POST',
    headers: {
      Origin: new URL(login.url).origin,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      csrf,
      baseUrl: `http://127.0.0.1:${address.port}`,
      username: 'fixture-user',
      password,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(auth.requireSession().token, token);
  const status = auth.status();
  assert.equal(status.loggedIn, true);
  for (const output of [login, status]) {
    assert.ok(!JSON.stringify(output).includes(password));
    assert.ok(!JSON.stringify(output).includes(token));
  }
  assert.equal((await auth.logout()).loggedIn, false);
  await assertListenerClosed(login.url);
}));

test('damaged saved state does not block the browser form, and logout closes it', () => withCleanup(async (after) => {
  await isolate(after);
  const sessionFile = process.env.NEW_ERP_SESSION_FILE!;
  await fs.writeFile(sessionFile, '{broken', { mode: 0o600 });
  await fs.writeFile(process.env.NEW_ERP_CONFIG!, '{broken');
  const auth = createAuth({ openBrowser: false });
  after(() => auth.close());
  assert.equal(auth.status().loggedIn, false);
  const login = await auth.login();
  assert.equal((await fetch(login.url)).status, 200);
  assert.equal((await auth.logout()).loggedIn, false);
  await assertListenerClosed(login.url);
  await assert.rejects(fs.access(sessionFile), { code: 'ENOENT' });
}));
