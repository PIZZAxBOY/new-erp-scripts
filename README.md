# new-erp-mcp

Node.js 20+ 本地 stdio MCP 服务、远程 HTTP MCP 服务与 JavaScript API，用于查询 ERP 商品、销量、订单、库存、装箱、配货及物流数据。

## 安装与 MCP 接入

```sh
npm install -g new-erp-mcp
codex mcp add new-erp -- new-erp-mcp
```

其他 stdio 客户端配置 `new-erp-mcp` 或 `npx -y new-erp-mcp`（空 `args`；stdio 入口不接受命令行参数）。服务暴露 `erp_discover` 与 `erp_execute` 两个工具，能力列表、参数、成本提示与示例通过 `erp_discover` 按需查询。

- **首次登录**：调用 `erp_execute({ operation: 'auth.login', params: {} })`，由用户在打开的本机临时网页填写 ERP 网址、账号和密码（Agent 不接触密码）。会话默认保存在 `${XDG_CONFIG_HOME:-~/.config}/new-erp/session.json`（Windows: `%LOCALAPPDATA%\new-erp\session.json`），可用 `NEW_ERP_SESSION_FILE` 覆盖；MCP 不回退到共享配置或环境变量 token。
- **导出与任务**：导出及创单需传入稳定 `requestId`，通过 `jobs.status` / `jobs.list` / `jobs.read` / `jobs.sales_summary` 查询。本地导出默认写入 `~/Downloads/new-erp`（可用 `NEW_ERP_EXPORT_DIR` 覆盖）。

## JavaScript API

```js
import { gameProductList, productDetail, erpClient } from 'new-erp-mcp';

const products = await gameProductList({ sku: 'DEMO-SKU-001' });
const detail = await productDetail({ asin: 'B012345678' });
```

直连 API 通过 `NEW_ERP_BASE_URL`（或 `NEW_ERP_CONFIG` JSON 的 `baseUrl`）与 `token` / `NEW_ERP_TOKEN` / `NEW_ERP_USERNAME` + `NEW_ERP_PASSWORD` 认证。导出列表与参数定义见 `src/index.ts` 和 `src/mcp-catalog.ts`（npm 包自带 `dist/index.d.ts` 类型声明）。

## 远程部署

个人主机部署 HTTPS 远程服务（`new-erp-mcp-http`）见 [远程 HTTP MCP 部署与运维边界](docs/remote-mcp.md)。aster 在固定 Git 检出上原地更新，从已推送的 `main` 运行 `./ops/deploy-aster.sh`。
