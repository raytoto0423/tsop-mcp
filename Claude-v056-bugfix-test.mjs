// Claude-v056-bugfix-test.mjs — regression tests for V2-01..V2-18 fixes (security + TS semantic gates).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyTsOpsInMemory, computeDiagnosticDelta, executeTransactionOnDisk, planTransactionOnDisk, undoTransactionOnDisk,
  clearSessionCache, clearProjectDiskCache, generateSigningKeyPair, revokeTrustedKey, generateReceipt, verifyReceipt, computeReceiptHash,
} from './Gemini-tsop-engine.mjs';
import { auditGitPr } from './Gemini-op-protocol.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';

const MCP = fileURLToPath(new URL('./Gemini-tsop-mcp.mjs', import.meta.url));
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '\n  ', String(e.message).slice(0, 300)); } };
const throwsOps = (files, ops, re) => assert.throws(() => applyTsOpsInMemory(files, ops), re);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

t('revoked key cannot be bypassed by tampering signature.keyId', () => {
  const dir = tmp('v56-1-');
  try {
    writeFileSync(join(dir, 'a.ts'), 'export function f(): number { return 1; }\n');
    const kp = generateSigningKeyPair(dir, { writeFiles: true, registerTrust: true, owner: 'A' });
    const tx = executeTransactionOnDisk(dir, '@rename a.ts f -> g', { useCache: false });
    const rec = generateReceipt(dir, { txId: tx.txId, writeFile: true, sign: true });
    revokeTrustedKey(dir, kp.keyId, 'x');
    const forged = JSON.parse(readFileSync(rec.savedPath, 'utf8'));
    for (const kid of ['0000000000000000', undefined]) {
      if (kid === undefined) delete forged.signature.keyId; else forged.signature.keyId = kid;
      const fp = join(dir, '.tsop', 'receipts', 'forged.json');
      writeFileSync(fp, JSON.stringify(forged));
      assert.equal(verifyReceipt(dir, { receiptPath: fp, requireSignature: true }).ok, false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('receipt with missing afterHashes is not VERIFIED', () => {
  const dir = tmp('v56-2-');
  try {
    writeFileSync(join(dir, 'a.ts'), 'export const x = 1;\n');
    const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { useCache: false });
    const { receiptHash: _o, ...payload } = generateReceipt(dir, { txId: tx.txId }).receipt;
    payload.afterHashes = {};
    const v = verifyReceipt(dir, { receiptObj: { ...payload, receiptHash: computeReceiptHash(payload) } });
    assert.equal(v.ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('MCP shortcut tools reject newline injection', () => {
  const dir = tmp('v56-3-');
  try {
    writeFileSync(join(dir, 'a.ts'), 'export function f(a: number): number { return a; }\nexport const secret = "safe";\n');
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'a.ts', funcName: 'f', paramDecl: 'b: number = 1', callArg: '1\n@replace a.ts secret\n<<<\nexport const secret = "X";\n>>>' } } });
    spawnSync(process.execPath, [MCP], { input: `${init}\n${call}\n`, encoding: 'utf8', timeout: 15000 });
    assert.ok(!readFileSync(join(dir, 'a.ts'), 'utf8').includes('"X"'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('MCP accepts Content-Type before Content-Length and EOF-terminated NDJSON', () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const a = spawnSync(process.execPath, [MCP], { input: `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, encoding: 'utf8', timeout: 8000 });
  assert.ok(!a.stdout.includes('-32700') && a.stdout.includes('"id":1'));
  const b = spawnSync(process.execPath, [MCP], { input: body, encoding: 'utf8', timeout: 8000 });
  assert.ok(b.stdout.includes('"id":1'));
});
t('py/rs @move cannot escape project root', () => {
  const cage = tmp('v56-4-');
  try {
    mkdirSync(join(cage, 'py', 'sub'), { recursive: true });
    writeFileSync(join(cage, 'py', 'sub', 'a.py'), 'def foo(x):\n    return x + 1\n');
    executePythonTransactionOnDisk(join(cage, 'py'), '@move sub/a.py foo -> ../escaped.py');
    assert.ok(!existsSync(join(cage, 'escaped.py')));
    mkdirSync(join(cage, 'rs', 'src'), { recursive: true });
    writeFileSync(join(cage, 'rs', 'src', 'lib.rs'), 'pub mod a;\n');
    writeFileSync(join(cage, 'rs', 'src', 'a.rs'), 'pub fn foo(x: i32) -> i32 { x + 1 }\n');
    executeRustTransactionOnDisk(join(cage, 'rs'), '@move src/a.rs foo -> ../escaped.rs', { strictCheck: false });
    assert.ok(!existsSync(join(cage, 'escaped.rs')));
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('auditGitPr rejects option-like refs', () => {
  const dir = tmp('v56-5-');
  try {
    for (const c of [['init'], ['config', 'user.email', 't@e.com'], ['config', 'user.name', 'T']]) spawnSync('git', c, { cwd: dir });
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-m', 'i'], { cwd: dir });
    auditGitPr(dir, { baseRef: `--output=${join(dir, 'inj.txt')}`, headRef: 'HEAD' });
    assert.ok(!existsSync(join(dir, 'inj.txt')) && !existsSync(join(dir, 'inj.txt...HEAD')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('undo refuses journal paths outside root', () => {
  const cage = tmp('v56-6-');
  try {
    const proj = join(cage, 'proj'); mkdirSync(join(proj, '.tsop'), { recursive: true });
    writeFileSync(join(cage, 'victim.txt'), 'SAFE');
    writeFileSync(join(proj, '.tsop', 'journal.jsonl'), JSON.stringify({ type: 'apply', txId: 'e', timestamp: 'x', changedFiles: ['../victim.txt'], beforeSnapshots: { '../victim.txt': 'OW' }, afterHashes: {} }) + '\n');
    undoTransactionOnDisk(proj, { txId: 'e', force: true });
    assert.equal(readFileSync(join(cage, 'victim.txt'), 'utf8'), 'SAFE');
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('unclosed @replace is rejected (does not swallow later ops)', () => {
  throwsOps({ 'a.ts': 'export function f(): number { return 1; }\nexport function g(): number { return 2; }\n' }, '@replace a.ts f\n<<<\nexport function f(): number { return 10; }\n@rename a.ts g -> h', /Malformed/);
});
t('session cache invalidates on tsconfig change', () => {
  const dir = tmp('v56-7-');
  try {
    clearSessionCache(); clearProjectDiskCache();
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: false } }));
    writeFileSync(join(dir, 'a.ts'), 'export function f(x: number): number { return x; }\n');
    executeTransactionOnDisk(dir, '@rename a.ts f -> g', { useCache: true });
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    const r = executeTransactionOnDisk(dir, '@replace a.ts g\n<<<\nexport function g(x) { return x; }\n>>>', { useCache: true });
    assert.equal(r.ok, false);
  } finally { clearSessionCache(); clearProjectDiskCache(); rmSync(dir, { recursive: true, force: true }); }
});
t('@move: same-name import from different module / type-only upgrade / ./self are rejected', () => {
  throwsOps({ 'dep1.ts': 'export const val = 10;\n', 'dep2.ts': 'export const val = 999;\n', 'a.ts': "import { val } from './dep1';\nexport function f1() { return val; }\n", 'b.ts': "import { val } from './dep2';\nexport const z = val;\n" }, '@move a.ts f1 -> b.ts', /conflict/);
  throwsOps({ 'dep.ts': 'export class Box { constructor(public v: number) {} }\n', 'a.ts': "import { Box } from './dep';\nexport function mk() { return new Box(1).v; }\n", 'b.ts': "import type { Box } from './dep';\nexport function rd(b: Box) { return b.v; }\n" }, '@move a.ts mk -> b.ts', /type-only/);
  throwsOps({ 'a.ts': 'export function f() { return 42; }\nexport const K = 1;\n' }, '@move a.ts f -> ./a.ts', /identical/);
});
t('@move keeps shebang first', () => {
  const r = applyTsOpsInMemory({ 'a.ts': 'export function f(): number { return 1; }\n', 'main.ts': "#!/usr/bin/env node\nimport { f } from './a';\nexport const r = f();\n" }, '@move a.ts f -> b.ts').afterFiles;
  assert.ok(r['main.ts'].startsWith('#!/usr/bin/env node\n'));
});
t('@dropparam refuses alias, getter, coercion args; handles trailing commas', () => {
  throwsOps({ 'a.ts': 'export function f(u: number, b: number): number { return b; }\n', 'm.ts': "import { f } from './a';\nconst g = f;\nexport const r = g(1, 2);\n" }, '@dropparam a.ts f u', /alias/);
  for (const arg of ['o.x', 'o["a"]', '`${o}`', '+o']) {
    throwsOps({ 'a.ts': 'export function f(u: number, b: number): number { return b; }\n', 'm.ts': `import { f } from './a';\nconst o: any = {};\nexport const r = f(${arg}, 5);\n` }, '@dropparam a.ts f u', /side effects/);
  }
  const files = { 'a.ts': 'export function f(\n  unused: number,\n): number { return 42; }\n', 'main.ts': "import { f } from './a';\nexport const r = f(\n  1,\n);\n" };
  assert.ok(computeDiagnosticDelta(files, applyTsOpsInMemory(files, '@dropparam a.ts f unused').afterFiles).ok);
});
t('@reorderparam refuses getter-vs-variable order hazards and destructured default effects', () => {
  throwsOps({ 'a.ts': 'export function f(a: number, b: number): number { return a * 100 + b; }\n', 'm.ts': "import { f } from './a';\nexport function run() { let x = 1; const o = { get v() { x = 9; return 2; } }; return f(x, o.v); }\n" }, '@reorderparam a.ts f b, a', /evaluation order/);
  throwsOps({ 'a.ts': 'export let s = 0;\nexport function f({ x = ++s }: any, { y = ++s }: any): number { return x * 10 + y; }\n', 'm.ts': "import { f } from './a';\nexport const r = f({}, {});\n" }, '@reorderparam a.ts f { y = ++s }, { x = ++s }', /./);
});
t('@addparam shadow guard: unicode / ctor modifier / destructured; arrow without parens', () => {
  throwsOps({ 'a.ts': 'const 옵션 = 100;\nexport function f(x: number): number { return x + 옵션; }\n' }, '@addparam a.ts f (옵션: number = 999) call:999', /shadow/);
  throwsOps({ 'a.ts': 'const x = 100;\nexport class C { total: number; constructor(a: number) { this.total = a + x; } }\n' }, '@addparam a.ts C.constructor (public x: number = 999) call:999', /shadow/);
  throwsOps({ 'a.ts': 'const k = 50;\nexport function f(a: number): number { return a + k; }\n' }, '@addparam a.ts f ({ k }: { k: number } = { k: 999 }) call:{ k: 999 }', /shadow/);
  const files = { 'a.ts': 'export const f = x => x + 1;\n' };
  assert.ok(computeDiagnosticDelta(files, applyTsOpsInMemory(files, '@addparam a.ts f (y: number = 2) call:2').afterFiles).ok);
});
t('@rename member refuses silent override of base-class method', () => {
  throwsOps({ 'a.ts': 'export class Base { bar(): number { return 10; } }\nexport class Sub extends Base { foo(): number { return 999; } }\n' }, '@rename a.ts Sub.foo -> bar', /override/);
});
console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL ${pass} PASSED`);
process.exit(fail ? 1 : 0);
