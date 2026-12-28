// v0.6.1 Py-Op regression tests (V6-05 py half, V6-19..V6-28) — real python execution
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const py = (cwd, code) => { const r = spawnSync('python', ['-B', '-c', code], { cwd, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } }); return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
function t(name, files, fn) {
  const d = mkdtempSync(join(tmpdir(), 'v061py-'));
  for (const [k, v] of Object.entries(files)) { const f = join(d, k); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, v); }
  try { fn(d, (ops) => executePythonTransactionOnDisk(d, ops), (f) => readFileSync(join(d, f), 'utf8')); pass++; console.log('  ok  ', name); }
  catch (e) { fail++; console.log('  FAIL', name, String(e.message).split('\n')[0]); }
  finally { rmSync(d, { recursive: true, force: true }); }
}

t('V6-19 rename leaves class-body attribute alone', { 'a.py': 'def foo():\n    return 10\nclass C:\n    foo = 99\n    val = foo + 1\n    def m(self):\n        return foo()\n' }, (d, run) => {
  const r = run('@rename a.py foo -> bar'); assert.equal(r.ok, true);
  assert.equal(py(d, 'import a; print(a.C.foo, a.C.val, a.C().m())').out, '99 100 10');
});
t('V6-20 rename rejects descendant/ancestor collision', { 'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def go(self): return 999\n' }, (d, run) => {
  assert.equal(run('@rename a.py Base.run -> go').ok, false);
  assert.ok(readFileSync(join(d, 'a.py'), 'utf8').includes('def run'));
});
t('V6-20b rename rejects ancestor collision', { 'a.py': 'class Base:\n    def bar(self): return 1\nclass Sub(Base):\n    def foo(self): return 999\n' }, (d, run) => {
  assert.equal(run('@rename a.py Sub.foo -> bar').ok, false);
});
t('V6-21 rename rejects class attribute collision', { 'a.py': 'class A:\n    go = 42\n    def run(self): return self.go + 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py A.run -> go').ok, false);
});
t('V6-22 rename ignores super() of unrelated stdlib base', { 'a.py': 'import collections\nclass A:\n    def most_common(self): return 1\nclass CounterSub(collections.Counter):\n    def top(self): return super().most_common(1)\n' }, (d, run) => {
  assert.equal(run('@rename a.py A.most_common -> top_items').ok, true);
  assert.equal(py(d, 'import a; print(a.CounterSub("aab").top())').status, 0);
});
t('V6-22b rename follows super() in a real subclass', { 'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def other(self): return super().run()\n' }, (d, run) => {
  assert.equal(run('@rename a.py Base.run -> go').ok, true);
  assert.equal(py(d, 'import a; print(a.Sub().other())').out, '1');
});
t('V6-23 addparam on @staticmethod keeps arg positions', { 'a.py': 'class Math:\n    @staticmethod\n    def calc(a, b=10): return a * 100 + b\ndef main():\n    m = Math()\n    return m.calc(1)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py Math.calc (c=0) call:99').ok, true);
  assert.equal(py(d, 'import a; print(a.main())').out, '110');
});
t('V6-23b addparam on @classmethod still correct', { 'a.py': 'class M:\n    @classmethod\n    def calc(cls, a, b=10): return a * 100 + b\ndef main():\n    return M.calc(1) + M().calc(2)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py M.calc (c=0) call:99').ok, true);
  assert.equal(py(d, 'import a; print(a.main())').out, '320');
});
t('V6-24 addparam follows star import', { 'a.py': 'def calc(x):\n    return x\n', 'b.py': 'from a import *\ndef main():\n    return calc(5)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py calc (bonus=0) call:100').ok, true);
  assert.ok(readFileSync(join(d, 'b.py'), 'utf8').includes('calc(5, 100)') || readFileSync(join(d, 'b.py'), 'utf8').includes('bonus=100'));
  assert.equal(py(d, 'import b; print(b.main())').status, 0);
});
t('V6-25 move carries star import', { 'helpers.py': 'def secret(x): return x * 3\n', 'a.py': 'from helpers import *\ndef use_star(x): return secret(x)\n' }, (d, run) => {
  assert.equal(run('@move a.py use_star -> b1.py').ok, true);
  assert.equal(py(d, 'import b1; print(b1.use_star(2))').out, '6');
});
t('V6-25b move rejects block-bound dependency', { 'a.py': 'if True:\n    FACTOR = 10\ndef use_if(x): return x * FACTOR\n' }, (d, run) => {
  assert.equal(run('@move a.py use_if -> b2.py').ok, false);
  assert.ok(!existsSync(join(d, 'b2.py')));
});
t('V6-25c move rejects global mutation', { 'a.py': 'COUNTER = 5\ndef use_global():\n    global COUNTER\n    COUNTER += 1\n    return COUNTER\n' }, (d, run) => {
  assert.equal(run('@move a.py use_global -> b3.py').ok, false);
});
t('V6-26 move keeps shebang and coding line first', { 'a.py': '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\ndef moved(): return 1\ndef caller(): return moved()\n' }, (d, run, rd) => {
  assert.equal(run('@move a.py moved -> b.py').ok, true);
  const L = rd('a.py').split('\n'); assert.equal(L[0], '#!/usr/bin/env python3'); assert.ok(L[1].includes('coding'));
  assert.equal(py(d, 'import a; print(a.caller())').out, '1');
});
t('V6-27 move rejects semicolon sibling statement', { 'a.py': 'def foo(): return 1\n', 'c.py': 'from a import foo; IMPORTANT = 42\n' }, (d, run, rd) => {
  assert.equal(run('@move a.py foo -> b.py').ok, false);
  assert.ok(rd('c.py').includes('IMPORTANT'));
});
t('V6-28 move in src/ layout keeps import root', { 'src/pkg/__init__.py': '', 'src/pkg/a.py': 'def foo(): return 42\n', 'src/pkg/c.py': 'from pkg.a import foo\ndef main(): return foo()\n' }, (d, run) => {
  assert.equal(run('@move src/pkg/a.py foo -> src/pkg/b.py').ok, true);
  assert.equal(py(join(d, 'src'), 'import pkg.c; print(pkg.c.main())').out, '42');
});
t('V6-05 move blocks NODE_MODULES case variant', { 'a.py': 'def helper():\n    return 1\n', 'node_modules/.keep': '' }, (d, run) => {
  assert.equal(run('@move a.py helper -> NODE_MODULES/evil.py').ok, false);
  assert.ok(!existsSync(join(d, 'node_modules', 'evil.py')));
});

console.log(`\nv0.6.1 Py tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
