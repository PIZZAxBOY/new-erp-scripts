import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { auditText } from './check-package-privacy.ts';

export interface RepoPolicyFinding {
  file: string;
  line: number;
  kind: string;
  message: string;
}

export interface RepoPolicyResult {
  files: number;
  findings: RepoPolicyFinding[];
}

const FORBIDDEN_DIRS = new Set([
  'plans', 'plan', 'specs', 'design', 'notes', 'exports', 'screenshots',
  'tmp', 'skills', '.agents', '.cursor', '.windsurf', '.claude',
]);
const FORBIDDEN_FILE_PATTERNS = [
  /\.(?:png|jpe?g|gif|webp|tgz|log)$/i,
  /(?:^|\/)(?:PLAN|TODO|CHANGELOG|PR-[^/]*)\.md$/i,
];
const WALK_IGNORED = new Set([
  '.git', 'node_modules', 'dist', 'exports', '.sales-data', '.sales-cache', '.mcp-jobs',
  '.venv', '.DS_Store', 'config.json', '.env',
]);
const ROOT_DOC_FILES = new Set(['README.md', 'AGENTS.md', 'CLAUDE.md']);

function listRepoFiles(root: string): string[] {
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
  const files: string[] = [];
  function walk(dir: string, prefix: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (WALK_IGNORED.has(entry.name)) continue;
      if (entry.name.endsWith('.local.json') || (entry.name.startsWith('.env.') && entry.name !== '.env.example')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) files.push(rel);
    }
  }
  walk(root, '');
  return files.sort();
}

export function stripJsCommentsAndStrings(source: string): string {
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

function lineOf(text: string, index: number | undefined): number {
  return text.slice(0, index ?? 0).split('\n').length;
}

export function checkForbiddenFiles(files: string[]): RepoPolicyFinding[] {
  const findings: RepoPolicyFinding[] = [];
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

export function headingSlug(text: string): string {
  return text
    .trim()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function extractHeadings(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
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

function extractMarkdownLinks(markdown: string): Array<{ target: string; line: number }> {
  const links: Array<{ target: string; line: number }> = [];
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

export function checkMarkdownDocs(root: string, files: string[], packageVersion: string | null): RepoPolicyFinding[] {
  const findings: RepoPolicyFinding[] = [];
  const mdFiles = files.filter((file) => file.endsWith('.md'));
  const fileSet = new Set(files);
  const headingCache = new Map<string, Set<string>>();
  const inboundFromRoot = new Set<string>();

  const headingsFor = (relPath: string): Set<string> => {
    let cached = headingCache.get(relPath);
    if (!cached) {
      cached = extractHeadings(fs.readFileSync(path.join(root, relPath), 'utf8'));
      headingCache.set(relPath, cached);
    }
    return cached;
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
        message: 'Avoid hardcoding business operation counts in docs (source of truth: src/mcp-catalog.ts)',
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

export function checkScriptStaticRules(file: string, source: string): RepoPolicyFinding[] {
  const findings: RepoPolicyFinding[] = [];
  const stripped = stripJsCommentsAndStrings(source);

  // 1. Disallow stdout/console logging inside src/**/*.ts and scripts/mcp-http.js (breaks stdio MCP JSON-RPC).
  for (const match of stripped.matchAll(/\b(?:console\.(?:log|info|debug|warn|error)|process\.stdout\.write)\s*\(/g)) {
    findings.push({
      file,
      line: lineOf(source, match.index),
      kind: 'no-stdout-in-scripts',
      message: 'Direct console/stdout write is forbidden in library/MCP scripts (corrupts stdio MCP)',
    });
  }

  // 2. Every direct fetch() / erpFetch() call outside src/shared.ts must set redirect: 'error'.
  if (file !== 'src/shared.ts') {
    for (const match of stripped.matchAll(/(?<![.\w$])(?:fetch|erpFetch)\s*\(/g)) {
      const idx = match.index ?? 0;
      const before = stripped.slice(Math.max(0, idx - 24), idx);
      if (/\bfunction\s+$/.test(before)) continue;
      const openIdx = idx + match[0].length - 1;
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
          line: lineOf(source, idx),
          kind: 'unguarded-fetch-redirect',
          message: 'Direct fetch/erpFetch call must explicitly pass redirect: "error"',
        });
      }
    }
  }

  return findings;
}

export function checkRepoPolicy(root: string = path.resolve(import.meta.dir, '..')): RepoPolicyResult {
  const files = listRepoFiles(root);
  let packageVersion: string | null = null;
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      packageVersion = typeof parsed.version === 'string' ? parsed.version : null;
    } catch {}
  }

  const findings: RepoPolicyFinding[] = [
    ...checkForbiddenFiles(files),
    ...checkMarkdownDocs(root, files, packageVersion),
  ];

  for (const file of files) {
    if ((file.startsWith('src/') && file.endsWith('.ts')) || file === 'scripts/mcp-http.js') {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      findings.push(...checkScriptStaticRules(file, source));
    }
    if (
      ROOT_DOC_FILES.has(file)
      || file.startsWith('docs/')
      || file.startsWith('src/')
      || file.startsWith('ops/')
      || file.startsWith('scripts/')
    ) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      for (const privacy of auditText(file, content)) {
        findings.push({
          file: privacy.file,
          line: privacy.line ?? 1,
          kind: privacy.kind,
          message: `Privacy audit finding: ${privacy.kind}`,
        });
      }
    }
  }

  const tsconfigPath = path.join(root, 'tsconfig.json');
  const tscBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  if (fs.existsSync(tsconfigPath) && fs.existsSync(tscBin)) {
    const typecheck = spawnSync(tscBin, ['--noEmit'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    if (typecheck.error || typecheck.status !== 0) {
      const output = (typecheck.stderr || typecheck.stdout || typecheck.error?.message || '').trim();
      findings.push({
        file: 'tsconfig.json',
        line: 1,
        kind: 'ts-typecheck-error',
        message: output.slice(0, 400),
      });
    }
  }

  return { files: files.length, findings };
}

if (import.meta.main) {
  const result = checkRepoPolicy(process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(import.meta.dir, '..'));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.findings.length) process.exitCode = 1;
}
