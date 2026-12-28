// Gemini-minimal-repros-v6.mjs — 42 deterministic minimal reproducers for commit 86668d4
// Run: node Gemini-minimal-repros-v6.mjs
// Expected against commit 86668d4: 42/42 reproduced.
// Expected after fixes: 0/42 reproduced (every bug either cleanly fixed or safely rejected).

import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  ts,
  loadProjectFromDisk,
  executeTransactionOnDisk,
  generateSigningKeyPair,
  generateReceipt,
  verifyReceipt,
  computeReceiptHash,
  clearProjectDiskCache,
  clearSessionCache,
} from './Gemini-tsop-engine.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';
import { defaultRegistry, auditGitPr } from './Gemini-op-protocol.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const CLI_PATH = join(HERE, 'Gemini-tsop-cli.mjs');
const MCP_PATH = join(HERE, 'Gemini-tsop-mcp.mjs');

function makeTmpDir(prefix = 'tsop-repro-v6-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

function tryExec(fn) {
  try { return fn(); }
  catch (err) { return { ok: false, threw: true, error: err?.message || String(err) }; }
}

function runTsMain(dir, entryRel) {
  const outDir = makeTmpDir('tsop-v6-tsrun-');
  try {
    const proj = loadProjectFromDisk(dir, { useDiskCache: false });
    for (const [rel, src] of Object.entries(proj.files)) {
      const transpiled = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
        fileName: rel,
      }).outputText;
      const rewritten = transpiled.replace(
        /(from\s+['"]|import\s+['"])(\.[^'"]+)(['"])/g,
        (m, p1, spec, p3) => `${p1}${spec.replace(/\.(?:ts|js)$/, '')}.mjs${p3}`
      );
      const outFile = join(outDir, rel.replace(/\.tsx?$/, '.mjs'));
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, rewritten, 'utf8');
    }
    const url = pathToFileURL(join(outDir, entryRel.replace(/\.tsx?$/, '.mjs'))).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as m from ${JSON.stringify(url)}; console.log(JSON.stringify(m.main()));`], {
      encoding: 'utf8', timeout: 10000,
    });
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function runPy(dir, code) {
  const r = spawnSync('python', ['-B', '-c', code], {
    cwd: dir, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function mcpCall(requests) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(process.execPath, [MCP_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    const timer = setTimeout(() => { child.kill(); rejectP(new Error('MCP timeout')); }, 20000);
    child.on('exit', () => {
      clearTimeout(timer);
      const msgs = stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      resolveP(msgs);
    });
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
    child.stdin.end();
  });
}

const repros = [
  // ======================== GROUP 1: SECURITY / POLICY / RECEIPTS / AUDIT ========================
  {
    id: 'V6-01', severity: 'CRITICAL',
    title: 'auditGitPr passes COMPILER_CHECK_FAILED receipt as COMPLIANT (100% coverage)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export function calc(x: number): number { return x + 1; }\n' });
        spawnSync('git', ['init'], { cwd: dir });
        spawnSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
        spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
        spawnSync('git', ['add', '.'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });
        const applyRes = executeTransactionOnDisk(dir, '@replace src/a.ts calc\n<<<\nexport function calc(x: number): number { return "broken"; }\n>>>', { strictCheck: false });
        generateSigningKeyPair(dir, { writeFiles: true, registerTrust: true, owner: 'dev' });
        const rec = generateReceipt(dir, { txId: applyRes.txId, writeFile: true, sign: true });
        const ver = verifyReceipt(dir, { receiptPath: rec.savedPath, requireSignature: true });
        const audit = auditGitPr(dir, { requireSignature: true, minCoverage: 100 });
        return { reproduced: !ver.ok && ver.status === 'COMPILER_CHECK_FAILED' && audit.ok && audit.status === 'COMPLIANT', info: `verify=${ver.status}, audit=${audit.status}(ok=${audit.ok})` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-02', severity: 'HIGH',
    title: 'verifyReceipt accepts receipt with newTypeErrors>0 (passed:true), policyCheck.passed:false, or missing compilerCheck',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export const x = 1;\n' });
        const applyRes = executeTransactionOnDisk(dir, '@rename src/a.ts x -> y');
        const rec = generateReceipt(dir, { txId: applyRes.txId, writeFile: false });
        const p1 = { ...rec.receipt }; delete p1.receiptHash;
        p1.compilerCheck = { baselineErrors: 0, newTypeErrors: 7, passed: true };
        p1.policyCheck = { passed: false };
        const v1 = verifyReceipt(dir, { receiptObj: { ...p1, receiptHash: computeReceiptHash(p1) } });
        const p2 = { ...p1 }; delete p2.compilerCheck; delete p2.policyCheck;
        const v2 = verifyReceipt(dir, { receiptObj: { ...p2, receiptHash: computeReceiptHash(p2) } });
        return { reproduced: v1.ok || v2.ok, info: `v1=${v1.status}(${v1.ok}), v2=${v2.status}(${v2.ok})` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-03', severity: 'CRITICAL',
    title: 'TS-Op @move bypasses .git/.tsop/node_modules blocklist via uppercase .GIT on case-insensitive Windows FS',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export function secret() { return 1; }\n' });
        mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts secret -> .GIT/hooks/evil.ts'));
        const wrote = existsSync(join(dir, '.git', 'hooks', 'evil.ts'));
        return { reproduced: res.ok && wrote, info: `ok=${res.ok}, wroteInGit=${wrote}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-04', severity: 'HIGH',
    title: 'TS-Op @move silently overwrites existing untracked file in ignored dir (dist/)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function f() { return 1; }\n',
          'dist/important.ts': 'export const KEEP = true;\n',
        });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts f -> dist/important.ts'));
        const after = readFileSync(join(dir, 'dist/important.ts'), 'utf8');
        return { reproduced: res.ok && !after.includes('KEEP'), info: `ok=${res.ok}, overwritten=${!after.includes('KEEP')}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-05', severity: 'HIGH',
    title: 'Py-Op & Rs-Op @move bypass node_modules/target blocklist via uppercase NODE_MODULES/TARGET on Windows',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        writeFiles(d1, { 'a.py': 'def helper():\n    return 1\n' });
        mkdirSync(join(d1, 'node_modules'), { recursive: true });
        const r1 = tryExec(() => executePythonTransactionOnDisk(d1, '@move a.py helper -> NODE_MODULES/evil.py'));
        const pyWrote = existsSync(join(d1, 'node_modules', 'evil.py'));
        writeFiles(d2, { 'src/lib.rs': 'pub mod a;\n', 'src/a.rs': 'pub fn helper() -> i32 { 1 }\n', 'TARGET/mod.rs': '' });
        const r2 = tryExec(() => executeRustTransactionOnDisk(d2, '@move src/a.rs helper -> TARGET/evil.rs', { strictCheck: false }));
        const rsWrote = existsSync(join(d2, 'target', 'evil.rs'));
        return { reproduced: pyWrote && rsWrote, info: `pyWrote=${pyWrote}(${r1.ok}), rsWrote=${rsWrote}(${r2.ok})` };
      } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-06', severity: 'HIGH',
    title: 'Policy forbidExplicitAny bypassed by class method `(any)` AND false-positives on comments/strings',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        writeFiles(d1, {
          '.tsoprc.json': JSON.stringify({ forbidExplicitAny: true }),
          'src/a.ts': 'export class Svc {\n  private m(x: number): number { return x; }\n}\n',
        });
        const bypass = executeTransactionOnDisk(d1, '@replace src/a.ts Svc.m\n<<<\n  private m(x: (any)): (any) { return x; }\n>>>');
        writeFiles(d2, {
          '.tsoprc.json': JSON.stringify({ forbidExplicitAny: true }),
          'src/a.ts': 'export function f(x: number): number { return x; }\n',
        });
        const fp = executeTransactionOnDisk(d2, '@replace src/a.ts f\n<<<\nexport function f(x: number): number {\n  // note: any value\n  const s = "type: any";\n  return x + s.length;\n}\n>>>');
        return { reproduced: bypass.ok && !fp.ok, info: `bypassOk=${bypass.ok}, commentStringBlocked=${!fp.ok}` };
      } finally {
        clearProjectDiskCache(d1); clearSessionCache(d1);
        clearProjectDiskCache(d2); clearSessionCache(d2);
        rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V6-07', severity: 'HIGH',
    title: 'Rs-Op strictCheck:false hardcodes newTypeErrorCount:0 so broken Rust emits VERIFIED receipt',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/lib.rs': 'pub mod a;\npub fn caller() -> i32 { a::calc(1) }\n',
          'src/a.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@addparam src/a.rs calc (y: i32) call:_', { strictCheck: false });
        const rec = generateReceipt(dir, { txId: res.txId, writeFile: true });
        const ver = verifyReceipt(dir, { receiptPath: rec.savedPath });
        return { reproduced: res.ok && rec.receipt?.compilerCheck?.passed === true && ver.ok, info: `passed=${rec.receipt?.compilerCheck?.passed}, verify=${ver.status}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-08', severity: 'HIGH',
    title: 'subDir tsconfig.json path aliases ignored -> @rename silently misses @app/* consumer (0 tsc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'packages/app/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } }),
          'packages/app/src/util.ts': 'export function helper() { return 42; }\n',
          'packages/app/src/main.ts': "import { helper } from '@app/util';\nexport const R = helper();\n",
        });
        const res = executeTransactionOnDisk(dir, '@rename src/util.ts helper -> compute', { subDir: 'packages/app' });
        const mainAfter = readFileSync(join(dir, 'packages/app/src/main.ts'), 'utf8');
        return { reproduced: res.ok && mainAfter.includes('helper()'), info: `ok=${res.ok}, mainStillHasHelper=${mainAfter.includes('helper()')}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },

  // ======================== GROUP 2: TS-OP SEMANTIC & STRUCTURAL ========================
  {
    id: 'V6-09', severity: 'CRITICAL',
    title: 'TS @move circular-import TDZ guard skipped on 3-file cycle (a -> c -> b -> a) -> runtime ReferenceError (0 tsc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': "import { relay } from './c';\nconst SECRET = 7;\nexport const VAL = SECRET + 1;\nexport const OUT = relay();\n",
          'src/c.ts': "import { VAL } from './a';\nexport function relay() { return VAL * 2; }\n",
          'src/main.ts': "import { OUT } from './a';\nexport function main() { return OUT; }\n",
        });
        const before = runTsMain(dir, 'src/main.ts');
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts VAL -> src/b.ts'));
        const after = runTsMain(dir, 'src/main.ts');
        return { reproduced: res.ok && before.status === 0 && after.status !== 0 && /ReferenceError/.test(after.stderr), info: `before=${before.stdout}, afterStatus=${after.status}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-10', severity: 'CRITICAL',
    title: 'TS @rename Base.foo -> bar misses Sub computed method `["bar"]()` -> silent runtime override (1 -> 999, 0 tsc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': [
            'export class Base { foo() { return 1; } }',
            "export class Sub extends Base { ['bar']() { return 999; } }",
            'export function main() { return new Sub().foo(); }',
          ].join('\n') + '\n',
        });
        const before = runTsMain(dir, 'src/a.ts');
        const res = tryExec(() => executeTransactionOnDisk(dir, '@rename src/a.ts Base.foo -> bar'));
        const after = runTsMain(dir, 'src/a.ts');
        return { reproduced: res.ok && before.stdout === '1' && after.stdout === '999', info: `before=${before.stdout}, after=${after.stdout}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-11', severity: 'CRITICAL',
    title: 'TS @reorderparam stableId treats in-file `declare let` as immutable -> silent runtime corruption (102 -> 9902)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': [
            'declare let gCount: number;',
            '(globalThis as any).gCount = 1;',
            'const box = { get v() { (globalThis as any).gCount = 99; return 2; } };',
            'export function f(a: number, b: number) { return a * 100 + b; }',
            'export function main() { return f(gCount, box.v); }',
          ].join('\n') + '\n',
        });
        const before = runTsMain(dir, 'src/a.ts');
        const res = tryExec(() => executeTransactionOnDisk(dir, '@reorderparam src/a.ts f b,a'));
        const after = runTsMain(dir, 'src/a.ts');
        return { reproduced: res.ok && before.stdout === '102' && after.stdout === '9902', info: `before=${before.stdout}, after=${after.stdout}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-12', severity: 'HIGH',
    title: 'TS @move ignores `import * as A from "./a"` -> `"foo" in A` silently flips true->false (0 tsc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n',
          'src/main.ts': "import * as A from './a';\nexport function main() { return 'foo' in A; }\n",
        });
        const before = runTsMain(dir, 'src/main.ts');
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts foo -> src/b.ts'));
        const after = runTsMain(dir, 'src/main.ts');
        return { reproduced: res.ok && before.stdout === 'true' && after.stdout === 'false', info: `before=${before.stdout}, after=${after.stdout}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-13', severity: 'HIGH',
    title: 'TS @move into barrel file (`export * from "./a"`) injects invalid self-re-export `export { foo } from "./index"`',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n',
          'src/index.ts': "export * from './a';\n",
        });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts foo -> src/index.ts'));
        return { reproduced: !res.ok && (res.diff || '').includes("from './index'"), info: `ok=${res.ok}, hasSelfReexport=${(res.diff || '').includes("from './index'")}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-14', severity: 'HIGH',
    title: 'TS @move non-scope-aware movedRefs leaks shadowed local variable via bogus `export` in fromFile and `import` in toFile',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'const secret = 100;\nexport function moved() {\n  const secret = 7;\n  return secret * 2;\n}\nexport const keep = secret;\n',
          'src/b.ts': 'export const existing = 1;\n',
        });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@move src/a.ts moved -> src/b.ts'));
        const aAfter = readFileSync(join(dir, 'src/a.ts'), 'utf8');
        const bAfter = readFileSync(join(dir, 'src/b.ts'), 'utf8');
        return { reproduced: res.ok && aAfter.includes('export const secret') && bAfter.includes("import { secret } from './a'"), info: `ok=${res.ok}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-15', severity: 'HIGH',
    title: 'TS @rename & @replace on ambiguous static+instance C.run silently pick first instead of rejecting',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        const src = 'export class C {\n  static run() { return 1; }\n  run() { return 2; }\n}\nexport const R = C.run() + new C().run();\n';
        writeFiles(d1, { 'src/a.ts': src });
        const r1 = tryExec(() => executeTransactionOnDisk(d1, '@rename src/a.ts C.run -> go'));
        const a1 = readFileSync(join(d1, 'src/a.ts'), 'utf8');
        writeFiles(d2, { 'src/a.ts': src });
        const r2 = tryExec(() => executeTransactionOnDisk(d2, '@replace src/a.ts C.run\n<<<\n  run() { return 99; }\n>>>'));
        return { reproduced: r1.ok && a1.includes('static go()') && a1.includes('  run()') && !r2.ok, info: `renameOk=${r1.ok}, replaceOk=${r2.ok}` };
      } finally {
        clearProjectDiskCache(d1); clearSessionCache(d1);
        clearProjectDiskCache(d2); clearSessionCache(d2);
        rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V6-16', severity: 'HIGH',
    title: 'TS @rename false-rejects safe rename `x -> y` when consumer uses `import { x as localX }` alongside local `const y`',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function x() { return 1; }\n',
          'src/b.ts': "import { x as localX } from './a';\nconst y = 99;\nexport function main() { return localX() + y; }\n",
        });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@rename src/a.ts x -> y'));
        return { reproduced: !res.ok && /already declared in scope/.test(res.error || res.message || ''), info: `ok=${res.ok}, err=${res.error || ''}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-17', severity: 'HIGH',
    title: 'TS @addparam parser & MCP tsop_signature reject valid default arrow with regex `/[)]/` after `=>`',
    async run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export function f(x: number) { return x; }\n' });
        const rEng = tryExec(() => executeTransactionOnDisk(dir, '@addparam src/a.ts f (cb: (s: string) => boolean = (s) => /[)]/.test(s))'));
        const msgs = await mcpCall([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 'cb: (s: string) => boolean = (s) => /[)]/.test(s)' } } },
        ]);
        const rMcp = msgs.find((m) => m.id === 2)?.result;
        return { reproduced: !rEng.ok && rMcp?.isError === true, info: `engOk=${rEng.ok}, mcpErr=${rMcp?.isError}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-18', severity: 'HIGH',
    title: 'TS @replace on merged `export type Foo + export const Foo` silently targets only first decl instead of handling/rejecting',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export type Foo = { x: number };\nexport const Foo: Foo = { x: 1 };\n' });
        const res = tryExec(() => executeTransactionOnDisk(dir, '@replace src/a.ts Foo\n<<<\nexport type Foo = { x: number };\nexport const Foo: Foo = { x: 2 };\n>>>'));
        return { reproduced: !res.ok && /new TypeScript diagnostic/.test(res.message || ''), info: `ok=${res.ok}, msg=${res.message || res.error}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },

  // ======================== GROUP 3: PY-OP SEMANTIC & STRUCTURAL ========================
  {
    id: 'V6-19', severity: 'CRITICAL',
    title: 'Py-Op @rename corrupts class attribute `class C: foo = 99; val = foo + 1` (shadow == "class" never hits `is True`)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': 'def foo():\n    return 10\nclass C:\n    foo = 99\n    val = foo + 1\n    def m(self):\n        return foo()\n',
        });
        const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
        const after = runPy(dir, 'import a; print(a.C.foo, a.C.val, a.C().m())');
        return { reproduced: res.ok && after.status !== 0 && /AttributeError/.test(after.stderr), info: `ok=${res.ok}, err=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-20', severity: 'CRITICAL',
    title: 'Py-Op @rename Base.run -> go (descendant collision) & Sub.foo -> bar (ancestor collision) silently hijack overrides',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        writeFiles(d1, { 'a.py': 'class Base:\n    def run(self): return 1\nclass Sub(Base):\n    def go(self): return 999\n' });
        const b1 = runPy(d1, 'import a; print(a.Sub().run())');
        const r1 = executePythonTransactionOnDisk(d1, '@rename a.py Base.run -> go');
        const a1 = runPy(d1, 'import a; print(a.Sub().go())');

        writeFiles(d2, { 'a.py': 'class Base:\n    def bar(self): return 1\n    def call_bar(self): return self.bar()\nclass Sub(Base):\n    def foo(self): return 999\n' });
        const b2 = runPy(d2, 'import a; print(a.Sub().call_bar())');
        const r2 = executePythonTransactionOnDisk(d2, '@rename a.py Sub.foo -> bar');
        const a2 = runPy(d2, 'import a; print(a.Sub().call_bar())');
        return { reproduced: r1.ok && b1.stdout === '1' && a1.stdout === '999' && r2.ok && b2.stdout === '1' && a2.stdout === '999', info: `desc:${b1.stdout}->${a1.stdout}, anc:${b2.stdout}->${a2.stdout}` };
      } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-21', severity: 'CRITICAL',
    title: 'Py-Op @rename A.run -> go silently overwrites class attribute `A.go = 42` -> runtime TypeError',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'a.py': 'class A:\n    go = 42\n    def run(self): return self.go + 1\n' });
        const before = runPy(dir, 'import a; print(a.A().run())');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py A.run -> go');
        const after = runPy(dir, 'import a; print(a.A().go())');
        return { reproduced: res.ok && before.stdout === '43' && after.status !== 0 && /TypeError/.test(after.stderr), info: `before=${before.stdout}, err=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-22', severity: 'CRITICAL',
    title: 'Py-Op @rename A.most_common corrupts unrelated stdlib subclass `super().most_common()` -> AttributeError',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': 'import collections\nclass A:\n    def most_common(self): return 1\nclass CounterSub(collections.Counter):\n    def top(self): return super().most_common(1)\n',
        });
        const before = runPy(dir, 'import a; print(a.CounterSub("aab").top())');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py A.most_common -> top_items');
        const after = runPy(dir, 'import a; print(a.CounterSub("aab").top())');
        return { reproduced: res.ok && before.status === 0 && after.status !== 0 && /AttributeError/.test(after.stderr), info: `before=${before.stdout}, err=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-23', severity: 'CRITICAL',
    title: 'Py-Op @addparam on @staticmethod subtracts 1 for missing self -> shifts arg into wrong param (`110 -> 199`)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': 'class Math:\n    @staticmethod\n    def calc(a, b=10): return a * 100 + b\ndef main():\n    m = Math()\n    return m.calc(1)\n',
        });
        const before = runPy(dir, 'import a; print(a.main())');
        const res = executePythonTransactionOnDisk(dir, '@addparam a.py Math.calc (c=0) call:99');
        const after = runPy(dir, 'import a; print(a.main())');
        return { reproduced: res.ok && before.stdout === '110' && after.stdout === '199', info: `before=${before.stdout}, after=${after.stdout}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-24', severity: 'HIGH',
    title: 'Py-Op @addparam ignores `from a import *` -> misses call sites with 0 syntax errors',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': 'def calc(x):\n    return x\n',
          'b.py': 'from a import *\ndef main():\n    return calc(5)\n',
        });
        const res = executePythonTransactionOnDisk(dir, '@addparam a.py calc (bonus=0) call:100');
        const bAfter = readFileSync(join(dir, 'b.py'), 'utf8');
        return { reproduced: res.ok && bAfter.includes('calc(5)'), info: `ok=${res.ok}, bAfter=${bAfter.trim()}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-25', severity: 'CRITICAL',
    title: 'Py-Op @move drops star-import, block-bound (`if True:`), and `global`-mutated dependencies -> NameError',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'helpers.py': 'def secret(x): return x * 3\n',
          'a.py': 'from helpers import *\nif True:\n    FACTOR = 10\nCOUNTER = 5\ndef use_star(x): return secret(x)\ndef use_if(x): return x * FACTOR\ndef use_global():\n    global COUNTER\n    COUNTER += 1\n    return COUNTER\n',
        });
        const r1 = executePythonTransactionOnDisk(dir, '@move a.py use_star -> b1.py');
        const e1 = r1.ok ? runPy(dir, 'import b1; print(b1.use_star(2))') : { status: 0 };
        const r2 = executePythonTransactionOnDisk(dir, '@move a.py use_if -> b2.py');
        const e2 = r2.ok ? runPy(dir, 'import b2; print(b2.use_if(2))') : { status: 0 };
        const r3 = executePythonTransactionOnDisk(dir, '@move a.py use_global -> b3.py');
        const e3 = r3.ok ? runPy(dir, 'import b3; print(b3.use_global())') : { status: 0 };
        return { reproduced: r1.ok && e1.status !== 0 && r2.ok && e2.status !== 0 && r3.ok && e3.status !== 0, info: `star=${e1.status}, if=${e2.status}, global=${e3.status}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-26', severity: 'HIGH',
    title: 'Py-Op @move inserts import BEFORE shebang `#!/usr/bin/env python3` and PEP 263 coding comment',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\ndef moved(): return 1\ndef caller(): return moved()\n',
        });
        const res = executePythonTransactionOnDisk(dir, '@move a.py moved -> b.py');
        const aAfter = readFileSync(join(dir, 'a.py'), 'utf8');
        return { reproduced: res.ok && !aAfter.startsWith('#!/usr/bin/env python3'), info: `firstLine=${JSON.stringify(aAfter.split('\n')[0])}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-27', severity: 'CRITICAL',
    title: 'Py-Op @move silently deletes sibling statement on semicolon line (`from a import foo; IMPORTANT = 42`)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'a.py': 'def foo(): return 1\n',
          'c.py': 'from a import foo; IMPORTANT = 42\n',
        });
        const res = executePythonTransactionOnDisk(dir, '@move a.py foo -> b.py');
        const cAfter = readFileSync(join(dir, 'c.py'), 'utf8');
        return { reproduced: res.ok && !cAfter.includes('IMPORTANT'), info: `cAfter=${JSON.stringify(cAfter)}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-28', severity: 'HIGH',
    title: 'Py-Op @move in src/ layout rewrites `from pkg.a` into `from src.pkg.b` -> ModuleNotFoundError',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/pkg/__init__.py': '',
          'src/pkg/a.py': 'def foo(): return 42\n',
          'src/pkg/c.py': 'from pkg.a import foo\ndef main(): return foo()\n',
        });
        const before = runPy(join(dir, 'src'), 'import pkg.c; print(pkg.c.main())');
        const res = executePythonTransactionOnDisk(dir, '@move src/pkg/a.py foo -> src/pkg/b.py');
        const after = runPy(join(dir, 'src'), 'import pkg.c; print(pkg.c.main())');
        return { reproduced: res.ok && before.stdout === '42' && after.status !== 0 && /ModuleNotFoundError/.test(after.stderr), info: `err=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },

  // ======================== GROUP 4: RS-OP SEMANTIC & STRUCTURAL ========================
  {
    id: 'V6-29', severity: 'CRITICAL',
    title: 'Rs-Op modRefMatches(segs.length===1) corrupts `crate::sub::util::calc()` into `crate::sub::util::go()` (0 rustc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/util.rs': 'pub fn calc() -> i32 { 1 }\n',
          'src/sub/mod.rs': 'pub mod util;\n',
          'src/sub/util.rs': 'pub fn calc() -> i32 { 2 }\npub fn go() -> i32 { 999 }\n',
          'src/lib.rs': 'pub mod util;\npub mod sub;\npub fn run() -> i32 { crate::util::calc() + crate::sub::util::calc() }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename src/util.rs calc -> go');
        const libAfter = readFileSync(join(dir, 'src/lib.rs'), 'utf8');
        return { reproduced: res.ok && libAfter.includes('crate::sub::util::go()'), info: `libAfter=${libAfter.trim()}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-30', severity: 'CRITICAL',
    title: 'Rs-Op importsFromModule ignores `as` alias -> corrupts `b::Svc::run()` into `Svc::go()` (0 rustc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 1 } }\n',
          'src/b.rs': 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 2 } pub fn go() -> i32 { 999 } }\n',
          'src/lib.rs': 'pub mod a; pub mod b;\nuse crate::a::Svc as SvcA;\nuse crate::b::Svc;\npub fn run() -> i32 { let _ = SvcA; crate::a::Svc::run() + Svc::run() }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs Svc.run -> go');
        const libAfter = readFileSync(join(dir, 'src/lib.rs'), 'utf8');
        return { reproduced: res.ok && libAfter.includes('+ Svc::go()'), info: `libAfter=${libAfter.trim()}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-31', severity: 'CRITICAL',
    title: 'Rs-Op @addparam has no shadowing check -> param `tax` silently hijacks module `fn tax()` (0 rustc errors)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/lib.rs': 'fn tax() -> i32 { 10 }\npub fn calc(price: i32) -> i32 { price + tax() }\npub fn run() -> i32 { calc(5) }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@addparam src/lib.rs calc (tax: fn() -> i32) call:|| 999');
        const libAfter = readFileSync(join(dir, 'src/lib.rs'), 'utf8');
        return { reproduced: res.ok && libAfter.includes('pub fn calc(price: i32, tax: fn() -> i32)'), info: `ok=${res.ok}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-32', severity: 'CRITICAL',
    title: 'Rs-Op @move misses `use` imports in source/dest -> silently rebinds `helper()` across modules (0 rustc errors)',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        // Dest has `use crate::evil::helper`, source has `fn helper`
        writeFiles(d1, {
          'src/evil.rs': 'pub fn helper() -> i32 { 999 }\n',
          'src/a.rs': 'fn helper() -> i32 { 1 }\npub fn run() -> i32 { helper() }\n',
          'src/b.rs': 'use crate::evil::helper;\npub fn other() -> i32 { helper() }\n',
          'src/lib.rs': 'pub mod evil; pub mod a; pub mod b;\npub fn call() -> i32 { crate::a::run() }\n',
        });
        const r1 = executeRustTransactionOnDisk(d1, '@move src/a.rs run -> src/b.rs');
        // Source has `use crate::good::helper`, dest has `fn helper`
        writeFiles(d2, {
          'src/good.rs': 'pub fn helper() -> i32 { 1 }\n',
          'src/a.rs': 'use crate::good::helper;\npub fn run() -> i32 { helper() }\n',
          'src/b.rs': 'fn helper() -> i32 { 999 }\npub fn other() -> i32 { helper() }\n',
          'src/lib.rs': 'pub mod good; pub mod a; pub mod b;\npub fn call() -> i32 { crate::a::run() }\n',
        });
        const r2 = executeRustTransactionOnDisk(d2, '@move src/a.rs run -> src/b.rs');
        return { reproduced: r1.ok && r2.ok, info: `destUseOk=${r1.ok}, srcUseOk=${r2.ok}` };
      } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-33', severity: 'CRITICAL',
    title: 'Rs-Op @move strips `pub` from split `pub use crate::a::{foo, bar}` (and leaves orphan `pub ` on move to lib.rs)',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        writeFiles(d1, {
          'src/a.rs': 'pub fn foo() -> i32 { 1 }\npub fn bar() -> i32 { 2 }\n',
          'src/b.rs': 'pub fn keep() -> i32 { 0 }\n',
          'src/lib.rs': 'pub mod a;\npub mod b;\npub use crate::a::{foo, bar};\n',
        });
        const r1 = executeRustTransactionOnDisk(d1, '@move src/a.rs foo -> src/b.rs');
        const lib1 = readFileSync(join(d1, 'src/lib.rs'), 'utf8');
        writeFiles(d2, {
          'src/a.rs': 'pub fn foo() -> i32 { 1 }\n',
          'src/lib.rs': 'pub mod a;\npub use crate::a::foo;\n',
        });
        const r2 = executeRustTransactionOnDisk(d2, '@move src/a.rs foo -> src/lib.rs');
        return { reproduced: r1.ok && !lib1.includes('pub use crate::b::foo;') && !r2.ok, info: `splitLostPub=${!lib1.includes('pub use crate::b::foo;')}, orphanPubFail=${!r2.ok}` };
      } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-34', severity: 'HIGH',
    title: 'Rs-Op @move prepends `pub mod` before inner attribute `#![allow(dead_code)]` -> breaks rustc compilation',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.rs': 'pub fn foo() -> i32 { 1 }\n',
          'src/lib.rs': '#![allow(dead_code)]\npub mod a;\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@move src/a.rs foo -> src/b.rs');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => /inner attribute/.test(e)), info: `ok=${res.ok}, err=${res.newTypeErrors?.[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-35', severity: 'HIGH',
    title: 'Rs-Op @rename false-rejects closure body `|v: i32| calc(v)` (closing `|` mistaken for binding)',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/lib.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\npub fn run() -> i32 { let f = |v: i32| calc(v); f(10) }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename src/lib.rs calc -> compute');
        return { reproduced: !res.ok && /binds or declares/.test(res.message || ''), info: `ok=${res.ok}, msg=${res.message}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-36', severity: 'HIGH',
    title: 'Rs-Op @rename Svc.run misses aliased `use crate::a::Svc as SvcA; SvcA::run()`',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 1 } }\n',
          'src/lib.rs': 'pub mod a;\nuse crate::a::Svc as SvcA;\npub fn call() -> i32 { SvcA::run() }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename src/a.rs Svc.run -> go');
        return { reproduced: !res.ok && (res.newTypeErrors || []).length > 0, info: `ok=${res.ok}, errs=${res.newTypeErrors?.length}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },

  // ======================== GROUP 5: DAEMON / MCP / CLI / POLYGLOT ========================
  {
    id: 'V6-37', severity: 'CRITICAL',
    title: 'Daemon fs.watch ignores atomic directory rename -> DiskProjectCache stays permanently stale',
    async run() {
      const dir = makeTmpDir();
      let srv;
      try {
        writeFiles(dir, {
          'src/keep.ts': 'export const K = 1;\n',
          'src/olddir/item.ts': 'export const ITEM = 2;\n',
        });
        srv = await startDaemonServer({ rootDir: dir, idleMs: 60000 });
        await callDaemon(srv.endpoint, 'map', {}, 10000);
        renameSync(join(dir, 'src/olddir'), join(dir, 'src/newdir'));
        await new Promise((r) => setTimeout(r, 400));
        const m2 = await callDaemon(srv.endpoint, 'map', {}, 10000);
        const stale = m2.mapText.includes('src/olddir/item.ts') || !m2.mapText.includes('src/newdir/item.ts');
        return { reproduced: stale, info: `hasOld=${m2.mapText.includes('olddir')}, hasNew=${m2.mapText.includes('newdir')}` };
      } finally {
        if (srv) await srv.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V6-38', severity: 'HIGH',
    title: 'MCP tsop_signature false-rejects valid TS object type `{ call: boolean }` in paramDecl',
    async run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export function f(x: number) { return x; }\n' });
        const msgs = await mcpCall([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 'opts: { call: boolean } = { call: false }' } } },
        ]);
        const r = msgs.find((m) => m.id === 2)?.result;
        const body = JSON.parse(r.content[0].text);
        return { reproduced: r.isError === true && /must not contain "call:"/.test(body.error || ''), info: `err=${body.error}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-39', severity: 'HIGH',
    title: 'MCP tsop_poly_apply / applyPolyglot returns ok:true (isError:false) even when requested sign:true fails',
    async run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, { 'src/a.ts': 'export function foo() { return 1; }\n' });
        const msgs = await mcpCall([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_poly_apply', arguments: { projectDir: dir, ops: '@rename src/a.ts foo -> bar', sign: true } } },
        ]);
        const r = msgs.find((m) => m.id === 2)?.result;
        const body = JSON.parse(r.content[0].text);
        return { reproduced: r.isError === false && body.ok === true && body.receiptSigned === false && !!body.receiptError, info: `isError=${r.isError}, signed=${body.receiptSigned}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-40', severity: 'HIGH',
    title: 'planPolyglot fails on chained same-language ops in mixed batch that applyPolyglot succeeds on',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function foo() { return 1; }\n',
          'py/b.py': 'def baz(): return 2\n',
        });
        const ops = '@rename src/a.ts foo -> bar\n@rename src/a.ts bar -> qux\n@rename py/b.py baz -> quux';
        const plan = tryExec(() => defaultRegistry.planPolyglot(dir, ops));
        const apply = tryExec(() => defaultRegistry.applyPolyglot(dir, ops));
        return { reproduced: !plan.ok && apply.ok, info: `planErr=${plan.error || plan.message}, applyOk=${apply.ok}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-41', severity: 'HIGH',
    title: 'OpProtocolRegistry._splitOpsByLanguage closes @replace early on JS `>>> 1`, corrupting subsequent `@` lines',
    run() {
      const dir = makeTmpDir();
      try {
        writeFiles(dir, {
          'src/a.ts': 'export function hash(x: number) { return x; }\n',
          'py/b.py': 'def pyfn(): return 1\n',
        });
        const ops = [
          '@replace src/a.ts hash',
          '<<<',
          'export function hash(x: number) {',
          '  const v = (x',
          '    >>> 1);',
          '  const note = `',
          '@rename py/b.py a -> b',
          '`;',
          '  return v + note.length;',
          '}',
          '>>>',
          '@rename py/b.py pyfn -> pyfn2',
        ].join('\n');
        const res = tryExec(() => defaultRegistry.applyPolyglot(dir, ops));
        return { reproduced: !res.ok, info: `ok=${res.ok}, msg=${res.error || res.message || ''}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V6-42', severity: 'HIGH',
    title: 'CLI expandInlineNewlines swallows `\\n` between regex literals with `\'` AND `tsop op apply` ignores `.tsoprc.json` strictCheck:false',
    run() {
      const d1 = makeTmpDir();
      const d2 = makeTmpDir();
      try {
        writeFiles(d1, { 'src/a.ts': 'export function f(x: number) { return x; }\nexport function g(y: number) { return y; }\n' });
        const ops1 = "@addparam src/a.ts f (r1: RegExp = /'/)\\n@addparam src/a.ts g (r2: RegExp = /'/)";
        const r1 = spawnSync(process.execPath, [CLI_PATH, 'apply', d1, '--ops', ops1, '--json'], { encoding: 'utf8', timeout: 15000 });
        writeFiles(d2, {
          '.tsoprc.json': JSON.stringify({ strictCheck: false }),
          'src/a.ts': 'export function f(x: number): number { return x; }\n',
        });
        writeFileSync(join(d2, 'ops.txt'), '@replace src/a.ts f\n<<<\nexport function f(x: number): number { return "str"; }\n>>>', 'utf8');
        const rApply = spawnSync(process.execPath, [CLI_PATH, 'apply', d2, '--file', join(d2, 'ops.txt'), '--dry-run', '--json'], { encoding: 'utf8', timeout: 15000 });
        const rOp = spawnSync(process.execPath, [CLI_PATH, 'op', 'apply', d2, '--file', join(d2, 'ops.txt'), '--dry-run', '--json'], { encoding: 'utf8', timeout: 15000 });
        return { reproduced: r1.status !== 0 && rApply.status === 0 && rOp.status !== 0, info: `inlineStatus=${r1.status}, apply=${rApply.status}, opApply=${rOp.status}` };
      } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
    },
  },
];

async function main() {
  let reproducedCount = 0;
  let critCount = 0;
  let highCount = 0;
  const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
  for (const r of repros) {
    if (only && !only.includes(r.id)) continue;
    const out = await r.run();
    if (out.reproduced) {
      reproducedCount++;
      if (r.severity === 'CRITICAL') critCount++;
      else highCount++;
    }
    console.log(`[${out.reproduced ? 'REPRO' : 'FIXED'}] ${r.id} (${r.severity}): ${r.title} :: ${out.info}`);
  }
  console.log(`\nTOTAL: ${reproducedCount}/${repros.length} reproduced (CRITICAL=${critCount}, HIGH=${highCount})`);
  if (reproducedCount > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
