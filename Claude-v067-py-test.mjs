// v0.6.7 Py-Op regression tests — alias / re-export / string-reached references (real python execution; never silent corruption)
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const LIB = 'def calc(x):\n    return x + 1\n\nclass Foo:\n    def meth(self):\n        return 7\n';
const py = () => spawnSync('python', ['-I', '-c', 'import sys;sys.path.insert(0,".");import main'], { cwd: D, encoding: 'utf8' });
let D;
// mode: 'ok' = must rename and behave identically; 'reject' = must refuse and leave bytes untouched; 'either' = one of the two
function t(name, files, op, mode, check) {
  D = mkdtempSync(join(tmpdir(), 'v067-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(D, k)), { recursive: true }); writeFileSync(join(D, k), v); }
  try {
    const before = py(); const snap = Object.fromEntries(Object.keys(files).map(k => [k, readFileSync(join(D, k), 'utf8')]));
    const r = executePythonTransactionOnDisk(D, op, { recordJournal: false });
    if (r.ok) {
      assert.notEqual(mode, 'reject', 'must be refused');
      const after = py(); assert.equal(after.status, before.status, after.stderr); assert.equal(after.stdout, before.stdout);
      if (check) check((f) => readFileSync(join(D, f), 'utf8'));
    } else {
      assert.notEqual(mode, 'ok', r.message || r.error);
      for (const k of Object.keys(files)) assert.equal(readFileSync(join(D, k), 'utf8'), snap[k], k + ' changed on reject');
    }
    pass++; console.log('  ok  ', name);
  } catch (e) { fail++; console.log('  FAIL', name, String(e.message).split('\n')[0]); }
  finally { rmSync(D, { recursive: true, force: true }); }
}
t('module alias attr', { 'a.py': LIB, 'main.py': 'import a as m\nprint(m.calc(1))\n' }, '@rename a.py calc -> total', 'ok', (rd) => assert.ok(rd('main.py').includes('m.total(1)')));
t('from-import-as keeps alias', { 'a.py': LIB, 'main.py': 'from a import calc as c\nprint(c(1))\n' }, '@rename a.py calc -> total', 'ok', (rd) => assert.equal(rd('main.py'), 'from a import total as c\nprint(c(1))\n'));
t('__init__ re-export consumed elsewhere -> refuse', { 'pkg/__init__.py': 'from .a import calc\n', 'pkg/a.py': LIB, 'main.py': 'from pkg import calc\nprint(calc(2))\n' }, '@rename pkg/a.py calc -> total', 'reject');
t('chain re-export via from -> refuse', { 'a.py': LIB, 'b.py': 'from a import calc\n', 'main.py': 'from b import calc\nprint(calc(1))\n' }, '@rename a.py calc -> total', 'reject');
t('chain re-export via attribute -> refuse', { 'a.py': LIB, 'b.py': 'from a import calc\n', 'main.py': 'import b\nprint(b.calc(1))\n' }, '@rename a.py calc -> total', 'reject');
t('re-export nobody consumes -> renamed', { 'pkg/__init__.py': 'from .a import calc\n', 'pkg/a.py': LIB, 'main.py': 'import pkg\nprint(1)\n' }, '@rename pkg/a.py calc -> total', 'ok');
t('getattr string -> refuse', { 'a.py': LIB, 'main.py': 'import a\nprint(getattr(a, "calc")(1))\n' }, '@rename a.py calc -> total', 'reject');
t('importlib string -> refuse', { 'a.py': LIB, 'main.py': 'import importlib\nm = importlib.import_module("a")\nprint(m.calc(1))\n' }, '@rename a.py calc -> total', 'reject');
t('member getattr string -> refuse', { 'a.py': LIB, 'main.py': 'from a import Foo\nprint(getattr(Foo(), "meth")())\n' }, '@rename a.py Foo.meth -> run', 'reject');
t('member via from-import-as class alias', { 'a.py': LIB, 'main.py': 'from a import Foo as F\nprint(F().meth())\n' }, '@rename a.py Foo.meth -> run', 'ok', (rd) => assert.ok(rd('main.py').includes('F().run()')));
t('member via alias variable', { 'a.py': LIB, 'main.py': 'from a import Foo as F\nobj = F()\nprint(obj.meth())\n' }, '@rename a.py Foo.meth -> run', 'ok', (rd) => assert.ok(rd('main.py').includes('obj.run()')));
t('member: unrelated class same method name untouched', { 'a.py': LIB, 'main.py': 'from a import Foo as F\nclass Z:\n    def meth(self):\n        return 1\nprint(F().meth(), Z().meth())\n' }, '@rename a.py Foo.meth -> run', 'ok', (rd) => { assert.ok(rd('main.py').includes('F().run()')); assert.ok(rd('main.py').includes('Z().meth()')); });
console.log(`v067 py: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
