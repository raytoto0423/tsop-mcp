#!/usr/bin/env node
// Gemini-tsop-cli.mjs — v0.5.0 CLI, Local Daemon, Polyglot Op-Protocol v1 (TS/Py/Rust),
// Org Multi-Key Trust Store, Git PR Diff Auditor & 16-Tool MCP Launcher

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ts,
  ENGINE_VERSION,
  DEFAULT_POLICY,
  loadPolicy,
  loadProjectFromDisk,
  buildSymbolMap,
  inspectSymbol,
  executeTransactionOnDisk,
  planTransactionOnDisk,
  generateSigningKeyPair,
  registerTrustedKey,
  revokeTrustedKey,
  listTrustedKeys,
  generateReceipt,
  verifyReceipt,
  verifyAllReceipts,
  undoTransactionOnDisk,
  getTransactionHistory,
  routeEditTask,
} from './Gemini-tsop-engine.mjs';
import {
  getDaemonEndpoint,
  callDaemon,
  getDaemonStatus,
  stopDaemon,
  startDaemonServer,
} from './Gemini-tsop-daemon.mjs';
import {
  detectPythonBinary,
  buildPythonSymbolMap,
  executePythonTransactionOnDisk,
  planPythonTransactionOnDisk,
} from './Gemini-pyop-adapter.mjs';
import {
  detectRustToolchains,
  buildRustSymbolMap,
  executeRustTransactionOnDisk,
  planRustTransactionOnDisk,
} from './Gemini-rsop-adapter.mjs';
import {
  OP_PROTOCOL_VERSION,
  defaultRegistry,
  auditGitPr,
  installGitHook,
} from './Gemini-op-protocol.mjs';
import { startMcpStdioServer } from './Gemini-tsop-mcp.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version || ENGINE_VERSION;
  } catch {
    return ENGINE_VERSION;
  }
})();

// Expand literal "\\n" separators in inline --ops, but keep "\\n" that sits inside a quoted string literal
// (e.g. `(sep: string = "\\n")`). A quote that never closes is treated as an ordinary character.
function expandInlineNewlines(text) {
  const ignore = new Set();
  for (let guard = 0; guard < 64; guard++) {
    let out = '';
    let q = null;
    let qStart = -1;
    let lineStart = true;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '\\' && i + 1 < text.length) {
          out += c + text[i + 1];
          i++;
          continue;
        }
        out += c;
        if (c === q) q = null;
        continue;
      }
      if (!q && lineStart && (text.startsWith('//', i) || c === '#')) {
        // Comment line: copy verbatim up to the next literal "\\n" / real newline so apostrophes in prose never open a quote.
        let j = i;
        while (j < text.length && text[j] !== '\n' && !(text[j] === '\\' && text[j + 1] === 'n')) j++;
        out += text.slice(i, j);
        i = j - 1;
        lineStart = false;
        continue;
      }
      if (c === '/' && text[i + 1] === '/' && i > 0 && /[ \t]/.test(text[i - 1])) {
        // Trailing `// comment` after code: copy verbatim up to the next literal "\\n" / real newline so apostrophes never open a quote.
        let j = i;
        while (j < text.length && text[j] !== '\n' && !(text[j] === '\\' && text[j + 1] === 'n')) j++;
        out += text.slice(i, j);
        i = j - 1;
        lineStart = false;
        continue;
      }
      if (c === '\n') lineStart = true;
      else if (c !== ' ' && c !== '\t') lineStart = false;
      if (c === '/' && text[i + 1] !== '/' && text[i + 1] !== '*') {
        // Regex literal after an operator/open bracket (e.g. `= /'/`): its quotes must not open a string.
        let b = out.length - 1;
        while (b >= 0 && /[ \t]/.test(out[b])) b--;
        if (b >= 0 && /[=(,:?!&|>+\-*%<~;{[]/.test(out[b])) {
          let j = i + 1, inClass = false, closed = false;
          for (; j < text.length; j++) {
            const d = text[j];
            if (d === '\\' && text[j + 1] === 'n') break; // literal \n separator ends the op line
            if (d === '\n') break;
            if (d === '\\') { j++; continue; }
            if (inClass) { if (d === ']') inClass = false; continue; }
            if (d === '[') inClass = true;
            else if (d === '/') { closed = true; break; }
          }
          if (closed) {
            let k = j;
            while (/[a-z]/i.test(text[k + 1] || '')) k++;
            out += text.slice(i, k + 1);
            i = k;
            continue;
          }
        }
      }
      if (c === "'" && !ignore.has(i)) {
        // Rust lifetime / label (`&'a str`, `<'a>`, `'static`): not a string opener.
        const m = /^'([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i, i + 40));
        const prev = text[i - 1];
        const after = m ? text[i + m[0].length] : undefined;
        if (m && after !== "'" && (prev === '&' || prev === '<' || (/[,+:]/.test((text.slice(0, i).match(/(\S)\s*$/) || [])[1] || '') && /^(static|_|[a-z])$/.test(m[1]) && (after === undefined || /[\s,>)+{;\\]/.test(after))))) {
          out += c;
          continue;
        }
      }
      const prefixed = c === "'" && i > 0 && /[A-Za-z0-9]/.test(text[i - 1]) && /(?:^|[^A-Za-z0-9_])(?:[rRbBfFuU]|[rR][bBfF]|[bBfF][rR])$/.test(text.slice(Math.max(0, i - 3), i));
      if ((c === '"' || c === "'" || c === '`') && !ignore.has(i) && !(c === "'" && i > 0 && /[A-Za-z0-9]/.test(text[i - 1]) && !prefixed)) {
        q = c;
        qStart = i;
        out += c;
        continue;
      }
      if (c === '\\' && text[i + 1] === 'n') {
        out += '\n';
        i++;
        lineStart = true;
        continue;
      }
      out += c;
    }
    if (!q) return out;
    ignore.add(qStart);
  }
  return text.replace(/\\n/g, '\n');
}

function printHelp() {
  console.log(`TS-Op CLI & MCP Server (v${PKG_VERSION} · engine v${ENGINE_VERSION}) — Op-Protocol v${OP_PROTOCOL_VERSION} (TS-Op + Py-Op + Rs-Op)
Usage:
  tsop --version | -v
      Print CLI package, engine, and Op-Protocol versions.

  tsop mcp
      Start the JSON-RPC 2.0 MCP server over stdio (16 tools, watcher-accelerated, polyglot).

  tsop daemon <start|status|stop> <projectDir> [--sub <subDir>] [--idle-ms <ms>] [--foreground] [--json]
      Manage the persistent local IPC daemon (sub-5ms warm disk cache via fs.watch).

  tsop op <adapters|detect|map|plan|apply> <projectDir> [--lang <auto|typescript|python|rust>] [--sub <subDir>] [--ops "<ops>" | --file <opsFile>] [--sign] [--write-receipt] [--dry-run] [--json]
      Unified Polyglot Op-Protocol v1 interface (auto-detects TypeScript, Python & Rust).

  tsop rs <map|plan|apply> <projectDir> [--sub <subDir>] [--ops "<ops>" | --file <opsFile>] [--dry-run] [--json]
      Run Op-Protocol v1 Rust compiler-backed adapter (Rs-Op: rustc/cargo check + shared journal & receipts).

  tsop py <map|plan|apply> <projectDir> [--sub <subDir>] [--ops "<ops>" | --file <opsFile>] [--dry-run] [--json]
      Run Op-Protocol v1 Python AST adapter (Py-Op: @rename, @addparam, @move, shared journal & receipts).

  tsop trust <list|add|revoke> <projectDir> [--pubkey <pem>] [--owner <name>] [--role <developer|ci-bot|agent|admin>] [--key-id <id>] [--reason <text>] [--json]
      Manage Enterprise Multi-Key Ed25519 Trust Store (.tsop/trusted-keys.json) & key revocation.

  tsop audit <projectDir> [--base <ref>] [--head <ref>] [--min-coverage <pct>] [--require-signature] [--typecheck] [--md] [--json]
      Audit Git PR/working-tree diff against verified Op-Protocol receipts & enforce coverage % gate.

  tsop hook install <projectDir> [--hook <pre-commit|pre-push>] [--require-signature] [--force] [--json]
      Install Git pre-commit/pre-push receipt verification hook.

  tsop route "<taskDescription>" [--dir <projectDir>] [--sub <subDir>] [--json]
  tsop map <projectDir> [--sub <subDir>] [--daemon] [--json]
  tsop inspect <projectDir> <file> <symbol> [--sub <subDir>] [--daemon] [--json]
  tsop plan <projectDir> (--ops "<ops>" | --file <opsFile>) [--sub <subDir>] [--no-strict] [--daemon] [--json]
  tsop apply <projectDir> (--ops "<ops>" | --file <opsFile>) [--sub <subDir>] [--dry-run] [--no-strict] [--daemon] [--json]
  tsop keygen <projectDir> [--owner <name>] [--role <role>] [--trust] [--force] [--json]
  tsop receipt <projectDir> [--tx <txId>] [--sign] [--privkey <pem>] [--write] [--out <file>] [--md] [--json]
  tsop verify <projectDir> [--all | --tx <txId> | --receipt <file>] [--typecheck] [--pubkey <pem>] [--require-signature] [--md] [--json]
  tsop undo <projectDir> [--tx <txId>] [--force] [--json]
  tsop history <projectDir> [--limit <n>] [--json]
  tsop doctor [projectDir] [--sub <subDir>] [--json]
  tsop init <projectDir> [--all | --skill --cursor --mcp --policy] [--ci] [--json]
`);
}

function parseFlags(args) {
  const pos = [];
  const flags = {};
  const boolFlags = new Set([
    'dry-run',
    'no-strict',
    'json',
    'force',
    'all',
    'skill',
    'cursor',
    'mcp',
    'policy',
    'ci',
    'write',
    'md',
    'typecheck',
    'sign',
    'require-signature',
    'daemon',
    'foreground',
    'trust',
    'write-receipt',
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags[k] = boolFlags.has(k) ? !/^(false|0|no)$/i.test(v) : v;
        continue;
      }
      const key = a.slice(2);
      if (boolFlags.has(key)) {
        flags[key] = true;
      } else if (i + 1 < args.length) {
        flags[key] = args[++i];
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

const GITHUB_ACTION_WORKFLOW = `name: TS-Op Compiler-Verified Refactoring Gate

on:
  pull_request:
    paths:
      - '**.ts'
      - '**.tsx'
      - '**.py'
      - '**.rs'
      - '.tsop/receipts/**'

jobs:
  verify-tsop-receipts:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Verify All TS-Op / Op-Protocol Receipts
        run: |
          npx tsop-mcp verify . --all --typecheck
`;

function scaffoldInit(targetDir, flags) {
  const absTarget = resolve(targetDir);
  mkdirSync(absTarget, { recursive: true });
  const anyExplicit = flags.skill || flags.cursor || flags.mcp || flags.policy || flags.ci;
  const doAll = flags.all || !anyExplicit;

  const created = [];
  const skipped = [];

  const writeSafe = (relPath, content) => {
    const full = join(absTarget, relPath);
    if (existsSync(full) && !flags.force) {
      skipped.push(relPath);
      return;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    created.push(relPath);
  };

  if (doAll || flags.policy) {
    writeSafe('.tsoprc.json', JSON.stringify(DEFAULT_POLICY, null, 2) + '\n');
  }

  if (doAll || flags.skill) {
    const skillTemplate = readFileSync(join(__dirname, 'Gemini-SKILL.md'), 'utf8');
    writeSafe(join('.agents', 'skills', 'tsop', 'SKILL.md'), skillTemplate);
  }

  if (doAll || flags.cursor) {
    const cursorTemplate = readFileSync(join(__dirname, 'Gemini-cursor-rule.mdc'), 'utf8');
    writeSafe(join('.cursor', 'rules', 'tsop.mdc'), cursorTemplate);
  }

  if (doAll || flags.mcp) {
    const mcpEntry = join(__dirname, 'Gemini-tsop-mcp.mjs').replace(/\\/g, '/');
    const mcpJson = {
      mcpServers: {
        tsop: {
          command: 'node',
          args: [mcpEntry],
        },
      },
    };
    writeSafe('.mcp.json', JSON.stringify(mcpJson, null, 2) + '\n');
  }

  if (flags.ci) {
    writeSafe(join('.github', 'workflows', 'tsop-verify.yml'), GITHUB_ACTION_WORKFLOW);
  }

  return { ok: true, targetDir: absTarget, created, skipped };
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === '-v' || cmd === '--version') {
  console.log(`tsop-mcp v${PKG_VERSION} (engine v${ENGINE_VERSION}, Op-Protocol v${OP_PROTOCOL_VERSION})`);
  process.exit(0);
}
if (!cmd || cmd === '-h' || cmd === '--help') {
  printHelp();
  process.exit(0);
}

if (cmd === 'mcp') {
  startMcpStdioServer();
} else {
  async function tryDaemonOrDirect(useDaemon, dir, subDir, method, params, fallbackFn) {
  if (useDaemon) {
    const endpoint = getDaemonEndpoint(dir, subDir || '');
    try {
      const res = await callDaemon(endpoint, method, { rootDir: resolve(dir), subDir, ...params }, 30000);
      return { ...res, viaDaemon: true };
    } catch {
      // Transparent fallback to direct execution if daemon is not running
    }
  }
  return fallbackFn();
}

async function runCli() {
  const { pos, flags } = parseFlags(rest);
  try {
    if (cmd === 'daemon') {
      const subCmd = pos[0];
      const dir = pos[1] || '.';
      if (subCmd === 'status') {
        const res = await getDaemonStatus(dir, flags.sub || '');
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[TS-Op Daemon] running=${res.running} endpoint=${res.endpoint}${res.pid ? ` pid=${res.pid} mem=${res.memoryMB}MB reqs=${res.requestCount}` : ''}`);
      } else if (subCmd === 'stop') {
        const res = await stopDaemon(dir, flags.sub || '');
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[TS-Op Daemon] stopped=${res.stopped} endpoint=${res.endpoint}${res.error ? ` (${res.error})` : ''}`);
      } else if (subCmd === 'start') {
        if (flags.foreground) {
          const info = await startDaemonServer({
            rootDir: dir,
            subDir: flags.sub,
            idleMs: flags['idle-ms'] ? Number(flags['idle-ms']) : 900000,
          });
          console.log(JSON.stringify({ ok: true, pid: process.pid, endpoint: info.endpoint, warmupMs: info.warmupMs, fileCount: info.fileCount }));
          return;
        }
        const daemonScript = join(__dirname, 'Gemini-tsop-daemon.mjs');
        const spawnArgs = [daemonScript, '--root', resolve(dir)];
        if (flags.sub) spawnArgs.push('--sub', flags.sub);
        if (flags['idle-ms']) spawnArgs.push('--idle-ms', String(flags['idle-ms']));
        const child = spawn(process.execPath, spawnArgs, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const ready = await new Promise((resolveReady, rejectReady) => {
          let buf = '';
          let errBuf = '';
          const t = setTimeout(() => rejectReady(new Error('Daemon startup timed out')), 15000);
          child.stdout.on('data', (d) => {
            buf += d.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              clearTimeout(t);
              try {
                resolveReady(JSON.parse(buf.slice(0, nl)));
              } catch (e) {
                rejectReady(e);
              }
            }
          });
          child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
          child.once('exit', (code) => {
            clearTimeout(t);
            rejectReady(new Error(`Daemon exited early (code ${code}): ${errBuf.trim()}`));
          });
        });
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        if (flags.json) console.log(JSON.stringify(ready, null, 2));
        else console.log(`[TS-Op Daemon] started pid=${ready.pid} endpoint=${ready.endpoint} files=${ready.fileCount} warmup=${ready.warmupMs}ms`);
      } else {
        throw new Error('Usage: daemon <start|status|stop> <projectDir> [--sub <subDir>] [--idle-ms <ms>] [--foreground]');
      }
      return;
    } else if (cmd === 'keygen') {
      const dir = pos[0] || '.';
      const res = generateSigningKeyPair(dir, {
        writeFiles: true,
        force: !!flags.force,
        owner: flags.owner || null,
        role: flags.role || 'developer',
        registerTrust: !!flags.trust || !!flags.owner,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`[TS-Op Keygen] ${res.message}\n  Public:  ${res.publicKeyPath}\n  Private: ${res.privateKeyPath}`);
      return;
    } else if (cmd === 'trust') {
      const subCmd = pos[0];
      const dir = pos[1] || '.';
      if (subCmd === 'list') {
        const res = listTrustedKeys(dir);
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Op-Protocol Trust Store] total=${res.totalKeys} active=${res.activeKeys} revoked=${res.revokedKeys}`);
          for (const k of res.keys) {
            console.log(`  ${k.keyId} | ${k.status.toUpperCase()} | ${k.owner} (${k.role}) | added=${k.addedAt}`);
          }
        }
      } else if (subCmd === 'add') {
        const res = registerTrustedKey(dir, {
          publicKeyPath: flags.pubkey,
          owner: flags.owner || 'developer',
          role: flags.role || 'developer',
        });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[Op-Protocol Trust Store] Registered keyId=${res.keyId} owner=${res.owner} role=${res.role}`);
      } else if (subCmd === 'revoke') {
        const keyId = flags['key-id'] || pos[2];
        if (!keyId) throw new Error('Usage: trust revoke <projectDir> --key-id <id> [--reason <text>]');
        const res = revokeTrustedKey(dir, keyId, flags.reason || 'revoked via CLI');
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[Op-Protocol Trust Store] ${res.ok ? `Revoked keyId=${res.keyId} (${res.owner})` : res.error}`);
        if (!res.ok) process.exit(1);
      } else {
        throw new Error('Usage: trust <list|add|revoke> <projectDir> [--pubkey <pem>] [--owner <name>] [--role <role>] [--key-id <id>]');
      }
      return;
    } else if (cmd === 'audit') {
      const dir = pos[0] || '.';
      const res = auditGitPr(dir, {
        baseRef: flags.base || null,
        headRef: flags.head || 'HEAD',
        requireSignature: !!flags['require-signature'],
        minCoverage: flags['min-coverage'] ? Number(flags['min-coverage']) : 0,
        typecheck: !!flags.typecheck,
      });
      if (flags.md) console.log(res.markdownReport || res.message || res.error);
      else if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`[Op-Protocol Audit] ${res.message || res.error}`);
      if (!res.ok) process.exit(1);
      return;
    } else if (cmd === 'hook') {
      const subCmd = pos[0];
      const dir = pos[1] || '.';
      if (subCmd !== 'install') throw new Error('Usage: hook install <projectDir> [--hook pre-commit|pre-push] [--require-signature] [--force]');
      const res = installGitHook(dir, {
        hook: flags.hook || 'pre-commit',
        requireSignature: !!flags['require-signature'],
        force: !!flags.force,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`[Op-Protocol Hook] ${res.message || res.error}`);
      if (!res.ok) process.exit(1);
      return;
    } else if (cmd === 'rs') {
      const subCmd = pos[0];
      const dir = pos[1];
      if (!subCmd || !dir) throw new Error('Usage: rs <map|plan|apply> <projectDir> [--sub <subDir>] [--ops "<ops>" | --file <opsFile>]');
      if (subCmd === 'map') {
        const res = buildRustSymbolMap(dir, { subDir: flags.sub });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Rs-Op Map] files=${res.fileCount} symbols=${res.symbolCount} compression=${res.compressionRatioPct}% elapsed=${res.elapsedMs}ms`);
          console.log('---');
          console.log(res.mapText);
        }
      } else if (subCmd === 'plan' || subCmd === 'apply') {
        let ops = flags.ops;
        const opsFromFile = !ops && !!flags.file;
        if (!ops && flags.file) ops = readFileSync(flags.file, 'utf8');
        if (!ops) throw new Error('Provide --ops "<commands>" or --file <path>');
        // Only expand literal \\n escapes for inline --ops that contain no real newline; file contents are taken verbatim.
        if (!opsFromFile && !ops.includes('\n')) ops = expandInlineNewlines(ops);
        const res =
          subCmd === 'plan'
            ? planRustTransactionOnDisk(dir, ops, { subDir: flags.sub, strictCheck: flags['no-strict'] ? false : undefined })
            : executeRustTransactionOnDisk(dir, ops, {
                subDir: flags.sub,
                dryRun: !!flags['dry-run'],
                strictCheck: flags['no-strict'] ? false : undefined,
              });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Rs-Op ${subCmd === 'plan' ? 'Plan' : 'Apply'}] ok=${res.ok} txId=${res.txId || '-'} files=${res.changedFiles?.length ?? res.blastRadius?.changedFileCount ?? 0} elapsed=${res.elapsedMs}ms`);
          if (res.message) console.log(`  ${res.message}`);
          if (res.diff) console.log(res.diff);
        }
        if (!res.ok) process.exit(1);
      } else {
        throw new Error(`Unknown rs subcommand: ${subCmd}`);
      }
      return;
    } else if (cmd === 'op') {
      const subCmd = pos[0];
      const dir = pos[1] || '.';
      if (subCmd === 'adapters') {
        const adapters = defaultRegistry.listAdapters();
        if (flags.json) console.log(JSON.stringify({ ok: true, protocolVersion: OP_PROTOCOL_VERSION, adapters }, null, 2));
        else {
          console.log(`[Op-Protocol v${OP_PROTOCOL_VERSION}] Registered Adapters (${adapters.length}):`);
          for (const a of adapters) {
            console.log(`  - ${a.id} (${a.extensions.join(', ')}) :: ${a.available ? `READY (${a.runtimeVersion})` : 'UNAVAILABLE'}`);
          }
        }
      } else if (subCmd === 'detect') {
        const res = defaultRegistry.detectProjectLanguages(dir, { subDir: flags.sub });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Op-Protocol Detect] ${res.rootDir}:`);
          for (const l of res.languages) {
            console.log(`  - ${l.language}: ${l.fileCount} file(s) [${l.available ? l.runtimeVersion : 'unavailable'}]`);
          }
        }
      } else if (subCmd === 'map') {
        const res = defaultRegistry.mapPolyglot(dir, { language: flags.lang || 'auto', subDir: flags.sub });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(res.combinedMapText || res.mapText || res.symbolMap);
      } else if (subCmd === 'plan' || subCmd === 'apply') {
        let ops = flags.ops;
        const opsFromFile = !ops && !!flags.file;
        if (!ops && flags.file) ops = readFileSync(flags.file, 'utf8');
        if (!ops) throw new Error('Provide --ops "<commands>" or --file <path>');
        // Only expand literal \\n escapes for inline --ops that contain no real newline; file contents are taken verbatim.
        if (!opsFromFile && !ops.includes('\n')) ops = expandInlineNewlines(ops);
        const res =
          subCmd === 'plan'
            ? defaultRegistry.planPolyglot(dir, ops, { language: flags.lang || 'auto', subDir: flags.sub, strictCheck: flags['no-strict'] ? false : undefined })
            : defaultRegistry.applyPolyglot(dir, ops, {
                language: flags.lang || 'auto',
                subDir: flags.sub,
                dryRun: !!flags['dry-run'],
                strictCheck: flags['no-strict'] ? false : undefined,
                sign: !!flags.sign,
                writeReceipt: !!flags['write-receipt'] || !!flags.sign,
              });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[Op-Protocol ${subCmd}] lang=${res.language} ok=${res.ok} txId=${res.txId || '-'} elapsed=${res.elapsedMs}ms`);
        if (!res.ok) process.exit(1);
      } else {
        throw new Error('Usage: op <adapters|detect|map|plan|apply> <projectDir> [--lang auto|typescript|python|rust]');
      }
      return;
    } else if (cmd === 'py') {
      const subCmd = pos[0];
      const dir = pos[1];
      if (!subCmd || !dir) throw new Error('Usage: py <map|plan|apply> <projectDir> [--sub <subDir>] [--ops "<ops>" | --file <opsFile>]');
      if (subCmd === 'map') {
        const res = buildPythonSymbolMap(dir, { subDir: flags.sub });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Py-Op Map] files=${res.fileCount} compression=${res.compressionPct}% elapsed=${res.elapsedMs}ms`);
          console.log('---');
          console.log(res.symbolMap);
        }
      } else if (subCmd === 'plan' || subCmd === 'apply') {
        let ops = flags.ops;
        const opsFromFile = !ops && !!flags.file;
        if (!ops && flags.file) ops = readFileSync(flags.file, 'utf8');
        if (!ops) throw new Error('Provide --ops "<commands>" or --file <path>');
        // Only expand literal \\n escapes for inline --ops that contain no real newline; file contents are taken verbatim.
        if (!opsFromFile && !ops.includes('\n')) ops = expandInlineNewlines(ops);
        const res = subCmd === 'plan'
          ? planPythonTransactionOnDisk(dir, ops, { subDir: flags.sub, strictCheck: flags['no-strict'] ? false : undefined })
          : executePythonTransactionOnDisk(dir, ops, {
              subDir: flags.sub,
              dryRun: !!flags['dry-run'],
              strictCheck: flags['no-strict'] ? false : undefined,
            });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else {
          console.log(`[Py-Op ${subCmd === 'plan' ? 'Plan' : 'Apply'}] ok=${res.ok} txId=${res.txId || '-'} files=${res.changedFiles?.length ?? res.blastRadius?.changedFileCount ?? 0} elapsed=${res.elapsedMs}ms`);
          if (res.message) console.log(`  ${res.message}`);
          if (res.diff) console.log(res.diff);
        }
        if (!res.ok) process.exit(1);
      } else {
        throw new Error(`Unknown py subcommand: ${subCmd}`);
      }
      return;
    } else if (cmd === 'route') {
      const task = pos.join(' ').trim();
      if (!task) throw new Error('Usage: route "<taskDescription>" [--dir <projectDir>] [--sub <subDir>]');
      let stats = {};
      if (flags.dir) {
        const proj = loadProjectFromDisk(flags.dir, { subDir: flags.sub });
        const map = buildSymbolMap(proj.files);
        stats = { fileCount: map.fileCount, mapTokensEst: map.mapTokensEst, sourceTokensEst: map.sourceTokensEst };
      }
      const res = routeEditTask(task, stats);
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`[TS-Op Route] mode=${res.recommendedMode} (confidence=${res.confidence})`);
        console.log(`  Suggested Ops: ${res.suggestedOps.join(', ') || '(none - use Search-Replace)'}`);
        console.log(`  Reason: ${res.reason}`);
        console.log(
          `  Est Output Tokens: TS-Op ≈ ${res.estimatedTokens.tsopOutputEst} vs SR ≈ ${res.estimatedTokens.searchReplaceOutputEst} (savings ${res.estimatedTokens.estimatedOutputSavingsPct}%)`
        );
      }
    } else if (cmd === 'map') {
      const dir = pos[0];
      if (!dir) throw new Error('Missing <projectDir>');
      const res = await tryDaemonOrDirect(!!flags.daemon, dir, flags.sub, 'map', {}, () => {
        const proj = loadProjectFromDisk(dir, { subDir: flags.sub });
        return buildSymbolMap(proj.files);
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[TS-Op Map] files=${res.fileCount} | fullSource≈${res.sourceTokensEst} tok -> map≈${res.mapTokensEst} tok (${(
            res.compressionRatio * 100
          ).toFixed(1)}% size)${res.viaDaemon ? ' [daemon]' : ''}`
        );
        console.log('---');
        console.log(res.mapText);
      }
    } else if (cmd === 'inspect') {
      const [dir, file, symbol] = pos;
      if (!dir || !file || !symbol) throw new Error('Usage: inspect <projectDir> <file> <symbol>');
      const info = await tryDaemonOrDirect(!!flags.daemon, dir, flags.sub, 'inspect', { file, symbol }, () => {
        const proj = loadProjectFromDisk(dir, { subDir: flags.sub });
        return inspectSymbol(proj.files, file, symbol, proj.compilerOptions);
      });
      if (flags.json) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(
          `[TS-Op Inspect] ${info.file} :: ${info.symbol} (${info.referenceCount} refs across ${info.affectedFiles.length} files)`
        );
        console.log('--- Declaration ---');
        console.log(info.source);
        console.log('--- References ---');
        for (const r of info.references) {
          console.log(`  ${r.isDefinition ? '[DEF]' : '[REF]'} ${r.file}:${r.line}  ${r.preview}`);
        }
      }
    } else if (cmd === 'apply') {
      const dir = pos[0];
      if (!dir) throw new Error('Missing <projectDir>');
      let ops = flags.ops;
      const opsFromFile = !ops && !!flags.file;
      if (!ops && flags.file) ops = readFileSync(flags.file, 'utf8');
      if (!ops) throw new Error('Provide --ops "<commands>" or --file <path>');
      // Only expand literal \\n escapes for inline --ops that contain no real newline; file contents are taken verbatim.
        if (!opsFromFile && !ops.includes('\n')) ops = expandInlineNewlines(ops);
      const res = await tryDaemonOrDirect(
        !!flags.daemon,
        dir,
        flags.sub,
        'apply',
        { ops, dryRun: !!flags['dry-run'], strictCheck: flags['no-strict'] ? false : undefined },
        () =>
          executeTransactionOnDisk(dir, ops, {
            subDir: flags.sub,
            dryRun: !!flags['dry-run'],
            strictCheck: flags['no-strict'] ? false : undefined,
          })
      );
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[TS-Op Apply] ok=${res.ok} txId=${res.txId || '-'} applied=${res.applied} dryRun=${res.dryRun} rolledBack=${res.rolledBack} elapsed=${res.elapsedMs}ms`
        );
        console.log(`  Changed files (${res.changedFiles.length}): ${res.changedFiles.join(', ') || '(none)'}`);
        console.log(
          `  Tokens: TS-Op ≈ ${res.metrics.tsopTokensEst} tok vs Search-Replace ≈ ${res.metrics.searchReplaceOutputTokensEst} tok (saved ${res.metrics.outputTokenSavingsPct}%)`
        );
        if (res.policyViolations?.length) {
          console.log('  Policy Violations:');
          for (const v of res.policyViolations) console.log(`    - ${v}`);
        }
        if (res.newTypeErrors?.length) {
          console.log('  New TypeScript Errors:');
          for (const e of res.newTypeErrors) console.log(`    - ${e}`);
        }
        if (res.warnings?.length) {
          console.log('  Warnings:');
          for (const w of res.warnings) console.log(`    - ${w}`);
        }
        if (res.diff) {
          console.log('--- Unified Diff ---');
          console.log(res.diff);
        }
      }
      if (!res.ok) process.exit(1);
    } else if (cmd === 'undo') {
      const dir = pos[0];
      if (!dir) throw new Error('Usage: undo <projectDir> [--tx <txId>] [--force]');
      const res = undoTransactionOnDisk(dir, { txId: flags.tx, force: !!flags.force });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`[TS-Op Undo] ${res.message}`);
      } else {
        console.error(`[TS-Op Undo Failed] ${res.error}`);
        if (res.conflicts?.length) {
          for (const c of res.conflicts) console.error(`  - ${c.file}: ${c.reason}`);
        }
      }
      if (!res.ok) process.exit(1);
    } else if (cmd === 'history') {
      const dir = pos[0];
      if (!dir) throw new Error('Usage: history <projectDir> [--limit <n>]');
      const res = getTransactionHistory(dir, { limit: flags.limit ? Number(flags.limit) : 20 });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[TS-Op History] total=${res.totalTransactions} active=${res.activeTransactions} savedOutTok≈${res.totalSavedOutputTokens} filesTouched=${res.totalFilesTouched} avgMs=${res.avgElapsedMs}ms`
        );
        for (const tx of res.transactions) {
          const opsSummary = tx.ops.map((o) => `@${o.op}`).join(', ');
          console.log(
            `  ${tx.txId} | ${tx.timestamp} | ${tx.undone ? '[UNDONE]' : '[ACTIVE]'} | ${opsSummary} | ${tx.changedFiles.length} files | saved ${tx.metrics?.outputTokenSavingsPct ?? 0}%`
          );
        }
      }
    } else if (cmd === 'plan') {
      const dir = pos[0];
      if (!dir) throw new Error('Missing <projectDir>');
      let ops = flags.ops;
      const opsFromFile = !ops && !!flags.file;
      if (!ops && flags.file) ops = readFileSync(flags.file, 'utf8');
      if (!ops) throw new Error('Provide --ops "<commands>" or --file <path>');
      // Only expand literal \\n escapes for inline --ops that contain no real newline; file contents are taken verbatim.
        if (!opsFromFile && !ops.includes('\n')) ops = expandInlineNewlines(ops);
      const res = await tryDaemonOrDirect(
        !!flags.daemon,
        dir,
        flags.sub,
        'plan',
        { ops, strictCheck: flags['no-strict'] ? false : undefined },
        () =>
          planTransactionOnDisk(dir, ops, {
            subDir: flags.sub,
            strictCheck: flags['no-strict'] ? false : undefined,
          })
      );
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[TS-Op Plan] canApply=${res.canApply} risk=${res.riskLevel} files=${res.blastRadius.changedFileCount} (+${res.blastRadius.linesAdded}/-${res.blastRadius.linesRemoved}) elapsed=${res.elapsedMs}ms${res.viaDaemon ? ' [daemon]' : ''}`
        );
        console.log(`  ${res.message}`);
        for (const fi of res.blastRadius.fileImpacts) {
          console.log(`  - ${fi.file}: ${fi.hunks} hunk(s), +${fi.added}/-${fi.removed}`);
        }
        if (res.policyViolations?.length) {
          console.log('  Policy Violations:');
          for (const v of res.policyViolations) console.log(`    - ${v}`);
        }
        if (res.newTypeErrors?.length) {
          console.log('  New TypeScript Errors:');
          for (const e of res.newTypeErrors) console.log(`    - ${e}`);
        }
        if (res.warnings?.length) {
          console.log('  Warnings:');
          for (const w of res.warnings) console.log(`    - ${w}`);
        }
      }
      if (!res.ok) process.exit(1);
    } else if (cmd === 'receipt') {
      const dir = pos[0];
      if (!dir) throw new Error('Usage: receipt <projectDir> [--tx <txId>] [--sign] [--privkey <pem>] [--write] [--out <file>] [--md]');
      const res = generateReceipt(dir, {
        txId: flags.tx,
        writeFile: !!flags.write,
        outPath: flags.out,
        sign: !!flags.sign,
        privateKeyPath: flags.privkey,
        allowExternalPaths: true,
      });
      if (!res.ok) {
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.error(`[TS-Op Receipt Error] ${res.error}`);
        process.exit(1);
      }
      if (flags.md) {
        console.log(res.markdown);
      } else if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[TS-Op Receipt] txId=${res.receipt.txId} lang=${res.receipt.language} signed=${res.signed ? 'Ed25519' : 'no'} sha256=${res.receipt.receiptHash.slice(0, 16)}...`
        );
        console.log(`  Files (${res.receipt.changedFiles.length}): ${res.receipt.changedFiles.join(', ')}`);
        if (res.savedPath) console.log(`  Saved to: ${res.savedPath}`);
      }
    } else if (cmd === 'verify') {
      const dir = pos[0];
      if (!dir) throw new Error('Usage: verify <projectDir> [--all | --tx <txId> | --receipt <file>] [--typecheck] [--pubkey <pem>] [--require-signature]');
      if (flags.all) {
        const res = verifyAllReceipts(dir, {
          typecheck: !!flags.typecheck,
          publicKeyPath: flags.pubkey,
          allowExternalPaths: true,
          requireSignature: !!flags['require-signature'],
        });
        if (flags.md) console.log(res.markdownSummary || res.message);
        else if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`[TS-Op Verify All] ${res.message}`);
        if (!res.ok) process.exit(1);
      } else {
        const res = verifyReceipt(dir, {
          txId: flags.tx,
          receiptPath: flags.receipt,
          typecheck: !!flags.typecheck,
          publicKeyPath: flags.pubkey,
          allowExternalPaths: true,
          requireSignature: !!flags['require-signature'],
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`[TS-Op Verify] status=${res.status} sig=${res.signatureStatus || '-'} :: ${res.message || res.error}`);
          if (res.drifts?.length) {
            for (const d of res.drifts) console.error(`  - DRIFT ${d.file}: ${d.reason}`);
          }
          if (res.typecheckResult && !res.typecheckResult.ok) {
            for (const e of res.typecheckResult.errors) console.error(`  - TSC ${e}`);
          }
          for (const w of res.typecheckResult?.warnings || []) console.error(`  - NOTE ${w}`);
        }
        if (!res.ok) process.exit(1);
      }
    } else if (cmd === 'doctor') {
      const dir = resolve(pos[0] || '.');
      const policy = loadPolicy(dir);
      const daemonSt = await getDaemonStatus(dir, flags.sub || '');
      const rustTc = detectRustToolchains();
      const trustInfo = listTrustedKeys(dir);
      const checks = {
        packageVersion: PKG_VERSION,
        engineVersion: ENGINE_VERSION,
        protocolVersion: OP_PROTOCOL_VERSION,
        nodeVersion: process.version,
        tsVersion: ts.version,
        pythonBinary: detectPythonBinary(),
        rustVersion: rustTc.rustcVersion,
        adapters: defaultRegistry.listAdapters(),
        targetDir: dir,
        hasTsconfig: existsSync(join(dir, 'tsconfig.json')),
        hasPolicy: existsSync(join(dir, '.tsoprc.json')),
        hasSigningPubKey: existsSync(join(dir, '.tsop', 'keys', 'tsop.pub.pem')),
        trustedKeysActive: trustInfo.activeKeys,
        trustedKeysRevoked: trustInfo.revokedKeys,
        hasSkill: existsSync(join(dir, '.agents', 'skills', 'tsop', 'SKILL.md')),
        hasCursorRule: existsSync(join(dir, '.cursor', 'rules', 'tsop.mdc')),
        hasMcpConfig: existsSync(join(dir, '.mcp.json')),
        hasCiWorkflow: existsSync(join(dir, '.github', 'workflows', 'tsop-verify.yml')),
        daemonRunning: daemonSt.running,
        policy,
      };
      let tsFileCount = 0;
      try {
        const proj = loadProjectFromDisk(dir, { subDir: flags.sub });
        tsFileCount = Object.keys(proj.files).length;
      } catch {
        tsFileCount = 0;
      }
      const hist = getTransactionHistory(dir, { limit: 5 });
      const report = {
        ok: true,
        ...checks,
        tsFileCount,
        transactions: hist.totalTransactions,
        activeTransactions: hist.activeTransactions,
        totalSavedOutputTokens: hist.totalSavedOutputTokens,
      };
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`[TS-Op Doctor] engine=v${report.engineVersion} | node=${report.nodeVersion} | typescript=v${report.tsVersion} | python=${report.pythonBinary || 'not-found'}`);
        console.log(`  Target: ${report.targetDir} (${report.tsFileCount} TS files detected) | daemon=${report.daemonRunning ? 'RUNNING' : 'OFF'}`);
        console.log(
          `  Config: tsconfig=${report.hasTsconfig ? 'OK' : 'MISSING'} | .tsoprc=${report.hasPolicy ? 'OK' : 'DEFAULT'} | ed25519=${report.hasSigningPubKey ? 'OK' : '-'} | skill=${report.hasSkill ? 'OK' : '-'} | cursor=${report.hasCursorRule ? 'OK' : '-'} | mcp=${report.hasMcpConfig ? 'OK' : '-'} | ci=${report.hasCiWorkflow ? 'OK' : '-'}`
        );
        console.log(
          `  Journal: ${report.transactions} tx(s) (${report.activeTransactions} active), saved ≈ ${report.totalSavedOutputTokens} output tok`
        );
      }
    } else if (cmd === 'init') {
      const dir = pos[0] || '.';
      const res = scaffoldInit(dir, flags);
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`[TS-Op Init] target=${res.targetDir}`);
        console.log(`  Created (${res.created.length}): ${res.created.join(', ') || '(none)'}`);
        if (res.skipped.length) console.log(`  Skipped existing (${res.skipped.length}): ${res.skipped.join(', ')}`);
      }
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } catch (err) {
    console.error(`[TS-Op Error] ${err.message}`);
    process.exit(1);
  }
}
runCli();
}
