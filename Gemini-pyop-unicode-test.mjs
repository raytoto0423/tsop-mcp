// Gemini-pyop-unicode-test.mjs — Regression suite for Py-Op UTF-8 byte-vs-char offset bug
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  planPythonTransactionOnDisk,
  executePythonTransactionOnDisk,
  buildPythonSymbolMap,
} from './Gemini-pyop-adapter.mjs';

const work = mkdtempSync(join(tmpdir(), 'tsop-pyop-utf8-'));

try {
  // Case 1: Top-level @rename with Korean + emoji before symbol on same line (previous silent corruption / syntax break)
  writeFileSync(
    join(work, 'app.py'),
    [
      'def foo(x):',
      '    return x + 1',
      '',
      'msg = "한글테스트" + str(foo(10)) + " trailing_string_that_used_to_corrupt_silently"',
      'emoji_msg = "🚀🔥한글" + str(foo(20)) + "끝"',
      'def 함수이름(값):',
      '    return foo(값) + 1',
      '',
      'class Engine:',
      '    def run(self, v):',
      '        return ("기출DB", foo(v))',
      '',
    ].join('\n'),
    'utf8'
  );

  writeFileSync(
    join(work, 'caller.py'),
    [
      'from app import foo, Engine, 함수이름',
      'import app as 앱모듈',
      '',
      'def execute():',
      '    a = ("시험지앱", foo(3), "한글끝")',
      '    b = ("모듈호출", 앱모듈.foo(4), "뒤쪽텍스트")',
      '    eng = Engine()',
      '    c = ("메서드호출", eng.run(5), "완료")',
      '    d = ("한글함수", 함수이름(6))',
      '    return a, b, c, d',
      '',
    ].join('\n'),
    'utf8'
  );

  // 1a. Symbol map
  const mapRes = buildPythonSymbolMap(work);
  assert.equal(mapRes.ok, true);
  assert.match(mapRes.symbolMap, /def foo\(x\)/);
  assert.match(mapRes.symbolMap, /def 함수이름\(값\)/);

  // 1b. @rename top-level foo -> bar (dryRun plan first, then apply)
  const plan1 = planPythonTransactionOnDisk(work, '@rename app.py foo -> bar');
  assert.equal(plan1.ok, true, plan1.message);
  assert.equal(plan1.canApply, true);

  const exec1 = executePythonTransactionOnDisk(work, '@rename app.py foo -> bar', { recordJournal: false });
  assert.equal(exec1.ok, true, exec1.message);

  const appAfter1 = readFileSync(join(work, 'app.py'), 'utf8');
  const callerAfter1 = readFileSync(join(work, 'caller.py'), 'utf8');

  assert.match(appAfter1, /def bar\(x\):/);
  assert.match(appAfter1, /msg = "한글테스트" \+ str\(bar\(10\)\) \+ " trailing_string_that_used_to_corrupt_silently"/);
  assert.match(appAfter1, /emoji_msg = "🚀🔥한글" \+ str\(bar\(20\)\) \+ "끝"/);
  assert.match(appAfter1, /return bar\(값\) \+ 1/);
  assert.match(appAfter1, /return \("기출DB", bar\(v\)\)/);

  assert.match(callerAfter1, /from app import bar, Engine, 함수이름/);
  assert.match(callerAfter1, /a = \("시험지앱", bar\(3\), "한글끝"\)/);
  assert.match(callerAfter1, /b = \("모듈호출", 앱모듈\.bar\(4\), "뒤쪽텍스트"\)/);

  // 2. @rename class method Engine.run -> process (tests find_attr_token with Korean before attr)
  const exec2 = executePythonTransactionOnDisk(work, '@rename app.py Engine.run -> process', { recordJournal: false });
  assert.equal(exec2.ok, true, exec2.message);
  const appAfter2 = readFileSync(join(work, 'app.py'), 'utf8');
  const callerAfter2 = readFileSync(join(work, 'caller.py'), 'utf8');
  assert.match(appAfter2, /def process\(self, v\):/);
  assert.match(callerAfter2, /c = \("메서드호출", eng\.process\(5\), "완료"\)/);

  // 3. @addparam with Korean before call site (tests find_call_close_paren with Korean before call)
  const exec3 = executePythonTransactionOnDisk(work, '@addparam app.py bar (scale=1) call:2', { recordJournal: false });
  assert.equal(exec3.ok, true, exec3.message);
  const appAfter3 = readFileSync(join(work, 'app.py'), 'utf8');
  const callerAfter3 = readFileSync(join(work, 'caller.py'), 'utf8');
  assert.match(appAfter3, /def bar\(x, scale=1\):/);
  assert.match(appAfter3, /msg = "한글테스트" \+ str\(bar\(10, 2\)\) \+ " trailing_string_that_used_to_corrupt_silently"/);
  assert.match(appAfter3, /emoji_msg = "🚀🔥한글" \+ str\(bar\(20, 2\)\) \+ "끝"/);
  assert.match(callerAfter3, /a = \("시험지앱", bar\(3, 2\), "한글끝"\)/);
  assert.match(callerAfter3, /b = \("모듈호출", 앱모듈\.bar\(4, 2\), "뒤쪽텍스트"\)/);

  // 4. @rename Korean identifier (함수이름 -> 새함수)
  const exec4 = executePythonTransactionOnDisk(work, '@rename app.py 함수이름 -> 새함수', { recordJournal: false });
  assert.equal(exec4.ok, true, exec4.message);
  const appAfter4 = readFileSync(join(work, 'app.py'), 'utf8');
  const callerAfter4 = readFileSync(join(work, 'caller.py'), 'utf8');
  assert.match(appAfter4, /def 새함수\(값\):/);
  assert.match(callerAfter4, /from app import bar, Engine, 새함수/);
  assert.match(callerAfter4, /d = \("한글함수", 새함수\(6\)\)/);

  console.log('ALL 4 PY-OP UNICODE/KOREAN/EMOJI REGRESSION CASES PASSED!');
} finally {
  rmSync(work, { recursive: true, force: true });
}
