// Claude-v059-bugfix-test.mjs — regression tests for V4-01..V4-18 and V4-28 (receipt/trust/policy security, MCP injection,
// TS-Op semantic guards, daemon EOF, audit subDir, CLI \n). Py-Op (V4-19..24) and Rs-Op (V4-25..27) live in Claude-v059-py/rs-test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import vm from 'node:vm';
import {
  ts, applyTsOpsInMemory, executeTransactionOnDisk, evaluatePolicy, loadPolicy, generateSigningKeyPair,
  revokeTrustedKey, generateReceipt, verifyReceipt, verifyAllReceipts, computeReceiptHash,
} from './Gemini-tsop-engine.mjs';
import { defaultRegistry, auditGitPr } from './Gemini-op-protocol.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

let pass = 0, fail = 0;
const pending = [];
const t = (name, fn) => pending.push([name, fn]);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const w = (dir, rel, txt) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), txt, 'utf8'); };
const r = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const MCP = join(here, 'Gemini-tsop-mcp.mjs');
const CLI = join(here, 'Gemini-tsop-cli.mjs');
const rejects = (fn, re) => {
  let res;
  try { res = fn(); } catch (e) {
    if (e.name === 'AssertionError') throw e;
    if (re) assert.match(String(e.message), re);
    return;
  }
  assert.equal(res.ok, false, 'expected rejection but op succeeded');
  if (re) assert.match(JSON.stringify(res), re);
};
function runTs(files, entry = 'main.ts') {
  const js = {};
  for (const [k, v] of Object.entries(files)) js[k] = ts.transpileModule(v, { fileName: k, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const cache = {};
  const load = (rel) => {
    const k = rel.replace(/^\.\//, '').replace(/\.ts$/, '') + '.ts';
    if (cache[k]) return cache[k].exports;
    const m = { exports: {} }; cache[k] = m;
    vm.runInNewContext(`(function(exports, require, module){${js[k]}\n})`, { Math, JSON, Number, String, Array, Object, Error, isNaN, console })(m.exports, load, m);
    return m.exports;
  };
  return JSON.stringify(load(entry).run());
}
const mcp = (reqs) => spawnSync(process.execPath, [MCP], { input: reqs.map((x) => JSON.stringify(x)).join('\n') + '\n', encoding: 'utf8', timeout: 20000 });
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } };

// ---------- receipts / trust / policy ----------
t('V4-01 verifyReceipt rejects changedFiles that escape the project; normal receipts still verify', () => {
  const cage = tmp('v059-01-'); const proj = join(cage, 'proj');
  try {
    w(cage, 'outside.ts', 'export const secret = 42;\n'); w(proj, 'a.ts', 'export const a = 1;\n');
    const tx = executeTransactionOnDisk(proj, '@rename a.ts a -> b', { useCache: false });
    const { receiptHash: _h, ...payload } = generateReceipt(proj, { txId: tx.txId }).receipt;
    const bad = { ...payload, subDir: null, changedFiles: ['../outside.ts'], afterHashes: { '../outside.ts': '0'.repeat(16) } };
    const res = verifyReceipt(proj, { receiptObj: { ...bad, receiptHash: computeReceiptHash(bad) } });
    assert.equal(res.ok, false); assert.equal(res.status, 'INVALID');
    assert.equal(res.drifts, undefined);
    const good = verifyReceipt(proj, { txId: tx.txId });
    assert.equal(good.status, 'VERIFIED');
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V4-02 verifyAllReceipts survives null / escaping-subDir receipts', () => {
  const dir = tmp('v059-02-');
  try {
    w(dir, '.tsop/receipts/bad.json', 'null');
    let res = verifyAllReceipts(dir, { typecheck: true });
    assert.equal(res.ok, false); assert.equal(res.failedCount, 1);
    w(dir, '.tsop/receipts/bad.json', JSON.stringify({ language: 'typescript', subDir: '../outside' }));
    res = verifyAllReceipts(dir, { typecheck: true });
    assert.equal(res.ok, false); assert.equal(res.results[0].status, 'INVALID');
    w(dir, '.tsop/receipts/bad.json', '[1,2]');
    assert.equal(verifyAllReceipts(dir, {}).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V4-04 detectProjectLanguages refuses subDir escape', () => {
  const cage = tmp('v059-04-'); const proj = join(cage, 'proj');
  try {
    w(cage, 'outside/secret.ts', 'export const s = 1;\n'); mkdirSync(proj, { recursive: true });
    assert.throws(() => defaultRegistry.detectProjectLanguages(proj, { subDir: '../outside' }), /escapes the project root/);
    w(proj, 'sub/a.ts', 'export const a = 1;\n');
    assert.equal(defaultRegistry.detectProjectLanguages(proj, { subDir: 'sub' }).languages[0].language, 'typescript');
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V4-05 protectedPaths match case-insensitively (Windows/macOS dest paths)', () => {
  const dir = tmp('v059-05-');
  try {
    w(dir, '.tsoprc.json', JSON.stringify({ protectedPaths: ['src/auth/**'] }));
    w(dir, 'src/auth/login.ts', 'export const origAuth = 1;\n'); w(dir, 'src/hack.ts', 'export const injected = 999;\n');
    let tx; try { tx = executeTransactionOnDisk(dir, '@move src/hack.ts injected -> SRC/AUTH/login.ts', { useCache: false }); } catch { tx = { ok: false }; } // V7-11: case-collision now rejected up front
    assert.equal(tx.ok, false);
    assert.match(r(dir, 'src/auth/login.ts'), /origAuth/);
    const p = evaluatePolicy({ protectedPaths: ['src/auth/**'] }, { diff: '' }, ['Src/Auth/x.ts']);
    assert.equal(p.ok, false);
    assert.equal(evaluatePolicy({ protectedPaths: ['src/auth/**'] }, { diff: '' }, ['src/other/x.ts']).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V4-06 MCP tsop_signature rejects DSL injection through file/funcName', () => {
  const dir = tmp('v059-06-');
  try {
    const src = 'export function victim(a: number, b: number) { return a - b; }\nexport function safe(a: number, b: number) { return a + b; }\nexport const x = victim(1, 2);\n';
    w(dir, 'a.ts', src);
    mcp([init, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'add', file: 'a.ts victim (injected: number = 0) call:99 /*', funcName: 'safe', paramDecl: 'z: number', callArg: '*/' } } }]);
    assert.equal(r(dir, 'a.ts'), src);
    w(dir, 'b.ts', 'export function victim(a: number, b: number) { return a - b; }\nexport function safe(a: number, b: number) { return a + b; }\n');
    mcp([init, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'reorder', file: 'b.ts victim', funcName: 'b,', paramOrder: 'a' } } }]);
    assert.match(r(dir, 'b.ts'), /victim\(a: number, b: number\)/);
    const ok = mcp([init, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, action: 'reorder', file: 'b.ts', funcName: 'safe', paramOrder: 'b, a' } } }]);
    assert.match(r(dir, 'b.ts'), /safe\(b: number, a: number\)/, ok.stdout.slice(0, 300));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V4-07 receipt paths outside the project are refused (MCP read, daemon write); CLI/in-project still work', async () => {
  const cage = tmp('v059-07-'); const proj = join(cage, 'proj');
  try {
    w(cage, 'outside.json', JSON.stringify({ secret: true })); w(proj, 'a.ts', 'export const x = 1;\n');
    const rm = mcp([init, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_verify', arguments: { projectDir: proj, mode: 'verify', receiptPath: join(cage, 'outside.json') } } }]);
    assert.doesNotMatch(rm.stdout, /TAMPERED/); assert.match(rm.stdout, /escapes the project root/);
    const tx = executeTransactionOnDisk(proj, '@rename a.ts x -> y', { useCache: false });
    const ep = `\\\\.\\pipe\\tsop-v059-07-${Date.now()}`;
    const d = await startDaemonServer({ rootDir: proj, endpoint: ep, idleMs: 60000 });
    try {
      const res = await callDaemon(ep, 'receipt', { txId: tx.txId, writeFile: true, outPath: join(cage, 'escaped-receipt.json'), allowExternalPaths: true });
      assert.equal(res.ok, false);
      assert.equal(existsSync(join(cage, 'escaped-receipt.json')), false);
      const inside = await callDaemon(ep, 'receipt', { txId: tx.txId, writeFile: true, outPath: join(proj, 'ok-receipt.json') });
      assert.equal(inside.ok, true); assert.ok(existsSync(join(proj, 'ok-receipt.json')));
    } finally { await d.close(); }
    const cli = spawnSync(process.execPath, [CLI, 'receipt', proj, '--tx', tx.txId, '--out', join(cage, 'cli-out.json')], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr); assert.ok(existsSync(join(cage, 'cli-out.json')));
  } finally { rmSync(cage, { recursive: true, force: true }); }
});
t('V4-08 trust store is authoritative; unverifiable signatures are never VERIFIED', () => {
  const dir = tmp('v059-08-'); const adminDir = tmp('v059-08a-'); const dir2 = tmp('v059-08b-');
  try {
    w(dir, 'a.ts', 'export const x = 1;\n');
    generateSigningKeyPair(dir, { writeFiles: true, registerTrust: false });
    const admin = generateSigningKeyPair(adminDir, { writeFiles: false });
    w(dir, '.tsop/trusted-keys.json', JSON.stringify({ schema: 'op-trust-store/v1', keys: [{ keyId: admin.keyId, alg: 'Ed25519', owner: 'admin', role: 'admin', status: 'active', publicKeyPem: admin.publicKeyPem }] }));
    const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { useCache: false });
    const signed = generateReceipt(dir, { txId: tx.txId, sign: true });
    const v = verifyReceipt(dir, { receiptObj: signed.receipt, requireSignature: true });
    assert.equal(v.ok, false); assert.equal(v.signatureStatus, 'UNTRUSTED');
    const v2 = verifyReceipt(dir, { receiptObj: signed.receipt });
    assert.equal(v2.ok, false);
    // no trust store: the local key still verifies a legitimately signed receipt
    const dir3 = tmp('v059-08c-');
    try {
      w(dir3, 'a.ts', 'export const x = 1;\n');
      generateSigningKeyPair(dir3, { writeFiles: true, registerTrust: false });
      const tx3 = executeTransactionOnDisk(dir3, '@rename a.ts x -> y', { useCache: false });
      const s3 = generateReceipt(dir3, { txId: tx3.txId, sign: true });
      const v3 = verifyReceipt(dir3, { receiptObj: s3.receipt, requireSignature: true });
      assert.equal(v3.ok, true); assert.equal(v3.signatureStatus, 'VALID');
    } finally { rmSync(dir3, { recursive: true, force: true }); }
    w(dir2, 'a.ts', 'export const x = 1;\n');
    const tx2 = executeTransactionOnDisk(dir2, '@rename a.ts x -> y', { useCache: false });
    const rec2 = generateReceipt(dir2, { txId: tx2.txId }).receipt;
    const forged = { ...rec2, signature: { alg: 'Ed25519', keyId: 'deadbeef01234567', sig: 'AAAA'.repeat(22) } };
    const vf = verifyReceipt(dir2, { receiptObj: forged });
    assert.equal(vf.ok, false); assert.notEqual(vf.status, 'VERIFIED');
    assert.equal(verifyReceipt(dir2, { receiptObj: rec2 }).status, 'VERIFIED');
  } finally { for (const d of [dir, adminDir, dir2]) rmSync(d, { recursive: true, force: true }); }
});
t('V4-09 revokeTrustedKey rejects empty/short/ambiguous ids; malformed .tsoprc.json fails closed', () => {
  const dir = tmp('v059-09-');
  try {
    const k1 = generateSigningKeyPair(dir, { writeFiles: true, owner: 'alice', registerTrust: true });
    assert.equal(revokeTrustedKey(dir, '', 'x').ok, false);
    assert.equal(revokeTrustedKey(dir, k1.keyId.slice(0, 3), 'x').ok, false);
    assert.equal(revokeTrustedKey(dir, k1.keyId.slice(0, 12), 'real').ok, true);
    w(dir, '.tsoprc.json', '{ "protectedPaths": ["src/**"], }');
    assert.throws(() => loadPolicy(dir), /malformed/);
    w(dir, '.tsoprc.json', '[]');
    assert.throws(() => loadPolicy(dir), /JSON object/);
    w(dir, '.tsoprc.json', '{"protectedPaths":["src/**"]}');
    assert.deepEqual(loadPolicy(dir).protectedPaths, ['src/**']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V4-10 policy catches @ts-expect-error and nested any; ignores clean lines', () => {
  const pol = { forbidTsIgnore: true, forbidExplicitAny: true };
  const bad = ['+// @ts-expect-error x', '+export type M = Record<string, any>;', '+export type P = Promise<string | any>;', '+let a: any[] = [];', '+const b = <any>x;', '+type C = Array<any>;'];
  for (const line of bad) assert.equal(evaluatePolicy(pol, { diff: line }, ['a.ts']).ok, false, line);
  for (const line of ['+const company = "anything";', '+export type M = Record<string, number>;', '+// many things', '+const x = anyValue + 1;']) {
    assert.equal(evaluatePolicy(pol, { diff: line }, ['a.ts']).ok, true, line);
  }
});

// ---------- TS-Op semantic guards ----------
t('V4-11 @addparam with a call arg is refused when the body reads `arguments`; call:_ still works', () => {
  const files = { 'a.ts': 'export function countArgs(a: number): number { return arguments.length + a; }\n', 'main.ts': "import { countArgs } from './a';\nexport function run() { return countArgs(10); }\n" };
  rejects(() => applyTsOpsInMemory(files, '@addparam a.ts countArgs (flag: boolean = false) call:false'), /arguments/);
  const ok = applyTsOpsInMemory(files, '@addparam a.ts countArgs (flag: boolean = false)').afterFiles;
  assert.equal(runTs(ok), '11');
});
t('V4-12 @move refuses to rebind a global the destination shadows; plain moves still work', () => {
  const files = {
    'a.ts': 'export function toNum(x: string): number { return Number(x); }\n',
    'b.ts': 'function Number(x: string): number { return x.length * 1000; }\nexport function keep() { return Number("hi"); }\n',
    'main.ts': "import { toNum } from './a';\nexport function run() { return toNum('42'); }\n",
  };
  rejects(() => applyTsOpsInMemory(files, '@move a.ts toNum -> b.ts'), /already declares "Number"/);
  const okFiles = { ...files, 'b.ts': 'export function keep() { return 1; }\n' };
  assert.equal(runTs(applyTsOpsInMemory(okFiles, '@move a.ts toNum -> b.ts').afterFiles), '42');
  // locals of the moved code that happen to share a destination name are not free references
  const loc = { 'a.ts': 'export function f(n: number) { const total = n + 1; return total; }\n', 'b.ts': 'export const total = 5;\n', 'main.ts': "import { f } from './a';\nexport function run() { return f(1); }\n" };
  assert.equal(runTs(applyTsOpsInMemory(loc, '@move a.ts f -> b.ts').afterFiles), '2');
});
t('V4-13 @move refuses a module-load-time circular import', () => {
  const files = {
    'a.ts': 'const FACTOR = 10;\nexport function mul(x: number) { return x * FACTOR; }\nexport const INITIAL = mul(5);\n',
    'main.ts': "import { INITIAL, mul } from './a';\nexport function run() { return [INITIAL, mul(2)]; }\n",
  };
  rejects(() => applyTsOpsInMemory(files, '@move a.ts mul -> b.ts'), /circular import/);
  // cycle that is only touched lazily (inside functions) is allowed and keeps behaviour
  const lazy = {
    'a.ts': 'const FACTOR = 10;\nexport function mul(x: number) { return x * FACTOR; }\nexport function twice(x: number) { return mul(mul(x)); }\n',
    'main.ts': "import { twice } from './a';\nexport function run() { return twice(2); }\n",
  };
  assert.equal(runTs(applyTsOpsInMemory(lazy, '@move a.ts mul -> b.ts').afterFiles), '200');
});
t('V4-14 @rename static member to name/call/bind/length is refused; instance members and other names fine', () => {
  const src = 'export class Foo { static make() { return 42; } run() { return 1; } }\nexport function run() { return Foo.make(); }\n';
  for (const n of ['name', 'call', 'bind', 'apply', 'length', 'prototype']) rejects(() => applyTsOpsInMemory({ 'a.ts': src }, `@rename a.ts Foo.make -> ${n}`), /shadow Function\.prototype/);
  assert.equal(runTs({ 'a.ts': applyTsOpsInMemory({ 'a.ts': src }, '@rename a.ts Foo.make -> build').afterFiles['a.ts'] }, 'a.ts'), '42');
  assert.ok(applyTsOpsInMemory({ 'a.ts': src }, '@rename a.ts Foo.run -> name').afterFiles['a.ts'].includes('name()'));
});
t('V4-15 @reorderparam treats parenthesized ++/-- as a write', () => {
  for (const mut of ['(x)++', '++(x)', '((x))--', '(x as number)++']) {
    const src = `function f(a: number, b: number) { return a * 10 + b; }\nexport function run() {\n  let x = 1;\n  function bump() { ${mut}; return 5; }\n  return f(x, bump());\n}\n`;
    rejects(() => applyTsOpsInMemory({ 'main.ts': src }, '@reorderparam main.ts f b, a'), /evaluation order/);
  }
  const safe = 'function f(a: number, b: number) { return a * 10 + b; }\nexport function run() { const x = 1; return f(x, 5); }\n';
  assert.equal(runTs({ 'main.ts': applyTsOpsInMemory({ 'main.ts': safe }, '@reorderparam main.ts f b, a').afterFiles['main.ts'] }), '15');
});
t('V4-16 @move keeps the moved symbol visible through an `export *` barrel that already exports from the destination', () => {
  const files = {
    'a.ts': 'export function movedFn() { return 1; }\nexport function stayFn() { return 2; }\n',
    'b.ts': 'export function otherFn() { return 3; }\n',
    'index.ts': "export * from './a';\nexport { otherFn } from './b';\n",
  };
  const out = applyTsOpsInMemory(files, '@move a.ts movedFn -> b.ts').afterFiles;
  assert.match(out['index.ts'], /movedFn/);
  assert.match(out['index.ts'], /export \* from '\.\/a'/);
});
t('V4-17 @rename follows `import {x}; export {x}` barrels; @move refuses default exports', () => {
  const files1 = {
    'a.ts': 'export function foo() { return 1; }\n',
    'b.ts': "import { foo } from './a';\nexport { foo };\n",
    'c.ts': "import { foo } from './b';\nexport function run() { return foo(); }\n",
  };
  const o = applyTsOpsInMemory(files1, '@rename a.ts foo -> bar').afterFiles;
  assert.match(o['c.ts'], /import \{ bar \} from '\.\/b'/);
  assert.match(o['b.ts'], /export \{ bar \}/);
  const files2 = { 'a.ts': 'export default function calc(x: number) { return x + 1; }\n', 'main.ts': "import calc from './a';\nexport function run() { return calc(10); }\n" };
  rejects(() => applyTsOpsInMemory(files2, '@move a.ts calc -> b.ts'), /default export/);
  // aliased re-export keeps its public name
  const f3 = { 'a.ts': 'export function foo(){return 1}\nexport { foo as baz };\n', 'm.ts': "import {baz} from './a';\nexport const r = baz();\n" };
  const o3 = applyTsOpsInMemory(f3, '@rename a.ts foo -> bar').afterFiles;
  assert.match(o3['a.ts'], /export \{ bar as baz \}/); assert.match(o3['m.ts'], /import \{baz\}/);
});
t('V4-18 @addparam on overloads yields optional signature params; @replace keeps get/set pairs consistent', () => {
  const dir = tmp('v059-18-');
  try {
    w(dir, 'a.ts', 'export function fmt(x: number): string;\nexport function fmt(x: string): string;\nexport function fmt(x: number | string): string { return String(x); }\n');
    const tx1 = executeTransactionOnDisk(dir, '@addparam a.ts fmt (upper: boolean = false) call:true', { useCache: false });
    assert.equal(tx1.ok, true, JSON.stringify(tx1.newTypeErrors));
    assert.match(r(dir, 'a.ts'), /fmt\(x: number, upper\?: boolean\): string;/);
    assert.match(r(dir, 'a.ts'), /fmt\(x: number \| string, upper: boolean = false\)/);
    w(dir, 'b.ts', 'export class Box { _v = 1; get val() { return this._v; } set val(n: number) { this._v = n; } }\n');
    const tx2 = executeTransactionOnDisk(dir, '@replace b.ts Box.val\n<<<\n  get val() { return this._v * 2; }\n  set val(n: number) { this._v = n * 2; }\n>>>', { useCache: false });
    assert.equal(tx2.ok, true, JSON.stringify(tx2.newTypeErrors));
    assert.equal((r(dir, 'b.ts').match(/set val/g) || []).length, 1);
    rejects(() => executeTransactionOnDisk(dir, '@replace b.ts Box.val\n<<<\n  get val() { return 7; }\n>>>', { useCache: false }), /setter/);
    assert.match(r(dir, 'b.ts'), /set val/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- daemon / audit / CLI ----------
t('V4-28a callDaemon fails fast when the server closes without a newline', async () => {
  const ep = `\\\\.\\pipe\\tsop-v059-28-${Date.now()}`;
  const srv = net.createServer((sock) => { sock.on('data', () => { sock.write('{"partial":true'); sock.end(); }); });
  await new Promise((res) => srv.listen(ep, res));
  const t0 = Date.now();
  try {
    await assert.rejects(() => callDaemon(ep, 'ping', {}, 5000), /closed the connection/);
    assert.ok(Date.now() - t0 < 3000);
  } finally { srv.close(); }
  // a complete JSON reply without trailing newline is still accepted
  const ep2 = `\\\\.\\pipe\\tsop-v059-28b-${Date.now()}`;
  const srv2 = net.createServer((sock) => { sock.on('data', (b) => { const id = JSON.parse(String(b).trim()).id; sock.end(JSON.stringify({ id, result: { ok: true } })); }); });
  await new Promise((res) => srv2.listen(ep2, res));
  try { assert.deepEqual(await callDaemon(ep2, 'ping', {}, 5000), { ok: true }); } finally { srv2.close(); }
});
t('V4-28b auditGitPr accepts a subDir with trailing slash', () => {
  const dir = tmp('v059-28c-');
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    for (const a of [['init'], ['config', 'user.email', 't@t.com'], ['config', 'user.name', 't']]) spawnSync('git', a, { cwd: dir });
    w(dir, 'src/a.ts', 'export const x = 1;\n');
    spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });
    const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { subDir: 'src/', useCache: false });
    generateReceipt(dir, { txId: tx.txId, writeFile: true });
    const aud = auditGitPr(dir, { minCoverage: 100 });
    assert.equal(aud.ok, true, JSON.stringify(aud.counts));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
t('V4-28c CLI --ops keeps literal \\n inside string literals but still expands separators', () => {
  const dir = tmp('v059-28d-');
  try {
    w(dir, 'join.ts', 'export function joinLines(xs: string[]) { return xs.join(","); }\nexport function other() { return 1; }\n');
    const a = spawnSync(process.execPath, [CLI, 'apply', dir, '--ops', '@addparam join.ts joinLines (sep: string = "\\n")', '--json'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.match(r(dir, 'join.ts'), /sep: string = "\\n"/);
    const b = spawnSync(process.execPath, [CLI, 'apply', dir, '--ops', '@rename join.ts other -> another\\n@rename join.ts joinLines -> joinAll', '--json'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.match(r(dir, 'join.ts'), /another/); assert.match(r(dir, 'join.ts'), /joinAll/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, fn] of pending) {
  try { await fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, '\n  ', String(e.stack || e.message).slice(0, 900)); }
}
console.log(`\n${fail === 0 ? 'ALL' : pass + '/' + (pass + fail)} ${fail === 0 ? pass + ' PASSED' : 'PASSED'}`);
process.exit(fail ? 1 : 0);
