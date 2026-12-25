import { z } from 'zod';
import erpClient from './shared.ts';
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

export const PRODUCT_DECLARATION_ARCHIVE_EXPORT_ROUTE = '/products/product-declare-archive/export';

export type ExportProductDeclarationArchiveOptions = DownloadCenterExportOptions;

export const schema = z.strictObject({});

export function matchesProductDeclarationArchiveTask(row: DownloadCenterTaskRow): boolean {
  if (!row || !row.id) return false;
  return normalizeRouteUrl(row.route_url) === PRODUCT_DECLARATION_ARCHIVE_EXPORT_ROUTE.slice(1);
}

export async function exportProductDeclarationArchive(
  options: ExportProductDeclarationArchiveOptions & { outputPath: string },
): Promise<ExportWorkbookFileResult>;
export async function exportProductDeclarationArchive(
  options: ExportProductDeclarationArchiveOptions & { output: string },
): Promise<ExportWorkbookFileResult>;
export async function exportProductDeclarationArchive(
  options?: ExportProductDeclarationArchiveOptions & { outputPath?: undefined; output?: undefined },
): Promise<ExportWorkbookBufferResult>;
export async function exportProductDeclarationArchive(
  options?: ExportProductDeclarationArchiveOptions,
): Promise<ExportWorkbookResult>;
export async function exportProductDeclarationArchive(
  options: ExportProductDeclarationArchiveOptions = {},
): Promise<ExportWorkbookResult> {
  return runDownloadCenterExport({
    label: 'ERP 申报归档导出',
    options,
    submit: async (authToken, timeoutMs, signal) =>
      (await erpClient.requestJson(erpIndexUrl(PRODUCT_DECLARATION_ARCHIVE_EXPORT_ROUTE), {
        headers: { token: authToken },
        label: 'ERP 申报归档导出',
        timeoutMs,
        signal,
      })) as Record<string, unknown>,
    matchesTask: (row) => matchesProductDeclarationArchiveTask(row),
  });
}

export const main = exportProductDeclarationArchive;
