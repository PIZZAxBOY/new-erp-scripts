import {
  ArgumentError,
  CommandExecutionError,
  getErpSignal,
  loginToken,
  normalizeBaseUrl,
  redactSensitiveText,
  withErpContext,
  type ErpContextInput,
  type ErpSessionRef,
} from './shared.ts';
import { sessionExpired } from './local-session.ts';
import { ownerOf } from './mcp-job-store.ts';
import { createCredentialAccounts } from './remote-accounts.ts';
import {
  abortErrorFromSignal,
  combineAbortSignals,
  sleepWithSignal,
  throwIfAborted,
} from './export-center.ts';

export interface PasswordAccountCredential {
  baseUrl: string;
  username: string;
  password: string;
}

export interface TokenAccountCredential {
  baseUrl: string;
  token: string;
  username?: string;
  userId?: string | number | null;
}

export type AccountPoolCredential = PasswordAccountCredential | TokenAccountCredential;

export interface AccountPoolSession extends ErpContextInput {
  id: string;
  baseUrl: string;
  token?: string;
  username?: string;
  userId?: string | number | null;
  getSession?: (rejectedToken?: string) => Promise<ErpSessionRef>;
}

export interface CreateAccountPoolOptions {
  credentialFiles?: string[];
  accounts?: AccountPoolCredential[];
  getSessions?: () => Promise<ErpContextInput[]> | ErpContextInput[];
  maxParallelExports?: number;
  minSubmitIntervalMs?: number;
  maxConcurrentScansPerAccount?: number;
  maxTotalConcurrentScans?: number;
  isActive?: () => boolean;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ExportLeaseContext {
  session: AccountPoolSession;
  accountIndex: number;
  accountId: string;
  beforeSubmit: () => Promise<void>;
}

export interface ExportLease extends ExportLeaseContext {
  release: () => void;
}

export interface RunExportOptions {
  signal?: AbortSignal;
}

export interface ErpAccountPool {
  readonly maxParallelExports: number;
  readonly minSubmitIntervalMs: number;
  readonly maxConcurrentScansPerAccount: number;
  readonly maxTotalConcurrentScans: number;
  sessions(signal?: AbortSignal): Promise<AccountPoolSession[]>;
  size(): Promise<number>;
  beforeSubmit(signal?: AbortSignal): Promise<void>;
  acquireExportLease(options?: RunExportOptions): Promise<ExportLease>;
  runExport<T>(operation: (context: ExportLeaseContext) => Promise<T>, options?: RunExportOptions): Promise<T>;
  pickQuerySession(index: number, signal?: AbortSignal): Promise<AccountPoolSession>;
  nextScanOffset(): number;
  close(): void;
}

const DEFAULT_MAX_PARALLEL_EXPORTS = 4;
const MAX_PARALLEL_EXPORTS_LIMIT = 32;
const DEFAULT_MIN_SUBMIT_INTERVAL_MS = 3_000;
const DEFAULT_MAX_SCANS_PER_ACCOUNT = 1;
const MAX_SCANS_PER_ACCOUNT_LIMIT = 4;
const MAX_TOTAL_SCANS_LIMIT = 32;

function normalizeBoundedInt(value: unknown, fallback: number, min: number, max: number, label: string): number {
  const actual = value === undefined ? fallback : value;
  if (typeof actual !== 'number' || !Number.isInteger(actual) || actual < min || actual > max) {
    throw new ArgumentError(`${label} must be an integer between ${min} and ${max}`);
  }
  return actual;
}

function normalizeNonNegativeInt(value: unknown, fallback: number, label: string): number {
  const actual = value === undefined ? fallback : value;
  if (typeof actual !== 'number' || !Number.isInteger(actual) || actual < 0) {
    throw new ArgumentError(`${label} must be a non-negative integer`);
  }
  return actual;
}

function authError(message = 'ERP account login failed'): Error & { code: 'LOGIN_REQUIRED' } {
  return Object.assign(new CommandExecutionError(message), { code: 'LOGIN_REQUIRED' as const });
}

function sessionIdFor(session: ErpContextInput, index: number): string {
  const rec = session as {
    baseUrl: string;
    username?: string;
    userId?: string | number | null;
    token?: string;
  };
  const base = normalizeBaseUrl(rec.baseUrl);
  if (rec.userId !== undefined && rec.userId !== null && String(rec.userId).trim() !== '') {
    return ownerOf({ baseUrl: base, userId: rec.userId, username: rec.username });
  }
  if (typeof rec.username === 'string' && rec.username.trim()) {
    return ownerOf({ baseUrl: base, username: rec.username.trim() });
  }
  if (typeof rec.token === 'string' && rec.token.trim()) {
    return `${base}#slot-${index}`;
  }
  return `${base}#slot-${index}`;
}

function isPasswordCredential(account: AccountPoolCredential): account is PasswordAccountCredential {
  return 'password' in account && typeof account.password === 'string';
}

function createMemoryAccounts(accounts: AccountPoolCredential[]): {
  sessions: (signal?: AbortSignal) => Promise<AccountPoolSession[]>;
  close: () => void;
} {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new ArgumentError('accounts must be a non-empty array');
  }

  let sharedOrigin: string | null = null;
  const seenKeys = new Set<string>();
  const controller = new AbortController();
  let closed = false;

  const resolvers = accounts.map((rawAccount, index) => {
    if (!rawAccount || typeof rawAccount !== 'object') {
      throw new ArgumentError(`accounts[${index}] must be an object`);
    }
    const baseUrl = normalizeBaseUrl(rawAccount.baseUrl);
    const origin = new URL(baseUrl).origin;
    if (sharedOrigin === null) sharedOrigin = origin;
    else if (sharedOrigin !== origin) {
      throw new ArgumentError('all accounts in a pool must share the same origin');
    }

    if (isPasswordCredential(rawAccount)) {
      const username = typeof rawAccount.username === 'string' ? rawAccount.username.trim() : '';
      const password = rawAccount.password;
      if (!username || !password) {
        throw new ArgumentError(`accounts[${index}] requires non-empty username and password`);
      }
      const dedupeKey = `user:${username.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) {
        throw new ArgumentError(`duplicate account username in pool: ${username}`);
      }
      seenKeys.add(dedupeKey);

      type AuthenticatedPoolSession = AccountPoolSession & { token: string; expireTime?: string | number | null };
      let cached: AuthenticatedPoolSession | undefined;
      let pending: Promise<AuthenticatedPoolSession> | undefined;
      let identity: string | undefined;
      let retryAfter = 0;

      const getSession = async (rejectedToken?: string): Promise<AuthenticatedPoolSession> => {
        if (closed) throw authError('Account pool is closed');
        if (
          cached
          && cached.token
          && !sessionExpired({ expireTime: cached.expireTime ?? null })
          && (rejectedToken === undefined || cached.token !== rejectedToken)
        ) {
          return cached;
        }
        if (pending) return pending;
        if (Date.now() < retryAfter) {
          throw authError('ERP account login is temporarily backed off after a recent failure');
        }
        pending = (async () => {
          try {
            const loggedIn = await withErpContext({ baseUrl, signal: null }, () =>
              loginToken({
                username,
                password,
                signal: controller.signal,
              }),
            );
            const nextIdentity = ownerOf({ baseUrl, username: loggedIn.username, userId: loggedIn.userId });
            if (closed || sessionExpired({ expireTime: loggedIn.expireTime }) || (identity && identity !== nextIdentity)) {
              throw authError();
            }
            identity = nextIdentity;
            const nextSession: AuthenticatedPoolSession = {
              id: nextIdentity,
              baseUrl,
              username: loggedIn.username,
              userId: loggedIn.userId,
              token: loggedIn.token,
              expireTime: loggedIn.expireTime,
              getSession,
            };
            cached = nextSession;
            retryAfter = 0;
            return nextSession;
          } catch (error) {
            cached = undefined;
            retryAfter = Date.now() + 5_000;
            const safeMsg = redactSensitiveText(
              error instanceof Error ? error.message : 'ERP account login failed',
              [username, password],
            );
            throw authError(safeMsg);
          } finally {
            pending = undefined;
          }
        })();
        return pending;
      };

      return { resolve: (signal?: AbortSignal) => awaitWithAbort(getSession(), signal) };
    }

    const token = typeof rawAccount.token === 'string' ? rawAccount.token.trim() : '';
    if (!token) {
      throw new ArgumentError(`accounts[${index}] requires a non-empty token or username/password`);
    }
    const username = typeof rawAccount.username === 'string' && rawAccount.username.trim()
      ? rawAccount.username.trim()
      : undefined;
    const userId = rawAccount.userId ?? null;
    const dedupeKey = username
      ? `user:${username.toLowerCase()}`
      : userId !== null
        ? `uid:${String(userId)}`
        : `token:${token}`;
    if (seenKeys.has(dedupeKey)) {
      throw new ArgumentError('all accounts in a pool must have distinct identities');
    }
    seenKeys.add(dedupeKey);

    const id = username || userId !== null
      ? ownerOf({ baseUrl, username, userId })
      : `${baseUrl}#token-${index}`;

    const staticSession: AccountPoolSession = {
      id,
      baseUrl,
      token,
      ...(username ? { username } : {}),
      ...(userId !== null ? { userId } : {}),
    };
    return {
      resolve: async (signal?: AbortSignal): Promise<AccountPoolSession> => {
        if (closed) throw authError('Account pool is closed');
        throwIfAborted(signal, 'Account pool session resolution aborted');
        return staticSession;
      },
    };
  });

  return {
    async sessions(signal?: AbortSignal): Promise<AccountPoolSession[]> {
      if (closed) throw authError('Account pool is closed');
      throwIfAborted(signal, 'Account pool session resolution aborted');
      const values = await Promise.all(resolvers.map((entry) => entry.resolve(signal)));
      if (new Set(values.map((item) => item.id)).size !== values.length) {
        throw authError('Account pool resolved duplicate account identities');
      }
      return values;
    },
    close(): void {
      closed = true;
      controller.abort();
    },
  };
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErrorFromSignal(signal, 'Account pool operation aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortErrorFromSignal(signal, 'Account pool operation aborted'));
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

interface ExportWaiter {
  grant(session: AccountPoolSession, accountIndex: number): boolean;
  reject(error: Error): void;
}

export function createAccountPool(options: CreateAccountPoolOptions): ErpAccountPool {
  if (!options || typeof options !== 'object') {
    throw new ArgumentError('createAccountPool requires an options object');
  }
  const sourceCount =
    Number(options.credentialFiles !== undefined)
    + Number(options.accounts !== undefined)
    + Number(options.getSessions !== undefined);
  if (sourceCount !== 1) {
    throw new ArgumentError('Provide exactly one of credentialFiles, accounts, or getSessions');
  }

  const maxParallelExports = normalizeBoundedInt(
    options.maxParallelExports,
    DEFAULT_MAX_PARALLEL_EXPORTS,
    1,
    MAX_PARALLEL_EXPORTS_LIMIT,
    'maxParallelExports',
  );
  const minSubmitIntervalMs = normalizeNonNegativeInt(
    options.minSubmitIntervalMs,
    DEFAULT_MIN_SUBMIT_INTERVAL_MS,
    'minSubmitIntervalMs',
  );
  const maxConcurrentScansPerAccount = normalizeBoundedInt(
    options.maxConcurrentScansPerAccount,
    DEFAULT_MAX_SCANS_PER_ACCOUNT,
    1,
    MAX_SCANS_PER_ACCOUNT_LIMIT,
    'maxConcurrentScansPerAccount',
  );
  const maxTotalConcurrentScans = normalizeBoundedInt(
    options.maxTotalConcurrentScans,
    maxParallelExports,
    1,
    MAX_TOTAL_SCANS_LIMIT,
    'maxTotalConcurrentScans',
  );

  const isActive = options.isActive ?? (() => true);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepWithSignal;

  let closed = false;
  let closeSource: () => void = () => {};
  let loadSessions: (signal?: AbortSignal) => Promise<AccountPoolSession[]>;

  if (options.credentialFiles !== undefined) {
    if (!Array.isArray(options.credentialFiles) || options.credentialFiles.length === 0) {
      throw new ArgumentError('credentialFiles must be a non-empty array');
    }
    const credAccounts = createCredentialAccounts({ credentialFiles: options.credentialFiles });
    closeSource = () => credAccounts.close();
    loadSessions = async (signal?: AbortSignal) => {
      const list = await awaitWithAbort(credAccounts.sessions(), signal);
      return list.map((item, idx) => ({
        ...item,
        id: sessionIdFor(item, idx),
      }));
    };
  } else if (options.accounts !== undefined) {
    const memAccounts = createMemoryAccounts(options.accounts);
    closeSource = () => memAccounts.close();
    loadSessions = (signal?: AbortSignal) => memAccounts.sessions(signal);
  } else {
    const getter = options.getSessions!;
    loadSessions = async (signal?: AbortSignal) => {
      const raw = await awaitWithAbort(Promise.resolve(getter()), signal);
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new CommandExecutionError('Account pool: no ERP account is configured');
      }
      let origin: string | null = null;
      const mapped = raw.map((item, idx) => {
        const baseUrl = normalizeBaseUrl(item.baseUrl);
        const itemOrigin = new URL(baseUrl).origin;
        if (origin === null) origin = itemOrigin;
        else if (origin !== itemOrigin) {
          throw new CommandExecutionError('Account pool: all ERP accounts must share one origin');
        }
        const extra = item as { username?: string; userId?: string | number | null };
        return {
          ...item,
          baseUrl,
          id: sessionIdFor(item, idx),
          ...(extra.username !== undefined ? { username: extra.username } : {}),
          ...(extra.userId !== undefined ? { userId: extra.userId } : {}),
        };
      });
      if (new Set(mapped.map((item) => item.id)).size !== mapped.length) {
        throw new CommandExecutionError('Account pool: ERP accounts must have distinct identities');
      }
      return mapped;
    };
  }

  let submitGate = Promise.resolve();
  let nextSubmitAt = 0;

  async function beforeSubmit(signal?: AbortSignal): Promise<void> {
    const effectiveSignal = combineAbortSignals(signal, getErpSignal());
    throwIfAborted(effectiveSignal, 'Account pool export submission aborted');
    if (closed || !isActive()) {
      throw new CommandExecutionError('Account pool: service is shutting down; no new export submitted');
    }
    let releaseTurn!: () => void;
    const prev = submitGate;
    submitGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    try {
      await awaitWithAbort(prev, effectiveSignal);
      if (closed || !isActive()) {
        throw new CommandExecutionError('Account pool: service is shutting down; no new export submitted');
      }
      while (minSubmitIntervalMs > 0 && now() < nextSubmitAt) {
        throwIfAborted(effectiveSignal, 'Account pool export submission aborted');
        await sleep(Math.max(1, nextSubmitAt - now()), effectiveSignal);
        if (closed || !isActive()) {
          throw new CommandExecutionError('Account pool: service is shutting down; no new export submitted');
        }
      }
      if (minSubmitIntervalMs > 0) {
        nextSubmitAt = now() + minSubmitIntervalMs;
      }
    } finally {
      releaseTurn();
    }
  }

  const busyAccounts = new Set<string>();
  const waiters: ExportWaiter[] = [];
  let nextExportCursor = 0;
  let scanOffsetCounter = 0;
  let lastKnownSessions: AccountPoolSession[] = [];

  function findIdleAccount(list: AccountPoolSession[]): { session: AccountPoolSession; index: number } | null {
    const limit = Math.min(list.length, maxParallelExports);
    if (busyAccounts.size >= limit) return null;
    for (let offset = 0; offset < list.length; offset += 1) {
      const idx = (nextExportCursor + offset) % list.length;
      const candidate = list[idx]!;
      if (!busyAccounts.has(candidate.id)) {
        nextExportCursor = (idx + 1) % list.length;
        return { session: candidate, index: idx };
      }
    }
    return null;
  }

  function drainWaitersWithList(list: AccountPoolSession[]): void {
    while (!closed && isActive() && waiters.length > 0) {
      const idle = findIdleAccount(list);
      if (!idle) break;
      const next = waiters.shift()!;
      busyAccounts.add(idle.session.id);
      if (!next.grant(idle.session, idle.index)) {
        busyAccounts.delete(idle.session.id);
      }
    }
  }

  function makeLease(session: AccountPoolSession, accountIndex: number, leaseSignal?: AbortSignal): ExportLease {
    let released = false;
    return {
      session,
      accountIndex,
      accountId: session.id,
      beforeSubmit: () => beforeSubmit(leaseSignal),
      release() {
        if (released) return;
        released = true;
        busyAccounts.delete(session.id);
        if (lastKnownSessions.length > 0) {
          drainWaitersWithList(lastKnownSessions);
        }
      },
    };
  }

  async function acquireExportLease(leaseOptions: RunExportOptions = {}): Promise<ExportLease> {
    const effectiveSignal = combineAbortSignals(leaseOptions.signal, getErpSignal());
    if (closed || !isActive()) {
      throw new CommandExecutionError('Account pool: pool is closed');
    }
    throwIfAborted(effectiveSignal, 'Account pool export lease aborted');
    const list = await loadSessions(effectiveSignal);
    lastKnownSessions = list;
    throwIfAborted(effectiveSignal, 'Account pool export lease aborted');
    if (closed || !isActive()) {
      throw new CommandExecutionError('Account pool: pool is closed');
    }

    const immediate = findIdleAccount(list);
    if (immediate) {
      busyAccounts.add(immediate.session.id);
      return makeLease(immediate.session, immediate.index, effectiveSignal);
    }

    return new Promise<ExportLease>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(abortErrorFromSignal(effectiveSignal!, 'Account pool export lease aborted'));
      };
      const waiter: ExportWaiter = {
        grant(session, accountIndex) {
          if (settled || effectiveSignal?.aborted || closed || !isActive()) return false;
          settled = true;
          effectiveSignal?.removeEventListener('abort', onAbort);
          resolve(makeLease(session, accountIndex, effectiveSignal));
          return true;
        },
        reject(error) {
          if (settled) return;
          settled = true;
          effectiveSignal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      waiters.push(waiter);
      effectiveSignal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function runExport<T>(
    operation: (context: ExportLeaseContext) => Promise<T>,
    runOptions: RunExportOptions = {},
  ): Promise<T> {
    const effectiveSignal = combineAbortSignals(runOptions.signal, getErpSignal());
    const lease = await acquireExportLease({ signal: effectiveSignal });
    try {
      return await withErpContext({ ...lease.session, signal: effectiveSignal }, () => operation(lease));
    } finally {
      lease.release();
    }
  }

  async function sessions(signal?: AbortSignal): Promise<AccountPoolSession[]> {
    const effectiveSignal = combineAbortSignals(signal, getErpSignal());
    if (closed) throw new CommandExecutionError('Account pool: pool is closed');
    return loadSessions(effectiveSignal);
  }

  async function size(): Promise<number> {
    return (await sessions()).length;
  }

  async function pickQuerySession(index: number, signal?: AbortSignal): Promise<AccountPoolSession> {
    const list = await sessions(signal);
    const normalized = ((index % list.length) + list.length) % list.length;
    return list[normalized]!;
  }

  function nextScanOffset(): number {
    const current = scanOffsetCounter;
    scanOffsetCounter = (scanOffsetCounter + 1) % 1_000_000;
    return current;
  }

  function close(): void {
    if (closed) return;
    closed = true;
    closeSource();
    const error = new CommandExecutionError('Account pool: pool is closed');
    while (waiters.length > 0) {
      waiters.shift()!.reject(error);
    }
  }

  return {
    maxParallelExports,
    minSubmitIntervalMs,
    maxConcurrentScansPerAccount,
    maxTotalConcurrentScans,
    sessions,
    size,
    beforeSubmit,
    acquireExportLease,
    runExport,
    pickQuerySession,
    nextScanOffset,
    close,
  };
}
