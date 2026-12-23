import fs from 'node:fs';
import path from 'node:path';
import { loginToken, normalizeBaseUrl, withErpContext, type ErpSessionRef } from './shared.ts';
import { sessionExpired } from './local-session.ts';
import { ownerOf } from './mcp-job-store.ts';

export interface AccountCredentials {
  baseUrl: string;
  username: string;
  password: string;
}

export interface CredentialSession extends ErpSessionRef {
  baseUrl: string;
  username: string;
  token: string;
  expireTime: string | number | null;
  userId: string | number | null;
  getSession: (rejectedToken?: string) => Promise<CredentialSession>;
}

export interface CredentialAccounts {
  sessions(): Promise<CredentialSession[]>;
  close(): void;
}

function authError(): Error & { code: 'LOGIN_REQUIRED' } {
  return Object.assign(new Error('Server ERP automatic login failed; check private account configuration.'), {
    code: 'LOGIN_REQUIRED' as const,
  });
}

export function readCredentials(filename: string): AccountCredentials {
  let descriptor: number | undefined;
  try {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error();
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)) || stat.size > 16 * 1024) {
      throw new Error();
    }
    const value: unknown = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    if (
      !value
      || typeof value !== 'object'
      || Array.isArray(value)
      || Object.keys(value).some((key) => !['baseUrl', 'username', 'password'].includes(key))
    ) {
      throw new Error();
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.username !== 'string'
      || !record.username.trim()
      || typeof record.password !== 'string'
      || !record.password
    ) {
      throw new Error();
    }
    const baseUrl = normalizeBaseUrl(record.baseUrl);
    if (new URL(baseUrl).protocol !== 'https:') throw new Error();
    return { baseUrl, username: record.username.trim(), password: record.password };
  } catch {
    throw new Error('Unable to read private ERP account credentials.');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function createCredentialAccounts({ credentialFiles }: { credentialFiles: string[] }): CredentialAccounts {
  const credentials = credentialFiles.map(readCredentials);
  if (
    new Set(credentials.map((account) => account.baseUrl)).size !== 1
    || new Set(credentials.map((account) => account.username.toLowerCase())).size !== credentials.length
  ) {
    throw new Error('ERP accounts must have one HTTPS origin and distinct identities.');
  }
  const controller = new AbortController();
  let closed = false;
  const accounts = credentials.map((accountCredentials) => {
    let session: CredentialSession | undefined;
    let pending: Promise<CredentialSession> | undefined;
    let identity: string | undefined;
    let retryAfter = 0;

    async function getSession(rejectedToken?: string): Promise<CredentialSession> {
      if (closed) throw authError();
      if (session && !sessionExpired(session) && (rejectedToken === undefined || session.token !== rejectedToken)) {
        return session;
      }
      if (pending) return pending;
      if (Date.now() < retryAfter) throw authError();
      pending = (async () => {
        try {
          const loggedIn = await withErpContext({ baseUrl: accountCredentials.baseUrl, signal: null }, () =>
            loginToken({
              username: accountCredentials.username,
              password: accountCredentials.password,
              signal: controller.signal,
            }),
          );
          const next: CredentialSession = { baseUrl: accountCredentials.baseUrl, ...loggedIn, getSession };
          const nextIdentity = ownerOf(next);
          if (closed || sessionExpired(next) || (identity && identity !== nextIdentity)) throw authError();
          identity = nextIdentity;
          session = next;
          retryAfter = 0;
          return session;
        } catch {
          session = undefined;
          retryAfter = Date.now() + 5000;
          throw authError();
        } finally {
          pending = undefined;
        }
      })();
      return pending;
    }

    return { getSession };
  });

  return {
    async sessions(): Promise<CredentialSession[]> {
      const values = await Promise.all(accounts.map((account) => account.getSession()));
      if (new Set(values.map(ownerOf)).size !== values.length) throw authError();
      return values;
    },
    close(): void {
      closed = true;
      controller.abort();
    },
  };
}
