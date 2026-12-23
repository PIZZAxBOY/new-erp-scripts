import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface LocalSession {
  version: 1;
  baseUrl: string;
  username: string;
  token: string;
  userId: string | number | null;
  expireTime: string | number | null;
}

export interface SaveSessionInput {
  baseUrl: string;
  username: string;
  token: string;
  userId?: string | number | null;
  expireTime?: string | number | null;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

export function sessionFilePath(): string {
  if (process.env.NEW_ERP_SESSION_FILE?.trim()) return path.resolve(process.env.NEW_ERP_SESSION_FILE.trim());
  const directory = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(directory, 'new-erp', 'session.json');
}

export function readSession(file = sessionFilePath()): LocalSession | null {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw new Error('Session file must be a private regular file; authenticate again with auth.login through erp_execute');
    }
    const session = JSON.parse(fs.readFileSync(descriptor, 'utf8')) as Partial<LocalSession> | null;
    if (session?.version !== 1 || typeof session.baseUrl !== 'string' || !session.baseUrl
      || typeof session.token !== 'string' || !session.token.trim() || typeof session.username !== 'string') {
      throw new Error('Invalid session');
    }
    return session as LocalSession;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw new Error('Cannot read local ERP session; authenticate again with auth.login through erp_execute');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function saveSession({ baseUrl, username, token, userId, expireTime }: SaveSessionInput): string {
  const filename = sessionFilePath();
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({
      version: 1,
      baseUrl,
      username,
      token,
      userId: userId ?? null,
      expireTime: expireTime ?? null,
    }, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  }
  return filename;
}

export function removeSession(): void {
  try { fs.unlinkSync(sessionFilePath()); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
}

export function sessionExpired(session: Pick<LocalSession, 'expireTime'>): boolean {
  const value = session.expireTime;
  if (value === null || value === undefined || value === '' || Number(value) === 0) return false;
  const number = Number(value);
  const expiresAt = Number.isFinite(number) ? number * (number < 1e12 ? 1000 : 1) : Date.parse(String(value));
  return Number.isFinite(expiresAt) && expiresAt <= Date.now();
}
