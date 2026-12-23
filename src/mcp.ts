import { z, type ZodType } from 'zod/v4';
import { redactSensitiveText } from './shared.ts';
import { createAuth, type CreateAuthOptions } from './mcp-auth.ts';
import * as catalog from './mcp-catalog.ts';
import { createJobs, type JobSession, type JobsManager } from './mcp-jobs.ts';
import { resultErrors, type ResultErrorCode } from './mcp-results.ts';
import packageJson from '../package.json' with { type: 'json' };

const { version } = packageJson;

export interface ServerAuth {
  login?: () => unknown;
  status: () => unknown;
  logout?: () => unknown;
  requireSession: () => JobSession | Promise<JobSession>;
  close: () => Promise<void>;
}

export interface CreateServerOptions {
  auth?: ServerAuth;
  jobs?: JobsManager;
  rootDir?: string;
  waitMs?: number;
  openBrowser?: CreateAuthOptions['openBrowser'];
  browserTimeoutMs?: number;
  remote?: boolean;
  allowOrderCreation?: boolean;
  transformOutput?: (output: unknown) => unknown | Promise<unknown>;
}

interface HelperDefinition {
  description: string;
  schema: ZodType;
}

const noParams = z.strictObject({});
const jobParams = z.strictObject({ jobId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });

const helpers = new Map<string, HelperDefinition>([
  ['auth.login', { description: '打开本机临时网页登录，一次填写 ERP 网址、账号和密码', schema: noParams }],
  ['auth.status', { description: '查看本机登录状态，不返回密码或 token', schema: noParams }],
  ['auth.logout', { description: '取消待完成登录并删除本机会话', schema: noParams }],
  ['jobs.status', { description: '读取当前账号的任务状态、结果及文件路径', schema: jobParams }],
  ['jobs.read', {
    description: '分页读取已有成功任务的 JSON list 完整字段，不重新导出，不需额外下载认证。offset 从0开始，按 nextOffset 继续直到 null；最多100条且按字节预算自动减量，绝不截断单条字段。fields 可选择顶层字段，如 sku、sales、periodValues；只读取原任务已保存的行，不补取原查询未返回的页。',
    schema: jobParams.extend({
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.number().int().min(1).max(100).default(20),
      fields: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)).min(1).max(30).optional(),
    }),
  }],
  ['jobs.sales_summary', {
    description: '从已有完整销量导出任务汇总各月/年和总销量，不重新导出。支持 sales_volume_ranking、source=export、aggregateBy=sku、monthly/yearly，最多240个期间。原结果必须包含全部 SKU（建议 fetchAll=true），拒绝部分分页；校验 SKU 唯一、期间覆盖及小计。汇总仅覆盖原查询筛选及精确起止时间，非实时数据。',
    schema: jobParams,
  }],
  ['jobs.list', {
    description: '查找当前账号的最近任务，避免重复导出',
    schema: z.strictObject({ limit: z.number().int().min(1).max(100).default(10) }),
  }],
  ['jobs.resume', { description: '用已保存的 taskId 和原查询范围恢复装箱导出，需新的 requestId', schema: jobParams }],
  ['jobs.cancel', { description: '取消排队任务；运行中的 ERP 操作不支持可靠取消', schema: jobParams }],
]);

const loginGuide = {
  code: 'LOGIN_REQUIRED',
  message: '调用 erp_execute，operation 为 auth.login，params 为 {}。把返回的本机网页链接交给用户，由用户在网页中填写 ERP 网址、账号和密码；Agent 不查看或填写密码。登录后重试原查询，无需重启 MCP。登录页面过期时再次调用 auth.login。',
  next: { tool: 'erp_execute', arguments: { operation: 'auth.login', params: {} } },
};
const remoteLoginGuide = {
  code: 'LOGIN_REQUIRED',
  message: '此服务的 ERP 会话需要管理员处理。请联系服务管理员重新验证会话；不要通过 MCP 提交 ERP 凭据。',
};
const remoteAuthManagement = new Set(['auth.login', 'auth.logout']);

function helperDescription(name: string, helper: HelperDefinition, remote?: boolean): string {
  if (!remote) return helper.description;
  if (name === 'auth.status') return '查看服务 ERP 会话状态，不返回账号或凭据';
  if (name === 'jobs.status') return '读取任务状态和预览；大结果用 jobs.read 完整分页，完整销量用 jobs.sales_summary 汇总，也可认证下载文件';
  if (name === 'jobs.list') return '查找最近任务及其受保护的文件下载链接';
  return helper.description;
}

function remoteAuthManagementError(): Error & { code: string } {
  return Object.assign(new Error('ERP 会话由服务管理员管理；请联系管理员处理登录。'), {
    code: 'REMOTE_AUTH_MANAGEMENT_DISABLED',
  });
}

function sanitizeRemoteOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeRemoteOutput);
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'error' && item && typeof item === 'object') {
      const errObj = item as { code?: string };
      if (errObj.code === 'LOGIN_REQUIRED') output[key] = remoteLoginGuide;
      else if (errObj.code && ['ORDER_PREPARATION_FAILED', 'ORDER_RESULT_UNCERTAIN'].includes(errObj.code)) output[key] = item;
      else output[key] = { code: errObj.code || 'EXECUTION_FAILED', message: '远程操作失败；请联系服务管理员检查服务状态。' };
    } else {
      output[key] = sanitizeRemoteOutput(item);
    }
  }
  return output;
}

function response(output: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(output) }],
    ...(isError ? { isError: true } : {}),
  };
}

export async function createServer(options: CreateServerOptions = {}) {
  const { McpServer } = await import('@modelcontextprotocol/server');
  const ownsAuth = !options.auth;
  const ownsJobs = !options.jobs;
  const auth: ServerAuth = options.auth || createAuth({
    openBrowser: options.openBrowser,
    browserTimeoutMs: options.browserTimeoutMs,
  });
  const jobs: JobsManager = options.jobs || createJobs({
    rootDir: options.rootDir,
    getOperation: catalog.getOperation,
    waitMs: options.waitMs,
  });
  const server = new McpServer({ name: 'new-erp', version }, {
    instructions: options.remote
      ? '先发现能力和参数，再执行；ERP 会话由服务管理员管理。'
      : '先发现能力和参数，再执行；业务使用本机 ERP 会话。',
  });

  async function answer(operation: () => unknown | Promise<unknown>, redact = true) {
    try {
      let output: unknown = await operation();
      const outputRecord = output && typeof output === 'object' ? (output as Record<string, unknown>) : null;
      const outputError = outputRecord?.error && typeof outputRecord.error === 'object'
        ? (outputRecord.error as { code?: unknown })
        : null;
      if (outputError?.code === 'LOGIN_REQUIRED') {
        output = { ...outputRecord, error: options.remote ? remoteLoginGuide : loginGuide };
      }
      if (options.remote) output = sanitizeRemoteOutput(output);
      if (options.transformOutput) output = await options.transformOutput(output);
      const finalState = output && typeof output === 'object' ? (output as { state?: unknown }).state : undefined;
      return response(output, finalState === 'failed' || finalState === 'interrupted');
    } catch (error: unknown) {
      const err = error as {
        code?: string;
        message?: string;
        issues?: Array<{ path: Array<string | number | symbol>; message: string }>;
      } | null;
      const code = err?.code || '';
      if (Object.hasOwn(resultErrors, code)) {
        return response({ error: { code, message: resultErrors[code as ResultErrorCode] } }, true);
      }
      if (code === 'LOGIN_REQUIRED') return response({ error: options.remote ? remoteLoginGuide : loginGuide }, true);
      if (['REMOTE_AUTH_MANAGEMENT_DISABLED', 'ORDER_CREATION_DISABLED', 'REQUEST_ID_REQUIRED'].includes(code)) {
        return response({ error: { code, message: err?.message || '' } }, true);
      }
      const message = err?.issues
        ? err.issues.map((issue) => `${issue.path.map(String).join('.') || 'params'}: ${issue.message}`).join('; ')
        : options.remote
          ? '远程操作失败；请联系服务管理员检查服务状态。'
          : err?.message || 'ERP 操作失败';
      return response(
        { error: { code: code || 'INVALID_CALL', message: (redact ? redactSensitiveText(message) : message).slice(0, 1200) } },
        true,
      );
    }
  }

  server.registerTool('erp_discover', {
    description: '按关键词查找 ERP 能力（如销售、销量、排名、热销）；指定 operation 获取参数、成本提示和示例。',
    inputSchema: z.strictObject({
      query: z.string().trim().max(200).optional(),
      operation: z.string().trim().max(100).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => answer(async () => {
    if (input.operation) {
      if (input.query) throw new Error('query 与 operation 二选一');
      if (options.remote && remoteAuthManagement.has(input.operation)) throw remoteAuthManagementError();
      const helper = helpers.get(input.operation);
      if (helper) {
        return {
          name: input.operation,
          description: helperDescription(input.operation, helper, options.remote),
          inputSchema: z.toJSONSchema(helper.schema, { io: 'input' }),
        };
      }
      const description = await catalog.describeOperation(input.operation);
      if (!options.remote) return description;
      return {
        ...description,
        requirements: description.requirements
          .map((requirement) =>
            requirement.startsWith('Requires a fresh saved personal ERP login.')
              ? 'Requires an active ERP session configured by the service administrator. Business validators enforce required filters and valid values.'
              : requirement,
          )
          .concat(
            description.effect === 'write' && !options.allowOrderCreation
              ? ['当前 HTTP 服务仅开放订单预览。正式提交需管理员启用 allowOrderCreation。']
              : [],
          ),
      };
    }
    const words = (input.query || '').toLowerCase().split(/\s+/).filter(Boolean);
    const internal = [...helpers]
      .filter(([name]) => !options.remote || !remoteAuthManagement.has(name))
      .filter(([name, helper]) =>
        words.every((word) => `${name} ${helperDescription(name, helper, options.remote)}`.toLowerCase().includes(word)),
      )
      .map(([name, helper]) => ({
        name,
        description: helperDescription(name, helper, options.remote),
        effect: name === 'auth.login' || name === 'auth.logout' || name === 'jobs.resume' || name === 'jobs.cancel'
          ? 'local'
          : 'read',
      }));
    return { operations: [...catalog.listOperations(input.query || ''), ...internal] };
  }, false));

  server.registerTool('erp_execute', {
    description: '执行已发现的能力。导出和创单需要稳定 requestId，任务通过 jobs.status 查询。',
    inputSchema: z.strictObject({
      operation: z.string().trim().min(1).max(100),
      params: z.record(z.string(), z.unknown()).default({}),
      requestId: z.string().min(1).max(128).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (input) => answer(async () => {
    if (Buffer.byteLength(JSON.stringify(input.params)) > 64 * 1024) throw new Error('参数超过 64 KiB，请缩小查询范围');
    if (options.remote && remoteAuthManagement.has(input.operation)) throw remoteAuthManagementError();
    const helper = helpers.get(input.operation);
    if (helper) {
      const params = helper.schema.parse(input.params) as Record<string, unknown>;
      if (input.operation === 'auth.login') return auth.login?.();
      if (input.operation === 'auth.status') return auth.status();
      if (input.operation === 'auth.logout') return auth.logout?.();
      const session = await auth.requireSession();
      if (input.operation === 'jobs.status') return jobs.status(params.jobId as string, session);
      if (input.operation === 'jobs.read') {
        return jobs.readResult(params.jobId as string, session, {
          offset: params.offset as number | undefined,
          limit: params.limit as number | undefined,
          fields: params.fields as string[] | undefined,
        });
      }
      if (input.operation === 'jobs.sales_summary') return jobs.summarizeSales(params.jobId as string, session);
      if (input.operation === 'jobs.list') return jobs.list(session, { limit: params.limit as number | undefined });
      if (input.operation === 'jobs.resume') return jobs.resume(params.jobId as string, session, { requestId: input.requestId });
      return jobs.cancel(params.jobId as string, session);
    }
    const operation = await catalog.getOperation(input.operation);
    const params = operation.schema.parse(input.params) as Record<string, unknown>;
    if (operation.effect === 'write' && options.remote && !options.allowOrderCreation && !params.dryRun) {
      throw Object.assign(new Error('当前 HTTP 服务仅开放订单预览。'), { code: 'ORDER_CREATION_DISABLED' });
    }
    return jobs.start(operation.name, params, await auth.requireSession(), { requestId: input.requestId });
  }));

  const closeServer = server.close.bind(server);
  server.close = async () => {
    try {
      if (ownsAuth) await auth.close();
    } finally {
      try {
        if (ownsJobs) await jobs.close();
      } finally {
        await closeServer();
      }
    }
  };
  return server;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.length) {
    process.stderr.write('new-erp-mcp does not accept command arguments\n');
    process.exitCode = 2;
    return;
  }
  const server = await createServer();
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const handle = serveStdio(() => server);
  process.on('SIGINT', () => { void handle.close(); });
  process.on('SIGTERM', () => { void handle.close(); });
}
