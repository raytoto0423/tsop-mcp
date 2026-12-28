// v0.6.3 Py-Op regression tests (V8-21..V8-33) — real python execution
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk, parsePyOps } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const py = (cwd, code) => { const r = spawnSync('python', ['-B', '-c', code], { cwd, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } }); return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
function t(name, files, fn) {
  const d = mkdtempSync(join(tmpdir(), 'v063py-'));
  for (const [k, v] of Object.entries(files)) { const f = join(d, k); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, v); }
  try { fn(d, (ops, o) => executePythonTransactionOnDisk(d, ops, o), (f) => readFileSync(join(d, f), 'utf8')); pass++; console.log('  ok  ', name); }
  catch (e) { fail++; console.log('  FAIL', name, String(e.message).split('\n')[0]); }
  finally { rmSync(d, { recursive: true, force: true }); }
}
const ok = (d, code, exp) => { const r = py(d, code); assert.equal(r.status, 0, r.err); if (exp !== undefined) assert.equal(r.out, exp); };

t('V8-21 addparam parser handles triple-quoted default with quote and )', {}, () => {
  const ops = parsePyOps('@addparam a.py fn (s: str = """a " ) b""") call:"ok"');
  assert.equal(ops[0].paramDecl, 's: str = """a " ) b"""');
  assert.equal(ops[0].callArg, '"ok"');
  const o2 = parsePyOps("@addparam a.py fn (s: str = 'x)') call:1");
  assert.equal(o2[0].paramDecl, "s: str = 'x)'");
});
t('V8-22 rename property keeps @val.setter consistent', { 'a.py': 'class Box:\n    def __init__(self, v): self._v = v\n    @property\n    def val(self): return self._v\n    @val.setter\n    def val(self, v): self._v = v\nb = Box(1)\nb.val = 42\n' }, (d, run) => {
  assert.equal(run('@rename a.py Box.val -> amount').ok, true);
  ok(d, 'import a; print(a.b.amount)', '42');
});
t('V8-23 rename ignores same-named base class in another module', { 'a.py': 'class Foo:\n    def run(self): return "A"\n', 'b.py': 'class Foo:\n    def run(self): return "B"\nclass Child(Foo):\n    def call_it(self): return self.run()\n' }, (d, run) => {
  assert.equal(run('@rename a.py Foo.run -> exec_it').ok, true);
  ok(d, 'import a, b; print(a.Foo().exec_it(), b.Child().call_it())', 'A B');
});
t('V8-23b rename still follows a real imported subclass', { 'a.py': 'class Foo:\n    def run(self): return "A"\n', 'b.py': 'from a import Foo\nclass Child(Foo):\n    def call_it(self): return self.run()\n' }, (d, run) => {
  assert.equal(run('@rename a.py Foo.run -> exec_it').ok, true);
  ok(d, 'import b; print(b.Child().call_it())', 'A');
});
t('V8-24 rename keeps class-scope shadowed annotations', { 'a.py': 'class Foo: pass\nclass Container:\n    Foo = int\n    def m(self, x: Foo) -> Foo: return x\n' }, (d, run) => {
  assert.equal(run('@rename a.py Foo -> Bar').ok, true);
  ok(d, 'import a; print(a.Container.m.__annotations__["x"] is int)', 'True');
});
t('V8-24b rename still updates ordinary annotations', { 'a.py': 'class Foo: pass\ndef m(x: Foo) -> Foo: return x\n' }, (d, run) => {
  assert.equal(run('@rename a.py Foo -> Bar').ok, true);
  assert.ok(readFileSync(join(d, 'a.py'), 'utf8').includes('x: Bar) -> Bar'));
});
t('V8-25 unrelated file with global of same name does not block rename', { 'a.py': 'val = 1\ndef get(): return val\n', 'unrelated.py': 'val = 99\ndef bump():\n    global val\n    val += 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py val -> total').ok, true);
  ok(d, 'import a, unrelated; unrelated.bump(); print(a.get(), unrelated.val)', '1 100');
});
t('V8-25b file importing the symbol and declaring global is still refused', { 'a.py': 'val = 1\n', 'b.py': 'from a import val\ndef bump():\n    global val\n    val += 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py val -> total').ok, false);
});
t('V8-26 rename to reserved keyword is rejected', { 'a.py': 'def foo(): return 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> class', { strictCheck: false }).ok, false);
  assert.equal(run('@rename a.py foo -> match', { strictCheck: false, dryRun: true }).ok, true);
});
t('V8-27 rename updates __all__', { 'a.py': '__all__ = ["foo", \'other\']\ndef foo(): return 42\ndef other(): return 1\n' }, (d, run) => {
  assert.equal(run('@rename a.py foo -> bar').ok, true);
  assert.ok(read(d).includes('"bar"') && read(d).includes("'other'"));
  ok(d, 'from a import *; print(bar())', '42');
  function read(dir) { return readFileSync(join(dir, 'a.py'), 'utf8'); }
});
t('V8-28 rename accepts super(Sub, self) and dotted annotations', { 'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def go(self): return super(Sub, self).run()\nclass Unrelated:\n    def run(self): return 2\n' }, (d, run) => {
  assert.equal(run('@rename a.py Base.run -> exec_it').ok, true);
  assert.ok(readFileSync(join(d, 'a.py'), 'utf8').includes('super(Sub, self).exec_it()'));
  ok(d, 'import a; print(a.Sub().go(), a.Unrelated().run())', '1 2');
});
t('V8-28b dotted annotation m.MyClass resolves the receiver', { 'm.py': 'class MyClass:\n    def run(self): return 1\n', 'other.py': 'class Other:\n    def run(self): return 2\n', 'u.py': 'import m\ndef go(x: m.MyClass): return x.run()\n' }, (d, run) => {
  assert.equal(run('@rename m.py MyClass.run -> exec_it').ok, true);
  ok(d, 'import u, m; print(u.go(m.MyClass()))', '1');
});
t('V8-29 addparam with *args and a call argument is refused', { 'a.py': 'def calc(a, b=1):\n    return a + b\nx = calc(10)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py calc (*args) call:99').ok, false);
  ok(d, 'import a; print(a.x)', '11');
});
t('V8-29b addparam *args without call argument still works', { 'a.py': 'def calc(a, b=1):\n    return a + b\nx = calc(10)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py calc (*args) call:_').ok, true);
  ok(d, 'import a; print(a.x, a.calc(1, 2, 3))', '11 3');
});
t('V8-30 addparam binds unbound a.Svc.calc(s, 1) positionally', { 'a.py': 'class Svc:\n    def calc(self, a, b=10):\n        return (a, b)\n', 'b.py': 'import a\ns = a.Svc()\nres = a.Svc.calc(s, 1)\nres2 = s.calc(2)\n' }, (d, run) => {
  assert.equal(run('@addparam a.py Svc.calc (c=0) call:99').ok, true);
  ok(d, 'import b; print(b.res, b.res2)', '(1, 10) (2, 10)');
});
t('V8-31 @move accepts ./-prefixed paths', { 'a.py': 'def foo(): return 1\n', 'b.py': 'def bar(): return 2\n' }, (d, run) => {
  assert.equal(run('@move ./a.py foo -> ./b.py').ok, true);
  ok(d, 'import b; print(b.foo())', '1');
});
t('V8-32 @move detects destination binding inside if block', { 'c.py': 'BAR = 10\n', 'a.py': 'from c import BAR\ndef get_bar(): return BAR\n', 'b.py': 'if True:\n    BAR = 999\n' }, (d, run) => {
  const r = run('@move a.py get_bar -> b.py');
  assert.equal(r.ok, false);
  ok(d, 'import b; print(b.BAR)', '999');
});
t('V8-33 @move refuses 3-file transitive import cycle', { 'a.py': 'def helper(): return 1\nVAL = helper()\n', 'b.py': 'import a\nB = a.VAL + 1\n', 'c.py': 'import b\nC = b.B + 1\n' }, (d, run) => {
  assert.equal(run('@move a.py helper -> c.py').ok, false);
  ok(d, 'import c; print(c.C)', '3');
});
t('V8-33b @move without a cycle still works', { 'a.py': 'def helper(): return 1\nVAL = helper()\n', 'c.py': 'C = 5\n' }, (d, run) => {
  assert.equal(run('@move a.py helper -> c.py').ok, true);
  ok(d, 'import a; print(a.VAL)', '1');
});

console.log(`\nv063 py: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
