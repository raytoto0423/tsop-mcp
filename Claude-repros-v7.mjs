// Gemini-minimal-repros-v7.mjs — 41 deterministic, minimal reproducers for V7 defects against commit aa1b15e
// Run: node Gemini-minimal-repros-v7.mjs

import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  ts,
  loadProjectFromDisk,
  executeTransactionOnDisk,
  generateReceipt,
  verifyAllReceipts,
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
} from './Gemini-rsop-adapter.mjs';
import { defaultRegistry, auditGitPr } from './Gemini-op-protocol.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

const CLI_PATH = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
const MCP_PATH = join(import.meta.dirname, 'Gemini-tsop-mcp.mjs');
const PY_BIN = detectPythonBinary();
const RS_TC = detectRustToolchains();

const TS_CFG = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true } });

function makeTmp(id) {
  return mkdtempSync(join(tmpdir(), `tsop-repro-${id}-`));
}
function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}
function runTs(root, entryRel) {
  const proj = loadProjectFromDisk(root, { useDiskCache: false });
  const outDir = join(root, '_out_js');
  mkdirSync(outDir, { recursive: true });
  for (const [rel, src] of Object.entries(proj.files)) {
    const js = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: rel,
    }).outputText;
    const outPath = join(outDir, rel.replace(/\.tsx?$/, '.js'));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, js, 'utf8');
  }
  const r = spawnSync(process.execPath, [join(outDir, entryRel.replace(/\.tsx?$/, '.js'))], { cwd: outDir, encoding: 'utf8', timeout: 8000 });
  return { ok: r.status === 0, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function runPy(root, entryRel) {
  const r = spawnSync(PY_BIN, ['-B', join(root, entryRel)], {
    cwd: root,
    encoding: 'utf8',
    timeout: 8000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: root },
  });
  return { ok: r.status === 0, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function runRs(root, entryRel = 'main.rs') {
  const binPath = join(root, process.platform === 'win32' ? '_out_bin.exe' : '_out_bin');
  const c = spawnSync('rustc', ['--edition', '2021', '-o', binPath, join(root, entryRel)], { cwd: root, encoding: 'utf8', timeout: 20000 });
  if (c.status !== 0) return { ok: false, stdout: '', stderr: (c.stderr || '').trim() };
  const r = spawnSync(binPath, [], { cwd: root, encoding: 'utf8', timeout: 8000 });
  try { rmSync(binPath, { force: true }); } catch {}
  return { ok: r.status === 0, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function runMcp(calls) {
  const r = spawnSync(process.execPath, [MCP_PATH], {
    input: calls.map((c) => JSON.stringify(c)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
  });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
}

const REPROS = [
  {
    id: 'V7-01', severity: 'CRITICAL',
    title: 'evaluatePolicy forbidExplicitAny bypassed by multi-line added `any` line',
    run() {
      const dir = makeTmp('v7-01');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          '.tsoprc.json': JSON.stringify({ forbidExplicitAny: true }),
          'src/a.ts': 'export type Box = [\n  number\n];\n',
        });
        const res = executeTransactionOnDisk(dir, '@replace src/a.ts Box\n<<<\nexport type Box = [\n  any\n];\n>>>');
        return { reproduced: res.ok === true, detail: `ok=${res.ok} violations=${JSON.stringify(res.policyViolations)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-02', severity: 'HIGH',
    title: 'evaluatePolicy forbidTsIgnore false-positives on `@ts-ignore` inside string literals',
    run() {
      const dir = makeTmp('v7-02');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          '.tsoprc.json': JSON.stringify({ forbidTsIgnore: true }),
          'src/a.ts': 'export function msg(): string { return "ok"; }\n',
        });
        const res = executeTransactionOnDisk(dir, '@replace src/a.ts msg\n<<<\nexport function msg(): string { return "do not use @ts-ignore"; }\n>>>');
        return { reproduced: res.ok === false && (res.policyViolations || []).length > 0, detail: `ok=${res.ok} violations=${JSON.stringify(res.policyViolations)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-03', severity: 'CRITICAL',
    title: 'auditGitPr(typecheck:true) omits TYPECHECK_FAILED from bad receipts and reports COMPLIANT',
    run() {
      const dir = makeTmp('v7-03');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function foo(): number { return 1; }\n',
          'src/b.ts': 'export const b: number = 2;\n',
        });
        spawnSync('git', ['init'], { cwd: dir });
        spawnSync('git', ['config', 'user.email', 't@t.t'], { cwd: dir });
        spawnSync('git', ['config', 'user.name', 'T'], { cwd: dir });
        spawnSync('git', ['add', '.'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });

        const r1 = executeTransactionOnDisk(dir, '@rename src/a.ts foo -> bar');
        generateReceipt(dir, { txId: r1.txId, writeFile: true });
        spawnSync('git', ['add', '.'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'tx1'], { cwd: dir });

        writeFileSync(join(dir, 'src/b.ts'), 'export const b: number = "broken";\n', 'utf8');
        spawnSync('git', ['add', 'src/b.ts'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'break'], { cwd: dir });

        writeFileSync(join(dir, 'README.md'), 'doc\n', 'utf8');
        spawnSync('git', ['add', 'README.md'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'doc'], { cwd: dir });

        const batch = verifyAllReceipts(dir, { typecheck: true });
        const aud = auditGitPr(dir, { baseRef: 'HEAD~1', headRef: 'HEAD', typecheck: true });
        return {
          reproduced: !batch.ok && batch.results?.[0]?.status === 'TYPECHECK_FAILED' && aud.ok === true,
          detail: `batch=${batch.results?.[0]?.status} audit.ok=${aud.ok} status=${aud.status}`,
        };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-04', severity: 'CRITICAL',
    title: 'applyPolyglot(sign:true) with corrupt private key throws uncaught and leaves disk mutated without rollback',
    run() {
      const dir = makeTmp('v7-04');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function foo(): number { return 1; }\n',
          '.tsop/keys/tsop.key.pem': '-----BEGIN PRIVATE KEY-----\nCORRUPT\n-----END PRIVATE KEY-----\n',
        });
        let threw = null;
        try { defaultRegistry.applyPolyglot(dir, '@rename src/a.ts foo -> bar', { sign: true }); }
        catch (e) { threw = e.message; }
        const onDisk = readFileSync(join(dir, 'src/a.ts'), 'utf8');
        return { reproduced: !!threw && onDisk.includes('bar'), detail: `threw=${threw} diskMutated=${onDisk.includes('bar')}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-05', severity: 'CRITICAL',
    title: 'applyPolyglot interleaved TS->Py->TS fails dryRun:true and creates self-drifting receipts with writeReceipt:true',
    run() {
      const dir = makeTmp('v7-05');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function f1(): number { return 1; }\n',
          'py/b.py': 'def g1():\n    return 2\n',
        });
        const ops = '@rename src/a.ts f1 -> f2\n@rename py/b.py g1 -> g2\n@rename src/a.ts f2 -> f3';
        const dry = defaultRegistry.applyPolyglot(dir, ops, { dryRun: true });
        const real = defaultRegistry.applyPolyglot(dir, ops, { writeReceipt: true });
        const ver = verifyAllReceipts(dir);
        return {
          reproduced: !dry.ok && real.ok && !ver.ok,
          detail: `dry.ok=${dry.ok} real.ok=${real.ok} verifyAll.ok=${ver.ok} statuses=${JSON.stringify(ver.results?.map((r) => r.status))}`,
        };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-06', severity: 'HIGH',
    title: 'OpProtocolRegistry._splitOpsByLanguage fails on mixed-language ops wrapped in markdown code fence',
    run() {
      const dir = makeTmp('v7-06');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function f1(): number { return 1; }\n',
          'py/b.py': 'def g1():\n    return 2\n',
        });
        const res = defaultRegistry.applyPolyglot(dir, '```\n@rename src/a.ts f1 -> f2\n@rename py/b.py g1 -> g2\n```');
        return { reproduced: !res.ok, detail: `ok=${res.ok} msg=${res.message || ''}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-07', severity: 'HIGH',
    title: 'Py-Op & Rs-Op ignore .tsoprc.json strictCheck:false policy when opts.strictCheck is omitted',
    run() {
      const dir = makeTmp('v7-07');
      try {
        writeFiles(dir, {
          '.tsoprc.json': JSON.stringify({ strictCheck: false }),
          'a.py': 'def f(a=1):\n    return a\n',
          'main.rs': 'pub fn f(x: i32) -> i32 { x }\nfn main() { println!("{}", f(1)); }\n',
        });
        const py = executePythonTransactionOnDisk(dir, '@addparam a.py f (b: int) call:2', { dryRun: true });
        const rs = executeRustTransactionOnDisk(dir, '@addparam main.rs f (y: i32) call:"bad"', { dryRun: true });
        return { reproduced: !py.ok && !rs.ok, detail: `py.ok=${py.ok} rs.ok=${rs.ok}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-08', severity: 'CRITICAL',
    title: 'TS @move into destination whose helper moved code already imports throws false conflict',
    run() {
      const dir = makeTmp('v7-08');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/b.ts': 'export function helper(x: number): number { return x * 2; }\n',
          'src/a.ts': 'import { helper } from "./b";\nexport function calc(x: number): number { return helper(x) + 1; }\n',
        });
        let err = null;
        try { executeTransactionOnDisk(dir, '@move src/a.ts calc -> src/b.ts'); } catch (e) { err = e.message; }
        return { reproduced: !!err && err.includes('already declares "helper"'), detail: `err=${err}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-09', severity: 'CRITICAL',
    title: 'TS @move silently rebinds aliased import when dest imports different symbol from same module under same alias',
    run() {
      const dir = makeTmp('v7-09');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/lib.ts': 'export const A = 100;\nexport const B = 999;\n',
          'src/a.ts': 'import { A as val } from "./lib";\nexport function getVal(): number { return val; }\n',
          'src/b.ts': 'import { B as val } from "./lib";\nexport function getOther(): number { return val; }\n',
          'src/main.ts': 'import { getVal } from "./a";\nimport { getOther } from "./b";\nconsole.log(getVal(), getOther());\n',
        });
        const before = runTs(dir, 'src/main.ts');
        const res = executeTransactionOnDisk(dir, '@move src/a.ts getVal -> src/b.ts');
        const after = runTs(dir, 'src/main.ts');
        return { reproduced: res.ok && before.stdout === '100 999' && after.stdout === '999 999', detail: `ok=${res.ok} before="${before.stdout}" after="${after.stdout}"` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-10', severity: 'CRITICAL',
    title: 'TS @move creates runtime circular-import NaN/TDZ bug when dest already imports from source (no moved helpers)',
    run() {
      const dir = makeTmp('v7-10');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export const BASE = 10;\nexport function f(): number { return 5; }\nexport const A_VAL = f() + BASE;\n',
          'src/b.ts': 'import { BASE } from "./a";\nexport const B_VAL = BASE * 2;\n',
          'src/main.ts': 'import { A_VAL } from "./a";\nimport { B_VAL } from "./b";\nconsole.log(A_VAL, B_VAL);\n',
        });
        const before = runTs(dir, 'src/main.ts');
        const res = executeTransactionOnDisk(dir, '@move src/a.ts f -> src/b.ts');
        const after = runTs(dir, 'src/main.ts');
        return { reproduced: res.ok && before.stdout === '15 20' && after.stdout !== before.stdout, detail: `ok=${res.ok} before="${before.stdout}" after="${after.stdout}"` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-11', severity: 'CRITICAL',
    title: 'TS @move to case-colliding new files in one batch silently overwrites and loses first symbol on case-insensitive FS',
    run() {
      const dir = makeTmp('v7-11');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function f1(): number { return 1; }\nexport function f2(): number { return 2; }\n',
        });
        const res = executeTransactionOnDisk(dir, '@move src/a.ts f1 -> src/dest.ts\n@move src/a.ts f2 -> src/Dest.ts');
        const disk = existsSync(join(dir, 'src/dest.ts')) ? readFileSync(join(dir, 'src/dest.ts'), 'utf8') : '';
        return { reproduced: res.ok && !disk.includes('function f1'), detail: `ok=${res.ok} disk=${JSON.stringify(disk)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-12', severity: 'CRITICAL',
    title: 'TS @rename on ES private field `Box.#secret -> hidden` silently strips `#` and exposes private field as public',
    run() {
      const dir = makeTmp('v7-12');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export class Box { #secret = 42; get(): number { return this.#secret; } }\n',
        });
        const res = executeTransactionOnDisk(dir, '@rename src/a.ts Box.#secret -> hidden');
        const after = readFileSync(join(dir, 'src/a.ts'), 'utf8');
        return { reproduced: res.ok && !after.includes('#hidden') && after.includes('this.hidden'), detail: `ok=${res.ok} after=${after.trim()}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-13', severity: 'CRITICAL',
    title: 'TS @reorderparam stableId misses `(x as any) = 50` assignment and silently changes runtime output with 0 tsc errors',
    run() {
      const dir = makeTmp('v7-13');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function sub(a: number, b: number): number { return a - b; }\n',
          'src/main.ts': 'import { sub } from "./a";\nlet x = 1;\nfunction bump(): number { (x as any) = 50; return 10; }\nconsole.log(sub(x, bump()));\n',
        });
        const before = runTs(dir, 'src/main.ts');
        const res = executeTransactionOnDisk(dir, '@reorderparam src/a.ts sub b, a');
        const after = runTs(dir, 'src/main.ts');
        return { reproduced: res.ok && before.stdout === '-9' && after.stdout === '40', detail: `ok=${res.ok} before="${before.stdout}" after="${after.stdout}"` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-14', severity: 'HIGH',
    title: 'TS @addparam on overloaded function pads void 0 using implDecl param count and breaks shorter overload calls',
    run() {
      const dir = makeTmp('v7-14');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': [
            'export function parse(a: string): number;',
            'export function parse(a: string, radix: number): number;',
            'export function parse(a: string, radix = 10): number { return parseInt(a, radix); }',
          ].join('\n') + '\n',
          'src/main.ts': 'import { parse } from "./a";\nconsole.log(parse("42"), parse("ff", 16));\n',
        });
        const res = executeTransactionOnDisk(dir, '@addparam src/a.ts parse (strict: boolean = false) call:true');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('TS2394') || e.includes('TS2345')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-15', severity: 'HIGH',
    title: 'TS @dropparam on unused rest parameter only removes first rest arg at call sites',
    run() {
      const dir = makeTmp('v7-15');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function f(a: number, ...unused: number[]): number { return a; }\nexport const r = f(1, 2, 3, 4);\n',
        });
        const res = executeTransactionOnDisk(dir, '@dropparam src/a.ts f unused');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('TS2554')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-16', severity: 'HIGH',
    title: 'TS @move with overloaded local helper only exports implementation, failing compilation with TS2383',
    run() {
      const dir = makeTmp('v7-16');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': [
            'function fmt(x: string): string;',
            'function fmt(x: number): string;',
            'function fmt(x: string | number): string { return String(x); }',
            'export function greet(n: number): string { return fmt(n); }',
          ].join('\n') + '\n',
        });
        const res = executeTransactionOnDisk(dir, '@move src/a.ts greet -> src/b.ts');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('TS2383')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-17', severity: 'HIGH',
    title: 'TS @replace silently swallows op lines written between header and <<< delimiter',
    run() {
      const dir = makeTmp('v7-17');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function foo(): number { return 1; }\nexport function bar(): number { return 2; }\n',
        });
        const res = executeTransactionOnDisk(dir, '@replace src/a.ts foo\n@rename src/a.ts bar -> baz\n<<<\nexport function foo(): number { return 10; }\n>>>');
        const after = readFileSync(join(dir, 'src/a.ts'), 'utf8');
        return { reproduced: res.ok && after.includes('function bar'), detail: `ok=${res.ok} opsCount=${res.executedOps?.length}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-18', severity: 'HIGH',
    title: 'TS @replace fails on Interface.member and Enum.member (unlike @rename and inspectSymbol)',
    run() {
      const dir = makeTmp('v7-18');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export interface User { id: number; }\nexport enum Status { Active = 1 }\n',
        });
        let e1 = null, e2 = null;
        try { executeTransactionOnDisk(dir, '@replace src/a.ts User.id\n<<<\nid: string;\n>>>', { dryRun: true }); } catch (e) { e1 = e.message; }
        try { executeTransactionOnDisk(dir, '@replace src/a.ts Status.Active\n<<<\nActive = 2\n>>>', { dryRun: true }); } catch (e) { e2 = e.message; }
        return { reproduced: !!e1 && !!e2, detail: `e1=${e1} | e2=${e2}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-19', severity: 'CRITICAL',
    title: 'Py-Op @rename class method corrupts unrelated same-named class in another file (runtime AttributeError)',
    run() {
      const dir = makeTmp('v7-19');
      try {
        writeFiles(dir, {
          'a.py': 'class Svc:\n    def run(self):\n        return 1\n',
          'b.py': 'class Svc:\n    def run(self):\n        return 2\ndef check():\n    return Svc().run()\n',
          'main.py': 'import a, b\nprint(a.Svc().run(), b.check())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py Svc.run -> exec_a');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-20', severity: 'CRITICAL',
    title: 'Py-Op @addparam class method injects arg into unrelated same-named class in another file (runtime TypeError)',
    run() {
      const dir = makeTmp('v7-20');
      try {
        writeFiles(dir, {
          'a.py': 'class S:\n    def act(self, x):\n        return x + 1\n',
          'b.py': 'class S:\n    def act(self, x):\n        return x + 100\ndef go():\n    return S().act(5)\n',
          'main.py': 'import a, b\nprint(a.S().act(5), b.go())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@addparam a.py S.act (k=0) call:9');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-21', severity: 'CRITICAL',
    title: 'Py-Op @rename class method renames unrelated untyped dataclass field access in another file (runtime AttributeError)',
    run() {
      const dir = makeTmp('v7-21');
      try {
        writeFiles(dir, {
          'a.py': 'class Svc:\n    def compute(self):\n        return 1\n',
          'b.py': 'from dataclasses import dataclass\n@dataclass\nclass Cfg:\n    compute: int\ndef read_cfg(cfg):\n    return cfg.compute\n',
          'main.py': 'import a, b\nprint(a.Svc().compute(), b.read_cfg(b.Cfg(compute=77)))\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py Svc.compute -> execute');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-22', severity: 'CRITICAL',
    title: 'Py-Op @rename top-level symbol breaks function-local `from a import f` (renames import but leaves call unrenamed)',
    run() {
      const dir = makeTmp('v7-22');
      try {
        writeFiles(dir, {
          'a.py': 'def f(x):\n    return x * 10\n',
          'b.py': 'def run():\n    from a import f\n    return f(3)\n',
          'main.py': 'import b\nprint(b.run())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py f -> g');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-23', severity: 'CRITICAL',
    title: 'Py-Op @addparam skips call site inside function with local `from a import f` (runtime TypeError)',
    run() {
      const dir = makeTmp('v7-23');
      try {
        writeFiles(dir, {
          'a.py': 'def f(x):\n    return x + 1\n',
          'b.py': 'def run():\n    from a import f\n    return f(5)\n',
          'main.py': 'import b\nprint(b.run())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@addparam a.py f (y: int) call:10');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-24', severity: 'CRITICAL',
    title: 'Py-Op @rename rewrites `a.foo()` inside function where local `a = Dummy()` shadows module alias `import a`',
    run() {
      const dir = makeTmp('v7-24');
      try {
        writeFiles(dir, {
          'a.py': 'def foo():\n    return 1\n',
          'b.py': 'import a\nclass Dummy:\n    def foo(self):\n        return 99\ndef use():\n    a = Dummy()\n    return a.foo()\n',
          'main.py': 'import a, b\nprint(a.foo(), b.use())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} before="${before.stdout}" afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-25', severity: 'CRITICAL',
    title: 'Py-Op @rename breaks `class C: foo = foo + 1` (runtime NameError) and corrupts comprehension walrus `:=`',
    run() {
      const dir = makeTmp('v7-25');
      try {
        writeFiles(dir, {
          'a.py': 'foo = 10\nclass C:\n    foo = foo + 1\ndef f():\n    [foo := i for i in range(3)]\n    return foo\nprint(foo, C.foo, f())\n',
        });
        const before = runPy(dir, 'a.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
        const after = runPy(dir, 'a.py');
        const aAfter = readFileSync(join(dir, 'a.py'), 'utf8');
        return { reproduced: res.ok && before.ok && !after.ok && aAfter.includes('[bar :='), detail: `ok=${res.ok} walrusRenamed=${aAfter.includes('[bar :=')} afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-26', severity: 'CRITICAL',
    title: 'Py-Op @rename misses second occurrence in `from a import (foo, foo as alias_foo)` (runtime ImportError)',
    run() {
      const dir = makeTmp('v7-26');
      try {
        writeFiles(dir, {
          'a.py': 'def foo():\n    return 3\n',
          'main.py': 'from a import (foo, foo as alias_foo)\nprint(foo(), alias_foo())\n',
        });
        const before = runPy(dir, 'main.py');
        const res = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
        const after = runPy(dir, 'main.py');
        return { reproduced: res.ok && before.ok && !after.ok, detail: `ok=${res.ok} afterErr=${after.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-27', severity: 'CRITICAL',
    title: 'Py-Op @move misses outer module dep when nested def shadows same name (NameError) & false-errors on `except ... as exc`',
    run() {
      const dir1 = makeTmp('v7-27a');
      const dir2 = makeTmp('v7-27b');
      try {
        writeFiles(dir1, {
          'a.py': 'SECRET = 42\ndef foo():\n    def inner():\n        SECRET = 1\n        return SECRET\n    return SECRET + inner()\n',
          'b.py': 'X = 1\n',
          'main.py': 'from a import foo\nprint(foo())\n',
        });
        const r1 = executePythonTransactionOnDisk(dir1, '@move a.py foo -> b.py');
        const p1 = runPy(dir1, 'main.py');

        writeFiles(dir2, {
          'a.py': 'exc = 99\ndef foo():\n    try:\n        return 1\n    except Exception as exc:\n        return str(exc)\n',
          'b.py': 'Y = 1\n',
        });
        const r2 = executePythonTransactionOnDisk(dir2, '@move a.py foo -> b.py');
        return { reproduced: r1.ok && !p1.ok && !r2.ok, detail: `nestedDepErr=${p1.stderr.split('\n').slice(-1)[0]} | exceptFalseErr=${r2.message}` };
      } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-28', severity: 'CRITICAL',
    title: 'Py-Op @move creates circular-import crash when dest already imports from source (even if source only has param named `symbol`)',
    run() {
      const dir1 = makeTmp('v7-28a');
      const dir2 = makeTmp('v7-28b');
      try {
        writeFiles(dir1, {
          'a.py': 'CONST = 7\ndef foo():\n    return 5\ndef use_foo():\n    return foo() + CONST\n',
          'b.py': 'from a import CONST\ndef get_c():\n    return CONST * 2\n',
          'main.py': 'import a, b\nprint(a.use_foo(), b.get_c())\n',
        });
        const r1 = executePythonTransactionOnDisk(dir1, '@move a.py foo -> b.py');
        const p1 = runPy(dir1, 'main.py');

        writeFiles(dir2, {
          'a.py': 'CONST = 5\ndef foo():\n    return 1\ndef other(foo):\n    return foo + CONST\n',
          'b.py': 'from a import CONST\n',
          'main.py': 'import a, b\nprint(a.other(10), b.CONST)\n',
        });
        const r2 = executePythonTransactionOnDisk(dir2, '@move a.py foo -> b.py');
        const p2 = runPy(dir2, 'main.py');
        return { reproduced: r1.ok && !p1.ok && r2.ok && !p2.ok, detail: `p1Err=${p1.stderr.split('\n').slice(-1)[0]} | p2Err=${p2.stderr.split('\n').slice(-1)[0]}` };
      } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-29', severity: 'CRITICAL',
    title: 'Rs-Op @rename top-level fn silently renames same-named `impl` method & nested `mod inner` fn with 0 rustc errors',
    run() {
      const dir = makeTmp('v7-29');
      try {
        writeFiles(dir, {
          'lib.rs': [
            'pub fn calc() -> i32 { 1 }',
            'pub struct S;',
            'impl S { pub fn calc(&self) -> i32 { 2 } }',
            'pub mod inner { pub fn calc() -> i32 { 3 } pub fn go() -> i32 { calc() } }',
          ].join('\n') + '\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename lib.rs calc -> compute');
        const after = readFileSync(join(dir, 'lib.rs'), 'utf8');
        return {
          reproduced: res.ok && after.includes('impl S { pub fn compute(&self)') && after.includes('pub mod inner { pub fn compute()'),
          detail: `ok=${res.ok} after=${after.replace(/\n/g, ' | ')}`,
        };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-30', severity: 'CRITICAL',
    title: 'Rs-Op @rename method (aa1b15e localStructReceiver) silently hijacks nested `mod inner::Svc` call with 0 rustc errors',
    run() {
      const dir = makeTmp('v7-30');
      try {
        writeFiles(dir, {
          'a.rs': [
            'pub struct Svc { pub x: i32 }',
            'impl Svc { pub fn run(&self) -> i32 { self.x } }',
            'pub mod inner {',
            '    pub struct Svc { pub y: i32 }',
            '    impl Svc { pub fn run(&self) -> i32 { self.y } pub fn exec_run(&self) -> i32 { 999 } }',
            '    pub fn go() -> i32 { let s = Svc { y: 9 }; let v = s.run(); v }',
            '}',
          ].join('\n') + '\n',
          'main.rs': 'mod a;\nuse crate::a::Svc;\nfn main() { let s = Svc { x: 1 }; let v = s.run(); println!("{} {}", v, a::inner::go()); }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename a.rs Svc.run -> exec_run');
        const aAfter = readFileSync(join(dir, 'a.rs'), 'utf8');
        const hijackedInner = aAfter.includes('pub fn go() -> i32 { let s = Svc { y: 9 }; let v = s.exec_run(); v }');
        return { reproduced: res.ok && hijackedInner, detail: `ok=${res.ok} hijackedInner=${hijackedInner}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-31', severity: 'CRITICAL',
    title: 'Rs-Op @addparam tuple pattern `(helper, _)` bypasses shadow guard and silently shadows `fn helper()` with 0 rustc errors',
    run() {
      const dir = makeTmp('v7-31');
      try {
        writeFiles(dir, {
          'main.rs': 'fn helper() -> i32 { 100 }\npub fn calc(a: i32) -> i32 { a + helper() }\nfn main() { println!("{}", calc(5)); }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@addparam main.rs calc ((helper, _): (fn() -> i32, i32)) call:(|| 1, 0)');
        const after = readFileSync(join(dir, 'main.rs'), 'utf8');
        const shadowed = after.includes('pub fn calc(a: i32, (helper, _): (fn() -> i32, i32))');
        return { reproduced: res.ok && shadowed, detail: `ok=${res.ok} shadowed=${shadowed}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-32', severity: 'CRITICAL',
    title: 'Rs-Op fileToModulePath & runRustCompileCheck break crates in subdirs like `rs/`: misses crate:: refs AND skips lib.rs check if another file sorts first',
    run() {
      const dir1 = makeTmp('v7-32a');
      const dir2 = makeTmp('v7-32b');
      try {
        // Case A: rs/lib.rs sorts BEFORE rs/rcore.rs -> rustc runs on rs/lib.rs and fails because fileToModulePath('rs/rcore.rs')='rs::rcore' misses crate::rcore::calc!
        writeFiles(dir1, {
          'rs/lib.rs': 'pub mod rcore;\npub mod ruser;\n',
          'rs/rcore.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n',
          'rs/ruser.rs': 'pub fn run(v: i32) -> i32 { crate::rcore::calc(v) }\n',
        });
        const r1 = executeRustTransactionOnDisk(dir1, '@rename rs/rcore.rs calc -> compute');

        // Case B: rs/core.rs sorts BEFORE rs/lib.rs -> runRustCompileCheck compiles ONLY rs/core.rs, returning ok:true while rs/user.rs is broken!
        writeFiles(dir2, {
          'rs/lib.rs': 'pub mod core;\npub mod user;\n',
          'rs/core.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n',
          'rs/user.rs': 'pub fn run(v: i32) -> i32 { crate::core::calc(v) }\n',
        });
        const r2 = executeRustTransactionOnDisk(dir2, '@rename rs/core.rs calc -> compute');
        const userAfter = readFileSync(join(dir2, 'rs/user.rs'), 'utf8');
        return {
          reproduced: !r1.ok && r2.ok && userAfter.includes('crate::core::calc'),
          detail: `caseA(libFirst).ok=${r1.ok} | caseB(coreFirst).ok=${r2.ok} userBroken=${userAfter.includes('crate::core::calc')}`,
        };
      } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-33', severity: 'HIGH',
    title: 'Rs-Op @rename (aa1b15e localStructReceiver) rejects nested struct literal and expression-position receiver calls',
    run() {
      const dir = makeTmp('v7-33');
      try {
        writeFiles(dir, {
          'main.rs': [
            'pub struct Inner { pub v: i32 }',
            'pub struct Svc { pub inner: Inner }',
            'impl Svc { pub fn run(&self) -> i32 { self.inner.v } }',
            'fn main() { let s = Svc { inner: Inner { v: 7 } }; let x = s.run(); println!("{}", x); }',
          ].join('\n') + '\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename main.rs Svc.run -> exec_run');
        return { reproduced: !res.ok && String(res.message).includes('unresolved receiver'), detail: `ok=${res.ok} msg=${res.message}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-34', severity: 'HIGH',
    title: 'Rs-Op @move omits trailing `;` on `pub const` struct initializer AND falsely conflicts when dest already imports sibling type',
    run() {
      const dir1 = makeTmp('v7-34a');
      const dir2 = makeTmp('v7-34b');
      try {
        writeFiles(dir1, {
          'lib.rs': 'pub mod c;\npub mod a;\npub mod b;\n',
          'c.rs': 'pub struct Cfg { pub x: i32 }\n',
          'a.rs': 'pub const DEFAULT_CFG: crate::c::Cfg = crate::c::Cfg { x: 7 };\n',
          'b.rs': '// dest\n',
        });
        const r1 = executeRustTransactionOnDisk(dir1, '@move a.rs DEFAULT_CFG -> b.rs');

        writeFiles(dir2, {
          'lib.rs': 'pub mod a;\npub mod b;\n',
          'a.rs': 'pub struct Cfg { pub x: i32 }\npub fn make() -> Cfg { Cfg { x: 7 } }\n',
          'b.rs': 'use crate::a::Cfg;\n',
        });
        const r2 = executeRustTransactionOnDisk(dir2, '@move a.rs make -> b.rs');
        return { reproduced: !r1.ok && !r2.ok, detail: `r1Errs=${JSON.stringify(r1.newTypeErrors)} | r2Msg=${r2.message}` };
      } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-35', severity: 'HIGH',
    title: 'Rs-Op @addparam inserts double comma after trailing comma followed by line comment',
    run() {
      const dir = makeTmp('v7-35');
      try {
        writeFiles(dir, {
          'main.rs': 'pub fn calc(\n    x: i32, // input\n) -> i32 { x + 1 }\nfn main() { println!("{}", calc(\n    5, // five\n)); }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@addparam main.rs calc (y: i32) call:2');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('found `,`')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-36', severity: 'HIGH',
    title: 'Rs-Op @addparam rewrites shadowed local closure call `let calc = |x| ...; calc(3)` in same file',
    run() {
      const dir = makeTmp('v7-36');
      try {
        writeFiles(dir, {
          'main.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\nfn other() -> i32 { let calc = |x: i32| x * 10; calc(3) }\nfn main() { println!("{} {}", calc(2), other()); }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@addparam main.rs calc (y: i32) call:5');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('E0057')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-37', severity: 'HIGH',
    title: 'Rs-Op @rename fails to update raw identifier reference `r#foo()` for `pub fn foo`',
    run() {
      const dir = makeTmp('v7-37');
      try {
        writeFiles(dir, {
          'main.rs': 'pub fn foo() -> i32 { 7 }\nfn main() { println!("{}", r#foo()); }\n',
        });
        const res = executeRustTransactionOnDisk(dir, '@rename main.rs foo -> bar');
        return { reproduced: !res.ok && (res.newTypeErrors || []).some((e) => e.includes('E0425')), detail: `ok=${res.ok} errs=${JSON.stringify(res.newTypeErrors)}` };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-38', severity: 'HIGH',
    title: 'MCP tsop_signature & TS parseAddParamLine reject valid regex `/ call:1/`, `return /)/`, and nested template literals',
    run() {
      const dir = makeTmp('v7-38');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'function id(s: string) { return s; }\nexport function f(x: number): number { return x; }\n',
        });
        const res = runMcp([
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 're: RegExp = / call:1/', dryRun: true } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 'cb: () => RegExp = () => { return /)/; }', dryRun: true } } },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 's: string = `a ${id(`)`)}`', dryRun: true } } },
        ]);
        const b1 = JSON.parse(res[0]?.result?.content?.[0]?.text || '{}');
        const b2 = JSON.parse(res[1]?.result?.content?.[0]?.text || '{}');
        const b3 = JSON.parse(res[2]?.result?.content?.[0]?.text || '{}');
        return { reproduced: !b1.ok && !b2.ok && !b3.ok, detail: `b1=${b1.error} | b2=${b2.error} | b3=${b3.error}` };
      } finally { clearProjectDiskCache(dir); clearSessionCache(dir); rmSync(dir, { recursive: true, force: true }); }
    },
  },
  {
    id: 'V7-39', severity: 'HIGH',
    title: 'MCP JSON-RPC 2.0 server erroneously replies to notification requests (omitted id) for tools/list and initialize',
    run() {
      const res = runMcp([
        { jsonrpc: '2.0', method: 'tools/list' },
      ]);
      return { reproduced: res.length > 0, detail: `unexpectedResponses=${res.length}` };
    },
  },
  {
    id: 'V7-40', severity: 'HIGH',
    title: 'Daemon `undo` on a subDir project clears cache without re-enabling the subDir watcher',
    async run() {
      const dir = makeTmp('v7-40');
      let srv = null;
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'pkg/a.ts': 'export function f(x: number): number { return x; }\n',
        });
        srv = await startDaemonServer({ rootDir: dir, idleMs: 60000 });
        await callDaemon(srv.endpoint, 'apply', { subDir: 'pkg', ops: '@rename a.ts f -> g' });
        await callDaemon(srv.endpoint, 'undo', { subDir: 'pkg' });
        const st = await callDaemon(srv.endpoint, 'status');
        const pkgEntry = st.cacheStats.entries.find((e) => e.scanRoot.endsWith('pkg'));
        return { reproduced: !pkgEntry?.watcherActive, detail: `pkgWatcherActive=${!!pkgEntry?.watcherActive}` };
      } finally {
        if (srv) await srv.close();
        clearProjectDiskCache(dir);
        clearSessionCache(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V7-41', severity: 'HIGH',
    title: 'CLI expandInlineNewlines swallows \\n after inline `// \'quote` comment, and `tsop op plan --no-strict` ignores --no-strict',
    run() {
      const dir = makeTmp('v7-41');
      try {
        writeFiles(dir, {
          'tsconfig.json': TS_CFG,
          'src/a.ts': 'export function f1(x: number): number { return x; }\nexport function f2(): number { return 2; }\n',
        });
        const r1 = spawnSync(process.execPath, [
          CLI_PATH, 'apply', dir, '--dry-run', '--json',
          '--ops', "@rename src/a.ts f1 -> g1 // 'note\\n@rename src/a.ts f2 -> g2",
        ], { encoding: 'utf8', timeout: 15000 });
        const r2 = spawnSync(process.execPath, [
          CLI_PATH, 'op', 'plan', dir, '--no-strict', '--json',
          '--ops', '@addparam src/a.ts f1 (y: string) call:123',
        ], { encoding: 'utf8', timeout: 15000 });
        let p2 = {};
        try { p2 = JSON.parse(r2.stdout); } catch {}
        // Notice: in r2, `f1` has no call sites so no tsc error unless we add a call site! Let's add a call site!
        writeFileSync(join(dir, 'src/b.ts'), 'import { f1 } from "./a";\nexport const z = f1(1);\n', 'utf8');
        const r2b = spawnSync(process.execPath, [
          CLI_PATH, 'op', 'plan', dir, '--no-strict', '--json',
          '--ops', '@addparam src/a.ts f1 (y: string) call:123',
        ], { encoding: 'utf8', timeout: 15000 });
        let p2b = {};
        try { p2b = JSON.parse(r2b.stdout); } catch {}
        return {
          reproduced: r1.status !== 0 && (r2b.status !== 0 || p2b.ok === false),
          detail: `inlineCommentStatus=${r1.status} opPlanNoStrictStatus=${r2b.status} opPlanOk=${p2b.ok}`,
        };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
];

let passed = 0;
let crit = 0;
let high = 0;
for (const r of REPROS) {
  if (process.env.ONLY && !new RegExp(process.env.ONLY).test(r.id)) continue;
  let res; try { res = await r.run(); } catch (e) { res = { reproduced: false, detail: "threw (rejected): " + String(e.message).slice(0, 120) }; }
  if (res.reproduced) {
    passed++;
    if (r.severity === 'CRITICAL') crit++;
    else high++;
  }
  console.log(`[${res.reproduced ? 'REPRO' : 'MISS '}] ${r.id} (${r.severity}) ${r.title} :: ${res.detail}`);
}
console.log(`\nSUMMARY: ${passed}/${REPROS.length} reproduced (CRITICAL=${crit}, HIGH=${high})`);
process.exit(passed === REPROS.length ? 0 : 1);
