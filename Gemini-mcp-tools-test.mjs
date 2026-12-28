// Verifies every advertised tool keeps a valid schema and that real calls still work end to end.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const dir = dirname(fileURLToPath(import.meta.url));
const p = spawn(process.execPath, [join(dir, 'Gemini-tsop-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = ''; const got = {};
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) { try { const m = JSON.parse(l); got[m.id] = m; } catch {} } } });
const send = m => p.stdin.write(JSON.stringify(m) + '\n');
const ex = join(dir, 'GPT-example');
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tsop_map', arguments: { projectDir: ex } } });
send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'tsop_plan', arguments: { projectDir: ex, ops: '@rename GPT-price.ts price -> totalPrice' } } });
send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'tsop_route', arguments: { task: 'rename price to totalPrice across files' } } });
send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'tsop_history', arguments: { projectDir: ex } } });
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
setTimeout(() => {
  const tools = got[2]?.result?.tools || [];
  ok(tools.length === 16, `16 tools listed (${tools.length})`);
  for (const t of tools) {
    const s = t.inputSchema;
    ok(t.description?.length > 20 && s?.type === 'object' && Array.isArray(s.required) && s.required.every(r => r in s.properties) && t.annotations && 'readOnlyHint' in t.annotations, `schema ${t.name}`);
  }
  const sig = tools.find(t => t.name === 'tsop_signature').inputSchema.properties;
  ok(JSON.stringify(sig.action.enum) === '["add","drop","reorder"]', 'signature action enum');
  ok(JSON.stringify(tools.find(t => t.name === 'tsop_verify').inputSchema.properties.mode.enum) === '["verify","generate","verify_all","keygen"]', 'verify mode enum');
  for (const id of [3, 4, 5, 6]) ok(got[id]?.result && !got[id].result.isError, `tools/call id=${id} ok`);
  ok(/symbolMap/.test(got[3]?.result?.content?.[0]?.text || ''), 'tsop_map returns symbolMap');
  p.kill(); console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
}, 6000);
