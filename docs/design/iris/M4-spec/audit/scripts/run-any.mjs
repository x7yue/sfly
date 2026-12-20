#!/usr/bin/env node
// usage: node run-any.mjs <fileKey> <sessionId> <code.js> "<desc>" > out.json
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const [,, FILE, session, codeFile, desc] = process.argv;
const BRIDGE = '/Users/x7yue/Projects/figma-mcp-bridge/figma-mcp.mjs';
const code = fs.readFileSync(codeFile, 'utf8');
const tmp = '/tmp/m4/.args-' + FILE + '.json';
fs.writeFileSync(tmp, JSON.stringify({ fileKey: FILE, sessionId: session, code, description: desc || 'M4 read-only check', skillNames: ['resource:figma-use'] }));
try {
  const out = execFileSync('node', [BRIDGE, '--timeout-ms', '300000', 'call', 'use_figma', '@' + tmp], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  process.stdout.write(out);
} catch (e) { process.stdout.write(e.stdout || ''); process.stderr.write(e.stderr || ''); process.exit(1); }
