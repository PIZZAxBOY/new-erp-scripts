import erpClient, { ArgumentError } from './shared.ts';
import {
  erpIndexUrl,
  normalizeRouteUrl,
  runDownloadCenterExport,
  type DownloadCenterExportOptions,
  type DownloadCenterTaskRow,
  type ExportWorkbookBufferResult,
  type ExportWorkbookFileResult,
  type ExportWorkbookResult,
} from './export-center.ts';

const OUTER_PACKAGE_EXPORT_ROUTE = '/products/outer-package-product/export';
const VALID_FLOW_STATUSES = new Set(['1', '2', '3', '4', '5']);

export interface ExportOuterPackagesOptions extends DownloadCenterExportOptions {
  flowStatus?: string | number;
}

export function matchesOuterPackageExportTask(row: DownloadCenterTaskRow, flowStatus: string): boolean {
  if (!row || !row.id) return false;
  if (normalizeRouteUrl(row.route_url) !== OUTER_PACKAGE_EXPORT_ROUTE.slice(1)) return false;
  try {
    if (typeof row.add_condition !== 'string') return false;
    const condition: unknown = JSON.parse(row.add_condition);
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
    return String((condition as Record<string, unknown>).flow_status) === flowStatus;
  } catch {
    return false;
  }
}

export async function exportOuterPackages(
  options: ExportOuterPackagesOptions & { outputPath: string },
): Promise<ExportWorkbookFileResult>;
export async function exportOuterPackages(
  options: ExportOuterPackagesOptions & { output: string },
): Promise<ExportWorkbookFileResult>;
export async function exportOuterPackages(
  options?: ExportOuterPackagesOptions & { outputPath?: undefined; output?: undefined },
): Promise<ExportWorkbookBufferResult>;
export async function exportOuterPackages(
  options?: ExportOuterPackagesOptions,
): Promise<ExportWorkbookResult>;
export async function exportOuterPackages(
  options: ExportOuterPackagesOptions = {},
): Promise<ExportWorkbookResult> {
  const flowStatus = String(options.flowStatus);
  if (!VALID_FLOW_STATUSES.has(flowStatus)) {
    throw new ArgumentError('flowStatus must be 1–5');
  }
  return runDownloadCenterExport({
    label: 'ERP 外包装导出',
    options,
    submit: async (authToken, timeoutMs, signal) =>
      (await erpClient.requestJson(erpIndexUrl(OUTER_PACKAGE_EXPORT_ROUTE, { flow_status: flowStatus }), {
        headers: { token: authToken },
        label: 'ERP 外包装导出',
        timeoutMs,
        signal,
      })) as Record<string, unknown>,
    matchesTask: (row) => matchesOuterPackageExportTask(row, flowStatus),
  });
}

export const main = exportOuterPackages;
