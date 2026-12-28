#!/usr/bin/env node
// Gemini-minimal-repros-v8.mjs — 50 Deterministic Minimal Reproducers (V8-01 .. V8-50)
// Run against isolated copy of commit a52b80d (post-V7).
// Each test prints [REPRO] when the bug still exists and [FIXED] once resolved.

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import {
  ts,
  applyTsOpsInMemory,
  executeTransactionOnDisk,
  clearProjectDiskCache,
  clearSessionCache,
} from './Gemini-tsop-engine.mjs';
import {
  defaultRegistry,
  auditGitPr,
  installGitHook,
  validateReceiptSchema,
} from './Gemini-op-protocol.mjs';
import {
  executePythonTransactionOnDisk,
  parsePyOps,
} from './Gemini-pyop-adapter.mjs';
import {
  executeRustTransactionOnDisk,
  extractRustSymbols,
  runRustCompileCheck,
  parseRsOps,
} from './Gemini-rsop-adapter.mjs';
import {
  startDaemonServer,
  getDaemonStatus,
  getDaemonEndpoint,
} from './Gemini-tsop-daemon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, 'Gemini-tsop-cli.mjs');
const MCP_PATH = join(__dirname, 'Gemini-tsop-mcp.mjs');

function mkProj(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v8r-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function cleanup(dir) {
  try {
    clearProjectDiskCache();
    clearSessionCache();
    rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

function safeTsExec(dir, ops, opts = {}) {
  try { return executeTransactionOnDisk(dir, ops, opts); }
  catch (e) { return { ok: false, threw: true, error: e.message, message: e.message }; }
}

function runTsRuntime(files, entryFile) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v8rt-'));
  try {
    for (const [rel, code] of Object.entries(files)) {
      const out = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const full = join(dir, rel.replace(/\.tsx?$/, '.js'));
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, out, 'utf8');
    }
    const r = spawnSync(process.execPath, [join(dir, entryFile.replace(/\.tsx?$/, '.js'))], { encoding: 'utf8', timeout: 8000 });
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPyRuntime(files, entryCode) {
  const dir = mkdtempSync(join(tmpdir(), 'tsop-v8py-'));
  try {
    for (const [rel, code] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, code, 'utf8');
    }
    const r = spawnSync('python', ['-c', entryCode], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 8000,
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function callMcpTool(toolName, args) {
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v8', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } }),
  ].join('\n') + '\n';
  const r = spawnSync(process.execPath, [MCP_PATH], { input: reqs, encoding: 'utf8', timeout: 10000 });
  const lines = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const msg = lines.find((m) => m.id === 2);
  const body = msg?.result?.content?.[0]?.text ? JSON.parse(msg.result.content[0].text) : null;
  return { msg, body };
}

const cases = [
  // --- Policy / Receipts / Audit / Polyglot ---
  ['V8-01', 'Policy: unclosed template literal in file A diff hunk swallows forbidTsIgnore & forbidExplicitAny in file B', async () => {
    const dir = mkProj({
      '.tsoprc.json': JSON.stringify({ forbidTsIgnore: true, forbidExplicitAny: true }),
      'a.ts': 'export function makeMsg() {\n  return `line1\nline2`;\n}\n',
      'b.ts': 'export function calc(x: number) {\n  return x + 1;\n}\n',
    });
    try {
      const ops = [
        '@replace a.ts makeMsg', '<<<', 'export function makeMsg() {', '  return `changed1', 'line2`;', '}', '>>>',
        '@replace b.ts calc', '<<<', 'export function calc(x: any) {', '  // @ts-ignore', '  return x + 1;', '}', '>>>',
      ].join('\n');
      const res = safeTsExec(dir, ops, { dryRun: true });
      return res.ok === true; // bug reproduces when policy fails to block
    } finally { cleanup(dir); }
  }],

  ['V8-02', 'Policy: forbidTsIgnore bypassed when @ts-ignore is added inside an existing multi-line block comment', async () => {
    const dir = mkProj({
      '.tsoprc.json': JSON.stringify({ forbidTsIgnore: true }),
      'a.ts': 'export function f() {\n  /*\n   * note\n   */\n  return 1;\n}\n',
    });
    try {
      const ops = '@replace a.ts f\n<<<\nexport function f() {\n  /*\n   * @ts-ignore\n   * note\n   */\n  return 1;\n}\n>>>';
      const res = safeTsExec(dir, ops, { dryRun: true });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-03', 'Protocol: validateReceiptSchema accepts Array hashes, NaN/negative error counts, and non-base64 signature', async () => {
    const v = validateReceiptSchema({
      schema: 'op-verification-receipt/v1',
      language: 'typescript',
      txId: 'tx_1234',
      timestamp: '2026-01-01T00:00:00Z',
      ops: [],
      changedFiles: [],
      beforeHashes: [],
      afterHashes: [],
      compilerCheck: { baselineErrors: NaN, newTypeErrors: -5, passed: true },
      receiptHash: 'a'.repeat(64),
      signature: { alg: 'Ed25519', keyId: '0123456789abcdef', sig: '!'.repeat(64) },
    });
    return v.valid === true;
  }],

  ['V8-04', 'Audit: auditGitPr silently returns NON_COMPLIANT with minCoverage=NaN instead of rejecting invalid minCoverage', async () => {
    const dir = mkProj({ 'a.ts': 'export const x = 1;\n' });
    try {
      spawnSync('git', ['init'], { cwd: dir });
      spawnSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      spawnSync('git', ['add', '.'], { cwd: dir });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });
      const r = auditGitPr(dir, { minCoverage: 'abc' });
      return r.status === 'NON_COMPLIANT' && Number.isNaN(r.minCoverage);
    } finally { cleanup(dir); }
  }],

  ['V8-05', 'Protocol: installGitHook fails on Git worktree/submodule where .git is a gitdir pointer file', async () => {
    const dir = mkProj({});
    const realGit = join(dir, 'realgit');
    const wt = join(dir, 'wt');
    try {
      mkdirSync(join(realGit, 'hooks'), { recursive: true });
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, '.git'), `gitdir: ${realGit.replace(/\\/g, '/')}\n`, 'utf8');
      const res = installGitHook(wt, { hook: 'pre-commit' });
      return !res.ok;
    } finally { cleanup(dir); }
  }],

  ['V8-06', 'Polyglot: _splitOpsByLanguage misclassifies `@organize * // ... b.py` as python via trailing comment token', async () => {
    const dir = mkProj({
      'a.ts': 'import { unused } from "./u";\nexport const x = 1;\n',
      'u.ts': 'export const unused = 2;\n',
      'b.py': 'def f(): pass\n',
    });
    try {
      const res = defaultRegistry.planPolyglot(dir, '@organize * // clean up imports unlike b.py\n');
      return !res.ok;
    } catch {
      return true;
    } finally { cleanup(dir); }
  }],

  // --- TS-Op Parser / Rename / Signature / Move ---
  ['V8-07', 'TS parser: parseAddParamLine breaks on `{...}` inside template expression `${({ a: 1 }).a}`', async () => {
    try {
      const { afterFiles } = applyTsOpsInMemory(
        { 'a.ts': 'export function greet(name: string) { return name; }\nexport const r = greet("hi");\n' },
        '@addparam a.ts greet (tag: string = `${({ a: 1 }).a}`) call:"ok"'
      );
      return !afterFiles['a.ts'].includes('tag: string');
    } catch { return true; }
  }],

  ['V8-08', 'TS parser: parseAddParamLine breaks on `)` inside block comment `/* ) */` in paramDecl', async () => {
    try {
      const { afterFiles } = applyTsOpsInMemory(
        { 'a.ts': 'export function f(a: number) { return a; }\nexport const r = f(1);\n' },
        '@addparam a.ts f (b: number /* ) */ = 2) call:3'
      );
      return !afterFiles['a.ts'].includes('/* ) */');
    } catch { return true; }
  }],

  ['V8-09', 'TS parser: parseAddParamLine rejects ES private method name `C.#helper`', async () => {
    try {
      const { afterFiles } = applyTsOpsInMemory(
        { 'a.ts': 'export class C { #helper(x: number) { return x; } run() { return this.#helper(1); } }\n' },
        '@addparam a.ts C.#helper (y: number) call:2'
      );
      return !afterFiles['a.ts'].includes('this.#helper(1, 2)');
    } catch { return true; }
  }],

  ['V8-10', 'TS parser: applyTsOpsInMemory fails on trailing `// comment` in @reorderparam and @replace', async () => {
    let f1 = false, f2 = false;
    try {
      applyTsOpsInMemory({ 'a.ts': 'export function sub(a: number, b: number) { return a - b; }\n' }, '@reorderparam a.ts sub b,a // swap');
    } catch { f1 = true; }
    try {
      applyTsOpsInMemory({ 'a.ts': 'export function foo() { return 1; }\n' }, '@replace a.ts foo // update\n<<<\nexport function foo() { return 2; }\n>>>');
    } catch { f2 = true; }
    return f1 || f2;
  }],

  ['V8-11', 'TS @rename: falsely rejects C.foo -> bar because unrelated lexical variable `bar` exists in scope', async () => {
    try {
      const { afterFiles } = applyTsOpsInMemory(
        { 'a.ts': 'export const bar = 100;\nexport class C { foo() { return 1; } }\nexport function run(c: C) { return c.foo() + bar; }\n' },
        '@rename a.ts C.foo -> bar'
      );
      return !afterFiles['a.ts'].includes('c.bar() + bar');
    } catch { return true; }
  }],

  ['V8-12', 'TS @rename: silently merges unrelated `get foo()` with sibling `set bar(v)` in same class (0 TS errors)', async () => {
    const dir = mkProj({
      'a.ts': 'export class Box { _a = 1; _b = 2; get foo() { return this._a; } set bar(v: number) { this._b = v; } }\n',
    });
    try {
      const res = safeTsExec(dir, '@rename a.ts Box.foo -> bar', { dryRun: true });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-13', 'TS @rename: silently merges distinct interface methods I.foo and I.bar into overloaded bar (0 TS errors)', async () => {
    const dir = mkProj({
      'a.ts': 'export interface I { foo(x: number): number; bar(x: string): string; }\nexport function u(i: I) { return [i.foo(1), i.bar("a")]; }\n',
    });
    try {
      const res = safeTsExec(dir, '@rename a.ts I.foo -> bar', { dryRun: true });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-14', 'TS @rename: C.#a -> b (becomes #b) does not detect collision with existing sibling #b under strictCheck:false', async () => {
    const dir = mkProj({ 'a.ts': 'export class C { #a = 1; #b = 2; get() { return this.#a + this.#b; } }\n' });
    try {
      const res = safeTsExec(dir, '@rename a.ts C.#a -> b', { dryRun: true, strictCheck: false });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-15', 'TS @rename: does not reject JS/TS reserved keyword `return` as top-level newName', async () => {
    const dir = mkProj({ 'a.ts': 'export function foo() { return 1; }\n' });
    try {
      const res = safeTsExec(dir, '@rename a.ts foo -> return', { dryRun: true, strictCheck: false });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-16', 'TS @dropparam: unparenthesized arrow `const f = x => 42` breaks syntax (`=> 42` instead of `() => 42`)', async () => {
    const dir = mkProj({ 'a.ts': 'export const f = x => 42;\nexport const y = f(1);\n' });
    try {
      const res = safeTsExec(dir, '@dropparam a.ts f x', { dryRun: true });
      return !(res.ok && res.diff.includes('() => 42'));
    } finally { cleanup(dir); }
  }],

  ['V8-17', 'TS @dropparam: silently drops default `{ [obj.g]() {} }` eliminating getter side effect at runtime', async () => {
    const beforeFiles = {
      'a.ts': 'let hits = 0;\nconst obj = { get g() { hits++; return "k"; } };\nexport function f(a: number, b: any = { [obj.g]() {} }) { return a; }\nf(1);\nconsole.log(hits);\n',
    };
    const dir = mkProj(beforeFiles);
    try {
      const res = safeTsExec(dir, '@dropparam a.ts f b');
      if (!res.ok) return false;
      const afterOut = runTsRuntime({ 'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8') }, 'a.ts');
      return afterOut.stdout !== '1';
    } finally { cleanup(dir); }
  }],

  ['V8-18', 'TS @addparam: appends new param AFTER `...rest` (invalid TS1014, unguarded under strictCheck:false)', async () => {
    const dir = mkProj({ 'a.ts': 'export function f(a: number, ...rest: number[]) { return a + rest.length; }\n' });
    try {
      const res = safeTsExec(dir, '@addparam a.ts f (b: number) call:1', { dryRun: true, strictCheck: false });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-19', 'TS @move: breaks dynamic `await import("./a")` consumer at runtime with 0 TS errors', async () => {
    const beforeFiles = {
      'a.ts': 'export function foo() { return 42; }\nexport const other = 1;\n',
      'b.ts': 'export const y = 2;\n',
      'main.ts': 'async function run() { const m: any = await import("./a"); console.log(m.foo()); }\nrun();\n',
    };
    const dir = mkProj(beforeFiles);
    try {
      const res = safeTsExec(dir, '@move a.ts foo -> b.ts');
      if (!res.ok) return false;
      const afterOut = runTsRuntime({
        'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8'),
        'b.ts': readFileSync(join(dir, 'b.ts'), 'utf8'),
        'main.ts': readFileSync(join(dir, 'main.ts'), 'utf8'),
      }, 'main.ts');
      return afterOut.status !== 0 || afterOut.stdout !== '42';
    } finally { cleanup(dir); }
  }],

  ['V8-20', 'TS @move: allows absolute destinations `/abs_escape.ts` and `C:/evil.ts`', async () => {
    const dir = mkProj({ 'a.ts': 'export const x = 1;\n' });
    try {
      const r1 = safeTsExec(dir, '@move a.ts x -> /abs_escape.ts', { dryRun: true });
      const r2 = safeTsExec(dir, '@move a.ts x -> C:/evil.ts', { dryRun: true });
      return r1.ok === true || r2.ok === true;
    } finally { cleanup(dir); }
  }],

  // --- Py-Op Parser / Rename / AddParam / Move ---
  ['V8-21', 'Py parser: parsePyAddParamLine breaks on triple-quoted string containing inner quote and `)`', async () => {
    try {
      const ops = parsePyOps('@addparam a.py fn (s: str = """a " ) b""") call:"ok"');
      return ops[0].paramDecl !== 's: str = """a " ) b"""' || ops[0].callArg !== '"ok"';
    } catch { return true; }
  }],

  ['V8-22', 'Py @rename: @property + @val.setter fails to rename `@val.setter` -> NameError at runtime', async () => {
    const dir = mkProj({
      'a.py': 'class Box:\n    def __init__(self, v): self._v = v\n    @property\n    def val(self): return self._v\n    @val.setter\n    def val(self, v): self._v = v\nb = Box(1)\nb.val = 42\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py Box.val -> amount');
      if (!res.ok) return false;
      const rt = runPyRuntime({ 'a.py': readFileSync(join(dir, 'a.py'), 'utf8') }, 'import a; print(a.b.amount)');
      return rt.status !== 0 || rt.stdout !== '42';
    } finally { cleanup(dir); }
  }],

  ['V8-23', 'Py @rename: class_descendants matches by simple name across modules and corrupts unrelated `b.Child(b.Foo).self.run()`', async () => {
    const dir = mkProj({
      'a.py': 'class Foo:\n    def run(self): return "A"\n',
      'b.py': 'class Foo:\n    def run(self): return "B"\nclass Child(Foo):\n    def call_it(self): return self.run()\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py Foo.run -> exec_it');
      if (!res.ok) return false;
      const rt = runPyRuntime({
        'a.py': readFileSync(join(dir, 'a.py'), 'utf8'),
        'b.py': readFileSync(join(dir, 'b.py'), 'utf8'),
      }, 'import a, b; print(a.Foo().exec_it(), b.Child().call_it())');
      return rt.status !== 0 || rt.stdout !== 'A B';
    } finally { cleanup(dir); }
  }],

  ['V8-24', 'Py @rename: shadowed_name_ids ignores method annotations in class scope -> rebinds `x: Foo` from Container.Foo to Bar', async () => {
    const dir = mkProj({
      'a.py': 'class Foo: pass\nclass Container:\n    Foo = int\n    def m(self, x: Foo) -> Foo: return x\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py Foo -> Bar');
      if (!res.ok) return false;
      const rt = runPyRuntime({ 'a.py': readFileSync(join(dir, 'a.py'), 'utf8') }, 'import a; print(a.Container.m.__annotations__["x"] is int)');
      return rt.status !== 0 || rt.stdout !== 'True';
    } finally { cleanup(dir); }
  }],

  ['V8-25', 'Py @rename: falsely aborts because an unrelated file (not importing a.py) declares `global val`', async () => {
    const dir = mkProj({
      'a.py': 'val = 1\ndef get(): return val\n',
      'unrelated.py': 'val = 99\ndef bump():\n    global val\n    val += 1\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py val -> total', { dryRun: true });
      return !res.ok;
    } finally { cleanup(dir); }
  }],

  ['V8-26', 'Py @rename: does not reject Python reserved keyword `class` via keyword.iskeyword()', async () => {
    const dir = mkProj({ 'a.py': 'def foo(): return 1\n' });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> class', { dryRun: true, strictCheck: false });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-27', 'Py @rename: leaves stale name in `__all__ = ["foo"]` -> `from a import *` crashes with AttributeError', async () => {
    const dir = mkProj({ 'a.py': '__all__ = ["foo"]\ndef foo(): return 42\n' });
    try {
      const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
      if (!res.ok) return false;
      const rt = runPyRuntime({ 'a.py': readFileSync(join(dir, 'a.py'), 'utf8') }, 'from a import *; print(bar())');
      return rt.status !== 0 || rt.stdout !== '42';
    } finally { cleanup(dir); }
  }],

  ['V8-28', 'Py @rename: classify_receiver rejects explicit 2-arg `super(Sub, self).run()` and dotted annotation `x: m.MyClass`', async () => {
    const dir1 = mkProj({
      'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def go(self): return super(Sub, self).run()\nclass Unrelated:\n    def run(self): return 2\n',
    });
    const dir2 = mkProj({
      'm.py': 'class MyClass:\n    def run(self): return 1\n',
      'other.py': 'class Other:\n    def run(self): return 2\n',
      'u.py': 'import m\ndef go(x: m.MyClass): return x.run()\n',
    });
    try {
      const r1 = executePythonTransactionOnDisk(dir1, '@rename a.py Base.run -> exec_it', { dryRun: true });
      const r2 = executePythonTransactionOnDisk(dir2, '@rename m.py MyClass.run -> exec_it', { dryRun: true });
      return !r1.ok || !r2.ok;
    } finally { cleanup(dir1); cleanup(dir2); }
  }],

  ['V8-29', 'Py @addparam: `(*args)` rewrites call to invalid keyword `calc(10, args=99)` -> TypeError at runtime', async () => {
    const dir = mkProj({ 'a.py': 'def calc(a, b=1):\n    return a + b\nx = calc(10)\n' });
    try {
      const res = executePythonTransactionOnDisk(dir, '@addparam a.py calc (*args) call:99');
      if (!res.ok) return false;
      const rt = runPyRuntime({ 'a.py': readFileSync(join(dir, 'a.py'), 'utf8') }, 'import a; print(a.x)');
      return rt.status !== 0;
    } finally { cleanup(dir); }
  }],

  ['V8-30', 'Py @addparam: unbound `a.Svc.calc(s, 1)` miscomputes need_pos and binds callArg 99 into `b` instead of `c`', async () => {
    const dir = mkProj({
      'a.py': 'class Svc:\n    def calc(self, a, b=10):\n        return (a, b)\n',
      'b.py': 'import a\ns = a.Svc()\nres = a.Svc.calc(s, 1)\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@addparam a.py Svc.calc (c=0) call:99');
      if (!res.ok) return false;
      const rt = runPyRuntime({
        'a.py': readFileSync(join(dir, 'a.py'), 'utf8'),
        'b.py': readFileSync(join(dir, 'b.py'), 'utf8'),
      }, 'import b; print(b.res)');
      return rt.stdout !== '(1, 10)';
    } finally { cleanup(dir); }
  }],

  ['V8-31', 'Py @move: checks `from_file not in files` before `_norm_rel(from_file)` so `./a.py` fails', async () => {
    const dir = mkProj({ 'a.py': 'def foo(): return 1\n', 'b.py': 'def bar(): return 2\n' });
    try {
      const res = executePythonTransactionOnDisk(dir, '@move ./a.py foo -> ./b.py', { dryRun: true });
      return !res.ok;
    } finally { cleanup(dir); }
  }],

  ['V8-32', 'Py @move: misses destination binding inside `if True: BAR = 999` so carried `from c import BAR` overwrites b.BAR', async () => {
    const dir = mkProj({
      'c.py': 'BAR = 10\n',
      'a.py': 'from c import BAR\ndef get_bar(): return BAR\n',
      'b.py': 'if True:\n    BAR = 999\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@move a.py get_bar -> b.py');
      if (!res.ok) return false;
      const rt = runPyRuntime({
        'c.py': readFileSync(join(dir, 'c.py'), 'utf8'),
        'a.py': readFileSync(join(dir, 'a.py'), 'utf8'),
        'b.py': readFileSync(join(dir, 'b.py'), 'utf8'),
      }, 'import b; print(b.BAR, b.get_bar())');
      return rt.stdout !== '999 10';
    } finally { cleanup(dir); }
  }],

  ['V8-33', 'Py @move: misses 3-file circular import (`a -> c -> b -> a`) -> ImportError at runtime', async () => {
    const dir = mkProj({
      'a.py': 'def helper(): return 1\nVAL = helper()\n',
      'b.py': 'import a\nB = a.VAL + 1\n',
      'c.py': 'import b\nC = b.B + 1\n',
    });
    try {
      const res = executePythonTransactionOnDisk(dir, '@move a.py helper -> c.py');
      if (!res.ok) return false;
      const rt = runPyRuntime({
        'a.py': readFileSync(join(dir, 'a.py'), 'utf8'),
        'b.py': readFileSync(join(dir, 'b.py'), 'utf8'),
        'c.py': readFileSync(join(dir, 'c.py'), 'utf8'),
      }, 'import c; print(c.C)');
      return rt.status !== 0 || rt.stdout !== '3';
    } finally { cleanup(dir); }
  }],

  // --- Rs-Op Parser / Rename / AddParam / Move / Compiler ---
  ['V8-34', 'Rs @rename & @addparam: raw identifier `r#type` fails because `codeToks` strips `r#` while `shortName` keeps `r#`', async () => {
    const dir = mkProj({ 'src/lib.rs': 'pub fn r#type(x: i32) -> i32 { x }\npub fn caller() -> i32 { r#type(1) }\n' });
    try {
      const r1 = executeRustTransactionOnDisk(dir, '@rename src/lib.rs r#type -> kind', { dryRun: true });
      const r2 = executeRustTransactionOnDisk(dir, '@addparam src/lib.rs r#type (y: i32) call:2', { dryRun: true });
      return !(r1.ok && r1.diff.includes('kind(1)')) || !(r2.ok && r2.diff.includes('r#type(1, 2)'));
    } finally { cleanup(dir); }
  }],

  ['V8-35', 'Rs @rename: localStructReceiver crashes with `unresolved receiver` when `s.run()` is called twice in same block', async () => {
    const dir = mkProj({
      'src/lib.rs': 'pub struct S { pub x: i32 }\nimpl S { pub fn run(&self) -> i32 { self.x } }\npub fn test() -> i32 { let s = S { x: 1 }; let a = s.run(); let b = s.run(); a + b }\n',
    });
    try {
      const res = executeRustTransactionOnDisk(dir, '@rename src/lib.rs S.run -> exec', { dryRun: true });
      return !(res.ok && res.diff.includes('s.exec()'));
    } finally { cleanup(dir); }
  }],

  ['V8-36', 'Rs parser: extractRustSymbols truncates tuple struct `Buf<const N: usize>([u8; { N + 1 }]);` at inner `{}`', async () => {
    const src = 'pub struct Buf<const N: usize>([u8; { N + 1 }]);\n';
    const sym = extractRustSymbols(src).symbols.find((s) => s.name === 'Buf');
    return !sym || !src.slice(sym.itemStart, sym.itemEnd).endsWith(']);');
  }],

  ['V8-37', 'Rs @addparam: skipGenerics breaks on `>` inside const generic `{ 1 > 0 }` -> misses call site', async () => {
    const dir = mkProj({
      'src/lib.rs': 'pub fn foo<const B: bool>(x: i32) -> i32 { if B { x } else { 0 } }\npub fn caller() -> i32 { foo::<{ 1 > 0 }>(5) }\n',
    });
    try {
      const res = executeRustTransactionOnDisk(dir, '@addparam src/lib.rs foo (y: i32) call:10', { dryRun: true });
      return !(res.ok && res.diff.includes('foo::<{ 1 > 0 }>(5, 10)'));
    } finally { cleanup(dir); }
  }],

  ['V8-38', 'Rs compiler: runRustCompileCheck only checks `src/lib.rs` and ignores broken `src/main.rs` in same project', async () => {
    const check = runRustCompileCheck({
      'src/lib.rs': 'pub fn ok_fn() -> i32 { 1 }\n',
      'src/main.rs': 'fn main() { let x: i32 = "BROKEN_TYPE"; }\n',
    });
    return check.ok === true || check.errorCount === 0;
  }],

  ['V8-39', 'Rs @move: does not check if destination already defines `op.symbol` (duplicates fn under strictCheck:false)', async () => {
    const dir = mkProj({
      'src/lib.rs': 'pub mod a;\npub mod b;\n',
      'src/a.rs': 'pub fn foo() -> i32 { 1 }\n',
      'src/b.rs': 'pub fn foo() -> i32 { 2 }\n',
    });
    try {
      const res = executeRustTransactionOnDisk(dir, '@move src/a.rs foo -> src/b.rs', { dryRun: true, strictCheck: false });
      return res.ok === true;
    } finally { cleanup(dir); }
  }],

  ['V8-40', 'Rs @rename: extracts trait impl method `impl T for S { fn run }` as `S.run` and renames it instead of inherent impl', async () => {
    const dir = mkProj({
      'src/lib.rs': 'pub trait T { fn run(&self) -> i32; }\npub struct S;\nimpl T for S { fn run(&self) -> i32 { 1 } }\nimpl S { pub fn run(&self) -> i32 { 2 } }\n',
    });
    try {
      const res = executeRustTransactionOnDisk(dir, '@rename src/lib.rs S.run -> exec', { dryRun: true, strictCheck: false });
      return res.ok && res.diff.includes('impl T for S { fn exec');
    } finally { cleanup(dir); }
  }],

  ['V8-41', "Rs parser: parseRsAddParamLine breaks on char literal `')'` inside paramDecl", async () => {
    try {
      const ops = parseRsOps("@addparam src/lib.rs foo (a: [u8; { ')' as usize }]) call:[0; 41]");
      return ops[0].paramDecl !== "a: [u8; { ')' as usize }]";
    } catch { return true; }
  }],

  ['V8-42', 'Rs @move: does not import sibling helper `crate::a::helper` into destination -> rustc E0425 failure', async () => {
    const dir = mkProj({
      'src/lib.rs': 'pub mod a;\npub mod b;\n',
      'src/a.rs': 'pub fn helper() -> i32 { 10 }\npub fn calc() -> i32 { helper() + 1 }\n',
      'src/b.rs': 'pub fn existing() -> i32 { 2 }\n',
    });
    try {
      const res = executeRustTransactionOnDisk(dir, '@move src/a.rs calc -> src/b.rs', { dryRun: true });
      return !res.ok;
    } finally { cleanup(dir); }
  }],

  // --- CLI / Daemon / MCP Surface ---
  ['V8-43', "CLI: expandInlineNewlines treats Python `f'a\\nb'` quote after letter as apostrophe and splits op line", async () => {
    const dir = mkProj({ 'a.py': 'def fmt(x): return str(x)\ny = fmt(1)\n' });
    try {
      const r = spawnSync(process.execPath, [CLI_PATH, 'py', 'plan', dir, '--ops', "@addparam a.py fmt (sep: str = f'a\\nb') call:'x'", '--json'], { encoding: 'utf8', timeout: 10000 });
      return r.status !== 0;
    } finally { cleanup(dir); }
  }],

  ['V8-44', "CLI: expandInlineNewlines pairs Rust lifetimes `'a` and `'b` across two ops and swallows `\\n` separator", async () => {
    const dir = mkProj({ 'src/lib.rs': 'pub fn f1(x: i32) -> i32 { x }\npub fn f2(y: i32) -> i32 { y }\n' });
    try {
      const r = spawnSync(process.execPath, [CLI_PATH, 'rs', 'plan', dir, '--ops', "@addparam src/lib.rs f1 (a: &'a str)\\n@addparam src/lib.rs f2 (b: &'b str)", '--no-strict', '--json'], { encoding: 'utf8', timeout: 10000 });
      let parsed = null;
      try { parsed = JSON.parse(r.stdout); } catch { /* */ }
      return !(r.status === 0 && parsed?.executedOps?.length === 2);
    } finally { cleanup(dir); }
  }],

  ['V8-45', 'CLI: `py/rs plan --no-strict` ignores `--no-strict`, and `py/rs apply` hardcodes `strictCheck: true` overriding `.tsoprc.json`', async () => {
    const dir = mkProj({ '.tsoprc.json': JSON.stringify({ strictCheck: false }), 'a.py': 'def f(a, b=1): return a + b\n' });
    try {
      const r1 = spawnSync(process.execPath, [CLI_PATH, 'py', 'plan', dir, '--ops', '@addparam a.py f (c: int)', '--no-strict', '--json'], { encoding: 'utf8', timeout: 10000 });
      const r2 = spawnSync(process.execPath, [CLI_PATH, 'py', 'apply', dir, '--ops', '@addparam a.py f (c: int)', '--dry-run', '--json'], { encoding: 'utf8', timeout: 10000 });
      return r1.status !== 0 || r2.status !== 0;
    } finally { cleanup(dir); }
  }],

  ['V8-46', 'CLI: parseFlags treats `--` end-of-options separator as a flag and swallows the next positional argument', async () => {
    const dir = mkProj({ 'a.ts': 'export const x = 1;\n' });
    try {
      const r = spawnSync(process.execPath, [CLI_PATH, 'map', '--json', '--', dir], { encoding: 'utf8', timeout: 10000 });
      return r.status !== 0 || !r.stdout.includes('a.ts');
    } finally { cleanup(dir); }
  }],

  ['V8-47', 'Daemon: getDaemonStatus(dir, "pkg-b") falsely returns pkg-a daemon as running (shared `.tsop/daemon.json`)', async () => {
    const dir = mkProj({ 'pkg-a/a.ts': 'export const a = 1;\n', 'pkg-b/b.ts': 'export const b = 2;\n' });
    let dA = null;
    try {
      dA = await startDaemonServer({ rootDir: dir, subDir: 'pkg-a', idleMs: 60000 });
      const stB = await getDaemonStatus(dir, 'pkg-b');
      return stB.running === true || stB.endpoint !== getDaemonEndpoint(dir, 'pkg-b');
    } finally {
      if (dA) await dA.close();
      cleanup(dir);
    }
  }],

  ['V8-48', 'Daemon: accepts non-object `params` (e.g. string) without validation instead of rejecting', async () => {
    const dir = mkProj({ 'a.ts': 'export const a = 1;\n' });
    let d = null;
    try {
      d = await startDaemonServer({ rootDir: dir, idleMs: 60000 });
      const reply = await new Promise((resP) => {
        const s = net.createConnection(d.endpoint);
        let buf = '';
        s.on('connect', () => { s.write('{"id":77,"method":"receipt","params":"string_params"}\n'); });
        s.on('data', (c) => { buf += c.toString('utf8'); if (buf.includes('\n')) { s.end(); resP(JSON.parse(buf.trim())); } });
        setTimeout(() => { s.destroy(); resP(null); }, 3000);
      });
      return !(reply && typeof reply.error === 'string' && /object|invalid/i.test(reply.error));
    } finally {
      if (d) await d.close();
      cleanup(dir);
    }
  }],

  ['V8-49', 'MCP: tsop_signature scanDsl rejects valid TS block comment `/* ) */` in paramDecl', async () => {
    const dir = mkProj({ 'a.ts': 'export function f(a: number) { return a; }\nexport const r = f(1);\n' });
    try {
      const { body } = callMcpTool('tsop_signature', {
        projectDir: dir, file: 'a.ts', funcName: 'f', action: 'add',
        paramDecl: 'b: number /* ) */ = 2', callArg: '3', dryRun: true,
      });
      return body?.ok !== true;
    } finally { cleanup(dir); }
  }],

  ['V8-50', 'MCP: tsop_signature action=add with whitespace-only `callArg: "   "` crashes with Unrecognized TS-Op syntax', async () => {
    const dir = mkProj({ 'a.ts': 'export function f(a: number) { return a; }\n' });
    try {
      const { body } = callMcpTool('tsop_signature', {
        projectDir: dir, file: 'a.ts', funcName: 'f', action: 'add',
        paramDecl: 'b: number = 1', callArg: '   ', dryRun: true,
      });
      return body?.ok !== true;
    } finally { cleanup(dir); }
  }],
];

let reproCount = 0;
let fixedCount = 0;

const only = process.argv.slice(2);
for (const [id, title, fn] of cases) {
  if (only.length && !only.some((o) => id.startsWith(o))) continue;
  let hit = false;
  try {
    hit = !!(await fn());
  } catch (e) {
    hit = true;
    console.log(`[REPRO] ${id}: ${title} (threw: ${e.message})`);
    reproCount++;
    continue;
  }
  if (hit) {
    reproCount++;
    console.log(`[REPRO] ${id}: ${title}`);
  } else {
    fixedCount++;
    console.log(`[FIXED] ${id}: ${title}`);
  }
}

console.log(`\nSummary: ${reproCount}/${reproCount + fixedCount} reproduced, ${fixedCount}/${reproCount + fixedCount} fixed.`);
process.exit(reproCount > 0 ? 1 : 0);
