import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readSession, sessionExpired } from './local-session.ts';

export interface ErpSessionRef {
  token: string;
  baseUrl?: string;
  username?: string;
  userId?: string | number | null;
  expireTime?: string | number | null;
}

export interface ErpContextStore {
  baseUrl: string;
  token?: string;
  getSession?: (rejectedToken?: string) => Promise<ErpSessionRef>;
  signal?: AbortSignal;
}

export interface ErpContextInput {
  baseUrl: string;
  token?: string;
  getSession?: (rejectedToken?: string) => Promise<ErpSessionRef>;
  signal?: AbortSignal | null;
}

export interface RequestJsonOptions {
  method?: string;
  headers?: HeadersInit | Record<string, string>;
  body?: BodyInit | null;
  label?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  retryAuth?: boolean;
}

export interface LoginOptions {
  username?: string;
  password?: string;
  signal?: AbortSignal;
}

export interface LoginResult {
  username: string;
  token: string;
  expireTime: string | number | null;
  userId: string | number | null;
}

export interface AuthTokenArgs {
  token?: string | null;
  username?: string;
  password?: string;
  signal?: AbortSignal;
}

export interface CatalogRow {
  id?: string | number;
  parent?: string | number;
  name_cn?: string;
  son?: CatalogRow[];
  [key: string]: unknown;
}

const erpContext = new AsyncLocalStorage<ErpContextStore>();

export function redactSensitiveText(value: unknown, secrets: unknown[] = []): string {
  const known: unknown[] = [
    ...secrets,
    process.env.NEW_ERP_USERNAME,
    process.env.NEW_ERP_PASSWORD,
    process.env.NEW_ERP_TOKEN,
  ];
  known.push(erpContext.getStore()?.token);
  try {
    const session = readSession();
    known.push(session?.token, session?.username);
  } catch {}
  // Read directly so malformed configuration cannot trigger recursive error handling.
  try {
    const config = JSON.parse(fs.readFileSync(configFilePath(), 'utf8')) as Record<string, unknown>;
    known.push(config?.username, config?.password, config?.token);
  } catch {}
  let text = String(value ?? '');
  const variants = known
    .filter((secret) => secret !== undefined && secret !== null && String(secret) !== '')
    .flatMap((secret) => {
      const raw = String(secret);
      return [raw, encodeURIComponent(raw), JSON.stringify(raw).slice(1, -1)];
    });
  for (const secret of [...new Set(variants)].sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /(["']?(?:username|password|passwd|token|access_token|refresh_token|api[_-]?key|secret|authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi,
      '$1[REDACTED]',
    );
}

export class ErpError extends Error {
  exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(redactSensitiveText(message));
    this.exitCode = exitCode;
  }
}

export class ArgumentError extends ErpError {}

export class AuthRequiredError extends ErpError {
  host: string;

  constructor(host: string, message: string) {
    super(`${message} (${host})`);
    this.host = host;
  }
}

export class CommandExecutionError extends ErpError {}

export class EmptyResultError extends ErpError {
  constructor(command: string, message: string) {
    super(`${command}: ${message}`);
  }
}

function configFilePath(): string {
  const configuredPath = String(process.env.NEW_ERP_CONFIG ?? '').trim();
  return configuredPath ? path.resolve(process.cwd(), configuredPath) : path.resolve(process.cwd(), 'config.json');
}

function readConfig(): Record<string, unknown> {
  const filename = configFilePath();
  if (!fs.existsSync(filename)) {
    if (String(process.env.NEW_ERP_CONFIG ?? '').trim()) {
      throw new CommandExecutionError(`ERP config file not found: ${filename}`);
    }
    return {};
  }
  try {
    const config: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('config must be a JSON object');
    }
    return config as Record<string, unknown>;
  } catch {
    throw new CommandExecutionError('failed to read ERP config: expected a readable JSON object');
  }
}

function configuredValue(environmentName: string, configName: string): string {
  const environmentValue = String(process.env[environmentName] ?? '').trim();
  if (environmentValue) return environmentValue;
  return String(readConfig()[configName] ?? '').trim();
}

export function normalizeBaseUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new ArgumentError('NEW_ERP_BASE_URL is required');

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ArgumentError('NEW_ERP_BASE_URL must be a valid URL');
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new ArgumentError(`NEW_ERP_BASE_URL must use http or https, got: ${parsed.protocol}`);
  }
  if (parsed.search || parsed.hash) {
    throw new ArgumentError('NEW_ERP_BASE_URL must not include query parameters or a hash');
  }
  if (parsed.username || parsed.password) {
    throw new ArgumentError('NEW_ERP_BASE_URL must not include embedded credentials');
  }

  parsed.pathname = parsed.pathname.replace(/\/index\.php\/?$/i, '').replace(/\/+$/, '');
  return parsed.href.replace(/\/+$/, '');
}

export function getBaseUrl(): string {
  const context = erpContext.getStore();
  return normalizeBaseUrl(
    context
      ? context.baseUrl
      : configuredValue('NEW_ERP_BASE_URL', 'baseUrl') || readSession()?.baseUrl,
  );
}

export function withErpContext<T>(context: ErpContextInput, operation: () => T): T {
  const signal = context.signal === undefined ? erpContext.getStore()?.signal : (context.signal || undefined);
  return erpContext.run(
    {
      baseUrl: normalizeBaseUrl(context.baseUrl),
      token: context.token,
      getSession: context.getSession,
      signal,
    },
    operation,
  );
}

export function getErpSignal(): AbortSignal | undefined {
  return erpContext.getStore()?.signal;
}

function combineSignals(...signals: Array<AbortSignal | undefined | null>): AbortSignal | undefined {
  const unique = signals.filter(
    (item, index, list): item is AbortSignal => Boolean(item) && list.indexOf(item) === index,
  );
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function resolveImageUrl(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    let url: URL;
    try {
      url = new URL(value.trim(), `${getBaseUrl()}/`);
    } catch {
      continue;
    }
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  }
  return null;
}

export function requiredString(value: unknown, label: string): string {
  const text = String(value ?? '').trim();
  if (!text) throw new ArgumentError(`${label} is required`);
  return text;
}

export function positiveInteger(
  value: unknown,
  defaultValue: number,
  label: string,
  maxValue: number | null = null,
): number {
  const raw = value ?? defaultValue;
  const number = Number(raw);
  if (!Number.isInteger(number) || number <= 0) {
    throw new ArgumentError(`${label} must be a positive integer`);
  }
  if (maxValue !== null && number > maxValue) {
    throw new ArgumentError(`${label} must be <= ${maxValue}`);
  }
  return number;
}

export function asNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function erpFetch(
  url: string | URL,
  options: RequestInit = {},
  { json = false, retryAuth = true }: { json?: boolean; retryAuth?: boolean } = {},
): Promise<Response> {
  const context = erpContext.getStore();
  const signal = combineSignals(options.signal, context?.signal);
  const fetchOptions: RequestInit = signal === options.signal ? options : { ...options, signal };
  const headers = new Headers(options.headers);
  if (signal?.aborted) throw signal.reason;
  if (!context?.getSession || !headers.has('token')) return fetch(url, fetchOptions);
  if (new URL(String(url)).origin !== new URL(context.baseUrl).origin) {
    throw new CommandExecutionError('ERP account request origin does not match.');
  }
  async function send(session: ErpSessionRef): Promise<Response> {
    context!.token = session.token;
    headers.set('token', session.token);
    return fetch(url, { ...fetchOptions, headers });
  }
  const session = await awaitWithSignal(context.getSession(), signal);
  if (signal?.aborted) throw signal.reason;
  const response = await send(session);
  if (!retryAuth) return response;
  let rejected = response.status === 401;
  if (!rejected && (json || /application\/json/i.test(response.headers.get('content-type') || ''))) {
    const value = (await response.clone().json().catch(() => null)) as Record<string, unknown> | null;
    rejected = Number(value?.code) === 401 || /请登录/.test(String(value?.msg ?? ''));
  }
  if (!rejected) {
    if (signal?.aborted) {
      await response.body?.cancel().catch(() => {});
      throw signal.reason;
    }
    return response;
  }
  await response.body?.cancel().catch(() => {});
  if (signal?.aborted) throw signal.reason;
  const renewed = await awaitWithSignal(context.getSession(session.token), signal);
  if (signal?.aborted) throw signal.reason;
  return send(renewed);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function requestJson(
  url: string,
  {
    method = 'GET',
    headers = {},
    body = undefined,
    label = 'new-erp request',
    timeoutMs = 120_000,
    signal,
    retryAuth = true,
  }: RequestJsonOptions = {},
): Promise<any> {
  let response: Response;
  let responseText: string;
  const baseUrl = getBaseUrl();
  const timeout = positiveInteger(timeoutMs, 120_000, 'timeoutMs');
  const secrets: unknown[] = [];
  const headerEntries: Iterable<[string, string]> =
    headers instanceof Headers
      ? headers.entries()
      : Array.isArray(headers)
        ? headers
        : Object.entries(headers as Record<string, string>);
  for (const [name, value] of headerEntries) {
    if (/^(token|authorization|cookie|x-api-key)$/i.test(name)) {
      secrets.push(value);
      if (/^authorization$/i.test(name)) secrets.push(String(value).replace(/^(Bearer|Basic)\s+/i, ''));
    }
  }
  if (typeof body === 'string') {
    try {
      const credentials = JSON.parse(body) as Record<string, unknown>;
      secrets.push(credentials?.username, credentials?.password, credentials?.token);
    } catch {}
  }
  const safe = (text: string) => redactSensitiveText(text, secrets);
  const requestSignal = combineSignals(signal, erpContext.getStore()?.signal, AbortSignal.timeout(timeout));
  try {
    const mergedHeaders = new Headers({
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'Mozilla/5.0',
      Referer: `${baseUrl}/`,
    });
    for (const [name, value] of headerEntries) {
      if (value !== undefined && value !== null) mergedHeaders.set(name, String(value));
    }
    const options: RequestInit = {
      method,
      headers: mergedHeaders,
      body,
      redirect: 'error',
      signal: requestSignal,
    };
    response = await erpFetch(url, options, { json: true, retryAuth });
    responseText = await response.text();
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string; cause?: { message?: string; code?: string } } | null;
    if (err?.code === 'LOGIN_REQUIRED') throw error;
    const causeMessage = err?.cause?.message || err?.cause?.code || '';
    const message = [err?.message || String(error), causeMessage]
      .filter((item, index, items) => item && items.indexOf(item) === index)
      .join(': ');
    throw new CommandExecutionError(safe(`${label} failed: ${message}`));
  }

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(responseText) as Record<string, unknown>;
  } catch {
    throw new CommandExecutionError(safe(`${label} returned non-JSON response: HTTP ${response.status}`));
  }

  if (response.status === 401 || Number(json?.code) === 401 || /请登录/.test(String(json?.msg ?? ''))) {
    throw new AuthRequiredError(new URL(url).host, safe(String(json?.msg || `${label} requires login`)));
  }
  if (!response.ok) {
    const apiMessage = String(json?.msg ?? '').trim();
    throw new CommandExecutionError(safe(`${label} failed: HTTP ${response.status}${apiMessage ? `, msg=${apiMessage}` : ''}`));
  }
  if (json?.code !== undefined && Number(json.code) !== 200) {
    throw new CommandExecutionError(safe(`${label} failed: code=${json.code}, msg=${json.msg || ''}`));
  }

  return json;
}

export async function loginToken({ username, password, signal }: LoginOptions = {}): Promise<LoginResult> {
  const baseUrl = getBaseUrl();
  const loginURL = `${baseUrl}/index.php?r=/user/check-login`;
  const user = requiredString(username || configuredValue('NEW_ERP_USERNAME', 'username'), 'username');
  const pass = requiredString(password || configuredValue('NEW_ERP_PASSWORD', 'password'), 'password');

  const json = await requestJson(loginURL, {
    method: 'POST',
    label: 'ERP login',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ username: user, password: pass }),
    signal,
  });

  const token = json?.data?.token;
  if (!token) throw new AuthRequiredError(new URL(baseUrl).host, 'login succeeded but token is missing');
  return {
    username: user,
    token: String(token),
    expireTime: json?.data?.expire_time ?? null,
    userId: json?.data?.user_id ?? null,
  };
}

export function getTokenFromArgs(args: AuthTokenArgs = {}): string | null {
  const context = erpContext.getStore();
  if (context) {
    if (!context.token) {
      throw new AuthRequiredError('local session', 'Use erp_execute with operation auth.login to create a saved session');
    }
    return context.token;
  }
  const token = String(args.token ?? '').trim() || configuredValue('NEW_ERP_TOKEN', 'token');
  if (token) return token;
  const session = readSession();
  if (!session) return null;
  const baseUrl = getBaseUrl();
  if (normalizeBaseUrl(session.baseUrl) !== baseUrl || sessionExpired(session)) {
    throw new AuthRequiredError(
      new URL(baseUrl).host,
      'Saved ERP session does not match this URL or has expired; use auth.login through erp_execute',
    );
  }
  return session.token;
}

export async function resolveToken(args: AuthTokenArgs = {}): Promise<string> {
  const context = erpContext.getStore();
  if (context && !context.token && context.getSession) {
    const signal = combineSignals(args.signal, context.signal);
    const session = await awaitWithSignal(context.getSession(), signal);
    if (!session?.token) {
      throw new AuthRequiredError(new URL(context.baseUrl).host, 'ERP session did not provide a token');
    }
    context.token = session.token;
    return session.token;
  }
  return getTokenFromArgs(args) || (await loginToken(args)).token;
}

export async function fetchCatalogRows(token: string): Promise<CatalogRow[]> {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', '/products/game-product-list/selected-options');
  const json = await requestJson(url.href, {
    label: 'new-erp catalog selected-options',
    headers: { token },
  });
  const rows: CatalogRow[] = [];
  const walk = (nodes: unknown) => {
    for (const node of Array.isArray(nodes) ? (nodes as CatalogRow[]) : []) {
      rows.push(node);
      walk(node?.son);
    }
  };
  walk(json?.data?.catalog_list);
  return rows;
}

function parseIdList(value: unknown, label: string): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const ids = [...new Set(text.split(/[\s,，;；|]+/).map((item) => item.trim()).filter(Boolean))];
  if (ids.some((id) => !/^\d+$/.test(id))) {
    throw new ArgumentError(`${label} must be numeric id list, separated by comma/space`);
  }
  return ids.join(',');
}

const BROWSER_CATALOG_GROUPS: Record<string, string[]> = {
  '1674': ['1674', '1675', '1677', '1676', '512', '490'],
};

export function expandCatalogIds(value: unknown, catalogRows: CatalogRow[] = []): string | null {
  const parsed = parseIdList(value, 'catalogId');
  if (!parsed) return null;
  const ids = parsed.split(',');
  if (ids.length > 1) return parsed;

  const children = catalogRows.reduce((map, row) => {
    const parentId = String(row?.parent ?? '').trim();
    const childId = String(row?.id ?? '').trim();
    if (!parentId || !childId) return map;
    if (!map.has(parentId)) map.set(parentId, []);
    map.get(parentId)!.push(childId);
    return map;
  }, new Map<string, string[]>());
  const seen = new Set<string>();
  const expandedIds: string[] = [];
  const add = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    expandedIds.push(id);
  };
  const walk = (id: string) => {
    add(id);
    for (const child of children.get(id) ?? []) walk(child);
  };

  const rootId = ids[0];
  const browserGroup = BROWSER_CATALOG_GROUPS[rootId];
  if (browserGroup) {
    for (const id of browserGroup) add(id);
  } else {
    walk(rootId);
  }
  return expandedIds.join(',');
}

export function catalogNamesForIds(value: string | null | undefined, catalogRows: CatalogRow[] = []): Set<string> | null {
  if (!value) return null;
  const ids = new Set(value.split(','));
  return new Set(
    catalogRows
      .filter((row) => ids.has(String(row?.id ?? '').trim()))
      .map((row) => String(row?.name_cn ?? '').trim())
      .filter(Boolean),
  );
}

export const erpClient = {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  EmptyResultError,
  asNumberOrNull,
  catalogNamesForIds,
  expandCatalogIds,
  fetchCatalogRows,
  getBaseUrl,
  getErpSignal,
  getTokenFromArgs,
  loginToken,
  normalizeBaseUrl,
  positiveInteger,
  requestJson,
  redactSensitiveText,
  requiredString,
  resolveImageUrl,
  resolveToken,
  withErpContext,
  erpFetch,
};

export default erpClient;
