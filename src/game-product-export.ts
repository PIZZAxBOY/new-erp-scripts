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

export type GameProductFieldSection = 'basic' | 'sales' | 'inventory' | 'attribute' | 'warehouse';

export type GameProductFieldSections = Partial<Record<GameProductFieldSection, string[]>>;

export const GAME_PRODUCT_FIELD_SECTIONS: readonly GameProductFieldSection[] = Object.freeze([
  'basic',
  'sales',
  'inventory',
  'attribute',
  'warehouse',
]);

export const DEFAULT_GAME_PRODUCT_FIELDS: readonly string[] = Object.freeze(['sku', 'name_cn', 'price']);

export interface ExportGameProductsOptions extends DownloadCenterExportOptions {
  fields?: string[];
  fieldSections?: GameProductFieldSections;
  inventoryTypes?: string[];
  disused?: boolean;
}

export interface NormalizedGameProductExportRequest {
  route: string;
  fieldSections: Record<GameProductFieldSection, string[]>;
  inventoryTypes: string[];
  disused: boolean;
}

function normalizeStringList(values: unknown, label: string, allowEmpty = false): string[] {
  if (!Array.isArray(values)) {
    throw new ArgumentError(`${label} must be an array of non-empty strings`);
  }
  if (!allowEmpty && values.length === 0) {
    throw new ArgumentError(`${label} must contain at least one item`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const raw: unknown = values[i];
    if (typeof raw !== 'string') {
      throw new ArgumentError(`${label}[${i}] must be a non-empty string`);
    }
    const text = raw.trim();
    if (!text || /[\s\x00-\x1f]/.test(text)) {
      throw new ArgumentError(`${label}[${i}] must be a non-empty string without whitespace or control characters`);
    }
    if (seen.has(text)) {
      throw new ArgumentError(`${label} contains duplicate entry: ${text}`);
    }
    seen.add(text);
    normalized.push(text);
  }
  return normalized;
}

export function buildGameProductExportRequest(
  options: ExportGameProductsOptions = {},
): NormalizedGameProductExportRequest {
  if (options.disused !== undefined && typeof options.disused !== 'boolean') {
    throw new ArgumentError('disused must be true or false');
  }
  const disused = options.disused ?? false;
  const route = disused
    ? '/products/game-product-list/disuse-product-export'
    : '/products/game-product-list/product-export';

  const inventoryTypes = options.inventoryTypes === undefined
    ? []
    : normalizeStringList(options.inventoryTypes, 'inventoryTypes', true);

  const sections: Record<GameProductFieldSection, string[]> = {
    basic: [],
    sales: [],
    inventory: [],
    attribute: [],
    warehouse: [],
  };

  if (options.fieldSections !== undefined) {
    if (!options.fieldSections || typeof options.fieldSections !== 'object' || Array.isArray(options.fieldSections)) {
      throw new ArgumentError('fieldSections must be an object keyed by basic/sales/inventory/attribute/warehouse');
    }
    for (const [section, list] of Object.entries(options.fieldSections as Record<string, unknown>)) {
      if (!GAME_PRODUCT_FIELD_SECTIONS.includes(section as GameProductFieldSection)) {
        throw new ArgumentError(
          `unknown fieldSections group: ${section} (expected one of: ${GAME_PRODUCT_FIELD_SECTIONS.join(', ')})`,
        );
      }
      if (list === undefined) continue;
      sections[section as GameProductFieldSection] = normalizeStringList(
        list,
        `fieldSections.${section}`,
        true,
      );
    }
  }

  if (options.fields !== undefined) {
    if (options.fieldSections?.basic !== undefined) {
      throw new ArgumentError('cannot specify both fields and fieldSections.basic');
    }
    sections.basic = normalizeStringList(options.fields, 'fields', false);
  } else if (options.fieldSections === undefined) {
    sections.basic = [...DEFAULT_GAME_PRODUCT_FIELDS];
  }

  const totalFields = GAME_PRODUCT_FIELD_SECTIONS.reduce((sum, section) => sum + sections[section].length, 0);
  if (totalFields === 0) {
    throw new ArgumentError('at least one export field must be selected');
  }

  return { route, fieldSections: sections, inventoryTypes, disused };
}

function isEmptyConditionValue(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

function sameStringArray(actual: unknown, expected: readonly string[]): boolean {
  if (expected.length === 0) return isEmptyConditionValue(actual);
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((item, index) => String(item) === expected[index]);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function matchesGameProductExportTask(
  row: DownloadCenterTaskRow,
  expected: NormalizedGameProductExportRequest,
): boolean {
  if (!row || !row.id) return false;
  if (normalizeRouteUrl(row.route_url) !== expected.route.slice(1)) return false;

  const fieldSelects = parseJsonObject(row.field_selects);
  if (!fieldSelects) return false;
  for (const section of GAME_PRODUCT_FIELD_SECTIONS) {
    if (!sameStringArray(fieldSelects[section], expected.fieldSections[section])) return false;
  }
  for (const [key, value] of Object.entries(fieldSelects)) {
    if (!GAME_PRODUCT_FIELD_SECTIONS.includes(key as GameProductFieldSection) && !isEmptyConditionValue(value)) {
      return false;
    }
  }

  const condition = parseJsonObject(row.add_condition);
  if (!condition) return false;
  if (String(condition.data_range_type ?? '') !== '1') return false;
  if (String(condition.inventory_display_mode ?? '') !== '1') return false;
  if (String(condition.export_data_type ?? '') !== '1') return false;
  if (!sameStringArray(condition.inventory_type, expected.inventoryTypes)) return false;
  if (!isEmptyConditionValue(condition.auction_site)) return false;

  return true;
}

export async function exportGameProducts(
  options: ExportGameProductsOptions & { outputPath: string },
): Promise<ExportWorkbookFileResult>;
export async function exportGameProducts(
  options: ExportGameProductsOptions & { output: string },
): Promise<ExportWorkbookFileResult>;
export async function exportGameProducts(
  options?: ExportGameProductsOptions & { outputPath?: undefined; output?: undefined },
): Promise<ExportWorkbookBufferResult>;
export async function exportGameProducts(
  options?: ExportGameProductsOptions,
): Promise<ExportWorkbookResult>;
export async function exportGameProducts(
  options: ExportGameProductsOptions = {},
): Promise<ExportWorkbookResult> {
  const request = buildGameProductExportRequest(options);
  return runDownloadCenterExport({
    label: 'ERP 商品导出',
    options,
    submit: async (authToken, timeoutMs, signal) => {
      const body = new FormData();
      body.set('request_data[data_range_type]', '1');
      body.set('request_data[inventory_display_mode]', '1');
      body.set('request_data[export_data_type]', '1');
      for (const [index, inventoryType] of request.inventoryTypes.entries()) {
        body.set(`request_data[inventory_type][${index}]`, inventoryType);
      }
      for (const section of GAME_PRODUCT_FIELD_SECTIONS) {
        for (const [index, field] of request.fieldSections[section].entries()) {
          body.set(`request_data[export_filed][${section}][${index}]`, field);
        }
      }
      return (await erpClient.requestJson(erpIndexUrl(request.route), {
        method: 'POST',
        headers: { token: authToken },
        body,
        label: 'ERP 商品导出',
        timeoutMs,
        signal,
      })) as Record<string, unknown>;
    },
    matchesTask: (row) => matchesGameProductExportTask(row, request),
  });
}

export const main = exportGameProducts;
