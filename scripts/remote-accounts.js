const fs = require('node:fs');
const path = require('node:path');
const { loginToken, normalizeBaseUrl, withErpContext } = require('./shared.js');
const { sessionExpired } = require('./local-session.js');
const { ownerOf } = require('./mcp-job-store.js');

function authError() {
  return Object.assign(new Error('Server ERP automatic login failed; check private account configuration.'), {
    code: 'LOGIN_REQUIRED',
  });
}

function readCredentials(filename) {
  let descriptor;
  try {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error();
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)) || stat.size > 16 * 1024) throw new Error();
    const value = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['baseUrl', 'username', 'password'].includes(key))
      || typeof value.username !== 'string' || !value.username.trim()
      || typeof value.password !== 'string' || !value.password) throw new Error();
    const baseUrl = normalizeBaseUrl(value.baseUrl);
    if (new URL(baseUrl).protocol !== 'https:') throw new Error();
    return { baseUrl, username: value.username.trim(), password: value.password };
  } catch {
    throw new Error('Unable to read private ERP account credentials.');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function createCredentialAccounts({ credentialFiles }) {
  const credentials = credentialFiles.map(readCredentials);
  if (new Set(credentials.map(account => account.baseUrl)).size !== 1
    || new Set(credentials.map(account => account.username.toLowerCase())).size !== credentials.length) {
    throw new Error('ERP accounts must have one HTTPS origin and distinct identities.');
  }
  const controller = new AbortController();
  let closed = false;
  const accounts = credentials.map(credentials => {
    let session, pending, identity, retryAfter = 0;
    async function getSession(rejectedToken) {
      if (closed) throw authError();
      if (session && !sessionExpired(session) && (rejectedToken === undefined || session.token !== rejectedToken)) return session;
      if (pending) return pending;
      if (Date.now() < retryAfter) throw authError();
      pending = (async () => {
        try {
          const loggedIn = await withErpContext({ baseUrl: credentials.baseUrl, signal: null }, () => loginToken({
            username: credentials.username, password: credentials.password, signal: controller.signal,
          }));
          const next = { baseUrl: credentials.baseUrl, ...loggedIn, getSession };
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
    async sessions() {
      const values = await Promise.all(accounts.map(account => account.getSession()));
      if (new Set(values.map(ownerOf)).size !== values.length) throw authError();
      return values;
    },
    close() { closed = true; controller.abort(); },
  };
}

module.exports = { createCredentialAccounts, readCredentials };
