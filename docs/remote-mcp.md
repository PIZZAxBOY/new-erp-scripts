# 远程 HTTP MCP 部署与运维边界

`new-erp-mcp-http` 面向单所有者个人 SSH 主机，运行在 Bun（`Bun.serve`）上且固定绑定 `127.0.0.1`。具体字段边界和限流常数以 `src/mcp-http.ts`、`src/sales-data-store.ts`、`src/sales-export-cache.ts` 为准。

## aster 滚动发布

- 生产目录为 `~/apps/new-erp-mcp/repo/`，检出 GitHub `origin` 的 `main` 分支。生产服务支持系统级 LaunchDaemon `/Library/LaunchDaemons/com.aster.new-erp-mcp.plist`（`root:wheel 0600`，`system/com.aster.new-erp-mcp`），并向后兼容旧版用户级 LaunchAgent `~/Library/LaunchAgents/com.aster.new-erp-mcp.plist`（`gui/<uid>/com.aster.new-erp-mcp`），均从该目录运行 `scripts/mcp-http.js`。
- `~/apps/new-erp-mcp/private/` 保存 `server.json`、令牌、ERP 凭据和 `order-review.env`，`state/` 保存任务、数据及缓存，`logs/` 保存服务日志。这些目录都与 `repo/` 同级。发布只更新检出及其 `node_modules/`，旧版本包可以留在原处。
- 在本地提交并推送 `main`，从仓库根目录运行 `./ops/deploy-aster.sh`（要求远端具备 `/usr/bin/python3`（Python 3.7+）；支持严格只读 `--dry-run` 预检，以及 `NEW_ERP_DEPLOY_REPO` / `NEW_ERP_DEPLOY_BUN` / `NEW_ERP_DEPLOY_CONFIG` 仅用于补全缺失元数据，若与活跃服务元数据冲突则中止）。脚本核对本地 `HEAD` 与 GitHub `main` 一致后，自动探测 `aster` 上的运行域（优先 `system/com.aster.new-erp-mcp`，仅在明确未找到且不存在 `/Library/LaunchDaemons/com.aster.new-erp-mcp.plist` 时回退 `gui/<uid>/com.aster.new-erp-mcp`），一次性锁定服务目标、UID、检出路径、入口脚本、配置和健康检查端点，并在取锁后写入前、依赖安装后重启前（含交互 `ssh -t` 会话内部）与重启验收阶段逐项复核，同时在验收前重读配置校验端点，防止跨域、路径或端口漂移。
- 若目标运行在 `system/` 域：脚本通过 `sudo -n -ll /bin/launchctl kickstart -k system/com.aster.new-erp-mcp` 精确核对目标命令是否具备明确免密授权（`!authenticate`）。无法确认免密权限且无交互 TTY 时，会在远端变更前直接 fail-closed 退出并给出交互命令提示；在交互终端中会先更新检出与依赖，再通过 `ssh -t aster 'sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp'` 终止旧实例并拉起新实例，随后等待同一服务目标出现新 PID 且 `/healthz` 返回 HTTP 200 与 `{"ok":true}`。若目标运行在旧版 `gui/<uid>/` 域，仍按重启前确切状态执行 `launchctl kill SIGTERM`（运行中）或 `launchctl kickstart`（已确认停止）；若服务状态查询失败则中止而不盲目启动。
- 首次用脚本安装依赖、依赖清单变更或安装记录缺失时，运行 `bun install --production --frozen-lockfile`。服务由 Bun 直接运行 TypeScript 源码（经由 `scripts/mcp-http.js` 兼容入口），无需构建。即使新旧提交相同，也会重启并探测。输出包含新旧提交、服务 PID 和 Git 状态；若依赖安装或重启在代码更新后失败，会保留原退出码并打印 `Previous commit` 与回滚/恢复指引。
- 部署锁 `~/apps/new-erp-mcp/.deploy.lock/` 内保存当次发布的 `owner` 标识与状态（`active` / `handed_off`），各远端阶段执行期间均由远端进程独占清理权（置为 `active`），仅在明确交接后由下一阶段接管或由完成后的远端自行释放。如果 SSH 在准备、重启或验收阶段断线（如 exit 255），本地不会擅自删锁；请先确认远端发布/重启进程已退出并核实服务状态，再清理其中的 `owner` 文件并用 `rmdir` 删除空锁目录。

### 回滚

使用发布输出的 `Previous commit`。先在 `ssh aster` 中进入本次发布实际选中的生产目录（默认为 `~/apps/new-erp-mcp/repo`），确认 `git status --short` 无输出，再把 `main` 回退到该提交。`--keep` 会在重置与本地修改冲突时中止。

```sh
cd ~/apps/new-erp-mcp/repo
git status --short
previous_commit='填入 Previous commit 的 SHA'
git reset --keep "$previous_commit"
```

如果回滚涉及 `package.json` 或 `bun.lock`，先运行 `PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH" bun install --production --frozen-lockfile` 并删除 `node_modules/.deploy-inputs`（使下次发布重新校验依赖戳）。然后按当前实际运行域执行对应的重启步骤（二选一）：

- **`system/` LaunchDaemon（默认）**：

```sh
sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp
launchctl print system/com.aster.new-erp-mcp
```

- **旧版 `gui/<uid>/` LaunchAgent**：

```sh
service="gui/$(id -u)/com.aster.new-erp-mcp"
launchctl kill SIGTERM "$service"
launchctl print "$service"
```

旧版 `gui/<uid>/` 若服务当时已确认停止，可用 `launchctl kickstart "$service"` 启动。确认新 PID 后，从 `private/server.json` 读取 `publicUrl` 的主机和 `port`，填入下列命令。检查 HTTP 200 和 `{"ok":true}`，再确认回滚版本。

```sh
public_host='填入 publicUrl 的主机'
port='填入 port'
loopback=127.0.0.1
curl --noproxy '*' -fsS -H "Host: $public_host" -w '\nHTTP %{http_code}\n' "http://$loopback:$port/healthz"
git rev-parse HEAD
```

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
- **进程锁恢复**：`dataDir` 仅限同一主机上的实例共用。启动时检查 `.remote-mcp.lock/` 中的 `owner-<UUID>.json`（兼容旧版 `owner.json`）。系统启动标识已变化或确认原 PID 不存在时，服务会自动回收旧锁。取不到启动标识时仅检查 PID。若持有进程仍在运行、记录损坏或无法确认进程状态，服务拒绝启动。此时先核对进程和端口，确认没有运行中的实例后再人工处理。
- **升级和回滚**：旧版会重复使用 `owner.json` 文件名，不能与新版并发争抢同一个锁。使用上面的单个 launchd 服务（LaunchDaemon 或旧版 LaunchAgent）串行切换版本。手工切换时先停掉原实例及其自动拉起机制，再启动目标版本。若锁目录为空，可能有进程正在写入记录，服务会保留目录并拒绝启动。
- **启用正式创单与企微通知**：在私有配置中设 `"allowOrderCreation": true`（使用首个账号，须具备创单权限），并在进程私有环境设置 `ORDER_REVIEW_WEBHOOK_URL` 后重启。创单后检查 `reviewNotification`：`sent` 为企微已确认，`unconfirmed`/`pending` 须先在企微群核对再决定是否补发。
