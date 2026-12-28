// Claude-v062-ts-test.mjs — regression tests for V7 TS-engine fixes (V7-01, 02, 08..18).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { executeTransactionOnDisk, clearProjectDiskCache, clearSessionCache } from './Gemini-tsop-engine.mjs';

let pass = 0, fail = 0;
const CFG = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true } });
function mk(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v062-'));
  for (const [rel, c] of Object.entries({ 'tsconfig.json': CFG, ...files })) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), c); }
  return dir;
}
function t(name, fn) {
  const dirs = [];
  const m = (f) => { const d = mk(f); dirs.push(d); return d; };
  try { fn(m); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
  finally { for (const d of dirs) { clearProjectDiskCache(d); clearSessionCache(d); rmSync(d, { recursive: true, force: true }); } }
}
const tryX = (fn) => { try { return fn(); } catch (e) { return { ok: false, error: e.message }; } };
const rd = (d, r) => readFileSync(join(d, r), 'utf8');

t('V7-01 forbidExplicitAny catches a lone multi-line `any` tuple element', (m) => {
  const d = m({ '.tsoprc.json': '{"forbidExplicitAny":true}', 'src/a.ts': 'export type Box = [\n  number\n];\n' });
  assert.equal(executeTransactionOnDisk(d, '@replace src/a.ts Box\n<<<\nexport type Box = [\n  any\n];\n>>>').ok, false);
});
t('V7-02 forbidTsIgnore ignores strings but still blocks real comments', (m) => {
  const d = m({ '.tsoprc.json': '{"forbidTsIgnore":true}', 'src/a.ts': 'export function msg(): string { return "ok"; }\n' });
  assert.equal(executeTransactionOnDisk(d, '@replace src/a.ts msg\n<<<\nexport function msg(): string { return "do not use @ts-ignore"; }\n>>>').ok, true);
  assert.equal(executeTransactionOnDisk(d, '@replace src/a.ts msg\n<<<\n// @ts-ignore\nexport function msg(): string { return "x"; }\n>>>').ok, false);
});
t('V7-08 @move into dest that already declares the helper the moved code imports from it', (m) => {
  const d = m({ 'src/b.ts': 'export function helper(x: number): number { return x * 2; }\n', 'src/a.ts': 'import { helper } from "./b";\nexport function calc(x: number): number { return helper(x) + 1; }\n' });
  const r = executeTransactionOnDisk(d, '@move src/a.ts calc -> src/b.ts');
  assert.equal(r.ok, true);
  assert.ok(rd(d, 'src/b.ts').includes('function calc'));
});
t('V7-09 @move rejects same alias bound to a different imported name in dest', (m) => {
  const d = m({
    'src/lib.ts': 'export const A = 100;\nexport const B = 999;\n',
    'src/a.ts': 'import { A as val } from "./lib";\nexport function getVal(): number { return val; }\n',
    'src/b.ts': 'import { B as val } from "./lib";\nexport function getOther(): number { return val; }\n',
  });
  const r = tryX(() => executeTransactionOnDisk(d, '@move src/a.ts getVal -> src/b.ts'));
  assert.equal(r.ok, false);
  assert.ok(rd(d, 'src/a.ts').includes('function getVal'));
});
t('V7-10 @move rejects new load-time cycle when dest already imports source', (m) => {
  const d = m({
    'src/a.ts': 'export const BASE = 10;\nexport function f(): number { return 5; }\nexport const A_VAL = f() + BASE;\n',
    'src/b.ts': 'import { BASE } from "./a";\nexport const B_VAL = BASE * 2;\n',
  });
  assert.equal(tryX(() => executeTransactionOnDisk(d, '@move src/a.ts f -> src/b.ts')).ok, false);
  // lazy (function-only) use on both sides stays allowed
  const d2 = m({
    'src/a.ts': 'export const BASE = 10;\nexport function f(): number { return 5; }\nexport function g(): number { return f() + BASE; }\n',
    'src/b.ts': 'import { BASE } from "./a";\nexport function h(): number { return BASE * 2; }\n',
  });
  assert.equal(executeTransactionOnDisk(d2, '@move src/a.ts f -> src/b.ts').ok, true);
});
t('V7-11 @move rejects case-only destination collision in one batch', (m) => {
  const d = m({ 'src/a.ts': 'export function f1(): number { return 1; }\nexport function f2(): number { return 2; }\n' });
  assert.equal(tryX(() => executeTransactionOnDisk(d, '@move src/a.ts f1 -> src/dest.ts\n@move src/a.ts f2 -> src/Dest.ts')).ok, false);
  assert.ok(rd(d, 'src/a.ts').includes('f1'));
});
t('V7-12 @rename of #private field keeps the #', (m) => {
  const d = m({ 'src/a.ts': 'export class Box { #secret = 42; get(): number { return this.#secret; } }\n' });
  assert.equal(executeTransactionOnDisk(d, '@rename src/a.ts Box.#secret -> hidden').ok, true);
  const out = rd(d, 'src/a.ts');
  assert.ok(out.includes('#hidden') && !out.includes('this.hidden') && !out.includes('#secret'));
});
t('V7-13 @reorderparam treats `(x as any) = ...` as a write', (m) => {
  const d = m({
    'src/a.ts': 'export function sub(a: number, b: number): number { return a - b; }\n',
    'src/main.ts': 'import { sub } from "./a";\nlet x = 1;\nfunction bump(): number { (x as any) = 50; return 10; }\nconsole.log(sub(x, bump()));\n',
  });
  assert.equal(tryX(() => executeTransactionOnDisk(d, '@reorderparam src/a.ts sub b, a')).ok, false);
});
t('V7-14 @addparam on overload with fewer params than implementation is rejected; matching arity works', (m) => {
  const d = m({
    'src/a.ts': 'export function parse(a: string): number;\nexport function parse(a: string, radix: number): number;\nexport function parse(a: string, radix = 10): number { return parseInt(a, radix); }\n',
    'src/main.ts': 'import { parse } from "./a";\nconsole.log(parse("42"), parse("ff", 16));\n',
  });
  assert.equal(tryX(() => executeTransactionOnDisk(d, '@addparam src/a.ts parse (strict: boolean = false) call:true')).ok, false);
  const d2 = m({
    'src/a.ts': 'export function p(a: string): number;\nexport function p(a: number): number;\nexport function p(a: string | number): number { return Number(a); }\n',
    'src/main.ts': 'import { p } from "./a";\nconsole.log(p("1"), p(2));\n',
  });
  const r = executeTransactionOnDisk(d2, '@addparam src/a.ts p (strict: boolean = false) call:true');
  assert.equal(r.ok, true);
  assert.ok(rd(d2, 'src/main.ts').includes('p("1", true)') && rd(d2, 'src/main.ts').includes('p(2, true)'));
});
t('V7-15 @dropparam of a rest parameter removes every consumed argument', (m) => {
  const d = m({ 'src/a.ts': 'export function f(a: number, ...unused: number[]): number { return a; }\nexport const r = f(1, 2, 3, 4);\n' });
  const r = executeTransactionOnDisk(d, '@dropparam src/a.ts f unused');
  assert.equal(r.ok, true);
  assert.ok(rd(d, 'src/a.ts').includes('f(1)') && !rd(d, 'src/a.ts').includes('...unused'));
  const d2 = m({ 'src/a.ts': 'export function g(...u: number[]): number { return 1; }\nexport const r = g(1, 2);\n' });
  assert.equal(executeTransactionOnDisk(d2, '@dropparam src/a.ts g u').ok, true);
  assert.ok(rd(d2, 'src/a.ts').includes('g()'));
});
t('V7-16 @move exports every overload signature of a local helper', (m) => {
  const d = m({ 'src/a.ts': 'function fmt(x: string): string;\nfunction fmt(x: number): string;\nfunction fmt(x: string | number): string { return String(x); }\nexport function greet(n: number): string { return fmt(n); }\n' });
  assert.equal(executeTransactionOnDisk(d, '@move src/a.ts greet -> src/b.ts').ok, true);
  assert.equal((rd(d, 'src/a.ts').match(/export function fmt/g) || []).length, 3);
});
t('V7-17 @replace rejects op lines between header and <<<', (m) => {
  const d = m({ 'src/a.ts': 'export function foo(): number { return 1; }\nexport function bar(): number { return 2; }\n' });
  assert.equal(tryX(() => executeTransactionOnDisk(d, '@replace src/a.ts foo\n@rename src/a.ts bar -> baz\n<<<\nexport function foo(): number { return 10; }\n>>>')).ok, false);
  assert.ok(rd(d, 'src/a.ts').includes('return 1;'));
});
t('V7-18 @replace supports Interface.member and Enum.member', (m) => {
  const d = m({ 'src/a.ts': 'export interface User { id: number; name: string; }\nexport enum Status { Active = 1, Off = 0 }\n' });
  assert.equal(executeTransactionOnDisk(d, '@replace src/a.ts User.id\n<<<\nid: string;\n>>>').ok, true);
  assert.equal(executeTransactionOnDisk(d, '@replace src/a.ts Status.Active\n<<<\nActive = 2\n>>>').ok, true);
  const out = rd(d, 'src/a.ts');
  assert.ok(out.includes('id: string;') && out.includes('Active = 2') && out.includes('name: string') && out.includes('Off = 0'));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
