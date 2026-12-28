// Regression tests for V5-01..V5-16 (TS-Op engine, policy, receipts, trust store).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePolicy, globMatch, applyTsOpsInMemory, executeTransactionOnDisk, listTrustedKeys, clearProjectDiskCache, clearSessionCache } from './Gemini-tsop-engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '\n    ', e.message); } };
const throws = (fn, re) => assert.throws(fn, re);

// 1. Every V5 repro must now be FIXED (child process, exit code 0).
t('V5-01..35 minimal repros: 0 reproduced', () => {
  const r = spawnSync(process.execPath, [join(here, 'Claude-repros-v5.mjs')], { encoding: 'utf8', timeout: 600000 });
  assert.equal(r.status, 0, (r.stdout || '').split('\n').filter((l) => l.startsWith('[REPRO]')).join('\n') || r.stderr);
});

// Positive controls: legitimate behaviour is preserved.
t('policy: plain code without any is allowed; any in comment/string-free code is blocked', () => {
  const p = { forbidExplicitAny: true };
  assert.equal(evaluatePolicy(p, { diff: '+const x: number = 1;\n+// company\n' }, ['a.ts']).ok, true);
  assert.equal(evaluatePolicy(p, { diff: '+const x: /* c */ any = 1;\n' }, ['a.ts']).ok, false);
  assert.equal(evaluatePolicy(p, { diff: '+const x:\n+  any = 1;\n' }, ['a.ts']).ok, false);
});
t('globMatch: "./" prefix and "./**" match', () => {
  assert.equal(globMatch('./src/auth.ts', 'src/auth.ts'), true);
  assert.equal(globMatch('./secrets/**', 'secrets/a/b.ts'), true);
  assert.equal(globMatch('./src/auth.ts', 'src/other.ts'), false);
});
t('@move into a normal new .ts file still works', () => {
  const r = applyTsOpsInMemory({ 'a.ts': 'export function foo() { return 1; }\n', 'u.ts': 'import { foo } from "./a";\nexport const v = foo();\n' }, '@move a.ts foo -> lib/b.ts');
  assert.ok(r.afterFiles['lib/b.ts'].includes('export function foo'));
});
t('@move rejects non-.ts / .git / .tsop / node_modules destinations', () => {
  const f = { 'a.ts': 'export function foo() { return 1; }\n' };
  for (const d of ['.git/hooks/pre-commit', '.git/hooks/x.ts', '.tsop/x.ts', 'node_modules/p/x.ts', 'notes.txt', 'types.d.ts']) {
    throws(() => applyTsOpsInMemory(f, `@move a.ts foo -> ${d}`), /@move destination/);
  }
});
t('@move: free global vs inner shadow is scope-aware (param shadow is not a conflict)', () => {
  const f = { 'a.ts': 'export function moved(x: number) { const parseInt2 = (parseInt: number) => parseInt + 1; return parseInt2(x); }\n', 'b.ts': 'export function parseInt(s: string) { return 1; }\n' };
  const r = applyTsOpsInMemory(f, '@move a.ts moved -> b.ts');
  assert.ok(r.afterFiles['b.ts'].includes('export function moved'));
});
t('@move: namespace re-export barrel and aliased dest import are rejected', () => {
  throws(() => applyTsOpsInMemory({ 'a.ts': 'export function foo() { return 1; }\n', 'barrel.ts': 'export * as api from "./a";\n' }, '@move a.ts foo -> b.ts'), /namespace/);
  throws(() => applyTsOpsInMemory({ 'a.ts': 'export function foo() { return 1; }\n', 'b.ts': 'import { foo as status } from "./a";\nexport const x = status;\n' }, '@move a.ts foo -> b.ts'), /alias/);
});
t('@move merged type+const keeps value import in origin', () => {
  const r = applyTsOpsInMemory({ 'a.ts': 'export type User = { name: string };\nexport const User = { create(name: string): User { return { name }; } };\nexport const demo = User.create("bob");\n' }, '@move a.ts User -> c.ts');
  assert.ok(!r.afterFiles['a.ts'].includes('import type'));
});
t('@replace C.constructor replaces the implementation of an overloaded constructor', () => {
  const r = applyTsOpsInMemory({ 'a.ts': 'export class C {\n  v: number;\n  constructor(x: number);\n  constructor(x: string);\n  constructor(x: number | string) { this.v = Number(x); }\n}\n' }, '@replace a.ts C.constructor\n<<<\nconstructor(x: number | string) { this.v = Number(x) * 2; }\n>>>');
  const a = r.afterFiles['a.ts'];
  assert.ok(a.includes('constructor(x: number);') && a.includes('constructor(x: string);') && a.includes('* 2'));
});
t('@reorderparam on class with both static and instance same-named method is rejected', () => {
  throws(() => applyTsOpsInMemory({ 'a.ts': 'export class B { static c(a: number, b: number) { return a; } c(a: number, b: number) { return b; } }\n' }, '@reorderparam a.ts B.c b,a'), /ambiguous/);
});
t('malformed trusted-keys.json fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v060-'));
  try {
    mkdirSync(join(dir, '.tsop'), { recursive: true });
    writeFileSync(join(dir, '.tsop', 'trusted-keys.json'), '{ nope', 'utf8');
    assert.throws(() => listTrustedKeys(dir), /Trust store/);
  } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\nv060-ts: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
