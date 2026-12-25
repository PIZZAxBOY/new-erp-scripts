import { z, type ZodType } from 'zod';
import type { ArgSpec } from './query.ts';
import type { JobOperationDef, JobOperationHooks } from './mcp-jobs.ts';

export type OperationEffect = 'read' | 'write' | 'export' | 'stream';

export interface OperationExample {
  description?: string;
  operation: string;
  requestId: string;
  params: Record<string, unknown>;
}

export interface OperationSummary {
  name: string;
  description: string;
  effect: OperationEffect;
}

export interface OperationDescription extends OperationSummary {
  inputSchema: Record<string, unknown>;
  requirements: string[];
  execution: 'job';
  examples?: OperationExample[];
}

export interface OperationDefinition extends JobOperationDef {
  name: string;
  description: string;
  effect: OperationEffect;
  schema: ZodType;
  invoke: (params?: Record<string, unknown>, hooks?: Partial<JobOperationHooks>) => unknown;
}

interface OperationModule {
  main?: (...args: unknown[]) => unknown;
  pages?: (...args: unknown[]) => unknown;
  args?: ArgSpec[];
  schema?: ZodType;
  [key: string]: unknown;
}

type IndexApiMethod = 'exportGameProducts' | 'exportOuterPackages';

interface RegistryEntry {
  name: string;
  description: string;
  effect: OperationEffect;
  load?: () => Promise<OperationModule>;
  method?: string;
  omitArgs?: string[];
  api?: IndexApiMethod;
  schema?: ZodType;
  keywords?: string[];
  examples?: OperationExample[];
}

const loaders: Record<string, () => Promise<OperationModule>> = {
  'market-order-list.ts': () => import('./market-order-list.ts') as Promise<OperationModule>,
  'market-order-export.ts': () => import('./market-order-export.ts') as Promise<OperationModule>,
  'market-order-create.ts': () => import('./market-order-create.ts') as Promise<OperationModule>,
  'commission-list.ts': () => import('./commission-list.ts') as Promise<OperationModule>,
  'commission-create.ts': () => import('./commission-create.ts') as Promise<OperationModule>,
  'catalog-list.ts': () => import('./catalog-list.ts') as Promise<OperationModule>,
  'category-summary.ts': () => import('./category-summary.ts') as Promise<OperationModule>,
  'game-product-batch.ts': () => import('./game-product-batch.ts') as Promise<OperationModule>,
  'game-product-list.ts': () => import('./game-product-list.ts') as Promise<OperationModule>,
  'product-detail.ts': () => import('./product-detail.ts') as Promise<OperationModule>,
  'product-images.ts': () => import('./product-images.ts') as Promise<OperationModule>,
  'sales-volume-ranking.ts': () => import('./sales-volume-ranking.ts') as Promise<OperationModule>,
  'sales-volume-export.ts': () => import('./sales-volume-export.ts') as Promise<OperationModule>,
  'supply-evidence.ts': () => import('./supply-evidence.ts') as Promise<OperationModule>,
  'stocking-assembly-inbound.ts': () => import('./stocking-assembly-inbound.ts') as Promise<OperationModule>,
  'packing-order-list.ts': () => import('./packing-order-list.ts') as Promise<OperationModule>,
  'packing-detail.ts': () => import('./packing-detail.ts') as Promise<OperationModule>,
  'plan-delivery-order-list.ts': () => import('./plan-delivery-order-list.ts') as Promise<OperationModule>,
  'packing-detail-export.ts': () => import('./packing-detail-export.ts') as Promise<OperationModule>,
  'packing-batch-list.ts': () => import('./packing-batch-list.ts') as Promise<OperationModule>,
  'packing-batch-detail.ts': () => import('./packing-batch-detail.ts') as Promise<OperationModule>,
  'outer-package-list.ts': () => import('./outer-package-list.ts') as Promise<OperationModule>,
  'inventory-list.ts': () => import('./inventory-list.ts') as Promise<OperationModule>,
  'logistics-channel-list.ts': () => import('./logistics-channel-list.ts') as Promise<OperationModule>,
  'product-declaration-list.ts': () => import('./product-declaration-list.ts') as Promise<OperationModule>,
  'erp-options.ts': () => import('./erp-options.ts') as Promise<OperationModule>,
  'packing-freeze-export.ts': () => import('./packing-freeze-export.ts') as Promise<OperationModule>,
  'product-declaration-archive-export.ts': () => import('./product-declaration-archive-export.ts') as Promise<OperationModule>,
  'product-unfinished-purchase-list.ts': () => import('./product-unfinished-purchase-list.ts') as Promise<OperationModule>,
  'material-unfinished-purchase-list.ts': () => import('./material-unfinished-purchase-list.ts') as Promise<OperationModule>,
};

const hiddenArgs = new Set(['username', 'password', 'token', 'output']);

const registry = new Map<string, RegistryEntry>([
  ['market_order_list', { name: 'market_order_list', description: '查询市场订单与订单原始字段', effect: 'read', load: loaders['market-order-list.ts'] }],
  ['market_order_export', {
    name: 'market_order_export',
    description: '异步导出市场订单（测评订单）XLSX；时间范围必填，支持字段分组与单元格合并控制',
    effect: 'export',
    load: loaders['market-order-export.ts'],
    keywords: ['市场订单', '测评订单', '订单', '导出', 'xlsx', 'export', 'market', 'order'],
    examples: [{
      description: '按导入时间导出 DEMO 项目市场订单 XLSX（不合并单元格）',
      operation: 'market_order_export',
      requestId: 'market-order-export-2026-12-23',
      params: {
        timeType: 'input_date',
        startDate: '2026-12-23',
        endDate: '2026-12-23',
        project: 'DEMO',
        mergeCells: false,
        fields: ['id', 'transaction_id', 'auction_site', 'order_status', 'sku_str', 'qty_str', 'track_number'],
      },
    }],
  }],
  ['market_order_create', {
    name: 'market_order_create',
    description: '预览或创建红人市场订单，按 SKU 项目拆单',
    effect: 'write',
    load: loaders['market-order-create.ts'],
    keywords: ['创建订单', '下单', '创单', '红人', 'create order'],
    examples: [{
      operation: 'market_order_create',
      requestId: 'sample-order-001-preview',
      params: { influencerCode: 'DEMO-CUSTOMER', skus: ['DEMO-SKU'], logistics: { JY: '4PX-LYT-R-QC' } },
    }],
  }],
  ['commission_list', {
    name: 'commission_list',
    description: '查询营销佣金管理记录与核对状态',
    effect: 'read',
    load: loaders['commission-list.ts'],
    keywords: ['佣金', '佣金管理', '佣金列表', '交易号', 'commission', 'list'],
  }],
  ['commission_create', {
    name: 'commission_create',
    description: '预览或录入营销佣金记录，按交易号精确查重',
    effect: 'write',
    load: loaders['commission-create.ts'],
    keywords: ['佣金', '佣金录入', '添加佣金', '红人佣金', '联盟佣金', 'commission', 'create'],
    examples: [{
      description: '预览录入一条 JY Shopify 联盟佣金记录',
      operation: 'commission_create',
      requestId: 'sample-commission-001-preview',
      params: {
        project: 'JY',
        platform: 'Shopify',
        orderId: '0',
        transactionId: 'DEMO-TXN-001',
        money: '10.00',
        currency: 'USD',
        payType: 'paypal',
        payDate: '2026-12-23',
        useGroup: '外联',
        useType: '联盟佣金',
        remark: 'eXtremeRate Affiliate Commissions',
      },
    }],
  }],
  ['catalog_list', { name: 'catalog_list', description: '查找商品分类与分类 ID', effect: 'read', load: loaders['catalog-list.ts'] }],
  ['category_summary', {
    name: 'category_summary',
    description: '按分类统计 SKU 记录行数，不是销量或排名；自动抓取全部分页，成本高',
    effect: 'read',
    load: loaders['category-summary.ts'],
    keywords: ['分类', '类目', '计数', '记录数', '行数', '销售记录', 'sku记录', 'category', 'count'],
  }],
  ['game_product_batch', { name: 'game_product_batch', description: '批量查询多个商品 SKU', effect: 'read', load: loaders['game-product-batch.ts'] }],
  ['game_product_list', { name: 'game_product_list', description: '按 SKU、名称或分类搜索商品', effect: 'read', load: loaders['game-product-list.ts'] }],
  ['product_detail', { name: 'product_detail', description: '按商品 ID 或 ASIN 查询 ERP 商品详情与图片', effect: 'read', load: loaders['product-detail.ts'] }],
  ['product_images', { name: 'product_images', description: '按精确 SKU 查询 ERP 完整图集：橱窗图、小图、包装图、宣传图、样品图', effect: 'read', load: loaders['product-images.ts'] }],
  ['sales_volume_ranking', {
    name: 'sales_volume_ranking',
    description: '查询 SKU 销量/销售排名、热销 Top N；默认顶级物料，异步导出 CSV 后排名，需 requestId',
    effect: 'export',
    load: loaders['sales-volume-ranking.ts'],
    keywords: ['销售', '销量', '排名', '排行', '热销', 'top', 'sku', 'sales', 'ranking'],
    examples: [{
      description: 'JY 顶级物料销量前 10 名；完整导出后排序，轮询同一任务，不先查分类',
      operation: 'sales_volume_ranking',
      requestId: 'jy-sales-2026-10-top10',
      params: { source: 'export', startDate: '2026-10-01', endDate: '2026-10-31', auctionSite: 'JY', productTypeCate: '5', page: 1, pageSize: 10, fetchAll: false, sort: 'sales', order: 'desc' },
    }],
  }],
  ['sales_volume_export', {
    name: 'sales_volume_export',
    description: '异步导出销量 CSV；需要文件时使用，不用于快速 Top N 查询',
    effect: 'export',
    load: loaders['sales-volume-export.ts'],
    keywords: ['销售', '销量', '导出', 'csv', 'export'],
  }],
  ['supply_evidence', { name: 'supply_evidence', description: '查询计划、库存及货物流转凭证', effect: 'read', load: loaders['supply-evidence.ts'] }],
  ['stocking_assembly_inbound', { name: 'stocking_assembly_inbound', description: '统计备货拼装的实际入库数量', effect: 'read', load: loaders['stocking-assembly-inbound.ts'] }],
  ['packing_order_list', { name: 'packing_order_list', description: '查询装箱单列表', effect: 'read', load: loaders['packing-order-list.ts'] }],
  ['packing_order_pages', { name: 'packing_order_pages', description: '逐页读取装箱记录并输出 NDJSON', effect: 'stream', load: loaders['packing-order-list.ts'], method: 'pages', omitArgs: ['fetchAll'] }],
  ['packing_detail', { name: 'packing_detail', description: '查询单箱明细', effect: 'read', load: loaders['packing-detail.ts'] }],
  ['plan_delivery_order_list', { name: 'plan_delivery_order_list', description: '查询历史配货明细', effect: 'read', load: loaders['plan-delivery-order-list.ts'] }],
  ['packing_detail_export', { name: 'packing_detail_export', description: '导出装箱明细 XLSX', effect: 'export', load: loaders['packing-detail-export.ts'] }],
  ['packing_batch_list', { name: 'packing_batch_list', description: '查询配货批次', effect: 'read', load: loaders['packing-batch-list.ts'] }],
  ['packing_batch_detail', { name: 'packing_batch_detail', description: '查询配货批次的 SKU 与 BOM 明细', effect: 'read', load: loaders['packing-batch-detail.ts'] }],
  ['outer_package_list', { name: 'outer_package_list', description: '查询外包装规格与版本', effect: 'read', load: loaders['outer-package-list.ts'] }],
  ['inventory_list', { name: 'inventory_list', description: '查询库存批次或仓库汇总', effect: 'read', load: loaders['inventory-list.ts'] }],
  ['logistics_channel_list', { name: 'logistics_channel_list', description: '查询物流渠道与运输方式', effect: 'read', load: loaders['logistics-channel-list.ts'] }],
  ['product_declaration_list', { name: 'product_declaration_list', description: '查询商品申报主数据', effect: 'read', load: loaders['product-declaration-list.ts'] }],
  ['erp_options', { name: 'erp_options', description: '读取实时仓库、状态等枚举', effect: 'read', load: loaders['erp-options.ts'] }],
  ['export_packing_freeze', {
    name: 'export_packing_freeze',
    description: '导出调库冻结 XLSX',
    effect: 'export',
    load: loaders['packing-freeze-export.ts'],
    keywords: ['调库', '冻结', '调库冻结', '导出', 'xlsx', 'zip', 'export', 'freeze', 'packing'],
  }],
  ['export_product_declaration_archive', {
    name: 'export_product_declaration_archive',
    description: '导出商品申报归档 XLSX',
    effect: 'export',
    load: loaders['product-declaration-archive-export.ts'],
    keywords: ['申报', '归档', '申报归档', '导出', 'xlsx', 'export', 'declaration', 'archive'],
  }],
  ['product_unfinished_purchase_list', {
    name: 'product_unfinished_purchase_list',
    description: '查询成品采购未完成列表',
    effect: 'read',
    load: loaders['product-unfinished-purchase-list.ts'],
    keywords: ['采购', '成品采购', '未完成', 'procurement', 'purchase', 'product'],
  }],
  ['product_unfinished_purchase_pages', {
    name: 'product_unfinished_purchase_pages',
    description: '逐页读取成品采购未完成记录并输出 NDJSON',
    effect: 'stream',
    load: loaders['product-unfinished-purchase-list.ts'],
    method: 'pages',
    omitArgs: ['fetchAll'],
    keywords: ['采购', '成品采购', '未完成', '分页', 'stream', 'procurement', 'purchase', 'product'],
  }],
  ['material_unfinished_purchase_list', {
    name: 'material_unfinished_purchase_list',
    description: '查询素材采购未完成列表',
    effect: 'read',
    load: loaders['material-unfinished-purchase-list.ts'],
    keywords: ['采购', '素材采购', '物料采购', '未完成', 'procurement', 'purchase', 'material'],
  }],
  ['material_unfinished_purchase_pages', {
    name: 'material_unfinished_purchase_pages',
    description: '逐页读取素材采购未完成记录并输出 NDJSON',
    effect: 'stream',
    load: loaders['material-unfinished-purchase-list.ts'],
    method: 'pages',
    omitArgs: ['fetchAll'],
    keywords: ['采购', '素材采购', '物料采购', '未完成', '分页', 'stream', 'procurement', 'purchase', 'material'],
  }],
]);

const uniqueNonEmptyStringArray = z
  .array(z.string().trim().min(1).regex(/^[^\s\x00-\x1f]+$/, 'value must not contain whitespace or control characters'))
  .min(1)
  .refine((items) => new Set(items).size === items.length, 'items must be unique');

const uniqueOptionalStringArray = z
  .array(z.string().trim().min(1).regex(/^[^\s\x00-\x1f]+$/, 'value must not contain whitespace or control characters'))
  .refine((items) => new Set(items).size === items.length, 'items must be unique');

registry.set('export_game_products', {
  name: 'export_game_products',
  description: '导出在用或停用商品 XLSX',
  effect: 'export',
  api: 'exportGameProducts',
  schema: z
    .strictObject({
      fields: uniqueNonEmptyStringArray
        .optional()
        .describe('ERP basic 导出字段名；非空且不重复；默认 ["sku","name_cn","price"]'),
      fieldSections: z
        .strictObject({
          basic: uniqueOptionalStringArray.optional(),
          sales: uniqueOptionalStringArray.optional(),
          inventory: uniqueOptionalStringArray.optional(),
          attribute: uniqueOptionalStringArray.optional(),
          warehouse: uniqueOptionalStringArray.optional(),
        })
        .optional()
        .describe('按分组指定 ERP 导出字段（basic/sales/inventory/attribute/warehouse）'),
      inventoryTypes: uniqueOptionalStringArray
        .optional()
        .describe('库存类型筛选列表，如 ["DS","YOZS","SZYO"]'),
      disused: z.boolean().default(false).describe('导出停用商品'),
    })
    .superRefine((value, context) => {
      if (value.fields !== undefined && value.fieldSections?.basic !== undefined) {
        context.addIssue({ code: 'custom', message: 'cannot specify both fields and fieldSections.basic' });
      }
      if (value.fieldSections !== undefined) {
        const count = Object.values(value.fieldSections).reduce((sum, list) => sum + (list?.length ?? 0), 0);
        if (count === 0 && value.fields === undefined) {
          context.addIssue({ code: 'custom', message: 'fieldSections must select at least one export field' });
        }
      }
    })
    .transform((value) => (value.fields === undefined && value.fieldSections === undefined
      ? { ...value, fields: ['sku', 'name_cn', 'price'] }
      : value)),
});

registry.set('export_outer_packages', {
  name: 'export_outer_packages',
  description: '导出外包装规格 XLSX',
  effect: 'export',
  api: 'exportOuterPackages',
  schema: z.strictObject({
    flowStatus: z.union([z.enum(['1', '2', '3', '4', '5']), z.number().int().min(1).max(5)])
      .describe('外包装流程状态，1–5'),
  }),
});

function summary(entry: RegistryEntry): OperationSummary {
  return { name: entry.name, description: entry.description, effect: entry.effect };
}

export function listOperations(query = ''): OperationSummary[] {
  if (typeof query !== 'string') throw new TypeError('query must be a string');
  const normalized = query.trim().toLowerCase();
  if (registry.has(normalized)) return [summary(registry.get(normalized)!)];
  const words = normalized.split(/\s+/).filter(Boolean);
  return [...registry.values()]
    .map((entry) => {
      const keywords = entry.keywords || [];
      const text = `${entry.name} ${entry.description} ${keywords.join(' ')}`.toLowerCase();
      const matches = words.every((word) => text.includes(word));
      const relevance = words.filter((word) => keywords.includes(word)).length;
      return { entry, matches, relevance };
    })
    .filter(({ matches }) => matches)
    .sort((a, b) => b.relevance - a.relevance)
    .map(({ entry }) => summary(entry));
}

function entryFor(name: string): RegistryEntry {
  const entry = registry.get(name);
  if (!entry) throw new Error('Unknown ERP operation');
  return entry;
}

async function metadata(entry: RegistryEntry): Promise<{
  schema: ZodType;
  args: ArgSpec[];
  implementation?: OperationModule;
}> {
  if (entry.schema) return { schema: entry.schema, args: [] };
  const implementation = await entry.load!();
  if (implementation.schema) return { schema: implementation.schema, args: [], implementation };
  const args = (implementation.args || []).filter(
    (arg) => !hiddenArgs.has(arg.name) && !entry.omitArgs?.includes(arg.name),
  );
  const shape: Record<string, ZodType> = {};
  for (const arg of args) {
    let field: ZodType;
    if (arg.type === 'string') field = z.string();
    else if (arg.type === 'int') field = z.number().int();
    else if (arg.type === 'bool') field = z.boolean();
    else throw new Error(`Unsupported argument type: ${String(arg.type)}`);
    field = arg.default === undefined ? field.optional() : field.default(arg.default);
    shape[arg.name] = field.describe(arg.help);
  }
  return { schema: z.strictObject(shape), args, implementation };
}

function requirementsFor(entry: RegistryEntry, args: ArgSpec[]): string[] {
  const requirements = ['Requires a fresh saved personal ERP login. Business validators enforce required filters and valid values.'];
  if (entry.effect === 'write') {
    if (entry.name === 'commission_create') {
      requirements.push('预览和正式提交分别使用稳定的 requestId。核对预览并获得用户授权后，以新的 requestId 和 dryRun=false 提交。提交结果不明确时先调用 commission_list 按 transactionId 核对 ERP，避免重复录入。创建人（create_user）由当前登录的 ERP 账号自动绑定。');
    } else {
      requirements.push('预览和正式提交分别使用稳定的 requestId。核对预览并获得用户授权后，以新的 requestId 和 dryRun=false 提交。查询 jobs.status 跟踪订单编号。提交结果不明确时先核对 ERP，避免重复下单。 每张已创建订单的 reviewNotification 字段记录企微审核通知结果。');
    }
  }
  if (entry.effect === 'export') {
    requirements.push(
      entry.name === 'sales_volume_ranking'
        ? 'Requires a stable requestId (also for source=list). Poll jobs.status with the same jobId. Large JSON results become private artifacts; preview is truncated and must never be used for totals. Use jobs.read for complete stored rows, or jobs.sales_summary for monthly/yearly totals of a complete export SKU result (fetchAll=true). No new export or separate download authentication is needed for these helpers.'
        : 'Requires a stable requestId. Files are saved to a server-managed private artifact.',
    );
  }
  if (entry.name === 'sales_volume_ranking') {
    requirements.push('远程 HTTP export 默认把销量合并成按月快照并永久保存在磁盘。之后的月度或年度请求若被这些月份覆盖，直接读磁盘，只导出缺口。不满整月的边缘不能从整月合计拆出，仍补导出该边缘。按 mean 排序不使用月度合计。localData 时间是下载时间，不代表 ERP 快照时间；forceRefresh=true 配新 requestId 使重叠覆盖失效并重新导出，同一 requestId 始终复用原任务。salesData.enabled=false 时退回 15 分钟 salesCache；两者都禁用才每次重新导出。source=list、JS/stdio 不使用共享层。权限变化须同时更新 salesData.epoch 和 salesCache.epoch。');
  }
  for (const arg of args.filter((field) => field.choices)) {
    requirements.push(`${arg.name}: ${arg.choices!.join(', ')} (runtime aliases may also be accepted)`);
  }
  if (entry.name.startsWith('packing_order_')) {
    requirements.push('Supply packingNo alone, or all of project, warehouses, startDate, endDate. Supplying any historical field requires all four.');
  }
  if (entry.name === 'packing_detail_export') {
    requirements.push('project, warehouses, startDate, endDate are always required. taskId resumes only a matching existing ERP export.');
    requirements.push('远程账号池启用后，超过 singleAccountDays 且未带 taskId 的新导出按月分段并行，合并为一个工作簿；单段保持 ERP 原 XLSX。带 taskId 的恢复不分流。各段须只有一张工作表且首行表头一致。任一段失败或表头不一致时不返回部分文件，多段结果也不保存可单独恢复的 taskId。');
  }
  if (entry.name === 'export_game_products') {
    requirements.push('fields accepts nonempty unique ERP field names; fieldSections supports basic/sales/inventory/attribute/warehouse groups; inventoryTypes filters ERP inventory_type.');
  }
  const scope: Record<string, string> = {
    market_order_list: '保留 ERP 原始行及顺序，同页同 ID 且所有字段相同的行也会保留。totalCount 和 fetchedCount 按行计数，统计订单数时需按 ID 去重。同 ID 内容冲突或跨页重复时查询失败。',
    commission_list: 'transactionId 筛选在 ERP 侧按子串模糊匹配，查重时须按返回记录的 transaction_id 字段做精确比对。',
    market_order_export: 'startDate 与 endDate 必填，纯日期自动补为当日 00:00:00 与 23:59:59；timeType 可选 created_at（下单时间，默认）或 input_date（导入时间）。mergeCells 默认 true（合并单元格，对应 ERP is_merge="0"），设为 false 不合并（is_merge="1"）。fields 可传已知字段名数组（自动归入对应分组），或按 basic/product_info/receinfo/seller_info/transaction_info/warehouse_info 六个分组传对象以支持自定义 ERP 字段。若 ERP 提示已存在导出任务则抛出 EXPORT_BUSY，不复用旧任务。',
    category_summary: '仅统计各分类 SKU 销售记录行数，不累计销售件数，也不是 SKU 销量排名。无论 pageSize 多小都会读取全部匹配分页（默认每页 100 条、最多 100 页）；没有 Top N 或单页模式。仅在明确需要分类记录计数时使用；查询销量、热销或前 N 名请直接用 sales_volume_ranking，不要先运行此工具。',
    sales_volume_ranking: '销量/热销/Top N 首选此工具，不需要先查 category_summary。startDate/endDate 必填；默认 productTypeCate="5"（顶级物料），显式 "6" 查询二级物料，显式 "" 查询全部类型。默认 source=export：只提交一次异步导出，等待下载完整 CSV 后排序；Top N（N<=100）用 page=1、pageSize=N、fetchAll=false 截取结果，不减少上游导出量。fetchAll=true 返回全部排名，指定 sku 时精确过滤并返回全部匹配结果。长时间范围不要先调用列表接口；异步导出仍可能排队或失败，最长等待约20分钟，CSV上限64MiB，不能保证耗时。可显式 source=list 使用旧列表模式：单页仅支持销量降序，其他排序或 sku 查询需完整分页，maxPages 仅限制 list。MCP 用稳定 requestId 提交并轮询同一 jobId，勿反复创建任务。不猜测缺失销量、未知 CSV 表头或 mean 口径。',
    sales_volume_export: '需要 CSV 文件时使用，会创建 ERP 异步导出任务，不是低成本 Top N 查询；快速销量排名请用 sales_volume_ranking。此工具没有 productTypeCate 参数，不继承销量排名默认顶级物料的筛选。远程 HTTP 会把导出结果合并成按月快照；同一筛选下被已有月份覆盖的范围直接读磁盘，只导出缺口。账号池启用后，超过 singleAccountDays 的缺口仍按月分段。单段原文件保持 ERP GBK CSV，合并结果为 UTF-8。任一段失败不返回部分文件。',
    game_product_list: 'ERP 搜索可能模糊匹配，需核对返回 SKU；结果仅为当前页。',
    game_product_batch: 'found 表示 ERP 搜索有返回，不保证精确 SKU；每个 SKU 只查一页，结合 querySku 和 totalCount 判断范围。',
    product_detail: 'id 与 asin 必须二选一。ASIN 保留全部精确 SKU 和店铺匹配；imageUrl 返回完整 HTTP(S) 主图地址，无图为 null，不保证有完整图库。',
    product_images: 'sku 必填且精确匹配。读取图片管理页六组图集，保留包装版本和主图标记，返回完整 HTTP(S) 地址。任一组失败则整体失败；complete 仅指这六组接口响应完整，不保证图片匿名可访问或覆盖其他业务页面。',
    inventory_list: '预计可用不代表实际签收；保留不同批次、BOM，不自动合并为单一版本。',
    supply_evidence: '计划不是完成凭证；数组不带分页完整性元数据，不推断全量。需要完整范围时显式使用 fetchAll。',
    stocking_assembly_inbound: '仅统计精确 SKU 关联的备货拼装实际入库凭证，不以计划量或预测库存代替。',
    packing_detail: '保留全部 SKU、BOM、包装版本和原始单位，不自动选择首个版本或猜测单位。',
    outer_package_list: '保留不同包装规格及 BOM 版本，不自动选择首条或把未知数量补零。',
    product_declaration_list: 'SKU 筛选可能模糊匹配，需核对返回的 SKU 与国家。',
  };
  if (scope[entry.name]) requirements.push(scope[entry.name]);
  return requirements;
}

export async function describeOperation(name: string): Promise<OperationDescription> {
  const entry = entryFor(name);
  const { schema, args } = await metadata(entry);
  const inputSchema = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  return {
    ...summary(entry),
    inputSchema,
    requirements: requirementsFor(entry, args),
    execution: 'job',
    ...(entry.examples ? { examples: entry.examples } : {}),
  };
}

export async function getOperation(name: string): Promise<OperationDefinition> {
  const entry = entryFor(name);
  const { schema, implementation } = await metadata(entry);
  return {
    ...summary(entry),
    schema,
    invoke(params: Record<string, unknown> = {}, hooks: Partial<JobOperationHooks> = {}) {
      const options = schema.parse(params) as Record<string, unknown>;
      if (entry.api) {
        const apiName = entry.api;
        const callOptions: Record<string, unknown> = { ...options };
        if (typeof hooks.outputPath === 'string' && hooks.outputPath.trim()) {
          callOptions.outputPath = hooks.outputPath;
        }
        if (typeof hooks.onProgress === 'function') {
          callOptions.onProgress = hooks.onProgress;
        }
        return import('./index.ts').then((api) => (api[apiName] as (opts: Record<string, unknown>) => unknown)(callOptions));
      }
      const mod = implementation!;
      if (entry.effect === 'write') return mod.main!(options, hooks);
      if (entry.effect === 'export') {
        if (typeof hooks.outputPath !== 'string' || !hooks.outputPath.trim()) {
          throw new TypeError('Export requires a server-owned outputPath');
        }
        options.output = hooks.outputPath;
        if ([
          'packing_detail_export',
          'sales_volume_ranking',
          'market_order_export',
          'export_packing_freeze',
          'export_product_declaration_archive',
        ].includes(entry.name)) {
          options.onProgress = hooks.onProgress;
        }
      }
      const methodName = entry.method || (entry.effect === 'stream' ? 'pages' : 'main');
      return (mod[methodName] as (opts: Record<string, unknown>) => unknown)(options);
    },
  };
}
