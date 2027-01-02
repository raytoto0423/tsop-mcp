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
import {
  sliceOnDisk,
  applyAilOnDisk,
} from './Gemini-ail-module.mjs';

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

const SERVER_INSTRUCTIONS_FULL = [
  'Use TS-Op for renames, moves and signature changes. For a local optional/default parameter plus body edit with unchanged callers, edit together and test unless compiler safeguards are required.',
  'tsop-mcp: local, compiler-backed refactoring (TS via tsc, Python via ast, Rust via rustc); atomic rollback; no telemetry.',
  'Flow: tsop_route (TS) -> map (tsop_map TS / tsop_py_map Python / tsop_poly_map mixed+Rust) -> tsop_inspect / tsop_plan -> apply.',
  'Apply: one TS op -> tsop_rename/signature/move; 2+ TS ops, @organize, @replace/@patch/@create/@addimport -> tsop_apply; Python -> tsop_py_apply; Rust/mixed/signed -> tsop_poly_apply.',
  'After: tsop_verify (receipts), tsop_audit (PR gate), tsop_undo, tsop_history.',
].join('\n');
const SERVER_INSTRUCTIONS_LITE = [
  'Use TS-Op for renames, moves and signature changes. For a local optional/default parameter plus body edit with unchanged callers, edit together and test unless compiler safeguards are required.',
  'tsop-mcp (lite toolset): local, compiler-backed refactoring; atomic rollback; no telemetry.',
  'Flow: tsop_route -> tsop_map -> tsop_inspect / tsop_plan -> tsop_apply (TS, any number of ops incl. a single @rename/@addparam/@move).',
  'Python: tsop_py_apply. Rust/mixed/signed: tsop_poly_apply. Undo: tsop_undo.',
].join('\n');

// Token-lean tool definitions: every tools/list payload is re-sent each turn, so descriptions stay terse.
const P = { projectDir: { type: 'string', description: 'Project root path.' }, subDir: { type: 'string', description: 'Optional subdirectory.' } };
const DRY = { type: 'boolean', default: false, description: 'Preview only; no disk writes.' };
const DETAIL = { type: 'string', enum: ['summary', 'full'], description: 'summary: omit diff/timings/echoes on success (default from env TSOP_RESPONSE). full: everything.' };
const STRICT = { type: 'boolean', description: 'Roll back on any new tsc error. Omit to use the project .tsoprc.json policy (on by default).' };
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const RW = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const LANG = { type: 'string', enum: ['auto', 'typescript', 'python', 'rust'], default: 'auto', description: 'Language adapter; auto infers it.' };
const obj = (properties, required) => ({ type: 'object', properties, required });

const TOOLS = [
  {
    name: 'tsop_route',
    description: 'Classify a TS edit as "tsop" (multi-file structural), "hybrid" or "search-replace" (single-function logic) with token-cost estimate. Call first. Returns JSON mode, rationale, suggested ops.',
    annotations: RO,
    inputSchema: obj({ task: { type: 'string', description: 'Planned TS edit in plain language.' }, projectDir: P.projectDir, subDir: P.subDir }, ['task']),
  },
  {
    name: 'tsop_map',
    description: 'Compact symbol map (~6% of source tokens) of a TypeScript repo; use instead of reading every .ts file. Python: tsop_py_map; mixed/Rust: tsop_poly_map.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, glob: { type: 'string', description: 'Only files matching this glob or path substring, e.g. "src/api/**".' }, query: { type: 'string', description: 'Only symbols/files containing this text (case-insensitive).' }, maxTokens: { type: 'number', description: 'Truncate the map to about this many tokens.' } }, ['projectDir']),
  },
  {
    name: 'tsop_inspect',
    description: 'One TS symbol\'s declaration source plus all project-wide references (LanguageService). Use after tsop_map.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, file: { type: 'string', description: 'File declaring the symbol.' }, symbol: { type: 'string', description: 'Name or Parent.member, e.g. "Client.send".' } }, ['projectDir', 'file', 'symbol']),
  },
  {
    name: 'tsop_plan',
    description: 'Read-only dry run of TS-Op commands: blast radius, risk (LOW/MEDIUM/HIGH/BLOCKED), .tsoprc.json policy, tsc error delta, canApply. Call before tsop_apply.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, ops: { type: 'string', description: 'Newline-separated TS-Ops, e.g. "@rename src/a.ts price -> total".' }, strictCheck: { ...STRICT, description: 'BLOCKED on any new tsc error.' } }, ['projectDir', 'ops']),
  },
  {
    name: 'tsop_apply',
    description: 'Atomic batch of TS-Ops (or @organize/@replace/@patch/@create/@addimport) with tsc verification, policy guardrails, journal and auto-rollback. For a single rename/signature/move use the shortcut tools. TS only.\n' +
      '@rename FILE SYMBOL -> NEW\n' +
      '@addparam FILE TARGET (param: Type) [call:EXPR]\n' +
      '@dropparam FILE TARGET PARAM\n' +
      '@reorderparam FILE TARGET p1,p2,...\n' +
      '@move FROM_FILE SYMBOL -> TO_FILE\n' +
      '@organize FILE_OR_STAR\n' +
      '@replace FILE SYMBOL\\n<<<\\nTS_CODE\\n>>>\n' +
      '@patch FILE SYMBOL\\n<<<\\nOLD_SNIPPET\\n===\\nNEW_SNIPPET\\n>>>  (edit inside a symbol; OLD must be unique)\n' +
      '@create NEWFILE.ts\\n<<<\\nTS_CODE\\n>>>\n' +
      '@addimport FILE import { x } from \'./mod\'',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, ops: { type: 'string', description: 'TS-Ops, one per line.' }, dryRun: DRY, detail: DETAIL, strictCheck: STRICT }, ['projectDir', 'ops']),
  },
  {
    name: 'tsop_rename',
    description: 'USE THIS for any TS rename (no hand edits). All references updated, tsc-verified, auto-rollback.',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, file: { type: 'string', description: 'File declaring the symbol.' }, oldName: { type: 'string', description: 'Name or Parent.member.' }, newName: { type: 'string', description: 'New identifier.' }, dryRun: DRY, detail: DETAIL, strictCheck: STRICT }, ['projectDir', 'file', 'oldName', 'newName']),
  },
  {
    name: 'tsop_signature',
    description: 'Add/drop/reorder TS params and update callers with tsc verification. Body edits are separate.',
    annotations: RW,
    inputSchema: obj({
      projectDir: P.projectDir, subDir: P.subDir,
      action: { type: 'string', enum: ['add', 'drop', 'reorder'] },
      file: { type: 'string', description: 'File declaring the function/class.' },
      funcName: { type: 'string', description: 'Function, Class.method or Class.constructor.' },
      paramDecl: { type: 'string', description: 'add: e.g. "strict: boolean = false".' },
      callArg: { type: 'string', description: 'add: call-site argument ("_" omits).' },
      paramName: { type: 'string', description: 'drop: parameter to remove.' },
      paramOrder: { type: 'string', description: 'reorder: new order, e.g. "b, a".' },
      dryRun: DRY, detail: DETAIL, strictCheck: STRICT,
    }, ['projectDir', 'action', 'file', 'funcName']),
  },
  {
    name: 'tsop_move',
    description: 'Move one top-level TS symbol and update imports. dryRun previews only. If applied=true, do not repeat the move or manually rewrite updated imports. Check changedFiles and warnings.',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, fromFile: { type: 'string', description: 'Source file.' }, symbol: { type: 'string', description: 'Top-level symbol.' }, toFile: { type: 'string', description: 'Destination file (created if new).' }, dryRun: DRY, detail: DETAIL, strictCheck: STRICT }, ['projectDir', 'fromFile', 'symbol', 'toFile']),
  },
  {
    name: 'tsop_undo',
    description: 'Roll back the latest (or given txId) TS/Py/Rs transaction from .tsop/journal.jsonl; SHA-256 conflict check protects external edits.',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, txId: { type: 'string', description: 'Default: latest active.' }, force: { type: 'boolean', default: false, description: 'Overwrite externally edited files.' } }, ['projectDir']),
  },
  {
    name: 'tsop_history',
    description: 'Recent transactions plus cumulative token-savings telemetry from .tsop/journal.jsonl; find a txId for undo/verify.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, limit: { type: 'number', default: 20, description: 'Max entries.' } }, ['projectDir']),
  },
  {
    name: 'tsop_verify',
    description: 'Ed25519 PR receipts in .tsop/receipts/. mode: verify (one receipt; default), generate (from journal), verify_all (CI gate), keygen. Git-diff coverage: tsop_audit. Returns ok, status, signatureStatus.',
    annotations: { ...RW, destructiveHint: false },
    inputSchema: obj({
      projectDir: P.projectDir,
      mode: { type: 'string', enum: ['verify', 'generate', 'verify_all', 'keygen'], default: 'verify' },
      txId: { type: 'string', description: 'verify/generate; default latest.' },
      receiptPath: { type: 'string', description: 'verify: receipt JSON path inside projectDir (paths outside the project are refused).' },
      writeFile: { type: 'boolean', default: false, description: 'generate: save receipt.' },
      sign: { type: 'boolean', default: false, description: 'generate: sign with local key.' },
      requireSignature: { type: 'boolean', default: false, description: 'verify/verify_all: require valid signature.' },
      typecheck: { type: 'boolean', default: false, description: 'verify/verify_all: re-run tsc.' },
    }, ['projectDir']),
  },
  {
    name: 'tsop_py_map',
    description: 'Compact AST symbol map of a Python-only repo (stdlib ast, no pip deps). Use before tsop_py_apply.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir }, ['projectDir']),
  },
  {
    name: 'tsop_py_apply',
    description: 'Python-only Py-Ops (@rename, @addparam, @move) with compile verification and auto-rollback. Rust/mixed/signing: tsop_poly_apply.',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, subDir: P.subDir, ops: { type: 'string', description: 'Py-Ops, one per line.' }, dryRun: DRY, detail: DETAIL }, ['projectDir', 'ops']),
  },
  {
    name: 'tsop_poly_map',
    description: 'Symbol maps for Rust or mixed TS/Python/Rust repos in one call. Single-language: tsop_map / tsop_py_map.',
    annotations: RO,
    inputSchema: obj({ projectDir: P.projectDir, language: LANG, subDir: P.subDir }, ['projectDir']),
  },
  {
    name: 'tsop_poly_apply',
    description: 'Op-Protocol ops (@rename, @addparam, @move) for Rust or mixed repos, or any refactor needing one-shot signed receipts; compiler-verified with rollback. Pure TS/Python: use their own tools.',
    annotations: RW,
    inputSchema: obj({ projectDir: P.projectDir, language: LANG, subDir: P.subDir, ops: { type: 'string', description: 'Ops, one per line.' }, dryRun: DRY, detail: DETAIL, sign: { type: 'boolean', default: false, description: 'Emit Ed25519-signed receipt.' }, writeReceipt: { type: 'boolean', default: false, description: 'Save receipt (implied by sign).' } }, ['projectDir', 'ops']),
  },
  {
    name: 'tsop_audit',
    description: 'Read-only Git PR compliance audit: diff vs signed receipts, trust-store revocations (.tsop/trusted-keys.json), coverage %. Returns ok, compliant, coveragePct, markdownReport.',
    annotations: RO,
    inputSchema: obj({
      projectDir: P.projectDir,
      baseRef: { type: 'string', description: 'Base ref; omit for working tree.' },
      headRef: { type: 'string', default: 'HEAD', description: 'Head ref.' },
      requireSignature: { type: 'boolean', default: false, description: 'Only valid signed files count.' },
      minCoverage: { type: 'number', default: 0, description: 'Required coverage % (0-100).' },
      typecheck: { type: 'boolean', default: false, description: 'Re-run tsc on receipts.' },
    }, ['projectDir']),
  },
];

// Optional leaner profile: TSOP_TOOLSET=lite exposes 8 core tools (all handlers still answer by name).
const LITE_TOOLS = new Set(['tsop_route', 'tsop_map', 'tsop_inspect', 'tsop_plan', 'tsop_apply', 'tsop_undo', 'tsop_py_apply', 'tsop_poly_apply']);
const IS_LITE = process.env.TSOP_TOOLSET === 'lite';
// In lite mode descriptions must not point at tools that are not listed.
const LITE_DESC = {
  tsop_map: 'Compact symbol map (~6% of source tokens) of a TypeScript repo; use instead of reading every .ts file.',
  tsop_apply: (d) => d.replace(' For a single rename/signature/move use the shortcut tools.', ' A single @rename/@addparam/@move is fine.'),
};
const liteTool = (t) => {
  const o = LITE_DESC[t.name];
  if (!o) return t;
  return { ...t, description: typeof o === 'function' ? o(t.description) : o };
};
const ACTIVE_BASE_TOOLS = IS_LITE ? TOOLS.filter(t => LITE_TOOLS.has(t.name)).map(liteTool) : TOOLS;
const IS_AIL = /^(1|true|yes)$/i.test(process.env.TSOP_EXPERIMENTAL_AIL || '');
const AIL_TOOLS = [
  {
    name: 'tsop_ail_slice',
    description: '[Experimental AIL] Extract a line-numbered TS function slice with optional smart reference context (R1/R3/R4) and SHA-256 sourceHash for compact AIL edits.',
    annotations: RO,
    inputSchema: obj({
      projectDir: P.projectDir,
      file: { type: 'string', description: 'Relative TS/TSX file path inside projectDir.' },
      targetFn: { type: 'string', description: 'Function, Class.method, outer>inner, or name:line.' },
      refs: { type: 'string', enum: ['none', 'R1', 'R3', 'R4'], default: 'none', description: 'Reference context depth.' },
      instr: { type: 'string', description: 'Optional edit instruction for reference filtering.' },
      includeDoc: { type: 'boolean', default: false, description: 'Include leading JSDoc comments.' },
      autoFull: { type: 'boolean', default: false, description: 'Fall back to full file if shorter than slice.' },
    }, ['projectDir', 'file', 'targetFn']),
  },
  {
    name: 'tsop_ail_apply',
    description: '[Experimental AIL] Apply compact AIL edits (@N, @N-M, @N+, @+after/@+before <sym>, --- @<fn>) with syntax/semantic/stray checks, stale-source guard, and rollback.',
    annotations: RW,
    inputSchema: obj({
      projectDir: P.projectDir,
      file: { type: 'string', description: 'Relative TS/TSX file path inside projectDir.' },
      patch: { type: 'string', description: 'AIL edit block(s) to apply.' },
      targetFn: { type: 'string', description: 'Target function name for slice-relative @N edits (omit for top-level @+after/@+before or --- @fn blocks).' },
      sourceHash: { type: 'string', description: 'Optional sourceHash from tsop_ail_slice to reject stale edits.' },
      allowUnusedLocals: { type: 'boolean', default: false, description: 'Allow newly introduced unused local variables.' },
      dryRun: DRY,
      detail: DETAIL,
    }, ['projectDir', 'file', 'patch']),
  },
];
const ACTIVE_TOOLS = IS_AIL ? [...ACTIVE_BASE_TOOLS, ...AIL_TOOLS] : ACTIVE_BASE_TOOLS;
const SERVER_INSTRUCTIONS = IS_LITE ? SERVER_INSTRUCTIONS_LITE : SERVER_INSTRUCTIONS_FULL;
// Only advertised tools are callable: a tool hidden by TSOP_TOOLSET=lite is rejected like an unknown tool.
const TOOL_BY_NAME = new Map(ACTIVE_TOOLS.map(t => [t.name, t]));
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

class ToolArgError extends Error {}

// Recovery hint on refusal: a bare error makes weak models give up or hand-edit everything; say what to do next.
function recoveryHint(res) {
  if (!res || res.ok) return res;
  const t = typeof res.error === 'string' ? res.error : res.error?.message ?? res.message ?? '';
  let h, kind = 'other';
  if (/rollback failed|failed to (roll back|restore)|partial write/i.test(t))
    return { ...res, nextStep: 'Stop and inspect the working tree before making further changes.', fallbackAction: { action: 'stop', retry: false, then: 'inspect working tree' } };
  if (/^Param not found:/i.test(t))
    h = 'Check the parameter name against the current function signature.', kind = 'input';
  else if (/^Directory not found:/i.test(t))
    h = 'Check projectDir and subDir.', kind = 'input';
  else if (/^(symbol|function|file|module|declaration) not found|^cannot find|^unknown (symbol|file)\b/i.test(t))
    h = 'Check the file path and exact symbol name (tsop_map with query).', kind = 'lookup';
  else if (/conflict|already (declared|declares|exists|imports)|collision|shadow|re-?export/i.test(t))
    h = 'Check for a name or path clash before choosing a different name or target.', kind = 'conflict';
  else if (/not found|cannot find|no such|does not exist|unknown symbol/i.test(t))
    h = 'Check the file path and exact symbol name (tsop_map with query).', kind = 'lookup';
  else h = 'Review the reported error and check the working tree.';
  // Machine-readable fallback so a model does not loop on the same refused call or hand-edit everything.
  const fallbackAction = kind === 'lookup' ? { action: 'lookup', tool: 'tsop_map', retry: true, retryWith: { dryRun: true }, maxRetries: 1 }
    : kind === 'input' ? { action: 'fix-input', retry: true, retryWith: { dryRun: true }, maxRetries: 1 }
    : kind === 'conflict' ? { action: 'change-target', retry: true, retryWith: { dryRun: true }, maxRetries: 1 }
    : { action: 'inspect', tool: 'tsop_inspect', retry: true, retryWith: { dryRun: true }, maxRetries: 1 };
  return { ...res, nextStep: h + ' After correcting the cause, retry once with dryRun:true.', fallbackAction };
}


// Validate + normalize tool arguments against the advertised inputSchema so that malformed input yields a
// clear, model-correctable message instead of a Node internal error ("paths[0] must be of type string",
// "rawText.replace is not a function") and so that string booleans such as dryRun:"false" are not truthy.
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

function normalizeArgs(tool, raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ToolArgError('arguments must be a JSON object');
  const schema = tool.inputSchema;
  const known = Object.keys(schema.properties);
  // Reject unknown keys up front: a typo such as "dryrun" must never be silently ignored (it would turn a preview into a write).
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length) {
    const hint = unknown.map((k) => {
      const best = known.map((c) => [c, editDistance(k.toLowerCase(), c.toLowerCase())]).sort((x, y) => x[1] - y[1])[0];
      return best && best[1] <= Math.max(2, Math.floor(k.length / 3)) ? `${k} (did you mean ${best[0]}?)` : k;
    });
    throw new ToolArgError(`Unknown argument(s): ${hint.join(', ')}. Allowed: ${known.join(', ')}`);
  }
  const out = { ...raw };
  for (const [key, def] of Object.entries(schema.properties)) {
    let v = out[key];
    if (v === undefined) continue;
    if (v === null) throw new ToolArgError(`${key} must not be null; omit it to use the default`);
    if (def.type === 'boolean') {
      if (typeof v === 'string' && /^(true|false)$/i.test(v.trim())) v = v.trim().toLowerCase() === 'true';
      if (typeof v !== 'boolean') throw new ToolArgError(`${key} must be a boolean`);
    } else if (def.type === 'number') {
      if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolArgError(`${key} must be a number`);
    } else if (def.type === 'string') {
      if (typeof v !== 'string') throw new ToolArgError(`${key} must be a string`);
    }
    if (def.enum && !def.enum.includes(v)) throw new ToolArgError(`${key} must be one of: ${def.enum.join(', ')}`);
    out[key] = v;
  }
  for (const key of schema.required || []) {
    if (out[key] === undefined || (typeof out[key] === 'string' && out[key].trim() === '')) {
      throw new ToolArgError(`Missing required argument: ${key}`);
    }
  }
  return out;
}

const HINT_TOOLS = new Set(['tsop_rename', 'tsop_signature', 'tsop_move', 'tsop_apply', 'tsop_ail_apply']);
// Summary responses: on a successful edit, drop fields the model does not need for its next step
// (diff of an applied change, timings, duplicate file lists, echoed ops, baseline counters, empty arrays).
// Failures, dry-runs' diffs and anything not listed stay untouched, so error recovery keeps full detail.
const SUMMARY_TOOLS = new Set(['tsop_rename', 'tsop_signature', 'tsop_move', 'tsop_apply', 'tsop_py_apply', 'tsop_poly_apply', 'tsop_ail_apply']);
const SUMMARY_DROP = ['writtenFiles', 'timings', 'elapsedMs', 'cacheHit', 'executedOps', 'baselineErrors', 'baselineExternalNoise', 'metrics', 'createdFiles'];
function summarize(r, name, rawArgs) {
  if (!r || r.isError || !SUMMARY_TOOLS.has(name)) return r;
  const want = rawArgs && typeof rawArgs === 'object' && typeof rawArgs.detail === 'string' ? rawArgs.detail : process.env.TSOP_RESPONSE;
  if (want !== 'summary') return r;
  try {
    const res = JSON.parse(r.content[0].text);
    if (!res || res.ok !== true) return r;
    const out = {};
    for (const [k, v] of Object.entries(res)) {
      if (SUMMARY_DROP.includes(k) && !(k === 'createdFiles' && Array.isArray(v) && v.length)) continue;
      if (k === 'diff' && !res.dryRun) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      out[k] = v;
    }
    if (res.diff && !res.dryRun) out.detail = 'summary (diff omitted; detail:"full" to include)';
    return { ...r, content: [{ type: 'text', text: JSON.stringify(out) }] };
  } catch { return r; }
}
function handleToolCall(name, rawArgs = {}) {
  const r = summarize(handleToolCallInner(name, rawArgs), name, rawArgs);
  if (!r || !r.isError || !HINT_TOOLS.has(name)) return r;
  try {
    const res = JSON.parse(r.content[0].text);
    return { ...r, content: [{ type: 'text', text: JSON.stringify(recoveryHint(res)) }] };
  } catch { return r; }
}
function handleToolCallInner(name, rawArgs = {}) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return null; // caller reports JSON-RPC -32602 (unknown tool)
  let args;
  try {
    args = normalizeArgs(tool, rawArgs);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }) }] };
  }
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
        content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }) }],
      };
    }

    if (name === 'tsop_map') {
      const proj = loadProjectFromDisk(args.projectDir, { subDir: args.subDir });
      const res = buildSymbolMap(proj.files, { glob: args.glob, query: args.query, maxTokens: args.maxTokens });
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                ...(res.truncated ? { truncated: true } : {}),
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
        content: [{ type: 'text', text: JSON.stringify({ ok: true, cacheHit, ...info }) }],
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_rename' || name === 'tsop_signature' || name === 'tsop_move') {
      // Shortcut tools build a single DSL line: any line break would let an argument inject extra ops.
      for (const k of ['file', 'oldName', 'newName', 'funcName', 'paramDecl', 'callArg', 'paramName', 'paramOrder', 'fromFile', 'symbol', 'toFile']) {
        const v = args[k];
        if (v !== undefined && v !== null && (typeof v !== 'string' || /[\r\n\u2028\u2029\0]/.test(v))) {
          throw new Error(`Invalid argument "${k}": must be a single-line string (line breaks are not allowed in shortcut tools).`);
        }
      }
      // Intra-line injection guards: paramDecl/callArg must have balanced brackets/quotes and no DSL tokens;
      // identifier-like args must not contain whitespace or DSL separators.
      // One scanner for strings, nested template literals (`${...}`), regex literals and brackets.
      // Returns { ok, callAtTop }: ok=false on unbalanced brackets/quotes; callAtTop=true when a DSL `call:` separator
      // appears at bracket depth 0 outside literals.
      const scanDsl = (str) => {
        const pairs = { ')': '(', ']': '[', '}': '{' };
        const st = [];
        let callAtTop = false;
        for (let i = 0; i < str.length; i++) {
          const c = str[i];
          const top = st[st.length - 1];
          if (top === '`') {
            if (c === '\\') i++;
            else if (c === '`') st.pop();
            else if (c === '$' && str[i + 1] === '{') { st.push('${'); i++; }
            continue;
          }
          if (c === '/' && str[i + 1] === '*') {
            // Block comment (V8-49): brackets/quotes inside it are inert.
            const ce = str.indexOf('*/', i + 2);
            if (ce < 0) return { ok: false };
            i = ce + 1;
            continue;
          }
          if (c === '"' || c === "'") {
            let j = i + 1;
            for (; j < str.length; j++) { if (str[j] === '\\') { j++; continue; } if (str[j] === c) break; }
            if (j >= str.length) return { ok: false };
            i = j;
          } else if (c === '`') st.push('`');
          else if (c === '/' && str[i + 1] !== '/' && str[i + 1] !== '*' && /(^|[=(,:?&|!;{\[>+\-*%<~]|\breturn|\btypeof|\bcase)\s*$/.test(str.slice(0, i))) {
            // Regex literal: skip to its closing unescaped "/" (character classes may contain "/").
            let j = i + 1;
            let cls = false;
            for (; j < str.length; j++) {
              if (str[j] === '\\') { j++; continue; }
              if (str[j] === '[') cls = true;
              else if (str[j] === ']') cls = false;
              else if (str[j] === '/' && !cls) break;
            }
            if (j >= str.length) return { ok: false };
            i = j;
          } else if ('([{'.includes(c)) st.push(c);
          else if (c === '}' && top === '${') st.pop();
          else if (pairs[c]) {
            if (st.pop() !== pairs[c]) return { ok: false };
          } else if (st.length === 0 && c === 'c' && str.startsWith('call:', i) && (i === 0 || /[\s)]/.test(str[i - 1]))) callAtTop = true;
        }
        return { ok: st.length === 0, callAtTop };
      };
      for (const k of ['paramDecl', 'callArg']) {
        const v = args[k];
        if (typeof v === 'string' && !scanDsl(v).ok) {
          throw new Error(`Invalid argument "${k}": unbalanced brackets or quotes (possible DSL injection).`);
        }
      }
      if (typeof args.paramDecl === 'string' && scanDsl(args.paramDecl).callAtTop) {
        // `call:` is a DSL separator only at bracket depth 0; `{ call: boolean }` / `(call: number) => x` are plain TS.
        throw new Error('Invalid argument "paramDecl": must not contain "call:" (use callArg).');
      }
      for (const k of ['file', 'fromFile', 'toFile', 'oldName', 'newName', 'funcName', 'paramName', 'symbol']) {
        const v = args[k];
        if (typeof v === 'string' && /[\s>]|->/.test(v)) {
          throw new Error(`Invalid argument "${k}": must not contain whitespace or "->".`);
        }
      }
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_signature') {
      let opLine;
      if (args.action === 'add') {
        if (!args.paramDecl) throw new Error('paramDecl is required for action="add"');
        const callPart = typeof args.callArg === 'string' && args.callArg.trim() ? ` call:${args.callArg.trim()}` : '';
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_undo') {
      const res = undoTransactionOnDisk(args.projectDir, {
        txId: args.txId,
        force: !!args.force,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_history') {
      const res = getTransactionHistory(args.projectDir, { limit: args.limit > 0 ? Math.floor(args.limit) : 20 });
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_plan') {
      const res = planTransactionOnDisk(args.projectDir, args.ops, {
        subDir: args.subDir,
        strictCheck: args.strictCheck,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_verify') {
      if (args.mode === 'keygen') {
        const res = generateSigningKeyPair(args.projectDir, { writeFiles: true });
        return {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res) }],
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
          content: [{ type: 'text', text: JSON.stringify(res) }],
        };
      }
      if (args.mode === 'verify_all') {
        const res = verifyAllReceipts(args.projectDir, {
          typecheck: !!args.typecheck,
          requireSignature: !!args.requireSignature,
        });
        return {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res) }],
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_py_map') {
      const res = buildPythonSymbolMap(args.projectDir, { subDir: args.subDir });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_py_apply') {
      const res = executePythonTransactionOnDisk(args.projectDir, args.ops, {
        subDir: args.subDir,
        dryRun: !!args.dryRun,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_poly_map') {
      const res = defaultRegistry.mapPolyglot(args.projectDir, {
        language: args.language || 'auto',
        subDir: args.subDir,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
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
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_ail_slice') {
      const refs = args.refs && args.refs !== 'none' ? args.refs : false;
      const res = sliceOnDisk(args.projectDir, args.file, args.targetFn, {
        refs,
        instr: args.instr || '',
        includeDoc: !!args.includeDoc,
        autoFull: !!args.autoFull,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
      };
    }

    if (name === 'tsop_ail_apply') {
      const res = applyAilOnDisk(args.projectDir, args.file, args.patch, {
        targetFn: args.targetFn || null,
        sourceHash: args.sourceHash || null,
        dryRun: !!args.dryRun,
        allowUnusedLocals: !!args.allowUnusedLocals,
      });
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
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

  function dispatch(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
      sendMessage({ jsonrpc: '2.0', id: req && typeof req === 'object' && !Array.isArray(req) && req.id !== undefined ? req.id : null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    try {
      handleRpc(req);
    } catch (err) {
      if (req.id !== undefined && req.id !== null) {
        sendMessage({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: `Internal error: ${err?.message || err}` } });
      }
    }
  }

  function parseAndDispatch(text) {
    let req;
    try {
      req = JSON.parse(text);
    } catch (err) {
      sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }
    dispatch(req);
  }

  function handleRpc(req) {
    const { id, method, params } = req;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'initialize') {
      if (isNotification) return;
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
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
      if (isNotification) return;
      sendMessage({ jsonrpc: '2.0', id, result: { tools: ACTIVE_TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      if (isNotification) return;
      const result = handleToolCall(params?.name, params?.arguments);
      if (result === null) {
        sendMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      } else {
        sendMessage({ jsonrpc: '2.0', id, result });
      }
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

      const headHint = buf.subarray(0, 200).toString('ascii').toLowerCase();
      const looksHeaderFramed = /^content-(length|type):/.test(headHint);
      if (looksHeaderFramed) {
        framingMode = 'content-length';
        let headerEnd = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (headerEnd === -1) {
          headerEnd = buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (headerEnd === -1) return;
        const headerStr = buf.subarray(0, headerEnd).toString('ascii');
        const m = headerStr.match(/content-length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(headerEnd + sepLen);
          continue;
        }
        const len = parseInt(m[1], 10);
        const bodyStart = headerEnd + sepLen;
        if (buf.length < bodyStart + len) return;
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.subarray(bodyStart + len);
        parseAndDispatch(body);
        continue;
      }

      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      framingMode = 'ndjson';
      parseAndDispatch(line);
    }
  }

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });

  process.stdin.on('end', () => {
    // A final NDJSON message without a trailing newline must still be handled.
    if (buf.length > 0) {
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (tail && !/^content-(length|type):/i.test(tail)) parseAndDispatch(tail);
    }
    // Let queued stdout writes flush (piped stdout is async on some platforms) before exiting.
    if (process.stdout.writableLength > 0) process.stdout.once('drain', () => process.exit(0));
    else process.exit(0);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  startMcpStdioServer();
}
