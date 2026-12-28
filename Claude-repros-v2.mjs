// Gemini-minimal-repros-v2.mjs — Deterministic Minimal Reproducers for 20 New Bugs in b210258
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
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

import {
  ts,
  applyTsOpsInMemory,
  executeTransactionOnDisk,
  planTransactionOnDisk,
  undoTransactionOnDisk,
  computeDiagnosticDelta,
  clearSessionCache,
  clearProjectDiskCache,
  generateSigningKeyPair,
  revokeTrustedKey,
  generateReceipt,
  verifyReceipt,
  computeReceiptHash,
} from './Gemini-tsop-engine.mjs';
import { auditGitPr } from './Gemini-op-protocol.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = join(__dirname, 'Gemini-tsop-mcp.mjs');

function runVm(files, entry = 'main.ts') {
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
      { Math, JSON, Array, Object, Number, String, Error }
    );
    fn(mod.exports, (s) => load(s), mod);
    return mod.exports;
  };
  return JSON.stringify(load(entry).run());
}

const CASES = [
  // ======================== CRITICAL SECURITY ========================
  {
    id: 'V2-01',
    severity: 'CRITICAL',
    area: 'crypto-trust',
    title: 'Revoked Ed25519 key bypass via tampered/omitted `signature.keyId`',
    location: 'Gemini-tsop-engine.mjs:3329-3385 (verifyReceipt)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-01-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function f(): number { return 1; }\n', 'utf8');
        const kp = generateSigningKeyPair(dir, { writeFiles: true, registerTrust: true, owner: 'Alice' });
        const tx = executeTransactionOnDisk(dir, '@rename a.ts f -> g', { useCache: false });
        const rec = generateReceipt(dir, { txId: tx.txId, writeFile: true, sign: true });
        revokeTrustedKey(dir, kp.keyId, 'compromised');
        const revokedRes = verifyReceipt(dir, { receiptPath: rec.savedPath, requireSignature: true });
        const forged = JSON.parse(readFileSync(rec.savedPath, 'utf8'));
        forged.signature.keyId = '0000000000000000';
        const forgedPath = join(dir, '.tsop', 'receipts', 'forged.json');
        writeFileSync(forgedPath, JSON.stringify(forged, null, 2), 'utf8');
        const bypassRes = verifyReceipt(dir, { receiptPath: forgedPath, requireSignature: true });
        return {
          reproduced: revokedRes.status === 'KEY_REVOKED' && bypassRes.ok && bypassRes.signatureStatus === 'VALID',
          detail: `revoked=${revokedRes.status} -> tamperedKeyId=${bypassRes.status}/${bypassRes.signatureStatus} (ok=${bypassRes.ok})`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-02',
    severity: 'CRITICAL',
    area: 'mcp-security',
    title: 'MCP shortcut tools (`tsop_rename`, `tsop_signature`, `tsop_move`) allow DSL newline injection',
    location: 'Gemini-tsop-mcp.mjs:348-396 (handleToolCall)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-02-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function f(a: number): number { return a; }\nexport const secret = "safe";\n', 'utf8');
        const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
        const call = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'tsop_signature',
            arguments: {
              projectDir: dir,
              action: 'add',
              file: 'a.ts',
              funcName: 'f',
              paramDecl: 'b: number = 1',
              callArg: '1\n@replace a.ts secret\n<<<\nexport const secret = "INJECTED";\n>>>',
            },
          },
        });
        spawnSync(process.execPath, [MCP_SCRIPT], { input: `${init}\n${call}\n`, encoding: 'utf8', timeout: 15000 });
        const disk = readFileSync(join(dir, 'a.ts'), 'utf8');
        return {
          reproduced: disk.includes('INJECTED'),
          detail: `a.ts on disk: ${JSON.stringify(disk)}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-03',
    severity: 'CRITICAL',
    area: 'polyglot-security',
    title: 'Py-Op & Rs-Op `@move` path traversal writes files outside project root (`../escaped.*`)',
    location: 'Gemini-pyop-adapter.mjs:183 & Gemini-rsop-adapter.mjs:1152',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v2-03-'));
      const pyProj = join(cage, 'pyproj');
      const rsProj = join(cage, 'rsproj');
      mkdirSync(join(pyProj, 'sub'), { recursive: true });
      mkdirSync(join(rsProj, 'src'), { recursive: true });
      try {
        writeFileSync(join(pyProj, 'sub', 'a.py'), 'def foo(x):\n    return x + 1\n', 'utf8');
        executePythonTransactionOnDisk(pyProj, '@move sub/a.py foo -> ../escaped.py');
        const pyEsc = existsSync(join(cage, 'escaped.py'));

        writeFileSync(join(rsProj, 'src', 'lib.rs'), 'pub mod a;\n', 'utf8');
        writeFileSync(join(rsProj, 'src', 'a.rs'), 'pub fn foo(x: i32) -> i32 { x + 1 }\n', 'utf8');
        executeRustTransactionOnDisk(rsProj, '@move src/a.rs foo -> ../escaped.rs', { strictCheck: false });
        const rsEsc = existsSync(join(cage, 'escaped.rs'));
        return {
          reproduced: pyEsc && rsEsc,
          detail: `pyEscaped=${pyEsc}, rsEscaped=${rsEsc}`,
        };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-04',
    severity: 'HIGH',
    area: 'git-security',
    title: '`auditGitPr` passes unsanitized `baseRef` to `git diff` without `--` (arbitrary file write via `--output=...`)',
    location: 'Gemini-op-protocol.mjs:400-412 (getGitChangedFiles)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-04-'));
      try {
        spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
        spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir, encoding: 'utf8' });
        spawnSync('git', ['config', 'user.name', 'T'], { cwd: dir, encoding: 'utf8' });
        writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
        spawnSync('git', ['add', '.'], { cwd: dir, encoding: 'utf8' });
        spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, encoding: 'utf8' });
        const target = join(dir, 'git-injected.txt');
        auditGitPr(dir, { baseRef: `--output=${target}`, headRef: 'HEAD' });
        const created = existsSync(`${target}...HEAD`) || existsSync(`${target}..HEAD`) || existsSync(target);
        return { reproduced: created, detail: `createdFileViaGitFlag=${created}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-05',
    severity: 'HIGH',
    area: 'undo-security',
    title: '`undoTransactionOnDisk` lacks root containment check (journal `../` overwrites files outside root)',
    location: 'Gemini-tsop-engine.mjs:2645-2672 (undoTransactionOnDisk)',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v2-05-'));
      const proj = join(cage, 'proj');
      mkdirSync(join(proj, '.tsop'), { recursive: true });
      try {
        const victim = join(cage, 'victim.txt');
        writeFileSync(victim, 'SAFE', 'utf8');
        const entry = {
          type: 'apply',
          txId: 'tx_evil',
          timestamp: new Date().toISOString(),
          changedFiles: ['../victim.txt'],
          beforeSnapshots: { '../victim.txt': 'OVERWRITTEN' },
          afterHashes: {},
        };
        writeFileSync(join(proj, '.tsop', 'journal.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
        undoTransactionOnDisk(proj, { txId: 'tx_evil', force: true });
        const after = readFileSync(victim, 'utf8');
        return { reproduced: after === 'OVERWRITTEN', detail: `victim.txt became ${JSON.stringify(after)}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-06',
    severity: 'HIGH',
    area: 'crypto-receipt',
    title: '`verifyReceipt` silently reports VERIFIED when `afterHashes[file]` is omitted/empty',
    location: 'Gemini-tsop-engine.mjs:3415-3419 (verifyReceipt)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-06-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export const x = 1;\n', 'utf8');
        const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { useCache: false });
        const gen = generateReceipt(dir, { txId: tx.txId });
        const { receiptHash: _old, ...payload } = gen.receipt;
        payload.afterHashes = {};
        writeFileSync(join(dir, 'a.ts'), 'export const HACKED = 999;\n', 'utf8');
        const crafted = { ...payload, receiptHash: computeReceiptHash(payload) };
        const v = verifyReceipt(dir, { receiptObj: crafted });
        return { reproduced: v.ok && v.status === 'VERIFIED', detail: `status=${v.status}, ok=${v.ok}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  // ======================== CRITICAL TS-OP SEMANTIC CORRUPTION ========================
  {
    id: 'V2-07',
    severity: 'CRITICAL',
    area: 'ts-move',
    title: 'b210258 regression: `@move` drops import from `./dep1` when dest already imports same name from `./dep2` (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:2005-2034 (opMoveSymbol)',
    run() {
      const files = {
        'dep1.ts': 'export const val = 10;\n',
        'dep2.ts': 'export const val = 999;\n',
        'a.ts': "import { val } from './dep1';\nexport function f1(): number { return val + 1; }\n",
        'b.ts': "import { val } from './dep2';\nexport function f2(): number { return val + 2; }\n",
        'main.ts': "import { f1 } from './a';\nimport { f2 } from './b';\nexport function run() { return [f1(), f2()]; }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@move a.ts f1 -> b.ts');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },
  {
    id: 'V2-08',
    severity: 'CRITICAL',
    area: 'ts-move',
    title: '`@move a.ts f -> ./a.ts` bypasses `fromRel === toRel`, returns `ok:true` & wipes all other code in `a.ts`!',
    location: 'Gemini-tsop-engine.mjs:1826 (opMoveSymbol)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-08-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function f(): number { return 42; }\nexport const KEEP_ME = 1;\n', 'utf8');
        const res = executeTransactionOnDisk(dir, '@move a.ts f -> ./a.ts', { useCache: false });
        const disk = readFileSync(join(dir, 'a.ts'), 'utf8');
        return {
          reproduced: res.ok && !disk.includes('KEEP_ME'),
          detail: `ok=${res.ok}, disk=${JSON.stringify(disk)}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-09',
    severity: 'CRITICAL',
    area: 'ts-dropparam',
    title: '`@dropparam` ignores `const g = f` alias (`classifyNonCallRef === "alias"` skipped) -> 0 tsc errors & silent arg shift!',
    location: 'Gemini-tsop-engine.mjs:1559-1565 (opDropParam)',
    run() {
      const files = {
        'a.ts': 'export function f(unused: number, b: number = 10, c: number = 0): number { return b * 10 + c; }\n',
        'main.ts': "import { f } from './a';\nconst g = f;\nexport function run() { return g(1, 20); }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@dropparam a.ts f unused');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },
  {
    id: 'V2-10',
    severity: 'CRITICAL',
    area: 'ts-dropparam',
    title: '`@dropparam` drops getter (`o.x`), indexed access (`o["a"]`), and coercion (`` `${o}` ``, `+o`) args, silently erasing side effects (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:1255-1269 (hasEffect) & 1574 (opDropParam)',
    run() {
      const files = {
        'a.ts': 'export function f(unused: number, b: number): number { return b; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { let s = 0; const o = { get x() { s += 7; return 1; } }; const r = f(o.x, 5); return r + s; }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@dropparam a.ts f unused');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },
  {
    id: 'V2-11',
    severity: 'CRITICAL',
    area: 'ts-reorderparam',
    title: '`@reorderparam` swaps `(x, o.v)` / `` (`${coercer}`, x) `` when getter/coercer mutates `x` (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:1723-1725 (opReorderParams)',
    run() {
      const files = {
        'a.ts': 'export function f(a: number, b: number): number { return a * 100 + b; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { let x = 1; const o = { get v() { x = 9; return 2; } }; return f(x, o.v); }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@reorderparam a.ts f b, a');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },
  {
    id: 'V2-12',
    severity: 'CRITICAL',
    area: 'ts-reorderparam',
    title: '`@reorderparam` swaps destructured params `{ x = ++s }, { y = ++s }` reversing default side effects (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:1659-1664 (opReorderParams)',
    run() {
      const files = {
        'a.ts': 'export let s = 0;\nexport function f({ x = ++s }: any, { y = ++s }: any): number { return x * 10 + y; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { const a = {}; const b = {}; return f(a, b); }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@reorderparam a.ts f { y = ++s }, { x = ++s }');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },
  {
    id: 'V2-13',
    severity: 'CRITICAL',
    area: 'ts-addparam',
    title: '`@addparam` shadowing guard bypassed by Unicode (`옵션`), constructor modifier (`public x`), and destructured (`{ k }`) params (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:1409-1420 (opAddParam)',
    run() {
      const f1 = {
        'a.ts': 'const 옵션 = 100;\nexport function f(x: number): number { return x + 옵션; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { return f(1); }\n",
      };
      const r1 = applyTsOpsInMemory(f1, '@addparam a.ts f (옵션: number = 999) call:999').afterFiles;
      const d1 = computeDiagnosticDelta(f1, r1);
      const h1 = d1.ok && runVm(f1) !== runVm(r1);

      const f2 = {
        'a.ts': 'const x = 100;\nexport class C { total: number; constructor(a: number) { this.total = a + x; } }\n',
        'main.ts': "import { C } from './a';\nexport function run() { return new C(1).total; }\n",
      };
      const r2 = applyTsOpsInMemory(f2, '@addparam a.ts C.constructor (public x: number = 999) call:999').afterFiles;
      const d2 = computeDiagnosticDelta(f2, r2);
      const h2 = d2.ok && runVm(f2) !== runVm(r2);

      const f3 = {
        'a.ts': 'const k = 50;\nexport function f(a: number): number { return a + k; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { return f(1); }\n",
      };
      const r3 = applyTsOpsInMemory(f3, '@addparam a.ts f ({ k }: { k: number } = { k: 999 }) call:{ k: 999 }').afterFiles;
      const d3 = computeDiagnosticDelta(f3, r3);
      const h3 = d3.ok && runVm(f3) !== runVm(r3);

      return {
        reproduced: h1 && h2 && h3,
        detail: `unicode=${h1}, constructorModifier=${h2}, destructured=${h3}`,
      };
    },
  },
  {
    id: 'V2-14',
    severity: 'CRITICAL',
    area: 'ts-rename',
    title: '`@rename Sub.foo -> bar` silently overrides `Base.bar()`, hijacking `this.bar()` (0 tsc errors!)',
    location: 'Gemini-tsop-engine.mjs:1368-1391 (opRename)',
    run() {
      const files = {
        'a.ts': 'export class Base { bar(): number { return 10; } callBar(): number { return this.bar(); } }\nexport class Sub extends Base { foo(): number { return 999; } }\n',
        'main.ts': "import { Sub } from './a';\nexport function run() { const s = new Sub(); return [s.callBar(), s.foo()]; }\n",
      };
      const before = runVm(files);
      const { afterFiles } = applyTsOpsInMemory(files, '@rename a.ts Sub.foo -> bar');
      const delta = computeDiagnosticDelta(files, afterFiles);
      const after = runVm(afterFiles);
      return {
        reproduced: delta.ok && before !== after,
        detail: `tscOk=${delta.ok}, VM before=${before}, after=${after}`,
      };
    },
  },

  // ======================== HIGH TS-OP ENGINE, CACHE & MCP ========================
  {
    id: 'V2-15',
    severity: 'HIGH',
    area: 'ts-syntax',
    title: '`@dropparam` trailing comma emits `f(,)` AND `@addparam` unparenthesized arrow `x =>` emits `x, y =>`',
    location: 'Gemini-tsop-engine.mjs:1426, 1538, 1576',
    run() {
      const fDrop = {
        'a.ts': 'export function f(\n  unused: number,\n): number { return 42; }\n',
        'main.ts': "import { f } from './a';\nexport function run() { return f(\n  1,\n); }\n",
      };
      const dDrop = computeDiagnosticDelta(fDrop, applyTsOpsInMemory(fDrop, '@dropparam a.ts f unused').afterFiles);
      const fArrow = { 'a.ts': 'export const f = x => x + 1;\n' };
      const dArrow = computeDiagnosticDelta(fArrow, applyTsOpsInMemory(fArrow, '@addparam a.ts f (y: number = 2) call:2').afterFiles);
      return {
        reproduced: !dDrop.ok && !dArrow.ok,
        detail: `dropTrailingCommaErrs=${dDrop.newErrors.length}, arrowAddParamErrs=${dArrow.newErrors.length}`,
      };
    },
  },
  {
    id: 'V2-16',
    severity: 'HIGH',
    area: 'ts-parser-cache',
    title: 'Malformed `@replace` missing `>>>` swallows subsequent ops AND `SESSION_CACHE` retains stale `tsconfig.json`',
    location: 'Gemini-tsop-engine.mjs:2258-2266 (applyTsOpsInMemory) & 868 (getOrCreateSession)',
    run() {
      const resSwallow = applyTsOpsInMemory(
        { 'a.ts': 'export function f(): number { return 1; }\nexport function g(): number { return 2; }\n' },
        '@replace a.ts f\n<<<\nexport function f(): number { return 10; }\n@rename a.ts g -> h'
      );
      const swallowed = resSwallow.afterFiles['a.ts'].includes('@rename a.ts g -> h');

      const dir = mkdtempSync(join(tmpdir(), 'v2-16-'));
      let staleCache = false;
      try {
        clearSessionCache();
        clearProjectDiskCache();
        writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: false } }), 'utf8');
        writeFileSync(join(dir, 'a.ts'), 'export function f(x: number): number { return x; }\n', 'utf8');
        executeTransactionOnDisk(dir, '@rename a.ts f -> g', { useCache: true });
        writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }), 'utf8');
        const rCached = executeTransactionOnDisk(dir, '@replace a.ts g\n<<<\nexport function g(x) { return x; }\n>>>', { useCache: true });
        clearSessionCache();
        clearProjectDiskCache();
        const rFresh = planTransactionOnDisk(dir, '@replace a.ts g\n<<<\nexport function g(y) { return y; }\n>>>', { useCache: false });
        staleCache = rCached.ok && !rFresh.ok;
      } finally {
        clearSessionCache();
        clearProjectDiskCache();
        rmSync(dir, { recursive: true, force: true });
      }
      return { reproduced: swallowed && staleCache, detail: `swallowedUnclosedReplace=${swallowed}, staleTsconfigCache=${staleCache}` };
    },
  },
  {
    id: 'V2-17',
    severity: 'HIGH',
    area: 'ts-move',
    title: '`@move` breaks `import type` upgrade (drops value import) AND prepends import before `#!/usr/bin/env node` shebang',
    location: 'Gemini-tsop-engine.mjs:2005-2034 & 2112 (opMoveSymbol)',
    run() {
      const f1 = {
        'dep.ts': 'export class Box { constructor(public v: number) {} }\n',
        'a.ts': "import { Box } from './dep';\nexport function makeBox(): number { return new Box(42).v; }\n",
        'b.ts': "import type { Box } from './dep';\nexport function readBox(b: Box): number { return b.v; }\n",
      };
      const d1 = computeDiagnosticDelta(f1, applyTsOpsInMemory(f1, '@move a.ts makeBox -> b.ts').afterFiles);
      const f2 = {
        'a.ts': 'export function f(): number { return 1; }\n',
        'main.ts': "#!/usr/bin/env node\nimport { f } from './a';\nexport function run() { return f(); }\n",
      };
      const after2 = applyTsOpsInMemory(f2, '@move a.ts f -> b.ts').afterFiles;
      const shebangBroken = !after2['main.ts'].startsWith('#!/usr/bin/env node');
      return { reproduced: !d1.ok && shebangBroken, detail: `importTypeBroken=${!d1.ok}, shebangBroken=${shebangBroken}` };
    },
  },
  {
    id: 'V2-18',
    severity: 'HIGH',
    area: 'mcp-protocol',
    title: 'MCP stdio framing fails on `Content-Type` header before `Content-Length` (-32700) & drops EOF-terminated NDJSON',
    location: 'Gemini-tsop-mcp.mjs:657-691 (processBuffer / stdin end)',
    run() {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
      const ctPayload = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      const rCt = spawnSync(process.execPath, [MCP_SCRIPT], { input: ctPayload, encoding: 'utf8', timeout: 8000 });
      const rNoNl = spawnSync(process.execPath, [MCP_SCRIPT], { input: body, encoding: 'utf8', timeout: 8000 });
      const ctFail = (rCt.stdout || '').includes('-32700');
      const eofDrop = (rNoNl.stdout || '').trim() === '';
      return { reproduced: ctFail && eofDrop, detail: `contentTypeBeforeLengthErr=${ctFail}, eofNdjsonDropped=${eofDrop}` };
    },
  },

  // ======================== POLYGLOT (PY-OP & RS-OP) ========================
  {
    id: 'V2-19',
    severity: 'CRITICAL',
    area: 'pyop',
    title: 'Py-Op silent corruptions & policy bypass: `@rename` corrupts unrelated class methods + locals, `@move` drops imports/deps (ok:true -> NameError), ignores `.tsoprc.json`',
    location: 'Gemini-pyop-worker.py:222,270,425 & Gemini-pyop-adapter.mjs:136',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-19-'));
      try {
        writeFileSync(join(dir, '.tsoprc.json'), JSON.stringify({ protectedPaths: ['a.py'] }), 'utf8');
        writeFileSync(join(dir, 'a.py'), 'import math\nclass A:\n    def run(self):\n        return 1\ndef calc(x):\n    return math.floor(x)\n', 'utf8');
        writeFileSync(join(dir, 'b.py'), 'class B:\n    def run(self):\n        return 2\ndef main():\n    return B().run()\n', 'utf8');
        const rRen = executePythonTransactionOnDisk(dir, '@rename a.py A.run -> exec_a');
        const bCorrupt = rRen.ok && readFileSync(join(dir, 'b.py'), 'utf8').includes('B().exec_a()');
        const rMov = executePythonTransactionOnDisk(dir, '@move a.py calc -> c.py');
        const cMissingImport = rMov.ok && !readFileSync(join(dir, 'c.py'), 'utf8').includes('import math');
        return {
          reproduced: bCorrupt && cMissingImport,
          detail: `policyBypassAndUnrelatedMethodCorrupt=${bCorrupt}, moveDroppedImportsOkTrue=${cMissingImport}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V2-20',
    severity: 'HIGH',
    area: 'rsop',
    title: 'Rs-Op `@rename` rewrites unrelated local vars/struct fields AND `parseFnAt` truncates const-generic `{ ... }` return types',
    location: 'Gemini-rsop-adapter.mjs:409 (parseFnAt) & 681 (applyRsRename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v2-20-'));
      mkdirSync(join(dir, 'src'), { recursive: true });
      try {
        writeFileSync(join(dir, 'src', 'lib.rs'), 'pub mod a;\npub mod b;\npub fn make_arr(x: u8) -> [u8; { 2 + 2 }] { [x; 4] }\n', 'utf8');
        writeFileSync(join(dir, 'src', 'a.rs'), 'pub fn rate() -> i32 { 10 }\n', 'utf8');
        writeFileSync(join(dir, 'src', 'b.rs'), 'pub fn use_local() -> i32 { let rate = 99; rate + crate::a::rate() }\n', 'utf8');
        const rRen = executeRustTransactionOnDisk(dir, '@rename src/a.rs rate -> fee');
        const localRenamed = rRen.ok && readFileSync(join(dir, 'src', 'b.rs'), 'utf8').includes('let fee = 99');
        const rMov = executeRustTransactionOnDisk(dir, '@move src/lib.rs make_arr -> src/arr.rs');
        const truncated = !rMov.ok && (rMov.diff || '').includes('+pub fn make_arr(x: u8) -> [u8;');
        return {
          reproduced: localRenamed && truncated,
          detail: `unrelatedLocalRenamedPassRustc=${localRenamed}, constGenericFnTruncated=${truncated}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
];

let confirmed = 0;
for (const c of CASES) {
  let r; try { r = c.run(); } catch (e) { r = { reproduced: false, detail: 'rejected: ' + String(e.message).slice(0, 120) }; }
  if (r.reproduced) confirmed++;
  console.log(
    `${r.reproduced ? 'REPRODUCED' : 'NOT_REPRO '} [${c.severity.padEnd(8)}] ${c.id} (${c.area}) | ${c.title}\n   @ ${c.location}\n   -> ${r.detail}`
  );
}
console.log(`\nConfirmed ${confirmed}/${CASES.length} new minimal reproducers against b210258.`);
process.exit(confirmed === CASES.length ? 0 : 1);
