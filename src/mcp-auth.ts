import { readSession, removeSession, sessionExpired, type LocalSession } from './local-session.ts';
import { getBaseUrl, normalizeBaseUrl } from './shared.ts';
import { runBrowserLogin, type RunBrowserLoginOptions } from './login-browser.ts';

export interface AuthError extends Error {
  code: string;
}

export interface AuthLoginPending {
  state: 'login_pending';
  url: string;
  expiresInSeconds: number;
}

export interface AuthStatus {
  state: 'login_pending' | 'authenticated' | 'login_required';
  loggedIn: boolean;
  baseUrl?: string;
  username?: string;
  expireTime?: string | number | null;
  url?: string;
  message?: string;
}

export interface CreateAuthOptions {
  openBrowser?: RunBrowserLoginOptions['openBrowser'];
  browserTimeoutMs?: number;
}

export interface LocalAuth {
  login(): Promise<AuthLoginPending>;
  status(): AuthStatus;
  logout(): Promise<AuthStatus>;
  requireSession(): LocalSession;
  close(): Promise<void>;
}

interface PendingAttempt {
  controller: AbortController;
  ready: Promise<AuthLoginPending>;
  url: string | undefined;
  done: Promise<void> | undefined;
}

function loginRequired(): AuthError {
  return Object.assign(new Error('ERP 尚未登录或会话已失效'), { code: 'LOGIN_REQUIRED' });
}

export function createAuth({ openBrowser, browserTimeoutMs = 300_000 }: CreateAuthOptions = {}): LocalAuth {
  let pending: PendingAttempt | undefined;
  let closed = false;
  let lastMessage: string | undefined;

  function requireSession(): LocalSession {
    let session: LocalSession | null;
    try {
      session = readSession();
    } catch {
      throw loginRequired();
    }
    if (!session || sessionExpired(session)) throw loginRequired();
    try {
      normalizeBaseUrl(session.baseUrl);
    } catch {
      throw loginRequired();
    }
    return session;
  }

  function status(): AuthStatus {
    let session: LocalSession | undefined;
    try {
      session = requireSession();
    } catch {}
    return {
      state: pending ? 'login_pending' : session ? 'authenticated' : 'login_required',
      loggedIn: Boolean(session),
      ...(session ? { baseUrl: session.baseUrl, username: session.username, expireTime: session.expireTime } : {}),
      ...(pending?.url ? { url: pending.url } : {}),
      ...(lastMessage ? { message: lastMessage } : {}),
    };
  }

  async function login(): Promise<AuthLoginPending> {
    if (closed) throw Object.assign(new Error('MCP 登录服务已关闭'), { code: 'SERVICE_CLOSED' });
    if (pending) return pending.ready;
    let baseUrl = '';
    let username = '';
    try {
      baseUrl = getBaseUrl();
    } catch {}
    try {
      username = readSession()?.username || '';
    } catch {}
    const controller = new AbortController();
    let resolveReady!: (value: AuthLoginPending) => void;
    let rejectReady!: (reason?: unknown) => void;
    const ready = new Promise<AuthLoginPending>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const attempt: PendingAttempt = { controller, ready, url: undefined, done: undefined };
    pending = attempt;
    lastMessage = undefined;
    attempt.done = runBrowserLogin({
      defaults: { baseUrl, username },
      signal: controller.signal,
      timeoutMs: browserTimeoutMs,
      ...(openBrowser === undefined ? {} : { openBrowser }),
      onReady(url) {
        attempt.url = url;
        resolveReady({ state: 'login_pending', url, expiresInSeconds: Math.ceil(browserTimeoutMs / 1000) });
      },
    }).then(
      () => {
        lastMessage = undefined;
      },
      () => {
        lastMessage = '网页登录未完成；可重新启动登录。';
        rejectReady(Object.assign(new Error('无法完成本机网页登录，请重试'), { code: 'LOGIN_INCOMPLETE' }));
      },
    ).finally(() => {
      if (pending === attempt) pending = undefined;
    });
    return ready;
  }

  async function stopPending(): Promise<void> {
    const attempt = pending;
    if (attempt) {
      attempt.controller.abort();
      await attempt.done;
    }
  }

  async function logout(): Promise<AuthStatus> {
    await stopPending();
    removeSession();
    lastMessage = undefined;
    return status();
  }

  async function close(): Promise<void> {
    closed = true;
    await stopPending();
  }

  return { login, status, logout, requireSession, close };
}
