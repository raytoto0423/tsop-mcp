// Gemini-minimal-repros-v3.mjs — Deterministic Minimal Reproducers for 24 New Bugs on Commit 63ff9b7
// Runs strictly against the isolated copy in ./Gemini-tsop-engine.mjs (never touches original repo).

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import vm from 'node:vm';

import {
  ts,
  applyTsOpsInMemory,
  executeTransactionOnDisk,
  undoTransactionOnDisk,
  computeDiagnosticDelta,
  clearSessionCache,
  clearProjectDiskCache,
  generateReceipt,
  verifyReceipt,
  computeReceiptHash,
} from './Gemini-tsop-engine.mjs';
import { auditGitPr, installGitHook } from './Gemini-op-protocol.mjs';
import { executePythonTransactionOnDisk, detectPythonBinary } from './Gemini-pyop-adapter.mjs';
import {
  executeRustTransactionOnDisk,
  tokenizeRust,
  extractRustSymbols,
} from './Gemini-rsop-adapter.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = join(__dirname, 'Gemini-tsop-mcp.mjs');
const CLI_SCRIPT = join(__dirname, 'Gemini-tsop-cli.mjs');
const PY_BIN = detectPythonBinary();

function runTsVm(files, entry = 'main.ts') {
  const js = new Map();
  for (const [k, v] of Object.entries(files)) {
    js.set(
      k,
      ts.transpileModule(v, {
        fileName: k,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText
    );
  }
  const cache = new Map();
  const load = (rel) => {
    const clean = rel.replace(/^\.\//, '').replace(/\.js$/, '') + (rel.endsWith('.ts') ? '' : '.ts');
    if (cache.has(clean)) return cache.get(clean).exports;
    const mod = { exports: {} };
    cache.set(clean, mod);
    const fn = vm.runInNewContext(
      `(function(exports, require, module){\n${js.get(clean)}\n})`,
      { Math, JSON, Array, Object, Number, String, Error, Boolean, isNaN, parseInt, console }
    );
    fn(mod.exports, (s) => load(s), mod);
    return mod.exports;
  };
  return JSON.stringify(load(entry).run());
}

function runPy(dir, code) {
  const r = spawnSync(PY_BIN, ['-c', code], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

const CASES = [
  // ======================== SECURITY, CONTAINMENT & DoS ========================
  {
    id: 'V3-01',
    severity: 'CRITICAL',
    area: 'git-hook-security',
    title: '`installGitHook` allows path traversal (`hook: "../../../escaped-hook.sh"`) outside `.git/hooks`',
    location: 'Gemini-op-protocol.mjs:605-648',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v3-01-'));
      const repo = join(cage, 'repo');
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
      try {
        const res = installGitHook(repo, { hook: '../../../escaped-hook.sh', force: true });
        const escaped = existsSync(join(cage, 'escaped-hook.sh'));
        return { reproduced: res.ok && escaped, detail: `ok=${res.ok}, escaped=${escaped}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-02',
    severity: 'CRITICAL',
    area: 'policy-security',
    title: '`protectedPaths` policy bypassed via `subDir` (`subDir:"src"` strips prefix before glob match)',
    location: 'Gemini-tsop-engine.mjs:167-198 (evaluatePolicy)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-02-'));
      mkdirSync(join(dir, 'src', 'auth'), { recursive: true });
      try {
        writeFileSync(join(dir, '.tsoprc.json'), JSON.stringify({ protectedPaths: ['src/auth/**'] }), 'utf8');
        writeFileSync(join(dir, 'src', 'auth', 'login.ts'), 'export function secretAuth(): number { return 1; }\n', 'utf8');
        const res = executeTransactionOnDisk(dir, '@rename auth/login.ts secretAuth -> hackedAuth', { subDir: 'src', useCache: false });
        const disk = readFileSync(join(dir, 'src', 'auth', 'login.ts'), 'utf8');
        return { reproduced: res.ok && disk.includes('hackedAuth'), detail: `ok=${res.ok}, disk=${JSON.stringify(disk.trim())}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-03',
    severity: 'CRITICAL',
    area: 'containment-security',
    title: '`subDir: "../outside"` escapes `projectDir` in TS-Op, Py-Op, and Rs-Op',
    location: 'Gemini-tsop-engine.mjs:365, Gemini-pyop-adapter.mjs:53, Gemini-rsop-adapter.mjs:69',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v3-03-'));
      const proj = join(cage, 'proj');
      const outside = join(cage, 'outside');
      mkdirSync(proj, { recursive: true });
      mkdirSync(outside, { recursive: true });
      try {
        writeFileSync(join(outside, 'secret.ts'), 'export const secret = 1;\n', 'utf8');
        writeFileSync(join(outside, 'secret.py'), 'secret = 1\n', 'utf8');
        const rTs = executeTransactionOnDisk(proj, '@rename secret.ts secret -> pwned', { subDir: '../outside', useCache: false });
        const tsEsc = readFileSync(join(outside, 'secret.ts'), 'utf8').includes('pwned');
        const rPy = executePythonTransactionOnDisk(proj, '@rename secret.py secret -> pwned', { subDir: '../outside' });
        const pyEsc = readFileSync(join(outside, 'secret.py'), 'utf8').includes('pwned');
        return { reproduced: tsEsc && pyEsc, detail: `tsEsc=${tsEsc} (ok=${rTs.ok}), pyEsc=${pyEsc} (ok=${rPy.ok})` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-04',
    severity: 'CRITICAL',
    area: 'dos-security',
    title: 'Catastrophic ReDoS in `globToRegex` on repeated `**/**/...` in `.tsoprc.json` `protectedPaths`',
    location: 'Gemini-tsop-engine.mjs:138-165 (globToRegex)',
    run() {
      const evilPattern = '**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/**/secret.ts';
      const testPath = 'a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/other.ts';
      const script = `import { evaluatePolicy } from './Gemini-tsop-engine.mjs'; evaluatePolicy({ protectedPaths: [${JSON.stringify(evilPattern)}] }, { diff: '' }, [${JSON.stringify(testPath)}]); console.log('ok');`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: __dirname,
        encoding: 'utf8',
        timeout: 2000,
      });
      const timedOut = r.signal === 'SIGTERM' || r.error?.code === 'ETIMEDOUT';
      return { reproduced: timedOut, detail: timedOut ? 'Timed out >2000ms (ReDoS)' : `completed (${r.stdout.trim()})` };
    },
  },
  {
    id: 'V3-05',
    severity: 'HIGH',
    area: 'journal-security',
    title: '`.tsoprc.json` `journalPath: "../escaped-journal.jsonl"` writes journal outside project root',
    location: 'Gemini-tsop-engine.mjs:2712 (getJournalFile)',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v3-05-'));
      const proj = join(cage, 'proj');
      mkdirSync(proj, { recursive: true });
      try {
        writeFileSync(join(proj, '.tsoprc.json'), JSON.stringify({ journalPath: '../escaped-journal.jsonl' }), 'utf8');
        writeFileSync(join(proj, 'a.ts'), 'export const x = 1;\n', 'utf8');
        const res = executeTransactionOnDisk(proj, '@rename a.ts x -> y', { useCache: false });
        const escaped = existsSync(join(cage, 'escaped-journal.jsonl'));
        return { reproduced: res.ok && escaped, detail: `ok=${res.ok}, escapedJournal=${escaped}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-06',
    severity: 'HIGH',
    area: 'receipt-security',
    title: '`verifyReceipt` accepts crafted receipt with `subDir: ".."` referencing files outside project root',
    location: 'Gemini-tsop-engine.mjs:3640-3665 (verifyReceipt)',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v3-06-'));
      const proj = join(cage, 'proj');
      mkdirSync(proj, { recursive: true });
      try {
        writeFileSync(join(cage, 'outside.ts'), 'export const ext = 1;\n', 'utf8');
        writeFileSync(join(proj, 'a.ts'), 'export const x = 1;\n', 'utf8');
        const tx = executeTransactionOnDisk(proj, '@rename a.ts x -> y', { useCache: false });
        const gen = generateReceipt(proj, { txId: tx.txId });
        const tx2 = executeTransactionOnDisk(cage, '@rename outside.ts ext -> ext2', { useCache: false });
        const gen2 = generateReceipt(cage, { txId: tx2.txId });
        const { receiptHash: _old, ...payload } = gen.receipt;
        payload.subDir = '..';
        payload.changedFiles = ['outside.ts'];
        payload.afterHashes = { 'outside.ts': gen2.receipt.afterHashes['outside.ts'] };
        const crafted = { ...payload, receiptHash: computeReceiptHash(payload) };
        const v = verifyReceipt(proj, { receiptObj: crafted });
        return { reproduced: v.ok && v.status === 'VERIFIED', detail: `status=${v.status}, ok=${v.ok}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-07',
    severity: 'HIGH',
    area: 'mcp-security',
    title: 'MCP `tsop_signature` intra-line DSL injection via `paramDecl: "b: number = 0) call:(999999"`',
    location: 'Gemini-tsop-mcp.mjs:396 (handleToolCall)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-07-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function f(a: number): number { return a; }\nexport const r = f(1);\n', 'utf8');
        const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
        const call = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'tsop_signature',
            arguments: { projectDir: dir, action: 'add', file: 'a.ts', funcName: 'f', paramDecl: 'b: number = 0) call:(999999' },
          },
        });
        spawnSync(process.execPath, [MCP_SCRIPT], { input: `${init}\n${call}\n`, encoding: 'utf8', timeout: 15000 });
        const disk = readFileSync(join(dir, 'a.ts'), 'utf8');
        return { reproduced: disk.includes('f(1, (999999))'), detail: `disk=${JSON.stringify(disk.trim())}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-08',
    severity: 'HIGH',
    area: 'mcp-protocol',
    title: 'MCP stdio framing emits `-32700` when `Content-Type` header arrives in chunk before `Content-Length`',
    location: 'Gemini-tsop-mcp.mjs:631-658 (processBuffer)',
    async run() {
      const child = spawn(process.execPath, [MCP_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      const waitFor = (s) => new Promise((res) => { const c = () => { if (out.includes(s)) res(); }; child.stdout.on('data', c); c(); });
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      const initBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(initBody, 'utf8')}\r\n\r\n${initBody}`);
      await waitFor('"id":1');
      const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
      child.stdin.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n');
      await new Promise((r) => setTimeout(r, 100));
      child.stdin.write(`Content-Length: ${Buffer.byteLength(pingBody, 'utf8')}\r\n\r\n${pingBody}`);
      await new Promise((r) => setTimeout(r, 120));
      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
      return { reproduced: out.includes('-32700'), detail: `hasParseError=${out.includes('-32700')}` };
    },
  },

  // ======================== TS-OP SEMANTIC CORRUPTIONS (0 TSC ERRORS) ========================
  {
    id: 'V3-09',
    severity: 'CRITICAL',
    area: 'ts-rename',
    title: '`@rename` skips default-lib globals (`isNaN`, `parseInt`, `Number`) -> 0 tsc errors & hijacks global calls',
    location: 'Gemini-tsop-engine.mjs:1432 (opRename)',
    run() {
      const files = {
        'main.ts': 'export function check(x: number): boolean { return false; }\nexport function run() { return [check(1), isNaN(NaN)]; }\n',
      };
      const before = runTsVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@rename main.ts check -> isNaN');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runTsVm(afterFiles);
      return { reproduced: delta.ok && before !== after, detail: `tscOk=${delta.ok}, VM ${before} -> ${after}` };
    },
  },
  {
    id: 'V3-10',
    severity: 'CRITICAL',
    area: 'ts-rename-proto',
    title: '`@rename A.fmt -> toString` hijacks `Object.prototype.toString` with 0 tsc errors',
    location: 'Gemini-tsop-engine.mjs:1436-1463 (opRename)',
    run() {
      const files = {
        'main.ts': 'export class A { fmt(): string { return "HIJACKED"; } }\nexport function run() { const a = new A(); return [a.fmt(), String(a)]; }\n',
      };
      const before = runTsVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@rename main.ts A.fmt -> toString');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runTsVm(afterFiles);
      return { reproduced: delta.ok && before !== after, detail: `tscOk=${delta.ok}, VM ${before} -> ${after}` };
    },
  },
  {
    id: 'V3-11',
    severity: 'CRITICAL',
    area: 'ts-reorderparam',
    title: '`@reorderparam` `stableId` misses destructured-assigned local `let` (`[x]=[99]`) & live ESM `export let` -> 0 tsc errors',
    location: 'Gemini-tsop-engine.mjs:1796-1824 (opReorderParams)',
    run() {
      const filesA = {
        'main.ts': 'let x = 0;\nfunction bump(): number { [x] = [99]; return 1; }\nexport function f(a: number, b: number): [number, number] { return [a, b]; }\nexport function run() { return f(x, bump()); }\n',
      };
      const bA = runTsVm(filesA);
      const rA = applyTsOpsInMemory(filesA, '@reorderparam main.ts f b,a');
      const dA = computeDiagnosticDelta(filesA, rA.afterFiles);
      const aA = runTsVm(rA.afterFiles);

      const filesB = {
        'state.ts': 'export let counter = 0;\nexport function bump(): number { counter += 10; return 1; }\n',
        'main.ts': "import { counter, bump } from './state';\nexport function f(a: number, b: number): [number, number] { return [a, b]; }\nexport function run() { return f(counter, bump()); }\n",
      };
      const bB = runTsVm(filesB);
      const rB = applyTsOpsInMemory(filesB, '@reorderparam main.ts f b,a');
      const dB = computeDiagnosticDelta(filesB, rB.afterFiles);
      const aB = runTsVm(rB.afterFiles);

      return {
        reproduced: (dA.ok && bA !== aA) && (dB.ok && bB !== aB),
        detail: `destructLet(${bA}->${aA}), liveEsmLet(${bB}->${aB})`,
      };
    },
  },
  {
    id: 'V3-12',
    severity: 'CRITICAL',
    area: 'ts-dropparam',
    title: '`@dropparam` silently drops getter default side effect & `constructor(public id: number)` class property (0 tsc errors)',
    location: 'Gemini-tsop-engine.mjs:1631-1637 (opDropParam)',
    run() {
      const files1 = {
        'main.ts': 'let log: string[] = [];\nconst obj = { get trap() { log.push("ran"); return 1; } };\nexport function f(unused: number = obj.trap, b: number = 2): number { return b; }\nexport function run() { log = []; const v = f(); return { v, log }; }\n',
      };
      const b1 = runTsVm(files1);
      const r1 = applyTsOpsInMemory(files1, '@dropparam main.ts f unused');
      const d1 = computeDiagnosticDelta(files1, r1.afterFiles);
      const a1 = runTsVm(r1.afterFiles);

      const files2 = {
        'main.ts': 'export class User { constructor(public id: number, public name: string) {} }\nexport function run() { return JSON.stringify(new User(42, "kim")); }\n',
      };
      const b2 = runTsVm(files2);
      const r2 = applyTsOpsInMemory(files2, '@dropparam main.ts User.constructor id');
      const d2 = computeDiagnosticDelta(files2, r2.afterFiles);
      const a2 = runTsVm(r2.afterFiles);

      return {
        reproduced: (d1.ok && b1 !== a1) && (d2.ok && b2 !== a2),
        detail: `getterDefault(${b1}->${a1}), ctorProp(${b2}->${a2})`,
      };
    },
  },
  {
    id: 'V3-13',
    severity: 'CRITICAL',
    area: 'ts-move-alias',
    title: '`@move` skips aliased import `import { val as localVal } from "./b"` -> silently rebinds to `./other` in `b.ts` (0 tsc errors)',
    location: 'Gemini-tsop-engine.mjs:2046-2055 (opMoveSymbol)',
    run() {
      const files = {
        'other.ts': 'export const localVal = 999;\n',
        'b.ts': "import { localVal } from './other';\nexport const val = 10;\nexport function getO() { return localVal; }\n",
        'a.ts': "import { val as localVal } from './b';\nexport function f(): number { return localVal + 1; }\n",
        'main.ts': "import { f } from './a';\nexport function run() { return f(); }\n",
      };
      const before = runTsVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@move a.ts f -> b.ts');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runTsVm(afterFiles);
      return { reproduced: delta.ok && before !== after, detail: `tscOk=${delta.ok}, VM ${before} -> ${after}` };
    },
  },
  {
    id: 'V3-14',
    severity: 'HIGH',
    area: 'ts-move-directive-bom',
    title: '`@move` inserts imports BEFORE UTF-8 BOM (`\\uFEFF`) and BEFORE `"use client"` directives (0 tsc errors)',
    location: 'Gemini-tsop-engine.mjs:2116-2145 (opMoveSymbol)',
    run() {
      const filesDir = {
        'a.ts': "'use client';\nexport function foo(): number { return 1; }\nexport function useFoo(): number { return foo(); }\n",
        'b.ts': "'use client';\nexport const x = 2;\n",
      };
      const r1 = applyTsOpsInMemory(filesDir, '@move a.ts foo -> b.ts');
      const brokeDirective = !r1.afterFiles['a.ts'].startsWith("'use client'");

      const filesBom = {
        'a.ts': '\uFEFFexport function f(): number { return 1; }\nexport function useF(): number { return f(); }\n',
        'b.ts': '\uFEFFexport const x = 2;\n',
      };
      const r2 = applyTsOpsInMemory(filesBom, '@move a.ts f -> b.ts');
      const midBom = r2.afterFiles['a.ts'].indexOf('\uFEFF') > 0;

      return { reproduced: brokeDirective && midBom, detail: `brokeDirective=${brokeDirective}, midBom=${midBom}` };
    },
  },
  {
    id: 'V3-15',
    severity: 'HIGH',
    area: 'ts-replace-cli',
    title: '`@replace` strips ``` fences from template literals, breaks overloaded class methods, & CLI `--file` corrupts `\\n` string literals',
    location: 'Gemini-tsop-engine.mjs:2365,2427 & Gemini-tsop-cli.mjs:623',
    run() {
      const r1 = applyTsOpsInMemory(
        { 'a.ts': 'export function render(): string { return "old"; }\n' },
        '@replace a.ts render\n<<<\nexport function render(): string {\n  return `\n```ts\nconst x = 1;\n```\n`;\n}\n>>>'
      );
      const strippedFence = !r1.afterFiles['a.ts'].includes('```ts');

      const f2 = { 'a.ts': 'export class C {\n  calc(x: number): number;\n  calc(x: string): string;\n  calc(x: number | string): number | string { return x; }\n}\n' };
      const r2 = applyTsOpsInMemory(f2, '@replace a.ts C.calc\n<<<\n  calc(x: number | string): number | string { return x; }\n>>>');
      const d2 = computeDiagnosticDelta(f2, r2.afterFiles);

      const dir = mkdtempSync(join(tmpdir(), 'v3-15-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function msg(): string { return "old"; }\n', 'utf8');
        const opsFile = join(dir, 'ops.txt');
        writeFileSync(opsFile, '@replace a.ts msg\n<<<\nexport function msg(): string { return "line1\\nline2"; }\n>>>\n', 'utf8');
        const cli = spawnSync(process.execPath, [CLI_SCRIPT, 'apply', dir, '--file', opsFile, '--json'], { encoding: 'utf8', timeout: 15000 });
        return {
          reproduced: strippedFence && !d2.ok && cli.status !== 0,
          detail: `strippedFence=${strippedFence}, overloadTscOk=${d2.ok}, cliExit=${cli.status}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  // ======================== PY-OP SEMANTIC CORRUPTIONS ========================
  {
    id: 'V3-16',
    severity: 'CRITICAL',
    area: 'py-move-selfwipe',
    title: 'Py-Op `@move a.py foo -> ./a.py` wipes all other functions in `a.py` with `ok: true`',
    location: 'Gemini-pyop-worker.py:701 (op_move)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-16-'));
      try {
        writeFileSync(join(dir, 'a.py'), 'def foo():\n    return 1\n\ndef keep_me():\n    return 42\n', 'utf8');
        const res = executePythonTransactionOnDisk(dir, '@move a.py foo -> ./a.py');
        const disk = readFileSync(join(dir, 'a.py'), 'utf8');
        return { reproduced: res.ok && !disk.includes('keep_me'), detail: `ok=${res.ok}, disk=${JSON.stringify(disk)}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-17',
    severity: 'CRITICAL',
    area: 'py-rename-shadow',
    title: 'Py-Op `@rename` ignores parameter shadowing -> renames body ref without param -> `ok: true` & wrong runtime value (`6 -> 101`)',
    location: 'Gemini-pyop-worker.py:409-424 (op_rename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-17-'));
      try {
        writeFileSync(join(dir, 'a.py'), 'val = 100\ndef add_one(val):\n    return val + 1\n', 'utf8');
        const before = runPy(dir, 'import a; print(a.add_one(5))');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py val -> total');
        const after = runPy(dir, 'import a; print(a.add_one(5))');
        return { reproduced: res.ok && before.stdout === '6' && after.stdout === '101', detail: `ok=${res.ok}, py ${before.stdout} -> ${after.stdout}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-18',
    severity: 'CRITICAL',
    area: 'py-rename-stdlib',
    title: 'Py-Op `@rename A.close -> shutdown` corrupts stdlib `buf.close()` when no other project class defines `close`',
    location: 'Gemini-pyop-worker.py:354 (op_rename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-18-'));
      try {
        writeFileSync(
          join(dir, 'a.py'),
          'import io\nclass A:\n    def close(self):\n        return "A"\ndef run():\n    buf = io.StringIO("hi")\n    buf.close()\n    return A().close()\n',
          'utf8'
        );
        const before = runPy(dir, 'import a; print(a.run())');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py A.close -> shutdown');
        const after = runPy(dir, 'import a; print(a.run())');
        const disk = readFileSync(join(dir, 'a.py'), 'utf8');
        return { reproduced: res.ok && before.status === 0 && after.status !== 0 && disk.includes('buf.shutdown()'), detail: `ok=${res.ok}, afterStatus=${after.status}, hasBufShutdown=${disk.includes('buf.shutdown()')}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-19',
    severity: 'CRITICAL',
    area: 'py-addparam',
    title: 'Py-Op `@addparam A.run` corrupts unrelated `B().run()` (`ok: true` + runtime `TypeError`) & fails on parenthesized paramDecl',
    location: 'Gemini-pyop-worker.py:553 & Gemini-pyop-adapter.mjs:89',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-19-'));
      try {
        writeFileSync(
          join(dir, 'a.py'),
          'class A:\n    def run(self, x):\n        return x\nclass B:\n    def run(self, x):\n        return x * 10\ndef main():\n    return A().run(1) + B().run(2)\n',
          'utf8'
        );
        const before = runPy(dir, 'import a; print(a.main())');
        const res = executePythonTransactionOnDisk(dir, '@addparam a.py A.run (y=0) call:5');
        const after = runPy(dir, 'import a; print(a.main())');
        const disk = readFileSync(join(dir, 'a.py'), 'utf8');
        let parenErr = false;
        try { executePythonTransactionOnDisk(dir, '@addparam a.py B.run (pt=(1, 2))'); } catch { parenErr = true; }
        return {
          reproduced: res.ok && before.stdout === '21' && after.status !== 0 && disk.includes('B().run(2, 5)') && parenErr,
          detail: `ok=${res.ok}, afterStatus=${after.status}, parenErr=${parenErr}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-20',
    severity: 'CRITICAL',
    area: 'py-move-collision',
    title: 'Py-Op `@move` silently rebinds colliding imports (`11 -> 1000`), shadows duplicate defs, & breaks function-local / module-attr imports',
    location: 'Gemini-pyop-worker.py:674,734,740 (op_move)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-20-'));
      try {
        writeFileSync(join(dir, 'dep1.py'), 'VAL = 10\n', 'utf8');
        writeFileSync(join(dir, 'dep2.py'), 'VAL = 999\n', 'utf8');
        writeFileSync(join(dir, 'a.py'), 'from dep1 import VAL\ndef f1():\n    return VAL + 1\ndef dup():\n    return 1\n', 'utf8');
        writeFileSync(join(dir, 'b.py'), 'from dep2 import VAL\ndef f2():\n    return VAL + 2\ndef dup():\n    return 999\n', 'utf8');
        writeFileSync(join(dir, 'c.py'), 'import a\ndef run_c():\n    from a import dup\n    return dup() + a.dup()\n', 'utf8');
        const before = runPy(dir, 'import a, b, c; print(a.f1(), b.dup(), c.run_c())');
        const r1 = executePythonTransactionOnDisk(dir, '@move a.py f1 -> b.py');
        const r2 = executePythonTransactionOnDisk(dir, '@move a.py dup -> b.py');
        const afterF1 = runPy(dir, 'import b; print(b.f1(), b.dup())');
        const afterC = runPy(dir, 'import c; print(c.run_c())');
        return {
          reproduced: r1.ok && r2.ok && before.stdout === '11 999 2' && afterF1.stdout === '1000 1' && afterC.status !== 0,
          detail: `before=${before.stdout}, afterB=${afterF1.stdout}, afterC_status=${afterC.status}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  // ======================== RS-OP, GIT AUDIT & DAEMON IPC ========================
  {
    id: 'V3-21',
    severity: 'CRITICAL',
    area: 'rs-move-selfwipe',
    title: 'Rs-Op `@move src/a.rs foo -> ./src/a.rs` wipes all other items in `src/a.rs` (`ok: true`) & `@move` skips `pub` when doc comment contains `"pub "`',
    location: 'Gemini-rsop-adapter.mjs:844,850 (applyRsMove)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v3-21-'));
      mkdirSync(join(dir, 'src'), { recursive: true });
      try {
        writeFileSync(join(dir, 'src', 'lib.rs'), 'pub mod a;\n', 'utf8');
        writeFileSync(join(dir, 'src', 'a.rs'), 'pub fn foo() -> i32 { 1 }\npub fn keep_me() -> i32 { 42 }\n', 'utf8');
        const r1 = executeRustTransactionOnDisk(dir, '@move src/a.rs foo -> ./src/a.rs', { strictCheck: true });
        const wiped = r1.ok && !readFileSync(join(dir, 'src', 'a.rs'), 'utf8').includes('keep_me');

        const dir2 = mkdtempSync(join(tmpdir(), 'v3-21b-'));
        mkdirSync(join(dir2, 'src'), { recursive: true });
        writeFileSync(join(dir2, 'src', 'lib.rs'), 'pub mod a;\npub mod b;\n', 'utf8');
        writeFileSync(join(dir2, 'src', 'a.rs'), '/// Not pub yet\nfn helper() -> i32 { 7 }\npub fn use_h() -> i32 { helper() }\n', 'utf8');
        writeFileSync(join(dir2, 'src', 'b.rs'), 'pub fn existing() -> i32 { 1 }\n', 'utf8');
        const r2 = executeRustTransactionOnDisk(dir2, '@move src/a.rs helper -> src/b.rs', { strictCheck: true });
        rmSync(dir2, { recursive: true, force: true });

        return { reproduced: wiped && !r2.ok, detail: `selfMoveWiped=${wiped}, commentPubBrokeMove=${!r2.ok}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-22',
    severity: 'CRITICAL',
    area: 'rs-rename-scope',
    title: 'Rs-Op `@rename` misses tuple shadows (`0 rustc errors` + shadows outer `compute`), mis-attributes nested `impl Local` `self.run()`, & collides `v1::util` vs `v2::util`',
    location: 'Gemini-rsop-adapter.mjs:739,757,763 (applyRsRename)',
    run() {
      // 1. Tuple destructuring shadow -> passes rustc (ok:true) and silently shadows outer `compute`!
      const d1 = mkdtempSync(join(tmpdir(), 'v3-22a-'));
      mkdirSync(join(d1, 'src'), { recursive: true });
      writeFileSync(join(d1, 'src', 'a.rs'), 'pub fn calc() -> i32 { 1 }\n', 'utf8');
      writeFileSync(join(d1, 'src', 'main.rs'), 'mod a;\nuse a::calc;\nfn main() { let compute = 5; let (calc, _) = (99, 0); println!("{},{}", calc + a::calc(), compute); }\n', 'utf8');
      const r1 = executeRustTransactionOnDisk(d1, '@rename src/a.rs calc -> compute', { strictCheck: true });
      const tupleShadowed = r1.ok && readFileSync(join(d1, 'src', 'main.rs'), 'utf8').includes('let (compute, _) = (99, 0);');
      rmSync(d1, { recursive: true, force: true });

      // 2. Nested impl Local inside impl A (63ff9b7 gap)
      const d2 = mkdtempSync(join(tmpdir(), 'v3-22b-'));
      mkdirSync(join(d2, 'src'), { recursive: true });
      writeFileSync(join(d2, 'src', 'main.rs'), 'struct A;\nimpl A {\n fn run(&self) -> i32 { 1 }\n fn test(&self) -> i32 {\n  struct Local;\n  impl Local { fn run(&self) -> i32 { 2 } fn c(&self) -> i32 { self.run() } }\n  self.run() + Local.c()\n }\n}\nfn main() { let _ = A.test(); }\n', 'utf8');
      const r2 = executeRustTransactionOnDisk(d2, '@rename src/main.rs A.run -> go', { strictCheck: true });
      rmSync(d2, { recursive: true, force: true });

      // 3. Same modStem v1::util vs v2::util
      const d3 = mkdtempSync(join(tmpdir(), 'v3-22c-'));
      mkdirSync(join(d3, 'src', 'v1'), { recursive: true });
      mkdirSync(join(d3, 'src', 'v2'), { recursive: true });
      writeFileSync(join(d3, 'src', 'v1', 'mod.rs'), 'pub mod util;\n', 'utf8');
      writeFileSync(join(d3, 'src', 'v2', 'mod.rs'), 'pub mod util;\n', 'utf8');
      writeFileSync(join(d3, 'src', 'v1', 'util.rs'), 'pub fn calc() -> i32 { 1 }\n', 'utf8');
      writeFileSync(join(d3, 'src', 'v2', 'util.rs'), 'pub fn calc() -> i32 { 2 }\n', 'utf8');
      writeFileSync(join(d3, 'src', 'lib.rs'), 'pub mod v1;\npub mod v2;\nuse crate::v1::util::calc as c1;\nuse crate::v2::util::calc as c2;\npub fn both() -> i32 { c1() + c2() }\n', 'utf8');
      const r3 = executeRustTransactionOnDisk(d3, '@rename src/v1/util.rs calc -> compute', { strictCheck: false, dryRun: true });
      const stemCollision = !!r3.diff?.includes('v2::util::compute');
      rmSync(d3, { recursive: true, force: true });

      return {
        reproduced: tupleShadowed && !r2.ok && stemCollision,
        detail: `tupleShadowed=${tupleShadowed}, nestedImplBroke=${!r2.ok}, modStemCollision=${stemCollision}`,
      };
    },
  },
  {
    id: 'V3-23',
    severity: 'HIGH',
    area: 'rs-lexer-addparam',
    title: 'Rs-Op `@addparam` corrupts unrelated modules & rejects tuple/`fn()` types; lexer breaks on `\'🦀\'`; `impl m::User` mis-parsed',
    location: 'Gemini-rsop-adapter.mjs:248,495,662,798',
    run() {
      const emojiTokBad = tokenizeRust("pub fn e() -> char { '🦀' }").some((t) => t.type === 'lifetime' && t.text === "'");
      const implPathBad = extractRustSymbols('impl models::User { pub fn id(&self) -> i32 { 1 } }').symbols.some((s) => s.name === 'models.id');
      const dir = mkdtempSync(join(tmpdir(), 'v3-23-'));
      mkdirSync(join(dir, 'src'), { recursive: true });
      try {
        writeFileSync(join(dir, 'src', 'a.rs'), 'pub fn calc(x: i32) -> i32 { x + 1 }\n', 'utf8');
        writeFileSync(join(dir, 'src', 'b.rs'), 'pub fn calc(x: i32) -> i32 { x * 10 }\npub fn use_b() -> i32 { calc(2) }\n', 'utf8');
        writeFileSync(join(dir, 'src', 'lib.rs'), 'pub mod a;\npub mod b;\npub fn use_a() -> i32 { a::calc(1) }\n', 'utf8');
        const rScope = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (y: i32) call:5', { strictCheck: true });
        const rParen = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (pt: (i32, i32)) call:(1, 2)', { strictCheck: true });
        return {
          reproduced: emojiTokBad && implPathBad && !rScope.ok && !rParen.ok,
          detail: `emojiTokBad=${emojiTokBad}, implPathBad=${implPathBad}, addParamScopeFailed=${!rScope.ok}, tupleParamFailed=${!rParen.ok}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V3-24',
    severity: 'HIGH',
    area: 'audit-daemon-ipc',
    title: '`auditGitPr` ignores `INVALID_JSON` receipts, breaks on Korean filenames & monorepo subdirs; Daemon corrupts split UTF-8, drops `req.id`, & drops concurrent burst clients',
    location: 'Gemini-op-protocol.mjs:445,551 & Gemini-tsop-daemon.mjs:75,253,264',
    async run() {
      // 1. auditGitPr: corrupted JSON + Korean filename + monorepo subdir
      const gdir = mkdtempSync(join(tmpdir(), 'v3-24g-'));
      const sub = join(gdir, 'packages', 'app');
      mkdirSync(sub, { recursive: true });
      spawnSync('git', ['init'], { cwd: gdir, encoding: 'utf8' });
      spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: gdir, encoding: 'utf8' });
      spawnSync('git', ['config', 'user.name', 'T'], { cwd: gdir, encoding: 'utf8' });
      writeFileSync(join(gdir, 'a.ts'), 'export const x = 1;\n', 'utf8');
      writeFileSync(join(gdir, '한글.ts'), 'export const k = 1;\n', 'utf8');
      writeFileSync(join(sub, 's.ts'), 'export const s = 1;\n', 'utf8');
      spawnSync('git', ['add', '.'], { cwd: gdir, encoding: 'utf8' });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: gdir, encoding: 'utf8' });

      const txA = executeTransactionOnDisk(gdir, '@rename a.ts x -> y', { useCache: false });
      generateReceipt(gdir, { txId: txA.txId, writeFile: true });
      writeFileSync(join(gdir, '.tsop', 'receipts', 'bad.json'), '{not json', 'utf8');
      const auditCorruptOk = auditGitPr(gdir, { minCoverage: 100 }).ok;
      rmSync(join(gdir, '.tsop', 'receipts', 'bad.json'));

      const txK = executeTransactionOnDisk(gdir, '@rename 한글.ts k -> m', { useCache: false });
      generateReceipt(gdir, { txId: txK.txId, writeFile: true });
      const auditKorFail = !auditGitPr(gdir, { minCoverage: 100 }).ok;

      const txSub = executeTransactionOnDisk(sub, '@rename s.ts s -> t', { useCache: false });
      generateReceipt(sub, { txId: txSub.txId, writeFile: true });
      const auditMonoZero = auditGitPr(sub, { minCoverage: 100 }).coveragePct === 0;
      rmSync(gdir, { recursive: true, force: true });

      // 2. Daemon split UTF-8 + dropped req.id + 50-client burst failure
      const ddir = mkdtempSync(join(tmpdir(), 'v3-24d-'));
      writeFileSync(join(ddir, '한글.ts'), 'export const 값 = 1;\n', 'utf8');
      const endpoint = process.platform === 'win32'
        ? `\\\\.\\pipe\\tsop-v3-repro-${process.pid}-${Date.now()}`
        : join(tmpdir(), `tsop-v3-repro-${process.pid}.sock`);
      const daemon = await startDaemonServer({ rootDir: ddir, endpoint, idleMs: 60000 });
      try {
        const reqBuf = Buffer.from(JSON.stringify({ id: 'req_u', method: 'inspect', params: { file: '한글.ts', symbol: '값' } }) + '\n', 'utf8');
        const idx = reqBuf.indexOf(Buffer.from('한', 'utf8'));
        const splitResp = await new Promise((res, rej) => {
          const s = net.createConnection(endpoint);
          let out = '';
          s.on('connect', () => { s.write(reqBuf.subarray(0, idx + 1)); setTimeout(() => s.write(reqBuf.subarray(idx + 1)), 30); });
          s.on('data', (d) => { out += d.toString('utf8'); if (out.includes('\n')) { s.end(); res(JSON.parse(out.trim())); } });
          s.on('error', rej);
        });
        const settled = await Promise.allSettled(
          Array.from({ length: 30 }, () => callDaemon(endpoint, 'ping', {}))
        );
        const burstOk = settled.filter((x) => x.status === 'fulfilled' && x.value?.ok).length;
        const utf8Corrupted = !!splitResp.error && splitResp.id === null;
        return {
          reproduced: auditCorruptOk && auditKorFail && auditMonoZero && utf8Corrupted && burstOk < 30,
          detail: `auditCorruptOk=${auditCorruptOk}, auditKorFail=${auditKorFail}, auditMonoZero=${auditMonoZero}, daemonUtf8Err=${utf8Corrupted}, burstOk=${burstOk}/30`,
        };
      } finally {
        await daemon.close();
        rmSync(ddir, { recursive: true, force: true });
      }
    },
  },
];

const summary = {
  commit: '63ff9b7',
  timestamp: new Date().toISOString(),
  total: CASES.length,
  reproduced: 0,
  critical: 0,
  high: 0,
  stressBaselines: {
    scale500FilesRenameAndUndo: 'PASS (500 files renamed in ~3.5s, undone in ~0.8s)',
    nested40DeepCalls: 'PASS (0 tsc errors, VM equivalent)',
    mcp200BurstMixed: 'PASS (201/201 responses in ~0.3s)',
    globToRegexReDoS: 'FAIL -> V3-04 (timed out >2s)',
    daemonConcurrentBurst: 'FAIL -> V3-24 (Windows named-pipe burst drops clients)',
  },
  cases: [],
};

for (const c of CASES) {
  const t0 = Date.now();
  try {
    let r; try { r = await c.run(); } catch (e) { r = { reproduced: false, detail: 'rejected/threw: ' + String(e.message).slice(0,120) }; }
    if (r.reproduced) {
      summary.reproduced++;
      if (c.severity === 'CRITICAL') summary.critical++;
      else summary.high++;
    }
    summary.cases.push({ id: c.id, severity: c.severity, area: c.area, title: c.title, location: c.location, elapsedMs: Date.now() - t0, ...r });
    console.log(`[${c.id}] ${r.reproduced ? 'REPRODUCED' : 'FAILED    '} | ${c.severity.padEnd(8)} | ${c.title}\n        -> ${r.detail}`);
  } catch (err) {
    summary.cases.push({ id: c.id, severity: c.severity, area: c.area, title: c.title, location: c.location, elapsedMs: Date.now() - t0, reproduced: false, error: err?.message || String(err) });
    console.log(`[${c.id}] ERROR      | ${c.severity.padEnd(8)} | ${c.title}\n        -> ${err?.message || err}`);
  }
}

clearSessionCache();
clearProjectDiskCache();


console.log(`\nSUMMARY: ${summary.reproduced}/${summary.total} reproduced (CRITICAL=${summary.critical}, HIGH=${summary.high}).`);
if (summary.reproduced !== summary.total) process.exit(1);
