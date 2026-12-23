#!/usr/bin/env bun
export * from '../src/mcp-http.ts';
import { main } from '../src/mcp-http.ts';

if (import.meta.main) void main();
