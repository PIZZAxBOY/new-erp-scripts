import { ArgumentError, CommandExecutionError, requiredString } from './shared.ts';
import {
  enumValue,
  listArgs,
  optionalString,
  queryList,
  selectionValue,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

export interface CommissionListOptions extends QueryPagesOptions {
  id?: string | number;
  orderId?: string | number;
  transactionId?: string;
  project?: string;
  platform?: string;
  payType?: string;
  useGroup?: string;
  useType?: string;
  verified?: string | number;
  createUser?: string | number;
}

export const args: ArgSpec[] = [
  { name: 'id', type: 'string', help: '佣金记录 ID' },
  { name: 'orderId', type: 'string', help: 'ERP 系统单号，对应 order_id（无关联订单时为 "0"）' },
  { name: 'transactionId', type: 'string', help: '交易号，对应 transaction_id（ERP 按子串模糊匹配，查重时须按返回结果精确比对）' },
  { name: 'project', type: 'string', help: 'ERP 项目代码，对应 auction_site（如 JY / YS / HX / OG）' },
  { name: 'platform', type: 'string', help: '平台名称，对应 auction_site_type（如 Shopify / Market / AliExpress）' },
  { name: 'payType', type: 'string', help: '支付方式，对应 pay_type（如 paypal / Payoneer / 个人报销）' },
  { name: 'useGroup', type: 'string', help: '类型，对应 use_group（如 外联 / 社媒 / 广告）' },
  { name: 'useType', type: 'string', help: '细分选项，对应 use_type（如 联盟佣金 / 测评 / 刷单）' },
  { name: 'verified', type: 'string', default: '', choices: ['', '1', '2'], help: '核对状态：空为全部，1 待核对，2 已核对' },
  { name: 'createUser', type: 'string', help: '创建人 ERP 用户 ID，对应 create_user（如 "166"）' },
  ...listArgs,
];

function digitString(value: string | number, label: string, { allowZero = false } = {}): string {
  const text = String(value).trim();
  const pattern = allowZero ? /^\d+$/ : /^[1-9]\d*$/;
  if (!pattern.test(text)) {
    throw new ArgumentError(`${label} must be ${allowZero ? 'a non-negative integer string' : 'a positive integer string'}`);
  }
  return text;
}

export async function main(options: CommissionListOptions = {}): Promise<QueryPageResult> {
  const query: Record<string, unknown> = {};
  if (options.id !== undefined && String(options.id).trim() !== '') {
    query.id = digitString(options.id, 'id');
  }
  if (options.orderId !== undefined && String(options.orderId).trim() !== '') {
    query.order_id = digitString(options.orderId, 'orderId', { allowZero: true });
  }
  if (options.transactionId !== undefined) {
    query.transaction_id = requiredString(options.transactionId, 'transactionId');
  }
  if (options.project !== undefined) {
    query.auction_site = selectionValue(options.project, 'project');
  }
  const platform = optionalString(options.platform, 'platform');
  if (platform) query.auction_site_type = platform;
  const payType = optionalString(options.payType, 'payType');
  if (payType) query.pay_type = payType;
  const useGroup = optionalString(options.useGroup, 'useGroup');
  if (useGroup) query.use_group = useGroup;
  const useType = optionalString(options.useType, 'useType');
  if (useType) query.use_type = useType;
  const verified = enumValue(options.verified, '', ['', '1', '2'], 'verified');
  if (verified) query.is_verified = verified;
  if (options.createUser !== undefined && String(options.createUser).trim() !== '') {
    query.create_user = digitString(options.createUser, 'createUser');
  }

  return queryList(
    '/marketing/commission-management/list',
    query,
    options,
    (row) => {
      if (row.id === undefined || row.id === null || String(row.id).trim() === '') {
        throw new CommandExecutionError('ERP commission list returned a record without an id');
      }
      return String(row.id);
    },
  );
}
