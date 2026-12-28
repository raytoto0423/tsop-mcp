// Claude-v063-ts-test.mjs — regression tests for V7 TS-engine fixes (V8-01, 02, 07..20, 49, 50).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { applyTsOpsInMemory, executeTransactionOnDisk, clearProjectDiskCache, clearSessionCache } from './Gemini-tsop-engine.mjs';

let pass = 0, fail = 0;
const CFG = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true } });
function mk(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v063-'));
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


const ex = (...a) => tryX(() => executeTransactionOnDisk(...a));
const MCP = join(dirname(fileURLToPath(import.meta.url)), 'Gemini-tsop-mcp.mjs');
function mcp(name, args) {
  const inp = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }].map((x) => JSON.stringify(x)).join('\n') + '\n';
  const r = spawnSync(process.execPath, [MCP], { input: inp, encoding: 'utf8', timeout: 20000 });
  const msg = r.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.id === 2);
  return msg?.result?.content?.[0]?.text ? JSON.parse(msg.result.content[0].text) : null;
}
const mem = (files, ops, o) => applyTsOpsInMemory(files, ops, o).afterFiles;

t('V8-01 unclosed template in file A does not hide file B violations', (m) => {
  const d = m({ '.tsoprc.json': '{"forbidTsIgnore":true,"forbidExplicitAny":true}', 'a.ts': 'export function makeMsg() {\n  return `line1\nline2`;\n}\n', 'b.ts': 'export function calc(x: number) {\n  return x + 1;\n}\n' });
  const ops = '@replace a.ts makeMsg\n<<<\nexport function makeMsg() {\n  return `changed1\nline2`;\n}\n>>>\n@replace b.ts calc\n<<<\nexport function calc(x: any) {\n  // @ts-ignore\n  return x + 1;\n}\n>>>';
  assert.equal(ex(d, ops, { dryRun: true }).ok, false);
  // non-regression: the same template edit alone is fine
  assert.equal(ex(d, ops.split('@replace b.ts')[0], { dryRun: true }).ok, true);
});
t('V8-02 @ts-ignore added inside an existing block comment is blocked; plain comment text is fine', (m) => {
  const d = m({ '.tsoprc.json': '{"forbidTsIgnore":true}', 'a.ts': 'export function f() {\n  /*\n   * note\n   */\n  return 1;\n}\n' });
  assert.equal(ex(d, '@replace a.ts f\n<<<\nexport function f() {\n  /*\n   * @ts-ignore\n   * note\n   */\n  return 1;\n}\n>>>', { dryRun: true }).ok, false);
  assert.equal(ex(d, '@replace a.ts f\n<<<\nexport function f() {\n  /*\n   * other note\n   * note\n   */\n  return 1;\n}\n>>>', { dryRun: true }).ok, true);
});
t('V8-07 @addparam default with `{}` inside a template substitution', () => {
  const f = mem({ 'a.ts': 'export function greet(name: string) { return name; }\nexport const r = greet("hi");\n' }, '@addparam a.ts greet (tag: string = `${({ a: 1 }).a}`) call:"ok"');
  assert.ok(f['a.ts'].includes('tag: string = `${({ a: 1 }).a}`') && f['a.ts'].includes('greet("hi", "ok")'));
});
t('V8-08 @addparam paramDecl with `)` in a block comment', () => {
  const f = mem({ 'a.ts': 'export function f(a: number) { return a; }\nexport const r = f(1);\n' }, '@addparam a.ts f (b: number /* ) */ = 2) call:3');
  assert.ok(f['a.ts'].includes('/* ) */ = 2') && f['a.ts'].includes('f(1, 3)'));
});
t('V8-09 @addparam on ES private method C.#helper', () => {
  const f = mem({ 'a.ts': 'export class C { #helper(x: number) { return x; } run() { return this.#helper(1); } }\n' }, '@addparam a.ts C.#helper (y: number) call:2');
  assert.ok(f['a.ts'].includes('this.#helper(1, 2)'));
});
t('V8-10 trailing // comment on @reorderparam and @replace headers', () => {
  const f = mem({ 'a.ts': 'export function sub(a: number, b: number) { return a - b; }\nexport function foo() { return 1; }\nexport const r = sub(1, 2);\n' }, '@reorderparam a.ts sub b,a // swap\n@replace a.ts foo // update\n<<<\nexport function foo() { return 2; }\n>>>');
  assert.ok(f['a.ts'].includes('sub(b: number, a: number)') && f['a.ts'].includes('sub(2, 1)') && f['a.ts'].includes('return 2;'));
});
t('V8-11 member rename is not blocked by an unrelated lexical variable of the same name', () => {
  const f = mem({ 'a.ts': 'export const bar = 100;\nexport class C { foo() { return 1; } }\nexport function run(c: C) { return c.foo() + bar; }\n' }, '@rename a.ts C.foo -> bar');
  assert.ok(f['a.ts'].includes('c.bar() + bar') && f['a.ts'].includes('bar() { return 1; }'));
  // non-regression: a top-level rename onto an existing top-level name is still refused
  assert.throws(() => mem({ 'a.ts': 'export const bar = 1;\nexport const foo = 2;\n' }, '@rename a.ts foo -> bar'));
});
t('V8-12/13/14 member rename onto a sibling member is refused (get/set, interface, #private)', (m) => {
  const d1 = m({ 'a.ts': 'export class Box { _a = 1; _b = 2; get foo() { return this._a; } set bar(v: number) { this._b = v; } }\n' });
  assert.equal(ex(d1, '@rename a.ts Box.foo -> bar', { dryRun: true }).ok, false);
  const d2 = m({ 'a.ts': 'export interface I { foo(x: number): number; bar(x: string): string; }\n' });
  assert.equal(ex(d2, '@rename a.ts I.foo -> bar', { dryRun: true }).ok, false);
  const d3 = m({ 'a.ts': 'export class C { #a = 1; #b = 2; get() { return this.#a + this.#b; } }\n' });
  assert.equal(ex(d3, '@rename a.ts C.#a -> b', { dryRun: true, strictCheck: false }).ok, false);
  // non-regression: static vs instance with the same name is legal; plain rename works
  const f = mem({ 'a.ts': 'export class S { static bar() { return 1; } foo() { return 2; } }\n' }, '@rename a.ts S.foo -> bar');
  assert.ok(f['a.ts'].includes('static bar()') && f['a.ts'].includes(' bar() { return 2; }'));
  assert.ok(mem({ 'a.ts': 'export class C { #a = 1; get() { return this.#a; } }\n' }, '@rename a.ts C.#a -> z')['a.ts'].includes('#z'));
});
t('V8-15 reserved words are rejected as top-level rename targets; member names still allowed', () => {
  assert.throws(() => mem({ 'a.ts': 'export function foo() { return 1; }\n' }, '@rename a.ts foo -> return'), /reserved|Invalid/);
  assert.ok(mem({ 'a.ts': 'export function foo() { return 1; }\n' }, '@rename a.ts foo -> bar')['a.ts'].includes('function bar'));
  assert.ok(mem({ 'a.ts': 'export class C { foo() { return 1; } }\n' }, '@rename a.ts C.foo -> delete')['a.ts'].includes('delete()'));
});
t('V8-16 @dropparam on unparenthesized arrow keeps valid syntax', (m) => {
  const d = m({ 'a.ts': 'export const f = x => 42;\nexport const y = f(1);\n' });
  const r = ex(d, '@dropparam a.ts f x', { strictCheck: false });
  assert.equal(r.ok, true);
  assert.ok(rd(d, 'a.ts').includes('f = () => 42') && rd(d, 'a.ts').includes('f()'));
  // non-regression: parenthesized single param
  assert.ok(mem({ 'a.ts': 'export const g = (x: number) => 42;\nexport const z = g(1);\n' }, '@dropparam a.ts g x')['a.ts'].includes('g = () => 42'));
});
t('V8-17 @dropparam refuses a default whose computed key runs a getter', () => {
  assert.throws(() => mem({ 'a.ts': 'const obj = { get g() { return "k"; } };\nexport function f(a: number, b: any = { [obj.g]() {} }) { return a; }\nf(1);\n' }, '@dropparam a.ts f b'), /side effects|user code/);
  assert.ok(!mem({ 'a.ts': 'export function f(a: number, b: number = 5) { return a; }\nf(1);\n' }, '@dropparam a.ts f b')['a.ts'].includes('b:'));
});
t('V8-18 @addparam refuses to append after a rest parameter', () => {
  assert.throws(() => mem({ 'a.ts': 'export function f(a: number, ...rest: number[]) { return a + rest.length; }\n' }, '@addparam a.ts f (b: number) call:1'), /rest parameter/);
  assert.ok(mem({ 'a.ts': 'export function f(a: number) { return a; }\nf(1);\n' }, '@addparam a.ts f (b: number) call:2')['a.ts'].includes('f(1, 2)'));
});
t('V8-19 @move refuses when a dynamic import() consumer loads the source module', (m) => {
  const d = m({ 'a.ts': 'export function foo() { return 42; }\nexport const other = 1;\n', 'b.ts': 'export const y = 2;\n', 'main.ts': 'async function run() { const m: any = await import("./a"); console.log(m.foo()); }\nrun();\n' });
  const r = ex(d, '@move a.ts foo -> b.ts', { dryRun: true });
  assert.equal(r.ok, false);
  assert.ok(/dynamic import/.test(JSON.stringify(r)));
  // non-regression: no dynamic import of the source => move works
  const d2 = m({ 'a.ts': 'export function foo() { return 42; }\n', 'b.ts': 'export const y = 2;\n', 'main.ts': 'import { foo } from "./a";\nexport const v = foo();\n' });
  assert.equal(ex(d2, '@move a.ts foo -> b.ts', { dryRun: true }).ok, true);
});
t('V8-20 @move rejects absolute destinations', (m) => {
  const d = m({ 'a.ts': 'export const x = 1;\n' });
  assert.equal(ex(d, '@move a.ts x -> /abs_escape.ts', { dryRun: true }).ok, false);
  assert.equal(ex(d, '@move a.ts x -> C:/evil.ts', { dryRun: true }).ok, false);
  assert.equal(ex(d, '@move a.ts x -> sub/ok.ts', { dryRun: true }).ok, true);
});
t('V8-49 tsop_signature accepts `)` inside a block comment in paramDecl', (m) => {
  const d = m({ 'a.ts': 'export function f(a: number) { return a; }\nexport const r = f(1);\n' });
  assert.equal(mcp('tsop_signature', { projectDir: d, file: 'a.ts', funcName: 'f', action: 'add', paramDecl: 'b: number /* ) */ = 2', callArg: '3', dryRun: true })?.ok, true);
  // non-regression: unbalanced still rejected
  assert.notEqual(mcp('tsop_signature', { projectDir: d, file: 'a.ts', funcName: 'f', action: 'add', paramDecl: 'b: number = (2', dryRun: true })?.ok, true);
});
t('V8-50 tsop_signature treats whitespace-only callArg as omitted', (m) => {
  const d = m({ 'a.ts': 'export function f(a: number) { return a; }\n' });
  assert.equal(mcp('tsop_signature', { projectDir: d, file: 'a.ts', funcName: 'f', action: 'add', paramDecl: 'b: number = 1', callArg: '   ', dryRun: true })?.ok, true);
});

t('V8-51 @reorderparam keeps destructured parameter whole (top-level comma split)', () => {
  const r = applyTsOpsInMemory({ 'a.ts': 'export function f({ x, y }: { x: number; y: number }, z: number): number { return x + y + z; }\n', 'main.ts': "import { f } from './a';\nexport const r = f({ x: 1, y: 2 }, 3);\n" }, '@reorderparam a.ts f z, { x, y }');
  assert.ok(r.afterFiles['a.ts'].includes('f(z: number, { x, y }'));
  assert.ok(r.afterFiles['main.ts'].includes('f(3, { x: 1, y: 2 })'));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
