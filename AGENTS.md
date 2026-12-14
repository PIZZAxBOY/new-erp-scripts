# AGENTS.md

Node.js 20+ CommonJS scripts (`scripts/*.js`) + ESM entrypoint (`index.mjs`) serving stdio MCP (`new-erp-mcp`) and Bun HTTP MCP (`new-erp-mcp-http`).

- **Verify**: `npm run check` (`npm test && npm run check:package && npm run check:policy`; mirrors `.github/workflows/ci.yml`).
- **4-layer parity** (`test/package-api.test.js`, `test/mcp-catalog.test.js`): new operations update `scripts/<kebab>.js`, `index.mjs` (camelCase), `scripts/mcp-catalog.js` (`registry`; `hiddenArgs` strips credentials/`output`), and `test/`.
- **Helpers**: reuse `scripts/query.js` (`listArgs`, `authArgs`, `enumValue`, `selectionValue`, `optionalString`, `queryData`, `queryList`, `queryPages`), `scripts/shared.js` (`requestJson`, `erpFetch`, `resolveToken`, `resolveImageUrl`, `redactSensitiveText`), and `scripts/outer-package-list.js` (`matchesOuterPackageSku`).
- **Traps**: no stdout/console in `scripts/` (breaks stdio MCP); `redirect: 'error'` on direct `fetch`/`erpFetch`; wrap `fs.mkdtemp` with `fs.realpath` in private-dir tests on macOS; never commit plans, PR summaries, or screenshots.
- **Docs**: [README.md](README.md) (install/MCP/JS API), [docs/remote-mcp.md](docs/remote-mcp.md) (external HTTP ops boundary).
