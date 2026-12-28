// Claude-v063-surface-test.mjs — regression tests for V8-03..06, V8-43..48 (protocol / audit / hook / CLI / daemon)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startDaemonServer, getDaemonStatus, getDaemonEndpoint } from './Gemini-tsop-daemon.mjs';
import { defaultRegistry, auditGitPr, installGitHook, validateReceiptSchema } from './Gemini-op-protocol.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'Gemini-tsop-cli.mjs');
const mk = (files) => {
  const d = mkdtempSync(join(tmpdir(), 'tsop-v063-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(d, k)), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
};
const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', timeout: 20000 });
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '\n    ', e.message); } };

const goodReceipt = () => ({
  schema: 'op-verification-receipt/v1', language: 'typescript', txId: 'tx_1234', timestamp: '2026-01-01T00:00:00Z',
  ops: [], changedFiles: [], beforeHashes: {}, afterHashes: {},
  compilerCheck: { baselineErrors: 0, newTypeErrors: 0, passed: true },
  receiptHash: 'a'.repeat(64),
  signature: { alg: 'Ed25519', keyId: '0123456789abcdef', sig: 'QUJD'.repeat(22) },
});

await t('V8-03 receipt schema rejects array hashes / NaN / negative / non-base64 sig; accepts valid', () => {
  assert.equal(validateReceiptSchema(goodReceipt()).valid, true);
  assert.equal(validateReceiptSchema({ ...goodReceipt(), beforeHashes: [] }).valid, false);
  assert.equal(validateReceiptSchema({ ...goodReceipt(), afterHashes: [] }).valid, false);
  assert.equal(validateReceiptSchema({ ...goodReceipt(), compilerCheck: { baselineErrors: NaN, newTypeErrors: 0, passed: true } }).valid, false);
  assert.equal(validateReceiptSchema({ ...goodReceipt(), compilerCheck: { baselineErrors: 0, newTypeErrors: -5, passed: true } }).valid, false);
  assert.equal(validateReceiptSchema({ ...goodReceipt(), signature: { alg: 'Ed25519', keyId: '0123456789abcdef', sig: '!'.repeat(64) } }).valid, false);
});

await t('V8-04 auditGitPr rejects invalid minCoverage, accepts numeric/numeric-string', () => {
  const d = mk({ 'a.ts': 'export const x = 1;\n' });
  try {
    for (const a of [['init'], ['config', 'user.email', 'a@b.c'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-m', 'i']]) spawnSync('git', a, { cwd: d });
    for (const bad of ['abc', NaN, -1, 101, Infinity]) {
      const r = auditGitPr(d, { minCoverage: bad });
      assert.equal(r.ok, false); assert.equal(r.status, 'INVALID_ARGUMENT');
    }
    assert.notEqual(auditGitPr(d, { minCoverage: 50 }).status, 'INVALID_ARGUMENT');
    assert.notEqual(auditGitPr(d, { minCoverage: '80' }).status, 'INVALID_ARGUMENT');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V8-05 installGitHook works with .git pointer file; normal repo still works', () => {
  const d = mk({});
  try {
    mkdirSync(join(d, 'real', 'hooks'), { recursive: true }); mkdirSync(join(d, 'wt'), { recursive: true });
    writeFileSync(join(d, 'wt', '.git'), `gitdir: ${join(d, 'real').replace(/\\/g, '/')}\n`);
    const r = installGitHook(join(d, 'wt'), { hook: 'pre-commit' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.hookPath.replace(/\\/g, '/').includes('/real/hooks/'));
    mkdirSync(join(d, 'n', '.git', 'hooks'), { recursive: true });
    assert.equal(installGitHook(join(d, 'n'), { hook: 'pre-push' }).ok, true);
    assert.equal(installGitHook(join(d, 'none'), {}).ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V8-06 trailing comment tokens do not decide op language', () => {
  assert.equal(defaultRegistry.inferLanguageFromOps('@organize * // tidy unlike b.py'), null);
  assert.equal(defaultRegistry.inferLanguageFromOps('@rename a.py foo -> bar // note a.ts'), 'python');
  const chunks = defaultRegistry._splitOpsByLanguage('@organize * // clean unlike b.py\n');
  assert.equal(chunks[0].lang, 'typescript');
});

await t("V8-43 CLI: python f'a\\nb' literal stays inside one op", () => {
  const d = mk({ 'a.py': 'def fmt(x): return str(x)\ny = fmt(1)\n' });
  try {
    const r = cli('py', 'plan', d, '--ops', "@addparam a.py fmt (sep: str = f'a\\nb') call:'x'", '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).executedOps.length, 1);
    // plain separator between two ops still splits
    const r2 = cli('py', 'plan', d, '--ops', "@addparam a.py fmt (s: str = 'q') call:'x'\\n@addparam a.py fmt (t: str = 'r') call:'y'", '--json');
    assert.equal(JSON.parse(r2.stdout).executedOps.length, 2, r2.stdout);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t("V8-44 CLI: Rust lifetimes 'a/'b do not swallow \\n separator", () => {
  const d = mk({ 'src/lib.rs': 'pub fn f1(x: i32) -> i32 { x }\npub fn f2(y: i32) -> i32 { y }\n' });
  try {
    const r = cli('rs', 'plan', d, '--ops', "@addparam src/lib.rs f1 (a: &'a str)\\n@addparam src/lib.rs f2 (b: &'b str)", '--no-strict', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).executedOps.length, 2);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V8-45 CLI: py/rs plan honour --no-strict; apply no longer forces strictCheck true over .tsoprc', () => {
  const d = mk({ '.tsoprc.json': JSON.stringify({ strictCheck: false }), 'a.py': 'def f(a, b=1): return a + b\n' });
  try {
    assert.equal(cli('py', 'plan', d, '--ops', '@addparam a.py f (c: int)', '--no-strict', '--json').status, 0);
    assert.equal(cli('py', 'apply', d, '--ops', '@addparam a.py f (c: int)', '--dry-run', '--json').status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V8-46 CLI: `--` ends options and keeps next positional', () => {
  const d = mk({ 'a.ts': 'export const x = 1;\n' });
  try {
    const r = cli('map', '--json', '--', d);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('a.ts'));
    const r2 = cli('map', d, '--json');
    assert.ok(r2.stdout.includes('a.ts'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('V8-47 daemon status is per-subDir (meta of other subDir ignored)', async () => {
  const d = mk({ 'pkg-a/a.ts': 'export const a = 1;\n', 'pkg-b/b.ts': 'export const b = 2;\n' });
  let dA = null;
  try {
    dA = await startDaemonServer({ rootDir: d, subDir: 'pkg-a', idleMs: 60000 });
    const stB = await getDaemonStatus(d, 'pkg-b');
    assert.equal(stB.running, false);
    assert.equal(stB.endpoint, getDaemonEndpoint(d, 'pkg-b'));
    const stA = await getDaemonStatus(d, 'pkg-a');
    assert.equal(stA.running, true);
  } finally { if (dA) await dA.close(); rmSync(d, { recursive: true, force: true }); }
});

await t('V8-48 daemon rejects non-object params; object/missing params still work', async () => {
  const d = mk({ 'a.ts': 'export const a = 1;\n' });
  let dm = null;
  try {
    dm = await startDaemonServer({ rootDir: d, idleMs: 60000 });
    const send = (line) => new Promise((res) => {
      const s = net.createConnection(dm.endpoint); let buf = '';
      s.on('connect', () => s.write(line + '\n'));
      s.on('data', (c) => { buf += c; if (buf.includes('\n')) { s.end(); res(JSON.parse(buf.trim())); } });
      setTimeout(() => { s.destroy(); res(null); }, 4000);
    });
    for (const p of ['"x"', '[1]', '5']) {
      const r = await send(`{"id":1,"method":"ping","params":${p}}`);
      assert.match(r.error, /object/i, JSON.stringify(r));
    }
    assert.ok((await send('{"id":2,"method":"ping"}')).result.pong);
    assert.ok((await send('{"id":3,"method":"ping","params":{}}')).result.pong);
  } finally { if (dm) await dm.close(); rmSync(d, { recursive: true, force: true }); }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
