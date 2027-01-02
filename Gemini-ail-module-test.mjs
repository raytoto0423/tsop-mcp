// Gemini-ail-module-test.mjs — Regression & integration tests for experimental opt-in AIL module (v0.5.34)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sliceFunction,
  applyAilEdits,
  applyAilProgram,
  cleanAilOutput,
  oracleEdits,
  sliceOnDisk,
  applyAilOnDisk,
} from './Gemini-ail-module.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS', name);
}

const SAMPLE = [
  'export interface User { id: number; name: string }',
  '',
  'export function greet(u: User): string {',
  '  if (!u.name) {',
  '    return "anon";',
  '  }',
  '  return "hi " + u.name;',
  '}',
  '',
  'export function double(n: number): number {',
  '  return n * 2;',
  '}',
  '',
].join('\n');

test('1. sliceFunction with R4 refs and line numbers', () => {
  const s = sliceFunction('a.ts', SAMPLE, 'greet', { refs: 'R4', instr: 'greet user' });
  assert.equal(s.mode, 'slice');
  assert.equal(s.lines.length, 6);
  assert.match(s.prompt, /interface User/);
  assert.match(s.prompt, /1\|export function greet/);
});

test('2. applyAilEdits replaces lines and passes syntax/semantic checks', () => {
  const s = sliceFunction('a.ts', SAMPLE, 'greet');
  const r = applyAilEdits(s, '@3\n    return "guest";\n');
  assert.equal(r.ok, true, r.error);
  assert.match(r.text, /return "guest";/);
  assert.match(r.text, /export function double/);
});

test('3. cleanAilOutput strips closing XML tags, delete trailing junk word, and self-correction', () => {
  assert.equal(cleanAilOutput('@2-4\ngit'), '@2-4');
  assert.equal(cleanAilOutput('@3\n  return 1;\n</reasoning_effort>'), '@3\n  return 1;');
  assert.equal(cleanAilOutput('@2\n  bad\nActually, let me redo:\n@3\n  good'), '@3\n  good');
});

test('4. applyAilEdits rejects syntax and semantic regressions', () => {
  const s = sliceFunction('a.ts', SAMPLE, 'greet');
  const badSyn = applyAilEdits(s, '@5\n  return ((;\n');
  assert.equal(badSyn.ok, false);
  assert.match(badSyn.error, /^SYNTAX/);

  const unused = applyAilEdits(s, '@1+\n  const unusedVar = 42;\n');
  assert.equal(unused.ok, false);
  assert.match(unused.error, /^SEMANTIC/);

  const allowedUnused = applyAilEdits(s, '@1+\n  const unusedVar = 42;\n', { allowUnusedLocals: true });
  assert.equal(allowedUnused.ok, true, allowedUnused.error);
});

test('5. applyAilProgram handles @+after top-level insertion and --- @fn combined edits', () => {
  const patch = [
    '@+after greet',
    'export function triple(n: number): number {',
    '  return n * 3;',
    '}',
    '--- @double',
    '@2',
    '  return n + n;',
  ].join('\n');
  const r = applyAilProgram('a.ts', SAMPLE, patch);
  assert.equal(r.ok, true, r.error);
  assert.match(r.text, /export function triple/);
  assert.match(r.text, /return n \+ n;/);
});

test('6. oracleEdits round-trips cleanly', () => {
  const a = ['function f(x: number) {', '  const a = x + 1;', '  return a;', '}'];
  const b = ['function f(x: number) {', '  if (x < 0) return 0;', '  const a = x + 2;', '  return a;', '}'];
  const diff = oracleEdits(a, b);
  const src = a.join('\n') + '\n';
  const snap = sliceFunction('f.ts', src, 'f');
  const r = applyAilEdits(snap, diff);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, b.join('\n') + '\n');
});

test('7. sliceOnDisk and applyAilOnDisk enforce path traversal, dryRun, stale sourceHash, and disk write', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tsop-ail-test-'));
  try {
    const fp = path.join(tmp, 'calc.ts');
    fs.writeFileSync(fp, SAMPLE, 'utf8');

    assert.throws(() => sliceOnDisk(tmp, '../outside.ts', 'greet'), /Path escapes projectDir/);

    const sl = sliceOnDisk(tmp, 'calc.ts', 'greet', { refs: 'R1' });
    assert.equal(sl.ok, true);
    assert.ok(sl.sourceHash.length === 16);

    const dry = applyAilOnDisk(tmp, 'calc.ts', '@3\n    return "nobody";\n', {
      targetFn: 'greet',
      sourceHash: sl.sourceHash,
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.applied, false);
    assert.match(dry.diff, /return "nobody";/);
    assert.equal(fs.readFileSync(fp, 'utf8'), SAMPLE);

    const stale = applyAilOnDisk(tmp, 'calc.ts', '@3\n    return "x";\n', {
      targetFn: 'greet',
      sourceHash: '0000000000000000',
    });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /^STALE_SOURCE/);

    const real = applyAilOnDisk(tmp, 'calc.ts', '@3\n    return "nobody";\n', {
      targetFn: 'greet',
      sourceHash: sl.sourceHash,
    });
    assert.equal(real.ok, true, real.error);
    assert.equal(real.applied, true);
    assert.match(fs.readFileSync(fp, 'utf8'), /return "nobody";/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 8. MCP integration test: default hides AIL (16 tools); TSOP_EXPERIMENTAL_AIL=1 exposes 18 tools and runs end-to-end
async function runMcpTest() {
  const runRpc = (envExtra, reqs) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [path.join(__dirname, 'Gemini-tsop-mcp.mjs')], {
        env: { ...process.env, ...envExtra },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', reject);
      p.on('close', () => {
        try {
          const msgs = out
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l));
          resolve({ msgs, err });
        } catch (e) {
          reject(new Error(`Parse failed: ${e.message}\nSTDOUT:${out}\nSTDERR:${err}`));
        }
      });
      for (const r of reqs) p.stdin.write(JSON.stringify(r) + '\n');
      p.stdin.end();
    });

  // Default: 16 tools, AIL tool call rejected as unknown (-32602)
  const def = await runRpc({ TSOP_EXPERIMENTAL_AIL: '' }, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tsop_ail_slice', arguments: {} } },
  ]);
  const defTools = def.msgs.find((m) => m.id === 1).result.tools;
  assert.equal(defTools.length, 16, `default must keep 16 tools, got ${defTools.length}`);
  assert.equal(def.msgs.find((m) => m.id === 2).error?.code, -32602);
  passed++;
  console.log('PASS 8. MCP default preserves 16-tool baseline and rejects AIL tools');

  // Opt-in: 18 tools, tsop_ail_slice + tsop_ail_apply dryRun/apply work end to end
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tsop-ail-mcp-'));
  try {
    fs.writeFileSync(path.join(tmp, 'demo.ts'), SAMPLE, 'utf8');
    const opt = await runRpc({ TSOP_EXPERIMENTAL_AIL: '1' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'tsop_ail_slice', arguments: { projectDir: tmp, file: 'demo.ts', targetFn: 'double', refs: 'R1' } },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'tsop_ail_apply',
          arguments: {
            projectDir: tmp,
            file: 'demo.ts',
            targetFn: 'double',
            patch: '@2\n  return n * 4;\n',
            detail: 'summary',
          },
        },
      },
    ]);
    const optTools = opt.msgs.find((m) => m.id === 1).result.tools;
    assert.equal(optTools.length, 18, `opt-in must expose 18 tools, got ${optTools.length}`);
    const sliceRes = JSON.parse(opt.msgs.find((m) => m.id === 2).result.content[0].text);
    assert.equal(sliceRes.ok, true);
    assert.match(sliceRes.slicePrompt, /return n \* 2;/);
    const applyRes = JSON.parse(opt.msgs.find((m) => m.id === 3).result.content[0].text);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.applied, true);
    assert.equal(applyRes.diff, undefined, 'detail:summary must omit diff on applied edit');
    assert.match(fs.readFileSync(path.join(tmp, 'demo.ts'), 'utf8'), /return n \* 4;/);
    passed++;
    console.log('PASS 9. MCP opt-in (TSOP_EXPERIMENTAL_AIL=1) exposes 18 tools and executes slice+apply');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await runMcpTest();
console.log(`ALL AIL MODULE TESTS PASSED (${passed}/${passed})`);
