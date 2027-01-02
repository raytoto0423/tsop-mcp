// v0.5.32: tsconfig via ts.parseJsonConfigFileContent (extends chain, comments, paths/baseUrl from base) + fallbackAction on refusals.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
const here = import.meta.dirname;
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const mk = (files) => { const d = mkdtempSync(join(tmpdir(), 'tsop-v532-')); for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); } return d; };
const cli = (d, op) => spawnSync(process.execPath, [join(here, 'Gemini-tsop-cli.mjs'), 'op', 'apply', d, '--ops', op, '--json'], { encoding: 'utf8' });
// 1) paths defined in a base config reached via `extends`, JSONC comments and trailing commas.
let d = mk({
  'tsconfig.base.json': '{ // base\n "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["src/lib/*"], }, }, }',
  'tsconfig.json': '{ /* c */ "extends": "./tsconfig.base.json", "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "Bundler", "target": "ES2022", "noEmit": true, "types": [], }, }',
  'src/lib/price.ts': 'export function price(a: number) { return a; }\n',
  'src/app.ts': "import { price } from '@lib/price';\nexport const r = price(2);\n",
});
let r = cli(d, '@rename src/lib/price.ts price -> totalPrice');
const app = readFileSync(join(d, 'src/app.ts'), 'utf8');
ok(r.status === 0 && /totalPrice\(2\)/.test(app) && /import \{ totalPrice \}/.test(app), 'alias from extended base tsconfig resolves and rename updates importer');
// 2) extends chain ignored before → now honoured: same result for a 2-level chain
d = mk({
  'a.json': '{"compilerOptions":{"baseUrl":".","paths":{"#x/*":["lib/*"]}}}',
  'b.json': '{"extends":"./a.json"}',
  'tsconfig.json': '{"extends":"./b.json","compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true,"types":[]}}',
  'lib/u.ts': 'export const k = 1;\n', 'm.ts': "import { k } from '#x/u';\nexport const z = k;\n",
});
r = cli(d, '@rename lib/u.ts k -> kk');
ok(r.status === 0 && /import \{ kk \}/.test(readFileSync(join(d, 'm.ts'), 'utf8')), 'two-level extends chain resolves paths');
// 3) fallbackAction on a refused MCP call
const p = spawn(process.execPath, [join(here, 'Gemini-tsop-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = ''; const got = {};
p.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) try { const m = JSON.parse(l); got[m.id] = m; } catch {} } });
const send = m => p.stdin.write(JSON.stringify(m) + '\n');
const d2 = mk({ 'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"types":[]}}', 'a.ts': 'export function f(a: number) { return a; }\n' });
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_rename', arguments: { projectDir: d2, file: 'a.ts', oldName: 'ghost', newName: 'h', dryRun: true } } });
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tsop_rename', arguments: { projectDir: d2, file: 'a.ts', oldName: 'f', newName: 'g', dryRun: true } } });
setTimeout(() => {
  const bad = JSON.parse(got[2]?.result?.content?.[0]?.text || '{}');
  ok(got[2]?.result?.isError && bad.fallbackAction && typeof bad.fallbackAction.action === 'string' && typeof bad.fallbackAction.retry === 'boolean' && bad.nextStep, 'refusal carries machine-readable fallbackAction ' + JSON.stringify(bad.fallbackAction));
  const good = JSON.parse(got[3]?.result?.content?.[0]?.text || '{}');
  ok(!got[3]?.result?.isError && !('fallbackAction' in good), 'success carries no fallbackAction');
  p.kill(); console.log(fails ? `FAILED ${fails}` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
}, 5000);
