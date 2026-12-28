// v0.6.0 Py-Op regression tests (V5-17..V5-25)
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
function proj(files) {
  const d = mkdtempSync(join(tmpdir(), 'v060py-'));
  for (const [k, v] of Object.entries(files)) { const f = join(d, k); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, v); }
  return d;
}
function t(name, files, ops, check) {
  const d = proj(files);
  try {
    const res = executePythonTransactionOnDisk(d, ops);
    check(res, (f) => readFileSync(join(d, f), 'utf8'));
    pass++; console.log('  ok  ', name);
  } catch (e) { fail++; console.log('  FAIL', name, e.message.split('\n')[0]); }
  finally { rmSync(d, { recursive: true, force: true }); }
}
const rejected = (res) => assert.equal(res.ok, false);

t('V5-17 rename refuses when a subclass overrides', {
  'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def run(self): return 2\n',
}, '@rename a.py Base.run -> go', (r, rd) => { rejected(r); assert.ok(rd('a.py').includes('def run')); });
t('V5-18 addparam refuses when a subclass overrides', {
  'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def run(self): return 2\n',
}, '@addparam a.py Base.run (s=1) call:2', (r) => rejected(r));
t('V5-19 rename ignores json.loads', {
  'a.py': 'class P:\n    def loads(self, s): return s\n',
  'm.py': 'import json\nprint(json.loads("[1]"))\n',
}, '@rename a.py P.loads -> parse', (r, rd) => { assert.equal(r.ok, true); assert.ok(rd('m.py').includes('json.loads')); assert.ok(rd('a.py').includes('def parse')); });
t('V5-20 addparam uses keyword when defaults omitted', {
  'a.py': 'def calc(x, y=10):\n    return (x, y)\n',
  'm.py': 'from a import calc\nprint(calc(1))\n',
}, '@addparam a.py calc (z=0) call:99', (r, rd) => { assert.equal(r.ok, true); assert.ok(rd('m.py').includes('calc(1, z=99)')); });
t('V5-21 addparam refuses name used in body', {
  'a.py': 'TAX = 10\ndef calc(x):\n    return x + TAX\n',
}, '@addparam a.py calc (TAX=0) call:0', (r) => rejected(r));
t('V5-22 addparam refuses ambiguous builtin-named receiver', {
  'a.py': 'class S:\n    def get(self, k): return k\n',
  'm.py': 'def f(d):\n    return d.get("x")\n',
}, '@addparam a.py S.get (e=1) call:9', (r, rd) => { rejected(r); assert.ok(!rd('m.py').includes('9')); });
t('V5-23 addparam refuses callback reference', {
  'a.py': 'def inc(x): return x + 1\n',
  'm.py': 'from a import inc\nprint(list(map(inc, [1])))\n',
}, '@addparam a.py inc (step) call:10', (r) => rejected(r));
t('V5-24a move refuses destination helper hijack', {
  'a.py': 'def helper(): return 10\ndef compute(): return helper() + 1\n',
  'b.py': 'def helper(): return 999\n',
}, '@move a.py compute -> b.py', (r) => rejected(r));
t('V5-24b move carries __future__ annotations', {
  'a.py': 'from __future__ import annotations\n\ndef mk(x: Node | None = None) -> int:\n    return 42\n',
  'b.py': 'X = 1\n',
}, '@move a.py mk -> b.py', (r, rd) => { assert.equal(r.ok, true); assert.ok(rd('b.py').split('\n')[0].startsWith('from __future__')); });
t('V5-25a rename refuses star import', {
  'a.py': 'def foo(): return 1\n',
  'm.py': 'from a import *\nprint(foo())\n',
}, '@rename a.py foo -> bar', (r) => rejected(r));
t('V5-25b rename to dunder refused', {
  'a.py': 'class Box:\n    def empty(self): return False\n',
}, '@rename a.py Box.empty -> __bool__', (r) => rejected(r));

console.log(`v0.6.0 Py-Op tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
