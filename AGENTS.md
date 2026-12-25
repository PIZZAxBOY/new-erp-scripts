# AGENTS.md

Bun + TypeScript ESM codebase (`src/*.ts`) compiled via `ops/build.ts` (`Bun.build` + `tsc`) to `dist/` (`dist/index.mjs`, `dist/index.d.ts`, `dist/mcp.js`, `dist/mcp-http.js`) serving stdio MCP (`new-erp-mcp`, Node.js 20+) and Bun HTTP MCP (`new-erp-mcp-http`). `scripts/mcp-http.js` is a thin Bun compatibility launcher for `aster`'s LaunchDaemon/LaunchAgent plist.

- **Verify**: `bun run check` (`bun run build && bun run typecheck && bun test && bun run check:package && bun run check:policy`; mirrors `.github/workflows/ci.yml`).
- **4-layer parity** (`test/package-api.test.ts`, `test/mcp-catalog.test.ts`): new operations update `src/<kebab>.ts`, `src/index.ts` (camelCase), `src/mcp-catalog.ts` (`registry` + `scriptLoaders`; `hiddenArgs` strips credentials/`output`), and `test/`.
- **Helpers**: reuse `src/query.ts` (`listArgs`, `authArgs`, `enumValue`, `selectionValue`, `optionalString`, `queryData`, `queryList`, `queryPages`), `src/shared.ts` (`requestJson`, `erpFetch`, `resolveToken`, `resolveImageUrl`, `redactSensitiveText`), and `src/outer-package-list.ts` (`matchesOuterPackageSku`).
- **Traps**: no stdout/console in `src/` (breaks stdio MCP); `redirect: 'error'` on direct `fetch`/`erpFetch`; wrap `fs.mkdtemp` with `fs.realpath` in private-dir tests on macOS; never commit `dist/`, plans, PR summaries, or screenshots.
- **Docs**: [README.md](README.md) (install/MCP/JS API), [docs/remote-mcp.md](docs/remote-mcp.md) (external HTTP ops boundary).
