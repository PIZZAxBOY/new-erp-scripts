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
import { createAccountPool } from './account-pool.ts';
import { main as packingOrderListMain, pages as packingOrderPagesFn } from './packing-order-list.ts';
import { main as packingDetailExportMain } from './packing-detail-export.ts';
import { main as packingDetailMain } from './packing-detail.ts';
import { main as planDeliveryOrderListMain } from './plan-delivery-order-list.ts';
import { exportGameProducts } from './game-product-export.ts';
import { exportOuterPackages } from './outer-package-export.ts';
import { exportPackingFreeze } from './packing-freeze-export.ts';
import { exportProductDeclarationArchive } from './product-declaration-archive-export.ts';
import {
  main as productUnfinishedPurchaseListMain,
  pages as productUnfinishedPurchasePagesFn,
} from './product-unfinished-purchase-list.ts';
import {
  main as materialUnfinishedPurchaseListMain,
  pages as materialUnfinishedPurchasePagesFn,
} from './material-unfinished-purchase-list.ts';

export type {
  AccountPoolCredential,
  AccountPoolSession,
  CreateAccountPoolOptions,
  ErpAccountPool,
  ExportLease,
  ExportLeaseContext,
  PasswordAccountCredential,
  RunExportOptions,
  TokenAccountCredential,
} from './account-pool.ts';
export type {
  DownloadCenterExportOptions,
  DownloadCenterExportProgress,
  DownloadCenterTaskRow,
  ExportWorkbookBufferResult,
  ExportWorkbookFileResult,
  ExportWorkbookResult,
} from './export-center.ts';
export type {
  ExportGameProductsOptions,
  GameProductFieldSection,
  GameProductFieldSections,
} from './game-product-export.ts';
export type { ExportOuterPackagesOptions } from './outer-package-export.ts';
export type { ExportPackingFreezeOptions } from './packing-freeze-export.ts';
export type { ExportProductDeclarationArchiveOptions } from './product-declaration-archive-export.ts';
export type { PackingDetailExportOptions, PackingExportResult, PackingSplitBy } from './packing-detail-export.ts';
export type { MarketOrderExportOptions, MarketOrderExportResult } from './market-order-export.ts';
export type { SalesVolumeExportOptions, SalesVolumeExportSummary } from './sales-volume-export.ts';
export type { SalesVolumeRankingOptions } from './sales-volume-ranking.ts';
export type { ProductUnfinishedPurchaseListOptions } from './product-unfinished-purchase-list.ts';
export type { MaterialUnfinishedPurchaseListOptions } from './material-unfinished-purchase-list.ts';
export type { QueryDataOptions, QueryPageResult, QueryPagesOptions } from './query.ts';
export type { GameProductBatchOptions } from './game-product-batch.ts';
export type { ProductImagesOptions } from './product-images.ts';
export type { SupplyEvidenceOptions } from './supply-evidence.ts';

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
export { erpClient, createAccountPool };
export const packingOrderList = packingOrderListMain;
export const packingOrderPages = packingOrderPagesFn;
export const packingDetail = packingDetailMain;
export const planDeliveryOrderList = planDeliveryOrderListMain;
export const exportPackingDetails = packingDetailExportMain;
export { exportGameProducts, exportOuterPackages, exportPackingFreeze, exportProductDeclarationArchive };
export const productUnfinishedPurchaseList = productUnfinishedPurchaseListMain;
export const productUnfinishedPurchasePages = productUnfinishedPurchasePagesFn;
export const materialUnfinishedPurchaseList = materialUnfinishedPurchaseListMain;
export const materialUnfinishedPurchasePages = materialUnfinishedPurchasePagesFn;
export const packingBatchList = packingBatchListMain;
export const packingBatchDetail = packingBatchDetailMain;
export const outerPackageList = outerPackageListMain;
export const inventoryList = inventoryListMain;
export const logisticsChannelList = logisticsChannelListMain;
export const productDeclarationList = productDeclarationListMain;
export const erpOptions = erpOptionsMain;
