import { readSession, sessionExpired, type LocalSession } from './local-session.ts';
import { normalizeBaseUrl } from './shared.ts';
import { ownerOf } from './mcp-job-store.ts';
import { createJobs, type JobSession, type JobsManager } from './mcp-jobs.ts';
import { createAccountPool } from './account-pool.ts';
import { createPool, createSplit, normalizeParallelExports, normalizeSingleAccountDays } from './sales-account-pool.ts';
import { mergeXlsx } from './xlsx-merge.ts';
import { createSalesCache, type SalesCacheConfig } from './sales-export-cache.ts';
import { createSalesDataStore, normalizeDataConfig, type SalesDataConfig } from './sales-data-store.ts';
import type { PackingAccountSplitParams, PackingExportResult } from './packing-detail-export.ts';
import * as catalog from './mcp-catalog.ts';
import { createCredentialAccounts, type CredentialSession } from './remote-accounts.ts';

export interface PoolScopeConfig {
  auctionSite: 'JY';
  productTypeCate: '5';
}

export interface RemoteRuntimeOptions {
  rootDir: string;
  sessionFiles?: string[];
  credentialFiles?: string[];
  poolScope?: PoolScopeConfig;
  maxParallelExports?: number;
  singleAccountDays?: number;
  salesCache?: Partial<SalesCacheConfig> | Record<string, unknown>;
  salesData?: Partial<SalesDataConfig> | Record<string, unknown>;
}

export interface RemoteAuthStatus {
  state: 'authenticated' | 'login_required';
  loggedIn: boolean;
  accounts: number;
  authentication?: 'password';
  autoLogin?: boolean;
  poolEnabled?: boolean;
  maxParallelExports?: number;
  reason?: 'ERP_LOGIN_FAILED';
}

export interface RemoteAuth {
  requireSession(): JobSession | Promise<JobSession>;
  status(): RemoteAuthStatus | Promise<RemoteAuthStatus>;
  close(): Promise<void>;
}

export interface RemoteRuntime {
  auth: RemoteAuth;
  jobs: JobsManager;
  close(): Promise<void>;
}

export function createRemoteRuntime({
  rootDir,
  sessionFiles,
  credentialFiles,
  poolScope,
  maxParallelExports,
  singleAccountDays,
  salesCache,
  salesData,
}: RemoteRuntimeOptions): RemoteRuntime {
  let closed = false;
  const files = credentialFiles || sessionFiles;
  if (!Array.isArray(files) || files.length < 1 || (credentialFiles && sessionFiles)) {
    throw new Error('Configure credentials or session files');
  }
  const accounts = credentialFiles ? createCredentialAccounts({ credentialFiles }) : null;
  const concurrency = normalizeParallelExports(maxParallelExports);
  const smallRangeDays = normalizeSingleAccountDays(singleAccountDays);
  const cache = createSalesCache({ rootDir, config: salesCache });
  const dataConfig = normalizeDataConfig(salesData);
  const storage = createSalesDataStore({ rootDir, config: dataConfig });
  if (
    poolScope
    && (
      poolScope.auctionSite !== 'JY'
      || poolScope.productTypeCate !== '5'
      || Object.keys(poolScope).some((key) => !['auctionSite', 'productTypeCate'].includes(key))
    )
  ) {
    throw new Error('Only explicitly verified JY top-level scope supports pooling');
  }

  function sessions(): Promise<CredentialSession[]> | LocalSession[] {
    if (accounts) return accounts.sessions();
    try {
      if (closed) throw new Error();
      const values = sessionFiles!.map((file) => readSession(file));
      if (values.some((s): s is null => !s || sessionExpired(s) || !s.username.trim())) throw new Error();
      const valid = values as LocalSession[];
      const urls = valid.map((s) => normalizeBaseUrl(s.baseUrl));
      if (new Set(urls).size !== 1 || new URL(urls[0]).protocol !== 'https:') throw new Error();
      if (
        new Set(valid.map(ownerOf)).size !== valid.length
        || new Set(valid.map((s) => s.username.toLowerCase().trim())).size !== valid.length
      ) {
        throw new Error();
      }
      return valid;
    } catch {
      throw Object.assign(new Error('Server ERP accounts require administrator attention'), { code: 'LOGIN_REQUIRED' });
    }
  }

  const auth: RemoteAuth = {
    requireSession: () =>
      accounts
        ? (sessions() as Promise<CredentialSession[]>).then((values) => values[0])
        : (sessions() as LocalSession[])[0],
    status() {
      if (accounts) {
        return (sessions() as Promise<CredentialSession[]>).then(
          (): RemoteAuthStatus => ({
            state: 'authenticated',
            loggedIn: true,
            accounts: files.length,
            authentication: 'password',
            autoLogin: true,
            poolEnabled: Boolean(poolScope),
            maxParallelExports: concurrency,
          }),
          (): RemoteAuthStatus => ({
            state: 'login_required',
            loggedIn: false,
            accounts: files.length,
            authentication: 'password',
            autoLogin: true,
            reason: 'ERP_LOGIN_FAILED',
          }),
        );
      }
      try {
        sessions();
        return {
          state: 'authenticated',
          loggedIn: true,
          accounts: sessionFiles!.length,
          poolEnabled: Boolean(poolScope),
          maxParallelExports: concurrency,
        };
      } catch {
        return { state: 'login_required', loggedIn: false, accounts: sessionFiles!.length };
      }
    },
    async close() {},
  };

  const accountPool = createAccountPool({
    getSessions: sessions,
    maxParallelExports: concurrency,
    isActive: () => !closed,
  });

  const load = createPool({
    pool: accountPool,
    scope: poolScope,
    maxParallelExports: concurrency,
    singleAccountDays: smallRangeDays,
    isActive: () => !closed,
    download: async (options) => {
      const mod = await import('./sales-volume-export.ts');
      return mod.downloadSalesCsv({ ...options, token: options.token ?? '' });
    },
  });

  const split = createSplit({
    pool: accountPool,
    maxParallelExports: concurrency,
    singleAccountDays: smallRangeDays,
    isActive: () => !closed,
    failureMessage: 'a segment failed; no partial export returned',
  });

  async function accountSplit({ start, end, query, run }: PackingAccountSplitParams): Promise<PackingExportResult> {
    const results = await split(
      start,
      end,
      ({ range, beforeSubmit, index, count }) => run(range, { beforeSubmit, index, count }),
      { accounts: poolScope ? Number.POSITIVE_INFINITY : 1 },
    );
    if (results.length === 1) return results[0];
    const partFiles = results.map((result) => result.file).filter((item): item is Buffer => Buffer.isBuffer(item));
    const file = partFiles.length ? mergeXlsx(partFiles) : null;
    const boxes = results.reduce((sum, result) => sum + (typeof result.boxes === 'number' && Number.isFinite(result.boxes) ? result.boxes : 0), 0);
    const taskIds = results.map((result) => String(result.taskId || '')).filter(Boolean);
    return { taskId: taskIds[0] || '', taskIds, query, boxes, parts: results.length, file };
  }

  const jobs = createJobs({
    rootDir,
    useExternalExportPool: files.length > 1,
    async getOperation(name) {
      const operation = await catalog.getOperation(name);
      if (name === 'sales_volume_export') {
        return {
          ...operation,
          async invoke(params, hooks) {
            const mod = await import('./sales-volume-export.ts');
            return mod.main({
              ...params,
              output: hooks.outputPath,
              onProgress: hooks.onProgress,
              loadExport: async (options: Parameters<typeof load>[0]) => {
                const context = {
                  identity: {
                    accounts: (await sessions()).map(ownerOf),
                    poolScope,
                    concurrency,
                    smallRangeDays,
                    cacheEpoch: typeof salesCache?.epoch === 'string' ? salesCache.epoch : '',
                  },
                };
                const download = (request: Parameters<typeof load>[0]) => load(request, { sort: 'sales' });
                if (!dataConfig.enabled) return cache.load(options, context, () => download(options));
                return storage.load(options, { ...context, allowRangeReuse: true }, download);
              },
            });
          },
        };
      }
      if (name === 'packing_detail_export') {
        return {
          ...operation,
          async invoke(params, hooks) {
            const mod = await import('./packing-detail-export.ts');
            return mod.main({
              ...params,
              output: hooks.outputPath,
              onProgress: (progress) => hooks.onProgress({ ...progress }),
              accountSplit,
            });
          },
        };
      }
      if (name === 'sales_volume_ranking') {
        return {
          ...operation,
          async invoke(params, hooks) {
            const mod = await import('./sales-volume-ranking.ts');
            return mod.main({
              ...params,
              onProgress: hooks.onProgress,
              loadExport: async (options: Parameters<typeof load>[0]) => {
                const sort = typeof params.sort === 'string' ? params.sort : undefined;
                const context = {
                  identity: {
                    accounts: (await sessions()).map(ownerOf),
                    poolScope,
                    concurrency,
                    smallRangeDays,
                    mean: sort === 'mean',
                    cacheEpoch: typeof salesCache?.epoch === 'string' ? salesCache.epoch : '',
                  },
                  forceRefresh: Boolean(params.forceRefresh),
                };
                if (!dataConfig.enabled) return cache.load(options, context, () => load(options, { sort }));
                const allowRangeReuse = sort !== 'mean';
                return storage.load(options, { ...context, allowRangeReuse }, (request: Parameters<typeof load>[0]) =>
                  load(request, { sort }),
                );
              },
            });
          },
        };
      }
      if (operation.effect === 'export' && files.length > 1) {
        return {
          ...operation,
          async invoke(params, hooks) {
            return accountPool.runExport(async () => operation.invoke(params, hooks));
          },
        };
      }
      return operation;
    },
  });

  return {
    auth,
    jobs,
    async close() {
      closed = true;
      accountPool.close();
      accounts?.close();
      await jobs.close();
      await auth.close();
    },
  };
}
