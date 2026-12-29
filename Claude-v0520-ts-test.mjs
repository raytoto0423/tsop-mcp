// v0.5.20: regression tests for silent-corruption guards (spread keys, callbacks, structural callers, @move TDZ/location/side effects,
// @organize init order, @addimport comment, call:EXPR shadowing) and the self-ignoring .tsop journal dir.
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const cli = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
const TS = '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true,"types":[]}}';
const dirs = [];
function mk(files) { const d = mkdtempSync(join(tmpdir(), 'tsop-v520-')); dirs.push(d); writeFileSync(join(d, 'tsconfig.json'), TS); for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); } return d; }
const run = (d, op) => spawnSync(process.execPath, [cli, 'op', 'apply', d, '--ops', op, '--json'], { encoding: 'utf8' });
const rd = (d, f) => readFileSync(join(d, f), 'utf8');
const blocked = (r, re) => r.status !== 0 && re.test(r.stdout + r.stderr);
try {
  let d = mk({ 'a.ts': "export interface I { a: number; }\nconst base = { b: 99 };\nexport const obj: I & { b: number } = { a: 1, ...base };\n" });
  ok(blocked(run(d, '@rename a.ts I.a -> b'), /duplicate key/), 'rename into spread-colliding key rejected');

  d = mk({ 'a.ts': 'export function double(x: number) { return x * 2; }\n', 'u.ts': "import { double } from './a';\nexport const r = [10, 20].map(double);\n" });
  ok(blocked(run(d, '@addparam a.ts double (f: number = 2)'), /passed as a callback/), 'addparam optional param + Array.map callback rejected');

  d = mk({ 'a.ts': 'export class Impl { calc(a: number, b: number) { return a - b; } }\n', 'u.ts': "import { Impl } from './a';\ntype R = { calc(a: number, b: number): number };\nfunction run(r: R) { return r.calc(10, 3); }\nexport const r = run(new Impl());\n" });
  ok(blocked(run(d, '@reorderparam a.ts Impl.calc b,a'), /structurally compatible/), 'reorder with structural caller rejected');

  d = mk({ 'a.ts': 'export const x = 1;\n', 'b.ts': "import { x } from './a';\nfunction getX() { return x; }\nexport const y = getX() + 10;\n" });
  ok(blocked(run(d, '@move a.ts x -> b.ts'), /temporal dead zone/), 'move const into file that reads it at load time rejected');

  d = mk({ 'a.ts': "export function where() { return __dirname; }\ndeclare const __dirname: string;\n" });
  ok(blocked(run(d, '@move a.ts where -> sub/b.ts'), /module location/), 'move __dirname user across directories rejected');

  d = mk({ 'a.ts': "(globalThis as any).__p = 'INIT';\nexport function helper() { return 1; }\n", 'u.ts': "import { helper } from './a';\nexport const r = helper();\n" });
  let r = run(d, '@move a.ts helper -> b.ts');
  ok(r.status === 0 && /import '\.\/a'/.test(rd(d, 'u.ts')), 'move keeps side-effect import of origin with init code');

  d = mk({ 'a.ts': "export const x = 1;\nexport function other() { const x = 99; return x; }\n" });
  r = run(d, '@move a.ts x -> b.ts');
  ok(r.status === 0 && !/import/.test(rd(d, 'a.ts')), 'move does not add import for a merely shadowing local');

  d = mk({ 'z_init.ts': "export const tag = 'init';\n(globalThis as any).__p = 'Z';\n", 'a_use.ts': "export const val = 'A';\n", 'entry.ts': "import { tag } from './z_init';\nimport { val } from './a_use';\nexport const r = tag + val;\n" });
  run(d, '@organize entry.ts');
  ok(rd(d, 'entry.ts').indexOf('z_init') < rd(d, 'entry.ts').indexOf('a_use'), 'organize keeps order when an imported module has init side effects');

  d = mk({ 'a.ts': 'export const x = 1;\n', 'c.ts': '// header comment' });
  r = run(d, "@addimport c.ts import { x } from './a'");
  ok(r.status === 0 && /^\/\/ header comment\r?\nimport/.test(rd(d, 'c.ts')), 'addimport does not glue import onto a trailing comment');

  d = mk({ 'a.ts': 'export const factor = 2;\nexport function calc(x: number) { return x; }\n', 'u.ts': "import { calc } from './a';\nconst factor = 999;\nexport const r = calc(10);\n" });
  ok(blocked(run(d, '@addparam a.ts calc (f: number = 1) call:factor'), /shadowed/), 'addparam call:EXPR shadowed at call site rejected');

  // journal dir is self-ignoring
  d = mk({ 'a.ts': 'export const price = 1;\n', 'u.ts': "import { price } from './a';\nexport const r = price;\n" });
  r = run(d, '@rename a.ts price -> cost');
  ok(r.status === 0 && existsSync(join(d, '.tsop', '.gitignore')) && rd(d, '.tsop/.gitignore').trim() === '*', '.tsop/.gitignore created so the journal never shows in git status');

  // still-safe cases keep working
  d = mk({ 'a.ts': 'export function f(x: number) { return x; }\n', 'u.ts': "import { f } from './a';\nexport const r = f(1);\n" });
  ok(run(d, '@addparam a.ts f (k: number = 1) call:2').status === 0, 'plain addparam still applies');
} finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
console.log(fails ? `FAILED ${fails}` : 'ALL OK');
process.exit(fails ? 1 : 0);
