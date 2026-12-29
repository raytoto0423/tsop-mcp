// v0.6.6 Py-Op regression tests — Korean/emoji/odd line separators/BOM (real python execution)
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { undoTransactionOnDisk } from './Gemini-tsop-engine.mjs';

let pass = 0, fail = 0;
function t(name, files, fn) {
  const d = mkdtempSync(join(tmpdir(), 'v066py-'));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(d, k), Buffer.from(v, 'utf8'));
  try { fn(d, (ops, o = {}) => executePythonTransactionOnDisk(d, ops, { recordJournal: false, ...o }), (f) => readFileSync(join(d, f))); pass++; console.log('  ok  ', name); }
  catch (e) { fail++; console.log('  FAIL', name, String(e.message).split('\n')[0]); }
  finally { rmSync(d, { recursive: true, force: true }); }
}
const B = (s) => Buffer.from(s, 'utf8');
const SEPS = { FF: '\f', VT: '\v', FS: '\x1c', NEL: '\x85', LS: '\u2028', PS: '\u2029' };
for (const [nm, ch] of Object.entries(SEPS)) for (const eol of ['\n', '\r\n']) {
  const src = ['def calc(x):', '    return x', `v = "${ch}" + str(calc(1)) + "한글🚀"`, 'w = calc(2)', ''].join(eol);
  t(`${nm} inside string (${JSON.stringify(eol)}) renames the right tokens`, { 'a.py': src, 'b.py': 'from a import calc\nx = "한글" + str(calc(3))\n' }, (d, run, rd) => {
    const r = run('@rename a.py calc -> total'); assert.equal(r.ok, true, r.message);
    assert.equal(rd('a.py').toString('utf8'), src.replace(/calc/g, 'total'));
    assert.equal(rd('b.py').toString('utf8'), 'from a import total\nx = "한글" + str(total(3))\n');
  });
}
t('rename + rename back is byte-identical on mixed Korean/emoji/FF/LS file', { 'a.py': 'def 계산(x):\r\n    return x\r\ns = "\f\u2028🚀한글" + str(계산(1)) # 주석 계산\r\nt = f"{계산(2)}끝"\r\n' }, (d, run, rd) => {
  const before = rd('a.py'); assert.equal(run('@rename a.py 계산 -> total').ok, true);
  assert.equal(run('@rename a.py total -> 계산').ok, true); assert.ok(rd('a.py').equals(before));
});
t('UTF-8 BOM file: rename succeeds and the BOM is kept', { 'a.py': '\ufeffdef calc(x):\n    return x\nprint("한글", calc(1))\n' }, (d, run, rd) => {
  const r = run('@rename a.py calc -> total'); assert.equal(r.ok, true, r.message);
  const out = rd('a.py'); assert.deepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(out.toString('utf8'), '\ufeffdef total(x):\n    return x\nprint("한글", total(1))\n');
});
t('UTF-8 BOM file: undo restores bytes exactly (BOM included, not blocked as external edit)', { 'a.py': '\ufeffdef calc(x):\r\n    return x\r\nprint("한글", calc(1))\r\n' }, (d, run, rd) => {
  const before = rd('a.py'); const r = run('@rename a.py calc -> total', { recordJournal: true }); assert.equal(r.ok, true, r.message);
  const u = undoTransactionOnDisk(d, {}); assert.equal(u.ok, true, u.error || u.message); assert.ok(rd('a.py').equals(before));
});
t('shadowed Korean name stays a safe reject or exact rename (never silent corruption)', { 'a.py': 'def 값(x):\n    return x\ndef f(값):\n    return 값\nprint("한글", 값(1))\n' }, (d, run, rd) => {
  const r = run('@rename a.py 값 -> total');
  if (r.ok) assert.equal(rd('a.py').toString('utf8'), 'def total(x):\n    return x\ndef f(값):\n    return 값\nprint("한글", total(1))\n');
});
t('nested f-string format spec: full rename or safe reject, never a half-renamed file', { 'a.py': 'def old(): return 1\nx = f"한😀{old():{old()}}"\n' }, (d, run, rd) => {
  const before = rd('a.py'); const r = run('@rename a.py old -> fresh');
  if (r.ok) assert.equal(rd('a.py').toString('utf8'), 'def fresh(): return 1\nx = f"한😀{fresh():{fresh()}}"\n');
  else assert.ok(rd('a.py').equals(before));
});
console.log(`v066 py: ${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
