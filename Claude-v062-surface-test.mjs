// Claude-v062-surface-test.mjs — regression tests for V7-03..07, V7-38..41 (audit / polyglot / MCP / daemon / CLI)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';
import { defaultRegistry, auditGitPr } from './Gemini-op-protocol.mjs';
import { executeTransactionOnDisk, generateReceipt, verifyAllReceipts } from './Gemini-tsop-engine.mjs';
import { executePythonTransactionOnDisk } from './Gemini-pyop-adapter.mjs';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MCP = join(here, 'Gemini-tsop-mcp.mjs');
const CLI = join(here, 'Gemini-tsop-cli.mjs');
const TS_CFG = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true } });
const mk = (files) => {
  const d = mkdtempSync(join(tmpdir(), 'tsop-v062-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(d, k)), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
};
const git = (d, ...a) => spawnSync('git', a, { cwd: d });
const mcp = (calls) => (spawnSync(process.execPath, [MCP], { input: calls.map((c) => JSON.stringify(c)).join('\n') + '\n', encoding: 'utf8', timeout: 15000 }).stdout || '')
  .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '\n    ', e.message); } };

await t('V7-03 audit typecheck: TYPECHECK_FAILED receipt is NON_COMPLIANT', () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'src/a.ts': 'export function foo(): number { return 1; }\n', 'src/b.ts': 'export const b: number = 2;\n' });
  try {
    git(d, 'init'); git(d, 'config', 'user.email', 't@t.t'); git(d, 'config', 'user.name', 'T'); git(d, 'add', '.'); git(d, 'commit', '-m', 'i');
    const r1 = executeTransactionOnDisk(d, '@rename src/a.ts foo -> bar');
    generateReceipt(d, { txId: r1.txId, writeFile: true });
    git(d, 'add', '.'); git(d, 'commit', '-m', 't');
    writeFileSync(join(d, 'src/b.ts'), 'export const b: number = "x";\n'); git(d, 'add', '.'); git(d, 'commit', '-m', 'b');
    writeFileSync(join(d, 'README.md'), 'x\n'); git(d, 'add', '.'); git(d, 'commit', '-m', 'd');
    const aud = auditGitPr(d, { baseRef: 'HEAD~1', headRef: 'HEAD', typecheck: true });
    assert.equal(aud.ok, false, JSON.stringify(aud).slice(0, 400));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V7-04 polyglot sign with corrupt key: no throw, rolled back', () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'src/a.ts': 'export function foo(): number { return 1; }\n', '.tsop/keys/tsop.key.pem': '-----BEGIN PRIVATE KEY-----\nCORRUPT\n-----END PRIVATE KEY-----\n' });
  try {
    const r = defaultRegistry.applyPolyglot(d, '@rename src/a.ts foo -> bar', { sign: true });
    assert.equal(r.ok, false);
    assert.ok(readFileSync(join(d, 'src/a.ts'), 'utf8').includes('foo'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V7-05/06 interleaved + fenced mixed ops: dry-run ok, receipts verify', () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'src/a.ts': 'export function f1(): number { return 1; }\n', 'py/b.py': 'def g1():\n    return 2\n' });
  try {
    const ops = '```\n@rename src/a.ts f1 -> f2\n@rename py/b.py g1 -> g2\n@rename src/a.ts f2 -> f3\n```';
    assert.equal(defaultRegistry.applyPolyglot(d, ops, { dryRun: true }).ok, true);
    const real = defaultRegistry.applyPolyglot(d, ops, { writeReceipt: true });
    assert.equal(real.ok, true, JSON.stringify(real).slice(0, 300));
    assert.ok(readFileSync(join(d, 'src/a.ts'), 'utf8').includes('f3'));
    assert.equal(verifyAllReceipts(d).ok, true);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V7-07 py/rs honor .tsoprc.json strictCheck:false', () => {
  const d = mk({ '.tsoprc.json': JSON.stringify({ strictCheck: false }), 'a.py': 'def f(a=1):\n    return a\n', 'main.rs': 'pub fn f(x: i32) -> i32 { x }\nfn main() { println!("{}", f(1)); }\n' });
  try {
    assert.equal(executePythonTransactionOnDisk(d, '@addparam a.py f (b: int) call:2', { dryRun: true }).ok, true);
    const rs = executeRustTransactionOnDisk(d, '@addparam main.rs f (y: i32) call:"bad"', { dryRun: true });
    assert.equal(rs.ok, true);
    // explicit strictCheck:true still wins
    assert.equal(executeRustTransactionOnDisk(d, '@addparam main.rs f (y: i32) call:"bad"', { dryRun: true, strictCheck: true }).ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V7-38 MCP tsop_signature accepts regex / nested template defaults', () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'src/a.ts': 'function id(s: string) { return s; }\nexport function f(x: number): number { return x; }\n' });
  try {
    const decls = ['re: RegExp = / call:1/', 'cb: () => RegExp = () => { return /[)]/; }', 's: string = `a ${id(`)`)}`'];
    const res = mcp(decls.map((paramDecl, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: d, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl, dryRun: true } } })));
    for (const r of res) { const o = JSON.parse(r.result.content[0].text); assert.equal(o.ok, true, JSON.stringify([o.error, o.message, o.newTypeErrors, o.executedOps])); }
    const bad = mcp([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: d, action: 'add', file: 'src/a.ts', funcName: 'f', paramDecl: 'a: number call:1', dryRun: true } } }]);
    assert.ok(bad[0].result.isError || /call:/.test(JSON.stringify(bad[0])));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V7-39 MCP notifications get no reply', () => {
  const res = mcp([{ jsonrpc: '2.0', method: 'tools/list' }, { jsonrpc: '2.0', method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 9, method: 'tools/list' }]);
  assert.equal(res.length, 1);
  assert.equal(res[0].id, 9);
});

await t('V7-40 daemon undo re-enables subDir watcher', async () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'pkg/a.ts': 'export function f(x: number): number { return x; }\n' });
  const srv = await startDaemonServer({ rootDir: d, idleMs: 60000 });
  try {
    await callDaemon(srv.endpoint, 'apply', { subDir: 'pkg', ops: '@rename a.ts f -> g' });
    await callDaemon(srv.endpoint, 'undo', { subDir: 'pkg' });
    const st = await callDaemon(srv.endpoint, 'status');
    assert.ok(st.cacheStats.entries.find((e) => e.scanRoot.endsWith('pkg'))?.watcherActive);
  } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
});

await t('V7-41 CLI inline trailing comment with quote keeps \\n; op plan --no-strict honored', () => {
  const d = mk({ 'tsconfig.json': TS_CFG, 'src/a.ts': 'export function f1(x: number): number { return x; }\nexport function f2(): number { return 2; }\n', 'src/b.ts': 'import { f1 } from "./a";\nexport const z = f1(1);\n' });
  try {
    const r1 = spawnSync(process.execPath, [CLI, 'apply', d, '--dry-run', '--json', '--ops', "@rename src/a.ts f1 -> g1 // 'note\\n@rename src/a.ts f2 -> g2"], { encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.equal(JSON.parse(r1.stdout).executedOps.length, 2);
    const r2 = spawnSync(process.execPath, [CLI, 'op', 'plan', d, '--no-strict', '--json', '--ops', '@addparam src/a.ts f1 (y: string) call:123'], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
