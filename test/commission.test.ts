import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { main as commissionList } from '../src/commission-list.ts';
import { main as commissionCreate, schema as commissionCreateSchema } from '../src/commission-create.ts';
import { withErpContext } from '../src/shared.ts';
import { describeOperation, getOperation, listOperations } from '../src/mcp-catalog.ts';
import { digest } from '../src/mcp-job-store.ts';

const SELECTED_OPTIONS = {
  is_verified_text: { '1': '待核对', '2': '已核对' },
  create_user: { '166': 'DemoUser' },
  auction_site: [
    { company_code: 'JY', company_name: 'JY', detail: ['Shopify', 'Market', 'Amazon'] },
    { company_code: 'YS', company_name: 'YS', detail: ['AliExpress', 'Market', 'Shopify'] },
    { company_code: 'HX', company_name: 'HX', detail: ['Shopify', 'Market'] },
  ],
  pay_type: ['paypal', 'Payoneer', '个人报销'],
  use_group: ['外联', '社媒', '广告'],
  use_type: ['联盟佣金', '测评', '刷单'],
  currency_list: { USD: 'USD', JPY: 'JPY', CNY: 'CNY', '[edi': '[edi' },
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function withMockFetch(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const prevLockDir = process.env.NEW_ERP_COMMISSION_LOCK_DIR;
  const lockDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-commission-lock-')));
  process.env.NEW_ERP_COMMISSION_LOCK_DIR = lockDir;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    return handler(new URL(raw), init);
  }) as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
    if (prevLockDir === undefined) delete process.env.NEW_ERP_COMMISSION_LOCK_DIR;
    else process.env.NEW_ERP_COMMISSION_LOCK_DIR = prevLockDir;
    await fs.rm(lockDir, { recursive: true, force: true });
  }
}

test('commission_list builds ERP filters and validates arguments', async () => {
  const calls: Array<{ route: string | null; params: Record<string, string> }> = [];
  await withMockFetch((url) => {
    calls.push({
      route: url.searchParams.get('r'),
      params: Object.fromEntries(url.searchParams.entries()),
    });
    return jsonResponse({
      code: 200,
      data: {
        totalCount: 1,
        list: [{ id: '6106', order_id: '0', transaction_id: 'TX-100', money: '259.66', currency: 'USD' }],
      },
    });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const result = await commissionList({
        id: '6106',
        orderId: '0',
        transactionId: 'TX-100',
        project: 'JY',
        platform: 'Shopify',
        payType: 'paypal',
        useGroup: '外联',
        useType: '联盟佣金',
        verified: '1',
        createUser: '166',
      });
      assert.equal(result.totalCount, 1);
      assert.equal(result.list[0].id, '6106');
    });
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, '/marketing/commission-management/list');
  assert.equal(calls[0].params.id, '6106');
  assert.equal(calls[0].params.order_id, '0');
  assert.equal(calls[0].params.transaction_id, 'TX-100');
  assert.equal(calls[0].params.auction_site, 'JY');
  assert.equal(calls[0].params.auction_site_type, 'Shopify');
  assert.equal(calls[0].params.pay_type, 'paypal');
  assert.equal(calls[0].params.use_group, '外联');
  assert.equal(calls[0].params.use_type, '联盟佣金');
  assert.equal(calls[0].params.is_verified, '1');
  assert.equal(calls[0].params.create_user, '166');

  await assert.rejects(
    commissionList({ verified: '9' }),
    /verified must be one of/,
  );
  await assert.rejects(
    commissionList({ id: '0' }),
    /id must be a positive integer string/,
  );
  await assert.rejects(
    commissionList({ orderId: 'abc' }),
    /orderId must be a non-negative integer string/,
  );
});

test('commission_create schema validates calendar dates, positive 2-decimal money, and strict keys', () => {
  const base = {
    project: 'JY',
    platform: 'Shopify',
    transactionId: 'TX-VALID-01',
    money: 259.66,
    currency: 'USD',
    payType: 'paypal',
    payDate: '2026-12-23',
    useGroup: '外联',
    useType: '联盟佣金',
  };
  const parsed = commissionCreateSchema.parse(base);
  assert.equal(parsed.orderId, '0');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.allowDuplicate, false);
  assert.equal(parsed.remark, '');

  assert.equal(commissionCreateSchema.safeParse({ ...base, payDate: '2026-02-30' }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, money: 0 }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, money: -10 }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, money: '10.123' }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, money: 10.123 }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, transactionId: 'BAD\nTX' }).success, false);
  assert.equal(commissionCreateSchema.safeParse({ ...base, extraField: 'nope' }).success, false);
});

test('commission_create dryRun normalizes options, ignores fuzzy substring matches, and never posts', async () => {
  let postCount = 0;
  await withMockFetch((url, init) => {
    const route = url.searchParams.get('r');
    if (init?.method === 'POST') postCount += 1;
    assert.equal(route, '/marketing/commission-management/list');
    if (url.searchParams.get('transaction_id')) {
      return jsonResponse({
        code: 200,
        data: {
          totalCount: 1,
          list: [
            {
              id: '9001',
              order_id: '0',
              transaction_id: 'TX-EXACT-EXTRA',
              money: '10.00',
              currency: 'USD',
              auction_site: 'JY',
              auction_site_type: 'Shopify',
              pay_type: 'paypal',
              pay_date: '2026-12-23',
              use_group: '外联',
              use_type: '联盟佣金',
              remark: '',
              is_verified_text: '待核对',
              add_time: '2026-12-23 10:00:00',
            },
          ],
        },
      });
    }
    return jsonResponse({
      code: 200,
      data: { totalCount: 1, list: [{ id: '1' }], selected_options: SELECTED_OPTIONS },
    });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const preview = await commissionCreate({
        project: 'jy',
        platform: 'shopify',
        transactionId: 'TX-EXACT',
        money: 259.66,
        currency: 'usd',
        payType: 'PayPal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        remark: 'eXtremeRate Affiliate Commissions',
      });
      assert.equal(preview.dryRun, true);
      assert.equal(preview.duplicateCount, 0);
      assert.equal(preview.wouldBlock, false);
      assert.deepEqual(preview.payload, {
        auction_site: 'JY',
        auction_site_type: 'Shopify',
        order_id: '0',
        transaction_id: 'TX-EXACT',
        money: '259.66',
        currency: 'USD',
        pay_type: 'paypal',
        pay_date: '2026-12-23',
        use_group: '外联',
        use_type: '联盟佣金',
        other_company: 'JY',
        remark: 'eXtremeRate Affiliate Commissions',
      });

      await assert.rejects(
        commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-EXACT',
          money: '10',
          currency: '[edi',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
        }),
        /币种/,
      );
    });
  });
  assert.equal(postCount, 0);
});

test('commission_create blocks exact duplicates on submit unless allowDuplicate is true', async () => {
  let postCount = 0;
  const existingRow = {
    id: '6122',
    order_id: '0',
    transaction_id: 'TX-DUP-1',
    money: '259.66',
    currency: 'USD',
    auction_site: 'JY',
    auction_site_type: 'Shopify',
    pay_type: 'paypal',
    pay_date: '2026-12-23',
    use_group: '外联',
    use_type: '联盟佣金',
    remark: 'eXtremeRate Affiliate Commissions',
    is_verified_text: '待核对',
    add_time: '2026-12-24 16:00:00',
  };

  await withMockFetch((url, init) => {
    const route = url.searchParams.get('r');
    if (route === '/marketing/commission-management/create') {
      postCount += 1;
      return jsonResponse({ code: 200, msg: '操作成功', data: [] });
    }
    if (url.searchParams.get('transaction_id')) {
      return jsonResponse({ code: 200, data: { totalCount: 1, list: [existingRow] } });
    }
    return jsonResponse({ code: 200, data: { totalCount: 1, list: [existingRow], selected_options: SELECTED_OPTIONS } });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const preview = await commissionCreate({
        project: 'JY',
        platform: 'Shopify',
        transactionId: 'TX-DUP-1',
        money: '259.66',
        currency: 'USD',
        payType: 'paypal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        dryRun: true,
      });
      assert.equal(preview.dryRun, true);
      assert.equal(preview.duplicateCount, 1);
      assert.equal(preview.wouldBlock, true);
      assert.equal(preview.duplicates[0].id, '6122');

      await assert.rejects(
        commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-DUP-1',
          money: '259.66',
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          dryRun: false,
        }),
        (error: unknown) => (error as { code?: string })?.code === 'COMMISSION_DUPLICATE',
      );
    });
  });
  assert.equal(postCount, 0);
});

test('commission_create submits JSON payload, reads back created record, and emits progress', async () => {
  let created = false;
  let postedBody: Record<string, unknown> | undefined;
  const events: unknown[] = [];

  await withMockFetch((url, init) => {
    const route = url.searchParams.get('r');
    if (route === '/marketing/commission-management/create') {
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('token'), 'tok-demo');
      postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      created = true;
      return jsonResponse({ code: 200, msg: '操作成功', data: [] });
    }
    if (url.searchParams.get('transaction_id')) {
      const list = created
        ? [{
          id: '6199',
          order_id: '0',
          transaction_id: 'TX-NEW-1',
          money: '259.66',
          currency: 'USD',
          auction_site: 'JY',
          auction_site_type: 'Shopify',
          pay_type: 'paypal',
          pay_date: '2026-12-23',
          use_group: '外联',
          use_type: '联盟佣金',
          remark: 'eXtremeRate Affiliate Commissions',
          is_verified_text: '待核对',
          add_time: '2026-12-24 16:20:00',
        }]
        : [];
      return jsonResponse({ code: 200, data: { totalCount: list.length, list } });
    }
    return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const result = await commissionCreate(
        {
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-NEW-1',
          money: 259.66,
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          sharedProjects: ['JY', 'YS'],
          remark: 'eXtremeRate Affiliate Commissions',
          dryRun: false,
        },
        { onProgress: (progress) => { events.push(progress); } },
      );

      assert.equal(result.dryRun, false);
      assert.equal(result.recordId, '6199');
      assert.equal(result.verifiedByReadback, true);
      assert.equal(result.record?.id, '6199');
      assert.equal(postedBody?.other_company, 'JY,YS');
      assert.equal(postedBody?.money, '259.66');
    });
  });

  assert.deepEqual(events, [
    { stage: 'submitting', project: 'JY' },
    { stage: 'submitted', project: 'JY', commission: { transactionId: 'TX-NEW-1', recordId: '6199' } },
  ]);
});

test('commission_create logs in explicitly when username/password override is provided', async () => {
  const seenTokens: string[] = [];
  let loginUser = '';
  const prevBaseUrl = process.env.NEW_ERP_BASE_URL;
  process.env.NEW_ERP_BASE_URL = 'https://erp.example.test';
  try {
    await withMockFetch((url, init) => {
      const route = url.searchParams.get('r');
      if (route === '/user/check-login') {
        const body = JSON.parse(String(init?.body)) as { username: string };
        loginUser = body.username;
        return jsonResponse({ code: 200, data: { token: 'explicit-user-token', user_id: '166' } });
      }
      seenTokens.push(new Headers(init?.headers).get('token') || '');
      if (url.searchParams.get('transaction_id')) {
        return jsonResponse({ code: 200, data: { totalCount: 0, list: [] } });
      }
      return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
    }, async () => {
      await assert.rejects(
        commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-CRED-1',
          money: '10.00',
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          username: 'DEMO_USER',
        }),
        /username and password must both be provided/,
      );

      const preview = await commissionCreate({
        project: 'JY',
        platform: 'Shopify',
        transactionId: 'TX-CRED-1',
        money: '10.00',
        currency: 'USD',
        payType: 'paypal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        username: 'DEMO_USER',
        password: 'DEMO_PASSWORD',
      });
      assert.equal(preview.dryRun, true);
    });
  } finally {
    if (prevBaseUrl === undefined) delete process.env.NEW_ERP_BASE_URL;
    else process.env.NEW_ERP_BASE_URL = prevBaseUrl;
  }

  assert.equal(loginUser, 'DEMO_USER');
  assert.deepEqual(seenTokens, ['explicit-user-token', 'explicit-user-token']);
});

test('commission_create throws COMMISSION_RESULT_UNCERTAIN on post failure', async () => {
  await withMockFetch((url) => {
    const route = url.searchParams.get('r');
    if (route === '/marketing/commission-management/create') {
      return jsonResponse({ code: 500, msg: 'server busy' }, 500);
    }
    if (url.searchParams.get('transaction_id')) {
      return jsonResponse({ code: 200, data: { totalCount: 0, list: [] } });
    }
    return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      await assert.rejects(
        commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-FAIL-1',
          money: '10.00',
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          dryRun: false,
        }),
        (error: unknown) => {
          const err = error as { code?: string; stage?: string; transactionId?: string; recordId?: string | null };
          return err?.code === 'COMMISSION_RESULT_UNCERTAIN'
            && err.stage === 'submit'
            && err.transactionId === 'TX-FAIL-1'
            && err.recordId === null;
        },
      );
    });
  });
});

test('commission_create serializes concurrent submissions for the same transactionId to prevent duplicate writes', async () => {
  const createdRows: Array<Record<string, unknown>> = [];
  let postCount = 0;

  await withMockFetch(async (url, init) => {
    const route = url.searchParams.get('r');
    if (route === '/marketing/commission-management/create') {
      postCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      createdRows.push({
        id: String(7000 + postCount),
        ...body,
        is_verified_text: '待核对',
        add_time: '2026-12-24 16:30:00',
      });
      return jsonResponse({ code: 200, msg: '操作成功', data: [] });
    }
    if (url.searchParams.get('transaction_id')) {
      const target = url.searchParams.get('transaction_id');
      const matched = createdRows.filter((row) => String(row.transaction_id).includes(String(target)));
      return jsonResponse({ code: 200, data: { totalCount: matched.length, list: matched } });
    }
    return jsonResponse({ code: 200, data: { totalCount: createdRows.length, list: createdRows, selected_options: SELECTED_OPTIONS } });
  }, async () => {
    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const payload = {
        project: 'JY',
        platform: 'Shopify',
        transactionId: 'TX-RACE-1',
        money: '88.88',
        currency: 'USD',
        payType: 'paypal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        dryRun: false,
      };
      const [first, second] = await Promise.allSettled([
        commissionCreate(payload),
        commissionCreate(payload),
      ]);
      const fulfilled = [first, second].filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof commissionCreate>>> => item.status === 'fulfilled');
      const rejected = [first, second].filter((item): item is PromiseRejectedResult => item.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(fulfilled[0].value.dryRun, false);
      assert.equal((rejected[0].reason as { code?: string })?.code, 'COMMISSION_DUPLICATE');
    });
  });

  assert.equal(postCount, 1);
  assert.equal(createdRows.length, 1);
});

test('commission_create fails closed as COMMISSION_RESULT_UNCERTAIN when readback fails or misses the record', async () => {
  const cases: Array<{
    name: string;
    createData: unknown;
    readback: () => Response | Promise<Response>;
    expectedId: string | null;
    expectedReadbackIds?: string[];
  }> = [
    {
      name: 'readback timeout error',
      createData: '7101',
      readback: () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      expectedId: '7101',
    },
    {
      name: 'readback HTTP 502',
      createData: [],
      readback: () => jsonResponse({ code: 502, msg: 'bad gateway' }, 502),
      expectedId: null,
    },
    {
      name: 'readback non-JSON parse failure',
      createData: { id: '7103' },
      readback: () => new Response('<html>gateway error</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      expectedId: '7103',
    },
    {
      name: 'readback empty list after POST 200',
      createData: '7104',
      readback: () => jsonResponse({ code: 200, data: { totalCount: 0, list: [] } }),
      expectedId: '7104',
      expectedReadbackIds: [],
    },
    {
      name: 'directId mismatches readback record id',
      createData: '999',
      readback: () => jsonResponse({
        code: 200,
        data: {
          totalCount: 1,
          list: [{
            id: '1000',
            order_id: '0',
            transaction_id: 'TX-RB-999',
            money: '12.34',
            currency: 'USD',
            auction_site: 'JY',
            auction_site_type: 'Shopify',
            pay_type: 'paypal',
            pay_date: '2026-12-23',
            use_group: '外联',
            use_type: '联盟佣金',
            remark: '',
            is_verified_text: '待核对',
            add_time: '2026-12-24 16:30:00',
          }],
        },
      }),
      expectedId: '999',
      expectedReadbackIds: ['1000'],
    },
    {
      name: 'multiple new duplicate records returned on readback without directId',
      createData: [],
      readback: () => jsonResponse({
        code: 200,
        data: {
          totalCount: 2,
          list: [
            {
              id: '1001',
              order_id: '0',
              transaction_id: 'TX-RB-NONE',
              money: '12.34',
              currency: 'USD',
              auction_site: 'JY',
              auction_site_type: 'Shopify',
              pay_type: 'paypal',
              pay_date: '2026-12-23',
              use_group: '外联',
              use_type: '联盟佣金',
              remark: '',
              is_verified_text: '待核对',
              add_time: '2026-12-24 16:30:00',
            },
            {
              id: '1002',
              order_id: '0',
              transaction_id: 'TX-RB-NONE',
              money: '12.34',
              currency: 'USD',
              auction_site: 'JY',
              auction_site_type: 'Shopify',
              pay_type: 'paypal',
              pay_date: '2026-12-23',
              use_group: '外联',
              use_type: '联盟佣金',
              remark: '',
              is_verified_text: '待核对',
              add_time: '2026-12-24 16:30:01',
            },
          ],
        },
      }),
      expectedId: null,
      expectedReadbackIds: ['1001', '1002'],
    },
  ];

  for (const scenario of cases) {
    let submitted = false;
    const progressEvents: unknown[] = [];
    const txId = `TX-RB-${scenario.expectedId ?? 'NONE'}`;
    await withMockFetch((url) => {
      const route = url.searchParams.get('r');
      if (route === '/marketing/commission-management/create') {
        submitted = true;
        return jsonResponse({ code: 200, msg: '操作成功', data: scenario.createData });
      }
      if (url.searchParams.get('transaction_id')) {
        if (!submitted) return jsonResponse({ code: 200, data: { totalCount: 0, list: [] } });
        return scenario.readback();
      }
      return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
    }, async () => {
      await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
        await assert.rejects(
          commissionCreate(
            {
              project: 'JY',
              platform: 'Shopify',
              transactionId: txId,
              money: '12.34',
              currency: 'USD',
              payType: 'paypal',
              payDate: '2026-12-23',
              useGroup: '外联',
              useType: '联盟佣金',
              dryRun: false,
            },
            { onProgress: (event) => { progressEvents.push(event); } },
          ),
          (error: unknown) => {
            const err = error as {
              code?: string;
              stage?: string;
              recordId?: string | null;
              readbackRecordIds?: string[];
              transactionId?: string;
            };
            assert.equal(err?.code, 'COMMISSION_RESULT_UNCERTAIN', scenario.name);
            assert.equal(err?.stage, 'readback', scenario.name);
            assert.equal(err?.recordId, scenario.expectedId, scenario.name);
            assert.equal(err?.transactionId, txId, scenario.name);
            assert.deepEqual(err?.readbackRecordIds, scenario.expectedReadbackIds, scenario.name);
            if (scenario.expectedId) {
              assert.match(String((error as Error).message), new RegExp(scenario.expectedId));
            }
            if (scenario.expectedReadbackIds?.length) {
              for (const rbId of scenario.expectedReadbackIds) {
                assert.match(String((error as Error).message), new RegExp(rbId));
              }
            }
            return true;
          },
        );
      });
    });

    assert.deepEqual(progressEvents, [
      { stage: 'submitting', project: 'JY' },
      {
        stage: 'unconfirmed',
        project: 'JY',
        commission: {
          transactionId: txId,
          recordId: scenario.expectedId,
          ...(scenario.expectedReadbackIds !== undefined ? { readbackRecordIds: scenario.expectedReadbackIds } : {}),
        },
      },
    ], scenario.name);
  }
});

test('commission_create serializes concurrent submissions across independent Bun processes', async () => {
  const lockDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-commission-multiproc-')));
  const createdRows: Array<Record<string, unknown>> = [];
  let postCount = 0;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const route = url.searchParams.get('r');
      if (route === '/marketing/commission-management/create') {
        postCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        const body = (await req.json()) as Record<string, unknown>;
        const id = String(8000 + postCount);
        createdRows.push({
          id,
          ...body,
          is_verified_text: '待核对',
          add_time: '2026-12-24 16:40:00',
        });
        return jsonResponse({ code: 200, msg: '操作成功', data: id });
      }
      if (route === '/marketing/commission-management/list') {
        const tx = url.searchParams.get('transaction_id');
        if (tx) {
          const matched = createdRows.filter((row) => String(row.transaction_id).includes(tx));
          return jsonResponse({ code: 200, data: { totalCount: matched.length, list: matched } });
        }
        return jsonResponse({
          code: 200,
          data: { totalCount: createdRows.length, list: createdRows, selected_options: SELECTED_OPTIONS },
        });
      }
      return jsonResponse({ code: 404, msg: 'not found' }, 404);
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const childScript = `
      import { commissionCreate } from './src/index.ts';
      try {
        const res = await commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-MULTIPROC-1',
          money: '99.99',
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          dryRun: false,
          token: 'multiproc-token',
        });
        process.stdout.write(JSON.stringify({ ok: true, recordId: res.recordId, verified: res.verifiedByReadback }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, code: error?.code || 'ERR', message: error?.message || String(error) }));
      }
    `;
    const env = {
      ...process.env,
      NEW_ERP_BASE_URL: baseUrl,
      NEW_ERP_COMMISSION_LOCK_DIR: lockDir,
    };
    const spawnWorker = () => Bun.spawn([process.execPath, '-e', childScript], {
      cwd: path.resolve(import.meta.dir, '..'),
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const p1 = spawnWorker();
    const p2 = spawnWorker();
    const [out1, out2, err1, err2, code1, code2] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p2.stdout).text(),
      new Response(p1.stderr).text(),
      new Response(p2.stderr).text(),
      p1.exited,
      p2.exited,
    ]);
    assert.equal(code1, 0, err1);
    assert.equal(code2, 0, err2);

    const results = [JSON.parse(out1), JSON.parse(out2)] as Array<{ ok: boolean; recordId?: string; verified?: boolean; code?: string }>;
    const ok = results.filter((item) => item.ok);
    const failed = results.filter((item) => !item.ok);
    assert.equal(ok.length, 1);
    assert.equal(ok[0].recordId, '8001');
    assert.equal(ok[0].verified, true);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].code, 'COMMISSION_DUPLICATE');
    assert.equal(postCount, 1);
    assert.equal(createdRows.length, 1);
  } finally {
    server.stop(true);
    await fs.rm(lockDir, { recursive: true, force: true });
  }
});

test('commission_create reclaims stale cross-process lock left by a dead process', async () => {
  await withMockFetch((url) => {
    const route = url.searchParams.get('r');
    if (route === '/marketing/commission-management/create') {
      return jsonResponse({ code: 200, msg: '操作成功', data: '8100' });
    }
    if (url.searchParams.get('transaction_id')) {
      return jsonResponse({
        code: 200,
        data: {
          totalCount: 1,
          list: [{
            id: '8100',
            order_id: '0',
            transaction_id: 'TX-STALE-LOCK',
            money: '10.00',
            currency: 'USD',
            auction_site: 'JY',
            auction_site_type: 'Shopify',
            pay_type: 'paypal',
            pay_date: '2026-12-23',
            use_group: '外联',
            use_type: '联盟佣金',
            remark: '',
            is_verified_text: '待核对',
            add_time: '2026-12-24 16:45:00',
          }],
        },
      });
    }
    return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
  }, async () => {
    const lockRoot = process.env.NEW_ERP_COMMISSION_LOCK_DIR!;
    const staleDir = path.join(lockRoot, `${digest('https://erp.example.test\0TX-STALE-LOCK')}.lock`);
    await fs.mkdir(staleDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(staleDir, 'owner.json'),
      JSON.stringify({ pid: 999_999_999, lockId: 'dead-lock', acquiredAt: '2020-01-01T00:00:00.000Z' }),
      { mode: 0o600 },
    );

    let firstQuery = true;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      const url = new URL(raw);
      if (url.searchParams.get('transaction_id') && firstQuery) {
        firstQuery = false;
        return jsonResponse({ code: 200, data: { totalCount: 0, list: [] } });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    await withErpContext({ baseUrl: 'https://erp.example.test', token: 'tok-demo' }, async () => {
      const result = await commissionCreate({
        project: 'JY',
        platform: 'Shopify',
        transactionId: 'TX-STALE-LOCK',
        money: '10.00',
        currency: 'USD',
        payType: 'paypal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        dryRun: false,
      });
      assert.equal(result.dryRun, false);
      assert.equal(result.recordId, '8100');
      assert.equal(result.verifiedByReadback, true);
    });
  });
});

test('commission_create isolates explicit account override from outer ERP context across options, dedupe, post and readback', async () => {
  const observed: Array<{ route: string | null; method: string; token: string | null }> = [];
  let created = false;
  let outerGetSessionCalls = 0;

  await withMockFetch((url, init) => {
    const route = url.searchParams.get('r');
    const method = init?.method ?? 'GET';
    const token = new Headers(init?.headers).get('token');
    observed.push({ route, method, token });

    if (route === '/user/check-login') {
      const body = JSON.parse(String(init?.body)) as { username: string };
      assert.equal(body.username, 'ACCOUNT_B');
      return jsonResponse({ code: 200, data: { token: 'token-account-b', user_id: '202' } });
    }
    if (route === '/marketing/commission-management/create') {
      created = true;
      return jsonResponse({ code: 200, msg: '操作成功', data: '7202' });
    }
    if (url.searchParams.get('transaction_id')) {
      const list = created
        ? [{
          id: '7202',
          order_id: '0',
          transaction_id: 'TX-CROSS-CTX',
          money: '50.00',
          currency: 'USD',
          auction_site: 'JY',
          auction_site_type: 'Shopify',
          pay_type: 'paypal',
          pay_date: '2026-12-23',
          use_group: '外联',
          use_type: '联盟佣金',
          remark: '',
          is_verified_text: '待核对',
          add_time: '2026-12-24 16:35:00',
        }]
        : [];
      return jsonResponse({ code: 200, data: { totalCount: list.length, list } });
    }
    return jsonResponse({ code: 200, data: { totalCount: 0, list: [], selected_options: SELECTED_OPTIONS } });
  }, async () => {
    await withErpContext(
      {
        baseUrl: 'https://erp.example.test',
        token: 'token-account-a',
        getSession: async () => {
          outerGetSessionCalls += 1;
          return { token: 'token-account-a' };
        },
      },
      async () => {
        const result = await commissionCreate({
          project: 'JY',
          platform: 'Shopify',
          transactionId: 'TX-CROSS-CTX',
          money: '50.00',
          currency: 'USD',
          payType: 'paypal',
          payDate: '2026-12-23',
          useGroup: '外联',
          useType: '联盟佣金',
          dryRun: false,
          username: 'ACCOUNT_B',
          password: 'PASSWORD_B',
        });
        assert.equal(result.dryRun, false);
        assert.equal(result.recordId, '7202');
      },
    );
  });

  assert.equal(outerGetSessionCalls, 0);
  const authenticatedCalls = observed.filter((entry) => entry.route !== '/user/check-login');
  assert.equal(authenticatedCalls.length, 4);
  for (const call of authenticatedCalls) {
    assert.equal(call.token, 'token-account-b', `${call.method} ${call.route} must use account B token`);
  }
});

test('MCP discovery exposes commission_list and commission_create with valid examples', async () => {
  assert.ok(listOperations('佣金录入').some(({ name }) => name === 'commission_create'));
  assert.ok(listOperations('佣金列表').some(({ name }) => name === 'commission_list'));
  const desc = await describeOperation('commission_create');
  assert.equal(desc.effect, 'write');
  assert.match(desc.requirements.join('\n'), /create_user/);
  const example = desc.examples?.[0];
  assert.ok(example);
  const op = await getOperation(example.operation);
  const parsed = op.schema.parse(example.params) as Record<string, unknown>;
  assert.equal(parsed.project, 'JY');
  assert.equal(parsed.dryRun, true);
});
