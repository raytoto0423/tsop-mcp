// v0.5.22: stmtHasTopLevelSideEffect hardening for @move/@organize (class static, assignment-in-var, export default expr, namespace, computed enum).
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const cli = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
const TS = '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true,"types":[]}}';
function mk(files) { const d = mkdtempSync(join(tmpdir(), 'tsop-v522-')); writeFileSync(join(d, 'tsconfig.json'), TS); for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); } return d; }
const run = (d, op) => spawnSync(process.execPath, [cli, 'op', 'apply', d, '--ops', op, '--json'], { encoding: 'utf8' });
const rd = (d, f) => readFileSync(join(d, f), 'utf8');
// consumer imports only the moved symbol from a.ts; a.ts keeps an init statement that must still run -> consumer must keep `import './a'`-equivalent.
const cases = {
  'class static block': 'export const g: { v: number } = { v: 0 };\nclass K { static { g.v = 5; } }\n',
  'class static field call': 'export const g = { v: 0 };\nfunction bump() { g.v = 7; return 1; }\nclass K { static x = bump(); }\n',
  'assign in var': 'export const g = { v: 0 };\nlet t = 0;\nconst z = (t = 3);\n',
  'export default expr': 'export const g = { v: 0 };\nfunction bump() { g.v = 7; return 1; }\nexport default bump();\n',
  'namespace body': 'export const g = { v: 0 };\nnamespace N { g.v = 9; }\n',
  'computed enum': 'export const g = { v: 0 };\nfunction bump() { g.v = 7; return 1; }\nenum E { A = bump() }\n',
};
for (const [name, src] of Object.entries(cases)) {
  const d = mk({ 'a.ts': src.replace('export const g', 'export const g') + 'export function mv() { return 1; }\n', 'u.ts': "import { mv } from './a';\nexport const r = mv();\n" });
  const r = run(d, '@move a.ts mv -> b.ts');
  const u = r.status === 0 ? rd(d, 'u.ts') : '';
  ok(r.status !== 0 || /from '\.\/a'|from "\.\/a"|import '\.\/a'|import "\.\/a"/.test(u), `move keeps init-bearing source import: ${name}`);
}
// pure declarations must still be dropped
{ const d = mk({ 'a.ts': 'export function mv() { return 1; }\nexport interface I { a: number }\nclass P { x = 1; static y = 2; }\nenum E { A = 1 }\n', 'u.ts': "import { mv } from './a';\nexport const r = mv();\n" });
  const r = run(d, '@move a.ts mv -> b.ts'); ok(r.status === 0 && !/'\.\/a'|"\.\/a"/.test(rd(d, 'u.ts')), 'pure source: import not kept'); }
console.log(fails ? `FAILED ${fails}` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
