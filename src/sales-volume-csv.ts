import { parse } from 'csv-parse/sync';
import { CommandExecutionError } from './shared.ts';

export interface SalesCsvPeriodRow {
  date: string;
  value: number;
}

export interface SalesCsvRow {
  sku: string | null;
  sales_sum: number;
  auction_site: string | null;
  auction_site_type: string | null;
  name_cn: string | null;
  catalog_name_cn: string | null;
  mean: number | null;
  country_cn: string | null;
  image_url: string | null;
  statistics_rows: SalesCsvPeriodRow[];
  csv: Record<string, string>;
}

export interface ParseSalesCsvOptions {
  aggregateBy?: string;
  expectedPeriods?: string[];
}

const FIELDS = {
  sku: ['sku'],
  sales_sum: ['sales_sum', 'value', '小计', '销量', '总销量', '销量合计'],
  auction_site: ['auction_site', '项目', '品牌'],
  auction_site_type: ['auction_site_type', '平台', '平台类型'],
  name_cn: ['name_cn', '品名', '中文名', '商品名称'],
  catalog_name_cn: ['catalog_name_cn', '类目', '分类'],
  mean: ['mean', '均值'],
  country_cn: ['country_cn', '国家'],
  image_url: ['image_url', '图片'],
} as const;

type FieldKey = keyof typeof FIELDS;

function invalid(message: string): CommandExecutionError {
  return new CommandExecutionError(`sales CSV: ${message}`);
}

function number(value: string | null | undefined, required: true, row: number): number;
function number(value: string | null | undefined, required: false, row: number): number | null;
function number(value: string | null | undefined, required: boolean, row: number): number | null {
  const text = value?.trim() ?? '';
  if (!text && !required) return null;
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) {
    throw invalid(`invalid numeric cell at row ${row}`);
  }
  const result = Number(text.replaceAll(',', ''));
  if (!Number.isFinite(result) || Math.abs(result) > Number.MAX_SAFE_INTEGER) {
    throw invalid(`numeric cell out of range at row ${row}`);
  }
  return result;
}

export function parseSalesCsv(
  file: Uint8Array | Buffer,
  { aggregateBy = 'sku', expectedPeriods }: ParseSalesCsvOptions = {},
): SalesCsvRow[] {
  let csv: string;
  try {
    csv = new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    try {
      csv = new TextDecoder('gbk', { fatal: true }).decode(file);
    } catch {
      throw invalid('unsupported or malformed text encoding; expected UTF-8 or GBK');
    }
  }
  let records: string[][];
  try {
    records = parse(csv, { bom: true, skip_empty_lines: true, max_record_size: 1024 * 1024 }) as string[][];
  } catch {
    throw invalid('malformed CSV; check quoting and column counts');
  }
  const headers = records.shift()?.map((value) => value.trim().toLowerCase());
  if (!headers?.length || headers.some((value) => !value) || new Set(headers).size !== headers.length) {
    throw invalid('missing, empty or duplicate headers');
  }
  const columns = {} as Record<FieldKey, number | undefined>;
  for (const [field, aliases] of Object.entries(FIELDS) as Array<[FieldKey, readonly string[]]>) {
    const matches = headers.flatMap((header, index) => (aliases.includes(header) ? [index] : []));
    if (matches.length > 1) throw invalid(`ambiguous ${field} columns`);
    columns[field] = matches[0];
  }
  const required: FieldKey[] =
    aggregateBy === 'platform'
      ? ['auction_site_type', 'sales_sum']
      : ['sku', 'sales_sum', ...(aggregateBy === 'sku-platform' ? (['auction_site_type'] as FieldKey[]) : [])];
  for (const field of required) {
    if (columns[field] === undefined) {
      const label = field === 'auction_site_type' ? 'platform (auction_site_type)' : field;
      throw invalid(`missing ${label} header; cannot infer totals or aggregation`);
    }
  }
  const periods = headers.flatMap((header, index) =>
    /^(?:\d{4}(?:-(?:0[1-9]|1[0-2]))?|\d{4}年(?:(?:0?[1-9]|1[0-2])月)?)$/.test(header)
      ? [{ date: header, index }]
      : [],
  );
  if (expectedPeriods) {
    const labels = periods.map(({ date }) =>
      date.replace(/^(\d{4})年(?:(\d{1,2})月)?$/, (_, year: string, month?: string) =>
        month ? `${year}-${month.padStart(2, '0')}` : year,
      ),
    );
    if (
      labels.length !== expectedPeriods.length
      || new Set(labels).size !== labels.length
      || labels.some((label) => !expectedPeriods.includes(label))
    ) {
      throw invalid('missing, duplicate or unexpected period headers');
    }
  }
  return records.map((values, index) => {
    const rowNumber = index + 2;
    const raw = Object.fromEntries(
      (Object.entries(columns) as Array<[FieldKey, number | undefined]>).map(([field, column]) => [
        field,
        column === undefined ? null : values[column].trim(),
      ]),
    ) as Record<FieldKey, string | null>;
    if (aggregateBy === 'platform') {
      if (!raw.auction_site_type) throw invalid(`missing platform at row ${rowNumber}`);
    } else if (!raw.sku) {
      throw invalid(`missing SKU at row ${rowNumber}`);
    }
    if (aggregateBy === 'sku-platform' && !raw.auction_site_type) {
      throw invalid(`missing platform at row ${rowNumber}`);
    }
    return {
      sku: raw.sku,
      auction_site: raw.auction_site,
      auction_site_type: raw.auction_site_type,
      name_cn: raw.name_cn,
      catalog_name_cn: raw.catalog_name_cn,
      country_cn: raw.country_cn,
      image_url: raw.image_url,
      sales_sum: number(raw.sales_sum, true, rowNumber),
      mean: number(raw.mean, false, rowNumber),
      statistics_rows: periods.map(({ date, index: column }) => ({
        date,
        value: number(values[column], true, rowNumber),
      })),
      csv: Object.fromEntries(headers.map((header, column) => [header, values[column]])),
    };
  });
}
