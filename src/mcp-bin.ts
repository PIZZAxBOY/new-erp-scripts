#!/usr/bin/env node
import { main } from './mcp.ts';
import { redactSensitiveText } from './shared.ts';

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${redactSensitiveText(message)}\n`);
  process.exitCode = 1;
});
