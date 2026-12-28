// Claude-v060-surface-test.mjs — regression tests for V5-32..35 (daemon / MCP / CLI / polyglot dispatch)
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';
import { defaultRegistry } from './Gemini-op-protocol.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MCP = join(here, 'Gemini-tsop-mcp.mjs');
const CLI = join(here, 'Gemini-tsop-cli.mjs');
const mk = (files) => {
  const d = mkdtempSync(join(tmpdir(), 'tsop-v060-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(d, k)), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
};
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '\n    ', e.message); } };

await t('daemon: half-closed request without newline is answered', async () => {
  const d = mk({ 'a.ts': 'export const a = 1;\n' });
  const srv = await startDaemonServer({ rootDir: d, idleMs: 60000 });
  try {
    const data = await new Promise((res) => {
      const s = net.createConnection(srv.endpoint); let out = '';
      const tm = setTimeout(() => { s.destroy(); res(out); }, 2000);
      s.on('connect', () => s.end(JSON.stringify({ id: 'x', method: 'ping', params: {} })));
      s.on('data', (c) => { out += c; });
      s.on('close', () => { clearTimeout(tm); res(out); });
      s.on('error', () => {});
    });
    assert.ok(data.includes('pong'), data);
  } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
});

await t('daemon: watcherActive truthful and restored after undo', async () => {
  const d = mk({ 'a.ts': 'export function foo() { return 1; }\n' });
  const srv = await startDaemonServer({ rootDir: d, idleMs: 60000 });
  try {
    await callDaemon(srv.endpoint, 'apply', { ops: '@rename a.ts foo -> bar' });
    await callDaemon(srv.endpoint, 'undo', {});
    const st = await callDaemon(srv.endpoint, 'status', {});
    const live = st.cacheStats.entries.some((e) => e.watcherActive);
    assert.equal(st.watcherActive, live);
    assert.equal(live, true);
  } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
});

await t('daemon: 40 concurrent clients all succeed', async () => {
  const d = mk({ 'a.ts': 'export const a = 1;\n' });
  const srv = await startDaemonServer({ rootDir: d, idleMs: 60000 });
  try {
    const rs = await Promise.allSettled(Array.from({ length: 40 }, () => callDaemon(srv.endpoint, 'ping', {})));
    assert.equal(rs.filter((r) => r.status === 'rejected').length, 0);
  } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
});

const mcpCall = async (dir, args) => {
  const child = spawn(process.execPath, [MCP], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const done = new Promise((r) => child.once('exit', r));
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tsop_signature', arguments: { projectDir: dir, ...args } } }) + '\n');
  await done;
  return JSON.parse(JSON.parse(out.trim().split('\n')[0]).result.content[0].text);
};

await t('mcp: string default containing "call:" is accepted', async () => {
  const d = mk({ 'a.ts': 'export function log(msg: string) { return msg; }\nexport const x = log("hi");\n' });
  try {
    const r = await mcpCall(d, { action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 'tag: string = "a call:b"', callArg: '"ok"' });
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('mcp: real "call:" inside paramDecl is still rejected', async () => {
  const d = mk({ 'a.ts': 'export function log(msg: string) { return msg; }\n' });
  try {
    const r = await mcpCall(d, { action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 'tag: string call:1', callArg: '"ok"' });
    assert.equal(r.ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('mcp: regex literal /)/ passes the balance guard (not "unbalanced")', async () => {
  const d = mk({ 'a.ts': 'export function log(msg: string) { return msg; }\n' });
  try {
    const r = await mcpCall(d, { action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 're: RegExp = /)/', callArg: '/x/' });
    assert.ok(!/unbalanced/.test(r.error || ''), r.error);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('mcp: unbalanced paramDecl still rejected', async () => {
  const d = mk({ 'a.ts': 'export function log(msg: string) { return msg; }\n' });
  try {
    const r = await mcpCall(d, { action: 'add', file: 'a.ts', funcName: 'log', paramDecl: 'x: string = ")', callArg: '1' });
    assert.equal(r.ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('polyglot: "@organize *" with language=auto resolves to TypeScript', async () => {
  const d = mk({ 'a.ts': 'import { unused } from "./b";\nexport const x = 1;\n', 'b.ts': 'export const unused = 1;\n' });
  try {
    const r = defaultRegistry.applyPolyglot(d, '@organize *', { language: 'auto' });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.ok(!readFileSync(join(d, 'a.ts'), 'utf8').includes('unused'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('polyglot: mixed TS+Py ops apply in one call', async () => {
  const d = mk({ 'a.ts': 'export function log() { return 1; }\n', 'm.py': 'def bar():\n    return 2\n' });
  try {
    const r = defaultRegistry.applyPolyglot(d, '@rename a.ts log -> log2\n@rename m.py bar -> bar2', { language: 'auto' });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400));
    assert.ok(readFileSync(join(d, 'a.ts'), 'utf8').includes('log2'));
    assert.ok(readFileSync(join(d, 'm.py'), 'utf8').includes('bar2'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('polyglot: mixed ops roll back earlier group when a later one fails', async () => {
  const d = mk({ 'a.ts': 'export function log() { return 1; }\n', 'm.py': 'def bar():\n    return 2\n' });
  try {
    const r = defaultRegistry.applyPolyglot(d, '@rename a.ts log -> log2\n@rename m.py nosuch -> bar2', { language: 'auto' });
    assert.equal(r.ok, false);
    assert.ok(readFileSync(join(d, 'a.ts'), 'utf8').includes('function log()'), 'TS group must be rolled back');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000 });

await t('cli: --ops=value form works', () => {
  const d = mk({ 'a.ts': 'export function foo() { return 1; }\n' });
  try {
    const r = cli(['apply', d, '--ops=@rename a.ts foo -> foo2', '--json']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(readFileSync(join(d, 'a.ts'), 'utf8').includes('foo2'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('cli: apostrophes in comment lines do not swallow ops', () => {
  const d = mk({ 'a.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n' });
  try {
    const r = cli(['apply', d, '--ops', "// don't touch\\n@rename a.ts foo -> foo2\\n// can't fail\\n@rename a.ts bar -> bar2", '--json']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const s = readFileSync(join(d, 'a.ts'), 'utf8');
    assert.ok(s.includes('foo2') && s.includes('bar2'), s);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('cli: "\\n" inside a quoted default is still preserved', () => {
  const d = mk({ 'a.ts': 'export function j(a: string) { return a; }\nexport const x = j("q");\n' });
  try {
    const r = cli(['apply', d, '--ops', '@addparam a.ts j (sep: string = "\\n") call:"\\n"', '--json']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(readFileSync(join(d, 'a.ts'), 'utf8').includes('"\\n"'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
