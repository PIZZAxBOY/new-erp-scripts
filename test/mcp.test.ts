import assert from 'node:assert/strict';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spyOn, test } from 'bun:test';
import { saveSession, removeSession, sessionExpired } from '../src/local-session.ts';
import { getTokenFromArgs, getBaseUrl, withErpContext, requestJson, type ErpSessionRef } from '../src/shared.ts';
import { createServer, type CreateServerOptions } from '../src/mcp.ts';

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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function isolate(after: (cb: Cleanup) => void): Promise<string> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-mcp-test-')));
  const keys = [
    'NEW_ERP_SESSION_FILE',
    'NEW_ERP_CONFIG',
    'NEW_ERP_BASE_URL',
    'NEW_ERP_TOKEN',
    'NEW_ERP_USERNAME',
    'NEW_ERP_PASSWORD',
    'NEW_ERP_EXPORT_DIR',
    'ORDER_REVIEW_WEBHOOK_URL',
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  for (const key of keys) delete process.env[key];
  process.env.NEW_ERP_SESSION_FILE = path.join(directory, 'session.json');
  process.env.NEW_ERP_CONFIG = path.join(directory, 'config.json');
  process.env.NEW_ERP_EXPORT_DIR = path.join(directory, 'artifacts');
  await fs.writeFile(process.env.NEW_ERP_CONFIG, '{}');
  after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function payload(result: { content?: unknown }): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const item = content.find((entry) => entry.type === 'text');
  assert.ok(item?.text);
  return JSON.parse(item.text) as Record<string, unknown>;
}

function firstText(result: { content?: unknown }): string {
  const content = result.content as Array<{ text?: string }>;
  assert.ok(content[0]?.text !== undefined);
  return content[0].text;
}

function execute(
  client: { callTool: (req: { name: string; arguments: Record<string, unknown> }) => Promise<{ content?: unknown; isError?: boolean; structuredContent?: unknown }> },
  operation: string,
  params: Record<string, unknown> = {},
  requestId?: string,
) {
  return client.callTool({
    name: 'erp_execute',
    arguments: { operation, params, ...(requestId ? { requestId } : {}) },
  });
}

async function memoryClient(after: (cb: Cleanup) => void, options: CreateServerOptions = {}) {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const server = await createServer({ openBrowser: false, ...options });
  const client = new Client({ name: 'erp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  after(async () => { await client.close(); await server.close(); });
  return client;
}

test('sessions do not cross ERP hosts, expired sessions fail, and contexts isolate concurrent requests', () => withCleanup(async (after) => {
  await isolate(after);
  const session = { baseUrl: 'https://one.invalid', username: 'one', token: 'token-one', expireTime: 4102444800 };
  saveSession(session);
  assert.equal(getBaseUrl(), session.baseUrl);
  assert.equal(getTokenFromArgs({}), session.token);
  process.env.NEW_ERP_BASE_URL = 'https://two.invalid';
  assert.throws(() => getTokenFromArgs({}), /does not match/);
  assert.equal(sessionExpired({ expireTime: 1 }), true);
  assert.equal(sessionExpired({ expireTime: '2000-01-01T00:00:00Z' }), true);
  assert.equal(sessionExpired({ expireTime: null }), false);
  saveSession({ ...session, expireTime: 1 });
  process.env.NEW_ERP_BASE_URL = session.baseUrl;
  assert.throws(() => getTokenFromArgs({}), /expired/);
  process.env.NEW_ERP_TOKEN = 'global-token';
  const calls: Array<[string, string | null, string | null]> = [];
  mockFetch(after, async (url, options) => {
    await new Promise((resolve) => setImmediate(resolve));
    const headers = new Headers(options?.headers);
    calls.push([String(url), headers.get('token'), headers.get('Referer')]);
    return new Response('{"code":200,"data":{}}');
  });
  await Promise.all(['alpha', 'beta'].map((name) => withErpContext({ baseUrl: `https://${name}.invalid`, token: name }, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const token = getTokenFromArgs({ token: 'argument-token' });
    await requestJson(`${getBaseUrl()}/index.php`, { headers: { token: token! } });
  })));
  assert.deepEqual(calls.sort(), [
    ['https://alpha.invalid/index.php', 'alpha', 'https://alpha.invalid/'],
    ['https://beta.invalid/index.php', 'beta', 'https://beta.invalid/'],
  ]);
  assert.throws(() => withErpContext({ baseUrl: session.baseUrl }, () => getTokenFromArgs({})), /auth\.login/);
}));

test('MCP lists only ERP tools; no saved login never uses configured shared credentials', () => withCleanup(async (after) => {
  await isolate(after);
  process.env.NEW_ERP_TOKEN = 'shared-credential';
  process.env.NEW_ERP_BASE_URL = 'https://shared.invalid';
  const fetchMock = mockFetch(after, async () => { throw new Error('unexpected request'); });
  const client = await memoryClient(after);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions();
  assert.ok(instructions);
  assert.ok(instructions.length <= 80, 'MCP startup instructions must stay short');
  assert.doesNotMatch(instructions, /request_secret|--browser/);
  assert.ok(tools.every((tool) => (tool.description?.length ?? 0) <= 90), 'Keep business tool descriptions concise');
  assert.deepEqual(tools.map((tool) => tool.name), ['erp_discover', 'erp_execute']);
  assert.ok(Buffer.byteLength(JSON.stringify({ instructions, tools })) <= 2000, 'Keep startup metadata within 2000 UTF-8 bytes');
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.equal(tools[1].annotations?.readOnlyHint, false);
  assert.ok(tools.every((tool) => !['username', 'password', 'token'].some((key) => key in (tool.inputSchema.properties || {}))));
  const result = await execute(client, 'product_detail', { id: 12 });
  assert.equal(result.isError, true);
  assert.match(firstText(result), /auth\.login/);
  assert.match(firstText(result), /ERP 网址/);
  assert.match(firstText(result), /Agent 不查看或填写密码/);
  assert.match(firstText(result), /重试/);
  assert.equal(((payload(result).error as { next: { arguments: { operation: string } } }).next.arguments.operation), 'auth.login');
  assert.equal(fetchMock.mock.calls.length, 0);
  const asinResult = await execute(client, 'product_detail', { asin: 'B012345678' });
  assert.equal(asinResult.isError, true);
  assert.match(firstText(asinResult), /auth\.login/);
  assert.equal(fetchMock.mock.calls.length, 0);
  const invalid = await execute(client, 'product_detail', { id: -1 });
  assert.equal(invalid.isError, true);
  const injected = await execute(client, 'product_detail', { id: 12, token: 'injected-credential' });
  assert.equal(injected.isError, true);
  assert.equal(fetchMock.mock.calls.length, 0);
}));

test('discovery covers every business capability and helpers without loading login state', () => withCleanup(async (after) => {
  await isolate(after);
  await fs.writeFile(process.env.NEW_ERP_CONFIG!, '{broken');
  await fs.writeFile(process.env.NEW_ERP_SESSION_FILE!, '{broken', { mode: 0o600 });
  const original = syncFs.readFileSync;
  const fsSpy = spyOn(syncFs, 'readFileSync').mockImplementation(function (this: unknown, filename: syncFs.PathOrFileDescriptor, ...args: unknown[]) {
    if (typeof filename === 'string' && [process.env.NEW_ERP_CONFIG, process.env.NEW_ERP_SESSION_FILE].includes(filename)) {
      throw new Error('Discovery must not read user state');
    }
    return (original as (...a: unknown[]) => unknown).apply(this, [filename, ...args]);
  } as typeof syncFs.readFileSync);
  after(() => fsSpy.mockRestore());
  const fetchMock = mockFetch(after, async () => { throw new Error('unexpected business request'); });
  const client = await memoryClient(after);
  const discovered = payload(await client.callTool({ name: 'erp_discover', arguments: {} }));
  const operations = discovered.operations as Array<{ name: string }>;
  assert.equal(operations.filter((operation) => !operation.name.includes('.')).length, 29);
  assert.equal(operations.length, 38);
  for (const operation of operations) {
    const description = payload(await client.callTool({ name: 'erp_discover', arguments: { operation: operation.name } }));
    const inputSchema = description.inputSchema as { additionalProperties?: boolean; properties: Record<string, unknown> };
    assert.equal(description.name, operation.name);
    assert.equal(inputSchema.additionalProperties, false);
    for (const hidden of ['username', 'password', 'token', 'output']) assert.equal(hidden in inputSchema.properties, false);
  }
  for (const operation of ['constructor', '__proto__', 'erpClient', '/arbitrary/route']) {
    const result = await client.callTool({ name: 'erp_discover', arguments: { operation } });
    assert.equal(result.isError, true);
    assert.match((payload(result).error as { message: string }).message, /Unknown ERP operation/);
  }
  assert.equal(fetchMock.mock.calls.length, 0);
}));

test('MCP sales ranking exports CSV, honors material defaults and deduplicates requestId', () => withCleanup(async (after) => {
  await isolate(after);
  const queries: URLSearchParams[] = [];
  const tasks: Array<Record<string, unknown>> = [];
  mockFetch(after, async (input) => {
    const query = new URL(String(input)).searchParams;
    const route = query.get('r');
    if (route === '/settings/download-center/index') {
      return new Response(JSON.stringify({ code: 200, data: { list: tasks } }));
    }
    if (route === '/settings/download-center/download-file') {
      return new Response(
        'SKU,小计\n' + Array.from({ length: 12 }, (_, i) => `SKU-${i},${i + 1}`).join('\n'),
        { headers: { 'content-disposition': 'attachment; filename=sales.csv' } },
      );
    }
    assert.equal(route, '/statistics/sales-volume/download-list');
    assert.equal(query.get('auction_site'), 'JY');
    assert.equal(query.has('page'), false);
    assert.equal(query.has('pageSize'), false);
    queries.push(query);
    const params: Record<string, string> = Object.fromEntries(query);
    delete params.r;
    tasks.push({
      id: String(queries.length),
      status: '3',
      route_url: route.slice(1),
      start_date: '2026-10-01 00:00:00',
      end_date: '2026-10-31 23:59:59',
      add_condition: JSON.stringify({ params }),
    });
    return new Response(JSON.stringify({ code: 200, data: {} }));
  });
  const client = await memoryClient(after);
  const found = payload(await client.callTool({ name: 'erp_discover', arguments: { query: '销售' } }));
  const foundOps = found.operations as Array<{ name: string }>;
  assert.equal(foundOps[0].name, 'sales_volume_ranking');
  const description = payload(await client.callTool({ name: 'erp_discover', arguments: { operation: foundOps[0].name } }));
  const props = (description.inputSchema as { properties: Record<string, { default?: unknown }> }).properties;
  assert.equal(props.productTypeCate.default, '5');
  assert.equal(props.source.default, 'export');
  assert.equal(queries.length, 0);
  const exampleParams = (description.examples as Array<{ params: Record<string, unknown> }>)[0].params;
  const { productTypeCate, ...params } = exampleParams;
  assert.equal(productTypeCate, '5');
  saveSession({ baseUrl: 'https://own-erp.invalid', username: 'own-user', token: 'own-token', expireTime: 4102444800 });
  const descName = description.name as string;
  assert.equal((payload(await execute(client, descName, params)).error as { code: string }).code, 'REQUEST_ID_REQUIRED');
  const cases: Array<[Record<string, unknown>, string | null]> = [
    [{}, '5'],
    [{ productTypeCate: '6' }, '6'],
    [{ productTypeCate: '' }, null],
  ];
  for (const [overrides, expectedType] of cases) {
    const before: number = queries.length;
    const requestId = `sales-${expectedType}`;
    const result = payload(await execute(client, descName, { ...params, ...overrides }, requestId));
    assert.equal(result.state, 'succeeded');
    const list = ((result.result as { data: { list: Array<{ sales: number; totalCount: number }> } }).data.list);
    assert.equal(list.length, 10);
    assert.equal(list[0].sales, 12);
    assert.equal(list[0].totalCount, 12);
    assert.equal((result.progress as { stage: string }).stage, 'parsing');
    assert.equal(queries.length, before + 1);
    assert.equal(queries.at(-1)?.get('product_type_cate'), expectedType);
    const retry = payload(await execute(client, descName, { ...params, ...overrides }, requestId));
    assert.equal(retry.jobId, result.jobId);
    assert.equal(queries.length, before + 1);
  }
}));

test('MCP browser login configures the current session and retries business work without restarting', () => withCleanup(async (after) => {
  await isolate(after);
  const client = await memoryClient(after);
  const password = 'browser-secret-password';
  const token = 'browser-secret-token';
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    if (url.searchParams.get('r') === '/user/check-login') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        assert.deepEqual(JSON.parse(body), { username: 'browser-user', password });
        response.end(JSON.stringify({ code: 200, data: { token, user_id: 42 } }));
      });
    } else {
      assert.equal(request.headers.token, token);
      response.end(JSON.stringify({ code: 200, data: { product_basic_info: { id: 7, sku: 'FIXTURE-SKU', image_url: '/images/fixture.jpg' } } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as AddressInfo;
  const started = payload(await execute(client, 'auth.login'));
  assert.equal(started.state, 'login_pending');
  const loginUrl = started.url as string;
  assert.equal(payload(await execute(client, 'auth.login')).url, loginUrl);
  const html = await (await fetch(loginUrl)).text();
  const csrf = html.match(/name="csrf" value="([a-f0-9]+)"/)?.[1];
  assert.ok(csrf);
  const response = await fetch(loginUrl, {
    method: 'POST',
    headers: {
      Origin: new URL(loginUrl).origin,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ csrf, baseUrl: `http://127.0.0.1:${address.port}`, username: 'browser-user', password }),
  });
  assert.equal(response.status, 200);
  const state = payload(await execute(client, 'auth.status'));
  assert.equal(state.loggedIn, true);
  const work = payload(await execute(client, 'product_detail', { id: 7 }));
  assert.equal(work.state, 'succeeded');
  assert.equal(((work.result as { data: { list: Array<{ sku: string }> } }).data.list[0].sku), 'FIXTURE-SKU');
  const jobStatus = payload(await execute(client, 'jobs.status', { jobId: work.jobId }));
  assert.equal(
    ((jobStatus.result as { data: { list: Array<{ imageUrl: string }> } }).data.list[0].imageUrl),
    `http://127.0.0.1:${address.port}/images/fixture.jpg`,
  );
  for (const value of [started, state, work]) {
    for (const secret of [password, token]) assert.ok(!JSON.stringify(value).includes(secret));
  }
  saveSession({ baseUrl: `http://127.0.0.1:${address.port}`, username: 'different-user', token: 'different-token', userId: 99 });
  const foreign = await execute(client, 'jobs.status', { jobId: work.jobId });
  assert.equal((payload(foreign).error as { code: string }).code, 'NOT_FOUND');
  assert.equal(payload(await execute(client, 'auth.logout')).loggedIn, false);
}));

test('MCP product_detail searches ASIN inside the current user ERP and rejects conflicting selectors', () => withCleanup(async (after) => {
  await isolate(after);
  const asin = 'B012345678';
  const calls: Array<string | null> = [];
  saveSession({ baseUrl: 'https://own-erp.invalid', username: 'own-user', token: 'own-token', expireTime: 4102444800 });
  mockFetch(after, async (value, options) => {
    const url = new URL(String(value));
    assert.equal(url.origin, 'https://own-erp.invalid');
    assert.equal(new Headers(options?.headers).get('token'), 'own-token');
    const route = url.searchParams.get('r') || '';
    calls.push(route);
    let data: unknown;
    if (route.endsWith('selected-option')) data = { other_select_name1_arr: { asin: 'ASIN' } };
    else if (route === '/products/product-basic/detail') data = { product_basic_info: { id: 42, sku: 'SKU-A', image_url: '/images/sku-a.jpg' } };
    else {
      data = {
        page: 1,
        pageSize: 100,
        totalCount: 1,
        list: route.includes('jy-amazon') ? [{ id: 1, asin, sku: 'SKU-A' }] : [{ id: 42, sku: 'SKU-A' }],
      };
    }
    return new Response(JSON.stringify({ code: 200, data }));
  });
  const client = await memoryClient(after);
  const result = await execute(client, 'product_detail', { asin });
  const parsed = payload(result);
  assert.equal(parsed.state, 'succeeded');
  const firstRow = (parsed.result as { data: { list: Array<{ asin: string; imageUrl: string }> } }).data.list[0];
  assert.equal(firstRow.asin, asin);
  assert.equal(firstRow.imageUrl, 'https://own-erp.invalid/images/sku-a.jpg');
  assert.equal(calls.length, 4);
  const invalid = await execute(client, 'product_detail', { id: 42, asin });
  assert.equal(invalid.isError, true);
  assert.equal(calls.length, 4);
}));

test('MCP product_images discovers and reads all gallery groups from the saved personal ERP', () => withCleanup(async (after) => {
  await isolate(after);
  saveSession({ baseUrl: 'https://own-erp.invalid', username: 'own-user', token: 'own-token', expireTime: 4102444800 });
  process.env.NEW_ERP_BASE_URL = 'https://shared.invalid';
  process.env.NEW_ERP_TOKEN = 'shared-token';
  let count = 0;
  mockFetch(after, async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://own-erp.invalid');
    assert.equal(new Headers(options?.headers).get('token'), 'own-token');
    assert.equal(options?.method, 'GET');
    count += 1;
    const query = url.searchParams;
    const data = (query.get('r') || '').endsWith('get-search-sku')
      ? [{ id: 42, sku: 'SKU-A' }]
      : {
        image_list: query.get('deal_type') === '2'
          ? { stock_version_all: { V1: ['/images/pack.jpg'] } }
          : { all: ['/images/main.jpg'] },
      };
    return new Response(JSON.stringify({ code: 200, data }));
  });
  const client = await memoryClient(after);
  const discovered = payload(await client.callTool({ name: 'erp_discover', arguments: { query: '图集' } }));
  assert.equal((discovered.operations as Array<{ name: string }>).some((operation) => operation.name === 'product_images'), true);
  const result = payload(await execute(client, 'product_images', { sku: 'SKU-A' }));
  assert.equal(result.state, 'succeeded');
  const data = (result.result as { data: { complete: boolean; groups: unknown[]; urls: string[] } }).data;
  assert.equal(data.complete, true);
  assert.equal(data.groups.length, 6);
  assert.deepEqual(data.urls, ['https://own-erp.invalid/images/main.jpg', 'https://own-erp.invalid/images/pack.jpg']);
  assert.equal(count, 7);
  const injected = await execute(client, 'product_images', { sku: 'SKU-A', token: 'injected' });
  assert.equal(injected.isError, true);
  assert.equal(count, 7);
}));

test('MCP returns one JSON result using the saved user and handles session changes and expiry', () => withCleanup(async (after) => {
  await isolate(after);
  process.env.NEW_ERP_TOKEN = 'shared-token';
  process.env.NEW_ERP_BASE_URL = 'https://shared.invalid';
  const calls: Array<[string, string | null]> = [];
  let denied = false;
  mockFetch(after, async (url, options) => {
    const tok = new Headers(options?.headers).get('token');
    calls.push([String(url), tok]);
    if (denied) return new Response(JSON.stringify({ code: 401, msg: `login needed ${tok}` }), { status: 401 });
    return new Response(JSON.stringify({ code: 200, data: { product_basic_info: { id: 12, sku: 'SKU-ONE' } } }));
  });
  const client = await memoryClient(after);
  const session = { baseUrl: 'https://personal.invalid', username: 'account', token: 'private-token', expireTime: 4102444800 };
  saveSession(session);
  let result = await execute(client, 'product_detail', { id: 12 });
  const firstRow = (payload(result).result as { data: { list: Array<{ sku: string; id: number }> } }).data.list[0];
  assert.equal(firstRow.sku, 'SKU-ONE');
  assert.equal(firstRow.id, 12);
  assert.equal(result.structuredContent, undefined);
  saveSession({ ...session, baseUrl: 'https://second.invalid', token: 'second-token' });
  result = await execute(client, 'product_detail', { id: 12 });
  assert.equal(result.isError, undefined);
  assert.equal(new URL(calls[0][0]).origin, session.baseUrl);
  assert.equal(calls[0][1], session.token);
  assert.equal(new URL(calls[1][0]).origin, 'https://second.invalid');
  assert.equal(calls[1][1], 'second-token');
  denied = true;
  result = await execute(client, 'product_detail', { id: 12 });
  assert.equal(result.isError, true);
  assert.match(firstText(result), /auth\.login/);
  assert.ok(!JSON.stringify(result).includes('second-token'));
  saveSession({ ...session, expireTime: 1 });
  result = await execute(client, 'product_detail', { id: 12 });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 3);
  removeSession();
  result = await execute(client, 'erp_options', { source: 'inventory' });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 3);
}));

test('real stdio client initializes and calls tools without non-protocol stdout', () => withCleanup(async (after) => {
  await isolate(after);
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({ name: 'stdio-test', version: '1.0.0' });
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'src/mcp-bin.ts')],
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => { stderr += String(chunk); });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 2);
    const result = await execute(client, 'inventory_list', { sku: 'SKU', stockCode: 'WH' });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /auth\.login/);
  } finally {
    await client.close();
  }
  assert.equal(stderr, '');
}));

test('remote market_order_list retains identical rows in a later page and the full stored result', () => withCleanup(async (after) => {
  await isolate(after);
  let refreshes = 0;
  let currentToken = 'demo-token-1';
  let pendingRefresh: Promise<ErpSessionRef> | null = null;
  const session = {
    baseUrl: 'https://orders.invalid',
    username: 'demo',
    token: currentToken,
    async getSession(rejectedToken?: string): Promise<ErpSessionRef> {
      if (rejectedToken !== undefined && currentToken !== rejectedToken) return { token: currentToken };
      if (rejectedToken === undefined) return { token: currentToken };
      if (!pendingRefresh) {
        pendingRefresh = (async () => {
          refreshes += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          currentToken = `demo-token-${refreshes + 1}`;
          return { token: currentToken };
        })().finally(() => { pendingRefresh = null; });
      }
      return pendingRefresh;
    },
  };
  const client = await memoryClient(after, {
    remote: true,
    auth: {
      requireSession: () => session,
      status: () => ({ loggedIn: true }),
      close: async () => {},
    },
    waitMs: 5000,
  });
  const rows = Array.from({ length: 501 }, (_, id) => ({ id: String(id), sku_qty: [{ sku: 'DEMO-SKU', qty: '2' }] }));
  rows[451] = rows[450];
  let maxInflight = 0;
  let inflight = 0;
  mockFetch(after, async (url, init) => {
    const query = new URL(String(url)).searchParams;
    assert.equal(query.get('r'), '/marketing/market-order/index');
    assert.equal(query.get('order_status'), '');
    const page = Number(query.get('page'));
    const pageSize = Number(query.get('pageSize'));
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      await new Promise((resolve) => setTimeout(resolve, page === 1 ? 2 : (7 - page) * 5));
      if (page >= 2 && new Headers(init?.headers).get('token') === 'demo-token-1') {
        return Response.json({ code: 401, msg: '请登录' });
      }
      return Response.json({
        code: 200,
        data: {
          page,
          pageSize,
          totalCount: rows.length,
          list: rows.slice((page - 1) * pageSize, page * pageSize),
        },
      });
    } finally {
      inflight -= 1;
    }
  });
  const rejectedConcurrency = await execute(client, 'market_order_list', { pageSize: 100, fetchAll: true, concurrency: 2 });
  assert.equal(rejectedConcurrency.isError, true);
  const job = payload(await execute(client, 'market_order_list', { pageSize: 100, fetchAll: true, maxPages: 1000 }));
  assert.equal(job.state, 'succeeded');
  assert.equal(refreshes, 1, 'concurrent 401 responses should share a single session renewal');
  assert.ok(maxInflight >= 2 && maxInflight <= 4, `expected bounded concurrent fetches, got maxInflight=${maxInflight}`);
  const jobResult = job.result as { rowCount: number; fetchedCount: number; totalCount: number; complete: boolean };
  assert.equal(jobResult.rowCount, rows.length);
  assert.equal(jobResult.fetchedCount, rows.length);
  assert.equal(jobResult.totalCount, rows.length);
  assert.equal(jobResult.complete, true);
  const stored = payload(await execute(client, 'jobs.read', { jobId: job.jobId, offset: 449, limit: 4 }));
  assert.equal(stored.storedRowCount, rows.length);
  assert.deepEqual(stored.list, rows.slice(449, 453));
}));

test('MCP previews and creates grouped orders once, preserving the receipt on partial failure', () => withCleanup(async (after) => {
  await isolate(after);
  const baseUrl = 'https://orders.invalid';
  const webhook = new URL('/cgi-bin/webhook/send?key=synthetic-key', 'https://qyapi.weixin.qq.com');
  process.env.ORDER_REVIEW_WEBHOOK_URL = webhook.href;
  let refreshes = 0;
  const session = {
    baseUrl,
    username: 'synthetic-user',
    token: 'synthetic-token',
    async getSession(rejected?: string): Promise<ErpSessionRef> {
      if (rejected) refreshes += 1;
      return { token: 'synthetic-token' };
    },
  };
  const client = await memoryClient(after, {
    auth: {
      requireSession: async () => session,
      status: () => ({ loggedIn: true }),
      close: async () => {},
    },
    waitMs: 5000,
  });
  const submitted: Array<Record<string, unknown>> = [];
  const notifications: string[] = [];
  const productRows = [
    { id: 11, sku: 'JY-PART', auction_site: 'JY' },
    { id: 12, sku: 'HX00000A', auction_site: 'HX' },
  ];
  let failOnHx = false;
  const fetchMock = mockFetch(after, async (url, options) => {
    if (String(url) === webhook.href) {
      assert.equal(options?.method, 'POST');
      const message = JSON.parse(String(options?.body)) as {
        msgtype: string;
        text: { content: string; mentioned_list: string[]; mentioned_mobile_list: string[] };
      };
      assert.deepEqual(message, {
        msgtype: 'text',
        text: { content: `${100 + submitted.length} 待审核`, mentioned_list: [], mentioned_mobile_list: [] },
      });
      notifications.push(message.text.content);
      return Response.json({ errcode: submitted.length === 2 ? 45009 : 0 });
    }
    assert.equal(new URL(String(url)).origin, baseUrl);
    const query = new URL(String(url)).searchParams;
    const route = query.get('r');
    const ok = (data: unknown) => Response.json({ code: 200, data });
    const page = (list: unknown[]) => ok({ list, totalCount: list.length });
    if (route === '/marketing/influencer-management/list') {
      assert.equal(query.get('erp_code'), 'DEMO-CUSTOMER');
      return page([{ id: 9, erp_code: 'DEMO-CUSTOMER', platform: 'TTK', country: 'US' }]);
    }
    if (route === '/products/game-product-list/index') return page(productRows.filter((row) => row.sku === query.get('sku')));
    if (route === '/products/product-basic/detail') return ok({ product_basic_info: { shipping_attribute: query.get('id') === '12' ? '14' : '1' } });
    assert.equal(route, '/marketing/market-order/save-hot-create');
    assert.equal(options?.method, 'POST');
    const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
    submitted.push(body);
    if (failOnHx && body.auction_site === 'HX') return Response.json({ code: 401, msg: '请登录' }, { status: 401 });
    return ok(100 + submitted.length);
  });
  const operation = 'market_order_create';
  const discovered = payload(await client.callTool({ name: 'erp_discover', arguments: { query: '创建订单' } }));
  assert.deepEqual(
    (discovered.operations as Array<{ name: string; effect: string }>).map(({ name, effect }) => [name, effect]),
    [[operation, 'write']],
  );
  const params = {
    influencerCode: 'DEMO-CUSTOMER',
    skus: ['JY-PART', 'HX00000A', ' JY-PART '],
    logistics: { JY: '4PX-LYT-R-QC' },
    cpf: 'TEST-CPF',
  };
  assert.equal((payload(await execute(client, operation, params)).error as { code: string }).code, 'REQUEST_ID_REQUIRED');
  assert.equal(fetchMock.mock.calls.length, 0);
  const preview = payload(await execute(client, operation, params, 'preview'));
  assert.equal(preview.state, 'succeeded');
  const previewData = (preview.result as {
    data: {
      dryRun: boolean;
      orders: Array<{ project: string; warehouse: string; logistic: string; hasBattery: boolean; items: unknown[] }>;
    };
  }).data;
  assert.equal(previewData.dryRun, true);
  assert.deepEqual(
    previewData.orders.map(({ project, warehouse, logistic, hasBattery, items }) =>
      [project, warehouse, logistic, hasBattery, items]),
    [
      ['JY', 'ZS', '4PX-LYT-R-QC', false, [{ sku: 'JY-PART', quantity: 2 }]],
      ['HX', 'HX', '4PX-LYT-RD', true, [{ sku: 'HX00000A', quantity: 1 }, { sku: 'HEE56V2', quantity: 1 }]],
    ],
  );
  assert.equal(submitted.length, 0);
  const bad = payload(await execute(client, operation, { ...params, skus: [...params.skus, 'MISSING'], dryRun: false }, 'missing'));
  assert.equal((bad.error as { code: string }).code, 'ORDER_PREPARATION_FAILED');
  assert.equal(submitted.length, 0);

  const write = { ...params, dryRun: false };
  const [first, retry] = (await Promise.all([
    execute(client, operation, write, 'submit-1'),
    execute(client, operation, write, 'submit-1'),
  ])).map(payload);
  assert.equal(first.jobId, retry.jobId);
  const saved = payload(await execute(client, 'jobs.status', { jobId: first.jobId }));
  const savedData = (saved.result as { data: { orderIds: string[]; orders: Array<{ reviewNotification: string }> } }).data;
  assert.deepEqual(savedData.orderIds, ['101', '102']);
  assert.deepEqual(savedData.orders.map((order) => order.reviewNotification), ['sent', 'failed']);
  assert.deepEqual(notifications, ['101 待审核', '102 待审核']);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].qty_string, '2');
  assert.equal(submitted[0].cpf, 'TEST-CPF');
  assert.equal(submitted[1].sku_string, 'HX00000A,HEE56V2');
  assert.match(String(submitted[1].descript), /HX00\*1/);
  const record = await fs.readFile(path.join(process.env.NEW_ERP_EXPORT_DIR!, '.mcp-jobs', String(first.jobId), 'job.json'), 'utf8');
  assert.doesNotMatch(record, /TEST-CPF|synthetic-token|synthetic-key/);

  failOnHx = true;
  const failedCall = await execute(client, operation, write, 'submit-2');
  const failed = payload(failedCall);
  assert.equal(failedCall.isError, true);
  assert.equal((failed.error as { code: string }).code, 'ORDER_RESULT_UNCERTAIN');
  assert.deepEqual(failed.progress, {
    stage: 'submitting',
    project: 'HX',
    orders: [{ project: 'JY', orderId: '103', logistic: '4PX-LYT-R-QC', reviewNotification: 'sent' }],
  });
  const failedReplay = payload(await execute(client, operation, write, 'submit-2'));
  assert.equal(failedReplay.jobId, failed.jobId);
  assert.equal(submitted.length, 4);
  assert.deepEqual(notifications, ['101 待审核', '102 待审核', '103 待审核']);
  assert.equal(refreshes, 0);
}));

test('MCP market_order_export saves private XLSX artifact, deduplicates requestId and surfaces EXPORT_BUSY', () => withCleanup(async (after) => {
  await isolate(after);
  saveSession({ baseUrl: 'https://orders.invalid', username: 'demo', token: 'demo-token', expireTime: 4102444800 });
  let submitted: { export_field_basic: string[]; export_field_product_info: string[]; [key: string]: unknown } | null = null;
  let busy = false;
  let submitCount = 0;
  mockFetch(after, async (input, init) => {
    const url = new URL(String(input));
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      if (!submitted) return Response.json({ code: 200, data: { list: [] } });
      return Response.json({
        code: 200,
        data: {
          list: [{
            id: '777',
            route_url: 'marketing/market-order/export',
            start_date: '2026-12-23 00:00:00',
            end_date: '2026-12-23 23:59:59',
            extension: 'xlsx',
            field_selects: [...submitted.export_field_basic, ...submitted.export_field_product_info].join(','),
            add_condition: JSON.stringify({ ...submitted, type: 1 }),
            status: '3',
          }],
        },
      });
    }
    if (route === '/marketing/market-order/export') {
      submitCount += 1;
      if (busy) return Response.json({ code: 200, data: { msg: '已存在下载任务，请勿重复操作' } });
      submitted = JSON.parse(String(init?.body)) as typeof submitted;
      return Response.json({ code: 200, data: { msg: '添加下载任务成功，请稍后到下载中心查看' } });
    }
    assert.equal(route, '/settings/download-center/download-file');
    assert.equal(url.searchParams.get('id'), '777');
    return new Response('PK-mcp-market-orders', {
      headers: { 'content-disposition': 'attachment; filename=market-orders.xlsx' },
    });
  });

  const client = await memoryClient(after, { waitMs: 5000 });
  const params = {
    startDate: '2026-12-23',
    endDate: '2026-12-23',
    mergeCells: false,
    fields: ['id', 'transaction_id', 'sku_str'],
  };
  const missingReqId = await execute(client, 'market_order_export', params);
  assert.equal(missingReqId.isError, true);

  const job = payload(await execute(client, 'market_order_export', params, 'market-export-001'));
  assert.equal(job.state, 'succeeded');
  const jobResult = job.result as { taskId: string; artifact: { mediaType: string; path: string } };
  assert.equal(jobResult.taskId, '777');
  assert.equal(jobResult.artifact.mediaType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(await fs.readFile(jobResult.artifact.path, 'utf8'), 'PK-mcp-market-orders');
  assert.equal((await fs.stat(jobResult.artifact.path)).mode & 0o777, 0o600);

  const replay = payload(await execute(client, 'market_order_export', params, 'market-export-001'));
  assert.equal(replay.jobId, job.jobId);
  assert.equal(submitCount, 1);

  busy = true;
  const busyJob = payload(await execute(client, 'market_order_export', params, 'market-export-002'));
  assert.equal(busyJob.state, 'failed');
  assert.match((busyJob.error as { message: string }).message, /running market order export/);
}));
