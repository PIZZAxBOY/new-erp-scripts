import { z } from 'zod';
import { getBaseUrl, requestJson, resolveToken } from './shared.ts';
import { queryList, queryData, type RowRecord } from './query.ts';
import { productsForAsin } from './product-asin.ts';
import { failure } from './mcp-job-store.ts';
import { notifyOrderReview, type OrderReviewNotificationStatus } from './order-review-notification.ts';

const warehouses = { YS: 'YS', JY: 'ZS', HX: 'HX' } as const;
type ProjectCode = keyof typeof warehouses;

const countryChannels = new Map<string, string>([
  ['BR', '4PX-SPACKET-B1'],
  ['HK', 'SF-SY-TK'],
]);

const code = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
const skuCode = z.string().trim().min(1).max(80).regex(/^[^,\s\x00-\x1f]+$/);
const id = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]);

export const schema = z
  .strictObject({
    influencerCode: code.describe('已建档的红人 ERP 编码'),
    skus: z.array(skuCode).min(1).max(50).describe('每件商品填一个精确 SKU。同一 SKU 可重复填写'),
    useAsin: z.boolean().default(false).describe('将 skus 中的值解释为 ASIN。每个 ASIN 必须对应唯一 ERP SKU'),
    platform: code.optional().describe('ERP 平台代码。省略时使用红人档案中的平台'),
    logistics: z
      .strictObject({ YS: code.optional(), JY: code.optional(), HX: code.optional() })
      .default({})
      .describe('按项目指定 ERP 物流渠道编码。BR、HK 及部分带电订单可使用现有默认规则'),
    cpf: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9.-]{1,30}$/)
      .optional()
      .describe('仅在需要时提供税号。省略时使用红人档案中的 CPF'),
    dryRun: z.boolean().default(true).describe('默认预览。核对预览后将此项设为 false 以提交订单'),
  })
  .superRefine(({ useAsin, skus }, context) => {
    if (useAsin && skus.some((sku) => !/^[A-Za-z0-9]{10}$/.test(sku))) {
      context.addIssue({
        code: 'custom',
        path: ['skus'],
        message: 'ASIN must contain exactly 10 letters or digits',
      });
    }
  });

export type MarketOrderCreateParams = z.infer<typeof schema>;

export interface PlannedOrderItem {
  sku: string;
  quantity: number;
}

export interface PlannedMarketOrder {
  project: ProjectCode;
  warehouse: (typeof warehouses)[ProjectCode];
  logistic: string;
  hasBattery: boolean;
  items: PlannedOrderItem[];
  note: string;
}

export interface CreatedMarketOrder {
  project: ProjectCode;
  orderId: string;
  logistic: string;
  reviewNotification: 'pending' | OrderReviewNotificationStatus;
}

export interface MarketOrderCreateProgress {
  stage: 'submitting' | 'submitted';
  project?: ProjectCode;
  orders: CreatedMarketOrder[];
}

export interface MarketOrderCreateContext {
  onProgress?: (progress: MarketOrderCreateProgress) => unknown | Promise<unknown>;
}

export interface MarketOrderCreateDryRunResult {
  dryRun: true;
  influencerCode: string;
  country: string;
  platform: string;
  orders: PlannedMarketOrder[];
}

export interface MarketOrderCreateSubmitResult {
  dryRun: false;
  orderIds: string[];
  orders: CreatedMarketOrder[];
}

export type MarketOrderCreateResult = MarketOrderCreateDryRunResult | MarketOrderCreateSubmitResult;

function countSkus(skus: string[]): PlannedOrderItem[] {
  const quantities = new Map<string, number>();
  for (const sku of skus) quantities.set(sku, (quantities.get(sku) ?? 0) + 1);
  return [...quantities].map(([sku, quantity]) => ({ sku, quantity }));
}

function one<T>(rows: T[], kind: string): T {
  if (rows.length !== 1) throw failure('ORDER_PREPARATION_FAILED', `需要唯一匹配的${kind}，找到 ${rows.length} 条。`);
  return rows[0];
}

async function plan(params: MarketOrderCreateParams, token: string): Promise<{
  customerId: string;
  country: string;
  platform: string;
  cpf: string;
  orders: PlannedMarketOrder[];
}> {
  const pagination = { token, pageSize: 100, fetchAll: true };
  const { list: customers } = await queryList(
    '/marketing/influencer-management/list',
    { erp_code: params.influencerCode },
    pagination,
  );
  const customer = one(
    customers.filter((row) => row.erp_code === params.influencerCode),
    '红人',
  );
  const customerId = String(id.parse(customer.id));
  const country = z.string().trim().regex(/^[A-Za-z]{2}$/).parse(customer.country).toUpperCase();
  const platform = code.parse(params.platform ?? customer.platform);
  const cpf = params.cpf ?? (typeof customer.cpf === 'string' ? customer.cpf.trim() : '');
  if (country === 'BR' && !cpf) throw failure('ORDER_PREPARATION_FAILED', '巴西订单需要 CPF。');

  const groups = new Map<ProjectCode, { skus: string[]; hasBattery: boolean }>();
  for (const { sku: input, quantity } of countSkus(
    params.useAsin ? params.skus.map((sku) => sku.toUpperCase()) : params.skus,
  )) {
    const sku = params.useAsin
      ? one(
        [
          ...new Set(
            (await productsForAsin(input, { token, maxPages: 100 })).map((product) => skuCode.parse(product.sku)),
          ),
        ],
        ` ASIN ${input} 对应 SKU`,
      )
      : input;
    const { list } = await queryList('/products/game-product-list/index', { sku }, pagination);
    const row = one(
      list.filter((item) => skuCode.safeParse(item.sku ?? (item.sku_info as RowRecord | undefined)?.sku).data === sku),
      ` SKU ${sku}`,
    );
    const project: ProjectCode = z.enum(['YS', 'JY', 'HX']).parse(row.auction_site);
    const { data } = await queryData('/products/product-basic/detail', { id: id.parse(row.id) }, { token });
    const basicInfo = data.product_basic_info as RowRecord | undefined;
    const attribute = z
      .union([z.number().int().nonnegative(), z.string().trim().regex(/^\d+$/)])
      .parse(basicInfo?.shipping_attribute);
    if (!groups.has(project)) groups.set(project, { skus: [], hasBattery: false });
    const group = groups.get(project)!;
    group.skus.push(...Array<string>(quantity).fill(sku));
    group.hasBattery ||= [14, 17].includes(Number(attribute));
  }

  const orders: PlannedMarketOrder[] = [];
  for (const [project, { skus, hasBattery }] of groups) {
    const logistic =
      params.logistics[project]
      ?? countryChannels.get(country)
      ?? (hasBattery && country !== 'JP' ? '4PX-LYT-RD' : undefined);
    if (!logistic) throw failure('ORDER_PREPARATION_FAILED', `请为 ${project}（${country}）指定 ERP 物流渠道编码。`);
    const note =
      project === 'HX'
        ? `#${skus.map((sku) => `${sku.slice(0, 4)}*1`).join(',')}#系列，请质检好控制器功能正常，包装内容完整后发货，谢谢`
        : '';
    const packaging = project === 'HX' ? skus.map((sku) => (sku.at(7) === 'A' ? 'HEE56V2' : 'HET001')) : [];
    orders.push({
      project,
      warehouse: warehouses[project],
      logistic,
      hasBattery,
      items: countSkus([...skus, ...packaging]),
      note,
    });
  }
  return { customerId, country, platform, cpf, orders };
}

export async function main(
  params: MarketOrderCreateParams,
  { onProgress }: MarketOrderCreateContext = {},
): Promise<MarketOrderCreateResult> {
  const token = await resolveToken();
  const { customerId, country, platform, cpf, orders } = await plan(params, token);
  if (params.dryRun) {
    return { dryRun: true, influencerCode: params.influencerCode, country, platform, orders };
  }

  const route = '/marketing/market-order/save-hot-create';
  const url = new URL(`${getBaseUrl()}/index.php`);
  url.searchParams.set('r', route);
  const created: CreatedMarketOrder[] = [];
  for (const { project, warehouse, logistic, items, note } of orders) {
    await onProgress?.({ stage: 'submitting', project, orders: created });
    const body = {
      keyword: params.influencerCode,
      customer_id: customerId,
      is_register: logistic,
      track_number: '',
      auction_site: project,
      stock_user_id: '0',
      order_stock_from: warehouse,
      domain: 'Market',
      hot_platform: platform,
      commission: '0',
      currency: 'CNY',
      cpf,
      shipping_cost: '',
      transaction_id: '',
      tag: '1',
      descript: note,
      sys_remark: '',
      note: '',
      sku_string: items.map((item) => item.sku).join(','),
      qty_string: items.map((item) => item.quantity).join(','),
      price_string: items.map(() => '0').join(','),
    };
    let orderId: string;
    try {
      const json = await requestJson(url.href, {
        method: 'POST',
        headers: { token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        label: route,
        retryAuth: false,
      });
      if (Number(json?.code) !== 200) throw new Error('Missing ERP success code');
      orderId = String(id.parse(json.data));
    } catch {
      throw failure(
        'ORDER_RESULT_UNCERTAIN',
        `${project} 订单提交未确认。请按红人编码核对 ERP 市场订单和任务进度，再决定是否补单。`,
      );
    }
    const order: CreatedMarketOrder = { project, orderId, logistic, reviewNotification: 'pending' };
    created.push(order);
    await onProgress?.({ stage: 'submitted', orders: created });
    order.reviewNotification = await notifyOrderReview(orderId);
    await onProgress?.({ stage: 'submitted', orders: created });
  }
  return { dryRun: false, orderIds: created.map((order) => order.orderId), orders: created };
}
