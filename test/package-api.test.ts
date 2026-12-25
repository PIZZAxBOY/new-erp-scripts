import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import * as srcApi from '../src/index.ts';

const root = path.resolve(import.meta.dir, '..');

const EXPECTED_EXPORTS = [
  'marketOrderList',
  'marketOrderExport',
  'commissionList',
  'commissionCreate',
  'catalogList',
  'categorySummary',
  'createAccountPool',
  'exportGameProducts',
  'exportOuterPackages',
  'exportPackingFreeze',
  'exportProductDeclarationArchive',
  'gameProductBatch',
  'gameProductList',
  'materialUnfinishedPurchaseList',
  'materialUnfinishedPurchasePages',
  'productDetail',
  'productImages',
  'productUnfinishedPurchaseList',
  'productUnfinishedPurchasePages',
  'salesVolumeExport',
  'salesVolumeRanking',
  'erpClient',
  'stockingAssemblyInbound',
  'supplyEvidence',
  'packingOrderList',
  'exportPackingDetails',
  'packingOrderPages',
  'packingDetail',
  'planDeliveryOrderList',
  'packingBatchList',
  'packingBatchDetail',
  'outerPackageList',
  'inventoryList',
  'logisticsChannelList',
  'productDeclarationList',
  'erpOptions',
].sort();

interface PackedArchive {
  filename: string;
  files: Array<{ path: string }>;
}

interface PackageManifest {
  bin?: Record<string, string>;
  exports?: Record<string, { types?: string; import?: string }>;
}

interface TextContentBlock {
  type: string;
  text: string;
}

test('package retains the stable JavaScript API exports', async () => {
  assert.equal(EXPECTED_EXPORTS.length, 36);
  assert.deepEqual(Object.keys(srcApi).sort(), EXPECTED_EXPORTS);
  const packageSpecifier: string = 'new-erp-mcp';
  const api = (await import(packageSpecifier)) as typeof srcApi;
  assert.deepEqual(Object.keys(api).sort(), EXPECTED_EXPORTS);
  assert.equal(typeof api.erpClient.loginToken, 'function');
  assert.equal(typeof api.erpClient.requestJson, 'function');
});

test('packed package exposes stdio and HTTP MCP launchers and serves two tools with 35 operations', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-mcp-package-')));
  try {
    const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(packed.status, 0, packed.stderr);
    const [archive] = JSON.parse(packed.stdout) as PackedArchive[];
    const packedPaths = archive.files.map(({ path: name }) => name);
    assert.ok(
      packedPaths.every(
        (name) => name === 'package.json' || name === 'README.md' || name.startsWith('dist/') || name.startsWith('docs/'),
      ),
      `Unexpected packed files: ${packedPaths.join(', ')}`,
    );
    for (const required of ['package.json', 'README.md', 'dist/index.mjs', 'dist/index.d.ts', 'dist/mcp.js', 'dist/mcp-http.js']) {
      assert.ok(packedPaths.includes(required), `Missing required packed file: ${required}`);
    }
    assert.ok(packedPaths.some((name) => name.startsWith('dist/types/')), 'Missing dist/types/* declarations');
    assert.equal(
      packedPaths.some((name) => name.startsWith('src/') || name.startsWith('scripts/') || name.startsWith('skills/')),
      false,
    );

    const installed = spawnSync(
      'npm',
      [
        'install',
        '--prefer-offline',
        '--prefix',
        directory,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-package-lock',
        path.join(directory, archive.filename),
      ],
      {
        cwd: directory,
        encoding: 'utf8',
      },
    );
    assert.equal(installed.status, 0, installed.stderr);
    const packageRoot = path.join(directory, 'node_modules', 'new-erp-mcp');
    const imported = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        "import * as api from 'new-erp-mcp'; console.log(JSON.stringify(Object.keys(api).sort()))",
      ],
      {
        cwd: directory,
        encoding: 'utf8',
      },
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.deepEqual(JSON.parse(imported.stdout), Object.keys(srcApi).sort());

    const consumerFile = path.join(directory, 'consumer.ts');
    const consumerConfig = path.join(directory, 'tsconfig.json');
    await fs.writeFile(
      consumerFile,
      [
        "import { commissionCreate, commissionList, createAccountPool, erpClient, exportGameProducts, exportOuterPackages, exportPackingDetails, exportPackingFreeze, exportProductDeclarationArchive, marketOrderExport, materialUnfinishedPurchaseList, materialUnfinishedPurchasePages, productUnfinishedPurchaseList, productUnfinishedPurchasePages, salesVolumeRanking, type AccountPoolCredential, type CreateAccountPoolOptions, type DownloadCenterExportProgress, type ErpAccountPool, type ExportGameProductsOptions, type ExportOuterPackagesOptions, type ExportPackingFreezeOptions, type ExportProductDeclarationArchiveOptions, type ExportWorkbookBufferResult, type ExportWorkbookFileResult, type ExportWorkbookResult, type MarketOrderExportOptions, type PackingDetailExportOptions, type QueryPagesOptions } from 'new-erp-mcp';",
        'export const checks = [commissionCreate, commissionList, createAccountPool, erpClient.getBaseUrl, exportGameProducts, exportOuterPackages, exportPackingDetails, exportPackingFreeze, exportProductDeclarationArchive, marketOrderExport, materialUnfinishedPurchaseList, materialUnfinishedPurchasePages, productUnfinishedPurchaseList, productUnfinishedPurchasePages, salesVolumeRanking];',
        'export type TypeChecks = [AccountPoolCredential, CreateAccountPoolOptions, DownloadCenterExportProgress, ErpAccountPool, ExportGameProductsOptions, ExportOuterPackagesOptions, ExportPackingFreezeOptions, ExportProductDeclarationArchiveOptions, ExportWorkbookBufferResult, ExportWorkbookFileResult, ExportWorkbookResult, MarketOrderExportOptions, PackingDetailExportOptions, QueryPagesOptions];',
      ].join('\n'),
    );
    await fs.writeFile(
      consumerConfig,
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: false,
          types: [],
        },
        files: ['consumer.ts'],
      }),
    );
    const tscBin = path.join(root, 'node_modules', '.bin', 'tsc');
    const typed = spawnSync(tscBin, ['-p', consumerConfig], { cwd: directory, encoding: 'utf8' });
    assert.equal(typed.status, 0, `${typed.stdout}\n${typed.stderr}`);

    const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')) as PackageManifest;
    assert.deepEqual(manifest.bin, {
      'new-erp-mcp': 'dist/mcp.js',
      'new-erp-mcp-http': 'dist/mcp-http.js',
    });
    assert.equal(manifest.exports?.['.']?.types, './dist/index.d.ts');

    const binEntries = await fs.readdir(path.join(directory, 'node_modules', '.bin'));
    assert.equal(binEntries.includes('new-erp'), false);
    assert.equal(binEntries.includes('new-erp-mcp'), true);
    assert.equal(binEntries.includes('new-erp-mcp-http'), true);

    const launcher = path.join(directory, 'node_modules', '.bin', 'new-erp-mcp');
    const secret = 'DO-NOT-ECHO-ARGUMENT-SECRET';
    const rejected = spawnSync('node', [launcher, `--token=${secret}`], { cwd: directory, encoding: 'utf8' });
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /does not accept command arguments/);
    assert.doesNotMatch(rejected.stdout + rejected.stderr, new RegExp(secret));

    const { Client } = await import('@modelcontextprotocol/client');
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
    const client = new Client({ name: 'installed-package-test', version: '1.0.0' });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    env.NEW_ERP_SESSION_FILE = path.join(directory, 'missing-session.json');
    env.NEW_ERP_CONFIG = path.join(directory, 'missing-config.json');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [launcher],
      cwd: directory,
      env,
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ['erp_discover', 'erp_execute']);
      const discovery = await client.callTool({ name: 'erp_discover', arguments: {} });
      const discoveryContent = discovery.content as TextContentBlock[];
      const operations = (JSON.parse(discoveryContent[0].text) as { operations: Array<{ name: string }> }).operations;
      assert.equal(operations.filter(({ name }) => !name.includes('.')).length, 35);
      assert.equal(operations.filter(({ name }) => name.includes('.')).length, 9);

      const missing = await client.callTool({
        name: 'erp_execute',
        arguments: { operation: 'product_detail', params: { id: 1 } },
      });
      const missingContent = missing.content as TextContentBlock[];
      assert.equal(missing.isError, true);
      assert.match(missingContent[0].text, /auth\.login/);
      assert.match(missingContent[0].text, /用户/);
      assert.doesNotMatch(missingContent[0].text, /new-erp\s+login/);
    } finally {
      await client.close();
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 30_000);
