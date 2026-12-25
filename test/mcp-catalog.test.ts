import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spyOn, test } from 'bun:test';
import type { z } from 'zod';
import {
  listOperations,
  describeOperation,
  getOperation,
  type OperationEffect,
} from '../src/mcp-catalog.ts';
import type { ArgSpec } from '../src/query.ts';
import { erpClient } from '../src/shared.ts';
import { writeTable } from '../src/xlsx-merge.ts';

type Cleanup = () => void | Promise<void>;

async function withCleanup(fn: (after: (cb: Cleanup) => void) => Promise<void> | void): Promise<void> {
  const cleanups: Cleanup[] = [];
  const after = (cb: Cleanup) => { cleanups.push(cb); };
  let primaryError: unknown;
  let hasPrimary = false;
  try {
    await fn(after);
  } catch (error) {
    primaryError = error;
    hasPrimary = true;
  }
  let cleanupError: unknown;
  let hasCleanupError = false;
  for (const cb of cleanups.reverse()) {
    try {
      await cb();
    } catch (error) {
      if (!hasCleanupError) {
        cleanupError = error;
        hasCleanupError = true;
      }
    }
  }
  if (hasPrimary) throw primaryError;
  if (hasCleanupError) throw cleanupError;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hidden = new Set(['username', 'password', 'token', 'output']);

const business: ReadonlyArray<readonly [string, string, OperationEffect, string, string?]> = [
  ['market_order_list', '查询市场订单与订单原始字段', 'read', 'market-order-list.ts'],
  ['commission_list', '查询营销佣金管理记录与核对状态', 'read', 'commission-list.ts'],
  ['catalog_list', '查找商品分类与分类 ID', 'read', 'catalog-list.ts'],
  ['category_summary', '按分类统计 SKU 记录行数，不是销量或排名；自动抓取全部分页，成本高', 'read', 'category-summary.ts'],
  ['game_product_batch', '批量查询多个商品 SKU', 'read', 'game-product-batch.ts'],
  ['game_product_list', '按 SKU、名称或分类搜索商品', 'read', 'game-product-list.ts'],
  ['product_detail', '按商品 ID 或 ASIN 查询 ERP 商品详情与图片', 'read', 'product-detail.ts'],
  ['product_images', '按精确 SKU 查询 ERP 完整图集：橱窗图、小图、包装图、宣传图、样品图', 'read', 'product-images.ts'],
  ['sales_volume_ranking', '查询 SKU 销量/销售排名、热销 Top N；默认顶级物料，异步导出 CSV 后排名，需 requestId', 'export', 'sales-volume-ranking.ts'],
  ['sales_volume_export', '异步导出销量 CSV；需要文件时使用，不用于快速 Top N 查询', 'export', 'sales-volume-export.ts'],
  ['supply_evidence', '查询计划、库存及货物流转凭证', 'read', 'supply-evidence.ts'],
  ['stocking_assembly_inbound', '统计备货拼装的实际入库数量', 'read', 'stocking-assembly-inbound.ts'],
  ['packing_order_list', '查询装箱单列表', 'read', 'packing-order-list.ts'],
  ['packing_order_pages', '逐页读取装箱记录并输出 NDJSON', 'stream', 'packing-order-list.ts', 'pages'],
  ['packing_detail', '查询单箱明细', 'read', 'packing-detail.ts'],
  ['plan_delivery_order_list', '查询历史配货明细', 'read', 'plan-delivery-order-list.ts'],
  ['packing_detail_export', '导出装箱明细 XLSX', 'export', 'packing-detail-export.ts'],
  ['packing_batch_list', '查询配货批次', 'read', 'packing-batch-list.ts'],
  ['packing_batch_detail', '查询配货批次的 SKU 与 BOM 明细', 'read', 'packing-batch-detail.ts'],
  ['outer_package_list', '查询外包装规格与版本', 'read', 'outer-package-list.ts'],
  ['inventory_list', '查询库存批次或仓库汇总', 'read', 'inventory-list.ts'],
  ['logistics_channel_list', '查询物流渠道与运输方式', 'read', 'logistics-channel-list.ts'],
  ['product_declaration_list', '查询商品申报主数据', 'read', 'product-declaration-list.ts'],
  ['erp_options', '读取实时仓库、状态等枚举', 'read', 'erp-options.ts'],
  ['product_unfinished_purchase_list', '查询成品采购未完成列表', 'read', 'product-unfinished-purchase-list.ts'],
  ['product_unfinished_purchase_pages', '逐页读取成品采购未完成记录并输出 NDJSON', 'stream', 'product-unfinished-purchase-list.ts', 'pages'],
  ['material_unfinished_purchase_list', '查询素材采购未完成列表', 'read', 'material-unfinished-purchase-list.ts'],
  ['material_unfinished_purchase_pages', '逐页读取素材采购未完成记录并输出 NDJSON', 'stream', 'material-unfinished-purchase-list.ts', 'pages'],
];

const apiOperations: ReadonlyArray<readonly [string, string, OperationEffect]> = [
  ['export_game_products', '导出在用或停用商品 XLSX', 'export'],
  ['export_outer_packages', '导出外包装规格 XLSX', 'export'],
];

const schemaOperations: ReadonlyArray<readonly [string, string, OperationEffect, string]> = [
  ['market_order_export', '异步导出市场订单（测评订单）XLSX；时间范围必填，支持字段分组与单元格合并控制', 'export', 'market-order-export.ts'],
  ['export_packing_freeze', '导出调库冻结 XLSX', 'export', 'packing-freeze-export.ts'],
  ['export_product_declaration_archive', '导出商品申报归档 XLSX', 'export', 'product-declaration-archive-export.ts'],
];

interface JsonSchemaProperties {
  properties: Record<string, { default?: unknown; description?: string }>;
  additionalProperties?: boolean;
}

test('the independent MCP registry preserves all business metadata and public API parity', async () => {
  const metadata = listOperations()
    .map(({ name, description, effect }) => [name, description, effect])
    .sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(
    metadata,
    [
      ...business.map(([name, description, effect]) => [name, description, effect]),
      ...apiOperations.map(([name, description, effect]) => [name, description, effect]),
      ...schemaOperations.map(([name, description, effect]) => [name, description, effect]),
      ['market_order_create', '预览或创建红人市场订单，按 SKU 项目拆单', 'write'],
      ['commission_create', '预览或录入营销佣金记录，按交易号精确查重', 'write'],
    ].sort(([a], [b]) => a.localeCompare(b)),
  );
  const expected = [
    ...business.map(([name]) => name),
    ...apiOperations.map(([name]) => name),
    ...schemaOperations.map(([name]) => name),
    'commission_create',
  ].sort();
  const api = await import('../src/index.ts');
  const callable = Object.entries(api)
    .filter(([name]) => name !== 'erpClient' && name !== 'createAccountPool')
    .map(([name]) => name)
    .sort();
  const overrides: Record<string, string> = { erp_options: 'erpOptions', packing_detail_export: 'exportPackingDetails' };
  const publicNames = expected
    .map((name) => overrides[name] || name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()))
    .sort();
  assert.deepEqual(callable, publicNames);
  assert.deepEqual(listOperations('product_detail'), listOperations().filter(({ name }) => name === 'product_detail'));
  assert.equal(listOperations('商品').length > 0, true);
  assert.deepEqual(listOperations('export products').map(({ name }) => name), ['export_game_products']);
  assert.equal(listOperations('库存 仓库').some(({ name }) => name === 'inventory_list'), true);
  assert.deepEqual(listOperations('no_such_operation'), []);
  for (const item of listOperations()) assert.deepEqual(Object.keys(item).sort(), ['description', 'effect', 'name']);
  for (const name of ['login', 'logout', 'setup', 'mcp', 'erpClient', 'options', 'constructor', '__proto__']) {
    await assert.rejects(getOperation(name), /Unknown ERP operation/);
    await assert.rejects(describeOperation(name), /Unknown ERP operation/);
  }
});

test('sales discovery prioritizes ranking intent and explains exhaustive category counts', async () => {
  for (const query of ['销售', '销量', '排名', '排行', '热销', 'TOP', 'SKU', '销售 排名', 'sku sales']) {
    assert.equal(listOperations(query)[0].name, 'sales_volume_ranking', query);
  }
  for (const query of ['分类', '行数', '分类 计数', '销售 记录', 'category_summary']) {
    assert.equal(listOperations(query)[0].name, 'category_summary', query);
  }
  assert.equal(listOperations('销售 导出')[0].name, 'sales_volume_export');
  assert.deepEqual(listOperations('sales_volume_ranking').map(({ name }) => name), ['sales_volume_ranking']);
  const category = await describeOperation('category_summary');
  const categorySchema = category.inputSchema as unknown as JsonSchemaProperties;
  assert.match(category.description, /不是销量或排名/);
  assert.match(category.requirements.join('\n'), /全部匹配分页/);
  assert.match(category.requirements.join('\n'), /不要先运行此工具/);
  assert.equal(categorySchema.properties.productTypeCate.default, '');
  const ranking = await describeOperation('sales_volume_ranking');
  const rankingSchema = ranking.inputSchema as unknown as JsonSchemaProperties;
  assert.equal(rankingSchema.properties.productTypeCate.default, '5');
  assert.match(ranking.requirements.join('\n'), /指定 sku 时精确过滤/);
  assert.equal(rankingSchema.properties.source.default, 'export');
  assert.match(ranking.requirements.join('\n'), /稳定 requestId/);
  const example = ranking.examples?.[0];
  assert.ok(example);
  assert.equal(example.operation, ranking.name);
  const rankingOp = await getOperation(example.operation);
  const params = rankingOp.schema.parse(example.params) as Record<string, unknown>;
  assert.equal(params.auctionSite, 'JY');
  assert.equal(params.productTypeCate, '5');
  assert.equal(params.pageSize, 10);
  assert.equal(params.fetchAll, false);
  assert.equal(params.sku, '');
});

test('all MCP schemas preserve every business argument primitive, default and omission', async () => {
  for (const [name, , effect, script] of business) {
    const operation = await getOperation(name);
    const mod = (await import(`../src/${script}`)) as { args: ArgSpec[] };
    const args = mod.args.filter((arg) => !hidden.has(arg.name) && !(effect === 'stream' && arg.name === 'fetchAll'));
    const expected = Object.fromEntries(args.filter((arg) => arg.default !== undefined).map((arg) => [arg.name, arg.default]));
    assert.deepEqual(operation.schema.parse({}), expected, name);
    const shape = (operation.schema as z.ZodObject<Record<string, z.ZodType>>).shape;
    assert.deepEqual(Object.keys(shape).sort(), args.map((arg) => arg.name).sort(), name);
    const described = await describeOperation(operation.name);
    const inputSchema = described.inputSchema as unknown as JsonSchemaProperties;
    assert.equal(described.execution, 'job');
    assert.equal(described.effect, effect);
    assert.equal(inputSchema.additionalProperties, false);
    for (const arg of args) {
      const validValues: Record<ArgSpec['type'], unknown> = { string: 'valid-alias', int: 7, bool: true };
      const value = validValues[arg.type];
      const parsed = operation.schema.parse({ [arg.name]: value }) as Record<string, unknown>;
      assert.equal(parsed[arg.name], value, `${name}.${arg.name}`);
      const invalidByType: Record<ArgSpec['type'], unknown[]> = {
        string: [7, true],
        int: ['7', true, 1.5],
        bool: ['true', 1],
      };
      for (const wrong of [null, [], {}, ...invalidByType[arg.type]]) {
        assert.equal(
          operation.schema.safeParse({ [arg.name]: wrong }).success,
          false,
          `${name}.${arg.name} rejects ${JSON.stringify(wrong)}`,
        );
      }
      assert.equal(inputSchema.properties[arg.name].description, arg.help);
      if (arg.default !== undefined) assert.deepEqual(inputSchema.properties[arg.name].default, arg.default);
      if (arg.choices) assert.ok(described.requirements.some((line) => line.includes(arg.choices!.join(', '))));
    }
  }
  for (const name of ['packing_order_list', 'packing_order_pages']) {
    const operation = await getOperation(name);
    const options = operation.schema.parse({ packingNo: 'PACK-1' }) as Record<string, unknown>;
    for (const field of ['project', 'warehouses', 'startDate', 'endDate']) assert.equal(Object.hasOwn(options, field), false);
  }
  const pages = (await getOperation('packing_order_pages')).schema;
  assert.equal(Object.hasOwn(pages.parse({}) as Record<string, unknown>, 'fetchAll'), false);
  assert.equal(pages.safeParse({ fetchAll: true }).success, false);
});

test('all operation boundaries exclude credentials, output, hooks and arbitrary parameters', async () => {
  for (const { name } of listOperations()) {
    const operation = await getOperation(name);
    const described = await describeOperation(name);
    const inputSchema = described.inputSchema as unknown as JsonSchemaProperties;
    const valid = name === 'export_outer_packages'
      ? { flowStatus: '1' }
      : name === 'market_order_export'
        ? { startDate: '2026-12-23', endDate: '2026-12-23' }
        : name === 'market_order_create'
          ? { influencerCode: 'DEMO-CUSTOMER', skus: ['DEMO-SKU'] }
          : name === 'commission_create'
            ? {
              project: 'JY',
              platform: 'Shopify',
              transactionId: 'DEMO-TXN-001',
              money: '10.00',
              currency: 'USD',
              payType: 'paypal',
              payDate: '2026-12-23',
              useGroup: '外联',
              useType: '联盟佣金',
            }
            : {};
    for (const field of [...hidden, 'baseUrl', 'url', 'route', 'onProgress', 'outputPath', 'pool', 'unexpected']) {
      assert.equal(operation.schema.safeParse({ ...valid, [field]: 'injected' }).success, false, `${name}.${field}`);
      assert.throws(() => operation.invoke({ ...valid, [field]: 'injected' }));
      assert.equal(Object.hasOwn(inputSchema.properties, field), false);
    }
  }
});

test('API-only schemas permit arbitrary unique ERP field names and all known outer flow codes', async () => {
  const products = (await getOperation('export_game_products')).schema;
  assert.deepEqual(products.parse({}), { fields: ['sku', 'name_cn', 'price'], disused: false });
  assert.deepEqual((products.parse({ fields: ['custom_erp_field'] }) as { fields: string[] }).fields, ['custom_erp_field']);
  for (const fields of [[], [''], ['  '], ['sku', 'sku'], [1], 'sku']) assert.equal(products.safeParse({ fields }).success, false);
  const outer = (await getOperation('export_outer_packages')).schema;
  for (const flowStatus of ['1', '2', '3', '4', '5', 1, 2, 3, 4, 5]) assert.equal(outer.safeParse({ flowStatus }).success, true);
  for (const flowStatus of ['', '0', '6', 0, 6, 1.5, null, true]) assert.equal(outer.safeParse({ flowStatus }).success, false);
  assert.equal(outer.safeParse({}).success, false);
});

test('startup and listing load no business code and perform no config/session/network/output work', () => {
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import childProcess from 'node:child_process';

    const loaded = [];
    Bun.plugin({
      name: 'track-startup-loads',
      setup(build) {
        build.onLoad({ filter: /\\/src\\/.*\\.ts$/ }, (args) => {
          loaded.push(args.path.split('/').pop());
        });
      },
    });

    const origReadSync = fs.readFileSync;
    fs.readFileSync = function (name, ...rest) {
      if (String(name).includes('catalog-no-read')) throw new Error('config/session read');
      return origReadSync.call(this, name, ...rest);
    };
    const origReadAsync = fsp.readFile;
    fsp.readFile = function (name, ...rest) {
      if (String(name).includes('catalog-no-read')) throw new Error('config/session read');
      return origReadAsync.call(this, name, ...rest);
    };
    fs.writeFileSync = () => { throw new Error('unexpected disk mutation'); };
    fs.mkdirSync = () => { throw new Error('unexpected disk mutation'); };
    globalThis.fetch = () => { throw new Error('unexpected network'); };
    childProcess.spawnSync = () => { throw new Error('unexpected process'); };

    const catalog = await import('./src/mcp-catalog.ts');
    assert.equal(catalog.listOperations().length, 35);
    assert.equal(catalog.listOperations('inventory').length, 1);
    assert.deepEqual(loaded, ['mcp-catalog.ts']);
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      NEW_ERP_CONFIG: '/catalog-no-read/config.json',
      NEW_ERP_SESSION_FILE: '/catalog-no-read/session.json',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
});

test('describing one operation loads only selected metadata and never business execution', () => {
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';

    const loaded = new Set();
    Bun.plugin({
      name: 'track-describe-loads',
      setup(build) {
        build.onLoad({ filter: /\\/src\\/.*\\.ts$/ }, (args) => {
          loaded.add(args.path.split('/').pop());
        });
      },
    });

    const catalog = await import('./src/mcp-catalog.ts');
    const origReadSync = fs.readFileSync;
    fs.readFileSync = function (name, ...rest) {
      if (String(name).includes('catalog-no-read')) throw new Error('config/session read');
      return origReadSync.call(this, name, ...rest);
    };
    const origReadAsync = fsp.readFile;
    fsp.readFile = function (name, ...rest) {
      if (String(name).includes('catalog-no-read')) throw new Error('config/session read');
      return origReadAsync.call(this, name, ...rest);
    };
    globalThis.fetch = () => { throw new Error('business invoked'); };

    const description = await catalog.describeOperation('product_declaration_list');
    assert.ok(description.inputSchema.properties.sku);
    assert.equal(loaded.has('product-declaration-list.ts'), true);
    for (const filename of ['game-product-list.ts', 'packing-order-list.ts', 'sales-volume-ranking.ts']) {
      assert.equal(loaded.has(filename), false, filename + ' should not be loaded');
    }
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      NEW_ERP_CONFIG: '/catalog-no-read/config.json',
      NEW_ERP_SESSION_FILE: '/catalog-no-read/session.json',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
});

test('every MCP adapter invokes its existing callable and only exports receive private hooks', () => withCleanup(async () => {
  const onProgress = async () => {};
  const hooks = { outputPath: '/private/job/output', onProgress };
  for (const [name, , effect, script, method] of business) {
    const operation = await getOperation(name);
    const mod = (await import(`../src/${script}`)) as Record<string, (...args: unknown[]) => unknown>;
    const expected = operation.schema.parse({}) as Record<string, unknown>;
    if (effect === 'export') {
      assert.throws(() => operation.invoke({}), /outputPath/);
      expected.output = hooks.outputPath;
      if (['packing_detail_export', 'sales_volume_ranking'].includes(name)) expected.onProgress = onProgress;
    }
    const result = effect === 'stream' ? (async function* () { yield { list: [1] }; })() : { original: name };
    const methodName = method || (effect === 'stream' ? 'pages' : 'main');
    const spy = spyOn(mod, methodName).mockImplementation((options: unknown) => {
      assert.deepEqual(options, expected, name);
      return result;
    });
    try {
      assert.equal(operation.invoke({}, hooks), result, name);
      assert.equal(spy.mock.calls.length, 1);
      if (effect === 'stream') {
        const pages: unknown[] = [];
        for await (const page of result as AsyncIterable<unknown>) pages.push(page);
        assert.deepEqual(pages, [{ list: [1] }]);
      }
    } finally {
      spy.mockRestore();
    }
  }
  for (const [name, , , script] of schemaOperations) {
    const operation = await getOperation(name);
    const mod = (await import(`../src/${script}`)) as Record<string, (...args: unknown[]) => unknown>;
    const sample = name === 'market_order_export' ? { startDate: '2026-12-23', endDate: '2026-12-23' } : {};
    const expected = { ...(operation.schema.parse(sample) as Record<string, unknown>), output: hooks.outputPath, onProgress };
    assert.throws(() => operation.invoke(sample), /outputPath/);
    const result = { original: name };
    const spy = spyOn(mod, 'main').mockImplementation((options: unknown) => {
      assert.deepEqual(options, expected, name);
      return result;
    });
    try {
      assert.equal(operation.invoke(sample, hooks), result, name);
      assert.equal(spy.mock.calls.length, 1);
    } finally {
      spy.mockRestore();
    }
  }
  {
    const operation = await getOperation('market_order_create');
    const mod = (await import('../src/market-order-create.ts')) as unknown as Record<string, (...args: unknown[]) => unknown>;
    const sample = { influencerCode: 'DEMO-CUSTOMER', skus: ['DEMO-SKU'] };
    const expected = operation.schema.parse(sample) as Record<string, unknown>;
    const result = { original: 'market_order_create' };
    const spy = spyOn(mod, 'main').mockImplementation((options: unknown, receivedHooks: unknown) => {
      assert.deepEqual(options, expected, 'market_order_create');
      assert.equal(receivedHooks, hooks, 'market_order_create hooks');
      return result;
    });
    try {
      assert.equal(operation.invoke(sample, hooks), result, 'market_order_create');
      assert.equal(spy.mock.calls.length, 1);
    } finally {
      spy.mockRestore();
    }
  }
  {
    const operation = await getOperation('commission_create');
    const mod = (await import('../src/commission-create.ts')) as unknown as Record<string, (...args: unknown[]) => unknown>;
    const sample = {
      project: 'JY',
      platform: 'Shopify',
      transactionId: 'DEMO-TXN-001',
      money: '10.00',
      currency: 'USD',
      payType: 'paypal',
      payDate: '2026-12-23',
      useGroup: '外联',
      useType: '联盟佣金',
    };
    const expected = operation.schema.parse(sample) as Record<string, unknown>;
    const result = { original: 'commission_create' };
    const spy = spyOn(mod, 'main').mockImplementation((options: unknown, receivedHooks: unknown) => {
      assert.deepEqual(options, expected, 'commission_create');
      assert.equal(receivedHooks, hooks, 'commission_create hooks');
      return result;
    });
    try {
      assert.equal(operation.invoke(sample, hooks), result, 'commission_create');
      assert.equal(spy.mock.calls.length, 1);
    } finally {
      spy.mockRestore();
    }
  }
}));

test('market_order_export discovery, schema validation and example parity', async () => {
  assert.equal(listOperations('市场订单 导出')[0].name, 'market_order_export');
  assert.equal(listOperations('测评订单')[0].name, 'market_order_export');
  const described = await describeOperation('market_order_export');
  const inputSchema = described.inputSchema as unknown as JsonSchemaProperties;
  assert.equal(described.effect, 'export');
  assert.equal(described.execution, 'job');
  assert.equal(inputSchema.additionalProperties, false);
  assert.match(described.requirements.join('\n'), /EXPORT_BUSY/);
  const example = described.examples?.[0];
  assert.ok(example);
  assert.equal(example.operation, 'market_order_export');
  const op = await getOperation('market_order_export');
  const parsed = op.schema.parse(example.params) as Record<string, unknown>;
  assert.equal(parsed.timeType, 'input_date');
  assert.equal(parsed.mergeCells, false);
  assert.equal(op.schema.safeParse({ startDate: '2026-12-23', endDate: '2026-12-23', fields: { basic: ['id', 'custom_erp_col'] } }).success, true);
  assert.equal(op.schema.safeParse({ startDate: '2026-12-23', endDate: '2026-12-22' }).success, false);
  assert.equal(op.schema.safeParse({ startDate: '2026-12-23', endDate: '2026-12-23', fields: ['unknown_col'] }).success, false);
  assert.equal(op.schema.safeParse({}).success, false);
});

test('API export adapters call actual public exports with their intended ERP routes and fields', () => withCleanup(async (after) => {
  const tokenSpy = spyOn(erpClient, 'resolveToken').mockImplementation(async () => 'fixture-token');
  after(() => tokenSpy.mockRestore());
  const baseUrlSpy = spyOn(erpClient, 'getBaseUrl').mockImplementation(() => 'https://fixture.invalid');
  after(() => baseUrlSpy.mockRestore());

  interface Submission {
    route: string | null;
    fields?: string[];
    flowStatus: string | null;
  }
  let submitted: Submission | undefined;
  const submissions: Submission[] = [];

  const requestSpy = spyOn(erpClient, 'requestJson').mockImplementation(async (value, options) => {
    const url = new URL(value);
    const route = url.searchParams.get('r');
    if (route === '/settings/download-center/index') {
      return {
        data: {
          list: submitted
            ? [{
              id: 10,
              status: '3',
              route_url: submitted.route?.slice(1),
              field_selects: JSON.stringify({ basic: submitted.fields }),
              add_condition: JSON.stringify(
                submitted.route?.includes('outer-package')
                  ? { flow_status: submitted.flowStatus }
                  : { data_range_type: '1', inventory_display_mode: '1', export_data_type: '1' },
              ),
            }]
            : [],
        },
      };
    }
    const body = options?.body;
    const fields = body instanceof FormData
      ? [...body.entries()]
        .filter(([key]) => key.startsWith('request_data[export_filed]'))
        .map(([, val]) => String(val))
      : undefined;
    submitted = { route, fields, flowStatus: url.searchParams.get('flow_status') };
    submissions.push(submitted);
    return { data: {} };
  });
  after(() => requestSpy.mockRestore());

  const sampleXlsx = writeTable([['sku', 'price'], ['DEMO-SKU', '10']]);
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (value: string | URL | Request, options?: RequestInit) => {
    const targetUrl = typeof value === 'string' || value instanceof URL ? String(value) : value.url;
    assert.equal(new URL(targetUrl).searchParams.get('r'), '/settings/download-center/download-file');
    assert.equal(new Headers(options?.headers).get('token'), 'fixture-token');
    return new Response(new Uint8Array(sampleXlsx), { headers: { 'content-disposition': 'attachment; filename=export.xlsx' } });
  }) as unknown as typeof fetch);
  after(() => fetchSpy.mockRestore());

  const exportProducts = await getOperation('export_game_products');
  for (const disused of [false, true]) {
    submitted = undefined;
    const result = (await exportProducts.invoke({ fields: ['custom_erp_field'], disused })) as { taskId: string; file: Buffer };
    assert.equal(result.taskId, '10');
    assert.ok(Buffer.isBuffer(result.file));
    assert.equal(submitted!.route, disused ? '/products/game-product-list/disuse-product-export' : '/products/game-product-list/product-export');
    assert.deepEqual(submitted!.fields, ['custom_erp_field']);
  }
  submitted = undefined;
  const exportOuter = await getOperation('export_outer_packages');
  const result = (await exportOuter.invoke({ flowStatus: 2 })) as { taskId: string; file: Buffer };
  assert.ok(Buffer.isBuffer(result.file));
  assert.equal(submitted!.route, '/products/outer-package-product/export');
  assert.equal(submitted!.flowStatus, '2');
  assert.equal(submissions.length, 3);
}));
