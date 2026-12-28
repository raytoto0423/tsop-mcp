#!/usr/bin/env node
// Gemini-tsop-mcp.mjs — v0.5.0 Model Context Protocol (MCP) JSON-RPC 2.0 over stdio server
// Zero external runtime deps beyond TypeScript compiler API (+ stdlib Python / rustc for polyglot).
// Watcher-accelerated disk cache + 16 tools (TS-Op + Py-Op + Rs-Op + Polyglot SDK + Git PR Auditor).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_VERSION,
  loadProjectFromDisk,
  buildSymbolMap,
  inspectSymbol,
  getOrCreateSession,
  executeTransactionOnDisk,
  planTransactionOnDisk,
  generateSigningKeyPair,
  generateReceipt,
  verifyReceipt,
  verifyAllReceipts,
  undoTransactionOnDisk,
  getTransactionHistory,
  routeEditTask,
} from './Gemini-tsop-engine.mjs';
import {
  buildPythonSymbolMap,
  executePythonTransactionOnDisk,
} from './Gemini-pyop-adapter.mjs';
import {
  defaultRegistry,
  auditGitPr,
} from './Gemini-op-protocol.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version || ENGINE_VERSION;
  } catch {
    return ENGINE_VERSION;
  }
})();

const SERVER_INFO = {
  name: 'tsop-mcp',
  version: PKG_VERSION,
};

const TOOLS = [
  {
    name: 'tsop_route',
    description:
      'Classify a TypeScript coding task as "tsop" (multi-file structural refactor), "hybrid", or "search-replace" (pure single-function logic) with transparent token-cost comparison. Call first to avoid unnecessary symbol-map input overhead.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Natural-language description of the planned edit.' },
        projectDir: { type: 'string', description: 'Optional path to measure actual file count & symbol map size.' },
        subDir: { type: 'string', description: 'Optional subdirectory (e.g. "src").' },
      },
      required: ['task'],
    },
  },
  {
    name: 'tsop_map',
    description:
      'Generate an ultra-compact semantic symbol map of a TypeScript repository (~6% of full source size). Use instead of reading all files when planning structural changes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory (e.g. "src" or "source").' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_inspect',
    description:
      'Surgically inspect a symbol (top-level, Class.member, Interface.prop, Type.prop, or Enum.member): returns its exact declaration source and all project-wide references via cached ts.LanguageService.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
        file: { type: 'string', description: 'Relative file path inside projectDir/subDir.' },
        symbol: { type: 'string', description: 'Symbol name (e.g. "TimeoutError", "Options.retry", "Client.send").' },
      },
      required: ['projectDir', 'file', 'symbol'],
    },
  },
  {
    name: 'tsop_apply',
    description:
      'Execute a batch of TS-Op semantic commands atomically with persistent incremental tsc check, policy guardrails (.tsoprc.json), transaction journal, and auto-rollback. Supported commands:\n' +
      '  @rename <file> <Symbol|Class.m|Interface.p|Type.p|Enum.m> -> <NewName>\n' +
      '  @addparam <file> <Func|Class.method|Class.constructor> (<param>: <Type>) [call:<argExpr>]\n' +
      '  @dropparam <file> <Func|Class.method|Class.constructor> <paramName>\n' +
      '  @reorderparam <file> <Func|Class.method|Class.constructor> <p1,p2,...>\n' +
      '  @move <fromFile> <Symbol> -> <toFile>\n' +
      '  @organize <file|*>\n' +
      '  @replace <file> <Symbol|Class.member>\\n<<<\\n<valid TS code>\\n>>>',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
        ops: { type: 'string', description: 'One or more TS-Op commands separated by newlines.' },
        dryRun: { type: 'boolean', description: 'Preview diff, tsc check, and token savings without modifying disk.' },
        strictCheck: { type: 'boolean', description: 'Abort and roll back on any new tsc error (default: true).' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_rename',
    description:
      'Safely rename any symbol (function, class, interface, type, enum, variable, Class.member, Interface.prop, Type.prop, Enum.member) across the entire project with atomic tsc verification.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        subDir: { type: 'string' },
        file: { type: 'string', description: 'Relative file path declaring the symbol.' },
        oldName: { type: 'string', description: 'Current symbol name (supports Parent.member).' },
        newName: { type: 'string', description: 'New valid TypeScript identifier.' },
        dryRun: { type: 'boolean' },
        strictCheck: { type: 'boolean' },
      },
      required: ['projectDir', 'file', 'oldName', 'newName'],
    },
  },
  {
    name: 'tsop_signature',
    description:
      'Add, drop, or reorder function/method/constructor parameters and propagate argument updates to every call site across the project with atomic tsc verification.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        subDir: { type: 'string' },
        action: { type: 'string', enum: ['add', 'drop', 'reorder'] },
        file: { type: 'string' },
        funcName: { type: 'string', description: 'Function name, Class.method, or Class.constructor.' },
        paramDecl: { type: 'string', description: 'For action="add": e.g. "strict: boolean = false".' },
        callArg: { type: 'string', description: 'For action="add": argument passed to call sites ("_" to skip).' },
        paramName: { type: 'string', description: 'For action="drop": parameter name to remove.' },
        paramOrder: { type: 'string', description: 'For action="reorder": comma-separated new parameter order (e.g. "b, a").' },
        dryRun: { type: 'boolean' },
        strictCheck: { type: 'boolean' },
      },
      required: ['projectDir', 'action', 'file', 'funcName'],
    },
  },
  {
    name: 'tsop_move',
    description:
      'Move a top-level TypeScript symbol (function, class, interface, type, enum, const) to another existing or new file, auto-transferring dependencies and updating all cross-file imports & barrel re-exports.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        subDir: { type: 'string' },
        fromFile: { type: 'string', description: 'Relative source file path.' },
        symbol: { type: 'string', description: 'Top-level symbol name to move.' },
        toFile: { type: 'string', description: 'Relative destination file path (created if new).' },
        dryRun: { type: 'boolean' },
        strictCheck: { type: 'boolean' },
      },
      required: ['projectDir', 'fromFile', 'symbol', 'toFile'],
    },
  },
  {
    name: 'tsop_undo',
    description:
      'Safely roll back the latest (or specified txId) TS-Op transaction from .tsop/journal.jsonl. Detects external user edits via SHA-256 hash verification before restoring.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        txId: { type: 'string', description: 'Optional specific transaction ID to undo (defaults to latest active).' },
        force: { type: 'boolean', description: 'Override conflict check if files were edited externally.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_history',
    description:
      'Inspect recent TS-Op transactions and cumulative token savings / latency telemetry from .tsop/journal.jsonl.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        limit: { type: 'number', description: 'Max transactions to return (default: 20).' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_plan',
    description:
      'Simulate a batch of TS-Op commands without modifying disk: returns blast radius (affected files, hunk counts), risk level (LOW/MEDIUM/HIGH/BLOCKED), policy pre-check, tsc error delta, and token savings.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
        ops: { type: 'string', description: 'One or more TS-Op commands separated by newlines.' },
        strictCheck: { type: 'boolean' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_verify',
    description:
      'Generate, Ed25519-sign, or cryptographically verify tamper-evident PR Verification Receipts (single or batch --all across TS-Op & Py-Op transactions).',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the project root.' },
        mode: {
          type: 'string',
          enum: ['verify', 'generate', 'verify_all', 'keygen'],
          description: '"verify" (default), "generate" (create receipt), "verify_all" (batch CI gate), or "keygen" (generate Ed25519 key pair).',
        },
        txId: { type: 'string', description: 'Optional transaction ID (defaults to latest active).' },
        receiptPath: { type: 'string', description: 'Optional path to an external receipt JSON file.' },
        writeFile: { type: 'boolean', description: 'When mode="generate", save receipt to .tsop/receipts/<txId>.json.' },
        sign: { type: 'boolean', description: 'When mode="generate", sign receipt with Ed25519 private key.' },
        requireSignature: { type: 'boolean', description: 'When verifying, fail if receipt lacks a valid Ed25519 signature.' },
        typecheck: { type: 'boolean', description: 'When verifying, also re-run incremental tsc check.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_py_map',
    description:
      'Op-Protocol v1 Python adapter: generate a compact AST-parsed symbol map for a Python repository (zero external pip deps).',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the Python project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_py_apply',
    description:
      'Op-Protocol v1 Python AST semantic refactoring (@rename, @addparam, @move) with atomic Python compile verification, shared journal, and Ed25519-verifiable receipts.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the Python project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
        ops: { type: 'string', description: 'Py-Op commands (@rename, @addparam, @move) separated by newlines.' },
        dryRun: { type: 'boolean', description: 'Preview diff & syntax check without writing to disk.' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_poly_map',
    description:
      'Op-Protocol v1 Universal Polyglot Mapper: auto-detects TypeScript, Python, and Rust files in a monorepo and returns compact compiler/AST symbol maps in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the polyglot repository root.' },
        language: { type: 'string', enum: ['auto', 'typescript', 'python', 'rust'], description: 'Language filter or "auto" (default).' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_poly_apply',
    description:
      'Op-Protocol v1 Universal Polyglot Refactoring Engine: auto-routes TypeScript (tsc), Python (ast/compile), or Rust (rustc/cargo) semantic ops (@rename, @addparam, @move) with atomic compiler rollback and optional one-shot Ed25519 receipt signing.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the repository root.' },
        language: { type: 'string', enum: ['auto', 'typescript', 'python', 'rust'], description: 'Target language or "auto" (inferred from file extensions in ops).' },
        subDir: { type: 'string', description: 'Optional subdirectory.' },
        ops: { type: 'string', description: 'Op-Protocol v1 commands separated by newlines.' },
        dryRun: { type: 'boolean', description: 'Simulate without mutating disk.' },
        sign: { type: 'boolean', description: 'Automatically issue and Ed25519-sign a PR verification receipt on success.' },
        writeReceipt: { type: 'boolean', description: 'Automatically write receipt to .tsop/receipts/<txId>.json.' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_audit',
    description:
      'Git-Native PR Diff Compliance Auditor: inspects git diff/status against Ed25519-signed Op-Protocol receipts, honors Org Multi-Key Trust Store (.tsop/trusted-keys.json) revocations, computes compiler-verified coverage %, and returns Markdown compliance report.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the Git repository root.' },
        baseRef: { type: 'string', description: 'Optional base Git ref (e.g. "main"). Omit to audit working tree.' },
        headRef: { type: 'string', description: 'Optional head Git ref (defaults to "HEAD").' },
        requireSignature: { type: 'boolean', description: 'Require valid Ed25519 signatures for compliant files.' },
        minCoverage: { type: 'number', description: 'Minimum compiler-verified coverage percentage (0-100).' },
        typecheck: { type: 'boolean', description: 'Also re-run TypeScript typecheck on receipts.' },
      },
      required: ['projectDir'],
    },
  },
];

function handleToolCall(name, args = {}) {
  try {
    if (name === 'tsop_route') {
      let stats = {};
      if (args.projectDir) {
        const proj = loadProjectFromDisk(args.projectDir, { subDir: args.subDir });
        const map = buildSymbolMap(proj.files);
        stats = { fileCount: map.fileCount, mapTokensEst: map.mapTokensEst, sourceTokensEst: map.sourceTokensEst };
      }
      const res = routeEditTask(args.task, stats);
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }, null, 2) }],
      };
    }

    if (name === 'tsop_map') {
      const proj = loadProjectFromDisk(args.projectDir, { subDir: args.subDir });
      const res = buildSymbolMap(proj.files);
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                fileCount: res.fileCount,
                sourceTokensEst: res.sourceTokensEst,
                mapTokensEst: res.mapTokensEst,
                compressionRatio: res.compressionRatio,
                symbolMap: res.mapText,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'tsop_inspect') {
      const proj = loadProjectFromDisk(args.projectDir, { subDir: args.subDir });
      const { session, cacheHit } = getOrCreateSession(proj.scanRoot, proj.files, proj.compilerOptions);
      const info = inspectSymbol(proj.files, args.file, args.symbol, proj.compilerOptions, session);
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, cacheHit, ...info }, null, 2) }],
      };
    }

    if (name === 'tsop_apply') {
      const res = executeTransactionOnDisk(args.projectDir, args.ops, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
        strictCheck: args.strictCheck,
        useCache: true,
        watch: true,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_rename') {
      const opLine = `@rename ${args.file} ${args.oldName} -> ${args.newName}`;
      const res = executeTransactionOnDisk(args.projectDir, opLine, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
        strictCheck: args.strictCheck,
        useCache: true,
        watch: true,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_signature') {
      let opLine;
      if (args.action === 'add') {
        if (!args.paramDecl) throw new Error('paramDecl is required for action="add"');
        const callPart = args.callArg ? ` call:${args.callArg}` : '';
        opLine = `@addparam ${args.file} ${args.funcName} (${args.paramDecl})${callPart}`;
      } else if (args.action === 'drop') {
        if (!args.paramName) throw new Error('paramName is required for action="drop"');
        opLine = `@dropparam ${args.file} ${args.funcName} ${args.paramName}`;
      } else if (args.action === 'reorder') {
        if (!args.paramOrder) throw new Error('paramOrder is required for action="reorder"');
        opLine = `@reorderparam ${args.file} ${args.funcName} ${args.paramOrder}`;
      } else {
        throw new Error(`Invalid action: ${args.action}`);
      }
      const res = executeTransactionOnDisk(args.projectDir, opLine, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
        strictCheck: args.strictCheck,
        useCache: true,
        watch: true,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_move') {
      const opLine = `@move ${args.fromFile} ${args.symbol} -> ${args.toFile}`;
      const res = executeTransactionOnDisk(args.projectDir, opLine, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
        strictCheck: args.strictCheck,
        useCache: true,
        watch: true,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_undo') {
      const res = undoTransactionOnDisk(args.projectDir, {
        txId: args.txId,
        force: !!args.force,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_history') {
      const res = getTransactionHistory(args.projectDir, { limit: args.limit || 20 });
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_plan') {
      const res = planTransactionOnDisk(args.projectDir, args.ops, {
        subDir: args.subDir,
        strictCheck: args.strictCheck,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_verify') {
      if (args.mode === 'keygen') {
        const res = generateSigningKeyPair(args.projectDir, { writeFiles: true });
        return {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      }
      if (args.mode === 'generate') {
        const res = generateReceipt(args.projectDir, {
          txId: args.txId,
          writeFile: !!args.writeFile,
          sign: !!args.sign,
        });
        return {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      }
      if (args.mode === 'verify_all') {
        const res = verifyAllReceipts(args.projectDir, {
          typecheck: !!args.typecheck,
          requireSignature: !!args.requireSignature,
        });
        return {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      }
      const res = verifyReceipt(args.projectDir, {
        txId: args.txId,
        receiptPath: args.receiptPath,
        typecheck: !!args.typecheck,
        requireSignature: !!args.requireSignature,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_py_map') {
      const res = buildPythonSymbolMap(args.projectDir, { subDir: args.subDir });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_py_apply') {
      const res = executePythonTransactionOnDisk(args.projectDir, args.ops, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_poly_map') {
      const res = defaultRegistry.mapPolyglot(args.projectDir, {
        language: args.language || 'auto',
        subDir: args.subDir,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_poly_apply') {
      const res = defaultRegistry.applyPolyglot(args.projectDir, args.ops, {
        language: args.language || 'auto',
        subDir: args.subDir,
        dryRun: !!args.dryRun,
        sign: !!args.sign,
        writeReceipt: !!args.writeReceipt || !!args.sign,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    if (name === 'tsop_audit') {
      const res = auditGitPr(args.projectDir, {
        baseRef: args.baseRef || null,
        headRef: args.headRef || 'HEAD',
        requireSignature: !!args.requireSignature,
        minCoverage: args.minCoverage ?? 0,
        typecheck: !!args.typecheck,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }],
    };
  }
}

export function startMcpStdioServer() {
  let framingMode = 'ndjson';
  let buf = Buffer.alloc(0);

  function sendMessage(msg) {
    const json = JSON.stringify(msg);
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function handleRpc(req) {
    const { id, method, params } = req;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const result = handleToolCall(params?.name, params?.arguments || {});
      sendMessage({ jsonrpc: '2.0', id, result });
      return;
    }

    if (!isNotification) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  }

  function processBuffer() {
    while (buf.length > 0) {
      let start = 0;
      while (
        start < buf.length &&
        (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)
      ) {
        start++;
      }
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) return;

      if (buf.subarray(0, 15).toString('ascii').toLowerCase().startsWith('content-length:')) {
        framingMode = 'content-length';
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = buf.subarray(0, headerEnd).toString('ascii');
        const m = headerStr.match(/content-length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(headerEnd + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const bodyStart = headerEnd + 4;
        if (buf.length < bodyStart + len) return;
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.subarray(bodyStart + len);
        try {
          handleRpc(JSON.parse(body));
        } catch (err) {
          sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
        }
        continue;
      }

      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      framingMode = 'ndjson';
      try {
        handleRpc(JSON.parse(line));
      } catch (err) {
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  startMcpStdioServer();
}
