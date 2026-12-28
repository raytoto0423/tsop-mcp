// Gemini-minimal-repros-v5.mjs — Deterministic Minimal Reproducers for V5-01..V5-35
// Target baseline: commit 6e536bd (isolated copy in Gemini-bug-hunter-v5).
// Each repro returns { reproduced: true } when the defect is present on 6e536bd,
// and { reproduced: false } once fixed (either safely rejected or semantically preserved).

import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  mkdtempSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import {
  ts,
  evaluatePolicy,
  globMatch,
  executeTransactionOnDisk,
  generateSigningKeyPair,
  revokeTrustedKey,
  listTrustedKeys,
  generateReceipt,
  verifyReceipt,
  verifyAllReceipts,
  applyTsOpsInMemory,
  computeDiagnosticDelta,
  computeReceiptHash,
  clearProjectDiskCache,
  clearSessionCache,
} from './Gemini-tsop-engine.mjs';
import {
  executePythonTransactionOnDisk,
  detectPythonBinary,
} from './Gemini-pyop-adapter.mjs';
import {
  executeRustTransactionOnDisk,
  detectRustToolchains,
  tokenizeRust,
} from './Gemini-rsop-adapter.mjs';
import {
  defaultRegistry,
} from './Gemini-op-protocol.mjs';
import {
  startDaemonServer,
  callDaemon,
} from './Gemini-tsop-daemon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_PATH = join(__dirname, 'Gemini-tsop-mcp.mjs');
const CLI_PATH = join(__dirname, 'Gemini-tsop-cli.mjs');

function mkProj(tag, files) {
  const dir = mkdtempSync(join(tmpdir(), `tsop-repro-v5-${tag}-`));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function cleanupProj(dir) {
  clearProjectDiskCache(dir);
  clearSessionCache(dir);
  rmSync(dir, { recursive: true, force: true });
}

function runTs(files, entry) {
  const dir = mkProj('runts', files);
  try {
    for (const [rel, code] of Object.entries(files)) {
      if (!rel.endsWith('.ts')) continue;
      const out = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
        fileName: rel,
      }).outputText;
      const rewritten = out.replace(/(from\s+['"])(\.[^'"]+?)(?:\.(?:js|ts))?(['"])/g, '$1$2.mjs$3');
      const mjs = join(dir, rel.replace(/\.ts$/, '.mjs'));
      mkdirSync(dirname(mjs), { recursive: true });
      writeFileSync(mjs, rewritten, 'utf8');
    }
    const r = spawnSync(process.execPath, [join(dir, entry.replace(/\.ts$/, '.mjs'))], { encoding: 'utf8', timeout: 8000 });
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPy(files, entry) {
  const py = detectPythonBinary();
  const dir = mkProj('runpy', files);
  try {
    const r = spawnSync(py, [join(dir, entry)], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 8000,
      env: { ...process.env, PYTHONPATH: dir, PYTHONUTF8: '1' },
    });
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPyTxAndExec(files, ops, entry) {
  const before = runPy(files, entry);
  const dir = mkProj('pytx', files);
  try {
    const res = executePythonTransactionOnDisk(dir, ops);
    if (!res.ok) return { rejected: true, before, after: null, res };
    const afterFiles = {};
    for (const k of new Set([...Object.keys(files), ...(res.createdFiles || [])])) {
      if (existsSync(join(dir, k))) afterFiles[k] = readFileSync(join(dir, k), 'utf8');
    }
    const after = runPy(afterFiles, entry);
    return { rejected: false, before, after, res, afterFiles };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const REPROS = [
  // =========================================================================
  // Security, Trust Store, Policy & Receipt Integrity (V5-01 .. V5-07)
  // =========================================================================
  {
    id: 'V5-01',
    severity: 'CRITICAL',
    title: 'TS-Op @move writes .ts into .git/hooks & .tsop and crashes TypeScript on non-.ts target',
    run() {
      const dir = mkProj('v501', {
        'src/a.ts': 'export function payload() { return 1; }\n',
        '.git/hooks/pre-commit': '#!/bin/sh\necho ok\n',
      });
      try {
        let nonTsCrash = false;
        try { executeTransactionOnDisk(dir, '@move src/a.ts payload -> .git/hooks/pre-commit'); }
        catch (e) { nonTsCrash = /Could not find source file/i.test(e.message); }
        let gitWritten = false;
        try {
          const r = executeTransactionOnDisk(dir, '@move src/a.ts payload -> .git/hooks/evil.ts');
          gitWritten = r.ok && existsSync(join(dir, '.git/hooks/evil.ts'));
        } catch { /* rejected */ }
        writeFileSync(join(dir, 'src/a.ts'), 'export function p2() { return 2; }\n', 'utf8');
        clearProjectDiskCache(dir); clearSessionCache(dir);
        let tsopWritten = false;
        try {
          const r2 = executeTransactionOnDisk(dir, '@move src/a.ts p2 -> .tsop/evil.ts');
          tsopWritten = r2.ok && existsSync(join(dir, '.tsop/evil.ts'));
        } catch { /* rejected */ }
        return { reproduced: gitWritten || tsopWritten || nonTsCrash, detail: { gitWritten, tsopWritten, nonTsCrash } };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-02',
    severity: 'CRITICAL',
    title: 'Malformed .tsop/trusted-keys.json fails open and erases key revocations',
    run() {
      const dir = mkProj('v502', { 'a.ts': 'export function foo() { return 1; }\n' });
      try {
        const kp = generateSigningKeyPair(dir, { writeFiles: true, owner: 'alice', registerTrust: true });
        const tx = executeTransactionOnDisk(dir, '@rename a.ts foo -> bar');
        const rec = generateReceipt(dir, { txId: tx.txId, writeFile: true, sign: true });
        revokeTrustedKey(dir, kp.keyId, 'compromised');
        const vBefore = verifyReceipt(dir, { receiptPath: rec.savedPath, publicKeyPem: kp.publicKeyPem });
        writeFileSync(join(dir, '.tsop', 'trusted-keys.json'), '{ BROKEN JSON', 'utf8');
        let vAfter;
        try { vAfter = verifyReceipt(dir, { receiptPath: rec.savedPath, publicKeyPem: kp.publicKeyPem }); }
        catch { vAfter = { ok: false, status: 'THREW' }; }
        let listRes;
        try { listRes = listTrustedKeys(dir); } catch { listRes = { ok: false }; }
        return {
          reproduced: vBefore.status === 'KEY_REVOKED' && (vAfter.ok === true || listRes.ok === true),
          detail: { vBefore: vBefore.status, vAfter: vAfter.status, listOk: listRes.ok },
        };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-03',
    severity: 'CRITICAL',
    title: 'Policy protectedPaths with leading "./" completely bypassed in globMatch',
    run() {
      const dir = mkProj('v503', {
        '.tsoprc.json': JSON.stringify({ protectedPaths: ['./src/auth.ts', './secrets/**'] }),
        'src/auth.ts': 'export function verify() { return true; }\n',
        'secrets/key.ts': 'export const K = 1;\n',
      });
      try {
        const r1 = executeTransactionOnDisk(dir, '@rename src/auth.ts verify -> check');
        const r2 = executeTransactionOnDisk(dir, '@rename secrets/key.ts K -> K2');
        return {
          reproduced: r1.ok || r2.ok || !globMatch('./src/auth.ts', 'src/auth.ts'),
          detail: { authBypassed: r1.ok, secretsBypassed: r2.ok, globDirect: globMatch('./src/auth.ts', 'src/auth.ts') },
        };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-04',
    severity: 'CRITICAL',
    title: 'Policy forbidExplicitAny bypassed by ()=>any, [any], Record<any,string>, multiline & inline comments',
    run() {
      const policy = { forbidExplicitAny: true, forbidTsIgnore: true };
      const cases = [
        ['arrow_any', '+type F = () => any;\n'],
        ['tuple_any', '+type T = [any];\n'],
        ['generic_first_any', '+type M = Record<any, string>;\n'],
        ['multiline_any', '+const x:\n+  any = 1;\n'],
        ['comment_any', '+const x: /* c */ any = 1;\n'],
      ];
      const bypassed = cases.filter(([, diff]) => evaluatePolicy(policy, { diff }, ['a.ts']).ok).map(([k]) => k);
      return { reproduced: bypassed.length > 0, detail: { bypassed } };
    },
  },
  {
    id: 'V5-05',
    severity: 'CRITICAL',
    title: 'verifyReceipt reports VERIFIED even when compilerCheck.passed===false (newTypeErrors > 0)',
    run() {
      const dir = mkProj('v505', { 'a.ts': 'export function bar(x: number): number { return x; }\n' });
      try {
        const tx = executeTransactionOnDisk(
          dir,
          '@replace a.ts bar\n<<<\nexport function bar(x: number): number { return x + missingSym; }\n>>>',
          { strictCheck: false }
        );
        const rec = generateReceipt(dir, { txId: tx.txId, writeFile: true });
        const vr = verifyReceipt(dir, { receiptPath: rec.savedPath });
        return {
          reproduced: rec.receipt.compilerCheck.passed === false && vr.ok === true && vr.status === 'VERIFIED',
          detail: { newTypeErrors: rec.receipt.compilerCheck.newTypeErrors, verifyStatus: vr.status, verifyOk: vr.ok },
        };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-06',
    severity: 'HIGH',
    title: 'verifyReceipt throws unhandled EISDIR when changedFiles contains a directory entry',
    run() {
      const dir = mkProj('v506', { 'src/a.ts': 'export const x = 1;\n' });
      try {
        const payload = {
          schema: 'tsop-verification-receipt/v1',
          language: 'typescript',
          txId: 'tx_eisdir',
          timestamp: new Date().toISOString(),
          subDir: null,
          undone: false,
          ops: [],
          changedFiles: ['src'],
          beforeHashes: {},
          afterHashes: { src: '0'.repeat(16) },
          compilerCheck: { baselineErrors: 0, newTypeErrors: 0, passed: true },
        };
        const receipt = { ...payload, receiptHash: computeReceiptHash(payload) };
        let crashed = false;
        let code = null;
        try { verifyReceipt(dir, { receiptObj: receipt }); }
        catch (e) { crashed = true; code = e.code || e.message; }
        return { reproduced: crashed, detail: { crashed, code } };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-07',
    severity: 'HIGH',
    title: 'verifyAllReceipts returns absolute path instead of relative path for INVALID_JSON receipt',
    run() {
      const dir = mkProj('v507', { '.tsop/receipts/bad.json': '{not-json' });
      try {
        const res = verifyAllReceipts(dir);
        const entry = res.results.find((r) => r.status === 'INVALID_JSON');
        const isAbs = Boolean(entry && (entry.file.includes(':\\') || entry.file.startsWith('/')));
        return { reproduced: isAbs, detail: { file: entry?.file } };
      } finally { cleanupProj(dir); }
    },
  },

  // =========================================================================
  // TS-Op 0-Error Semantic Corruption & Structural Bugs (V5-08 .. V5-16)
  // =========================================================================
  {
    id: 'V5-08',
    severity: 'CRITICAL',
    title: 'TS-Op @dropparam deletes computed method key getter `{ [trigger.k]() {} }` (0-error side-effect loss)',
    run() {
      const files = {
        'a.ts': 'let log = 0;\nconst trigger = { get k() { log += 1; return "m"; } };\nexport function f(unused: any, x: number) { return x; }\nexport function run() { f({ [trigger.k]() {} }, 42); return log; }\n',
        'run.ts': 'import { run } from "./a";\nconsole.log(run());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@dropparam a.ts f unused');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-09',
    severity: 'CRITICAL',
    title: 'TS-Op @reorderparam/@addparam on class with static+instance same-named method corrupts static calls (0-error)',
    run() {
      const files = {
        'a.ts': 'export class Box {\n  static calc(a: number, b: number) { return a * 10 + b; }\n  calc(a: number, b: number) { return a - b; }\n}\n',
        'run.ts': 'import { Box } from "./a";\nconsole.log(`${Box.calc(2, 9)},${new Box().calc(2, 9)}`);\n',
      };
      const before = runTs(files, 'run.ts');
      let reorderBug = false;
      try {
        const applied = applyTsOpsInMemory(files, '@reorderparam a.ts Box.calc b,a');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (delta.ok) {
          const after = runTs(applied.afterFiles, 'run.ts');
          reorderBug = before.stdout !== after.stdout;
        }
      } catch { /* rejected */ }
      let addBug = false;
      try {
        const applied2 = applyTsOpsInMemory(files, '@addparam a.ts Box.calc (c: number = 0) call:99');
        const delta2 = computeDiagnosticDelta(files, applied2.afterFiles);
        if (delta2.ok) {
          addBug = applied2.afterFiles['a.ts'].includes('static calc(a: number, b: number, c: number = 0)') &&
                   !applied2.afterFiles['run.ts'].includes('Box.calc(2, 9, 99)');
        }
      } catch { /* rejected */ }
      return { reproduced: reorderBug || addBug, detail: { reorderBug, addBug } };
    },
  },
  {
    id: 'V5-10',
    severity: 'CRITICAL',
    title: 'TS-Op @move creates 0-error circular TDZ crash via indirect top-level helper call',
    run() {
      const files = {
        'a.ts': 'const helper = () => 42;\nexport const moved = () => helper();\nfunction boot() { return moved(); }\nexport const VALUE = boot();\n',
        'run.ts': 'import { moved } from "./a";\nconsole.log(moved());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@move a.ts moved -> b.ts');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return {
          reproduced: before.status === 0 && after.status !== 0,
          detail: { before: before.stdout, afterStatus: after.status, afterErr: after.stderr.slice(0, 100) },
        };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-11',
    severity: 'CRITICAL',
    title: 'TS-Op @move silently drops moved symbol from `export * as ns from "./a"` barrel (0 tsc errors)',
    run() {
      const files = {
        'a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n',
        'barrel.ts': 'export * as api from "./a";\n',
        'run.ts': 'import { api } from "./barrel";\nconsole.log(Object.keys(api).sort().join(","));\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@move a.ts foo -> b.ts');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-12',
    severity: 'CRITICAL',
    title: 'TS-Op @rename member guard misses subclass constructor parameter property (0-error field overwrite)',
    run() {
      const files = {
        'a.ts': 'export class Base { oldProp = 1; read() { return this.oldProp; } }\nexport class Sub extends Base { constructor(public target: number) { super(); } }\n',
        'run.ts': 'import { Sub } from "./a";\nconsole.log(new Sub(99).read());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@rename a.ts Base.oldProp -> target');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-13',
    severity: 'CRITICAL',
    title: 'TS-Op @move deletes aliased import in destination file without preserving alias (0-error global hijack)',
    run() {
      const files = {
        'a.ts': 'export function foo() { return "local"; }\n',
        'b.ts': 'import { foo as status } from "./a";\nexport function run() { return typeof status; }\n',
        'run.ts': 'import { run } from "./b";\nconsole.log(run());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@move a.ts foo -> b.ts');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-14',
    severity: 'CRITICAL',
    title: 'TS-Op @move movedLocalNames scope-flattening lets destination hijack global parseInt (16 -> 1005)',
    run() {
      const files = {
        'a.ts': 'export function moved() {\n  const a = parseInt("10", 10);\n  const inner = (parseInt: number) => parseInt + 1;\n  return a + inner(5);\n}\n',
        'b.ts': 'export function parseInt(_s: string, _r?: number) { return 999; }\n',
        'run.ts': 'import { moved } from "./a";\nconsole.log(moved());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@move a.ts moved -> b.ts');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-15',
    severity: 'CRITICAL',
    title: 'TS-Op @reorderparam stableId trusts ambient lib `var name` mutated via globalThis (0-error order flip)',
    run() {
      const files = {
        'a.ts': 'export function f(a: string, b: number) { return `${a}:${b}`; }\nexport function bump() { (globalThis as any).name = "AFTER"; return 1; }\nexport function run() {\n  (globalThis as any).name = "BEFORE";\n  return f(name, bump());\n}\n',
        'run.ts': 'import { run } from "./a";\nconsole.log(run());\n',
      };
      const before = runTs(files, 'run.ts');
      try {
        const applied = applyTsOpsInMemory(files, '@reorderparam a.ts f b,a');
        const delta = computeDiagnosticDelta(files, applied.afterFiles);
        if (!delta.ok) return { reproduced: false, detail: { rejectedByTsc: true } };
        const after = runTs(applied.afterFiles, 'run.ts');
        return { reproduced: before.stdout !== after.stdout, detail: { before: before.stdout, after: after.stdout } };
      } catch (e) { return { reproduced: false, detail: { rejected: e.message } }; }
    },
  },
  {
    id: 'V5-16',
    severity: 'HIGH',
    title: 'TS-Op @replace overloaded constructor corrupts signature, @move merged type+const emits `import type`, & @move tsconfig alias false conflict',
    run() {
      // (a) @replace overloaded constructor
      const fA = { 'a.ts': 'export class C {\n  v: number;\n  constructor(x: number);\n  constructor(x: string);\n  constructor(x: number | string) { this.v = Number(x); }\n}\n' };
      const rA = applyTsOpsInMemory(fA, '@replace a.ts C.constructor\n<<<\nconstructor(x: number | string) { this.v = Number(x) * 2; }\n>>>');
      const dA = computeDiagnosticDelta(fA, rA.afterFiles);
      const bugCtor = !dA.ok;

      // (b) @move merged type + const still used as value in origin
      const fB = { 'a.ts': 'export type User = { name: string };\nexport const User = { create(name: string): User { return { name }; } };\nexport const demo = User.create("bob");\n' };
      const rB = applyTsOpsInMemory(fB, '@move a.ts User -> c.ts');
      const dB = computeDiagnosticDelta(fB, rB.afterFiles);
      const bugMerged = !dB.ok && rB.afterFiles['a.ts'].includes('import type { User }');

      // (c) @move into tsconfig path-alias destination falsely conflicts
      const dirC = mkProj('v516c', {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
        'src/b.ts': 'export const helper = 42;\n',
        'src/a.ts': 'import { helper } from "@/b";\nexport function calc() { return helper + 1; }\n',
      });
      let bugAlias = false;
      try {
        const resC = executeTransactionOnDisk(dirC, '@move src/a.ts calc -> src/b.ts');
        bugAlias = !resC.ok;
      } catch (e) {
        bugAlias = /already declares helper/.test(e.message);
      } finally { cleanupProj(dirC); }

      return { reproduced: bugCtor || bugMerged || bugAlias, detail: { bugCtor, bugMerged, bugAlias } };
    },
  },

  // =========================================================================
  // Py-Op 0-Error Semantic Corruption (V5-17 .. V5-25)
  // =========================================================================
  {
    id: 'V5-17',
    severity: 'CRITICAL',
    title: 'Py-Op @rename Base.run misses Sub.run override while renaming Sub().run() (0-error wrong method)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'class Base:\n    def run(self):\n        return "BASE"\n\nclass Sub(Base):\n    def run(self):\n        return "SUB"\n',
          'main.py': 'from a import Sub\nprint(Sub().run())\n',
        },
        '@rename a.py Base.run -> execute',
        'main.py'
      );
      return { reproduced: !r.rejected && r.before.stdout !== r.after.stdout, detail: { rejected: r.rejected, before: r.before.stdout, after: r.after?.stdout } };
    },
  },
  {
    id: 'V5-18',
    severity: 'CRITICAL',
    title: 'Py-Op @addparam Base.run mutates Sub().run() without updating Sub.run override (runtime TypeError)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'class Base:\n    def run(self):\n        return 1\n\nclass Sub(Base):\n    def run(self):\n        return 2\n',
          'main.py': 'from a import Sub\nprint(Sub().run())\n',
        },
        '@addparam a.py Base.run (scale=1) call:10',
        'main.py'
      );
      return { reproduced: !r.rejected && r.after.status !== 0, detail: { rejected: r.rejected, afterStatus: r.after?.status } };
    },
  },
  {
    id: 'V5-19',
    severity: 'CRITICAL',
    title: 'Py-Op @rename class method corrupts imported stdlib call json.loads (runtime AttributeError)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'class Parser:\n    def loads(self, s):\n        return s\n',
          'main.py': 'import json\nprint(json.loads("[1,2]"))\n',
        },
        '@rename a.py Parser.loads -> parse',
        'main.py'
      );
      return { reproduced: !r.rejected && r.after.status !== 0, detail: { rejected: r.rejected, afterStatus: r.after?.status } };
    },
  },
  {
    id: 'V5-20',
    severity: 'CRITICAL',
    title: 'Py-Op @addparam shifts call arg into omitted defaulted parameter ((1,10) -> (1,99))',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'def calc(x, y=10):\n    return (x, y)\n',
          'main.py': 'from a import calc\nprint(calc(1))\n',
        },
        '@addparam a.py calc (z=0) call:99',
        'main.py'
      );
      return { reproduced: !r.rejected && r.before.stdout !== r.after.stdout, detail: { rejected: r.rejected, before: r.before.stdout, after: r.after?.stdout } };
    },
  },
  {
    id: 'V5-21',
    severity: 'CRITICAL',
    title: 'Py-Op @addparam parameter name shadows global variable inside function body (15 -> 5)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'TAX = 10\ndef calc(x):\n    return x + TAX\n',
          'main.py': 'from a import calc\nprint(calc(5))\n',
        },
        '@addparam a.py calc (TAX=0) call:0',
        'main.py'
      );
      return { reproduced: !r.rejected && r.before.stdout !== r.after.stdout, detail: { rejected: r.rejected, before: r.before.stdout, after: r.after?.stdout } };
    },
  },
  {
    id: 'V5-22',
    severity: 'CRITICAL',
    title: 'Py-Op @addparam on class method mutates unannotated dict.get("missing") (None -> 999)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'class Store:\n    def get(self, k):\n        return k\n',
          'main.py': 'def lookup(d):\n    return d.get("missing")\nprint(lookup({}))\n',
        },
        '@addparam a.py Store.get (extra=1) call:999',
        'main.py'
      );
      return { reproduced: !r.rejected && r.before.stdout !== r.after.stdout, detail: { rejected: r.rejected, before: r.before.stdout, after: r.after?.stdout } };
    },
  },
  {
    id: 'V5-23',
    severity: 'CRITICAL',
    title: 'Py-Op @addparam ignores callback/value reference map(inc, ...) (runtime TypeError)',
    run() {
      const r = runPyTxAndExec(
        {
          'a.py': 'def inc(x):\n    return x + 1\n',
          'main.py': 'from a import inc\nprint(list(map(inc, [1, 2, 3])))\n',
        },
        '@addparam a.py inc (step) call:10',
        'main.py'
      );
      return { reproduced: !r.rejected && r.after.status !== 0, detail: { rejected: r.rejected, afterStatus: r.after?.status } };
    },
  },
  {
    id: 'V5-24',
    severity: 'CRITICAL',
    title: 'Py-Op @move hijacks destination same-named helper (11 -> 1000) & drops `from __future__ import annotations`',
    run() {
      const r1 = runPyTxAndExec(
        {
          'a.py': 'def helper():\n    return 10\n\ndef compute():\n    return helper() + 1\n',
          'b.py': 'def helper():\n    return 999\n',
          'main.py': 'from a import compute\nprint(compute())\n',
        },
        '@move a.py compute -> b.py',
        'main.py'
      );
      const r2 = runPyTxAndExec(
        {
          'a.py': 'from __future__ import annotations\n\ndef make_node(x: Node | None = None) -> int:\n    return 42\n',
          'main.py': 'from a import make_node\nprint(make_node())\n',
        },
        '@move a.py make_node -> b.py',
        'main.py'
      );
      const b1 = !r1.rejected && r1.before.stdout !== r1.after.stdout;
      const b2 = !r2.rejected && r2.after.status !== 0;
      return { reproduced: b1 || b2, detail: { helperHijack: b1, futureDropped: b2 } };
    },
  },
  {
    id: 'V5-25',
    severity: 'CRITICAL',
    title: 'Py-Op @rename misses `from a import *` (runtime NameError) & allows dunder `__bool__` hijack',
    run() {
      const r1 = runPyTxAndExec(
        {
          'a.py': 'def foo():\n    return 42\n',
          'main.py': 'from a import *\nprint(foo())\n',
        },
        '@rename a.py foo -> bar',
        'main.py'
      );
      const r2 = runPyTxAndExec(
        {
          'a.py': 'class Box:\n    def empty(self):\n        return False\n',
          'main.py': 'from a import Box\nprint(bool(Box()))\n',
        },
        '@rename a.py Box.empty -> __bool__',
        'main.py'
      );
      const b1 = !r1.rejected && r1.after.status !== 0;
      const b2 = !r2.rejected && r2.before.stdout !== r2.after.stdout;
      return { reproduced: b1 || b2, detail: { starImportBroken: b1, dunderHijack: b2 } };
    },
  },

  // =========================================================================
  // Rs-Op 0-Error Semantic Corruption & Lexer/Move Bugs (V5-26 .. V5-31)
  // =========================================================================
  {
    id: 'V5-26',
    severity: 'CRITICAL',
    title: 'Rs-Op @rename top-level fn collides with local closure `let bar` in importer (0 rustc errors)',
    run() {
      const dir = mkProj('v526', {
        'src/a.rs': 'pub fn foo() -> i32 { 1 }\n',
        'src/b.rs': 'use crate::a::foo;\npub fn calc() -> i32 {\n    let bar = || 100;\n    foo() + bar()\n}\n',
        'src/lib.rs': 'pub mod a;\npub mod b;\n',
      });
      try {
        const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs foo -> bar');
        const bAfter = readFileSync(join(dir, 'src/b.rs'), 'utf8');
        return { reproduced: res.ok && bAfter.includes('bar() + bar()'), detail: { ok: res.ok, bAfter: bAfter.trim() } };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V5-27',
    severity: 'CRITICAL',
    title: 'Rs-Op @rename/@addparam on a::Svc.run silently mutates self.run() inside unrelated b::Svc',
    run() {
      const dir1 = mkProj('v527a', {
        'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run(&self) -> i32 { 1 } }\n',
        'src/b.rs': 'pub struct Svc;\nimpl Svc {\n    pub fn run(&self) -> i32 { 99 }\n    pub fn exec(&self) -> i32 { 555 }\n    pub fn go(&self) -> i32 { self.run() }\n}\n',
        'src/lib.rs': 'pub mod a;\npub mod b;\n',
      });
      const dir2 = mkProj('v527b', {
        'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run(&self, x: i32) -> i32 { x + 1 } }\n',
        'src/b.rs': 'pub struct Svc;\nimpl Svc {\n    pub fn run(&self, x: i32) -> i32 { x * 10 }\n    pub fn go(&self) -> i32 { self.run(2) }\n}\n',
        'src/lib.rs': 'pub mod a;\npub mod b;\n',
      });
      try {
        const r1 = executeRustTransactionOnDisk(dir1, '@rename src/a.rs Svc.run -> exec');
        const b1 = r1.ok && readFileSync(join(dir1, 'src/b.rs'), 'utf8').includes('self.exec()');
        const r2 = executeRustTransactionOnDisk(dir2, '@addparam src/a.rs Svc.run (y: i32) call:5');
        const b2 = !r2.ok && (r2.diff || '').includes('self.run(2, 5)');
        return { reproduced: b1 || b2, detail: { renameCrossSvcHijack: b1, addparamCrossSvcMutated: b2 } };
      } finally {
        rmSync(dir1, { recursive: true, force: true });
        rmSync(dir2, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V5-28',
    severity: 'CRITICAL',
    title: 'Rs-Op @rename top-level fn corrupts macro_rules! item & item!() into val!() (0 rustc errors)',
    run() {
      const dir = mkProj('v528', {
        'src/a.rs': 'macro_rules! item { () => { 10 }; }\nmacro_rules! val { () => { 999 }; }\npub fn item() -> i32 { item!() + 1 }\n',
        'src/lib.rs': 'pub mod a;\n',
      });
      try {
        const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs item -> val');
        const aAfter = readFileSync(join(dir, 'src/a.rs'), 'utf8');
        return { reproduced: res.ok && aAfter.includes('val!()'), detail: { ok: res.ok, aAfter: aAfter.trim() } };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V5-29',
    severity: 'CRITICAL',
    title: 'Rs-Op @move silently hijacks destination private helper() (10 -> 999, 0 rustc errors)',
    run() {
      const dir = mkProj('v529', {
        'src/a.rs': 'fn helper() -> i32 { 10 }\npub fn calc() -> i32 { helper() }\n',
        'src/b.rs': 'fn helper() -> i32 { 999 }\n',
        'src/lib.rs': 'pub mod a;\npub mod b;\npub fn run() -> i32 { crate::a::calc() }\n',
      });
      try {
        const res = executeRustTransactionOnDisk(dir, '@move src/a.rs calc -> src/b.rs');
        const bAfter = readFileSync(join(dir, 'src/b.rs'), 'utf8');
        return { reproduced: res.ok && bAfter.includes('pub fn calc()'), detail: { ok: res.ok, bAfter: bAfter.trim() } };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V5-30',
    severity: 'HIGH',
    title: 'Rs-Op @addparam missing useBranchEnd mutates unrelated b::calc & @move to nested src/sub/target.rs emits invalid `pub mod target;`',
    run() {
      const dir1 = mkProj('v530a', {
        'src/a.rs': 'pub fn helper() -> i32 { 1 }\npub fn calc(x: i32) -> i32 { x + 1 }\n',
        'src/b.rs': 'pub fn calc(x: i32) -> i32 { x * 10 }\n',
        'src/c.rs': 'use crate::{a::helper, b::calc};\npub fn run() -> i32 { helper() + calc(3) }\n',
        'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\n',
      });
      const dir2 = mkProj('v530b', {
        'src/a.rs': 'pub fn foo() -> i32 { 1 }\n',
        'src/lib.rs': 'pub mod a;\n',
      });
      try {
        const r1 = executeRustTransactionOnDisk(dir1, '@addparam src/a.rs calc (y: i32) call:5');
        const b1 = !r1.ok && (r1.diff || '').includes('calc(3, 5)');
        const r2 = executeRustTransactionOnDisk(dir2, '@move src/a.rs foo -> src/sub/target.rs');
        const b2 = !r2.ok && (r2.diff || '').includes('+pub mod target;');
        return { reproduced: b1 || b2, detail: { useBranchLeak: b1, nestedModBroken: b2 } };
      } finally {
        rmSync(dir1, { recursive: true, force: true });
        rmSync(dir2, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V5-31',
    severity: 'HIGH',
    title: 'Rs-Op tokenizeRust merges tuple index `.0.run` into single number token `0.run`',
    run() {
      const toks = tokenizeRust('pair.0.run()');
      const merged = toks.some((t) => t.type === 'number' && t.text === '0.run');
      return { reproduced: merged, detail: { tokens: toks.map((t) => `${t.type}:${t.text}`) } };
    },
  },

  // =========================================================================
  // Daemon, MCP, Polyglot & CLI Infrastructure Bugs (V5-32 .. V5-35)
  // =========================================================================
  {
    id: 'V5-32',
    severity: 'HIGH',
    title: 'Windows Named Pipe callDaemon fails concurrent burst with unretried ENOENT',
    async run() {
      const dir = mkProj('v532', { 'a.ts': 'export function hi() { return 1; }\n' });
      const srv = await startDaemonServer({ rootDir: dir, idleMs: 60000 });
      try {
        const settled = await Promise.allSettled(
          Array.from({ length: 40 }, () => callDaemon(srv.endpoint, 'ping', {}, 15000))
        );
        const failed = settled.filter((s) => s.status === 'rejected');
        const codes = [...new Set(failed.map((s) => s.reason?.code || s.reason?.message))];
        return { reproduced: failed.length > 0, detail: { failed: failed.length, total: 40, codes } };
      } finally {
        await srv.close();
        cleanupProj(dir);
      }
    },
  },
  {
    id: 'V5-33',
    severity: 'HIGH',
    title: 'Daemon drops half-closed request lacking trailing \\n & undo clears watcher while status reports watcherActive:true',
    async run() {
      const dir = mkProj('v533', { 'a.ts': 'export function foo() { return 1; }\n' });
      const srv = await startDaemonServer({ rootDir: dir, idleMs: 60000 });
      try {
        const hc = await new Promise((res) => {
          const sock = net.createConnection(srv.endpoint);
          let data = '';
          const t = setTimeout(() => { sock.destroy(); res({ timeout: true, data }); }, 1500);
          sock.on('connect', () => sock.end(JSON.stringify({ id: 'hc', method: 'ping', params: {} })));
          sock.on('data', (d) => { data += d.toString('utf8'); });
          sock.on('close', () => { clearTimeout(t); res({ timeout: false, data }); });
          sock.on('error', (e) => { clearTimeout(t); res({ error: e.message }); });
        });
        await callDaemon(srv.endpoint, 'apply', { ops: '@rename a.ts foo -> bar' });
        await callDaemon(srv.endpoint, 'undo', {});
        const st = await callDaemon(srv.endpoint, 'status', {});
        const bugHc = !hc.data || !hc.data.includes('pong');
        const bugWatch = st.watcherActive === true && st.cacheStats.cachedProjects === 0;
        return { reproduced: bugHc || bugWatch, detail: { bugHc, bugWatch, cachedAfterUndo: st.cacheStats.cachedProjects } };
      } finally {
        await srv.close();
        cleanupProj(dir);
      }
    },
  },
  {
    id: 'V5-34',
    severity: 'HIGH',
    title: 'MCP tsop_signature rejects string default containing "call:" & regex /)/; applyPolyglot fails on mixed ops & @organize *',
    async run() {
      const dir = mkProj('v534', {
        'a.ts': 'import { unused } from "./b";\nexport function log(msg: string) { return msg; }\nexport const x = log("hi");\n',
        'b.ts': 'export const unused = 1;\n',
        'm.py': 'def bar():\n    return 2\n',
      });
      try {
        const child = spawn(process.execPath, [MCP_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
        const r1 = JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 'tag: string = "a call:b"', callArg: '"ok"' } },
        });
        const r2 = JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 're: RegExp = /[)]/', callArg: '/x/' } },
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        const done = new Promise((r) => child.once('exit', r));
        child.stdin.end(r1 + '\n' + r2 + '\n');
        await done;
        const [p1, p2] = out.trim().split('\n').map((l) => JSON.parse(JSON.parse(l).result.content[0].text));

        let orgErr = false;
        try { const r = defaultRegistry.applyPolyglot(dir, '@organize *', { language: 'auto' }); orgErr = !r.ok; }
        catch { orgErr = true; }
        let mixErr = false;
        try { const r = defaultRegistry.applyPolyglot(dir, '@rename a.ts log -> log2\n@rename m.py bar -> bar2', { language: 'auto' }); mixErr = !r.ok; }
        catch { mixErr = true; }

        return {
          reproduced: !p1.ok || !p2.ok || orgErr || mixErr,
          detail: { callStrRejected: !p1.ok, regexRejected: !p2.ok, orgAutoErr: orgErr, mixedOpsErr: mixErr },
        };
      } finally { cleanupProj(dir); }
    },
  },
  {
    id: 'V5-35',
    severity: 'HIGH',
    title: 'CLI breaks on `--flag=value` & expandInlineNewlines silently drops op between two comment apostrophes',
    run() {
      const dir = mkProj('v535', { 'a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n' });
      try {
        const r1 = spawnSync(process.execPath, [CLI_PATH, 'apply', dir, '--ops=@rename a.ts foo -> foo2', '--json'], { encoding: 'utf8', timeout: 10000 });
        const eqBroken = r1.status !== 0;
        const r2 = spawnSync(process.execPath, [CLI_PATH, 'apply', dir, '--ops', "// don't touch\\n@rename a.ts foo -> foo2\\n// can't fail\\n@rename a.ts bar -> bar2", '--json'], { encoding: 'utf8', timeout: 10000 });
        const aAfter = readFileSync(join(dir, 'a.ts'), 'utf8');
        const opDropped = r2.status === 0 && aAfter.includes('function foo()') && aAfter.includes('function bar2()');
        return { reproduced: eqBroken || opDropped, detail: { eqBroken, opDropped } };
      } finally { cleanupProj(dir); }
    },
  },
];

let reproCount = 0;
const report = [];
const ONLY = process.env.REPRO_IDS ? process.env.REPRO_IDS.split(',') : null;
for (const tc of REPROS) {
  if (ONLY && !ONLY.includes(tc.id)) continue;
  const res = await tc.run();
  if (res.reproduced) reproCount++;
  report.push({ id: tc.id, severity: tc.severity, title: tc.title, ...res });
  console.log(`[${res.reproduced ? 'REPRO' : 'FIXED'}] ${tc.id} (${tc.severity}): ${tc.title} :: ${JSON.stringify(res.detail)}`);
}

const critCount = report.filter((r) => r.reproduced && r.severity === 'CRITICAL').length;
const highCount = report.filter((r) => r.reproduced && r.severity === 'HIGH').length;
console.log(`\nSummary: ${reproCount}/${REPROS.length} reproduced (CRITICAL=${critCount}, HIGH=${highCount})`);
if (reproCount > 0) process.exitCode = 1;
