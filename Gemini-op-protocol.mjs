// Gemini-op-protocol.mjs — v0.5.0 Formal Op-Protocol v1 SDK, Polyglot Adapter Registry,
// Schema Validator, Git-Native PR Diff Auditor & Git Hook Installer.
// Connects TypeScript (TS-Op), Python (Py-Op), Rust (Rs-Op), and any custom 3rd-party adapter
// under one unified transaction, Ed25519 signature, trust-store, and PR compliance contract.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  statSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
} from 'node:fs';
import { join, resolve, extname, relative, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ts,
  ENGINE_VERSION,
  loadProjectFromDisk,
  buildSymbolMap,
  executeTransactionOnDisk,
  planTransactionOnDisk,
  generateReceipt,
  undoTransactionOnDisk,
  verifyAllReceipts,
  loadTrustStore,
  resolveContainedSubDir,
} from './Gemini-tsop-engine.mjs';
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

const __dirname = dirname(fileURLToPath(import.meta.url));
export const OP_PROTOCOL_VERSION = '1.0.0';
export const OP_SCHEMA_PATH = join(__dirname, 'Gemini-op-protocol-v1.schema.json');

const SCAN_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.tsop',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.turbo',
  'coverage',
]);

// ============================================================================
// Runtime Validators (Op-Protocol v1 Receipt Schema & Adapter Contract)
// ============================================================================
export function validateReceiptSchema(receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== 'object') {
    return { valid: false, errors: ['Receipt must be a JSON object'] };
  }
  const allowedSchemas = ['op-verification-receipt/v1', 'tsop-verification-receipt/v1'];
  if (!allowedSchemas.includes(receipt.schema)) {
    errors.push(`Invalid schema: ${receipt.schema}`);
  }
  if (typeof receipt.language !== 'string' || !receipt.language.length) {
    errors.push('Missing or invalid language');
  }
  if (typeof receipt.txId !== 'string' || receipt.txId.length < 4) {
    errors.push('Missing or invalid txId');
  }
  if (typeof receipt.timestamp !== 'string' || Number.isNaN(Date.parse(receipt.timestamp))) {
    errors.push('Missing or invalid ISO timestamp');
  }
  if (!Array.isArray(receipt.ops)) errors.push('ops must be an array');
  if (!Array.isArray(receipt.changedFiles)) errors.push('changedFiles must be an array');
  const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isPlainObj(receipt.beforeHashes)) {
    errors.push('beforeHashes must be an object');
  }
  if (!isPlainObj(receipt.afterHashes)) {
    errors.push('afterHashes must be an object');
  }
  if (
    !receipt.compilerCheck ||
    !Number.isInteger(receipt.compilerCheck.baselineErrors) || receipt.compilerCheck.baselineErrors < 0 ||
    !Number.isInteger(receipt.compilerCheck.newTypeErrors) || receipt.compilerCheck.newTypeErrors < 0 ||
    typeof receipt.compilerCheck.passed !== 'boolean'
  ) {
    errors.push('compilerCheck must contain numeric baselineErrors, newTypeErrors, and boolean passed');
  }
  if (typeof receipt.receiptHash !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.receiptHash)) {
    errors.push('receiptHash must be a 64-char hex SHA-256 digest');
  }
  if (receipt.signature !== undefined) {
    const s = receipt.signature;
    if (!s || s.alg !== 'Ed25519' || !/^[a-f0-9]{16}$/.test(s.keyId || '') || typeof s.sig !== 'string' || s.sig.length < 64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s.sig)) {
      errors.push('signature must be a valid Ed25519 signature object { alg, keyId, sig }');
    }
  }
  return { valid: errors.length === 0, errors };
}

export function validateAdapterContract(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== 'object') {
    return { valid: false, errors: ['Adapter must be an object'] };
  }
  if (typeof adapter.id !== 'string' || !/^[a-z0-9_-]+$/.test(adapter.id)) {
    errors.push('adapter.id must be a lowercase alphanumeric identifier');
  }
  if (!Array.isArray(adapter.extensions) || adapter.extensions.length === 0) {
    errors.push('adapter.extensions must be a non-empty array (e.g. [".go"])');
  }
  for (const fnName of ['detect', 'map', 'plan', 'apply']) {
    if (typeof adapter[fnName] !== 'function') {
      errors.push(`adapter.${fnName} must be a function`);
    }
  }
  return { valid: errors.length === 0, errors };
}

// ============================================================================
// Op-Protocol v1 Universal Polyglot Adapter Registry
// ============================================================================
export class OpProtocolRegistry {
  constructor() {
    this._adapters = new Map();
    this._extIndex = new Map();
  }

  registerAdapter(adapter) {
    const check = validateAdapterContract(adapter);
    if (!check.valid) {
      throw new Error(`Invalid Op-Protocol adapter contract: ${check.errors.join('; ')}`);
    }
    this._adapters.set(adapter.id, adapter);
    for (const ext of adapter.extensions) {
      this._extIndex.set(ext.toLowerCase(), adapter.id);
    }
    return this;
  }

  getAdapter(id) {
    return this._adapters.get(id) || null;
  }

  getAdapterForFile(filePath) {
    const ext = extname(String(filePath || '')).toLowerCase();
    const id = this._extIndex.get(ext);
    return id ? this._adapters.get(id) : null;
  }

  listAdapters() {
    const out = [];
    for (const adapter of this._adapters.values()) {
      const rt = adapter.detect();
      out.push({
        id: adapter.id,
        name: adapter.name || adapter.id,
        extensions: adapter.extensions,
        supportedOps: adapter.supportedOps || ['@rename', '@addparam', '@move'],
        available: !!rt.available,
        runtimeVersion: rt.version || null,
      });
    }
    return out;
  }

  inferLanguageFromOps(opsText) {
    const lines = String(opsText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'))
      .map((l) => l.replace(/\s+(?:\/\/|#)(?:\s.*|$)/, '')); // trailing comment must not contribute file tokens
    for (const line of lines) {
      const tokens = line.split(/\s+/);
      for (const tok of tokens.slice(1)) {
        const adapter = this.getAdapterForFile(tok);
        if (adapter) return adapter.id;
      }
    }
    return null;
  }

  detectProjectLanguages(rootDir, opts = {}) {
    const absRoot = resolve(rootDir);
    const scanRoot = opts.subDir ? resolveContainedSubDir(absRoot, opts.subDir) : absRoot;
    if (!existsSync(scanRoot)) throw new Error(`Directory not found: ${scanRoot}`);

    const counts = new Map();
    const walk = (dir, depth = 0) => {
      if (depth > 8) return;
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        if (SCAN_IGNORE_DIRS.has(dirent.name)) continue;
        const full = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(full, depth + 1);
        } else if (dirent.isFile()) {
          const ext = extname(dirent.name).toLowerCase();
          const langId = this._extIndex.get(ext);
          if (langId) {
            counts.set(langId, (counts.get(langId) || 0) + 1);
          }
        }
      }
    };
    walk(scanRoot);

    const detected = [];
    for (const [langId, fileCount] of counts.entries()) {
      const adapter = this._adapters.get(langId);
      const rt = adapter.detect();
      detected.push({
        language: langId,
        name: adapter.name || langId,
        fileCount,
        available: !!rt.available,
        runtimeVersion: rt.version || null,
      });
    }
    detected.sort((a, b) => b.fileCount - a.fileCount);
    return {
      ok: true,
      protocolVersion: OP_PROTOCOL_VERSION,
      rootDir: absRoot,
      subDir: opts.subDir || null,
      languages: detected,
    };
  }

  mapPolyglot(rootDir, opts = {}) {
    const t0 = Date.now();
    const { language, subDir } = opts;
    if (language && language !== 'auto') {
      const adapter = this.getAdapter(language);
      if (!adapter) throw new Error(`Unknown Op-Protocol language adapter: "${language}"`);
      return adapter.map(rootDir, { subDir });
    }

    const detected = this.detectProjectLanguages(rootDir, { subDir });
    const maps = {};
    let totalFiles = 0;
    let totalFullTokens = 0;
    let totalMapTokens = 0;
    const sections = [];

    for (const entry of detected.languages) {
      if (!entry.available) continue;
      const adapter = this.getAdapter(entry.language);
      const m = adapter.map(rootDir, { subDir });
      maps[entry.language] = m;
      totalFiles += m.fileCount || 0;
      totalFullTokens += m.fullTokensEst || 0;
      totalMapTokens += m.mapTokensEst || 0;
      sections.push(`=== [${entry.language.toUpperCase()}] (${m.fileCount} files) ===\n${m.mapText}`);
    }

    return {
      ok: true,
      protocolVersion: OP_PROTOCOL_VERSION,
      languages: Object.keys(maps),
      totalFiles,
      fullTokensEst: totalFullTokens,
      mapTokensEst: totalMapTokens,
      compressionRatioPct:
        totalFullTokens > 0 ? Number(((totalMapTokens / totalFullTokens) * 100).toFixed(1)) : 0,
      maps,
      combinedMapText: sections.join('\n\n'),
      elapsedMs: Date.now() - t0,
    };
  }

  // Split ops text into op chunks (a header line starting with "@" plus its body lines) and tag each with a language.
  // Returns null when ops cannot be assigned. "@organize" without a file path is TypeScript-only.
  _splitOpsByLanguage(opsText) {
    const lines = String(opsText || '').split(/\r?\n/);
    const chunks = [];
    let cur = null;
    let inBlock = false;
    for (const raw of lines) {
      const t = raw.trim();
      if (inBlock) { cur.lines.push(raw); if (t === '>>>') inBlock = false; continue; }
      if (!inBlock && /^```/.test(t)) continue; // markdown code fence around ops
      if (t.startsWith('@')) {
        cur = { lines: [raw], lang: this.inferLanguageFromOps(t) };
        if (!cur.lang && /^@organize\b/.test(t)) cur.lang = 'typescript';
        chunks.push(cur);
        continue;
      }
      if (t === '<<<' && cur) { inBlock = true; cur.lines.push(raw); continue; }
      if (cur) cur.lines.push(raw);
      else if (t) { cur = { lines: [raw], lang: null, comment: true }; chunks.push(cur); }
    }
    return chunks.filter((c) => !c.comment);
  }

  _resolveOpsLanguage(opsText, opts) {
    if (opts.language && opts.language !== 'auto') return { lang: opts.language };
    const chunks = this._splitOpsByLanguage(opsText);
    if (chunks.length && chunks.every((c) => c.lang)) {
      const langs = [...new Set(chunks.map((c) => c.lang))];
      if (langs.length === 1) return { lang: langs[0] };
      return { mixed: chunks };
    }
    return { lang: this.inferLanguageFromOps(opsText) };
  }

  planPolyglot(rootDir, opsText, opts = {}) {
    const rl = this._resolveOpsLanguage(opsText, opts);
    if (rl.mixed) {
      // Plans are read-only, so chained ops of one language must be planned together (later ops see earlier ones);
      // different languages touch different files and stay independent.
      const byLang = new Map();
      for (const c of rl.mixed) {
        if (!byLang.has(c.lang)) byLang.set(c.lang, []);
        byLang.get(c.lang).push(...c.lines);
      }
      const results = [...byLang.entries()].map(([lang, lines]) => {
        const a = this.getAdapter(lang);
        if (!a) throw new Error(`Unknown Op-Protocol language adapter: "${lang}"`);
        return { language: lang, ...a.plan(rootDir, lines.join('\n'), opts) };
      });
      return { ok: results.every((r) => r.ok), language: 'mixed', results, elapsedMs: results.reduce((n, r) => n + (r.elapsedMs || 0), 0) };
    }
    const lang = rl.lang;
    if (!lang) {
      throw new Error('Could not infer language from opsText. Specify --lang <typescript|python|rust>.');
    }
    const adapter = this.getAdapter(lang);
    if (!adapter) throw new Error(`Unknown Op-Protocol language adapter: "${lang}"`);
    return adapter.plan(rootDir, opsText, opts);
  }

  // Mixed-language ops: apply one language group at a time; if a later group fails, undo the earlier ones.
  _applyMixed(rootDir, chunks, opts) {
    const t0 = Date.now();
    const groups = [];
    // Different languages touch disjoint files, so every language's ops run as ONE group (in first-appearance order).
    // Interleaved TS->Py->TS would otherwise dry-run against stale files and write self-drifting receipts.
    for (const c of chunks) {
      const g = groups.find((x) => x.lang === c.lang);
      if (g) g.lines.push(...c.lines);
      else groups.push({ lang: c.lang, lines: [...c.lines] });
    }
    const done = [];
    const results = [];
    for (const g of groups) {
      const adapter = this.getAdapter(g.lang);
      if (!adapter) throw new Error(`Unknown Op-Protocol language adapter: "${g.lang}"`);
      let r;
      try { r = adapter.apply(rootDir, g.lines.join('\n'), { ...opts, writeReceipt: false, sign: false }); }
      catch (e) { r = { ok: false, error: e?.message || String(e), message: e?.message || String(e) }; }
      results.push({ language: g.lang, ...r });
      if (!r.ok) {
        const rolledBack = [];
        if (!opts.dryRun) {
          for (const d of done.reverse()) {
            try { rolledBack.push({ txId: d.txId, ok: !!undoTransactionOnDisk(rootDir, { txId: d.txId }).ok }); }
            catch (e) { rolledBack.push({ txId: d.txId, ok: false, error: e?.message }); }
          }
        }
        return { ok: false, language: 'mixed', results, rolledBack, message: `Mixed-language transaction failed in ${g.lang}; earlier groups rolled back.`, elapsedMs: Date.now() - t0 };
      }
      if (r.txId && !opts.dryRun) done.push(r);
    }
    const out = {
      ok: true,
      language: 'mixed',
      txId: done.length ? done[done.length - 1].txId : undefined,
      txIds: done.map((d) => d.txId),
      changedFiles: results.flatMap((r) => r.changedFiles || []),
      results,
      elapsedMs: Date.now() - t0,
    };
    if (opts.writeReceipt || opts.sign) {
      out.receipts = done.map((d) => {
        let rec;
        try { rec = generateReceipt(rootDir, { txId: d.txId, writeFile: true, sign: !!opts.sign, privateKeyPath: opts.privateKeyPath, privateKeyPem: opts.privateKeyPem }); }
        catch (e) { rec = { ok: false, error: e?.message || String(e) }; }
        return { txId: d.txId, ok: !!rec.ok, receiptPath: rec.savedPath || null, signed: !!rec.signed, ...(rec.ok ? {} : { error: rec.error }) };
      });
      if (out.receipts.some((r) => !r.ok || (opts.sign && !r.signed))) {
        const rolledBack = [];
        for (const d of [...done].reverse()) {
          try { rolledBack.push({ txId: d.txId, ok: !!undoTransactionOnDisk(rootDir, { txId: d.txId }).ok }); }
          catch (e) { rolledBack.push({ txId: d.txId, ok: false, error: e?.message }); }
        }
        out.ok = false;
        out.rolledBack = rolledBack;
        out.receiptError = out.receipts.find((r) => r.error)?.error || 'receipt signing failed';
        out.message = `Receipt ${opts.sign ? 'signing' : 'writing'} failed (${out.receiptError}); transactions rolled back.`;
      }
    }
    return out;
  }

  applyPolyglot(rootDir, opsText, opts = {}) {
    const rl = this._resolveOpsLanguage(opsText, opts);
    if (rl.mixed) return this._applyMixed(rootDir, rl.mixed, opts);
    const lang = rl.lang;
    if (!lang) {
      throw new Error('Could not infer language from opsText. Specify --lang <typescript|python|rust>.');
    }
    const adapter = this.getAdapter(lang);
    if (!adapter) throw new Error(`Unknown Op-Protocol language adapter: "${lang}"`);
    const res = adapter.apply(rootDir, opsText, opts);

    // Optional one-shot Ed25519 receipt signing & writing
    if (res.ok && res.txId && (opts.writeReceipt || opts.sign)) {
      let rec;
      try {
        rec = generateReceipt(rootDir, {
          txId: res.txId,
          writeFile: true,
          sign: !!opts.sign,
          privateKeyPath: opts.privateKeyPath,
          privateKeyPem: opts.privateKeyPem,
        });
      } catch (e) { rec = { ok: false, error: e?.message || String(e) }; }
      res.receipt = rec.ok ? rec.receipt : null;
      res.receiptPath = rec.savedPath || null;
      res.receiptSigned = !!rec.signed;
      if (!rec.ok) res.receiptError = rec.error;
      if (!rec.ok || (opts.sign && !rec.signed)) {
        // The caller asked for a (signed) receipt; delivering unsigned changes as "ok" would mislead CI/audit users.
        if (!res.receiptError) res.receiptError = 'receipt signing failed';
        let rolled = false;
        if (!opts.dryRun) {
          try { rolled = !!undoTransactionOnDisk(rootDir, { txId: res.txId }).ok; } catch { rolled = false; }
        }
        res.ok = false;
        res.rolledBack = rolled;
        res.message = `Receipt ${opts.sign ? 'signing' : 'writing'} failed (${res.receiptError}); ${rolled ? 'transaction rolled back' : 'transaction could NOT be rolled back automatically - run undo with txId ' + res.txId}.`;
      }
    }
    return res;
  }
}

// Built-in official adapters (TypeScript, Python, Rust)
export const builtInAdapters = [
  {
    id: 'typescript',
    name: 'TS-Op (TypeScript Compiler API)',
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    supportedOps: ['@rename', '@addparam', '@dropparam', '@reorderparam', '@move', '@organize', '@replace', '@patch', '@create', '@addimport'],
    detect: () => ({ available: true, version: `TypeScript ${ts.version}` }),
    map: (rootDir, opts = {}) => {
      const proj = loadProjectFromDisk(rootDir, { subDir: opts.subDir, useDiskCache: true });
      const res = buildSymbolMap(proj.files, proj.compilerOptions);
      return { ok: true, language: 'typescript', runtimeVersion: `TypeScript ${ts.version}`, ...res };
    },
    plan: (rootDir, opsText, opts = {}) => planTransactionOnDisk(rootDir, opsText, opts),
    apply: (rootDir, opsText, opts = {}) => executeTransactionOnDisk(rootDir, opsText, opts),
  },
  {
    id: 'python',
    name: 'Py-Op (Python AST + Tokenize)',
    extensions: ['.py'],
    supportedOps: ['@rename', '@addparam', '@move'],
    detect: () => {
      const bin = detectPythonBinary();
      return { available: !!bin, version: bin ? `${bin} (stdlib ast)` : null };
    },
    map: (rootDir, opts = {}) => buildPythonSymbolMap(rootDir, opts),
    plan: (rootDir, opsText, opts = {}) => planPythonTransactionOnDisk(rootDir, opsText, opts),
    apply: (rootDir, opsText, opts = {}) => executePythonTransactionOnDisk(rootDir, opsText, opts),
  },
  {
    id: 'rust',
    name: 'Rs-Op (Rust Lexer + rustc/cargo Compiler Check)',
    extensions: ['.rs'],
    supportedOps: ['@rename', '@addparam', '@move'],
    detect: () => {
      const tc = detectRustToolchains();
      return { available: tc.available, version: tc.rustcVersion };
    },
    map: (rootDir, opts = {}) => buildRustSymbolMap(rootDir, opts),
    plan: (rootDir, opsText, opts = {}) => planRustTransactionOnDisk(rootDir, opsText, opts),
    apply: (rootDir, opsText, opts = {}) => executeRustTransactionOnDisk(rootDir, opsText, opts),
  },
];

export const defaultRegistry = new OpProtocolRegistry();
for (const a of builtInAdapters) {
  defaultRegistry.registerAdapter(a);
}

// ============================================================================
// v0.5.0 Git-Native PR Diff Compliance Auditor (`tsop audit`)
// ============================================================================
function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
}

function getGitChangedFiles(absRoot, opts = {}) {
  const { baseRef, headRef = 'HEAD' } = opts;
  const checkGit = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: absRoot,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (checkGit.status !== 0) {
    return { isGitRepo: false, files: [], error: 'Not a Git repository.' };
  }

  const changedSet = new Set();
  for (const ref of [baseRef, headRef]) {
    if (ref !== undefined && ref !== null && (typeof ref !== 'string' || ref.startsWith('-') || /[\r\n\0]/.test(ref))) {
      return { isGitRepo: true, files: [], error: `Invalid git ref: ${JSON.stringify(ref)}` };
    }
  }
  // Paths must be relative to absRoot (monorepo sub-directory support) and unquoted (non-ASCII names): use -z + --relative.
  const gitArgs = (args) => ['-c', 'core.quotepath=false', ...args];
  const splitZ = (out) => String(out || '').split('\0').filter(Boolean);
  if (baseRef) {
    const r = spawnSync('git', gitArgs(['diff', '--name-only', '-z', '--relative', `${baseRef}...${headRef}`, '--', '.']), {
      cwd: absRoot,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (r.status !== 0) {
      // Fallback to two-dot diff if merge-base doesn't exist
      const r2 = spawnSync('git', gitArgs(['diff', '--name-only', '-z', '--relative', `${baseRef}..${headRef}`, '--', '.']), {
        cwd: absRoot,
        encoding: 'utf8',
        timeout: 10000,
      });
      if (r2.status !== 0) {
        return { isGitRepo: true, files: [], error: (r2.stderr || r.stderr || 'git diff failed').trim() };
      }
      for (const l of splitZ(r2.stdout)) changedSet.add(normalizeRel(l));
    } else {
      for (const l of splitZ(r.stdout)) changedSet.add(normalizeRel(l));
    }
  } else {
    // Working tree audit: staged + unstaged + untracked
    const pre = spawnSync('git', ['rev-parse', '--show-prefix'], { cwd: absRoot, encoding: 'utf8', timeout: 5000 });
    const prefix = normalizeRel((pre.stdout || '').trim());
    const r = spawnSync('git', gitArgs(['status', '--porcelain', '-z', '-uall', '--', '.']), {
      cwd: absRoot,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (r.status !== 0) {
      return { isGitRepo: true, files: [], error: (r.stderr || 'git status failed').trim() };
    }
    const entries = splitZ(r.stdout);
    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      if (ent.length < 4) continue;
      const xy = ent.slice(0, 2);
      const pathPart = ent.slice(3);
      // Renames/copies carry the ORIGINAL path as the next NUL-separated record.
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
      let rel = normalizeRel(pathPart);
      if (prefix && rel.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) rel = rel.slice(prefix.length + (prefix.endsWith('/') ? 0 : 1));
      changedSet.add(rel);
    }
  }

  return { isGitRepo: true, files: [...changedSet].sort() };
}

export function auditGitPr(rootDir, opts = {}) {
  const {
    baseRef = null,
    headRef = 'HEAD',
    requireSignature = false,
    minCoverage = 0,
    typecheck = false,
    registry = defaultRegistry,
  } = opts;
  const absRoot = resolve(rootDir);
  const mcNum = typeof minCoverage === 'string' && minCoverage.trim() !== '' ? Number(minCoverage) : minCoverage;
  if (typeof mcNum !== 'number' || !Number.isFinite(mcNum) || mcNum < 0 || mcNum > 100) {
    return { ok: false, status: 'INVALID_ARGUMENT', error: `minCoverage must be a finite number between 0 and 100 (got ${JSON.stringify(minCoverage)})` };
  }
  const gitRes = getGitChangedFiles(absRoot, { baseRef, headRef });

  if (!gitRes.isGitRepo || gitRes.error) {
    return {
      ok: false,
      status: 'GIT_ERROR',
      error: gitRes.error || 'Git check failed',
    };
  }

  // Filter changed files to supported code extensions (skip .tsop metadata & non-code files)
  const codeFiles = gitRes.files.filter((f) => {
    if (f.startsWith('.tsop/')) return false;
    return !!registry.getAdapterForFile(f);
  });

  // Load and verify all receipts (without failing early on unsigned so we can classify cleanly)
  const batch = verifyAllReceipts(absRoot, { typecheck, requireSignature: false });
  const fileReceiptMap = new Map();

  for (const r of batch.results || []) {
    // Re-read receipt JSON to get subDir & changedFiles accurately
    const fullReceiptPath = join(absRoot, r.file);
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(fullReceiptPath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const subNorm = normalizeRel(parsed.subDir).replace(/\/+$/, '').replace(/^\.$/, '');
    const prefix = subNorm ? `${subNorm}/` : '';
    const fileResByRel = new Map((r.fileResults || []).map((fr) => [normalizeRel(fr.file), fr]));
    const receiptHardFail =
      r.status === 'TAMPERED' ||
      r.status === 'INVALID_SIGNATURE' ||
      r.status === 'KEY_REVOKED' ||
      r.status === 'UNDONE' ||
      r.status === 'INVALID' ||
      r.status === 'INVALID_JSON' ||
      r.status === 'TYPECHECK_FAILED' ||
      r.status === 'COMPILER_CHECK_FAILED';

    for (const rel of parsed.changedFiles || []) {
      const repoRel = normalizeRel(`${prefix}${rel}`);
      const fr = fileResByRel.get(normalizeRel(rel));
      const fileOk = !receiptHardFail && (fr ? fr.ok : r.ok);
      const fileStatus = receiptHardFail ? r.status : fileOk ? 'VERIFIED' : 'DRIFT_DETECTED';
      const prev = fileReceiptMap.get(repoRel);
      // Prefer a verified & signed receipt over older/drifted ones if multiple transactions touched the same file
      const rank = (entry) => {
        if (!entry) return -1;
        if (entry.ok && entry.signatureStatus === 'VALID') return 4;
        if (entry.ok) return 3;
        return 1;
      };
      const candidate = {
        txId: r.txId,
        language: r.language || parsed.language || 'typescript',
        ok: fileOk,
        status: fileStatus,
        signatureStatus: r.signatureStatus || 'UNSIGNED',
        signer: r.signer || null,
        receiptFile: r.file,
      };
      if (rank(candidate) >= rank(prev)) {
        fileReceiptMap.set(repoRel, candidate);
      }
    }
  }

  const classified = [];
  let signedVerified = 0;
  let unsignedVerified = 0;
  let driftedOrInvalid = 0;
  let unverified = 0;

  for (const file of codeFiles) {
    const rec = fileReceiptMap.get(file);
    if (!rec) {
      unverified++;
      classified.push({ file, classification: 'UNVERIFIED', reason: 'No Op-Protocol receipt covers this file.' });
    } else if (!rec.ok) {
      driftedOrInvalid++;
      classified.push({
        file,
        classification: 'DRIFTED_OR_INVALID',
        txId: rec.txId,
        status: rec.status,
        signatureStatus: rec.signatureStatus,
        reason: `Receipt ${rec.txId} failed verification (${rec.status}).`,
      });
    } else if (rec.signatureStatus === 'VALID') {
      signedVerified++;
      classified.push({
        file,
        classification: 'COMPILER_VERIFIED_SIGNED',
        txId: rec.txId,
        language: rec.language,
        signer: rec.signer,
      });
    } else {
      unsignedVerified++;
      classified.push({
        file,
        classification: 'COMPILER_VERIFIED_UNSIGNED',
        txId: rec.txId,
        language: rec.language,
      });
    }
  }

  const compliantCount = requireSignature ? signedVerified : signedVerified + unsignedVerified;
  const coveragePct =
    codeFiles.length === 0 ? 100 : Number(((compliantCount / codeFiles.length) * 100).toFixed(1));
  const revokedOrBadReceipts = (batch.results || []).filter(
    (r) => r.status === 'KEY_REVOKED' || r.status === 'TAMPERED' || r.status === 'INVALID_SIGNATURE' || r.status === 'INVALID_JSON' || r.status === 'INVALID' || r.status === 'COMPILER_CHECK_FAILED' || r.status === 'TYPECHECK_FAILED'
  );

  let trustInfo = { keys: [] };
  let trustStoreError = null;
  try { trustInfo = loadTrustStore(absRoot); } catch (e) { trustStoreError = e.message; }
  const policyPassed =
    !trustStoreError &&
    driftedOrInvalid === 0 &&
    revokedOrBadReceipts.length === 0 &&
    coveragePct >= Number(minCoverage || 0) &&
    (!requireSignature || unsignedVerified === 0);

  const status = policyPassed ? 'COMPLIANT' : 'NON_COMPLIANT';

  const mdLines = [
    `### Op-Protocol v1 Git PR Compliance Audit — **${status}**`,
    '',
    `- **Diff Scope**: \`${baseRef ? `${baseRef}...${headRef}` : 'working-tree'}\` (${codeFiles.length} code file(s) changed)`,
    `- **Verification Coverage**: **${coveragePct}%** (${compliantCount}/${codeFiles.length} compliant, min required: ${minCoverage}%)`,
    `- **Breakdown**: Signed Verified=\`${signedVerified}\` | Unsigned Verified=\`${unsignedVerified}\` | Unverified Manual/Raw=\`${unverified}\` | Drifted/Invalid=\`${driftedOrInvalid}\``,
    `- **Org Trust Store**: \`${trustInfo.keys.length}\` key(s) registered`,
    '',
    '| File | Classification | Receipt | Details |',
    '| :--- | :--- | :--- | :--- |',
    ...classified.map(
      (c) =>
        `| \`${c.file}\` | **${c.classification}** | \`${c.txId || '-'}\` | ${c.signer ? `${c.signer.owner} (${c.signer.role})` : c.reason || c.language || '-'} |`
    ),
  ];

  return {
    ok: policyPassed,
    status,
    protocolVersion: OP_PROTOCOL_VERSION,
    engineVersion: ENGINE_VERSION,
    scope: baseRef ? `${baseRef}...${headRef}` : 'working-tree',
    totalChangedFiles: gitRes.files.length,
    codeFilesCount: codeFiles.length,
    coveragePct,
    minCoverage: Number(minCoverage || 0),
    requireSignature,
    counts: {
      signedVerified,
      unsignedVerified,
      unverified,
      driftedOrInvalid,
    },
    revokedOrBadReceiptsCount: revokedOrBadReceipts.length,
    files: classified,
    markdownReport: mdLines.join('\n'),
    message: `${status}: ${coveragePct}% compiler-verified coverage (${compliantCount}/${codeFiles.length} code files; ${signedVerified} Ed25519 signed, ${unverified} unverified, ${driftedOrInvalid} drifted/invalid).`,
  };
}

// ============================================================================
// Git Hook Installer (`tsop hook install`)
// ============================================================================
export function installGitHook(rootDir, opts = {}) {
  const { hook = 'pre-commit', requireSignature = false, force = false } = opts;
  const absRoot = resolve(rootDir);
  let hooksDir = join(absRoot, '.git', 'hooks');
  try {
    const dotGit = join(absRoot, '.git');
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      // Worktree / submodule: `.git` is a pointer file "gitdir: <path>"; hooks live in the common git dir.
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (m) {
        const gitDir = resolve(absRoot, m[1]);
        let common = gitDir;
        const cf = join(gitDir, 'commondir');
        if (existsSync(cf)) common = resolve(gitDir, readFileSync(cf, 'utf8').trim());
        hooksDir = join(common, 'hooks');
      }
    }
  } catch { /* fall through to default */ }
  if (!existsSync(hooksDir)) {
    return { ok: false, error: `Git hooks directory not found: ${hooksDir} (initialize git first)` };
  }
  if (typeof hook !== 'string' || !/^[A-Za-z0-9_-]+$/.test(hook)) {
    return { ok: false, error: `Invalid git hook name: ${JSON.stringify(hook)}` };
  }
  const hookPath = join(hooksDir, hook);
  if (existsSync(hookPath) && !force) {
    return {
      ok: false,
      skipped: true,
      hookPath,
      error: `Git hook "${hook}" already exists at ${hookPath}. Pass --force to overwrite.`,
    };
  }
  const cliAbs = join(__dirname, 'Gemini-tsop-cli.mjs').replace(/\\/g, '/');
  const sigFlag = requireSignature ? ' --require-signature' : '';
  const script = `#!/bin/sh
# Installed by Op-Protocol / TS-Op v${ENGINE_VERSION}
echo "[Op-Protocol] Running ${hook} receipt verification gate..."
node "${cliAbs}" verify . --all${sigFlag}
STATUS=$?
if [ $STATUS -ne 0 ]; then
  echo "[Op-Protocol] ${hook} blocked: receipt verification failed."
  exit $STATUS
fi
exit 0
`;
  writeFileSync(hookPath, script, 'utf8');
  try {
    chmodSync(hookPath, 0o755);
  } catch {
    // Windows chmod is best-effort
  }
  return { ok: true, hook, hookPath, requireSignature, message: `Installed Op-Protocol ${hook} hook at ${hookPath}` };
}
