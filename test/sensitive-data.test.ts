import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import shared from '../src/shared.ts';
import * as api from '../src/index.ts';

async function isolateConfig(config: Record<string, unknown> = {}): Promise<{
  filename: string;
  cleanup: () => Promise<void>;
}> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-redaction-test-')));
  const filename = path.join(directory, 'config.json');
  await fs.writeFile(filename, JSON.stringify(config));
  const keys = ['NEW_ERP_CONFIG', 'NEW_ERP_BASE_URL', 'NEW_ERP_USERNAME', 'NEW_ERP_PASSWORD', 'NEW_ERP_TOKEN'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  Object.assign(process.env, {
    NEW_ERP_CONFIG: filename,
    NEW_ERP_BASE_URL: 'https://test.invalid',
    NEW_ERP_USERNAME: '',
    NEW_ERP_PASSWORD: '',
    NEW_ERP_TOKEN: '',
  });
  return {
    filename,
    cleanup: async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

test('API errors mask explicit request credentials, including encoded echoes', async () => {
  const { cleanup } = await isolateConfig();
  const originalFetch = globalThis.fetch;
  try {
    const username = 'demo-user@example.invalid';
    const password = 'fake-password/with space';
    const token = 'fake-secret-token';
    const echo = `${username} ${password} ${encodeURIComponent(password)} ${token}`;
    for (const status of [200, 401, 403]) {
      globalThis.fetch = (async () => new Response(
        JSON.stringify({ code: status === 200 ? 0 : status, msg: `denied ${echo}` }),
        { status },
      )) as unknown as typeof fetch;
      await assert.rejects(
        shared.requestJson('https://test.invalid/index.php', {
          headers: { token },
          body: JSON.stringify({ username, password }),
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /denied/);
          for (const secret of [username, password, encodeURIComponent(password), token]) {
            assert.ok(!error.message.includes(secret));
          }
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test('network errors redact bearer tokens and response bodies are omitted', async () => {
  const { cleanup } = await isolateConfig();
  const originalFetch = globalThis.fetch;
  try {
    const token = 'fake-bearer-value';
    globalThis.fetch = (async () => {
      throw new Error(`network failure ${token}`, { cause: new Error(`Bearer ${token}`) });
    }) as unknown as typeof fetch;
    await assert.rejects(
      shared.requestJson('https://test.invalid', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      (error: unknown) => error instanceof Error && /network failure/.test(error.message) && !error.message.includes(token),
    );

    globalThis.fetch = (async () => new Response('<html>private customer record</html>', { status: 502 })) as unknown as typeof fetch;
    await assert.rejects(shared.requestJson('https://test.invalid'), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /non-JSON response: HTTP 502/);
      return !error.message.includes('private customer record');
    });
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test('configuration errors never echo malformed JSON or embedded URL credentials', async () => {
  const { filename, cleanup } = await isolateConfig();
  try {
    const privateValue = 'fake-config-secret';
    await fs.writeFile(filename, `{"password":"${privateValue}", BROKEN`);
    assert.throws(() => shared.getTokenFromArgs({}), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /failed to read ERP config/);
      return !error.message.includes(privateValue);
    });
    process.env.NEW_ERP_BASE_URL = `https://demo-user:${privateValue}@test.invalid`;
    assert.throws(() => shared.getBaseUrl(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /embedded credentials/);
      return !error.message.includes(privateValue);
    });
    process.env.NEW_ERP_BASE_URL = `invalid ${privateValue}`;
    assert.throws(() => shared.getBaseUrl(), (error: unknown) => error instanceof Error && !error.message.includes(privateValue));
  } finally {
    await cleanup();
  }
});

test('configured credentials and common secret fields are masked in diagnostics', async () => {
  const { cleanup } = await isolateConfig({
    username: 'fake-account',
    password: 'fake-config-password',
    token: 'fake-config-token',
  });
  try {
    const message = new shared.CommandExecutionError('failed fake-account fake-config-password fake-config-token').message;
    assert.equal(message, 'failed [REDACTED] [REDACTED] [REDACTED]');
    const redacted = shared.redactSensitiveText('password="unknown secret" token=unknown-token https://user:pass@test.invalid');
    for (const secret of ['unknown secret', 'unknown-token', 'user:pass']) {
      assert.ok(!redacted.includes(secret));
    }
  } finally {
    await cleanup();
  }
});

test('product detail requires an explicit ID or ASIN', async () => {
  const { cleanup } = await isolateConfig();
  try {
    await assert.rejects(api.productDetail({ token: 'test-token' }), /exactly one of id or asin/);
    await assert.rejects(api.productDetail({ id: 1, asin: 'B012345678', token: 'test-token' }), /exactly one of id or asin/);
  } finally {
    await cleanup();
  }
});
