'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { auditText } = require('./check-package-privacy.js');

const FORBIDDEN_DIRS = new Set([
  'plans', 'plan', 'specs', 'design', 'notes', 'exports', 'screenshots',
  'tmp', 'skills', '.agents', '.cursor', '.windsurf', '.claude',
]);
const FORBIDDEN_FILE_PATTERNS = [
  /\.(?:png|jpe?g|gif|webp|tgz|log)$/i,
  /(?:^|\/)(?:PLAN|TODO|CHANGELOG|PR-[^/]*)\.md$/i,
];
const WALK_IGNORED = new Set([
  '.git', 'node_modules', 'exports', '.sales-data', '.sales-cache', '.mcp-jobs',
  '.venv', '.DS_Store', 'config.json', '.env',
]);
const ROOT_DOC_FILES = new Set(['README.md', 'AGENTS.md', 'CLAUDE.md']);

function listRepoFiles(root) {
  const git = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (!git.error && git.status === 0) {
    return git.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && fs.existsSync(path.join(root, line)))
      .sort();
  }
  const files = [];
  function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (WALK_IGNORED.has(entry.name)) continue;
      if (entry.name.endsWith('.local.json') || entry.name.startsWith('.env.') && entry.name !== '.env.example') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) files.push(rel);
    }
  }
  walk(root, '');
  return files.sort();
}

function stripJsCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) { out += '  '; i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          out += source[i + 1] === '\n' ? ' \n' : '  ';
          i += 2;
          continue;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) { out += quote; i += 1; }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function checkForbiddenFiles(files) {
  const findings = [];
  for (const file of files) {
    const segments = file.split('/');
    if (segments.slice(0, -1).some((seg) => FORBIDDEN_DIRS.has(seg))) {
      findings.push({ file, line: 1, kind: 'tracked-forbidden-artifact', message: `Forbidden directory tracked: ${file}` });
      continue;
    }
    if (FORBIDDEN_FILE_PATTERNS.some((pattern) => pattern.test(file))) {
      findings.push({ file, line: 1, kind: 'tracked-forbidden-artifact', message: `Forbidden artifact tracked: ${file}` });
    }
  }
  return findings;
}

function headingSlug(text) {
  return text
    .trim()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function extractHeadings(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const base = headingSlug(match[1]);
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

function extractMarkdownLinks(markdown) {
  const links = [];
  let inFence = false;
  const lines = markdown.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    // Strip inline code spans so code examples don't look like links.
    const cleaned = line.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
    for (const match of cleaned.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      links.push({ target: match[1], line: idx + 1 });
    }
  }
  return links;
}

function checkMarkdownDocs(root, files, packageVersion) {
  const findings = [];
  const mdFiles = files.filter((file) => file.endsWith('.md'));
  const fileSet = new Set(files);
  const headingCache = new Map();
  const inboundFromRoot = new Set();

  const headingsFor = (relPath) => {
    if (!headingCache.has(relPath)) {
      headingCache.set(relPath, extractHeadings(fs.readFileSync(path.join(root, relPath), 'utf8')));
    }
    return headingCache.get(relPath);
  };

  for (const file of mdFiles) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    // Stale hardcoded package tarball version literals.
    for (const match of content.matchAll(/new-erp-mcp-(\d+\.\d+\.\d+)\.tgz/g)) {
      if (packageVersion && match[1] !== packageVersion) {
        findings.push({
          file,
          line: lineOf(content, match.index),
          kind: 'stale-version-literal',
          message: `Hardcoded tarball version ${match[1]} does not match package.json ${packageVersion}`,
        });
      }
    }
    // Hardcoded MCP business operation counts rot whenever a new operation is added.
    for (const match of content.matchAll(/(?:共|覆盖)\s*\d+\s*项业务(?:操作|能力)/g)) {
      findings.push({
        file,
        line: lineOf(content, match.index),
        kind: 'hardcoded-op-count',
        message: 'Avoid hardcoding business operation counts in docs (source of truth: scripts/mcp-catalog.js)',
      });
    }

    for (const { target, line } of extractMarkdownLinks(content)) {
      if (/^(?:https?:|mailto:|data:)/i.test(target)) continue;
      const [rawPath, rawAnchor] = target.split('#');
      const resolved = rawPath
        ? path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURIComponent(rawPath)))
        : file;
      if (!fileSet.has(resolved) && !fs.existsSync(path.join(root, resolved))) {
        findings.push({ file, line, kind: 'broken-markdown-link', message: `Link target does not exist: ${target}` });
        continue;
      }
      if (ROOT_DOC_FILES.has(file) && resolved.startsWith('docs/')) {
        inboundFromRoot.add(resolved);
      }
      if (rawAnchor && resolved.endsWith('.md') && fileSet.has(resolved)) {
        const anchor = decodeURIComponent(rawAnchor).toLowerCase();
        if (!headingsFor(resolved).has(anchor)) {
          findings.push({ file, line, kind: 'broken-markdown-anchor', message: `Anchor #${rawAnchor} not found in ${resolved}` });
        }
      }
    }
  }

  for (const file of mdFiles) {
    if (file.startsWith('docs/') && !inboundFromRoot.has(file)) {
      findings.push({
        file,
        line: 1,
        kind: 'orphan-doc',
        message: `${file} is not linked from any root doc (README.md or AGENTS.md)`,
      });
    }
  }
  return findings;
}

function checkScriptStaticRules(file, source) {
  const findings = [];
  const stripped = stripJsCommentsAndStrings(source);

  // 1. Disallow stdout/console logging inside scripts/ and index.mjs (breaks stdio MCP JSON-RPC).
  for (const match of stripped.matchAll(/\b(?:console\.(?:log|info|debug|warn|error)|process\.stdout\.write)\s*\(/g)) {
    findings.push({
      file,
      line: lineOf(source, match.index),
      kind: 'no-stdout-in-scripts',
      message: 'Direct console/stdout write is forbidden in library/MCP scripts (corrupts stdio MCP)',
    });
  }

  // 2. Every direct fetch() / erpFetch() call outside shared.js must set redirect: 'error'.
  if (file !== 'scripts/shared.js') {
    for (const match of stripped.matchAll(/(?<![.\w$])(?:fetch|erpFetch)\s*\(/g)) {
      const before = stripped.slice(Math.max(0, match.index - 24), match.index);
      if (/\bfunction\s+$/.test(before)) continue;
      const openIdx = match.index + match[0].length - 1;
      let depth = 1;
      let cursor = openIdx + 1;
      while (cursor < stripped.length && depth > 0) {
        if (stripped[cursor] === '(') depth += 1;
        else if (stripped[cursor] === ')') depth -= 1;
        cursor += 1;
      }
      const callSlice = source.slice(openIdx, cursor);
      if (!/redirect\s*:\s*['"]error['"]/.test(callSlice)) {
        findings.push({
          file,
          line: lineOf(source, match.index),
          kind: 'unguarded-fetch-redirect',
          message: 'Direct fetch/erpFetch call must explicitly pass redirect: "error"',
        });
      }
    }
  }

  return findings;
}

function checkRepoPolicy(root = path.resolve(__dirname, '..')) {
  const files = listRepoFiles(root);
  let packageVersion = null;
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try { packageVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null; } catch {}
  }

  const findings = [
    ...checkForbiddenFiles(files),
    ...checkMarkdownDocs(root, files, packageVersion),
  ];

  for (const file of files) {
    if (file === 'index.mjs' || (file.startsWith('scripts/') && file.endsWith('.js'))) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      findings.push(...checkScriptStaticRules(file, source));
      const syntax = spawnSync(process.execPath, ['--check', path.join(root, file)], { encoding: 'utf8' });
      if (syntax.status !== 0) {
        findings.push({ file, line: 1, kind: 'js-syntax-error', message: (syntax.stderr || '').trim().slice(0, 200) });
      }
    }
    if (file === 'index.mjs' || ROOT_DOC_FILES.has(file) || file.startsWith('docs/') || file.startsWith('scripts/')) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      for (const privacy of auditText(file, content)) {
        findings.push({ ...privacy, message: `Privacy audit finding: ${privacy.kind}` });
      }
    }
  }

  return { files: files.length, findings };
}

module.exports = {
  checkRepoPolicy,
  checkForbiddenFiles,
  checkMarkdownDocs,
  checkScriptStaticRules,
  stripJsCommentsAndStrings,
  headingSlug,
};

if (require.main === module) {
  const result = checkRepoPolicy(process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..'));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.findings.length) process.exitCode = 1;
}
