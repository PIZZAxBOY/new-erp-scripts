import { z } from 'zod';
import erpClient from './shared.ts';
import {
  erpIndexUrl,
  normalizeRouteUrl,
  runDownloadCenterExport,
  validateRelativeErpRoute,
  type DownloadCenterExportOptions,
  type DownloadCenterTaskRow,
  type ExportWorkbookBufferResult,
  type ExportWorkbookFileResult,
  type ExportWorkbookResult,
} from './export-center.ts';

export const DEFAULT_PACKING_FREEZE_ROUTE = '/warehouse/packing-order/down-freeze';

export interface ExportPackingFreezeOptions extends DownloadCenterExportOptions {
  route?: string;
}

export const schema = z.strictObject({});

export function matchesPackingFreezeTask(row: DownloadCenterTaskRow, route: string): boolean {
  if (!row || !row.id) return false;
  return normalizeRouteUrl(row.route_url) === route.slice(1);
}

export async function exportPackingFreeze(
  options: ExportPackingFreezeOptions & { outputPath: string },
): Promise<ExportWorkbookFileResult>;
export async function exportPackingFreeze(
  options: ExportPackingFreezeOptions & { output: string },
): Promise<ExportWorkbookFileResult>;
export async function exportPackingFreeze(
  options?: ExportPackingFreezeOptions & { outputPath?: undefined; output?: undefined },
): Promise<ExportWorkbookBufferResult>;
export async function exportPackingFreeze(
  options?: ExportPackingFreezeOptions,
): Promise<ExportWorkbookResult>;
export async function exportPackingFreeze(
  options: ExportPackingFreezeOptions = {},
): Promise<ExportWorkbookResult> {
  const route = options.route === undefined
    ? DEFAULT_PACKING_FREEZE_ROUTE
    : validateRelativeErpRoute(options.route, 'route');

  return runDownloadCenterExport({
    label: 'ERP 调库冻结导出',
    options,
    submit: async (authToken, timeoutMs, signal) =>
      (await erpClient.requestJson(erpIndexUrl(route), {
        headers: { token: authToken },
        label: 'ERP 调库冻结导出',
        timeoutMs,
        signal,
      })) as Record<string, unknown>,
    matchesTask: (row) => matchesPackingFreezeTask(row, route),
  });
}

export const main = exportPackingFreeze;
