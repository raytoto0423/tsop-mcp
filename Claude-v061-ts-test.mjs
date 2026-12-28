// Claude-v061-ts-test.mjs — regression tests for V6 fixes in the TS engine / protocol / MCP / CLI / daemon.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { executeTransactionOnDisk, verifyReceipt, generateReceipt, computeReceiptHash, evaluatePolicy, clearProjectDiskCache, clearSessionCache } from './Gemini-tsop-engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
function mk(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v061-'));
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), c); }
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

t('verifyReceipt rejects missing/failed compilerCheck and failed policyCheck', (m) => {
  const dir = m({ 'src/a.ts': 'export const x = 1;\n' });
  const tx = executeTransactionOnDisk(dir, '@rename src/a.ts x -> y');
  const rec = generateReceipt(dir, { txId: tx.txId, writeFile: false });
  const base = { ...rec.receipt }; delete base.receiptHash;
  const good = verifyReceipt(dir, { receiptObj: { ...base, receiptHash: computeReceiptHash(base) } });
  assert.equal(good.ok, true);
  for (const mut of [(p) => { p.compilerCheck = { baselineErrors: 0, newTypeErrors: 3, passed: true }; }, (p) => { p.policyCheck = { passed: false }; }, (p) => { delete p.compilerCheck; }]) {
    const p = { ...base }; mut(p);
    assert.equal(verifyReceipt(dir, { receiptObj: { ...p, receiptHash: computeReceiptHash(p) } }).ok, false);
  }
});

t('@move rejects case-variant protected dirs and refuses to overwrite ignored-dir files', (m) => {
  const dir = m({ 'src/a.ts': 'export function f() { return 1; }\n', 'dist/keep.ts': 'export const KEEP = 1;\n' });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  assert.equal(tryX(() => executeTransactionOnDisk(dir, '@move src/a.ts f -> NODE_MODULES/x.ts')).ok, false);
  assert.equal(tryX(() => executeTransactionOnDisk(dir, '@move src/a.ts f -> dist/keep.ts')).ok, false);
  assert.ok(readFileSync(join(dir, 'dist/keep.ts'), 'utf8').includes('KEEP'));
});

t('forbidExplicitAny: catches (any) in class method fragment, ignores comments/strings', (m) => {
  const d1 = m({ '.tsoprc.json': '{"forbidExplicitAny":true}', 'src/a.ts': 'export class S {\n  private m(x: number): number { return x; }\n}\n' });
  assert.equal(executeTransactionOnDisk(d1, '@replace src/a.ts S.m\n<<<\n  private m(x: (any)): (any) { return x; }\n>>>').ok, false);
  const d2 = m({ '.tsoprc.json': '{"forbidExplicitAny":true}', 'src/a.ts': 'export function f(x: number): number { return x; }\n' });
  assert.equal(executeTransactionOnDisk(d2, '@replace src/a.ts f\n<<<\nexport function f(x: number): number {\n  // note: any value\n  const s = "type: any";\n  return x + s.length;\n}\n>>>').ok, true);
});

t('subDir tsconfig path aliases are honored', (m) => {
  const dir = m({
    'packages/app/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } }),
    'packages/app/src/util.ts': 'export function helper() { return 42; }\n',
    'packages/app/src/main.ts': "import { helper } from '@app/util';\nexport const R = helper();\n",
  });
  const r = executeTransactionOnDisk(dir, '@rename src/util.ts helper -> compute', { subDir: 'packages/app' });
  assert.equal(r.ok, true);
  assert.ok(readFileSync(join(dir, 'packages/app/src/main.ts'), 'utf8').includes('compute()'));
});

t('@move: shadowed local is not leaked; barrel destination has no self re-export; namespace import is protected', (m) => {
  const d1 = m({ 'src/a.ts': 'const secret = 100;\nexport function moved() {\n  const secret = 7;\n  return secret * 2;\n}\nexport const keep = secret;\n', 'src/b.ts': 'export const existing = 1;\n' });
  assert.equal(executeTransactionOnDisk(d1, '@move src/a.ts moved -> src/b.ts').ok, true);
  assert.ok(!readFileSync(join(d1, 'src/a.ts'), 'utf8').includes('export const secret'));
  const d2 = m({ 'src/a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n', 'src/index.ts': "export * from './a';\n" });
  assert.equal(executeTransactionOnDisk(d2, '@move src/a.ts foo -> src/index.ts').ok, true);
  assert.ok(!readFileSync(join(d2, 'src/index.ts'), 'utf8').includes("from './index'"));
  const d3 = m({ 'src/a.ts': 'export function foo() { return 1; }\n', 'src/main.ts': "import * as A from './a';\nexport const r = 'foo' in A;\n" });
  assert.equal(tryX(() => executeTransactionOnDisk(d3, '@move src/a.ts foo -> src/b.ts')).ok, false);
  const d4 = m({ 'src/a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n', 'src/main.ts': "import * as A from './a';\nexport const r = A.bar();\n" });
  assert.equal(executeTransactionOnDisk(d4, '@move src/a.ts foo -> src/b.ts').ok, true);
});

t('@move rejects 3-file cycle that would TDZ', (m) => {
  const dir = m({
    'src/a.ts': "import { relay } from './c';\nconst SECRET = 7;\nexport const VAL = SECRET + 1;\nexport const OUT = relay();\n",
    'src/c.ts': "import { VAL } from './a';\nexport function relay() { return VAL * 2; }\n",
    'src/main.ts': "import { OUT } from './a';\nexport function main() { return OUT; }\n",
  });
  assert.equal(tryX(() => executeTransactionOnDisk(dir, '@move src/a.ts VAL -> src/b.ts')).ok, false);
});

t('@rename: computed-key override, static/instance ambiguity rejected; alias import rename allowed', (m) => {
  const d1 = m({ 'src/a.ts': "export class Base { foo() { return 1; } }\nexport class Sub extends Base { ['bar']() { return 999; } }\n" });
  assert.equal(tryX(() => executeTransactionOnDisk(d1, '@rename src/a.ts Base.foo -> bar')).ok, false);
  const d2 = m({ 'src/a.ts': 'export class C {\n  static run() { return 1; }\n  run() { return 2; }\n}\n' });
  assert.equal(tryX(() => executeTransactionOnDisk(d2, '@rename src/a.ts C.run -> go')).ok, false);
  assert.equal(tryX(() => executeTransactionOnDisk(d2, '@replace src/a.ts C.run\n<<<\n  run() { return 9; }\n>>>')).ok, false);
  const d3 = m({ 'src/a.ts': 'export function x() { return 1; }\n', 'src/b.ts': "import { x as localX } from './a';\nconst y = 99;\nexport function main() { return localX() + y; }\n" });
  assert.equal(executeTransactionOnDisk(d3, '@rename src/a.ts x -> y').ok, true);
});

t('@reorderparam rejects ambient declare let; @addparam accepts regex after =>; @replace rejects merged decls', (m) => {
  const d1 = m({ 'src/a.ts': 'declare let gCount: number;\nconst box = { get v() { return 2; } };\nexport function f(a: number, b: number) { return a * 100 + b; }\nexport function main() { return f(gCount, box.v); }\n' });
  assert.equal(tryX(() => executeTransactionOnDisk(d1, '@reorderparam src/a.ts f b,a')).ok, false);
  const d2 = m({ 'src/a.ts': 'export function f(x: number) { return x; }\n' });
  assert.equal(executeTransactionOnDisk(d2, '@addparam src/a.ts f (cb: (s: string) => boolean = (s) => /[)]/.test(s))').ok, true);
  const d3 = m({ 'src/a.ts': 'export type Foo = { x: number };\nexport const Foo: Foo = { x: 1 };\n' });
  assert.equal(tryX(() => executeTransactionOnDisk(d3, '@replace src/a.ts Foo\n<<<\nexport const Foo: Foo = { x: 2 };\n>>>')).ok, false);
});

t('repro suite (TS/protocol/MCP/CLI/daemon ids) fully fixed', () => {
  const ids = 'V6-01,V6-02,V6-03,V6-04,V6-06,V6-08,V6-09,V6-10,V6-11,V6-12,V6-13,V6-14,V6-15,V6-16,V6-17,V6-18,V6-37,V6-38,V6-39,V6-40,V6-41,V6-42';
  const r = spawnSync(process.execPath, [join(HERE, 'Claude-repros-v6.mjs')], { encoding: 'utf8', env: { ...process.env, ONLY: ids }, timeout: 240000 });
  assert.equal(r.status, 0, (r.stdout || '').split('\n').filter((l) => l.startsWith('[REPRO]')).join('\n'));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
