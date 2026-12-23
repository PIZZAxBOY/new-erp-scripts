import {
  asNumberOrNull,
  ArgumentError,
  EmptyResultError,
  getBaseUrl,
  resolveToken,
  requestJson,
  type AuthTokenArgs,
  type CatalogRow,
} from './shared.ts';
import type { ArgSpec } from './query.ts';

export interface CatalogListOptions extends AuthTokenArgs {
  id?: string | number;
  parentId?: string | number;
  keyword?: string;
  onlyWithProducts?: boolean;
  raw?: boolean;
}

interface FlattenedCatalogRow {
  id: string | null;
  nameCn: string | null;
  fullName: string | null;
  parentId: string | null;
  path: string | null;
  level: number;
  isGame: string | null;
  status: string | null;
  productSkuCount: number | null;
  hasChildren: boolean;
  childrenIds: string;
  rawNode: Record<string, unknown>;
}

export interface CatalogListItem {
  id: string | null;
  nameCn: string | null;
  fullName: string | null;
  parentId: string | null;
  path: string | null;
  level: number;
  isGame: string | null;
  status: string | null;
  productSkuCount: number | null;
  hasChildren: boolean;
  childrenIds: string;
  rawJson: string | null;
}

function parseIdSet(value: unknown, label: string): Set<string> | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const ids = text
    .split(/[\s,，;；|]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (ids.some((id) => !/^\d+$/.test(id))) {
    throw new ArgumentError(`${label} must be numeric id list, separated by comma/space`);
  }
  return new Set(ids);
}

function flattenCatalog(nodes: unknown, parentNames: string[] = []): FlattenedCatalogRow[] {
  const rows: FlattenedCatalogRow[] = [];
  for (const node of Array.isArray(nodes) ? (nodes as CatalogRow[]) : []) {
    const children = Array.isArray(node?.son) ? node.son : [];
    const nameCn = String(node?.name_cn ?? '').trim();
    const fullName = [...parentNames, nameCn].filter(Boolean).join(' / ');
    const shallowNode: Record<string, unknown> = { ...node };
    delete shallowNode.son;
    rows.push({
      id: String(node?.id ?? '').trim() || null,
      nameCn: nameCn || null,
      fullName: fullName || null,
      parentId: String(node?.parent ?? '').trim() || null,
      path: String(node?.path ?? '').trim() || null,
      level: parentNames.length + 1,
      isGame: String(node?.is_game ?? '').trim() || null,
      status: String(node?.status ?? '').trim() || null,
      productSkuCount: asNumberOrNull(node?.productSkuCount),
      hasChildren: children.length > 0,
      childrenIds: children
        .map((child) => String(child?.id ?? '').trim())
        .filter(Boolean)
        .join(','),
      rawNode: shallowNode,
    });
    rows.push(...flattenCatalog(children, [...parentNames, nameCn]));
  }
  return rows;
}

function filterRows(rows: FlattenedCatalogRow[], argsValue: CatalogListOptions): FlattenedCatalogRow[] {
  const idSet = parseIdSet(argsValue.id, 'id');
  const parentSet = parseIdSet(argsValue.parentId, 'parentId');
  const keyword = String(argsValue.keyword ?? '').trim().toLowerCase();
  const onlyWithProducts = Boolean(argsValue.onlyWithProducts);

  return rows.filter((row) => {
    if (idSet && !idSet.has(String(row.id))) return false;
    if (parentSet && !parentSet.has(String(row.parentId))) return false;
    if (onlyWithProducts && !(Number(row.productSkuCount) > 0)) return false;
    if (keyword) {
      const haystack = [row.id, row.nameCn, row.fullName, row.path]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });
}

function outputRow(row: FlattenedCatalogRow, includeRaw: boolean): CatalogListItem {
  return {
    id: row.id,
    nameCn: row.nameCn,
    fullName: row.fullName,
    parentId: row.parentId,
    path: row.path,
    level: row.level,
    isGame: row.isGame,
    status: row.status,
    productSkuCount: row.productSkuCount,
    hasChildren: row.hasChildren,
    childrenIds: row.childrenIds,
    rawJson: includeRaw ? JSON.stringify(row.rawNode) : null,
  };
}

export const args: ArgSpec[] = [
  { name: 'id', type: 'string', default: '', help: '按类目 ID 过滤，多个用逗号/空格分隔' },
  { name: 'parentId', type: 'string', default: '', help: '按父类目 ID 过滤，多个用逗号/空格分隔' },
  { name: 'keyword', type: 'string', default: '', help: '按 id/nameCn/fullName/path 模糊搜索' },
  { name: 'onlyWithProducts', type: 'bool', default: false, help: '只返回 productSkuCount > 0 的类目' },
  { name: 'username', type: 'string', default: '', help: 'ERP 账号；也可用 NEW_ERP_USERNAME' },
  { name: 'password', type: 'string', default: '', help: 'ERP 密码；也可用 NEW_ERP_PASSWORD' },
  { name: 'token', type: 'string', default: '', help: '已有 token；传入后跳过登录' },
  { name: 'raw', type: 'bool', default: false, help: '附带原始类目 JSON' },
];

export async function main(argsValue: CatalogListOptions = {}): Promise<CatalogListItem[]> {
  const token = await resolveToken(argsValue);
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', '/products/game-product-list/selected-options');

  const json = await requestJson(url.href, {
    label: 'new-erp catalog-list selected-options',
    headers: { token },
  });

  const rows = flattenCatalog(json?.data?.catalog_list);
  const filtered = filterRows(rows, argsValue);
  if (filtered.length === 0) {
    throw new EmptyResultError('new-erp catalog-list', 'No categories matched selected-options filters');
  }
  return filtered.map((row) => outputRow(row, Boolean(argsValue.raw)));
}
