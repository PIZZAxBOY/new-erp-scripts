import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';

import { main as productDetail, type ProductDetailOptions } from '../src/product-detail.ts';
import { productDetail as indexProductDetail } from '../src/index.ts';

const asin = 'B012345678';
const routes = {
  options: '/sales/ling-xing/jy-amazon-selected-option',
  listings: '/sales/ling-xing/jy-amazon-list-data',
  products: '/products/game-product-list/index',
  discontinuedProducts: '/products/game-product-list/game-disuse-product-list',
  detail: '/products/product-basic/detail',
};

async function withConfig(fn: () => Promise<void>): Promise<void> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'erp-asin-test-'));
  const directory = await fs.realpath(raw);
  const keys = ['NEW_ERP_BASE_URL', 'NEW_ERP_CONFIG', 'NEW_ERP_TOKEN', 'NEW_ERP_SESSION_FILE'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  process.env.NEW_ERP_BASE_URL = 'https://erp.test.invalid';
  process.env.NEW_ERP_CONFIG = path.join(directory, 'config.json');
  process.env.NEW_ERP_SESSION_FILE = path.join(directory, 'session.json');
  delete process.env.NEW_ERP_TOKEN;
  await fs.writeFile(process.env.NEW_ERP_CONFIG, '{}');
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function withMockFetch(
  impl: (input: string | URL | Request, options?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function requestUrl(value: string | URL | Request): URL {
  return new URL(typeof value === 'string' ? value : value instanceof URL ? value.href : value.url);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: status, data }), { status });
}

function paged(rows: unknown[], url: URL): Response {
  const page = Number(url.searchParams.get('page'));
  const pageSize = Number(url.searchParams.get('pageSize'));
  return json({ page, pageSize, totalCount: rows.length, list: rows.slice((page - 1) * pageSize, page * pageSize) });
}

test('product detail resolves ASIN through authenticated ERP listings and keeps store matches', async () => {
  await withConfig(async () => {
    const calls: Array<string | null> = [];
    const listings = [
      { id: 1, asin, sku: 'SKU-A', seller_sku: 'SELLER-A', domain_arr: { sid: 'STORE-1' } },
      { id: 2, asin, sku: 'SKU-A', seller_sku: 'SELLER-B', domain_arr: { sid: 'STORE-2' } },
      { id: 3, asin: `${asin}X`, sku: 'DO-NOT-USE' },
    ];
    await withMockFetch(async (value, options) => {
      const url = requestUrl(value);
      assert.equal(url.origin, 'https://erp.test.invalid');
      assert.equal(new Headers(options?.headers).get('token'), 'own-token');
      const route = url.searchParams.get('r');
      calls.push(route);
      if (route === routes.options) return json({ other_select_name1_arr: { sku: 'ERPSKU', '7': 'ASIN' } });
      if (route === routes.listings) {
        assert.equal(url.searchParams.get('other_select_name1'), '7');
        assert.equal(url.searchParams.get('other_select_value1'), asin);
        assert.equal(url.searchParams.has('auction_site'), false);
        return paged(listings, url);
      }
      if (route === routes.products) {
        assert.equal(url.searchParams.get('sku'), 'SKU-A');
        return paged([{ id: 41, sku: 'SKU-AB' }, { id: 42, sku: 'SKU-A' }], url);
      }
      assert.equal(route, routes.detail);
      assert.equal(url.searchParams.get('id'), '42');
      return json({ product_basic_info: { id: 42, sku: 'SKU-A', image_url: '/images/P/SKU-A/main.jpg' } });
    }, async () => {
      const rows = await productDetail({ asin: ` ${asin.toLowerCase()} `, token: 'own-token' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, 42);
      assert.equal(rows[0].sku, 'SKU-A');
      assert.equal(rows[0].asin, asin);
      assert.equal(rows[0].imageUrl, 'https://erp.test.invalid/images/P/SKU-A/main.jpg');
      assert.deepEqual(rows[0].asinListings, listings.slice(0, 2));
      assert.equal(rows[0].asinSource?.route, routes.listings);
      assert.equal(rows[0].asinSource?.complete, true);
      assert.deepEqual(calls, [routes.options, routes.listings, routes.products, routes.detail]);
    });
  });
});

test('ASIN searches page through listings and SKU prefix matches and retain multiple products', async () => {
  await withConfig(async () => {
    const listings = Array.from({ length: 101 }, (_, index) => ({
      id: index + 1,
      asin,
      sku: index === 100 ? 'SKU-B' : 'SKU-A',
    }));
    const productsA = [
      ...Array.from({ length: 100 }, (_, index) => ({ id: index + 1000, sku: `SKU-A-${index}` })),
      { id: 42, sku: 'SKU-A' },
    ];
    const detailIds: number[] = [];
    await withMockFetch(async (value) => {
      const url = requestUrl(value);
      const route = url.searchParams.get('r');
      if (route === routes.options) return json({ other_select_name1_arr: { asin: 'ASIN' } });
      if (route === routes.listings) return paged(listings, url);
      if (route === routes.products) {
        return paged(url.searchParams.get('sku') === 'SKU-A' ? productsA : [{ id: 43, sku: 'SKU-B' }], url);
      }
      const id = Number(url.searchParams.get('id'));
      detailIds.push(id);
      return json({ product_basic_info: { id, sku: id === 42 ? 'SKU-A' : 'SKU-B' } });
    }, async () => {
      const rows = await productDetail({ asin, token: 'own-token' });
      assert.deepEqual(rows.map((row) => row.sku), ['SKU-A', 'SKU-B']);
      assert.equal(rows[0].asinListings?.length, 100);
      assert.equal(rows[1].asinListings?.length, 1);
      assert.deepEqual(detailIds, [42, 43]);
      await assert.rejects(productDetail({ asin, token: 'own-token', maxPages: 1 }), /exceeding maxPages/);
    });
  });
});

test('ASIN product detail includes discontinued products and their images', async () => {
  await withConfig(async () => {
    await withMockFetch(async (value, options) => {
      const url = requestUrl(value);
      assert.equal(new Headers(options?.headers).get('token'), 'own-token');
      const route = url.searchParams.get('r');
      if (route === routes.options) return json({ other_select_name1_arr: { asin: 'ASIN' } });
      if (route === routes.listings) return paged([{ id: 1, asin, sku: 'SKU-OLD' }], url);
      if (route === routes.products) return paged([], url);
      if (route === routes.discontinuedProducts) return paged([{ id: 42, sku: 'SKU-OLD' }], url);
      assert.equal(route, routes.detail);
      assert.equal(url.searchParams.get('id'), '42');
      return json({ product_basic_info: { id: 42, sku: 'SKU-OLD', image_url: '/images/old.jpg' } });
    }, async () => {
      const rows = await productDetail({ asin, token: 'own-token' });
      assert.equal(rows[0].sku, 'SKU-OLD');
      assert.equal(rows[0].imageUrl, 'https://erp.test.invalid/images/old.jpg');
    });
  });
});

test('invalid selectors fail before authentication or any network access', async () => {
  await withConfig(async () => {
    let callCount = 0;
    await withMockFetch(async () => {
      callCount += 1;
      throw new Error('unexpected request');
    }, async () => {
      const invalidCases: Array<Record<string, unknown>> = [
        {},
        { id: 42, asin },
        { asin: '' },
        { asin: 'invalid' },
        { asin: null },
        { id: -1 },
        { asin, maxPages: 0 },
      ];
      for (const options of invalidCases) {
        await assert.rejects(productDetail(options as ProductDetailOptions), /id|asin|maxPages/);
      }
      assert.equal(callCount, 0);
    });
  });
});

test('missing mappings, denied permissions and wrong product details never fall back to public pages', async () => {
  await withConfig(async () => {
    let mode = '';
    const calls: Array<string | null> = [];
    await withMockFetch(async (value) => {
      const url = requestUrl(value);
      assert.equal(url.origin, 'https://erp.test.invalid');
      const route = url.searchParams.get('r');
      calls.push(route);
      if (mode === 'denied') return new Response('{"code":403,"msg":"permission denied"}', { status: 403 });
      if (route === routes.options) {
        return json({ other_select_name1_arr: mode === 'no-option' ? { sku: 'SKU' } : { asin: 'ASIN' } });
      }
      if (route === routes.listings) {
        const rows: Array<{ id: number; asin?: string; sku: string }> = mode === 'empty'
          ? []
          : [{ id: 1, asin, sku: mode === 'unpaired' ? '' : 'SKU-A' }];
        if (mode === 'no-asin') delete rows[0].asin;
        return paged(rows, url);
      }
      if (route === routes.products || route === routes.discontinuedProducts) {
        return paged(mode === 'no-sku' ? [] : [{ id: 42, sku: 'SKU-A' }], url);
      }
      return json({ product_basic_info: { id: 42, sku: 'WRONG-SKU' } });
    }, async () => {
      const cases: Array<[string, RegExp]> = [
        ['no-option', /ASIN.*search|ASIN.*搜索/],
        ['empty', /No.*ASIN|未找到/],
        ['unpaired', /SKU/],
        ['no-asin', /ASIN/],
        ['no-sku', /SKU/],
        ['wrong-detail', /SKU/],
        ['denied', /403/],
      ];
      for (const [value, expected] of cases) {
        mode = value;
        await assert.rejects(productDetail({ asin, token: 'own-token' }), expected);
      }
      assert.ok(calls.length > 0);
    });
  });
});

test('ASIN API uses the ERP search flow and returns product information', async () => {
  await withConfig(async () => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url || '/', `http://${request.headers.host}`);
      const route = url.searchParams.get('r');
      assert.equal(request.headers.token, 'cli-own-token');
      let data: unknown;
      if (route === routes.options) data = { other_select_name1_arr: { asin: 'ASIN' } };
      else if (route === routes.detail) data = { product_basic_info: { id: 42, sku: 'SKU-A', image_url: '/images/example.jpg' } };
      else {
        data = {
          page: 1,
          pageSize: 100,
          totalCount: 1,
          list: route === routes.listings ? [{ id: 1, asin, sku: 'SKU-A' }] : [{ id: 42, sku: 'SKU-A' }],
        };
      }
      response.end(JSON.stringify({ code: 200, data }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const previousUrl = process.env.NEW_ERP_BASE_URL;
    const previousToken = process.env.NEW_ERP_TOKEN;
    process.env.NEW_ERP_BASE_URL = `http://127.0.0.1:${address.port}`;
    process.env.NEW_ERP_TOKEN = '';
    try {
      const result = await indexProductDetail({ asin, token: 'cli-own-token' });
      assert.equal(result[0].asin, asin);
      assert.equal(result[0].imageUrl, `http://127.0.0.1:${address.port}/images/example.jpg`);
    } finally {
      if (previousUrl === undefined) delete process.env.NEW_ERP_BASE_URL;
      else process.env.NEW_ERP_BASE_URL = previousUrl;
      if (previousToken === undefined) delete process.env.NEW_ERP_TOKEN;
      else process.env.NEW_ERP_TOKEN = previousToken;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
