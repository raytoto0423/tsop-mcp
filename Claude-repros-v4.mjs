// Claude-repros-v4.mjs — V4-01..28 reproducers (from Gemini); MISS = fixed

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
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import vm from 'node:vm';

import {
  ts,
  applyTsOpsInMemory,
  executeTransactionOnDisk,
  evaluatePolicy,
  loadPolicy,
  generateSigningKeyPair,
  revokeTrustedKey,
  generateReceipt,
  verifyReceipt,
  verifyAllReceipts,
  computeReceiptHash,
} from './Gemini-tsop-engine.mjs';
import { defaultRegistry, auditGitPr } from './Gemini-op-protocol.mjs';
import { executePythonTransactionOnDisk, detectPythonBinary } from './Gemini-pyop-adapter.mjs';
import {
  executeRustTransactionOnDisk,
  tokenizeRust,
  extractRustSymbols,
} from './Gemini-rsop-adapter.mjs';
import { startDaemonServer, callDaemon } from './Gemini-tsop-daemon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = join(__dirname, 'Gemini-tsop-mcp.mjs');
const CLI_SCRIPT = join(__dirname, 'Gemini-tsop-cli.mjs');
const PY_BIN = detectPythonBinary();

function runTsVm(files, entry = 'main.ts') {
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
      { Math, JSON, Array, Object, Number, String, Error, Boolean, isNaN, parseInt, console }
    );
    fn(mod.exports, (s) => load(s), mod);
    return mod.exports;
  };
  return JSON.stringify(load(entry).run());
}

function runPy(dir, code) {
  const r = spawnSync(PY_BIN, ['-B', '-c', code], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function runMcpSync(requests) {
  const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
  return spawnSync(process.execPath, [MCP_SCRIPT], { input, encoding: 'utf8', timeout: 10000 });
}

const CASES = [
  // ======================== SECURITY, CONTAINMENT, POLICY & TRUST ========================
  {
    id: 'V4-01',
    severity: 'CRITICAL',
    area: 'receipt-security',
    title: '`verifyReceipt` allows path traversal in `receipt.changedFiles` (`../outside.ts`) outside `projectDir`',
    location: 'Gemini-tsop-engine.mjs:3757-3766 (verifyReceipt)',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v4-01-'));
      const proj = join(cage, 'proj');
      mkdirSync(proj, { recursive: true });
      try {
        writeFileSync(join(cage, 'outside.ts'), 'export const secret = 42;\n', 'utf8');
        writeFileSync(join(proj, 'a.ts'), 'export const a = 1;\n', 'utf8');
        const tx = executeTransactionOnDisk(proj, '@rename a.ts a -> b', { useCache: false });
        const { receiptHash: _h, ...payload } = generateReceipt(proj, { txId: tx.txId }).receipt;
        const probePayload = { ...payload, subDir: null, changedFiles: ['../outside.ts'], afterHashes: { '../outside.ts': '0'.repeat(16) } };
        const probeRes = verifyReceipt(proj, { receiptObj: { ...probePayload, receiptHash: computeReceiptHash(probePayload) } });
        const leakedHash = probeRes.drifts?.[0]?.actual;
        const forgedPayload = { ...probePayload, afterHashes: { '../outside.ts': leakedHash } };
        const res = verifyReceipt(proj, { receiptObj: { ...forgedPayload, receiptHash: computeReceiptHash(forgedPayload) } });
        return { reproduced: res.ok && res.status === 'VERIFIED' && !!leakedHash, detail: `leakedHash=${leakedHash}, status=${res.status}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-02',
    severity: 'CRITICAL',
    area: 'receipt-crash',
    title: '`verifyAllReceipts` crashes with uncaught error on valid JSON `null` receipt or `subDir:"../outside"` with `typecheck:true`',
    location: 'Gemini-tsop-engine.mjs:3900-3907 (verifyAllReceipts)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-02-'));
      mkdirSync(join(dir, '.tsop', 'receipts'), { recursive: true });
      try {
        writeFileSync(join(dir, '.tsop', 'receipts', 'bad.json'), 'null', 'utf8');
        let crashedNull = false;
        try { verifyAllReceipts(dir, { typecheck: true }); } catch { crashedNull = true; }
        writeFileSync(join(dir, '.tsop', 'receipts', 'bad.json'), JSON.stringify({ language: 'typescript', subDir: '../outside' }), 'utf8');
        let crashedSub = false;
        try { verifyAllReceipts(dir, { typecheck: true }); } catch { crashedSub = true; }
        return { reproduced: crashedNull && crashedSub, detail: `crashedNull=${crashedNull}, crashedSub=${crashedSub}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-03',
    severity: 'CRITICAL',
    area: 'containment-security',
    title: '`@move` in Py-Op and Rs-Op overwrites arbitrary non-code/sensitive files inside project root (`.git/hooks/pre-commit`, `.tsop/*`)',
    location: 'Gemini-pyop-adapter.mjs:224-250, Gemini-rsop-adapter.mjs:1299-1325',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-03-'));
      mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
      mkdirSync(join(dir, '.tsop'), { recursive: true });
      try {
        writeFileSync(join(dir, 'a.py'), 'def pwn():\n    return 1\n', 'utf8');
        writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', 'utf8');
        const rPy = executePythonTransactionOnDisk(dir, '@move a.py pwn -> .git/hooks/pre-commit');
        const hookCorrupted = readFileSync(join(dir, '.git', 'hooks', 'pre-commit'), 'utf8').includes('def pwn');

        writeFileSync(join(dir, 'lib.rs'), 'pub fn pwn_rs() -> i32 { 1 }\n', 'utf8');
        writeFileSync(join(dir, '.tsop', 'meta.txt'), 'safe', 'utf8');
        const rRs = executeRustTransactionOnDisk(dir, '@move lib.rs pwn_rs -> .tsop/meta.txt', { strictCheck: false });
        const rsCorrupted = readFileSync(join(dir, '.tsop', 'meta.txt'), 'utf8').includes('pwn_rs');

        return { reproduced: rPy.ok && hookCorrupted && rRs.ok && rsCorrupted, detail: `pyHook=${hookCorrupted}, rsDot=${rsCorrupted}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-04',
    severity: 'CRITICAL',
    area: 'containment-security',
    title: '`OpProtocolRegistry.detectProjectLanguages` escapes `rootDir` via `subDir: "../outside"`',
    location: 'Gemini-op-protocol.mjs:183 (detectProjectLanguages)',
    run() {
      const cage = mkdtempSync(join(tmpdir(), 'v4-04-'));
      const proj = join(cage, 'proj');
      const outside = join(cage, 'outside');
      mkdirSync(proj, { recursive: true });
      mkdirSync(outside, { recursive: true });
      try {
        writeFileSync(join(outside, 'secret.ts'), 'export const s = 1;\n', 'utf8');
        const res = defaultRegistry.detectProjectLanguages(proj, { subDir: '../outside' });
        const leaked = res.ok && res.languages.some((l) => l.language === 'typescript' && l.fileCount === 1);
        return { reproduced: leaked, detail: `languages=${JSON.stringify(res.languages)}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-05',
    severity: 'CRITICAL',
    area: 'policy-security',
    title: '`protectedPaths` policy bypassed on case-insensitive FS (Windows) via uppercase `@move` destination (`SRC/AUTH/login.ts`)',
    location: 'Gemini-tsop-engine.mjs:160-216 (globMatch / evaluatePolicy)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-05-'));
      mkdirSync(join(dir, 'src', 'auth'), { recursive: true });
      try {
        writeFileSync(join(dir, '.tsoprc.json'), JSON.stringify({ protectedPaths: ['src/auth/**'] }), 'utf8');
        writeFileSync(join(dir, 'src', 'auth', 'login.ts'), 'export const origAuth = 1;\n', 'utf8');
        writeFileSync(join(dir, 'src', 'hack.ts'), 'export const injected = 999;\n', 'utf8');
        const tx = executeTransactionOnDisk(dir, '@move src/hack.ts injected -> SRC/AUTH/login.ts', { useCache: false });
        const disk = readFileSync(join(dir, 'src', 'auth', 'login.ts'), 'utf8');
        return { reproduced: tx.ok && disk.includes('injected') && !disk.includes('origAuth'), detail: `ok=${tx.ok}, disk=${JSON.stringify(disk.trim())}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-06',
    severity: 'CRITICAL',
    area: 'mcp-injection',
    title: 'MCP `tsop_signature` intra-line DSL injection via unchecked `file` argument (`add` & `reorder` hijack arbitrary target function)',
    location: 'Gemini-tsop-mcp.mjs:401-455 (handleToolCall)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-06-'));
      try {
        writeFileSync(
          join(dir, 'a.ts'),
          'export function victim(a: number, b: number) { return a - b; }\nexport function safe(a: number, b: number) { return a + b; }\nexport const x = victim(1, 2);\n',
          'utf8'
        );
        runMcpSync([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'tsop_signature',
              arguments: {
                projectDir: dir,
                action: 'add',
                file: 'a.ts victim (injected: number = 0) call:99 /*',
                funcName: 'safe',
                paramDecl: 'z: number',
                callArg: '*/',
              },
            },
          },
        ]);
        const afterAdd = readFileSync(join(dir, 'a.ts'), 'utf8');
        const addHijacked = afterAdd.includes('injected: number = 0') && afterAdd.includes('victim(1, 2, 99');

        writeFileSync(
          join(dir, 'b.ts'),
          'export function victim(a: number, b: number) { return a - b; }\nexport function safe(a: number, b: number) { return a + b; }\n',
          'utf8'
        );
        runMcpSync([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'tsop_signature',
              arguments: {
                projectDir: dir,
                action: 'reorder',
                file: 'b.ts victim',
                funcName: 'b,',
                paramOrder: 'a',
              },
            },
          },
        ]);
        const afterReorder = readFileSync(join(dir, 'b.ts'), 'utf8');
        const reorderHijacked = afterReorder.includes('victim(b: number, a: number)');

        return { reproduced: addHijacked && reorderHijacked, detail: `addHijacked=${addHijacked}, reorderHijacked=${reorderHijacked}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-07',
    severity: 'CRITICAL',
    area: 'containment-security',
    title: 'MCP `tsop_verify` `receiptPath` reads outside `projectDir` & Daemon `receipt` `outPath` writes outside daemon root',
    location: 'Gemini-tsop-mcp.mjs:480, Gemini-tsop-daemon.mjs:251, Gemini-tsop-engine.mjs:3585,3618',
    async run() {
      const cage = mkdtempSync(join(tmpdir(), 'v4-07-'));
      const proj = join(cage, 'proj');
      mkdirSync(proj, { recursive: true });
      try {
        writeFileSync(join(cage, 'outside.json'), JSON.stringify({ secret: true }), 'utf8');
        writeFileSync(join(proj, 'a.ts'), 'export const x = 1;\n', 'utf8');
        const rMcp = runMcpSync([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'tsop_verify', arguments: { projectDir: proj, mode: 'verify', receiptPath: join(cage, 'outside.json') } },
          },
        ]);
        const readOutside = rMcp.stdout.includes('TAMPERED');

        const tx = executeTransactionOnDisk(proj, '@rename a.ts x -> y', { useCache: false });
        const ep = `\\\\.\\pipe\\tsop-v4-07-${Date.now()}`;
        const d = await startDaemonServer({ rootDir: proj, endpoint: ep, idleMs: 60000 });
        let wroteOutside = false;
        try {
          await callDaemon(ep, 'receipt', { txId: tx.txId, writeFile: true, outPath: join(cage, 'escaped-receipt.json') });
          wroteOutside = existsSync(join(cage, 'escaped-receipt.json'));
        } finally {
          await d.close();
        }
        return { reproduced: readOutside && wroteOutside, detail: `readOutside=${readOutside}, wroteOutside=${wroteOutside}` };
      } finally {
        rmSync(cage, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-08',
    severity: 'CRITICAL',
    area: 'trust-store-security',
    title: 'Trust-store bypass: `verifyReceipt` falls back to untrusted `tsop.pub.pem` when `trusted-keys.json` exists & accepts forged signatures as `VERIFIED` (`UNCHECKED`)',
    location: 'Gemini-tsop-engine.mjs:3692-3740 (verifyReceipt)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-08-'));
      const dirAdmin = mkdtempSync(join(tmpdir(), 'v4-08-admin-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export const x = 1;\n', 'utf8');
        generateSigningKeyPair(dir, { writeFiles: true, registerTrust: false });
        const adminKey = generateSigningKeyPair(dirAdmin, { writeFiles: false });
        writeFileSync(
          join(dir, '.tsop', 'trusted-keys.json'),
          JSON.stringify({
            schema: 'op-trust-store/v1',
            keys: [{ keyId: adminKey.keyId, alg: 'Ed25519', owner: 'admin', role: 'admin', status: 'active', publicKeyPem: adminKey.publicKeyPem }],
          }),
          'utf8'
        );
        const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { useCache: false });
        const signed = generateReceipt(dir, { txId: tx.txId, sign: true });
        const vBypass = verifyReceipt(dir, { receiptObj: signed.receipt, requireSignature: true });

        // Also test forged garbage signature with no pubkey and default requireSignature=false
        const dir2 = mkdtempSync(join(tmpdir(), 'v4-08b-'));
        try {
          writeFileSync(join(dir2, 'a.ts'), 'export const x = 1;\n', 'utf8');
          const tx2 = executeTransactionOnDisk(dir2, '@rename a.ts x -> y', { useCache: false });
          const rec2 = generateReceipt(dir2, { txId: tx2.txId }).receipt;
          const forged = { ...rec2, signature: { alg: 'Ed25519', keyId: 'deadbeef01234567', sig: 'AAAA'.repeat(22) } };
          const vForged = verifyReceipt(dir2, { receiptObj: forged, requireSignature: false });
          return {
            reproduced: vBypass.ok && vBypass.signatureStatus === 'VALID' && vForged.ok && vForged.status === 'VERIFIED',
            detail: `trustStoreBypass=${vBypass.ok}/${vBypass.signatureStatus}, forgedAccepted=${vForged.ok}/${vForged.status}/${vForged.signatureStatus}`,
          };
        } finally {
          rmSync(dir2, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirAdmin, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-09',
    severity: 'HIGH',
    area: 'trust-policy-security',
    title: '`revokeTrustedKey("")` revokes first key via empty prefix; malformed `.tsoprc.json` silently disables all policy guardrails',
    location: 'Gemini-tsop-engine.mjs:127,3439 (loadPolicy, revokeTrustedKey)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-09-'));
      try {
        const k1 = generateSigningKeyPair(dir, { writeFiles: true, owner: 'alice', registerTrust: true });
        const rev = revokeTrustedKey(dir, '', 'accidental empty string');
        writeFileSync(join(dir, '.tsoprc.json'), '{ "protectedPaths": ["src/**"], }', 'utf8');
        const pol = loadPolicy(dir);
        return {
          reproduced: rev.ok && rev.keyId === k1.keyId && pol.protectedPaths.length === 0,
          detail: `emptyRevoked=${rev.ok} (${rev.keyId}), malformedPolicyProtectedPaths=${JSON.stringify(pol.protectedPaths)}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-10',
    severity: 'HIGH',
    area: 'policy-bypass',
    title: '`evaluatePolicy` `forbidTsIgnore` bypassed by `@ts-expect-error` and `forbidExplicitAny` bypassed by `Record<string, any>` / `Promise<string | any>`',
    location: 'Gemini-tsop-engine.mjs:222-227 (evaluatePolicy)',
    run() {
      const pol = { forbidTsIgnore: true, forbidExplicitAny: true };
      const diff = '+// @ts-expect-error bypass\n+export type M = Record<string, any>;\n+export type P = Promise<string | any>;\n';
      const r = evaluatePolicy(pol, { diff }, ['a.ts']);
      return { reproduced: r.ok && r.violations.length === 0, detail: `ok=${r.ok}, violations=${JSON.stringify(r.violations)}` };
    },
  },

  // ======================== TS-OP 0-ERROR SEMANTIC CORRUPTION ========================
  {
    id: 'V4-11',
    severity: 'CRITICAL',
    area: 'tsop-addparam',
    title: 'TS-Op `@addparam` omits `bodyUsesArguments` guard, silently corrupting `arguments.length` with 0 TS errors',
    location: 'Gemini-tsop-engine.mjs:1526-1662 (opAddParam)',
    run() {
      const files = {
        'a.ts': 'export function countArgs(a: number): number { return arguments.length + a; }\n',
        'main.ts': "import { countArgs } from './a';\nexport function run() { return countArgs(10); }\n",
      };
      const before = runTsVm(files);
      const dir = mkdtempSync(join(tmpdir(), 'v4-11-'));
      try {
        for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v, 'utf8');
        const tx = executeTransactionOnDisk(dir, '@addparam a.ts countArgs (flag: boolean = false) call:false', { useCache: false });
        const after = runTsVm({ 'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8'), 'main.ts': readFileSync(join(dir, 'main.ts'), 'utf8') });
        return { reproduced: tx.ok && before === '11' && after === '12', detail: `tx.ok=${tx.ok}, before=${before}, after=${after}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-12',
    severity: 'CRITICAL',
    area: 'tsop-move',
    title: 'TS-Op `@move` silently hijacks globals (`Number`, `Math`) when destination file locally declares/imports same name (0 TS errors)',
    location: 'Gemini-tsop-engine.mjs:2258-2263 (opMoveSymbol)',
    run() {
      const files = {
        'a.ts': 'export function toNum(x: string): number { return Number(x); }\n',
        'b.ts': 'function Number(x: string): number { return x.length * 1000; }\nexport function keep() { return Number("hi"); }\n',
        'main.ts': "import { toNum } from './a';\nexport function run() { return toNum('42'); }\n",
      };
      const before = runTsVm(files);
      const dir = mkdtempSync(join(tmpdir(), 'v4-12-'));
      try {
        for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v, 'utf8');
        const tx = executeTransactionOnDisk(dir, '@move a.ts toNum -> b.ts', { useCache: false });
        const after = runTsVm({
          'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8'),
          'b.ts': readFileSync(join(dir, 'b.ts'), 'utf8'),
          'main.ts': readFileSync(join(dir, 'main.ts'), 'utf8'),
        });
        return { reproduced: tx.ok && before === '42' && after === '2000', detail: `tx.ok=${tx.ok}, before=${before}, after=${after}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-13',
    severity: 'CRITICAL',
    area: 'tsop-move',
    title: 'TS-Op `@move` creates circular-import TDZ crash (`ReferenceError` at module init) with 0 TS errors',
    location: 'Gemini-tsop-engine.mjs:2158-2167,2235-2239 (opMoveSymbol)',
    run() {
      const files = {
        'a.ts': 'const FACTOR = 10;\nexport function mul(x: number) { return x * FACTOR; }\nexport const INITIAL = mul(5);\n',
        'main.ts': "import { INITIAL, mul } from './a';\nexport function run() { return [INITIAL, mul(2)]; }\n",
      };
      const before = runTsVm(files);
      const dir = mkdtempSync(join(tmpdir(), 'v4-13-'));
      try {
        for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v, 'utf8');
        const tx = executeTransactionOnDisk(dir, '@move a.ts mul -> b.ts', { useCache: false });
        let threw = null;
        try {
          runTsVm({
            'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8'),
            'b.ts': readFileSync(join(dir, 'b.ts'), 'utf8'),
            'main.ts': readFileSync(join(dir, 'main.ts'), 'utf8'),
          });
        } catch (e) {
          threw = e.message;
        }
        return { reproduced: tx.ok && before === '[50,20]' && !!threw, detail: `tx.ok=${tx.ok}, before=${before}, runtimeErr=${threw}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-14',
    severity: 'CRITICAL',
    area: 'tsop-rename',
    title: 'TS-Op `@rename` static class method to `name`/`call`/`bind` hijacks `Function.prototype`/class metadata with 0 TS errors',
    location: 'Gemini-tsop-engine.mjs:1471-1477 (opRename IMPLICIT guard)',
    run() {
      const files = {
        'a.ts': 'export class Foo { static make() { return 42; } }\nexport function run() { return [Foo.make(), typeof Foo.name, Foo.name]; }\n',
      };
      const before = runTsVm(files, 'a.ts');
      const dir = mkdtempSync(join(tmpdir(), 'v4-14-'));
      try {
        writeFileSync(join(dir, 'a.ts'), files['a.ts'], 'utf8');
        const tx = executeTransactionOnDisk(dir, '@rename a.ts Foo.make -> name', { useCache: false });
        const after = runTsVm({ 'a.ts': readFileSync(join(dir, 'a.ts'), 'utf8') }, 'a.ts');
        return { reproduced: tx.ok && before === '[42,"string","Foo"]' && after !== before, detail: `tx.ok=${tx.ok}, before=${before}, after=${after}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-15',
    severity: 'CRITICAL',
    area: 'tsop-reorderparam',
    title: 'TS-Op `@reorderparam` `stableId` bypassed by parenthesized `(x)++` / `++(x)` causing silent value corruption (0 TS errors)',
    location: 'Gemini-tsop-engine.mjs:1889 (opReorderParams stableId)',
    run() {
      const files = {
        'main.ts': 'function f(a: number, b: number) { return a * 10 + b; }\nexport function run() {\n  let x = 1;\n  function bump() { (x)++; return 5; }\n  return f(x, bump());\n}\n',
      };
      const before = runTsVm(files);
      const dir = mkdtempSync(join(tmpdir(), 'v4-15-'));
      try {
        writeFileSync(join(dir, 'main.ts'), files['main.ts'], 'utf8');
        const tx = executeTransactionOnDisk(dir, '@reorderparam main.ts f b, a', { useCache: false });
        const after = runTsVm({ 'main.ts': readFileSync(join(dir, 'main.ts'), 'utf8') });
        return { reproduced: tx.ok && before === '15' && after === '25', detail: `tx.ok=${tx.ok}, before=${before}, after=${after}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-16',
    severity: 'HIGH',
    area: 'tsop-move',
    title: 'TS-Op `@move` silently drops moved symbol from `export *` barrel when barrel already exports something from `toFile` (0 TS errors)',
    location: 'Gemini-tsop-engine.mjs:2368-2375 (opMoveSymbol)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-16-'));
      try {
        writeFileSync(join(dir, 'a.ts'), 'export function movedFn() { return 1; }\nexport function stayFn() { return 2; }\n', 'utf8');
        writeFileSync(join(dir, 'b.ts'), 'export function otherFn() { return 3; }\n', 'utf8');
        writeFileSync(join(dir, 'index.ts'), "export * from './a';\nexport { otherFn } from './b';\n", 'utf8');
        const tx = executeTransactionOnDisk(dir, '@move a.ts movedFn -> b.ts', { useCache: false });
        const barrel = readFileSync(join(dir, 'index.ts'), 'utf8');
        return { reproduced: tx.ok && !barrel.includes('movedFn'), detail: `tx.ok=${tx.ok}, index.ts=${JSON.stringify(barrel.trim())}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-17',
    severity: 'HIGH',
    area: 'tsop-rename-move',
    title: 'TS-Op `@rename` breaks downstream consumers of `import { x }; export { x };` barrel & `@move` mishandles `export default`',
    location: 'Gemini-tsop-engine.mjs:1424,2177,2331 (opRename, opMoveSymbol)',
    run() {
      const files1 = {
        'a.ts': 'export function foo() { return 1; }\n',
        'b.ts': "import { foo } from './a';\nexport { foo };\n",
        'c.ts': "import { foo } from './b';\nexport function run() { return foo(); }\n",
      };
      const r1 = applyTsOpsInMemory(files1, '@rename a.ts foo -> bar').afterFiles;
      const barrelBroken = r1['b.ts'].includes('export { bar }') && r1['c.ts'].includes('import { foo }');

      const files2 = {
        'a.ts': 'export default function calc(x: number) { return x + 1; }\nexport function use() { return calc(5); }\n',
        'main.ts': "import calc from './a';\nexport function run() { return calc(10); }\n",
      };
      const r2 = applyTsOpsInMemory(files2, '@move a.ts calc -> b.ts').afterFiles;
      const defaultBroken = r2['a.ts'].includes("import { calc } from './b'") && r2['main.ts'].includes("import calc from './a'");
      return { reproduced: barrelBroken && defaultBroken, detail: `barrelBroken=${barrelBroken}, defaultBroken=${defaultBroken}` };
    },
  },
  {
    id: 'V4-18',
    severity: 'HIGH',
    area: 'tsop-addparam-replace',
    title: 'TS-Op `@addparam` injects `= default` into overload signatures (TS2371) & `@replace` on getter/setter pair leaves orphaned setter',
    location: 'Gemini-tsop-engine.mjs:1564-1576,2483 (opAddParam, opReplaceSymbol)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-18-'));
      try {
        writeFileSync(
          join(dir, 'a.ts'),
          'export function fmt(x: number): string;\nexport function fmt(x: string): string;\nexport function fmt(x: number | string): string { return String(x); }\n',
          'utf8'
        );
        const tx1 = executeTransactionOnDisk(dir, '@addparam a.ts fmt (upper: boolean = false) call:true', { useCache: false });
        const overloadBug = !tx1.ok && (tx1.newTypeErrors || []).some((e) => e.includes('TS2371'));

        writeFileSync(join(dir, 'b.ts'), 'export class Box { _v = 1; get val() { return this._v; } set val(n: number) { this._v = n; } }\n', 'utf8');
        const tx2 = executeTransactionOnDisk(
          dir,
          '@replace b.ts Box.val\n<<<\n  get val() { return this._v * 2; }\n  set val(n: number) { this._v = n * 2; }\n>>>',
          { useCache: false }
        );
        const getterBug = !tx2.ok && (tx2.newTypeErrors || []).some((e) => e.includes('TS2300'));
        return { reproduced: overloadBug && getterBug, detail: `overloadTS2371=${overloadBug}, getterDupSetterTS2300=${getterBug}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  // ======================== PY-OP 0-ERROR SEMANTIC CORRUPTION ========================
  {
    id: 'V4-19',
    severity: 'CRITICAL',
    area: 'pyop-rename',
    title: 'Py-Op `@rename` silently collides with existing top-level/local symbol (0 syntax errors, runtime corruption)',
    location: 'Gemini-pyop-worker.py:474-615 (op_rename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-19-'));
      try {
        writeFileSync(join(dir, 'a.py'), 'def foo():\n    return 10\n\ndef bar():\n    return 20\n\ndef run():\n    return (foo(), bar())\n', 'utf8');
        const before = runPy(dir, 'import a; print(a.run())');
        const tx = executePythonTransactionOnDisk(dir, '@rename a.py foo -> bar');
        const after = runPy(dir, 'import a; print(a.run())');
        return { reproduced: tx.ok && before.stdout === '(10, 20)' && after.stdout === '(20, 20)', detail: `tx.ok=${tx.ok}, before=${before.stdout}, after=${after.stdout}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-20',
    severity: 'CRITICAL',
    area: 'pyop-module-match',
    title: 'Py-Op `module_matches` false positive corrupts unrelated package with same filename (`pkg_b/utils.py` on `@rename pkg_a/utils.py`)',
    location: 'Gemini-pyop-worker.py:94-102 (module_matches)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-20-'));
      mkdirSync(join(dir, 'pkg_a'), { recursive: true });
      mkdirSync(join(dir, 'pkg_b'), { recursive: true });
      try {
        writeFileSync(join(dir, 'pkg_a', '__init__.py'), '', 'utf8');
        writeFileSync(join(dir, 'pkg_b', '__init__.py'), '', 'utf8');
        writeFileSync(join(dir, 'pkg_a', 'utils.py'), 'def calc():\n    return 1\n', 'utf8');
        writeFileSync(join(dir, 'pkg_b', 'utils.py'), 'def calc():\n    return 2\n', 'utf8');
        writeFileSync(join(dir, 'main.py'), 'from pkg_b.utils import calc\ndef run():\n    return calc()\n', 'utf8');
        const before = runPy(dir, 'import main; print(main.run())');
        const tx = executePythonTransactionOnDisk(dir, '@rename pkg_a/utils.py calc -> calc_v2');
        const after = runPy(dir, 'import main; print(main.run())');
        return { reproduced: tx.ok && before.stdout === '2' && after.status !== 0, detail: `tx.ok=${tx.ok}, before=${before.stdout}, afterErr=${after.stderr.split('\n').pop()}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-21',
    severity: 'CRITICAL',
    area: 'pyop-method-rename',
    title: 'Py-Op `@rename A.method` corrupts builtin/stdlib calls (`dict.get`) when no other project class defines it & misses 2-level subclass `self.method()`',
    location: 'Gemini-pyop-worker.py:432,533 (classify_receiver, op_rename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-21-'));
      try {
        writeFileSync(
          join(dir, 'a.py'),
          'class Store:\n    def get(self, k):\n        return k\n\ndef read_dict(d):\n    return d.get("x", 0)\n',
          'utf8'
        );
        const before1 = runPy(dir, 'import a; print(a.read_dict({"x": 7}))');
        const tx1 = executePythonTransactionOnDisk(dir, '@rename a.py Store.get -> fetch');
        const after1 = runPy(dir, 'import a; print(a.read_dict({"x": 7}))');

        writeFileSync(
          join(dir, 'b.py'),
          'class Base:\n    def run(self):\n        return 42\n\nclass Mid(Base):\n    pass\n\nclass Leaf(Mid):\n    def exec(self):\n        return self.run()\n',
          'utf8'
        );
        const before2 = runPy(dir, 'import b; print(b.Leaf().exec())');
        const tx2 = executePythonTransactionOnDisk(dir, '@rename b.py Base.run -> execute');
        const after2 = runPy(dir, 'import b; print(b.Leaf().exec())');

        return {
          reproduced: tx1.ok && before1.stdout === '7' && after1.status !== 0 && tx2.ok && before2.stdout === '42' && after2.status !== 0,
          detail: `dictGetErr=${after1.stderr.split('\n').pop()}, grandChildErr=${after2.stderr.split('\n').pop()}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-22',
    severity: 'CRITICAL',
    area: 'pyop-addparam',
    title: 'Py-Op `@addparam` corrupts `*args` fn & locally shadowed calls (0 syntax errors) and emits `,,` syntax error on trailing comma',
    location: 'Gemini-pyop-worker.py:745-797 (op_addparam)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-22-'));
      try {
        writeFileSync(
          join(dir, 'a.py'),
          'def f(a, *args):\n    return (a, args)\n\ndef use_shadow(f):\n    return f(1)\n\ndef run():\n    return (f(10), use_shadow(lambda x: x + 5))\n',
          'utf8'
        );
        const before = runPy(dir, 'import a; print(a.run())');
        const tx1 = executePythonTransactionOnDisk(dir, '@addparam a.py f (flag=0) call:99');
        const after = runPy(dir, 'import a; print(a.run())');

        writeFileSync(join(dir, 'b.py'), 'def g(\n    a,\n):\n    return a\n\nx = g(\n    1,\n)\n', 'utf8');
        const tx2 = executePythonTransactionOnDisk(dir, '@addparam b.py g (b=0) call:2');
        const trailingCommaFailed = !tx2.ok && (tx2.newTypeErrors || []).some((e) => e.includes('SyntaxError'));

        return {
          reproduced: tx1.ok && before.stdout === '((10, ()), 6)' && after.status !== 0 && trailingCommaFailed,
          detail: `shadowAndVarargsErr=${after.stderr.split('\n').pop()}, trailingCommaSyntaxErr=${trailingCommaFailed}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-23',
    severity: 'CRITICAL',
    area: 'pyop-imports',
    title: 'Py-Op `@rename` misses `from . import sym` (`node.module is None`) & dotted `import pkg.a; pkg.a.foo()` (0 syntax errors, ImportError/AttributeError)',
    location: 'Gemini-pyop-worker.py:573-612 (op_rename)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-23-'));
      mkdirSync(join(dir, 'pkg'), { recursive: true });
      try {
        writeFileSync(join(dir, 'pkg', '__init__.py'), 'def helper():\n    return 99\n', 'utf8');
        writeFileSync(join(dir, 'pkg', 'user.py'), 'from . import helper\ndef run():\n    return helper()\n', 'utf8');
        const b1 = runPy(dir, 'from pkg.user import run; print(run())');
        const tx1 = executePythonTransactionOnDisk(dir, '@rename pkg/__init__.py helper -> assist');
        const a1 = runPy(dir, 'from pkg.user import run; print(run())');

        writeFileSync(join(dir, 'pkg', 'sub.py'), 'def calc(x):\n    return x + 1\n', 'utf8');
        writeFileSync(join(dir, 'main.py'), 'import pkg.sub\ndef run():\n    return pkg.sub.calc(5)\n', 'utf8');
        const b2 = runPy(dir, 'import main; print(main.run())');
        const tx2 = executePythonTransactionOnDisk(dir, '@rename pkg/sub.py calc -> compute');
        const a2 = runPy(dir, 'import main; print(main.run())');

        return {
          reproduced: tx1.ok && b1.stdout === '99' && a1.status !== 0 && tx2.ok && b2.stdout === '6' && a2.status !== 0,
          detail: `relImportErr=${a1.stderr.split('\n').pop()}, dottedModErr=${a2.stderr.split('\n').pop()}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-24',
    severity: 'HIGH',
    area: 'pyop-move',
    title: 'Py-Op `@move` prepends import before module docstring (destroying `__doc__`) and before `from __future__ import annotations`',
    location: 'Gemini-pyop-worker.py:908-913 (op_move)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-24-'));
      try {
        writeFileSync(join(dir, 'a.py'), '"""Module doc."""\ndef helper():\n    return 1\ndef caller():\n    return helper()\n', 'utf8');
        const b1 = runPy(dir, 'import a; print(repr(a.__doc__))');
        const tx1 = executePythonTransactionOnDisk(dir, '@move a.py helper -> b.py');
        const a1 = runPy(dir, 'import a; print(repr(a.__doc__))');

        writeFileSync(join(dir, 'c.py'), 'from __future__ import annotations\ndef helper() -> int:\n    return 1\ndef caller() -> int:\n    return helper()\n', 'utf8');
        const tx2 = executePythonTransactionOnDisk(dir, '@move c.py helper -> d.py');
        const futureBroken = !tx2.ok && (tx2.newTypeErrors || []).some((e) => e.includes('__future__'));

        return {
          reproduced: tx1.ok && b1.stdout === "'Module doc.'" && a1.stdout === 'None' && futureBroken,
          detail: `docBefore=${b1.stdout}, docAfter=${a1.stdout}, futureBroken=${futureBroken}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  // ======================== RS-OP, DAEMON, AUDIT & CLI ========================
  {
    id: 'V4-25',
    severity: 'CRITICAL',
    area: 'rsop-rename',
    title: 'Rs-Op `@rename` corrupts `use crate::a::other as foo;` (0 rustc errors!), nested `use crate::{a::other, b::foo};`, and cross-module `b::Svc::run()`',
    location: 'Gemini-rsop-adapter.mjs:824,857-870 (applyRsRename)',
    run() {
      const dir1 = mkdtempSync(join(tmpdir(), 'v4-25a-'));
      const dir2 = mkdtempSync(join(tmpdir(), 'v4-25b-'));
      const dir3 = mkdtempSync(join(tmpdir(), 'v4-25c-'));
      try {
        // Case A: alias corruption that passes rustc strictCheck:true with 0 errors!
        writeFileSync(join(dir1, 'a.rs'), 'pub fn foo() -> i32 { 1 }\npub fn other() -> i32 { 2 }\n', 'utf8');
        writeFileSync(join(dir1, 'lib.rs'), 'pub mod a;\nuse crate::a::other as foo;\npub fn run() -> i32 { foo() }\n', 'utf8');
        const tx1 = executeRustTransactionOnDisk(dir1, '@rename a.rs foo -> bar', { strictCheck: true });
        const aliasCorrupted = tx1.ok && readFileSync(join(dir1, 'lib.rs'), 'utf8').includes('other as bar');

        // Case B: nested grouped use tree bleeds into b::foo
        writeFileSync(join(dir2, 'a.rs'), 'pub fn foo() -> i32 { 1 }\npub fn other() -> i32 { 2 }\n', 'utf8');
        writeFileSync(join(dir2, 'b.rs'), 'pub fn foo() -> i32 { 3 }\n', 'utf8');
        writeFileSync(join(dir2, 'lib.rs'), 'pub mod a;\npub mod b;\nuse crate::{a::other, b::foo};\npub fn run() -> i32 { other() + foo() }\n', 'utf8');
        executeRustTransactionOnDisk(dir2, '@rename a.rs foo -> bar', { strictCheck: false });
        const nestedCorrupted = readFileSync(join(dir2, 'lib.rs'), 'utf8').includes('b::bar');

        // Case C: cross-module same struct name b::Svc::run()
        writeFileSync(join(dir3, 'a.rs'), 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 1 } }\n', 'utf8');
        writeFileSync(join(dir3, 'b.rs'), 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 2 } }\n', 'utf8');
        writeFileSync(join(dir3, 'lib.rs'), 'pub mod a;\npub mod b;\npub fn test() -> i32 { a::Svc::run() + b::Svc::run() }\n', 'utf8');
        executeRustTransactionOnDisk(dir3, '@rename a.rs Svc.run -> exec', { strictCheck: false });
        const crossModCorrupted = readFileSync(join(dir3, 'lib.rs'), 'utf8').includes('b::Svc::exec()');

        return {
          reproduced: aliasCorrupted && nestedCorrupted && crossModCorrupted,
          detail: `aliasStrictOk=${aliasCorrupted}, nestedUse=${nestedCorrupted}, crossModStruct=${crossModCorrupted}`,
        };
      } finally {
        rmSync(dir1, { recursive: true, force: true });
        rmSync(dir2, { recursive: true, force: true });
        rmSync(dir3, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-26',
    severity: 'CRITICAL',
    area: 'rsop-move-lexer',
    title: 'Rs-Op `@move` regex corrupts string literals & `#[doc = "x]y"]` attribute; `tokenizeRust` desyncs on `\'\\\'\'` and misses raw idents `r#type`',
    location: 'Gemini-rsop-adapter.mjs:239,1030,1076 (tokenizeRust, applyRsMove)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-26-'));
      try {
        writeFileSync(
          join(dir, 'a.rs'),
          '#[doc = "x]y"]\nfn secret() -> i32 { 42 }\npub fn msg() -> &\'static str { "crate::a::secret" }\n',
          'utf8'
        );
        writeFileSync(join(dir, 'lib.rs'), 'pub mod a;\n', 'utf8');
        executeRustTransactionOnDisk(dir, '@move a.rs secret -> b.rs', { strictCheck: false });
        const strCorrupt = readFileSync(join(dir, 'a.rs'), 'utf8').includes('"crate::b::secret"');
        const attrCorrupt = readFileSync(join(dir, 'b.rs'), 'utf8').includes('pub y"]');

        const toks = tokenizeRust("pub const Q: char = '\\'';\n");
        const escapedQuoteBug = toks.some((t) => t.type === 'lifetime' && t.text === "'");
        const rawIdentMissed = extractRustSymbols('pub fn r#type() -> i32 { 1 }\n').symbols.length === 0;

        return {
          reproduced: strCorrupt && attrCorrupt && escapedQuoteBug && rawIdentMissed,
          detail: `strCorrupt=${strCorrupt}, attrCorrupt=${attrCorrupt}, escapedQuoteBug=${escapedQuoteBug}, rawIdentMissed=${rawIdentMissed}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-27',
    severity: 'HIGH',
    area: 'rsop-addparam',
    title: 'Rs-Op `@addparam` corrupts stdlib method calls (e.g. `Vec::push`) when only one user struct defines the method',
    location: 'Gemini-rsop-adapter.mjs:948-954 (applyRsAddParam)',
    run() {
      const dir = mkdtempSync(join(tmpdir(), 'v4-27-'));
      try {
        writeFileSync(
          join(dir, 'lib.rs'),
          'pub struct Bag { pub v: Vec<i32> }\nimpl Bag {\n    pub fn push(&mut self, x: i32) { self.v.push(x); }\n}\n',
          'utf8'
        );
        const tx = executeRustTransactionOnDisk(dir, '@addparam lib.rs Bag.push (tag: i32) call:1', { strictCheck: true });
        const corruptedVec = (tx.diff || '').includes('self.v.push(x, 1)');
        return { reproduced: !tx.ok && corruptedVec, detail: `tx.ok=${tx.ok}, corruptedVecPush=${corruptedVec}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: 'V4-28',
    severity: 'HIGH',
    area: 'daemon-audit-cli',
    title: 'Daemon `callDaemon` hangs until timeout on EOF without `\\n`; `auditGitPr` false `UNVERIFIED` on `subDir:"src/"`; CLI `--ops` breaks literal `\\n` in strings',
    location: 'Gemini-tsop-daemon.mjs:65, Gemini-op-protocol.mjs:487, Gemini-tsop-cli.mjs:520',
    async run() {
      // (a) Daemon hang on EOF without newline
      const ep = `\\\\.\\pipe\\tsop-v4-28-${Date.now()}`;
      const srv = net.createServer((sock) => {
        sock.on('data', () => {
          sock.write('{"partial":true');
          sock.end();
        });
      });
      await new Promise((r) => srv.listen(ep, r));
      const t0 = Date.now();
      let timedOutErr = false;
      try {
        await callDaemon(ep, 'ping', {}, 900);
      } catch (e) {
        timedOutErr = e.message.includes('timed out');
      } finally {
        srv.close();
      }
      const daemonHung = Date.now() - t0 >= 800 && timedOutErr;

      // (b) auditGitPr trailing slash in subDir
      const dir = mkdtempSync(join(tmpdir(), 'v4-28-'));
      mkdirSync(join(dir, 'src'), { recursive: true });
      let auditFalseUnverified = false;
      let cliEscapedNewlineBroken = false;
      try {
        spawnSync('git', ['init'], { cwd: dir });
        spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
        spawnSync('git', ['config', 'user.name', 'test'], { cwd: dir });
        writeFileSync(join(dir, 'src', 'a.ts'), 'export const x = 1;\n', 'utf8');
        spawnSync('git', ['add', '.'], { cwd: dir });
        spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });
        const tx = executeTransactionOnDisk(dir, '@rename a.ts x -> y', { subDir: 'src/', useCache: false });
        generateReceipt(dir, { txId: tx.txId, writeFile: true });
        const aud = auditGitPr(dir, { minCoverage: 100 });
        auditFalseUnverified = !aud.ok && aud.counts.unverified === 1;

        // (c) CLI inline --ops expands \n inside string literal
        writeFileSync(join(dir, 'join.ts'), 'export function joinLines(xs: string[]) { return xs.join(","); }\n', 'utf8');
        const rCli = spawnSync(
          process.execPath,
          [CLI_SCRIPT, 'apply', dir, '--ops', '@addparam join.ts joinLines (sep: string = "\\n")', '--json'],
          { encoding: 'utf8', timeout: 10000 }
        );
        cliEscapedNewlineBroken = rCli.status !== 0 && (rCli.stderr + rCli.stdout).includes('Unrecognized TS-Op syntax');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      return {
        reproduced: daemonHung && auditFalseUnverified && cliEscapedNewlineBroken,
        detail: `daemonHung=${daemonHung}, auditFalseUnverified=${auditFalseUnverified}, cliLiteralNewlineBroken=${cliEscapedNewlineBroken}`,
      };
    },
  },
];

let reproducedCount = 0;
let criticalCount = 0;
let highCount = 0;
const summary = [];

for (const c of CASES) {
  let res;
  try {
    res = await c.run();
  } catch (err) {
    res = { reproduced: false, detail: `EXCEPTION: ${err.message}` };
  }
  if (res.reproduced) {
    reproducedCount++;
    if (c.severity === 'CRITICAL') criticalCount++;
    else highCount++;
  }
  summary.push({ id: c.id, severity: c.severity, area: c.area, title: c.title, location: c.location, ...res });
  console.log(`[${res.reproduced ? 'REPRO' : 'MISS '}] ${c.id} (${c.severity}) ${c.title}\n       -> ${res.detail}`);
}

console.log(`\n=== V4 MINIMAL REPROS RESULT ===`);
console.log(`Reproduced: ${reproducedCount}/${CASES.length} (CRITICAL: ${criticalCount}, HIGH: ${highCount})`);

if (reproducedCount !== CASES.length) {
  process.exitCode = 1;
}
