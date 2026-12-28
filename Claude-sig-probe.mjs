// Adversarial probe for tsop_signature action:add. Prints per-case outcome: tool result, diff of b.ts, tsc errors after.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
const tsc = join(dir, 'node_modules/typescript/bin/tsc');
function session() {
  const p = spawn(process.execPath, [join(dir, 'Gemini-tsop-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const got = {}; let buf = '';
  p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) { const m = JSON.parse(l); got[m.id] = m; } } });
  let id = 1;
  const rpc = (method, params) => new Promise((res, rej) => { const my = id++; p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: my, method, params }) + '\n'); const t = setInterval(() => { if (got[my]) { clearInterval(t); res(got[my]); } }, 10); setTimeout(() => { clearInterval(t); rej(new Error('timeout')); }, 60000); });
  return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: args }), close: () => p.kill() };
}
const A = "export function f(a: string = 'A', b: string = 'B'): string { return a + b; }\n";
const cases = [
  ['map-callback', A, "import { f } from './a';\nexport const v = ['x','y'].map(f as any);\nexport const w = ['x'].map(s => f(s));\n"],
  ['trailing-comma', A, "import { f } from './a';\nexport const v = f('p',);\nexport const w = f(\n  'p',\n  'q',\n);\n"],
  ['optional-call', A, "import { f } from './a';\nexport const v = f?.('p');\n"],
  ['bind-call-apply', A, "import { f } from './a';\nexport const v = f.call(null, 'p');\nexport const w = f.apply(null, ['p']);\nexport const g = f.bind(null, 'p');\n"],
  ['namespace-import', A, "import * as m from './a';\nexport const v = m.f('p');\n"],
  ['reexport', A, "export { f } from './a';\n"],
  ['reexport-use', A, "import { f as g } from './a';\nexport const v = g('p');\n"],
  ['typeof-params', A, "import { f } from './a';\nexport type P = Parameters<typeof f>;\nexport const x: P = ['a','b'];\n"],
  ['side-effect-order', A, "import { f } from './a';\nlet n = 0; const nx = () => ++n;\nexport const v = f((nx(), 'a'), (nx(), 'b'));\n"],
  ['callarg-refs-local', A, "import { f } from './a';\nexport function h(z: string) { return f(z); }\n"],
  ['rest-param', "export function f(a: string, ...rest: string[]): string { return a + rest.join(); }\n", "import { f } from './a';\nexport const v = f('p','q');\n"],
  ['overloads', "export function f(a: string): string;\nexport function f(a: number): number;\nexport function f(a: any): any { return a; }\n", "import { f } from './a';\nexport const v = f('p');\n"],
  ['arrow-const', "export const f = (a: string = 'A'): string => a;\n", "import { f } from './a';\nexport const v = f('p');\n"],
  ['default-export', "export default function f(a: string = 'A'): string { return a; }\n", "import f from './a';\nexport const v = f('p');\n"],
  ['recursive', "export function f(a: string = 'A', d = 0): string { return d > 2 ? a : f(a, d + 1); }\n", "import { f } from './a';\nexport const v = f('p');\n"],
  ['required-no-default', A, "import { f } from './a';\nexport const v = f();\n"],
  ['class-method', "export class C { f(a: string = 'A'): string { return a; } }\n", "import { C } from './a';\nexport const v = new C().f('p');\n"],
  ['template-in-call', A, "import { f } from './a';\nexport const v = f(`a(${'x'}`);\nexport const w = f(\")\");\n"],
  ['generic-call', "export function f<T>(a: T): T { return a; }\n", "import { f } from './a';\nexport const v = f<string>('p');\nexport const w = f<Array<number>>([1]);\n"],
  ['nested-call', A, "import { f } from './a';\nexport const v = f(f('a'), f());\n"],
  ['jsdoc-sameline', "/** doc */\nexport function f(a: string = 'A'): string { return a; }\n", "import { f } from './a';\nexport const v = f('p');\n"],
];
const decls = { default: ["label: string = ''", "'x'"], req: ['label: string', "'x'"] };
const s = session(); await s.rpc('initialize', { protocolVersion: '2025-06-18' });
let bad = 0;
for (const [name, a, b] of cases) {
  for (const [dk, [paramDecl, callArg]] of Object.entries(decls)) {
    const w = mkdtempSync(join(tmpdir(), 'sigprobe-'));
    writeFileSync(join(w, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, moduleResolution: 'bundler', noEmit: true }, include: ['*.ts'] }));
    writeFileSync(join(w, 'a.ts'), a); writeFileSync(join(w, 'b.ts'), b);
    const fn = name === 'class-method' ? 'f' : 'f';
    const r = await s.call('tsop_signature', { projectDir: w, action: 'add', file: 'a.ts', funcName: fn, paramDecl, callArg });
    const isErr = !!r.result?.isError || !!r.error;
    let tscOut = '';
    try { execFileSync(process.execPath, [tsc, '-p', w], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { tscOut = (e.stdout || '').split('\n').slice(0, 3).join(' | '); }
    const nb = readFileSync(join(w, 'b.ts'), 'utf8'), na = readFileSync(join(w, 'a.ts'), 'utf8');
    const changed = nb !== b || na !== a;
    // FLAG: applied but tsc fails, or refused-but-changed
    const flag = (!isErr && tscOut) || (isErr && changed) ? 'FLAG' : 'ok  ';
    if (flag === 'FLAG') bad++;
    console.log(`${flag} ${name}/${dk} ${isErr ? 'REFUSED' : 'applied'}${tscOut ? ' tsc: ' + tscOut : ''}`);
    if (!isErr) console.log('     b.ts => ' + nb.replace(/\n/g, '⏎').slice(0, 260));
    else console.log('     msg: ' + JSON.stringify(r.result?.content?.[0]?.text ?? r.error).slice(0, 160));
    rmSync(w, { recursive: true, force: true });
  }
}
s.close(); console.log('FLAGGED', bad);
