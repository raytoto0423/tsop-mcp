// v0.6.2 Py-Op regression tests (V7-19..V7-28) — real python execution
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const py = (cwd, code) => { const r = spawnSync('python', ['-B', '-c', code], { cwd, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } }); return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
function t(name, files, fn) {
  const d = mkdtempSync(join(tmpdir(), 'v062py-'));
  for (const [k, v] of Object.entries(files)) { const f = join(d, k); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, v); }
  try { fn(d, (ops) => executePythonTransactionOnDisk(d, ops), (f) => readFileSync(join(d, f), 'utf8')); pass++; console.log('  ok  ', name); }
  catch (e) { fail++; console.log('  FAIL', name, String(e.message).split('\n')[0]); }
  finally { rmSync(d, { recursive: true, force: true }); }
}
const ok = (d, code, exp) => { const r = py(d, code); assert.equal(r.status, 0, r.err); if (exp !== undefined) assert.equal(r.out, exp); };

t('V7-19 rename method ignores same-named class in another file', { 'a.py': 'class Svc:\n    def run(self):\n        return 1\n', 'b.py': 'class Svc:\n    def run(self):\n        return 2\ndef check():\n    return Svc().run()\n' }, (d, run) => {
  assert.equal(run('@rename a.py Svc.run -> exec_a').ok, true);
  ok(d, 'import a, b; print(a.Svc().exec_a(), b.check())', '1 2');
});
t('V7-19b rename method still follows an imported target class', { 'a.py': 'class Svc:\n    def run(self):\n        return 1\n', 'b.py': 'from a import Svc\ndef check():\n    return Svc().run()\n' }, (d, run) => {
  assert.equal(run('@rename a.py Svc.run -> exec_a').ok, true);
  ok(d, 'import b; print(b.check())', '1');
});
t('V7-20 addparam method ignores same-named class in another file', { 'a.py': 'class S:\n    def act(self, x):\n        return x + 1\n', 'b.py': 'class S:\n    def act(self, x):\n        return x + 100\ndef go():\n    return S().act(5)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py S.act (k=0) call:9').ok, true);
  ok(d, 'import a, b; print(a.S().act(5), b.go())', '6 105');
});
t('V7-21 rename method refuses untyped access that may be another class field', { 'a.py': 'class Svc:\n    def compute(self):\n        return 1\n', 'b.py': 'from dataclasses import dataclass\n@dataclass\nclass Cfg:\n    compute: int\ndef read_cfg(cfg):\n    return cfg.compute\n' }, (d, run) => {
  assert.equal(run('@rename a.py Svc.compute -> execute').ok, false);
  assert.ok(readFileSync(join(d, 'b.py'), 'utf8').includes('cfg.compute'));
  ok(d, 'import a, b; print(a.Svc().compute(), b.read_cfg(b.Cfg(compute=77)))', '1 77');
});
t('V7-22 rename refuses function-local import of the symbol', { 'a.py': 'def f(x):\n    return x * 10\n', 'b.py': 'def run():\n    from a import f\n    return f(3)\n' }, (d, run) => {
  assert.equal(run('@rename a.py f -> g').ok, false);
  ok(d, 'import b; print(b.run())', '30');
});
t('V7-23 addparam refuses function-local import of the function', { 'a.py': 'def f(x):\n    return x + 1\n', 'b.py': 'def run():\n    from a import f\n    return f(5)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py f (y: int) call:10').ok, false);
  ok(d, 'import b; print(b.run())', '6');
});
t('V7-24 rename keeps local variable shadowing a module alias', { 'a.py': 'def foo():\n    return 1\n', 'b.py': 'import a\nclass Dummy:\n    def foo(self):\n        return 99\ndef use():\n    a = Dummy()\n    return a.foo()\ndef real():\n    return a.foo()\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> bar').ok, true);
  ok(d, 'import b; print(b.use(), b.real())', '99 1');
});
t('V7-25 rename: class-body read of global then bind, and walrus in comprehension', { 'a.py': 'foo = 10\nclass C:\n    foo = foo + 1\ndef f():\n    [foo := i for i in range(3)]\n    return foo\nprint(foo, C.foo, f())\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> bar').ok, true);
  const src = readFileSync(join(d, 'a.py'), 'utf8');
  assert.ok(!src.includes('[bar :='));
  assert.equal(py(d, 'import a').out, '10 11 2');
});
t('V7-25b class attr still untouched when bound before read', { 'a.py': 'def foo():\n    return 10\nclass C:\n    foo = 99\n    val = foo + 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> bar').ok, true);
  ok(d, 'import a; print(a.C.foo, a.C.val)', '99 100');
});
t('V7-26 rename updates every import of the name in one statement', { 'a.py': 'def foo():\n    return 3\n', 'main.py': 'from a import (foo, foo as alias_foo)\nprint(foo(), alias_foo())\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> bar').ok, true);
  assert.equal(py(d, 'import main').out, '3 3');
});
t('V7-27 move sees outer dep despite nested shadow', { 'a.py': 'SECRET = 42\ndef foo():\n    def inner():\n        SECRET = 1\n        return SECRET\n    return SECRET + inner()\n', 'b.py': 'X = 1\n' }, (d, run) => {
  const r = run('@move a.py foo -> b.py');
  if (r.ok) ok(d, 'import b; print(b.foo())', '43'); else assert.ok(!readFileSync(join(d, 'b.py'), 'utf8').includes('def foo'));
});
t('V7-27b move not blocked by except-as local with same-named global', { 'a.py': 'exc = 99\ndef foo():\n    try:\n        return 1\n    except Exception as exc:\n        return str(exc)\n', 'b.py': 'Y = 1\n' }, (d, run) => {
  assert.equal(run('@move a.py foo -> b.py').ok, true);
  ok(d, 'import b; print(b.foo())', '1');
});
t('V7-28 move rejects circular import when dest imports source and source uses symbol', { 'a.py': 'CONST = 7\ndef foo():\n    return 5\ndef use_foo():\n    return foo() + CONST\n', 'b.py': 'from a import CONST\ndef get_c():\n    return CONST * 2\n' }, (d, run) => {
  assert.equal(run('@move a.py foo -> b.py').ok, false);
  ok(d, 'import a, b; print(a.use_foo(), b.get_c())', '12 14');
});
t('V7-28b move ignores parameter named like the symbol', { 'a.py': 'CONST = 5\ndef foo():\n    return 1\ndef other(foo):\n    return foo + CONST\n', 'b.py': 'from a import CONST\n' }, (d, run) => {
  assert.equal(run('@move a.py foo -> b.py').ok, true);
  ok(d, 'import a, b; print(a.other(10), b.CONST, b.foo())', '15 5 1');
});

console.log(`\nv0.6.2 Py tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
