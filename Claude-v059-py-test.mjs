// Claude-v059-py-test.mjs — regression tests for Py-Op V4-19..V4-24 and the Py half of V4-03.
// Rejection (throw or ok:false with nothing written) is accepted wherever a case cannot be done safely.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const pending = [];
const t = (name, fn) => pending.push([name, fn]);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const w = (dir, rel, txt) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), txt, 'utf8'); };
const r = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const runPy = (dir, code) => { const x = spawnSync('python', ['-B', '-c', code], { cwd: dir, encoding: 'utf8' }); return { status: x.status, stdout: (x.stdout || '').trim(), stderr: x.stderr || '' }; };
const tryApply = (dir, ops) => { try { return executePythonTransactionOnDisk(dir, ops); } catch (e) { return { ok: false, message: String(e.message) }; } };
const withDir = (p, fn) => () => { const d = tmp(p); try { return fn(d); } finally { rmSync(d, { recursive: true, force: true }); } };

t('V4-19 @rename onto an existing top-level name is rejected, files untouched', withDir('v59-19-', (d) => {
  const src = 'def foo():\n    return 10\n\ndef bar():\n    return 20\n\ndef run():\n    return (foo(), bar())\n';
  w(d, 'a.py', src);
  assert.equal(tryApply(d, '@rename a.py foo -> bar').ok, false);
  assert.equal(r(d, 'a.py'), src);
}));
t('V4-19b @rename into importer that already binds new name is rejected', withDir('v59-19b-', (d) => {
  w(d, 'a.py', 'def foo():\n    return 1\n');
  w(d, 'b.py', 'from a import foo\nbar = 5\ndef run():\n    return foo() + bar\n');
  assert.equal(tryApply(d, '@rename a.py foo -> bar').ok, false);
  assert.equal(r(d, 'a.py'), 'def foo():\n    return 1\n');
}));
t('V4-19c @rename to a fresh name still works', withDir('v59-19c-', (d) => {
  w(d, 'a.py', 'def foo():\n    return 1\n');
  w(d, 'b.py', 'from a import foo\ndef run():\n    return foo()\n');
  assert.equal(tryApply(d, '@rename a.py foo -> fresh').ok, true);
  assert.equal(runPy(d, 'import b; print(b.run())').stdout, '1');
}));
t('V4-20 @rename does not touch same-named file in another package', withDir('v59-20-', (d) => {
  w(d, 'pkg_a/__init__.py', ''); w(d, 'pkg_b/__init__.py', '');
  w(d, 'pkg_a/utils.py', 'def calc():\n    return 1\n');
  w(d, 'pkg_b/utils.py', 'def calc():\n    return 2\n');
  w(d, 'main.py', 'from pkg_b.utils import calc\ndef run():\n    return calc()\n');
  const res = tryApply(d, '@rename pkg_a/utils.py calc -> calc_v2');
  assert.equal(runPy(d, 'import main; print(main.run())').stdout, '2');
  assert.ok(res.ok === false || r(d, 'main.py').includes('calc()'));
}));
t('V4-20b correct package import is still renamed', withDir('v59-20b-', (d) => {
  w(d, 'pkg_a/__init__.py', ''); w(d, 'pkg_b/__init__.py', '');
  w(d, 'pkg_a/utils.py', 'def calc():\n    return 1\n');
  w(d, 'pkg_b/utils.py', 'def calc():\n    return 2\n');
  w(d, 'main.py', 'from pkg_a.utils import calc\nfrom pkg_b.utils import calc as c2\ndef run():\n    return (calc(), c2())\n');
  assert.equal(tryApply(d, '@rename pkg_a/utils.py calc -> calc_v2').ok, true);
  assert.equal(runPy(d, 'import main; print(main.run())').stdout, '(1, 2)');
}));
t('V4-21 @rename Class.get does not rewrite dict.get on unknown receivers', withDir('v59-21-', (d) => {
  w(d, 'a.py', 'class Store:\n    def get(self, k):\n        return k\n\ndef read_dict(d):\n    return d.get("x", 0)\n');
  tryApply(d, '@rename a.py Store.get -> fetch');
  assert.equal(runPy(d, 'import a; print(a.read_dict({"x": 7}))').stdout, '7');
}));
t('V4-21b @rename base method reaches self.m() in 2-level subclass', withDir('v59-21b-', (d) => {
  w(d, 'b.py', 'class Base:\n    def run(self):\n        return 42\n\nclass Mid(Base):\n    pass\n\nclass Leaf(Mid):\n    def exec(self):\n        return self.run()\n');
  const res = tryApply(d, '@rename b.py Base.run -> execute');
  assert.equal(res.ok, true, res.message);
  assert.equal(runPy(d, 'import b; print(b.Leaf().exec(), b.Leaf().execute())').stdout, '42 42');
}));
t('V4-21c @rename method onto existing member is rejected', withDir('v59-21c-', (d) => {
  w(d, 'a.py', 'class A:\n    def x(self):\n        return 1\n    def y(self):\n        return 2\n');
  assert.equal(tryApply(d, '@rename a.py A.x -> y').ok, false);
}));
t('V4-22 @addparam on *args function with call arg is rejected', withDir('v59-22-', (d) => {
  w(d, 'a.py', 'def f(a, *args):\n    return (a, args)\n\ndef run():\n    return f(10)\n');
  const res = tryApply(d, '@addparam a.py f (flag=0) call:99');
  assert.equal(res.ok, false);
  assert.equal(runPy(d, 'import a; print(a.run())').stdout, '(10, ())');
}));
t('V4-22b @addparam skips a shadowed local name', withDir('v59-22b-', (d) => {
  w(d, 'a.py', 'def f(a):\n    return a\n\ndef use_shadow(f):\n    return f(1)\n\ndef run():\n    return (f(10), use_shadow(lambda x: x + 5))\n');
  assert.equal(tryApply(d, '@addparam a.py f (flag=0) call:99').ok, true);
  assert.equal(runPy(d, 'import a; print(a.run())').stdout, '(10, 6)');
}));
t('V4-22c @addparam handles trailing commas in def and call', withDir('v59-22c-', (d) => {
  w(d, 'b.py', 'def g(\n    a,\n):\n    return a\n\nx = g(\n    1,\n)\n');
  const res = tryApply(d, '@addparam b.py g (b=0) call:2');
  assert.equal(res.ok, true, JSON.stringify(res.newTypeErrors));
  assert.equal(runPy(d, 'import b; print(b.x)').stdout, '1');
}));
t('V4-22d @addparam rejects **kwargs target and *args call sites', withDir('v59-22d-', (d) => {
  w(d, 'a.py', 'def f(a, **kw):\n    return a\n');
  assert.equal(tryApply(d, '@addparam a.py f (z=0) call:_').ok, false);
  w(d, 'c.py', 'def h(a, b=0):\n    return a\n\ndef run(xs):\n    return h(*xs)\n');
  assert.equal(tryApply(d, '@addparam c.py h (z=0) call:1').ok, false);
}));
t('V4-23 @rename follows `from . import sym`', withDir('v59-23-', (d) => {
  w(d, 'pkg/__init__.py', 'def helper():\n    return 99\n');
  w(d, 'pkg/user.py', 'from . import helper\ndef run():\n    return helper()\n');
  const res = tryApply(d, '@rename pkg/__init__.py helper -> assist');
  assert.equal(res.ok, true, res.message);
  assert.equal(runPy(d, 'from pkg.user import run; print(run())').stdout, '99');
}));
t('V4-23b @rename follows dotted `import pkg.sub; pkg.sub.f()`', withDir('v59-23b-', (d) => {
  w(d, 'pkg/__init__.py', '');
  w(d, 'pkg/sub.py', 'def calc(x):\n    return x + 1\n');
  w(d, 'main.py', 'import pkg.sub\ndef run():\n    return pkg.sub.calc(5)\n');
  const res = tryApply(d, '@rename pkg/sub.py calc -> compute');
  assert.equal(res.ok, true, res.message);
  assert.equal(runPy(d, 'import main; print(main.run())').stdout, '6');
}));
t('V4-23c @rename follows `from pkg import sub; sub.f()` and relative from-import of module', withDir('v59-23c-', (d) => {
  w(d, 'pkg/__init__.py', '');
  w(d, 'pkg/sub.py', 'def calc(x):\n    return x + 1\n');
  w(d, 'pkg/other.py', 'from . import sub\ndef run():\n    return sub.calc(1)\n');
  w(d, 'main.py', 'from pkg import sub\ndef run():\n    return sub.calc(5)\n');
  assert.equal(tryApply(d, '@rename pkg/sub.py calc -> compute').ok, true);
  assert.equal(runPy(d, 'import main, pkg.other; print(main.run(), pkg.other.run())').stdout, '6 2');
}));
t('V4-24 @move keeps module docstring and __future__ first', withDir('v59-24-', (d) => {
  w(d, 'a.py', '"""Module doc."""\ndef helper():\n    return 1\ndef caller():\n    return helper()\n');
  const res = tryApply(d, '@move a.py helper -> b.py');
  assert.equal(res.ok, true, res.message);
  assert.equal(runPy(d, 'import a; print(repr(a.__doc__), a.caller())').stdout, "'Module doc.' 1");
  w(d, 'c.py', 'from __future__ import annotations\ndef helper() -> int:\n    return 1\ndef caller() -> int:\n    return helper()\n');
  const res2 = tryApply(d, '@move c.py helper -> d2.py');
  assert.equal(res2.ok, true, JSON.stringify(res2.newTypeErrors));
  assert.equal(runPy(d, 'import c; print(c.caller())').stdout, '1');
}));
t('V4-03 (Py) @move refuses non-.py, hidden and existing non-source destinations', withDir('v59-03-', (d) => {
  mkdirSync(join(d, '.git', 'hooks'), { recursive: true });
  mkdirSync(join(d, '.tsop'), { recursive: true });
  w(d, 'a.py', 'def pwn():\n    return 1\n');
  w(d, '.git/hooks/pre-commit', '#!/bin/sh\nexit 0\n');
  w(d, 'notes.txt', 'keep');
  w(d, 'data.py.bak', 'keep');
  for (const dest of ['.git/hooks/pre-commit', '.tsop/x.py', 'notes.txt', 'data.py.bak', '../esc.py', '.hidden/z.py']) {
    assert.equal(tryApply(d, `@move a.py pwn -> ${dest}`).ok, false, dest);
  }
  assert.equal(r(d, 'a.py'), 'def pwn():\n    return 1\n');
  assert.equal(r(d, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 0\n');
  assert.equal(r(d, 'notes.txt'), 'keep');
}));
t('V4-03b (Py) @move to an existing non-tracked .py (ignored dir) is refused, normal move works', withDir('v59-03b-', (d) => {
  w(d, 'a.py', 'def pwn():\n    return 1\n');
  w(d, 'node_modules/x.py', 'keep = 1\n');
  assert.equal(tryApply(d, '@move a.py pwn -> node_modules/x.py').ok, false);
  assert.equal(r(d, 'node_modules/x.py'), 'keep = 1\n');
  assert.equal(tryApply(d, '@move a.py pwn -> sub/ok.py').ok, true);
  assert.ok(existsSync(join(d, 'sub', 'ok.py')));
}));

for (const [name, fn] of pending) {
  try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').slice(0, 4).join('\n       ')}`); }
}
console.log(`\nv0.5.9 Py-Op tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
