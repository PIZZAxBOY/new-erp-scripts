import { main as packingBatchListMain } from './packing-batch-list.ts';
import { main as marketOrderListMain } from './market-order-list.ts';
import { main as marketOrderExportMain } from './market-order-export.ts';
import { main as commissionListMain } from './commission-list.ts';
import { main as commissionCreateMain } from './commission-create.ts';
import { main as packingBatchDetailMain } from './packing-batch-detail.ts';
import { main as outerPackageListMain } from './outer-package-list.ts';
import { main as inventoryListMain } from './inventory-list.ts';
import { main as logisticsChannelListMain } from './logistics-channel-list.ts';
import { main as productDeclarationListMain } from './product-declaration-list.ts';
import { main as erpOptionsMain } from './erp-options.ts';
import { main as catalogListMain } from './catalog-list.ts';
import { main as categorySummaryMain } from './category-summary.ts';
import { main as gameProductBatchMain } from './game-product-batch.ts';
import { main as gameProductListMain } from './game-product-list.ts';
import { main as productDetailMain } from './product-detail.ts';
import { main as productImagesMain } from './product-images.ts';
import { main as salesVolumeRankingMain } from './sales-volume-ranking.ts';
import { main as salesVolumeExportMain } from './sales-volume-export.ts';
import { main as supplyEvidenceMain } from './supply-evidence.ts';
import { main as stockingAssemblyInboundMain } from './stocking-assembly-inbound.ts';
import erpClient from './shared.ts';
import { main as packingOrderListMain, pages as packingOrderPagesFn } from './packing-order-list.ts';
import { main as packingDetailExportMain } from './packing-detail-export.ts';
import { main as packingDetailMain } from './packing-detail.ts';
import { main as planDeliveryOrderListMain } from './plan-delivery-order-list.ts';

export const catalogList = catalogListMain;
export const marketOrderList = marketOrderListMain;
export const marketOrderExport = marketOrderExportMain;
export const commissionList = commissionListMain;
export const commissionCreate = commissionCreateMain;
export const categorySummary = categorySummaryMain;
export const gameProductBatch = gameProductBatchMain;
export const gameProductList = gameProductListMain;
export const productDetail = productDetailMain;
export const productImages = productImagesMain;
export const salesVolumeRanking = salesVolumeRankingMain;
export const salesVolumeExport = salesVolumeExportMain;
export const supplyEvidence = supplyEvidenceMain;
export const stockingAssemblyInbound = stockingAssemblyInboundMain;
export { erpClient };
export const packingOrderList = packingOrderListMain;
export const packingOrderPages = packingOrderPagesFn;
export const packingDetail = packingDetailMain;
export const planDeliveryOrderList = planDeliveryOrderListMain;
export const exportPackingDetails = packingDetailExportMain;

export interface ExportGameProductsOptions {
  token?: string;
  fields?: string[];
  disused?: boolean;
}

export interface ExportOuterPackagesOptions {
  token?: string;
  flowStatus?: string | number;
}

export interface ExportWorkbookResult {
  taskId: string;
  file: Uint8Array;
}

interface DownloadCenterTaskRow {
  id?: string | number;
  status?: string | number;
  route_url?: string;
  field_selects?: string;
  add_condition?: string;
  error_reason?: string;
}

export async function exportGameProducts({
  token,
  fields = ['sku', 'name_cn', 'price'],
  disused = false,
}: ExportGameProductsOptions = {}): Promise<ExportWorkbookResult> {
  const route = disused
    ? '/products/game-product-list/disuse-product-export'
    : '/products/game-product-list/product-export';
  const auth = await erpClient.resolveToken({ token });
  const url = (targetRoute: string, params: Record<string, unknown> = {}) => {
    const result = new URL(`${erpClient.getBaseUrl()}/index.php`);
    result.searchParams.set('r', targetRoute);
    for (const [key, value] of Object.entries(params)) result.searchParams.set(key, String(value));
    return result.href;
  };
  const tasks = async (timeoutMs = 120_000): Promise<DownloadCenterTaskRow[]> => {
    const { data } = await erpClient.requestJson(url('/settings/download-center/index', { page: 1, pageSize: 100 }), {
      headers: { token: auth },
      label: 'ERP 下载中心',
      timeoutMs,
    });
    if (!Array.isArray(data?.list)) throw new Error('ERP 下载中心未返回任务列表');
    return data.list as DownloadCenterTaskRow[];
  };
  const existing = new Set((await tasks()).map((row) => String(row.id)));
  const body = new FormData();
  body.set('request_data[data_range_type]', '1');
  body.set('request_data[inventory_display_mode]', '1');
  body.set('request_data[export_data_type]', '1');
  for (const [index, field] of fields.entries()) {
    body.set(`request_data[export_filed][basic][${index}]`, field);
  }
  await erpClient.requestJson(url(route), {
    method: 'POST',
    headers: { token: auth },
    body,
    label: 'ERP 商品导出',
  });
  const deadline = Date.now() + 20 * 60_000;
  let task: DownloadCenterTaskRow | undefined;
  let taskId: string | undefined;
  while (Date.now() < deadline) {
    const rows = await tasks(Math.max(1, Math.min(120_000, deadline - Date.now())));
    if (taskId) {
      task = rows.find((row) => String(row.id) === taskId);
      if (!task) throw new Error('ERP 商品导出任务已从下载中心消失');
    } else {
      const matches = rows.filter((row) => {
        if (!row.id || existing.has(String(row.id))) return false;
        try {
          return (
            row.route_url === route.slice(1)
            && JSON.stringify(JSON.parse(row.field_selects || '{}').basic) === JSON.stringify(fields)
          );
        } catch {
          return false;
        }
      });
      if (matches.length > 1) throw new Error('ERP 商品导出存在多个匹配的新任务 (multiple matching new tasks)');
      task = matches[0];
      if (task) taskId = String(task.id);
    }
    if (Date.now() >= deadline) throw new Error('ERP 商品导出等待超时');
    if (String(task?.status) === '3') break;
    if (String(task?.status) === '4') {
      throw new Error(`ERP 商品导出失败：${erpClient.redactSensitiveText(task.error_reason || task.id, [auth])}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(3000, Math.max(0, deadline - Date.now()))));
  }
  if (!task || String(task.status) !== '3') throw new Error('ERP 商品导出等待超时');
  const response = await fetch(url('/settings/download-center/download-file', { id: task.id }), {
    headers: { token: auth },
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !/attachment/i.test(response.headers.get('content-disposition') || '')) {
    throw new Error(`ERP 商品导出下载失败：HTTP ${response.status}`);
  }
  const file = Buffer.from(await response.arrayBuffer());
  if (file.subarray(0, 2).toString() !== 'PK') throw new Error('ERP 商品导出不是 XLSX 文件');
  return { taskId: String(task.id), file };
}

export async function exportOuterPackages({
  token,
  flowStatus,
}: ExportOuterPackagesOptions = {}): Promise<ExportWorkbookResult> {
  if (!['1', '2', '3', '4', '5'].includes(String(flowStatus))) {
    throw new Error('flowStatus must be 1–5');
  }
  const auth = await erpClient.resolveToken({ token });
  const url = (targetRoute: string, params: Record<string, unknown> = {}) => {
    const result = new URL(`${erpClient.getBaseUrl()}/index.php`);
    result.searchParams.set('r', targetRoute);
    for (const [key, value] of Object.entries(params)) result.searchParams.set(key, String(value));
    return result.href;
  };
  const tasks = async (timeoutMs = 120_000): Promise<DownloadCenterTaskRow[]> => {
    const { data } = await erpClient.requestJson(url('/settings/download-center/index', { page: 1, pageSize: 100 }), {
      headers: { token: auth },
      label: 'ERP 下载中心',
      timeoutMs,
    });
    if (!Array.isArray(data?.list)) throw new Error('ERP 下载中心未返回任务列表');
    return data.list as DownloadCenterTaskRow[];
  };
  const existing = new Set((await tasks()).map((row) => String(row.id)));
  await erpClient.requestJson(url('/products/outer-package-product/export', { flow_status: flowStatus }), {
    headers: { token: auth },
    label: 'ERP 外包装导出',
  });
  const deadline = Date.now() + 20 * 60_000;
  let task: DownloadCenterTaskRow | undefined;
  let taskId: string | undefined;
  while (Date.now() < deadline) {
    const rows = await tasks(Math.max(1, Math.min(120_000, deadline - Date.now())));
    if (taskId) {
      task = rows.find((row) => String(row.id) === taskId);
      if (!task) throw new Error('ERP 外包装导出任务已从下载中心消失');
    } else {
      const matches = rows.filter((row) => {
        if (!row.id || existing.has(String(row.id))) return false;
        try {
          return (
            row.route_url === 'products/outer-package-product/export'
            && String(JSON.parse(row.add_condition || '{}').flow_status) === String(flowStatus)
          );
        } catch {
          return false;
        }
      });
      if (matches.length > 1) throw new Error('ERP 外包装导出存在多个匹配的新任务 (multiple matching new tasks)');
      task = matches[0];
      if (task) taskId = String(task.id);
    }
    if (Date.now() >= deadline) throw new Error('ERP 外包装导出等待超时');
    if (String(task?.status) === '3') break;
    if (String(task?.status) === '4') {
      throw new Error(`ERP 外包装导出失败：${erpClient.redactSensitiveText(task.error_reason || task.id, [auth])}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(3000, Math.max(0, deadline - Date.now()))));
  }
  if (!task || String(task.status) !== '3') throw new Error('ERP 外包装导出等待超时');
  const response = await fetch(url('/settings/download-center/download-file', { id: task.id }), {
    headers: { token: auth },
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !/attachment/i.test(response.headers.get('content-disposition') || '')) {
    throw new Error(`ERP 外包装导出下载失败：HTTP ${response.status}`);
  }
  const file = Buffer.from(await response.arrayBuffer());
  if (file.subarray(0, 2).toString() !== 'PK') throw new Error('ERP 外包装导出不是 XLSX 文件');
  return { taskId: String(task.id), file };
}

export const packingBatchList = packingBatchListMain;
export const packingBatchDetail = packingBatchDetailMain;
export const outerPackageList = outerPackageListMain;
export const inventoryList = inventoryListMain;
export const logisticsChannelList = logisticsChannelListMain;
export const productDeclarationList = productDeclarationListMain;
export const erpOptions = erpOptionsMain;
