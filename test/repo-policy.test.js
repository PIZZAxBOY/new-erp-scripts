'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  checkForbiddenFiles,
  checkMarkdownDocs,
  checkScriptStaticRules,
  checkRepoPolicy,
} = require('./check-repo-policy.js');

test('repo policy rejects tracked plan/scratch directories, screenshots, and logs', () => {
  const forbidden = [
    'plans/2026-roadmap.md',
    'docs/screenshot.png',
    'exports/result.json',
    'skills/erp/SKILL.md',
    '.agents/rules.md',
    'PLAN.md',
    'notes/pr-summary.md',
  ];
  const findings = checkForbiddenFiles(forbidden);
  assert.equal(findings.length, forbidden.length);
  assert.ok(findings.every((item) => item.kind === 'tracked-forbidden-artifact'));
  assert.deepEqual(checkForbiddenFiles(['README.md', 'AGENTS.md', 'docs/remote-mcp.md', 'scripts/query.js']), []);
});

test('repo policy catches broken links, broken anchors, orphan docs, and stale version literals', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-policy-docs-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'README.md'), [
    '# Demo',
    'See [Guide](docs/guide.md#missing-anchor) and [Ghost](docs/ghost.md).',
    '共 26 项业务操作。',
    'Install `./new-erp-mcp-0.1.0.tgz`.',
  ].join('\n'));
  await fs.writeFile(path.join(dir, 'docs/guide.md'), '# Guide\n\n## Real Section\n');
  await fs.writeFile(path.join(dir, 'docs/orphan.md'), '# Orphan\n');

  const findings = checkMarkdownDocs(dir, ['README.md', 'docs/guide.md', 'docs/orphan.md'], '0.6.9');
  const kinds = new Set(findings.map((item) => item.kind));
  assert.ok(kinds.has('stale-version-literal'));
  assert.ok(kinds.has('hardcoded-op-count'));
  assert.ok(kinds.has('broken-markdown-link'));
  assert.ok(kinds.has('broken-markdown-anchor'));
  assert.ok(kinds.has('orphan-doc'));
});

test('repo policy static checks forbid console/stdout and unguarded fetch redirects in scripts', () => {
  const bad = [
    'async function run() {',
    '  console.log("leaks to stdio");',
    '  process.stdout.write("bad");',
    '  await fetch("https://example.com/api", { headers: { token: "t" } });',
    '}',
  ].join('\n');
  const findings = checkScriptStaticRules('scripts/demo.js', bad);
  assert.equal(findings.filter((item) => item.kind === 'no-stdout-in-scripts').length, 2);
  assert.equal(findings.filter((item) => item.kind === 'unguarded-fetch-redirect').length, 1);

  const good = [
    '// console.log("commented out") and fetch("ignored")',
    'const msg = "process.stdout.write() in string";',
    'async function run(url) {',
    '  return fetch(url, { redirect: "error", signal: AbortSignal.timeout(1000) });',
    '}',
  ].join('\n');
  assert.deepEqual(checkScriptStaticRules('scripts/demo.js', good), []);
});

test('repo policy passes on a clean synthetic repository snapshot', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'erp-policy-clean-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'new-erp-mcp', version: '0.6.9' }));
  await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Agents\n\nSee [Ops](docs/ops.md#ops-boundary).\n');
  await fs.writeFile(path.join(dir, 'docs/ops.md'), '# Ops\n\n## Ops Boundary\n');
  await fs.writeFile(path.join(dir, 'scripts/ok.js'), 'module.exports = { ok: true };\n');

  const result = checkRepoPolicy(dir);
  assert.deepEqual(result.findings, []);
});
