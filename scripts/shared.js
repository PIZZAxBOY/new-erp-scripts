const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { readSession, sessionExpired } = require('./local-session.js');
const erpContext = new AsyncLocalStorage();

function redactSensitiveText(value, secrets = []) {
  const known = [...secrets, process.env.NEW_ERP_USERNAME, process.env.NEW_ERP_PASSWORD, process.env.NEW_ERP_TOKEN];
  known.push(erpContext.getStore()?.token);
  try {
    const session = readSession();
    known.push(session?.token, session?.username);
  } catch {}
  // Read directly so malformed configuration cannot trigger recursive error handling.
  try {
    const config = JSON.parse(fs.readFileSync(configFilePath(), 'utf8'));
    known.push(config?.username, config?.password, config?.token);
  } catch {}
  let text = String(value ?? '');
  const variants = known.filter((secret) => secret !== undefined && secret !== null && String(secret) !== '')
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
    .replace(/(["']?(?:username|password|passwd|token|access_token|refresh_token|api[_-]?key|secret|authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi,
      '$1[REDACTED]');
}

class ErpError extends Error {
  constructor(message, exitCode = 1) {
    super(redactSensitiveText(message));
    this.exitCode = exitCode;
  }
}

class ArgumentError extends ErpError {}

class AuthRequiredError extends ErpError {
  constructor(host, message) {
    super(`${message} (${host})`);
    this.host = host;
  }
}

class CommandExecutionError extends ErpError {}

class EmptyResultError extends ErpError {
  constructor(command, message) {
    super(`${command}: ${message}`);
  }
}

function configFilePath() {
  const configuredPath = String(process.env.NEW_ERP_CONFIG ?? '').trim();
  return configuredPath ? path.resolve(process.cwd(), configuredPath) : path.resolve(process.cwd(), 'config.json');
}

function readConfig() {
  const filename = configFilePath();
  if (!fs.existsSync(filename)) {
    if (String(process.env.NEW_ERP_CONFIG ?? '').trim()) {
      throw new CommandExecutionError(`ERP config file not found: ${filename}`);
    }
    return {};
  }
  try {
    const config = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('config must be a JSON object');
    }
    return config;
  } catch {
    throw new CommandExecutionError('failed to read ERP config: expected a readable JSON object');
  }
}

function configuredValue(environmentName, configName) {
  const environmentValue = String(process.env[environmentName] ?? '').trim();
  if (environmentValue) return environmentValue;
  return String(readConfig()[configName] ?? '').trim();
}

function normalizeBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new ArgumentError('NEW_ERP_BASE_URL is required');

  let parsed;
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

function getBaseUrl() {
  const context = erpContext.getStore();
  return normalizeBaseUrl(context ? context.baseUrl
    : configuredValue('NEW_ERP_BASE_URL', 'baseUrl') || readSession()?.baseUrl);
}

function withErpContext(context, operation) {
  const signal = context.signal === undefined ? erpContext.getStore()?.signal : (context.signal || undefined);
  return erpContext.run({
    baseUrl: normalizeBaseUrl(context.baseUrl),
    token: context.token,
    getSession: context.getSession,
    signal,
  }, operation);
}

function getErpSignal() {
  return erpContext.getStore()?.signal;
}

function combineSignals(...signals) {
  const unique = signals.filter((item, index, list) => item && list.indexOf(item) === index);
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function resolveImageUrl(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    let url;
    try {
      url = new URL(value.trim(), `${getBaseUrl()}/`);
    } catch {
      continue;
    }
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  }
  return null;
}

function requiredString(value, label) {
  const text = String(value ?? '').trim();
  if (!text) throw new ArgumentError(`${label} is required`);
  return text;
}

function positiveInteger(value, defaultValue, label, maxValue = null) {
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

function asNumberOrNull(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function erpFetch(url, options = {}, { json = false, retryAuth = true } = {}) {
  const context = erpContext.getStore();
  const signal = combineSignals(options.signal, context?.signal);
  const fetchOptions = signal === options.signal ? options : { ...options, signal };
  const headers = new Headers(options.headers);
  if (signal?.aborted) throw signal.reason;
  if (!context?.getSession || !headers.has('token')) return fetch(url, fetchOptions);
  if (new URL(url).origin !== new URL(context.baseUrl).origin) throw new CommandExecutionError('ERP account request origin does not match.');
  async function send(session) {
    context.token = session.token;
    headers.set('token', session.token);
    return fetch(url, { ...fetchOptions, headers });
  }
  const session = await awaitWithSignal(context.getSession(), signal);
  if (signal?.aborted) throw signal.reason;
  const response = await send(session);
  if (!retryAuth) return response;
  let rejected = response.status === 401;
  if (!rejected && (json || /application\/json/i.test(response.headers.get('content-type') || ''))) {
    const value = await response.clone().json().catch(() => null);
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

async function requestJson(url, { method = 'GET', headers = {}, body = undefined,
  label = 'new-erp request', timeoutMs = 120_000, signal, retryAuth = true } = {}) {
  let response;
  let responseText;
  const baseUrl = getBaseUrl();
  const timeout = positiveInteger(timeoutMs, 120_000, 'timeoutMs');
  const secrets = [];
  const headerEntries = headers instanceof Headers ? headers.entries() : Object.entries(headers);
  for (const [name, value] of headerEntries) {
    if (/^(token|authorization|cookie|x-api-key)$/i.test(name)) {
      secrets.push(value);
      if (/^authorization$/i.test(name)) secrets.push(value.replace(/^(Bearer|Basic)\s+/i, ''));
    }
  }
  try {
    const credentials = JSON.parse(body);
    secrets.push(credentials?.username, credentials?.password, credentials?.token);
  } catch {}
  const safe = (text) => redactSensitiveText(text, secrets);
  const requestSignal = combineSignals(signal, erpContext.getStore()?.signal, AbortSignal.timeout(timeout));
  try {
    const options = {
      method,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0',
        Referer: `${baseUrl}/`,
        ...headers,
      },
      body,
      redirect: 'error',
      signal: requestSignal,
    };
    response = await erpFetch(url, options, { json: true, retryAuth });
    responseText = await response.text();
  } catch (error) {
    if (error?.code === 'LOGIN_REQUIRED') throw error;
    const causeMessage = error?.cause?.message || error?.cause?.code || '';
    const message = [error?.message || String(error), causeMessage]
      .filter((item, index, items) => item && items.indexOf(item) === index)
      .join(': ');
    throw new CommandExecutionError(safe(`${label} failed: ${message}`));
  }

  let json;
  try {
    json = JSON.parse(responseText);
  } catch (error) {
    throw new CommandExecutionError(safe(`${label} returned non-JSON response: HTTP ${response.status}`));
  }

  if (response.status === 401 || Number(json?.code) === 401 || /请登录/.test(String(json?.msg ?? ''))) {
    throw new AuthRequiredError(new URL(url).host, safe(json?.msg || `${label} requires login`));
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

async function loginToken({ username, password, signal }) {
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
    token,
    expireTime: json?.data?.expire_time ?? null,
    userId: json?.data?.user_id ?? null,
  };
}

function getTokenFromArgs(args) {
  const context = erpContext.getStore();
  if (context) {
    if (!context.token) throw new AuthRequiredError('local session', 'Use erp_execute with operation auth.login to create a saved session');
    return context.token;
  }
  const token = String(args.token ?? '').trim() || configuredValue('NEW_ERP_TOKEN', 'token');
  if (token) return token;
  const session = readSession();
  if (!session) return null;
  const baseUrl = getBaseUrl();
  if (normalizeBaseUrl(session.baseUrl) !== baseUrl || sessionExpired(session)) {
    throw new AuthRequiredError(new URL(baseUrl).host, 'Saved ERP session does not match this URL or has expired; use auth.login through erp_execute');
  }
  return session.token;
}

async function resolveToken(args = {}) {
  return getTokenFromArgs(args) || (await loginToken(args)).token;
}

async function fetchCatalogRows(token) {
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', '/products/game-product-list/selected-options');
  const json = await requestJson(url.href, {
    label: 'new-erp catalog selected-options',
    headers: { token },
  });
  const rows = [];
  const walk = (nodes) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      rows.push(node);
      walk(node?.son);
    }
  };
  walk(json?.data?.catalog_list);
  return rows;
}

function parseIdList(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const ids = [...new Set(text.split(/[\s,，;；|]+/).map((item) => item.trim()).filter(Boolean))];
  if (ids.some((id) => !/^\d+$/.test(id))) {
    throw new ArgumentError(`${label} must be numeric id list, separated by comma/space`);
  }
  return ids.join(',');
}

const BROWSER_CATALOG_GROUPS = {
  '1674': ['1674', '1675', '1677', '1676', '512', '490'],
};

function expandCatalogIds(value, catalogRows = []) {
  const parsed = parseIdList(value, 'catalogId');
  if (!parsed) return null;
  const ids = parsed.split(',');
  if (ids.length > 1) return parsed;

  const children = catalogRows.reduce((map, row) => {
    const parentId = String(row?.parent ?? '').trim();
    const childId = String(row?.id ?? '').trim();
    if (!parentId || !childId) return map;
    if (!map.has(parentId)) map.set(parentId, []);
    map.get(parentId).push(childId);
    return map;
  }, new Map());
  const seen = new Set();
  const expandedIds = [];
  const add = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    expandedIds.push(id);
  };
  const walk = (id) => {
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

function catalogNamesForIds(value, catalogRows = []) {
  if (!value) return null;
  const ids = new Set(value.split(','));
  return new Set(
    catalogRows
      .filter((row) => ids.has(String(row?.id ?? '').trim()))
      .map((row) => String(row?.name_cn ?? '').trim())
      .filter(Boolean),
  );
}

module.exports = {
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
