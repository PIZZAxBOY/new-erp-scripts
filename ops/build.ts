import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const outdir = path.join(root, 'dist');

fs.rmSync(outdir, { recursive: true, force: true });
fs.mkdirSync(outdir, { recursive: true });

interface BuildTarget {
  entrypoint: string;
  outfile: string;
  target: 'node' | 'bun';
  executable: boolean;
}

const targets: BuildTarget[] = [
  {
    entrypoint: path.join(root, 'src/index.ts'),
    outfile: 'index.mjs',
    target: 'node',
    executable: false,
  },
  {
    entrypoint: path.join(root, 'src/mcp-bin.ts'),
    outfile: 'mcp.js',
    target: 'node',
    executable: true,
  },
  {
    entrypoint: path.join(root, 'src/mcp-http-bin.ts'),
    outfile: 'mcp-http.js',
    target: 'bun',
    executable: true,
  },
];

for (const entry of targets) {
  const result = await Bun.build({
    entrypoints: [entry.entrypoint],
    outdir,
    naming: entry.outfile,
    target: entry.target,
    format: 'esm',
    packages: 'external',
  });
  if (!result.success) {
    for (const log of result.logs) {
      process.stderr.write(`${log}\n`);
    }
    process.exit(1);
  }
  if (entry.executable) {
    fs.chmodSync(path.join(outdir, entry.outfile), 0o755);
  }
}

const tsc = Bun.spawnSync(
  [path.join(root, 'node_modules/.bin/tsc'), '-p', path.join(root, 'tsconfig.build.json')],
  { cwd: root, stdout: 'inherit', stderr: 'inherit' },
);
if (tsc.exitCode !== 0) {
  process.exit(tsc.exitCode || 1);
}

fs.writeFileSync(path.join(outdir, 'index.d.ts'), "export * from './types/index.js';\n");
