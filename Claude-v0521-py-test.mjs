// v0.5.21 Py-Op regression tests — @move keeps consumer import when source has top-level side effects
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';

let pass = 0, fail = 0;
const LIB2 = 'REG = [1]\ndef foo():\n    return 1\n';
const LIB = 'def calc(x):\n    return x + 1\n\nclass Foo:\n    def meth(self):\n        return 7\n';
const py = () => (rmSync(join(D, '__pycache__'), { recursive: true, force: true }), spawnSync)('python', ['-I', '-c', 'import sys;sys.path.insert(0,".");import main'], { cwd: D, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
let D;
// mode: 'ok' = must rename and behave identically; 'reject' = must refuse and leave bytes untouched; 'either' = one of the two
function t(name, files, op, mode, check) {
  D = mkdtempSync(join(tmpdir(), 'v0521-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(D, k)), { recursive: true }); writeFileSync(join(D, k), v); }
  try {
    const before = py(); const snap = Object.fromEntries(Object.keys(files).map(k => [k, readFileSync(join(D, k), 'utf8')]));
    const r = executePythonTransactionOnDisk(D, op, { recordJournal: false });
    if (r.ok) {
      assert.notEqual(mode, 'reject', 'must be refused');
      const after = py(); assert.equal(after.status, before.status, after.stderr.slice(-300)); assert.equal(after.stdout, before.stdout);
      if (check) check((f) => readFileSync(join(D, f), 'utf8'));
    } else {
      assert.notEqual(mode, 'ok', r.message || r.error);
      for (const k of Object.keys(files)) assert.equal(readFileSync(join(D, k), 'utf8'), snap[k], k + ' changed on reject');
    }
    pass++; console.log('  ok  ', name);
  } catch (e) { fail++; console.log('  FAIL', name, String(e.message).slice(0,400)); }
  finally { rmSync(D, { recursive: true, force: true }); }
}
const SE = 'print("init-side-effect")\nREG = []\ndef foo():\n    return 1\ndef bar():\n    return 2\n';
t('absolute consumer keeps importing side-effect source', { 'a.py': SE, 'b.py': '', 'main.py': 'from a import foo\nprint(foo())\n' }, '@move a.py foo -> b.py', 'ok', (rd) => { assert.ok(/import a as /.test(rd('main.py'))); assert.ok(rd('main.py').includes('from b import foo')); });
t('consumer with other names keeps module import', { 'a.py': SE, 'b.py': '', 'main.py': 'from a import foo, bar\nprint(foo(), bar())\n' }, '@move a.py foo -> b.py', 'ok', (rd) => assert.ok(rd('main.py').includes('from a import bar')));
t('relative consumer keeps importing side-effect source', { 'pkg/__init__.py': '', 'pkg/a.py': SE, 'pkg/b.py': '', 'pkg/c.py': 'from .a import foo\nprint(foo())\n', 'main.py': 'import pkg.c\n' }, '@move pkg/a.py foo -> pkg/b.py', 'ok', (rd) => assert.ok(/from \. import a as /.test(rd('pkg/c.py'))));
t('pure source: no extra import', { 'a.py': LIB2, 'b.py': '', 'main.py': 'from a import foo\nprint(foo())\n' }, '@move a.py foo -> b.py', 'ok', (rd) => assert.equal(rd('main.py'), 'from b import foo\nprint(foo())\n'));
console.log(`v0521 py: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
