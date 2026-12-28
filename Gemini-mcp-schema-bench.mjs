#!/usr/bin/env node
// Measures the per-turn context cost of the MCP tools/list payload (+ server instructions).
// Usage: node Gemini-mcp-schema-bench.mjs [--max-tokens N]   (env TSOP_TOOLSET=lite|full)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const dir = dirname(fileURLToPath(import.meta.url));
const maxArg = process.argv.indexOf('--max-tokens');
const maxTokens = maxArg > 0 ? Number(process.argv[maxArg + 1]) : null;
const p = spawn(process.execPath, [join(dir, 'Gemini-tsop-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
let buf = ''; const got = {};
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) { try { const m = JSON.parse(l); got[m.id] = m; } catch {} } } });
const send = m => p.stdin.write(JSON.stringify(m) + '\n');
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '0' } } });
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
setTimeout(() => {
  const tools = got[2]?.result?.tools || []; const instr = got[1]?.result?.instructions || '';
  const est = s => Math.ceil(s.length / 4); // rough chars/4 token estimate
  const toolJson = JSON.stringify(tools);
  const total = est(toolJson) + est(instr);
  console.log(`tools=${tools.length} toolsChars=${toolJson.length} instrChars=${instr.length}`);
  for (const t of tools) console.log(`  ${t.name.padEnd(16)} ~${est(JSON.stringify(t))} tok`);
  console.log(`TOTAL ~${total} tokens (chars/4 estimate)`);
  p.kill();
  if (!tools.length || (maxTokens && total > maxTokens)) { console.error('FAIL'); process.exit(1); }
}, 2500);
