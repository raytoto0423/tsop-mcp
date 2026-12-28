// Claude-v058-bugfix-test.mjs — regression tests for V3-01..V3-24 (security containment, TS/Py/Rs semantic guards, audit/daemon).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import {
  ts, applyTsOpsInMemory, computeDiagnosticDelta, executeTransactionOnDisk, evaluatePolicy, globMatch,
  generateReceipt, computeReceiptHash, verifyReceipt,
} from './Gemini-tsop-engine.mjs';
import { installGitHook, auditGitPr } from './Gemini-op-protocol.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk, tokenizeRust, extractRustSymbols } from './Gemini-rsop-adapter.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

let pass = 0, fail = 0;
const pending = [];
const t = (name, fn) => pending.push([name, fn]);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const w = (dir, rel, txt) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), txt, 'utf8'); };
const r = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const runPy = (dir, code) => { const x = spawnSync('python', ['-c', code], { cwd: dir, encoding: 'utf8' }); return { ...x, stdout: (x.stdout || '').trim() }; };
// An adapter may reject by throwing or by returning { ok: false }; either way nothing must be written.
const rejected = (fn, re) => {
  let res;
  try { res = fn(); } catch (e) {
    if (e.name === 'AssertionError') throw e;
    if (re) assert.match(String(e.message), re);
    return;
  }
  assert.equal(res.ok, false, 'expected rejection but op succeeded');
  if (re) assert.match(JSON.stringify(res), re);
};
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const MCP = join(here, 'Gemini-tsop-mcp.mjs');

function runTs(files) {
  const js = {};
  for (const [k, v] of Object.entries(files)) js[k] = ts.transpileModule(v, { fileName: k, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const cache = {};
  const load = (rel) => {
    const k = rel.replace(/^\.\//, '').replace(/\.js$/, '') + (rel.endsWith('.ts') ? '' : '.ts');
    if (cache[k]) return cache[k].exports;
    const m = { exports: {} };
    cache[k] = m;
    vm.runInNewContext(`(function(exports, require, module){\n${js[k]}\n})`, { Math, JSON, Array, Object, Number, String, Error, Boolean, isNaN, parseInt, console })(m.exports, (s) => load(s), m);
    return m.exports;
  };
  return JSON.stringify(load('main.ts').run());
}

// ---------------- V3-01..06 security
t('V3-01 installGitHook rejects traversal in hook name', () => {
  const cage = tmp('v58-01-');
  try {
    mkdirSync(join(cage, 'repo', '.git', 'hooks'), { recursive: true });
    const res = installGitHook(join(cage, 'repo'), { hook: '../../../escaped.sh', force: true });
    assert.equal(res.ok, false);
    assert.ok(!existsSync(join(cage, 'escaped.sh')));
    assert.equal(installGitHook(join(cage, 'repo'), { hook: 'pre-commit' }).ok, true);
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V3-02 protectedPaths applies to project-relative path when subDir is used', () => {
  const dir = tmp('v58-02-');
  try {
    w(dir, '.tsoprc.json', JSON.stringify({ protectedPaths: ['src/auth/**'] }));
    w(dir, 'src/auth/login.ts', 'export function secretAuth(): number { return 1; }\n');
    const res = executeTransactionOnDisk(dir, '@rename auth/login.ts secretAuth -> hackedAuth', { subDir: 'src', useCache: false });
    assert.equal(res.ok, false);
    assert.ok(r(dir, 'src/auth/login.ts').includes('secretAuth'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-03 subDir that escapes the project root is rejected (TS, Py, Rs)', () => {
  const cage = tmp('v58-03-');
  try {
    mkdirSync(join(cage, 'proj'), { recursive: true });
    w(cage, 'outside/secret.ts', 'export const secret = 1;\n');
    w(cage, 'outside/secret.py', 'secret = 1\n');
    assert.throws(() => executeTransactionOnDisk(join(cage, 'proj'), '@rename secret.ts secret -> pwned', { subDir: '../outside', useCache: false }), /escapes/);
    rejected(() => executePythonTransactionOnDisk(join(cage, 'proj'), '@rename secret.py secret -> pwned', { subDir: '../outside' }), /escapes/);
    rejected(() => executeRustTransactionOnDisk(join(cage, 'proj'), '@rename secret.rs secret -> pwned', { subDir: '../outside' }), /escapes/);
    assert.ok(r(cage, 'outside/secret.ts').includes('secret'));
    assert.ok(!r(cage, 'outside/secret.ts').includes('pwned'));
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V3-04 glob matcher is linear time and keeps glob semantics', () => {
  const t0 = Date.now();
  const evil = '**/'.repeat(30) + 'secret.ts';
  assert.equal(globMatch(evil, 'a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/other.ts'), false);
  assert.equal(globMatch(evil, 'a/b/secret.ts'), true);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(globMatch('src/auth/**', 'src/auth/x/y.ts'), true);
  assert.equal(globMatch('src/auth/**', 'src/other/y.ts'), false);
  assert.equal(globMatch('**/*.test.ts', 'a/b/c.test.ts'), true);
  assert.equal(globMatch('*.ts', 'a/b.ts'), false);
  assert.equal(globMatch('src/?.ts', 'src/a.ts'), true);
  const pol = evaluatePolicy({ protectedPaths: [evil] }, { diff: '' }, ['a/b/c/d/e/f/g/h/i/j/k/other.ts']);
  assert.equal(pol.ok, true);
});
t('V3-05 journalPath escaping the project root is rejected before any write', () => {
  const cage = tmp('v58-05-');
  try {
    w(cage, 'proj/.tsoprc.json', JSON.stringify({ journalPath: '../escaped-journal.jsonl' }));
    w(cage, 'proj/a.ts', 'export const x = 1;\n');
    assert.throws(() => executeTransactionOnDisk(join(cage, 'proj'), '@rename a.ts x -> y', { useCache: false }), /journalPath/);
    assert.ok(!existsSync(join(cage, 'escaped-journal.jsonl')));
    assert.ok(r(cage, 'proj/a.ts').includes('x = 1'));
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V3-06 verifyReceipt refuses a receipt whose subDir escapes the project root', () => {
  const cage = tmp('v58-06-');
  try {
    w(cage, 'outside.ts', 'export const ext = 1;\n');
    w(cage, 'proj/a.ts', 'export const x = 1;\n');
    const tx = executeTransactionOnDisk(join(cage, 'proj'), '@rename a.ts x -> y', { useCache: false });
    const tx2 = executeTransactionOnDisk(cage, '@rename outside.ts ext -> ext2', { useCache: false });
    const g1 = generateReceipt(join(cage, 'proj'), { txId: tx.txId });
    const g2 = generateReceipt(cage, { txId: tx2.txId });
    const { receiptHash: _o, ...payload } = g1.receipt;
    payload.subDir = '..';
    payload.changedFiles = ['outside.ts'];
    payload.afterHashes = { 'outside.ts': g2.receipt.afterHashes['outside.ts'] };
    const v = verifyReceipt(join(cage, 'proj'), { receiptObj: { ...payload, receiptHash: computeReceiptHash(payload) } });
    assert.equal(v.ok, false);
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V3-07 MCP tsop_signature rejects intra-line DSL injection', () => {
  const dir = tmp('v58-07-');
  try {
    w(dir, 'a.ts', 'export function f(a: number): number { return a; }\nexport const r = f(1);\n');
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    const call = (args) => JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'a.ts', funcName: 'f', ...args } } });
    const bad = spawnSync(process.execPath, [MCP], { input: `${init}\n${call({ paramDecl: 'b: number = 0) call:(999999' })}\n`, encoding: 'utf8', timeout: 20000 });
    assert.ok(!r(dir, 'a.ts').includes('999999'));
    assert.match(bad.stdout, /unbalanced|must not contain/);
    const good = spawnSync(process.execPath, [MCP], { input: `${init}\n${call({ paramDecl: 'b: number = 0', callArg: 'Math.max(1, 2)' })}\n`, encoding: 'utf8', timeout: 20000 });
    assert.match(r(dir, 'a.ts'), /f\(1, Math\.max\(1, 2\)\)/);
    assert.ok(good.stdout.includes('"id":2'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-08 MCP framing tolerates a lone Content-Type header chunk', () => {
  // Synchronous variant: header block split as two writes cannot be simulated with spawnSync, so feed it as one block with the headers in reverse order.
  const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  const frame = (b, ct) => `${ct ? 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n' : ''}Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`;
  const res = spawnSync(process.execPath, [MCP], { input: frame(init) + frame(body, true), encoding: 'utf8', timeout: 20000 });
  assert.ok(!res.stdout.includes('-32700'));
  assert.ok(res.stdout.includes('"id":2'));
});

// ---------------- V3-09..15 TS-Op
t('V3-09 @rename refuses to hijack a used lib global, but may take an unused lib name', () => {
  const files = { 'main.ts': 'export function check(x: number): boolean { return false; }\nexport function run() { return [check(1), isNaN(NaN)]; }\n' };
  assert.throws(() => applyTsOpsInMemory(files, '@rename main.ts check -> isNaN'), /global/);
  const ok = applyTsOpsInMemory(files, '@rename main.ts check -> validate').afterFiles;
  assert.equal(runTs(files), runTs(ok));
});
t('V3-10 @rename member -> toString/then/toJSON is refused', () => {
  const files = { 'main.ts': 'export class A { fmt(): string { return "X"; } }\nexport function run() { return [new A().fmt(), String(new A())]; }\n' };
  for (const n of ['toString', 'valueOf', 'toJSON', 'then']) assert.throws(() => applyTsOpsInMemory(files, `@rename main.ts A.fmt -> ${n}`), /implicitly/);
  const ok = applyTsOpsInMemory(files, '@rename main.ts A.fmt -> render').afterFiles;
  assert.equal(runTs(files), runTs(ok));
});
t('V3-11 @reorderparam sees destructuring writes and live ESM bindings', () => {
  const a = { 'main.ts': 'let x = 0;\nfunction bump(): number { [x] = [99]; return 1; }\nexport function f(a: number, b: number): [number, number] { return [a, b]; }\nexport function run() { return f(x, bump()); }\n' };
  assert.throws(() => applyTsOpsInMemory(a, '@reorderparam main.ts f b,a'), /evaluation order/);
  const b = {
    'state.ts': 'export let counter = 0;\nexport function bump(): number { counter += 10; return 1; }\n',
    'main.ts': "import { counter, bump } from './state';\nexport function f(a: number, b: number): [number, number] { return [a, b]; }\nexport function run() { return f(counter, bump()); }\n",
  };
  assert.throws(() => applyTsOpsInMemory(b, '@reorderparam main.ts f b,a'), /evaluation order/);
  const c = {
    'state.ts': 'export const base = 5;\nexport function bump(): number { return 1; }\n',
    'main.ts': "import { base, bump } from './state';\nexport function f(a: number, b: number): [number, number] { return [a, b]; }\nexport function run() { return f(base, bump()); }\n",
  };
  const out = applyTsOpsInMemory(c, '@reorderparam main.ts f b,a').afterFiles;
  assert.ok(computeDiagnosticDelta(c, out).ok);
});
t('V3-12 @dropparam refuses getter defaults and constructor parameter properties', () => {
  const f1 = { 'main.ts': 'let log: string[] = [];\nconst obj = { get trap() { log.push("ran"); return 1; } };\nexport function f(unused: number = obj.trap, b: number = 2): number { return b; }\nexport function run() { log = []; const v = f(); return { v, log }; }\n' };
  assert.throws(() => applyTsOpsInMemory(f1, '@dropparam main.ts f unused'), /side effects|user code/);
  const f2 = { 'main.ts': 'export class User { constructor(public id: number, public name: string) {} }\nexport function run() { return JSON.stringify(new User(42, "kim")); }\n' };
  assert.throws(() => applyTsOpsInMemory(f2, '@dropparam main.ts User.constructor id'), /parameter property/);
  const f3 = { 'main.ts': 'export function f(a: number, unused: number = 1): number { return a; }\nexport const r = f(1);\n' };
  assert.ok(computeDiagnosticDelta(f3, applyTsOpsInMemory(f3, '@dropparam main.ts f unused').afterFiles).ok);
});
t('V3-13 @move refuses aliased import of the destination (no silent rebind)', () => {
  const files = {
    'other.ts': 'export const localVal = 999;\n',
    'b.ts': "import { localVal } from './other';\nexport const val = 10;\nexport function getO() { return localVal; }\n",
    'a.ts': "import { val as localVal } from './b';\nexport function f(): number { return localVal + 1; }\n",
    'main.ts': "import { f } from './a';\nexport function run() { return f(); }\n",
  };
  assert.throws(() => applyTsOpsInMemory(files, '@move a.ts f -> b.ts'), /aliased/);
});
t('V3-14 @move keeps BOM and directives first', () => {
  const dir = { 'a.ts': "'use client';\nexport function foo(): number { return 1; }\nexport function useFoo(): number { return foo(); }\n", 'b.ts': "'use client';\nexport const x = 2;\n" };
  const o1 = applyTsOpsInMemory(dir, '@move a.ts foo -> b.ts').afterFiles;
  assert.ok(o1['a.ts'].startsWith("'use client';"));
  assert.match(o1['a.ts'], /^'use client';\nimport \{ foo \} from/);
  const bom = { 'a.ts': '\uFEFFexport function f(): number { return 1; }\nexport function useF(): number { return f(); }\n', 'b.ts': '\uFEFFexport const x = 2;\n' };
  const o2 = applyTsOpsInMemory(bom, '@move a.ts f -> b.ts').afterFiles;
  assert.equal(o2['a.ts'].indexOf('\uFEFF'), 0);
  assert.equal(o2['a.ts'].lastIndexOf('\uFEFF'), 0);
});
t('V3-15 @replace keeps fences in template literals, targets overload implementation, CLI --file keeps \\n', () => {
  const r1 = applyTsOpsInMemory({ 'a.ts': 'export function render(): string { return "old"; }\n' }, '@replace a.ts render\n<<<\nexport function render(): string {\n  return `\n```ts\nconst x = 1;\n```\n`;\n}\n>>>');
  assert.ok(r1.afterFiles['a.ts'].includes('```ts'));
  const outer = applyTsOpsInMemory({ 'a.ts': 'export const q = 1;\n' }, '```\n@replace a.ts q\n<<<\nexport const q = 2;\n>>>\n```');
  assert.match(outer.afterFiles['a.ts'], /q = 2/);
  const f2 = { 'a.ts': 'export class C {\n  calc(x: number): number;\n  calc(x: string): string;\n  calc(x: number | string): number | string { return x; }\n}\n' };
  const r2 = applyTsOpsInMemory(f2, '@replace a.ts C.calc\n<<<\n  calc(x: number | string): number | string { return x; }\n>>>');
  assert.ok(computeDiagnosticDelta(f2, r2.afterFiles).ok);
  assert.equal((r2.afterFiles['a.ts'].match(/calc\(/g) || []).length, 3);
  const dir = tmp('v58-15-');
  try {
    w(dir, 'a.ts', 'export function msg(): string { return "old"; }\n');
    w(dir, 'ops.txt', '@replace a.ts msg\n<<<\nexport function msg(): string { return "line1\\nline2"; }\n>>>\n');
    const cli = spawnSync(process.execPath, [join(here, 'Gemini-tsop-cli.mjs'), 'apply', dir, '--file', join(dir, 'ops.txt'), '--json'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.ok(r(dir, 'a.ts').includes('"line1\\nline2"'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- V3-16..20 Py-Op
t('V3-16 py @move to the same file (./a.py) is rejected, file intact', () => {
  const dir = tmp('v58-16-');
  try {
    w(dir, 'a.py', 'def foo():\n    return 1\n\ndef keep_me():\n    return 42\n');
    rejected(() => executePythonTransactionOnDisk(dir, '@move a.py foo -> ./a.py'), /identical|Source|destination/);
    assert.ok(r(dir, 'a.py').includes('keep_me'));
    const res = executePythonTransactionOnDisk(dir, '@move a.py foo -> ./sub/../b.py');
    assert.ok(res.ok, res.message);
    assert.ok(r(dir, 'b.py').includes('def foo'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-17 py @rename respects parameter / local / comprehension shadowing', () => {
  const dir = tmp('v58-17-');
  try {
    w(dir, 'a.py', 'val = 100\ndef add_one(val):\n    return val + 1\ndef use():\n    return val + 2\ndef comp():\n    return [val for val in range(3)] + [val]\n');
    const before = runPy(dir, 'import a; print(a.add_one(5), a.use(), a.comp())').stdout;
    const res = executePythonTransactionOnDisk(dir, '@rename a.py val -> total', { recordJournal: false });
    assert.ok(res.ok, res.message);
    const src = r(dir, 'a.py');
    assert.match(src, /^total = 100/);
    assert.match(src, /def add_one\(val\):\n    return val \+ 1/);
    assert.match(src, /return total \+ 2/);
    assert.match(src, /\[val for val in range\(3\)\] \+ \[total\]/);
    assert.equal(runPy(dir, 'import a; print(a.add_one(5), a.use(), a.comp())').stdout, before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-17b py @rename refuses global-declared symbols', () => {
  const dir = tmp('v58-17b-');
  try {
    w(dir, 'a.py', 'count = 0\ndef inc():\n    global count\n    count += 1\n');
    rejected(() => executePythonTransactionOnDisk(dir, '@rename a.py count -> total', { recordJournal: false }), /global/);
    assert.ok(r(dir, 'a.py').includes('global count'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-18 py @rename A.close leaves stdlib receivers (io.StringIO, open, literals) alone', () => {
  const dir = tmp('v58-18-');
  try {
    w(dir, 'a.py', 'import io\nclass A:\n    def close(self):\n        return "A"\ndef run():\n    buf = io.StringIO("hi")\n    buf.close()\n    with open(__file__) as fh:\n        fh.close()\n    return A().close()\n');
    const res = executePythonTransactionOnDisk(dir, '@rename a.py A.close -> shutdown', { recordJournal: false });
    assert.ok(res.ok, res.message);
    const src = r(dir, 'a.py');
    assert.ok(src.includes('buf.close()') && src.includes('fh.close()'));
    assert.ok(src.includes('A().shutdown()') && src.includes('def shutdown'));
    assert.equal(runPy(dir, 'import a; print(a.run())').stdout, 'A');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-19 py @addparam A.run does not touch B().run and accepts parenthesised decls', () => {
  const dir = tmp('v58-19-');
  try {
    w(dir, 'a.py', 'class A:\n    def run(self, x):\n        return x\nclass B:\n    def run(self, x):\n        return x * 10\ndef main():\n    return A().run(1) + B().run(2)\n');
    const res = executePythonTransactionOnDisk(dir, '@addparam a.py A.run (y=0) call:5', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.ok(r(dir, 'a.py').includes('A().run(1, 5)') && r(dir, 'a.py').includes('B().run(2)'));
    assert.equal(runPy(dir, 'import a; print(a.main())').stdout, '21');
    const res2 = executePythonTransactionOnDisk(dir, '@addparam a.py B.run (pt=(1, 2))', { recordJournal: false });
    assert.ok(res2.ok, res2.message);
    assert.ok(r(dir, 'a.py').includes('def run(self, x, pt=(1, 2))'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V3-20 py @move refuses import collisions / duplicate defs / module-attr use; rewrites nested imports otherwise', () => {
  const dir = tmp('v58-20-');
  try {
    w(dir, 'dep1.py', 'VAL = 10\n'); w(dir, 'dep2.py', 'VAL = 999\n');
    w(dir, 'a.py', 'from dep1 import VAL\ndef f1():\n    return VAL + 1\ndef dup():\n    return 1\n');
    w(dir, 'b.py', 'from dep2 import VAL\ndef f2():\n    return VAL + 2\ndef dup():\n    return 999\n');
    rejected(() => executePythonTransactionOnDisk(dir, '@move a.py f1 -> b.py', { recordJournal: false }), /conflict|binds/);
    rejected(() => executePythonTransactionOnDisk(dir, '@move a.py dup -> b.py', { recordJournal: false }), /conflict|defines/);
    assert.ok(r(dir, 'a.py').includes('def f1') && r(dir, 'b.py').includes('return 999'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const d2 = tmp('v58-20b-');
  try {
    w(d2, 'a.py', 'def helper_free():\n    return 7\ndef other():\n    return 1\n');
    w(d2, 'b.py', 'X = 1\n');
    w(d2, 'c.py', 'def run_c():\n    from a import helper_free, other\n    return helper_free() + other()\n');
    const res = executePythonTransactionOnDisk(d2, '@move a.py helper_free -> b.py', { recordJournal: false });
    assert.ok(res.ok, res.message);
    assert.equal(runPy(d2, 'import c; print(c.run_c())').stdout, '8');
  } finally { rmSync(d2, { recursive: true, force: true }); }
  const d3 = tmp('v58-20c-');
  try {
    w(d3, 'a.py', 'def foo():\n    return 1\n');
    w(d3, 'b.py', 'X = 1\n');
    w(d3, 'c.py', 'import a\ndef run_c():\n    return a.foo()\n');
    rejected(() => executePythonTransactionOnDisk(d3, '@move a.py foo -> b.py', { recordJournal: false }), /module-attribute/);
  } finally { rmSync(d3, { recursive: true, force: true }); }
});

// ---------------- V3-21..23 Rs-Op
const rustReady = spawnSync('rustc', ['--version'], { encoding: 'utf8' }).status === 0;
t('V3-21 rs @move self-move rejected, and doc comment containing "pub " does not suppress visibility', () => {
  const dir = tmp('v58-21-');
  try {
    w(dir, 'src/lib.rs', 'pub mod a;\npub mod b;\n');
    w(dir, 'src/a.rs', 'pub fn foo() -> i32 { 1 }\npub fn keep_me() -> i32 { 42 }\n');
    rejected(() => executeRustTransactionOnDisk(dir, '@move src/a.rs foo -> ./src/a.rs', { strictCheck: false }), /identical/);
    assert.ok(r(dir, 'src/a.rs').includes('keep_me'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const d2 = tmp('v58-21b-');
  try {
    w(d2, 'src/lib.rs', 'pub mod a;\npub mod b;\n');
    w(d2, 'src/a.rs', '/// Not pub yet\nfn helper() -> i32 { 7 }\npub fn use_h() -> i32 { helper() }\n');
    w(d2, 'src/b.rs', 'pub fn existing() -> i32 { 1 }\n');
    const res = executeRustTransactionOnDisk(d2, '@move src/a.rs helper -> src/b.rs', { strictCheck: rustReady });
    assert.ok(res.ok, JSON.stringify(res).slice(0, 400));
    assert.match(r(d2, 'src/b.rs'), /\/\/\/ Not pub yet\npub fn helper/);
  } finally { rmSync(d2, { recursive: true, force: true }); }
});
t('V3-22 rs @rename: tuple shadow refused, nested impl scoped, same-stem modules not mixed', () => {
  const d1 = tmp('v58-22a-');
  try {
    w(d1, 'src/a.rs', 'pub fn calc() -> i32 { 1 }\n');
    w(d1, 'src/main.rs', 'mod a;\nuse a::calc;\nfn main() { let compute = 5; let (calc, _) = (99, 0); println!("{},{}", calc + a::calc(), compute); }\n');
    rejected(() => executeRustTransactionOnDisk(d1, '@rename src/a.rs calc -> compute', { strictCheck: false }), /ambiguous|binds|refusing/);
    assert.ok(r(d1, 'src/main.rs').includes('let (calc, _)'));
  } finally { rmSync(d1, { recursive: true, force: true }); }
  const d2 = tmp('v58-22b-');
  try {
    w(d2, 'src/main.rs', 'struct A;\nimpl A {\n fn run(&self) -> i32 { 1 }\n fn test(&self) -> i32 {\n  struct Local;\n  impl Local { fn run(&self) -> i32 { 2 } fn c(&self) -> i32 { self.run() } }\n  self.run() + Local.c()\n }\n}\nfn main() { let _ = A.test(); }\n');
    const res = executeRustTransactionOnDisk(d2, '@rename src/main.rs A.run -> go', { strictCheck: rustReady });
    assert.ok(res.ok, JSON.stringify(res).slice(0, 500));
    const src = r(d2, 'src/main.rs');
    assert.ok(src.includes('impl Local { fn run(&self) -> i32 { 2 } fn c(&self) -> i32 { self.run() } }'));
    assert.ok(src.includes('self.go() + Local.c()'));
  } finally { rmSync(d2, { recursive: true, force: true }); }
  const d3 = tmp('v58-22c-');
  try {
    w(d3, 'src/v1/mod.rs', 'pub mod util;\n'); w(d3, 'src/v2/mod.rs', 'pub mod util;\n');
    w(d3, 'src/v1/util.rs', 'pub fn calc() -> i32 { 1 }\n'); w(d3, 'src/v2/util.rs', 'pub fn calc() -> i32 { 2 }\n');
    w(d3, 'src/lib.rs', 'pub mod v1;\npub mod v2;\nuse crate::v1::util::calc as c1;\nuse crate::v2::util::calc as c2;\npub fn both() -> i32 { c1() + c2() + crate::v2::util::calc() }\n');
    const res = executeRustTransactionOnDisk(d3, '@rename src/v1/util.rs calc -> compute', { strictCheck: false, dryRun: true });
    assert.ok(res.diff.includes('v1::util::compute'));
    assert.ok(!res.diff.includes('v2::util::compute'));
  } finally { rmSync(d3, { recursive: true, force: true }); }
});
t('V3-23 rs @addparam scoped to the target module, tuple/fn types accepted, emoji lexing, impl path', () => {
  assert.ok(!tokenizeRust("pub fn e() -> char { '🦀' }").some((x) => x.type === 'lifetime' && x.text === "'"));
  assert.ok(tokenizeRust("pub fn e() -> char { '🦀' }").some((x) => x.type === 'char' && x.text === "'🦀'"));
  assert.ok(tokenizeRust("fn f<'a>(x: &'a str) -> &'a str { x }").some((x) => x.type === 'lifetime' && x.text === "'a"));
  assert.ok(extractRustSymbols('impl models::User { pub fn id(&self) -> i32 { 1 } }').symbols.some((s) => s.name === 'User.id'));
  const dir = tmp('v58-23-');
  try {
    w(dir, 'src/a.rs', 'pub fn calc(x: i32) -> i32 { x + 1 }\n');
    w(dir, 'src/b.rs', 'pub fn calc(x: i32) -> i32 { x * 10 }\npub fn use_b() -> i32 { calc(2) }\n');
    w(dir, 'src/lib.rs', 'pub mod a;\npub mod b;\npub fn use_a() -> i32 { a::calc(1) }\n');
    const r1 = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (y: i32) call:5', { strictCheck: rustReady });
    assert.ok(r1.ok, JSON.stringify(r1).slice(0, 500));
    assert.ok(r(dir, 'src/lib.rs').includes('a::calc(1, 5)'));
    assert.ok(r(dir, 'src/b.rs').includes('calc(2)') && !r(dir, 'src/b.rs').includes('calc(2, 5)'));
    const r2 = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (pt: (i32, i32)) call:(1, 2)', { strictCheck: rustReady });
    assert.ok(r2.ok, JSON.stringify(r2).slice(0, 500));
    assert.ok(r(dir, 'src/a.rs').includes('pt: (i32, i32)'));
    const r3 = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (f: fn(i32) -> i32) call:|v| v', { strictCheck: false });
    assert.ok(r3.ok, JSON.stringify(r3).slice(0, 500));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- V3-24 audit + daemon
function gitInit(dir) {
  for (const a of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T']]) spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
}
t('V3-24a auditGitPr: corrupt receipt fails, Korean filenames and monorepo subdirs are covered', () => {
  const g = tmp('v58-24-');
  try {
    gitInit(g);
    w(g, 'a.ts', 'export const x = 1;\n'); w(g, '한글.ts', 'export const k = 1;\n'); w(g, 'packages/app/s.ts', 'export const s = 1;\n');
    spawnSync('git', ['add', '.'], { cwd: g }); spawnSync('git', ['commit', '-m', 'init'], { cwd: g });
    const txA = executeTransactionOnDisk(g, '@rename a.ts x -> y', { useCache: false });
    generateReceipt(g, { txId: txA.txId, writeFile: true });
    writeFileSync(join(g, '.tsop', 'receipts', 'bad.json'), '{not json', 'utf8');
    const bad = auditGitPr(g, { minCoverage: 100 });
    assert.equal(bad.ok, false);
    rmSync(join(g, '.tsop', 'receipts', 'bad.json'));
    const txK = executeTransactionOnDisk(g, '@rename 한글.ts k -> m', { useCache: false });
    generateReceipt(g, { txId: txK.txId, writeFile: true });
    const kor = auditGitPr(g, { minCoverage: 100 });
    assert.equal(kor.ok, true, JSON.stringify(kor.counts));
    const sub = join(g, 'packages', 'app');
    const txS = executeTransactionOnDisk(sub, '@rename s.ts s -> t', { useCache: false });
    generateReceipt(sub, { txId: txS.txId, writeFile: true });
    const mono = auditGitPr(sub, { minCoverage: 100 });
    assert.equal(mono.coveragePct, 100, JSON.stringify(mono.counts));
  } finally { rmSync(g, { recursive: true, force: true }); }
});
t('V3-24b daemon: split UTF-8, request id on errors, burst of clients, rootDir containment', async () => {
  const dir = tmp('v58-24d-');
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\tsop-v58-${process.pid}-${Date.now()}` : join(tmpdir(), `tsop-v58-${process.pid}.sock`);
  w(dir, '한글.ts', 'export const 값 = 1;\n');
  const d = await startDaemonServer({ rootDir: dir, endpoint, idleMs: 60000 });
  try {
    const net = await import('node:net');
    const req = Buffer.from(JSON.stringify({ id: 'req_u', method: 'inspect', params: { file: '한글.ts', symbol: '값' } }) + '\n', 'utf8');
    const idx = req.indexOf(Buffer.from('한', 'utf8'));
    const resp = await new Promise((res, rej) => {
      const s = net.createConnection(endpoint);
      let out = '';
      s.on('connect', () => { s.write(req.subarray(0, idx + 1)); setTimeout(() => s.write(req.subarray(idx + 1)), 30); });
      s.on('data', (c) => { out += c.toString('utf8'); if (out.includes('\n')) { s.end(); res(JSON.parse(out.trim())); } });
      s.on('error', rej);
    });
    assert.equal(resp.id, 'req_u');
    assert.ok(!resp.error, resp.error);
    const err = await new Promise((res, rej) => {
      const s = net.createConnection(endpoint);
      let out = '';
      s.on('connect', () => s.write(JSON.stringify({ id: 'req_bad', method: 'nope' }) + '\n'));
      s.on('data', (c) => { out += c.toString('utf8'); if (out.includes('\n')) { s.end(); res(JSON.parse(out.trim())); } });
      s.on('error', rej);
    });
    assert.equal(err.id, 'req_bad');
    assert.ok(err.error);
    const burst = await Promise.allSettled(Array.from({ length: 40 }, () => callDaemon(endpoint, 'ping', {})));
    assert.equal(burst.filter((x) => x.status === 'fulfilled' && x.value?.ok).length, 40);
    await assert.rejects(() => callDaemon(endpoint, 'map', { rootDir: join(dir, '..') }), /outside the daemon root/);
  } finally { await d.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, fn] of pending) {
  try { await fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, '\n  ', String(e.stack || e.message).slice(0, 700)); }
}
console.log(`\n${fail === 0 ? 'ALL' : pass + '/' + (pass + fail)} ${fail === 0 ? pass + ' PASSED' : 'PASSED'}`);
process.exit(fail ? 1 : 0);
