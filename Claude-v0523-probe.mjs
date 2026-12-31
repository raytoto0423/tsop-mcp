import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const cli = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
const TS = '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true,"types":[]}}';
export function mk(files) { const d = mkdtempSync(join(tmpdir(), 'tsop-v523-')); writeFileSync(join(d, 'tsconfig.json'), TS); for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); } return d; }
export const run = (d, op) => spawnSync(process.execPath, [cli, 'op', 'apply', d, '--ops', op, '--json'], { encoding: 'utf8' });
export const rd = (d, f) => readFileSync(join(d, f), 'utf8');
const P = [
 ['TDZ multi-decl', { 'a.ts': 'export const mv = 5;\n', 'b.ts': 'const x = 1, y = mv + 1;\nexport const z = x + y;\n' }, '@move a.ts mv -> b.ts', 'b.ts'],
 ['TDZ multi-decl2 (moved after use)', { 'a.ts': 'export const mv = 5;\n', 'b.ts': 'function f(){return mv}\nconst x = 1, y = f();\nexport const z = x + y;\n' }, '@move a.ts mv -> b.ts', 'b.ts'],
 ['rename spread union', { 'a.ts': 'export interface A { p: number }\nexport interface B { q: number }\nexport function mk(c: boolean, a: A, b: B) { const o = { ...(c ? a : b) , q: 9 }; return o; }\n' }, '@rename a.ts A.p -> q', 'a.ts'],
 ['rename Object.assign', { 'a.ts': 'export interface A { p: number }\nexport interface B { q: number }\nexport function mk(a: A, b: B) { return Object.assign({}, a, { q: 9 }) ; }\nexport const k = (a: A) => ({ ...a }).p;\n' }, '@rename a.ts A.p -> q', 'a.ts'],
 ['addparam structural call', { 'a.ts': 'export class S { go(a: number) { return a; } }\nexport type G = { go(a: number): number };\nexport function use(g: G) { return g.go(1); }\nexport const r = use(new S());\n' }, '@addparam a.ts S.go b: number = 0', 'a.ts'],
 ['reorder structural call', { 'a.ts': 'export class S { go(a: number, b: string) { return a; } }\nexport const o = { go: (a: number, b: string) => a };\nexport function use(g: Pick<S,"go">) { return g.go(1, "x"); }\nexport const r = use(new S());\n' }, '@reorderparam a.ts S.go b,a', 'a.ts'],
];
if (process.argv[1] && process.argv[1].endsWith("Claude-v0523-probe.mjs")) for (const [n, f, op, show] of P) { const d = mk(f); const r = run(d, op); console.log('###', n, 'status', r.status); console.log((r.stdout || '').slice(0, 300).replace(/\n/g,' ')); console.log(rd(d, show)); }
