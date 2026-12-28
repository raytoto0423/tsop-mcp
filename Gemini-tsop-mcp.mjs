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

const SERVER_INSTRUCTIONS = [
  'tsop-mcp is a 100% local, compiler-backed semantic refactoring server (TypeScript via tsc, Python via ast/compile, Rust via rustc/cargo) with zero telemetry and atomic rollback.',
  'Recommended workflow and tool boundaries:',
  '1. Route first (TypeScript): call tsop_route to verify whether a task is structural ("tsop") or pure single-function logic ("search-replace").',
  '2. Map before editing: use tsop_map for TypeScript-only repos, tsop_py_map for Python-only repos, or tsop_poly_map for mixed TS/Python/Rust monorepos.',
  '3. Inspect & preview: use tsop_inspect for one symbol declaration + all references, and tsop_plan for read-only blast-radius and tsc error-delta simulation.',
  '4. Apply edits without overlap:',
  '   - Single TypeScript op (typed args, no DSL): use tsop_rename, tsop_signature, or tsop_move.',
  '   - Multi-op atomic TypeScript batch (2+ ops), @organize, or @replace: use tsop_apply.',
  '   - Python-only repo edits: use tsop_py_apply.',
  '   - Rust or mixed-language monorepo edits (or one-shot Ed25519 receipt signing): use tsop_poly_apply.',
  '5. Verify, audit & undo: use tsop_verify for Ed25519 keygen and receipt generation/verification; use tsop_audit for Git PR diff coverage compliance against org trust stores; use tsop_undo to roll back; use tsop_history for transaction telemetry.',
].join('\n');

const TOOLS = [
  {
    name: 'tsop_route',
    description:
      'Classify a TypeScript coding task as "tsop" (multi-file structural refactor), "hybrid", or "search-replace" (single-function logic edit) with estimated token-cost comparison. Call first before tsop_map or tsop_apply to avoid unnecessary input overhead on pure logic edits. Do NOT use to preview diffs or simulate compiler errors (use tsop_plan instead). Returns JSON with mode, rationale, suggested ops, and optional repo token stats.',
    annotations: {
      title: 'Route TypeScript Refactor Task',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Natural-language description of the planned TypeScript edit.' },
        projectDir: { type: 'string', description: 'Optional path to the TypeScript project root to measure actual file count and symbol map token size.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir (e.g. "src").' },
      },
      required: ['task'],
    },
  },
  {
    name: 'tsop_map',
    description:
      'Generate an ultra-compact semantic symbol map (~6% of source tokens) for a TypeScript-only repository. Use instead of reading every .ts file when planning structural refactors. Do NOT use for Python-only repos (use tsop_py_map) or mixed TS/Python/Rust monorepos (use tsop_poly_map). Returns JSON with fileCount, sourceTokensEst, mapTokensEst, compressionRatio, and symbolMap text.',
    annotations: {
      title: 'Map TypeScript Symbols',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Absolute or relative path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory to scope scanning (e.g. "src" or "packages/core").' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_inspect',
    description:
      'Inspect a single TypeScript symbol (top-level declaration, Class.member, Interface.prop, Type.prop, or Enum.member) via cached ts.LanguageService. Use after tsop_map when you need exact source code and every cross-file reference for one symbol. Do NOT use for whole-repo overviews (use tsop_map). Returns JSON with declaration source, file locations, and all project-wide references.',
    annotations: {
      title: 'Inspect TypeScript Symbol & References',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        file: { type: 'string', description: 'Relative file path inside projectDir/subDir declaring the symbol.' },
        symbol: { type: 'string', description: 'Symbol name or dotted member (e.g. "TimeoutError", "Options.retry", "Client.send").' },
      },
      required: ['projectDir', 'file', 'symbol'],
    },
  },
  {
    name: 'tsop_plan',
    description:
      'Read-only dry-run simulator for TypeScript TS-Op commands: computes blast radius (affected files and hunk counts), risk level (LOW/MEDIUM/HIGH/BLOCKED), .tsoprc.json policy pre-check, tsc error delta, and estimated output token savings without modifying disk. Call before tsop_apply for multi-file refactors. Do NOT use for task classification (use tsop_route) or writing changes (use tsop_apply). Returns JSON plan report with canApply boolean.',
    annotations: {
      title: 'Preview TypeScript Refactor Plan',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        ops: { type: 'string', description: 'Newline-separated TS-Op commands (e.g. "@rename src/price.ts price -> totalPrice").' },
        strictCheck: { type: 'boolean', default: true, description: 'Mark plan BLOCKED if any new tsc diagnostic error is introduced (default: true).' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_apply',
    description:
      'Execute an atomic batch of 2+ TypeScript TS-Op commands—or @organize / @replace—with incremental tsc verification, .tsoprc.json policy guardrails, journal logging, and automatic rollback on any regression. Prefer single-op shortcuts (tsop_rename, tsop_signature, tsop_move) when running just one TypeScript rename, signature edit, or symbol move with typed arguments. Do NOT use for Python or Rust (use tsop_py_apply or tsop_poly_apply). Supported TS-Op commands:\n' +
      '  @rename FILE SYMBOL -> NEW_NAME\n' +
      '  @addparam FILE TARGET (param: Type) [call:ARG_EXPR]\n' +
      '  @dropparam FILE TARGET PARAM_NAME\n' +
      '  @reorderparam FILE TARGET p1,p2,...\n' +
      '  @move FROM_FILE SYMBOL -> TO_FILE\n' +
      '  @organize FILE_OR_STAR\n' +
      '  @replace FILE SYMBOL\\n<<<\\nVALID_TS_CODE\\n>>>\n' +
      'Returns JSON with ok, txId, changedFiles, newTypeErrors, rolledBack, and token savings.',
    annotations: {
      title: 'Apply Atomic TypeScript Refactor Batch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        ops: { type: 'string', description: 'One or more TS-Op commands separated by newlines.' },
        dryRun: { type: 'boolean', default: false, description: 'If true, preview diffs and tsc verification without mutating files on disk.' },
        strictCheck: { type: 'boolean', default: true, description: 'If true (default), abort and roll back automatically on any new tsc diagnostic error.' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_rename',
    description:
      'Single-operation TypeScript shortcut with typed arguments (no DSL syntax required) to safely rename one symbol—function, class, interface, type, enum, variable, Class.member, Interface.prop, Type.prop, or Enum.member—across the entire project with atomic tsc verification and rollback. Use tsop_apply instead when combining multiple operations in one atomic transaction, or tsop_py_apply / tsop_poly_apply for Python/Rust. Returns JSON with txId, changedFiles, and tsc verification status.',
    annotations: {
      title: 'Rename Single TypeScript Symbol',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        file: { type: 'string', description: 'Relative file path declaring the symbol (e.g. "src/price.ts").' },
        oldName: { type: 'string', description: 'Current symbol name or Parent.member (e.g. "price", "Order.total").' },
        newName: { type: 'string', description: 'New valid TypeScript identifier (e.g. "totalPrice").' },
        dryRun: { type: 'boolean', default: false, description: 'If true, preview diff and tsc check without writing to disk.' },
        strictCheck: { type: 'boolean', default: true, description: 'If true (default), automatically roll back if any new tsc error occurs.' },
      },
      required: ['projectDir', 'file', 'oldName', 'newName'],
    },
  },
  {
    name: 'tsop_signature',
    description:
      'Single-operation TypeScript shortcut with typed arguments (no DSL syntax required) to add, drop, or reorder parameters on one function, method, or class constructor and update every call site across the project with atomic tsc verification. Use tsop_apply instead when combining multiple operations in one atomic transaction, or tsop_py_apply / tsop_poly_apply for Python/Rust. Returns JSON with txId, changedFiles, and tsc verification status.',
    annotations: {
      title: 'Update Single TypeScript Signature',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        action: { type: 'string', enum: ['add', 'drop', 'reorder'], description: 'Signature mutation to perform: "add", "drop", or "reorder".' },
        file: { type: 'string', description: 'Relative file path declaring the function or class.' },
        funcName: { type: 'string', description: 'Target name: top-level function, Class.method, or Class.constructor.' },
        paramDecl: { type: 'string', description: 'Required for action="add": parameter declaration (e.g. "strict: boolean = false").' },
        callArg: { type: 'string', description: 'Optional for action="add": argument expression inserted at call sites (use "_" to omit).' },
        paramName: { type: 'string', description: 'Required for action="drop": existing parameter name to remove.' },
        paramOrder: { type: 'string', description: 'Required for action="reorder": comma-separated new parameter order (e.g. "b, a").' },
        dryRun: { type: 'boolean', default: false, description: 'If true, simulate changes without writing to disk.' },
        strictCheck: { type: 'boolean', default: true, description: 'If true (default), roll back automatically on any new tsc diagnostic error.' },
      },
      required: ['projectDir', 'action', 'file', 'funcName'],
    },
  },
  {
    name: 'tsop_move',
    description:
      'Single-operation TypeScript shortcut with typed arguments (no DSL syntax required) to move one top-level symbol (function, class, interface, type, enum, or const) to another existing or new file, transferring local dependencies and updating all cross-file imports and barrel re-exports with atomic tsc verification. Use tsop_apply instead for multi-op atomic batches, or tsop_py_apply / tsop_poly_apply for Python/Rust. Returns JSON with txId, changedFiles, and tsc status.',
    annotations: {
      title: 'Move Single TypeScript Symbol',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the TypeScript project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        fromFile: { type: 'string', description: 'Relative path of the source TypeScript file.' },
        symbol: { type: 'string', description: 'Top-level exported or internal symbol name to relocate.' },
        toFile: { type: 'string', description: 'Relative path of the destination TypeScript file (created automatically if new).' },
        dryRun: { type: 'boolean', default: false, description: 'If true, preview the move and tsc verification without modifying disk.' },
        strictCheck: { type: 'boolean', default: true, description: 'If true (default), roll back automatically on any new tsc diagnostic error.' },
      },
      required: ['projectDir', 'fromFile', 'symbol', 'toFile'],
    },
  },
  {
    name: 'tsop_undo',
    description:
      'Roll back the latest (or specified txId) TS-Op / Py-Op / Rs-Op transaction recorded in .tsop/journal.jsonl. Performs SHA-256 conflict detection so external user edits are never silently overwritten unless force=true. Returns JSON listing restored files, removed newly-created files, and transaction status.',
    annotations: {
      title: 'Undo Refactor Transaction',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the project root containing .tsop/journal.jsonl.' },
        txId: { type: 'string', description: 'Optional specific transaction ID to revert (defaults to the most recent active transaction).' },
        force: { type: 'boolean', default: false, description: 'If true, overwrite files even if external edits changed their SHA-256 hash since the transaction.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_history',
    description:
      'Read recent TS-Op / Py-Op / Rs-Op transactions and cumulative output-token savings and latency telemetry from .tsop/journal.jsonl. Use to find a txId for tsop_undo or tsop_verify. Returns JSON summary and transaction entries.',
    annotations: {
      title: 'List Refactor Transaction History',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the project root containing .tsop/journal.jsonl.' },
        limit: { type: 'number', default: 20, description: 'Maximum number of recent transactions to return (default: 20).' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_verify',
    description:
      'Manage and cryptographically verify tamper-evident Op-Protocol PR Verification Receipts stored under .tsop/receipts/ (covering TS-Op, Py-Op, and Rs-Op transactions). Supports four explicit modes: (1) "verify" (default) validates one receipt SHA-256 file integrity, optional Ed25519 signature, and optional tsc re-check; (2) "generate" builds a receipt from .tsop/journal.jsonl (with optional Ed25519 signing and disk write); (3) "verify_all" runs a batch CI gate over all receipts in .tsop/receipts/; (4) "keygen" creates a local Ed25519 key pair in .tsop/keys/. Use tsop_audit instead when checking Git PR diffs or coverage % against an org trust store. Returns JSON with ok, status (VERIFIED/TAMPERED/DRIFT_DETECTED/INVALID_SIGNATURE/UNSIGNED), and signatureStatus.',
    annotations: {
      title: 'Generate or Verify Ed25519 Receipts',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the project root containing .tsop/journal.jsonl and .tsop/receipts/.' },
        mode: {
          type: 'string',
          enum: ['verify', 'generate', 'verify_all', 'keygen'],
          default: 'verify',
          description: 'Action mode: "verify" (check single receipt), "generate" (issue receipt from journal), "verify_all" (batch CI gate), or "keygen" (create Ed25519 signing key pair).',
        },
        txId: { type: 'string', description: 'Optional transaction ID for mode="verify" or "generate" (defaults to latest active transaction in journal).' },
        receiptPath: { type: 'string', description: 'Optional path to an external receipt JSON file when mode="verify".' },
        writeFile: { type: 'boolean', default: false, description: 'When mode="generate", save the generated receipt to .tsop/receipts/<txId>.json.' },
        sign: { type: 'boolean', default: false, description: 'When mode="generate", sign the receipt using the local Ed25519 private key.' },
        requireSignature: { type: 'boolean', default: false, description: 'When mode="verify" or "verify_all", fail if any receipt lacks a valid Ed25519 signature.' },
        typecheck: { type: 'boolean', default: false, description: 'When mode="verify" or "verify_all", also re-run incremental tsc typechecking.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_py_map',
    description:
      'Generate a compact AST-parsed symbol map for a Python-only repository using Python stdlib ast (zero external pip dependencies). Use before tsop_py_apply to inspect Python modules, classes, functions, methods, and imports without reading full source files. Do NOT use for TypeScript-only repos (use tsop_map) or mixed TS/Python/Rust monorepos (use tsop_poly_map). Returns JSON with ok, fileCount, symbol counts, token compression stats, and compact symbolMap text.',
    annotations: {
      title: 'Map Python AST Symbols',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Absolute or relative path to the Python project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir to limit Python AST scanning (e.g. "app" or "src").' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_py_apply',
    description:
      'Execute Python-only Op-Protocol v1 AST semantic refactoring (@rename, @addparam, @move) with atomic Python compile/syntax verification, automatic rollback on SyntaxError, and shared .tsop/journal.jsonl logging. Use for Python-only repositories. Do NOT use for TypeScript (use tsop_rename/tsop_signature/tsop_move/tsop_apply) or mixed-language / Rust repos or one-shot Ed25519 receipt signing (use tsop_poly_apply). Returns JSON with ok, txId, changedFiles, and rollback status.',
    annotations: {
      title: 'Apply Python AST Refactor',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the Python project root.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        ops: { type: 'string', description: 'Newline-separated Py-Op commands (@rename, @addparam, @move).' },
        dryRun: { type: 'boolean', default: false, description: 'If true, preview diffs and Python syntax verification without writing to disk.' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_poly_map',
    description:
      'Auto-detect and map symbols across mixed-language monorepos containing TypeScript, Python, and/or Rust files in a single call. Use for Rust repos or polyglot monorepos. For single-language repos, prefer tsop_map (TypeScript-only) or tsop_py_map (Python-only). Returns JSON with detected languages and per-language compact symbol maps.',
    annotations: {
      title: 'Map Polyglot Monorepo Symbols',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the polyglot or Rust repository root.' },
        language: { type: 'string', enum: ['auto', 'typescript', 'python', 'rust'], default: 'auto', description: 'Language filter ("typescript", "python", "rust") or "auto" (default) to scan all detected languages.' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
      },
      required: ['projectDir'],
    },
  },
  {
    name: 'tsop_poly_apply',
    description:
      'Execute Op-Protocol v1 semantic refactors (@rename, @addparam, @move) for Rust (rustc/cargo) or mixed-language (TS + Python + Rust) monorepos—or any refactor where you want automatic one-shot Ed25519 receipt signing—with atomic compiler rollback. For pure TypeScript refactors without one-shot signing, prefer tsop_rename/tsop_signature/tsop_move/tsop_apply; for pure Python refactors, prefer tsop_py_apply. Returns JSON with ok, adapter language, txId, changedFiles, and optional signed receipt.',
    annotations: {
      title: 'Apply Polyglot or Rust Refactor',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the repository root.' },
        language: { type: 'string', enum: ['auto', 'typescript', 'python', 'rust'], default: 'auto', description: 'Target language adapter or "auto" (default, inferred from file extensions in ops).' },
        subDir: { type: 'string', description: 'Optional subdirectory inside projectDir.' },
        ops: { type: 'string', description: 'Newline-separated Op-Protocol v1 commands (@rename, @addparam, @move).' },
        dryRun: { type: 'boolean', default: false, description: 'If true, simulate edits and compiler checks without mutating disk.' },
        sign: { type: 'boolean', default: false, description: 'If true, automatically generate and Ed25519-sign a PR verification receipt on success.' },
        writeReceipt: { type: 'boolean', default: false, description: 'If true, save the receipt to .tsop/receipts/<txId>.json (enabled automatically when sign=true).' },
      },
      required: ['projectDir', 'ops'],
    },
  },
  {
    name: 'tsop_audit',
    description:
      'Read-only Git-Native PR Diff Compliance Auditor: compares git diff or working-tree changes against Ed25519-signed Op-Protocol receipts, enforces Org Multi-Key Trust Store (.tsop/trusted-keys.json) revocations, computes compiler-verified coverage %, and returns a Markdown compliance report. Use for CI/PR compliance gates; use tsop_verify instead to generate keys/receipts or verify a single receipt file directly. Returns JSON with ok, compliant, coveragePct, per-file status, and markdownReport.',
    annotations: {
      title: 'Audit Git PR Diff Compliance',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Path to the Git repository root.' },
        baseRef: { type: 'string', description: 'Optional base Git ref (e.g. "main" or commit SHA). Omit to audit the current working tree.' },
        headRef: { type: 'string', default: 'HEAD', description: 'Optional head Git ref when baseRef is set (default: "HEAD").' },
        requireSignature: { type: 'boolean', default: false, description: 'If true, count only files backed by a valid, non-revoked Ed25519 signature as compliant.' },
        minCoverage: { type: 'number', default: 0, description: 'Minimum required compiler-verified file coverage percentage (0 to 100) to pass the gate.' },
        typecheck: { type: 'boolean', default: false, description: 'If true, also re-run TypeScript typechecking on verified receipts.' },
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
          instructions: SERVER_INSTRUCTIONS,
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
