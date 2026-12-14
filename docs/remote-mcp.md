# 远程 HTTP MCP 部署与运维边界

`new-erp-mcp-http` 面向单所有者个人 SSH 主机，运行在 Bun（`Bun.serve`）上且固定绑定 `127.0.0.1`。具体字段边界和限流常数以 `scripts/mcp-http.js`、`scripts/sales-data-store.js`、`scripts/sales-export-cache.js` 为准；本文件仅记录仓外基础设施与运维约定。

## 信任模型与反向代理

- **单所有者模型**：无 OAuth、无多租户。单个高熵 Bearer 令牌（`Authorization: Bearer <token>`，至少 32 位可见 ASCII）即可访问该服务配置的全部 ERP 账号；勿将令牌写入 URL 查询参数、日志或代码库。
- **HTTPS 反向代理**：公网入口必须经 HTTPS 反代转发到回环端口，**必须保留客户端原始 `Host` 与 `Origin`**（不要改写为 loopback），服务端忽略 `Forwarded` / `X-Forwarded-*`，且不开启通配 CORS。
- **远程认证边界**：远程模式禁用 `auth.login` 与 `auth.logout`，客户端不接触 ERP 账号密码或 token；所有 ERP 会话由主机管理员维护。

## 主机私有配置

通过绝对路径环境变量 `NEW_ERP_HTTP_CONFIG` 指定配置文件并启动 `new-erp-mcp-http`。配置文件、`tokenFile` 及每个 `credentialFiles` 条目均须为 `chmod 600` 的普通文件（禁止符号链接）：

```json
{
  "publicUrl": "https://example.com/mcp",
  "port": 8443,
  "tokenFile": "/ABSOLUTE/PRIVATE/PATH/mcp-token",
  "dataDir": "/ABSOLUTE/PRIVATE/PATH/mcp-data",
  "credentialFiles": ["/ABSOLUTE/PRIVATE/PATH/account-one.json"],
  "poolScope": { "auctionSite": "JY", "productTypeCate": "5" },
  "allowOrderCreation": false,
  "salesData": { "enabled": true, "epoch": "" },
  "salesCache": { "enabled": true, "epoch": "permissions-v1" }
}
```

每个账号凭据文件仅含 `{"baseUrl":"https://erp.example.com","username":"your-erp-account","password":"your-erp-password"}`（所有账号须同源且身份唯一；与旧 `sessionFiles` 二选一，进程重启后生效）。

## 运维操作须知

- **账号池等价权限断言**：配置 `poolScope` 代表管理员明确确认所有账号对导出范围具有相同 ERP 数据权限；权限变化时须停用账号池并重新核验。
- **权限变更刷新缓存**：有效会话无法自动感知上游 ERP 授权变化；调整账号权限后必须同时递增 `salesData.epoch` 与 `salesCache.epoch` 并重启服务，使旧快照与短期缓存失效。
- **数据来源时间语义**：`localData.oldestFetchedAt` / `newestFetchedAt` 表示 ERP 文件下载时间，而非上游数据库一致快照时点；永久快照不是备份且不会自动淘汰，`.mcp-jobs` 产物也不受快照容量配额管理。
- **陈旧进程锁**：`dataDir` 独占锁残留时启动会 fail-closed；先确认旧进程已退出，再人工核查并清理锁文件。
- **启用正式创单与企微通知**：在私有配置中设 `"allowOrderCreation": true`（使用首个账号，须具备创单权限），并在进程私有环境设置 `ORDER_REVIEW_WEBHOOK_URL` 后重启。创单后检查 `reviewNotification`：`sent` 为企微已确认，`unconfirmed`/`pending` 须先在企微群核对再决定是否补发。
