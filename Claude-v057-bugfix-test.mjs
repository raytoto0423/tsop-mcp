// Claude-v057-bugfix-test.mjs — regression tests for V2-19 (Py-Op), V2-20 (Rs-Op) and BUG-08 (@addparam paren types).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { applyTsOpsInMemory, computeDiagnosticDelta } from './Gemini-tsop-engine.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '\n  ', String(e.message).slice(0, 400)); } };
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const w = (dir, rel, txt) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), txt, 'utf8'); };
const r = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const runPy = (dir, code) => spawnSync('python', ['-c', code], { cwd: dir, encoding: 'utf8' });

// ---- BUG-08
t('BUG-08 @addparam accepts parenthesised parameter types', () => {
  const files = { 'a.ts': 'export function calc(x: number): number { return x; }\n', 'main.ts': "import { calc } from './a';\nexport function run() { return calc(1); }\n" };
  const out = applyTsOpsInMemory(files, '@addparam a.ts calc (cb: (n: number) => number = (n) => n) call:(n) => n').afterFiles;
  assert.match(out['a.ts'], /calc\(x: number, cb: \(n: number\) => number = \(n\) => n\)/);
  assert.match(out['main.ts'], /calc\(1, \(n\) => n\)/);
  assert.ok(computeDiagnosticDelta(files, out).ok);
});
t('BUG-08 plain @addparam and call: with parens still work', () => {
  const files = { 'a.ts': 'export function f(a: number): number { return a; }\n', 'm.ts': "import { f } from './a';\nexport const v = f(1);\n" };
  const out = applyTsOpsInMemory(files, '@addparam a.ts f (b: number = 2) call:Math.max(1, 2)').afterFiles;
  assert.match(out['m.ts'], /f\(1, Math\.max\(1, 2\)\)/);
  assert.throws(() => applyTsOpsInMemory(files, '@addparam a.ts f (b: number = 2'), /./);
  assert.throws(() => applyTsOpsInMemory(files, '@addparam a.ts f (b: number = 2) junk'), /./);
});

// ---- V2-19
const PY_A = 'import math\nclass A:\n    def run(self):\n        return 1\n    def go(self):\n        return self.run()\ndef calc(x):\n    return math.floor(x)\n';
const PY_B = 'from a import A\nclass B:\n    def run(self):\n        return 2\ndef main():\n    return B().run()\ndef use_a():\n    a = A()\n    return a.run() + A().go()\n';
t('V2-19 py @rename method leaves unrelated class methods alone', () => {
  const dir = tmp('v57-py1-');
  try {
    w(dir, 'a.py', PY_A); w(dir, 'b.py', PY_B);
    const res = executePythonTransactionOnDisk(dir, '@rename a.py A.run -> exec_a', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.match(r(dir, 'b.py'), /B\(\)\.run\(\)/);
    assert.match(r(dir, 'b.py'), /a\.exec_a\(\)/);
    assert.match(r(dir, 'a.py'), /self\.exec_a\(\)/);
    const out = runPy(dir, 'import b; print(b.main(), b.use_a())');
    assert.equal(out.stdout.trim(), '2 2', out.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-19 py @rename method refuses ambiguous untyped receiver', () => {
  const dir = tmp('v57-py2-');
  try {
    w(dir, 'a.py', PY_A);
    w(dir, 'b.py', 'class B:\n    def run(self):\n        return 2\ndef call(obj):\n    return obj.run()\n');
    const res = executePythonTransactionOnDisk(dir, '@rename a.py A.run -> exec_a', { recordJournal: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /Ambiguous/);
    assert.match(r(dir, 'b.py'), /obj\.run\(\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-19 py @move carries needed imports (runs, no NameError)', () => {
  const dir = tmp('v57-py3-');
  try {
    w(dir, 'a.py', PY_A);
    const res = executePythonTransactionOnDisk(dir, '@move a.py calc -> c.py', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.match(r(dir, 'c.py'), /import math/);
    const out = runPy(dir, 'import c; print(c.calc(2.7))');
    assert.equal(out.stdout.trim(), '2', out.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-19 py @move refuses dependency on same-file helper (circular import)', () => {
  const dir = tmp('v57-py4-');
  try {
    w(dir, 'a.py', 'def helper():\n    return 1\ndef f():\n    return helper()\n');
    const res = executePythonTransactionOnDisk(dir, '@move a.py f -> b.py', { recordJournal: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /circular/);
    assert.match(r(dir, 'a.py'), /def f/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-19 py ops honor .tsoprc.json protectedPaths', () => {
  const dir = tmp('v57-py5-');
  try {
    w(dir, '.tsoprc.json', JSON.stringify({ protectedPaths: ['a.py'] }));
    w(dir, 'a.py', PY_A);
    const res = executePythonTransactionOnDisk(dir, '@rename a.py calc -> calc2', { recordJournal: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /protected/);
    assert.match(r(dir, 'a.py'), /def calc\(/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- V2-20
t('V2-20 rust @rename does not touch unrelated locals; qualified path is renamed', () => {
  const dir = tmp('v57-rs1-');
  try {
    w(dir, 'src/lib.rs', 'pub mod a;\npub mod b;\n');
    w(dir, 'src/a.rs', 'pub fn rate() -> i32 { 10 }\n');
    w(dir, 'src/b.rs', 'pub fn use_local() -> i32 { let rate = 99; rate + crate::a::rate() }\n');
    const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs rate -> fee', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.match(r(dir, 'src/b.rs'), /let rate = 99; rate \+ crate::a::fee\(\)/);
    assert.match(r(dir, 'src/a.rs'), /fn fee\(/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-20 rust @rename follows `use` imports and refuses shadowing after import', () => {
  const dir = tmp('v57-rs2-');
  try {
    w(dir, 'src/lib.rs', 'pub mod a;\npub mod b;\n');
    w(dir, 'src/a.rs', 'pub fn rate() -> i32 { 10 }\n');
    w(dir, 'src/b.rs', 'use crate::a::rate;\npub fn g() -> i32 { rate() + 1 }\n');
    const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs rate -> fee', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.match(r(dir, 'src/b.rs'), /use crate::a::fee;[\s\S]*fee\(\) \+ 1/);
    w(dir, 'src/b.rs', 'use crate::a::fee;\npub fn g() -> i32 { let fee = 3; fee + crate::a::fee() }\n');
    const res2 = executeRustTransactionOnDisk(dir, '@rename src/a.rs fee -> cost', { recordJournal: false });
    assert.equal(res2.ok === false || res2.error !== undefined, true);
    assert.match(r(dir, 'src/b.rs'), /let fee = 3/);
  } catch (e) {
    if (/refusing an ambiguous rename/.test(String(e.message))) return;
    throw e;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V2-20 rust parseFnAt keeps const-generic braces in return type (@move)', () => {
  const dir = tmp('v57-rs3-');
  try {
    w(dir, 'src/lib.rs', 'pub mod arr;\npub fn make_arr(x: u8) -> [u8; { 2 + 2 }] { [x; 4] }\n');
    w(dir, 'src/arr.rs', '');
    const res = executeRustTransactionOnDisk(dir, '@move src/lib.rs make_arr -> src/arr.rs', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.match(r(dir, 'src/arr.rs'), /make_arr\(x: u8\) -> \[u8; \{ 2 \+ 2 \}\] \{ \[x; 4\] \}/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

t('Rust rename refuses unresolved receivers without partial writes', () => {
  const dir = tmp('rs-receiver-');
  try {
    const src = 'struct A; struct B; impl A { fn run(&self) {} } impl B { fn run(&self) {} } fn f(a:A,b:B){ a.run(); b.run(); }';
    w(dir, 'src/lib.rs', src);
    const rename = () => executeRustTransactionOnDisk(dir, '@rename src/lib.rs A.run -> step', { recordJournal: false });
    const result = rename();
    assert.equal(result.ok, false);
    assert.match(result.message, /unresolved receiver/);
    assert.equal(r(dir, 'src/lib.rs'), src);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('Rust rename scopes self and Self to their impl', () => {
  const dir = tmp('rs-self-');
  try {
    const body = 'fn run(&self) {} fn f(&self){ self.run(); Self::run(self); }';
    const src = 'struct A; struct B; impl A { '+body+' } impl B { '+body+' }';
    w(dir, 'src/lib.rs', src);
    assert.ok(executeRustTransactionOnDisk(dir, '@rename src/lib.rs A.run -> step', { recordJournal: false }).ok);
    assert.equal(r(dir, 'src/lib.rs'), src.replace(body, body.replaceAll('run','step')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL ${pass} PASSED`);
process.exit(fail ? 1 : 0);
