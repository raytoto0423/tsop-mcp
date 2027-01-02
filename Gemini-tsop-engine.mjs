// Gemini-tsop-engine.mjs — v0.4.0 Production Compiler-API Semantic Edit, Watcher Cache & Signed Verification Engine (TS-Op)
// Features:
//  - Single-pass DiskProjectCache (mtime/size stat-diff + fs.watch dirty queue) for sub-5ms warm loads
//  - Real disk TypeScript repository loader (auto-detects tsconfig.json, workspace aliases & .tsoprc.json)
//  - Semantic ops:
//      @rename <file> <Symbol|Class.m|Interface.p|Type.p|Enum.m> -> <NewName>
//      @addparam <file> <Func|Class.method|Class.constructor> (<param>: <Type>) [call:<argExpr>]
//      @dropparam <file> <Func|Class.method|Class.constructor> <paramName>
//      @reorderparam <file> <Func|Class.method|Class.constructor> <p1,p2,...>
//      @move <fromFile> <Symbol> -> <toFile>
//      @organize <file|*>
//      @replace <file> <Symbol|Class.member> <<< ... >>>
//      @patch <file> <Symbol|Class.member> <<< old\n===\nnew >>>   (v0.5.12: edit a snippet inside a symbol)
//      @create <file.ts> <<< ... >>>   (v0.5.12: new file)
//      @addimport <file> import { a } from './x'   (v0.5.12)
//  - Persistent Incremental ts.LanguageService Session Cache + O(1) dir index + Diagnostic Snapshot Cache
//  - Atomic pre/post tsc diagnostic delta verification & automatic rollback
//  - Policy Guardrails (maxChangedFiles, protectedPaths, forbidTsIgnore, forbidExplicitAny)
//  - Blast-Radius Plan Simulator (`planTransactionOnDisk`)
//  - Cryptographic PR Verification Receipts + Ed25519 Signed Attestations + Batch PR Gate (`verifyAllReceipts`)
//  - Persistent Transaction Journal (.tsop/journal.jsonl) + Conflict-Safe Undo + History Telemetry
//  - Intelligent Hybrid Auto-Router (TS-Op vs Hybrid vs Search-Replace cost/safety classifier)

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  statSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  watch,
} from 'node:fs';
import { join, relative, dirname, basename, resolve, extname, posix, isAbsolute } from 'node:path';
import {
  createHash,
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as nodeModule from 'node:module';
const { createRequire } = nodeModule;
const enableCompileCache = nodeModule.enableCompileCache;

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// v0.5.16: V8 compile cache cuts cold start (typescript.js is ~9MB of JS to parse) on every new process.
try { if (!process.env.TSOP_NO_COMPILE_CACHE && typeof enableCompileCache === 'function') enableCompileCache(); } catch { /* optional */ }

function loadTypeScript() {
  const candidates = [
    join(__dirname, 'node_modules', 'typescript'),
    join(__dirname, '..', 'Gemini-killtest-v1', 'node_modules', 'typescript'),
    'typescript',
  ];
  for (const c of candidates) {
    try {
      const mod = require(c);
      const pkgPath = require.resolve(join(c, 'package.json'));
      return { ts: mod, tsLibDir: join(dirname(pkgPath), 'lib') };
    } catch {
      // try next candidate
    }
  }
  throw new Error('TypeScript compiler package not found. Run `npm install typescript`.');
}

export const { ts, tsLibDir: TS_LIB_DIR } = loadTypeScript();
export const ENGINE_VERSION = '0.5.0';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.tsop',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'out',
  '.vscode',
]);

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const LIB_CACHE = new Map();

function readLib(fileName) {
  if (LIB_CACHE.has(fileName)) return LIB_CACHE.get(fileName);
  // v0.5.16: virtual project paths ('/repo/...') never exist on disk; module resolution probes thousands of
  // them, and each failed readFileSync throws. Skip the disk for those.
  if (typeof fileName === 'string' && (fileName === '/repo' || fileName.startsWith('/repo/'))) return undefined;
  try {
    const text = readFileSync(fileName, 'utf8');
    LIB_CACHE.set(fileName, text);
    return text;
  } catch {
    LIB_CACHE.set(fileName, undefined);
    return undefined;
  }
}

export function sha256(text) {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex').slice(0, 16);
}

export function sha256Full(text) {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export const DEFAULT_POLICY = {
  maxChangedFiles: 50,
  protectedPaths: [],
  forbidTsIgnore: true,
  forbidExplicitAny: false,
  strictCheck: true,
  journalPath: '.tsop/journal.jsonl',
};

export function loadPolicy(absRoot, overrides = {}) {
  let fileCfg = {};
  const cfgPath = join(absRoot, '.tsoprc.json');
  if (existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      // Fail closed: a malformed policy file must not silently disable every guardrail.
      throw new Error(`.tsoprc.json is malformed and cannot be parsed (${e.message}). Fix or remove it before running TS-Op.`);
    }
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      throw new Error('.tsoprc.json must contain a JSON object.');
    }
  }
  const merged = {
    ...DEFAULT_POLICY,
    ...fileCfg,
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
  };
  if (typeof merged.journalPath !== 'string' || !merged.journalPath) merged.journalPath = DEFAULT_POLICY.journalPath;
  {
    const root = resolve(absRoot);
    const rel = relative(root, resolve(root, merged.journalPath));
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`journalPath "${merged.journalPath}" escapes the project root.`);
  }
  return merged;
}

function segToRegex(seg) {
  let re = '^';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') {
      while (seg[i + 1] === '*') i++;
      re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp(re + '$');
}

// Linear-time segment glob matcher (memoized DP; no catastrophic backtracking on `**/**/...`).
export function globMatch(pattern, path) {
  const pat = String(pattern).replace(/\\/g, '/').split('/').filter((x, i, arr) => !(x === '' && i > 0 && i < arr.length - 1) && x !== '.');
  const segs = String(path).replace(/\\/g, '/').split('/').filter((x) => x !== '' && x !== '.');
  // collapse consecutive ** segments
  const P = [];
  for (const x of pat) {
    if (x === '**' && P[P.length - 1] === '**') continue;
    P.push(x);
  }
  const res = P.map((x) => (x === '**' ? null : segToRegex(x)));
  const memo = new Map();
  const go = (i, j) => {
    const key = i * 100003 + j;
    if (memo.has(key)) return memo.get(key);
    let r;
    if (i === P.length) r = j === segs.length;
    else if (P[i] === '**') {
      r = false;
      for (let k = j; k <= segs.length && !r; k++) r = go(i + 1, k);
    } else r = j < segs.length && res[i].test(segs[j]) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

// Resolve a user-supplied subDir and refuse anything that escapes the project root.
export function resolveContainedSubDir(absRoot, subDir, label = 'subDir') {
  const root = resolve(absRoot);
  if (!subDir) return root;
  const full = resolve(root, subDir);
  const rel = relative(root, full);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} "${subDir}" escapes the project root.`);
  }
  return full;
}

// User-supplied file paths (receipt out/in, key files) must stay inside the project unless the caller (local CLI) opts out.
export function containUserPath(absRoot, p, label, allowExternal = false) {
  const full = resolve(absRoot, String(p));
  if (allowExternal) return full;
  const rel = relative(resolve(absRoot), full);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} "${p}" escapes the project root.`);
  }
  return full;
}

function addedTextHasAnyKeyword(text) {
  if (!text || !/\bany\b/.test(text)) return false;
  try {
    // Added diff lines are fragments (e.g. a class member without its class). Try several wrappers and
    // walk the one with the fewest syntax errors so `private m(x: (any))` is still parsed as a type.
    const contexts = [text, `class __W {\n${text}\n}`, `interface __W {\n${text}\n}`, `const __o = {\n${text}\n};`, `function __f() {\n${text}\n}`,
      `type __W = [\n${text}\n];`, `type __W = (\n${text}\n);`, `type __W = __G<\n${text}\n>;`, `function __f(\n${text}\n) {}`, `type __W =\n${text}\n;`];
    // Evaluate every wrapper with the minimal parse-error count; a fragment may be valid under several readings
    // (e.g. a lone `any` line is a class property name AND a tuple element type) so any reading with a keyword hit counts.
    const parsed = contexts.map((src) => {
      const sf = ts.createSourceFile('policy-added.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      return { sf, errs: (sf.parseDiagnostics || []).length };
    });
    const min = Math.min(...parsed.map((c) => c.errs));
    for (const c of parsed) {
      if (c.errs !== min) continue;
      let hit = false;
      const walk = (n) => {
        if (hit) return;
        if (n.kind === ts.SyntaxKind.AnyKeyword) { hit = true; return; }
        ts.forEachChild(n, walk);
      };
      walk(c.sf);
      if (hit) return true;
    }
    return false;
  } catch { return false; }
}

// Keep only comment text (everything else blanked, newlines preserved) so @ts-ignore in strings is not flagged.
function keepOnlyComments(text) {
  try {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
    let out = '';
    let pos = 0;
    for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
      const start = scanner.getTokenPos ? scanner.getTokenPos() : scanner.getTokenStart();
      const end = scanner.getTextPos ? scanner.getTextPos() : scanner.getTokenEnd();
      out += text.slice(pos, start).replace(/[^\n]/g, ' ');
      const chunk = text.slice(start, end);
      out += (t === ts.SyntaxKind.SingleLineCommentTrivia || t === ts.SyntaxKind.MultiLineCommentTrivia) ? chunk : chunk.replace(/[^\n]/g, ' ');
      pos = end;
    }
    return out + text.slice(pos).replace(/[^\n]/g, ' ');
  } catch { return null; }
}

// Blank out comments, string and template literals (keeps newlines) so text heuristics ignore them.
function stripCommentsAndStrings(text) {
  try {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
    let out = '';
    let pos = 0;
    for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
      const start = scanner.getTokenPos ? scanner.getTokenPos() : scanner.getTokenStart();
      const end = scanner.getTextPos ? scanner.getTextPos() : scanner.getTokenEnd();
      out += text.slice(pos, start);
      const chunk = text.slice(start, end);
      if (t === ts.SyntaxKind.SingleLineCommentTrivia || t === ts.SyntaxKind.MultiLineCommentTrivia || t === ts.SyntaxKind.StringLiteral || t === ts.SyntaxKind.NoSubstitutionTemplateLiteral || t === ts.SyntaxKind.TemplateHead || t === ts.SyntaxKind.TemplateMiddle || t === ts.SyntaxKind.TemplateTail) {
        out += chunk.replace(/[^\n]/g, ' ');
      } else out += chunk;
      pos = end;
    }
    return out + text.slice(pos);
  } catch { return text; }
}

export function evaluatePolicy(policy, diffInfo, changedFiles, pathPrefix = '') {
  const violations = [];
  if (typeof policy.maxChangedFiles === 'number' && changedFiles.length > policy.maxChangedFiles) {
    violations.push(
      `Changed files (${changedFiles.length}) exceeds policy.maxChangedFiles (${policy.maxChangedFiles}).`
    );
  }
  if (Array.isArray(policy.protectedPaths) && policy.protectedPaths.length > 0) {
    const matchers = policy.protectedPaths.filter((p) => typeof p === 'string' && p.length <= 1024).map((p) => ({ pattern: p }));
    const pre = pathPrefix ? String(pathPrefix).replace(/\\/g, '/').replace(/\/+$/, '') + '/' : '';
    for (const rel of changedFiles) {
      for (const m of matchers) {
        if (globMatch(m.pattern, rel) || (pre && globMatch(m.pattern, pre + rel)) || globMatch(String(m.pattern).toLowerCase(), String(rel).toLowerCase()) || (pre && globMatch(String(m.pattern).toLowerCase(), (pre + rel).toLowerCase()))) {
          violations.push(`File "${rel}" is protected by policy pattern "${m.pattern}".`);
        }
      }
    }
  }
  if (policy.forbidTsIgnore || policy.forbidExplicitAny) {
    // V8-01/02: evaluate per file+hunk with the hunk's context lines so an unclosed template/comment fragment in one
    // file cannot swallow another file's added lines, and an addition inside an existing block comment is seen as a comment.
    const hunks = [];
    let cur = null;
    const dl = (diffInfo.diff || '').split('\n');
    for (let i = 0; i < dl.length; i++) {
      const l = dl[i];
      if (l.startsWith('--- ') && (dl[i + 1] || '').startsWith('+++ ')) { cur = null; i++; continue; }
      if (l.startsWith('@@')) { cur = { lines: [] }; hunks.push(cur); continue; }
      if (l.startsWith('+')) {
        if (!cur) { cur = { lines: [] }; hunks.push(cur); }
        cur.lines.push({ text: l.slice(1), added: true });
      } else if (l.startsWith(' ') && cur) cur.lines.push({ text: l.slice(1), added: false });
    }
    for (const h of hunks) {
      const allText = h.lines.map((x) => x.text).join('\n');
      const addedLines = h.lines.filter((x) => x.added).map((x) => x.text);
      if (addedLines.length === 0) continue;
      // AST-based detection of `any` type keywords (handles comments, multi-line annotations, tuples, generics).
      const anyAstHit = policy.forbidExplicitAny && addedTextHasAnyKeyword(addedLines.join('\n'));
      if (anyAstHit) violations.push('Policy forbidExplicitAny blocked added code: explicit `any` type keyword found.');
      const strippedLines = stripCommentsAndStrings(allText).split('\n');
      const commentOnly = keepOnlyComments(allText);
      const commentLines = commentOnly == null ? null : commentOnly.split('\n');
      for (let li = 0; li < h.lines.length; li++) {
        if (!h.lines[li].added) continue;
        const line = h.lines[li].text;
        const code = strippedLines[li] ?? line;
        const tsIgnoreRe = /@ts-(?:ignore|nocheck|expect-error)\b/;
        if (policy.forbidTsIgnore && (tsIgnoreRe.test(commentLines ? (commentLines[li] ?? '') : line) || (/^\s*\*(?!\/)/.test(line) && tsIgnoreRe.test(line)))) {
          violations.push(`Policy forbidTsIgnore blocked added line: ${line.trim().slice(0, 80)}`);
        }
        if (policy.forbidExplicitAny && !anyAstHit && /(:\s*\(*\s*any\b|\(\s*any\s*\)|\bas\s+any\b|<\s*any\s*>|<[^>\n]*[,<|&]\s*any\s*[,>|&\[]|\|\s*any\b|\bany\s*\||&\s*any\b|\bany\s*&|\bany\s*\[\])/.test(code)) {
          violations.push(`Policy forbidExplicitAny blocked added line: ${line.trim().slice(0, 80)}`);
        }
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

// ============================================================================
// v0.4.0 Incremental Disk Project Cache (Single-Pass + Stat-Diff + fs.watch)
// ============================================================================
const PROJECT_DISK_CACHE = new Map();

function buildCompilerOptionsFromDisk(absRoot, scanRoot, files, pkgJsonPaths) {
  // The tsconfig closest to the scan root wins (a subDir package's own tsconfig with paths/baseUrl),
  // falling back to the project root's tsconfig.
  const cfgDir = existsSync(join(scanRoot, 'tsconfig.json')) ? scanRoot : absRoot;
  const relToScan = relative(scanRoot, cfgDir).replace(/\\/g, '/');
  const virtRoot = posix.normalize(`${VIRTUAL_ROOT}/${relToScan}`).replace(/\/$/, '') || VIRTUAL_ROOT;
  let compilerOptions = {};
  const tsconfigPath = join(cfgDir, 'tsconfig.json');
  let tsconfigSig = '';
  if (existsSync(tsconfigPath)) {
    try {
      const st = statSync(tsconfigPath);
      tsconfigSig = `${st.mtimeMs}:${st.size}`;
      // Full TS semantics: `extends` chains (relative + package), comments/trailing commas, ${configDir}, and
      // option normalisation all come from the compiler itself. File discovery is skipped (we load files ourselves).
      const host = {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        readDirectory: () => [],
        fileExists: (p) => ts.sys.fileExists(p),
        readFile: (p) => ts.sys.readFile(p),
      };
      const srcFile = ts.readJsonConfigFile(tsconfigPath, (p) => readFileSync(p, 'utf8'));
      {
        const parsed = ts.parseJsonSourceFileConfigFileContent(srcFile, host, cfgDir, undefined, tsconfigPath);
        for (const ext of srcFile.extendedSourceFiles || []) {
          try { const es = statSync(ext); tsconfigSig += `|${ext}:${es.mtimeMs}:${es.size}`; } catch { /* missing */ }
        }
        const realRoot = cfgDir.replace(/\\/g, '/').replace(/\/$/, '');
        const remap = (v) => {
          if (typeof v === 'string') {
            const n = v.replace(/\\/g, '/');
            return n === realRoot ? virtRoot : n.startsWith(realRoot + '/') ? virtRoot + n.slice(realRoot.length) : v;
          }
          return Array.isArray(v) ? v.map(remap) : v;
        };
        const opts = {};
        for (const [k, v] of Object.entries(parsed.options)) {
          if (k === 'configFilePath') continue;
          if (k === 'paths') { opts[k] = v; continue; }
          opts[k] = remap(v);
        }
        compilerOptions = opts;
      }
    } catch {
      // fallback to safe defaults
    }
  }

  const workspaceAliases = {};
  const pkgSigs = [];
  for (const full of pkgJsonPaths) {
    try {
      const st = statSync(full);
      pkgSigs.push(`${full}:${st.mtimeMs}:${st.size}`);
      const pj = JSON.parse(readFileSync(full, 'utf8'));
      if (!pj || typeof pj.name !== 'string') continue;
      const pkgRel = relative(scanRoot, dirname(full)).replace(/\\/g, '/');
      const base = pkgRel ? `${VIRTUAL_ROOT}/${pkgRel}` : VIRTUAL_ROOT;
      const candidates = [];
      const addC = (v) => { if (typeof v === 'string') candidates.push(v); };
      const exp = pj.exports;
      if (typeof exp === 'string') addC(exp);
      else if (exp && typeof exp === 'object') {
        const dot = exp['.'] ?? exp;
        if (typeof dot === 'string') addC(dot);
        else if (dot && typeof dot === 'object') for (const k of ['source', 'types', 'import', 'default']) addC(dot[k]);
      }
      addC(pj.source); addC(pj.types); addC(pj.typings); addC(pj.module); addC(pj.main);
      candidates.push('src/index.ts', 'src/index.tsx', 'index.ts', 'index.tsx');
      const toTs = (c) => c.replace(/^\.\//, '').replace(/\.d\.ts$/, '.ts').replace(/\.(m|c)?js$/, '.ts');
      const entries = [];
      for (const c of candidates) {
        const t = toTs(c);
        const relFile = (pkgRel ? pkgRel + '/' : '') + t;
        if (files[relFile] !== undefined && !entries.includes(`${VIRTUAL_ROOT}/${relFile}`)) {
          entries.push(`${VIRTUAL_ROOT}/${relFile}`);
        }
      }
      if (entries.length) {
        workspaceAliases[pj.name] = entries;
        workspaceAliases[`${pj.name}/*`] = [`${base}/src/*`, `${base}/*`];
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (Object.keys(workspaceAliases).length) {
    compilerOptions = {
      ...compilerOptions,
      pathsBasePath: virtRoot,
      paths: { ...workspaceAliases, ...(compilerOptions.paths || {}) },
    };
  } else if (compilerOptions.paths) {
    compilerOptions = { ...compilerOptions, pathsBasePath: virtRoot };
  }

  // Real node_modules (for @types/* and package typings) is overlaid read-only onto the virtual FS so that
  // Buffer/http/etc. resolve exactly as plain `tsc` would; only files under the scan are ever written.
  const nmDirs = [];
  for (const base of [cfgDir, scanRoot, absRoot]) {
    const nm = join(base, 'node_modules');
    if (!nmDirs.includes(nm) && existsSync(nm)) nmDirs.push(nm);
  }
  if (nmDirs.length) compilerOptions = { ...compilerOptions, tsopNodeModules: nmDirs };
  return { compilerOptions, configSig: `${tsconfigSig}|${pkgSigs.sort().join(';')}${nmDirs.length ? '|nm' : ''}` };
}

function attachDiskWatcher(entry) {
  if (entry.watcher) return true;
  try {
    const w = watch(entry.scanRoot, { recursive: true }, (_eventType, filename) => {
      if (!filename) {
        entry.needsFullScan = true;
        return;
      }
      const norm = String(filename).replace(/\\/g, '/');
      const parts = norm.split('/');
      if (parts.some((p) => IGNORE_DIRS.has(p))) return;
      const base = parts[parts.length - 1];
      if (base === 'tsconfig.json' || base === 'package.json') {
        entry.needsFullScan = true;
        return;
      }
      const ext = extname(base);
      if (TS_EXTS.has(ext) && !base.endsWith('.d.ts')) {
        entry.dirtyRels.add(norm);
      } else if (_eventType === 'rename') {
        // A directory (or any non-source entry) was created/removed/renamed: the files beneath it never get
        // their own events, so the per-file dirty set cannot describe the change -> rescan.
        entry.needsFullScan = true;
      }
    });
    w.on('error', () => {
      entry.needsFullScan = true;
      try { w.close(); } catch { /* ignore */ }
      entry.watcher = null;
      entry.watcherActive = false;
    });
    if (typeof w.unref === 'function') w.unref();
    entry.watcher = w;
    entry.watcherActive = true;
    return true;
  } catch {
    entry.watcher = null;
    entry.watcherActive = false;
    return false;
  }
}

export function clearProjectDiskCache(scanRoot) {
  if (scanRoot) {
    const abs = resolve(scanRoot);
    const entry = PROJECT_DISK_CACHE.get(abs);
    if (entry?.watcher) {
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
    PROJECT_DISK_CACHE.delete(abs);
    return;
  }
  for (const entry of PROJECT_DISK_CACHE.values()) {
    if (entry.watcher) {
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
  }
  PROJECT_DISK_CACHE.clear();
}

export function enableProjectWatcher(rootDir, opts = {}) {
  const proj = loadProjectFromDisk(rootDir, { ...opts, useDiskCache: true, watch: true });
  const entry = PROJECT_DISK_CACHE.get(proj.scanRoot);
  return {
    ok: !!entry?.watcherActive,
    scanRoot: proj.scanRoot,
    fileCount: Object.keys(proj.files).length,
    watcherActive: !!entry?.watcherActive,
  };
}

export function getProjectDiskCacheStats() {
  const entries = [];
  for (const [scanRoot, e] of PROJECT_DISK_CACHE.entries()) {
    entries.push({
      scanRoot,
      fileCount: Object.keys(e.files).length,
      watcherActive: !!e.watcherActive,
      dirtyCount: e.dirtyRels.size,
      hits: e.hits,
      watchHits: e.watchHits,
      statDiffHits: e.statDiffHits,
    });
  }
  return { cachedProjects: entries.length, entries };
}

export function loadProjectFromDisk(rootDir, opts = {}) {
  const absRoot = resolve(rootDir);
  const scanRoot = resolveContainedSubDir(absRoot, opts.subDir);
  if (!existsSync(scanRoot)) {
    throw new Error(`Directory not found: ${scanRoot}`);
  }

  const useDiskCache = opts.useDiskCache !== false;
  const trustWatcher = !!opts.trustWatcher;
  const wantWatch = !!opts.watch || trustWatcher;
  const existing = useDiskCache ? PROJECT_DISK_CACHE.get(scanRoot) : null;

  // Fast Path 1: Watcher-backed zero-disk-scan / dirty-only incremental sync (< 1-5ms on 1,000 files!)
  if (existing && trustWatcher && existing.watcherActive && !existing.needsFullScan) {
    let rereadCount = 0;
    if (existing.dirtyRels.size > 0) {
      for (const rel of existing.dirtyRels) {
        const full = join(scanRoot, rel);
        if (!existsSync(full)) {
          delete existing.files[rel];
          delete existing.lineEndings[rel];
          existing.fileMeta.delete(rel);
          continue;
        }
        try {
          const st = statSync(full);
          if (st.isFile()) {
            const prevMeta = existing.fileMeta.get(rel);
            if (!prevMeta || prevMeta.mtimeMs !== st.mtimeMs || prevMeta.size !== st.size) {
              const raw = readFileSync(full, 'utf8');
              existing.lineEndings[rel] = raw.includes('\r\n') ? '\r\n' : '\n';
              existing.files[rel] = raw.replace(/\r\n/g, '\n');
              existing.fileMeta.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
              rereadCount++;
            }
          }
        } catch {
          // ignore transient lock/delete
        }
      }
      existing.dirtyRels.clear();
    }
    existing.hits++;
    existing.watchHits++;
    return {
      absRoot,
      scanRoot,
      files: { ...existing.files },
      lineEndings: { ...existing.lineEndings },
      compilerOptions: existing.compilerOptions,
      diskCacheHit: true,
      watchHit: true,
      rereadCount,
    };
  }

  // Single-pass directory walk with Dirent (avoids duplicate tree walk and redundant stat calls on dirs/non-TS)
  const files = {};
  const lineEndings = {};
  const fileMeta = new Map();
  const pkgJsonPaths = [];
  let rereadCount = 0;
  let reusedCount = 0;

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of entries) {
      const name = dirent.name;
      if (IGNORE_DIRS.has(name)) continue;
      const full = join(dir, name);
      if (dirent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
      if (name === 'package.json') {
        pkgJsonPaths.push(full);
        continue;
      }
      const ext = extname(name);
      if (TS_EXTS.has(ext) && !name.endsWith('.d.ts')) {
        const rel = relative(scanRoot, full).replace(/\\/g, '/');
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        const prevMeta = existing?.fileMeta.get(rel);
        if (
          existing &&
          prevMeta &&
          prevMeta.mtimeMs === st.mtimeMs &&
          prevMeta.size === st.size &&
          existing.files[rel] !== undefined
        ) {
          files[rel] = existing.files[rel];
          lineEndings[rel] = existing.lineEndings[rel] || '\n';
          fileMeta.set(rel, prevMeta);
          reusedCount++;
        } else {
          const raw = readFileSync(full, 'utf8');
          lineEndings[rel] = raw.includes('\r\n') ? '\r\n' : '\n';
          files[rel] = raw.replace(/\r\n/g, '\n');
          fileMeta.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
          rereadCount++;
        }
      }
    }
  }
  walk(scanRoot);

  const { compilerOptions, configSig } = buildCompilerOptionsFromDisk(absRoot, scanRoot, files, pkgJsonPaths);

  if (useDiskCache) {
    let entry = existing;
    if (!entry) {
      if (PROJECT_DISK_CACHE.size >= 12) {
        const oldestKey = PROJECT_DISK_CACHE.keys().next().value;
        clearProjectDiskCache(oldestKey);
      }
      entry = {
        absRoot,
        scanRoot,
        files,
        lineEndings,
        fileMeta,
        compilerOptions,
        configSig,
        watcher: null,
        watcherActive: false,
        dirtyRels: new Set(),
        needsFullScan: false,
        hits: 0,
        watchHits: 0,
        statDiffHits: 0,
      };
      PROJECT_DISK_CACHE.set(scanRoot, entry);
    } else {
      entry.files = files;
      entry.lineEndings = lineEndings;
      entry.fileMeta = fileMeta;
      entry.compilerOptions = compilerOptions;
      entry.configSig = configSig;
      entry.dirtyRels.clear();
      entry.needsFullScan = false;
      entry.hits++;
      entry.statDiffHits++;
    }
    if (wantWatch) attachDiskWatcher(entry);
  }

  return {
    absRoot,
    scanRoot,
    files: { ...files },
    lineEndings: { ...lineEndings },
    compilerOptions,
    diskCacheHit: !!existing,
    watchHit: false,
    rereadCount,
    reusedCount,
  };
}

// Windows: antivirus/indexers can briefly lock files -> renameSync throws EPERM/EBUSY/EACCES. Back off, then fall back to
// an in-place write (the caller's rollback still restores every earlier file if this also fails).
function renameWithRetry(tmp, target, text, track) {
  const delays = [5, 10, 20, 40, 80, 160, 320];
  for (let i = 0; ; i++) {
    try { renameSync(tmp, target); return; }
    catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err && err.code)) throw err;
      if (i >= delays.length) {
        track();
        writeFileSync(target, text, 'utf8');
        try { unlinkSync(tmp); } catch { /* ignore */ }
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[i]);
    }
  }
}

export function writeChangedFilesToDisk(scanRoot, beforeFiles, afterFiles, lineEndings = {}) {
  const written = [];
  const created = [];
  const cacheEntry = PROJECT_DISK_CACHE.get(resolve(scanRoot));
  // Multi-file atomicity: each file is written via temp file + rename (no torn files), and if any write fails
  // (locked file on Windows, EACCES, ENOSPC...) every file already written is restored byte-for-byte, so the
  // project is never left half-refactored without a journal entry.
  const done = []; // { target, original: Buffer|null }
  const failures = [];
  const rollbackWrites = () => {
    for (const { target, original } of done.reverse()) {
      try {
        if (original === null) unlinkSync(target);
        else writeFileSync(target, original);
      } catch (err) {
        if (original !== null || err.code !== 'ENOENT') failures.push(target + ' (' + err.message + ')');
      }
    }
  };
  try {
    for (const [rel, nextText] of Object.entries(afterFiles)) {
      if (beforeFiles[rel] === nextText) continue;
      const target = join(scanRoot, rel);
      const relToRoot = relative(resolve(scanRoot), resolve(target));
      if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) throw new Error(`Refusing to write outside the project root: ${rel}`);
      const isNew = !(rel in beforeFiles);
      mkdirSync(dirname(target), { recursive: true });
      const eol = lineEndings[rel] || '\n';
      const outText = eol === '\r\n' ? nextText.replace(/\n/g, '\r\n') : nextText;
      let original = null;
      try { original = readFileSync(target); } catch (err) {
        if (!isNew || err.code !== 'ENOENT') throw err;
      }
      const tmp = `${target}.tsop-tmp-${process.pid}-${Date.now()}`;
      try {
        writeFileSync(tmp, outText, 'utf8');
        let tracked = false;
        const track = () => {
          if (!tracked) done.push({ target, original });
          tracked = true;
        };
        renameWithRetry(tmp, target, outText, track);
        track();
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
      written.push(rel);
      if (isNew) created.push(rel);
    }
  } catch (err) {
    rollbackWrites();
    if (cacheEntry) cacheEntry.needsFullScan = true;
    if (failures.length) throw new Error('Write failed: ' + err.message + '. Rollback failed: ' + failures.join(', '));
    throw new Error(`Write failed, all partial changes were restored: ${err?.message || err}`);
  }
  if (cacheEntry) {
    for (const rel of written) {
      const target = join(scanRoot, rel);
      cacheEntry.files[rel] = afterFiles[rel];
      cacheEntry.lineEndings[rel] = lineEndings[rel] || '\n';
      try {
        const st = statSync(target);
        cacheEntry.fileMeta.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* ignore */ }
      cacheEntry.dirtyRels.delete(rel);
    }
  }
  return { written, created };
}

const VIRTUAL_ROOT = '/repo';
function toVPath(rel) {
  return `${VIRTUAL_ROOT}/${rel.replace(/^\.?\//, '')}`;
}
function fromVPath(vp) {
  return vp.startsWith(VIRTUAL_ROOT + '/') ? vp.slice(VIRTUAL_ROOT.length + 1) : vp;
}

function getTsExtension(vp) {
  if (vp.endsWith('.tsx')) return ts.Extension.Tsx;
  if (vp.endsWith('.mts')) return ts.Extension.Mts;
  if (vp.endsWith('.cts')) return ts.Extension.Cts;
  return ts.Extension.Ts;
}

function resolveAnySpecVPath(containingVPath, spec, vfsSet, compilerOptions = {}) {
  if (spec.startsWith('.')) return resolveRelativeVPath(containingVPath, spec, (c) => vfsSet.has(c));
  // Aliased / workspace-package specifier (tsconfig paths, package.json name): use TS resolver on the virtual FS
  try {
    const dirHas = (d) => {
      const pre = d.endsWith('/') ? d : d + '/';
      for (const k of vfsSet) if (k.startsWith(pre)) return true;
      return false;
    };
    const res = ts.resolveModuleName(spec, containingVPath, compilerOptions, {
      fileExists: (f) => vfsSet.has(f),
      readFile: () => undefined,
      directoryExists: dirHas,
      getCurrentDirectory: () => VIRTUAL_ROOT,
    }).resolvedModule;
    return res && vfsSet.has(res.resolvedFileName) ? res.resolvedFileName : undefined;
  } catch {
    return undefined;
  }
}

function resolveRelativeVPath(containingVPath, mod, vfsHas) {
  if (!mod.startsWith('.')) return undefined;
  const baseDir = containingVPath.slice(0, containingVPath.lastIndexOf('/'));
  const parts = (baseDir + '/' + mod).split('/');
  const norm = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') norm.pop();
    else norm.push(p);
  }
  const raw = '/' + norm.join('/');
  const stripped = raw.replace(/\.(js|mjs|cjs|jsx)$/, '');
  const candidates = [
    raw,
    raw + '.ts',
    raw + '.tsx',
    raw + '.mts',
    raw + '.cts',
    stripped + '.ts',
    stripped + '.tsx',
    stripped + '.mts',
    stripped + '.cts',
    raw + '/index.ts',
    raw + '/index.tsx',
    stripped + '/index.ts',
    stripped + '/index.tsx',
  ];
  for (const c of candidates) {
    if (vfsHas(c)) return c;
  }
  return undefined;
}

// ============================================================================
// Persistent Incremental LanguageService Session Cache
// ============================================================================
const SESSION_CACHE = new Map();

export class IncrementalTsSession {
  constructor(initialFilesMap, extraOpts = {}) {
    this.vfs = new Map();
    this.versions = new Map();
    this.dirSet = new Set();
    this._stateFingerprint = '';
    this._diagCache = new Map();
    this.docRegistry = ts.createDocumentRegistry();
    this.compilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      strict: false,
      skipLibCheck: true,
      noEmit: true,
      lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      ...extraOpts,
      noEmit: true,
      skipLibCheck: true,
    };

    for (const [rel, text] of Object.entries(initialFilesMap)) {
      const vp = toVPath(rel);
      this.vfs.set(vp, text);
      this.versions.set(vp, sha256(text));
    }
    this._rebuildDirIndex();
    this._recomputeFingerprint();

    const self = this;
    const nmDirs = Array.isArray(this.compilerOptions.tsopNodeModules) ? this.compilerOptions.tsopNodeModules : [];
    delete this.compilerOptions.tsopNodeModules;
    const NM_PREFIX = `${VIRTUAL_ROOT}/node_modules/`;
    // v0.5.14: module resolution probes thousands of non-existent paths; memoize the disk lookups per service.
    const nmMapCache = new Map();
    const nmDirCache = new Map();
    // v0.5.16: answer existence probes from one readdir per parent directory instead of one syscall per probe.
    const fold = process.platform === 'win32' || process.platform === 'darwin';
    const listCache = new Map();
    const listing = (dir) => {
      let l = listCache.get(dir);
      if (l === undefined) {
        try { l = new Set(readdirSync(dir).map((n) => (fold ? n.toLowerCase() : n))); } catch { l = null; }
        listCache.set(dir, l);
      }
      return l;
    };
    const fastExists = (full) => {
      const dir = dirname(full);
      if (dir === full) return existsSync(full);
      const l = listing(dir);
      if (l === null) return false;
      const base = full.slice(dir.length).replace(/^[\\/]+/, '');
      return l.has(fold ? base.toLowerCase() : base);
    };
    const nmMap = (vp) => {
      if (typeof vp !== 'string') return undefined;
      if (nmMapCache.has(vp)) return nmMapCache.get(vp);
      const v = nmMapRaw(vp);
      nmMapCache.set(vp, v);
      return v;
    };
    const nmMapRaw = (vp) => {
      if (!nmDirs.length) return undefined;
      let rest;
      if (vp.startsWith(NM_PREFIX)) rest = vp.slice(NM_PREFIX.length);
      else { const i = vp.indexOf('/node_modules/'); if (i < 0 || !vp.startsWith(VIRTUAL_ROOT + '/')) return undefined; rest = vp.slice(i + '/node_modules/'.length); }
      for (const d of nmDirs) { const full = join(d, rest); if (fastExists(full)) return full; }
      return undefined;
    };
    const nmRead = (vp) => { const full = nmMap(vp); if (!full) return undefined; try { if (statSync(full).isFile()) return readLib(full); } catch { /* ignore */ } return undefined; };
    const nmDir = (vp) => { if (nmDirCache.has(vp)) return nmDirCache.get(vp); const full = nmMap(vp); let r = false; if (full) { try { r = statSync(full).isDirectory(); } catch { r = false; } } nmDirCache.set(vp, r); return r; };
    const host = {
      directoryExists: (d) => { const n = d.endsWith('/') && d.length > 1 ? d.slice(0, -1) : d; return self.dirSet.has(n) || nmDir(n) || (nmDirs.length && n === `${VIRTUAL_ROOT}/node_modules`) || (!n.startsWith(VIRTUAL_ROOT) && true); },
      getDirectories: (d) => { const full = nmMap(d.replace(/\/$/, '')) || (d.replace(/\/$/, '') === `${VIRTUAL_ROOT}/node_modules` ? nmDirs[0] : undefined); if (!full) return []; try { return readdirSync(full, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } },
      getScriptFileNames: () => Array.from(self.vfs.keys()),
      getScriptVersion: (fileName) => String(self.versions.get(fileName) || '0'),
      getScriptSnapshot: (fileName) => {
        if (self.vfs.has(fileName)) return ts.ScriptSnapshot.fromString(self.vfs.get(fileName));
        const nmText = nmRead(fileName);
        if (nmText !== undefined) return ts.ScriptSnapshot.fromString(nmText);
        const libText = readLib(fileName);
        if (libText !== undefined) return ts.ScriptSnapshot.fromString(libText);
        const base = fileName.split(/[\\/]/).pop();
        const libText2 = readLib(join(TS_LIB_DIR, base));
        if (libText2 !== undefined) return ts.ScriptSnapshot.fromString(libText2);
        return undefined;
      },
      getCurrentDirectory: () => VIRTUAL_ROOT,
      getCompilationSettings: () => self.compilerOptions,
      getDefaultLibFileName: () => join(TS_LIB_DIR, 'lib.esnext.d.ts'),
      fileExists: (fileName) => self.vfs.has(fileName) || nmRead(fileName) !== undefined || readLib(fileName) !== undefined,
      readFile: (fileName) => (self.vfs.has(fileName) ? self.vfs.get(fileName) : (nmRead(fileName) ?? readLib(fileName))),
      resolveModuleNames: (moduleNames, containingFile) =>
        moduleNames.map((mod) => {
          const hit = resolveRelativeVPath(containingFile, mod, (c) => self.vfs.has(c));
          if (hit) {
            return {
              resolvedFileName: hit,
              extension: getTsExtension(hit),
              isExternalLibraryImport: false,
            };
          }
          {
            const dirHas = (d) => {
              const norm = d.endsWith('/') && d.length > 1 ? d.slice(0, -1) : d;
              return self.dirSet.has(norm);
            };
            if (!self._modCache) self._modCache = ts.createModuleResolutionCache(VIRTUAL_ROOT, (x) => x, self.compilerOptions);
            const res = ts.resolveModuleName(
              mod,
              containingFile,
              self.compilerOptions,
              {
                fileExists: (f) => self.vfs.has(f) || nmRead(f) !== undefined,
                readFile: (f) => (self.vfs.has(f) ? self.vfs.get(f) : nmRead(f)),
                directoryExists: (d) => dirHas(d) || nmDir(d) || (nmDirs.length > 0 && d.replace(/\/$/, '') === `${VIRTUAL_ROOT}/node_modules`),
                getCurrentDirectory: () => VIRTUAL_ROOT,
              },
              self._modCache,
            ).resolvedModule;
            if (res && nmRead(res.resolvedFileName) !== undefined && !self.vfs.has(res.resolvedFileName)) {
              return { resolvedFileName: res.resolvedFileName, extension: getTsExtension(res.resolvedFileName), isExternalLibraryImport: true };
            }
            if (res && self.vfs.has(res.resolvedFileName)) {
              return {
                resolvedFileName: res.resolvedFileName,
                extension: getTsExtension(res.resolvedFileName),
                isExternalLibraryImport: false,
              };
            }
          }
          return undefined;
        }),
    };

    this._host = host;
    this.service = ts.createLanguageService(host, this.docRegistry);
  }

  // Throws away the incremental program/document cache. A long-lived language service can keep stale
  // semantic state for files it did not re-check (observed on zod: false TS2339 in an untouched test file
  // after many prior edits), so a rejection must be confirmed against a cold program before it is trusted.
  resetService() {
    try { this.service.dispose(); } catch { /* ignore */ }
    // v0.5.14: keep the document registry so unchanged node_modules/lib SourceFiles are not parsed twice;
    // a fresh language service still builds a brand-new program, so no stale semantic state survives.
    this._modCache = null;
    this.service = ts.createLanguageService(this._host, this.docRegistry);
    this._diagCache.clear();
    for (const k of this.vfs.keys()) this.versions.set(k, sha256(this.vfs.get(k) + '\0' + (this._epoch = (this._epoch || 0) + 1)));
    this._recomputeFingerprint();
  }

  _rebuildDirIndex() {
    this.dirSet.clear();
    this.dirSet.add(VIRTUAL_ROOT);
    for (const vp of this.vfs.keys()) {
      let cur = posix.dirname(vp);
      while (cur && !this.dirSet.has(cur)) {
        this.dirSet.add(cur);
        const parent = posix.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  }

  _recomputeFingerprint() {
    const h = createHash('sha256');
    const keys = Array.from(this.versions.keys()).sort();
    for (const k of keys) {
      h.update(k);
      h.update(':');
      h.update(this.versions.get(k) || '');
      h.update('\n');
    }
    this._stateFingerprint = h.digest('hex').slice(0, 20);
  }

  sync(filesMap) {
    const nextVPaths = new Set();
    let changed = 0;
    let structureChanged = false;
    for (const [rel, text] of Object.entries(filesMap)) {
      const vp = toVPath(rel);
      nextVPaths.add(vp);
      if (!this.vfs.has(vp)) {
        this.vfs.set(vp, text);
        this.versions.set(vp, sha256(text));
        changed++;
        structureChanged = true;
      } else if (this.vfs.get(vp) !== text) {
        this.vfs.set(vp, text);
        this.versions.set(vp, sha256(text));
        changed++;
      }
    }
    for (const vp of Array.from(this.vfs.keys())) {
      if (!nextVPaths.has(vp)) {
        this.vfs.delete(vp);
        this.versions.delete(vp);
        changed++;
        structureChanged = true;
      }
    }
    if (structureChanged) { this._rebuildDirIndex(); this._modCache = null; }
    if (changed > 0) this._recomputeFingerprint();
    return changed;
  }

  collectDiagnostics() {
    const cached = this._diagCache.get(this._stateFingerprint);
    if (cached) return cached;

    const errors = [];
    const IMPLICIT_ANY = new Set([7005, 7006, 7019, 7031, 7034]);
    // Missing ambient type definitions (@types/node etc. are not loaded into the virtual FS): process/require/console/Buffer...
    const MISSING_TYPES = new Set([2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593]);
    for (const fn of this.vfs.keys()) {
      let unresolvedBare = false;
      const fileErrors = [];
      const diags = [
        ...this.service.getSyntacticDiagnostics(fn),
        ...this.service.getSemanticDiagnostics(fn),
      ];
      for (const d of diags) {
        const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        if (d.code === 2307 && /Cannot find module '[^.]/.test(msg)) { unresolvedBare = true; continue; }
        if (d.code === 2792) continue;
        const lc = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
        const rel = fromVPath(fn);
        fileErrors.push({
          file: rel,
          line: lc ? lc.line + 1 : 0,
          code: d.code,
          message: msg,
          key: `${rel}|TS${d.code}|${msg}`,
          formatted: `${rel}${lc ? `:${lc.line + 1}` : ''}: TS${d.code} ${msg}`,
        });
      }
      // Bare packages (node_modules) are not loaded into the virtual FS, so callbacks typed by them fall back to
      // implicit any. Keep these in the delta gate (still compared before/after) but flag them as environment noise.
      for (const e of fileErrors) {
        if ((unresolvedBare && IMPLICIT_ANY.has(e.code)) || MISSING_TYPES.has(e.code)) e.externalNoise = true;
        errors.push(e);
      }
    }
    const result = { ok: errors.length === 0, errors };
    if (this._diagCache.size >= 8) {
      const oldest = this._diagCache.keys().next().value;
      this._diagCache.delete(oldest);
    }
    this._diagCache.set(this._stateFingerprint, result);
    return result;
  }
}

export function getOrCreateSession(cacheKey, filesMap, compilerOptions = {}) {
  const optsKey = JSON.stringify(compilerOptions || {});
  if (cacheKey && SESSION_CACHE.has(cacheKey)) {
    const session = SESSION_CACHE.get(cacheKey);
    if (session._optsKey === optsKey) {
      session.sync(filesMap);
      return { session, cacheHit: true };
    }
    // tsconfig / compiler options changed on disk: the cached language service would use stale settings
    SESSION_CACHE.delete(cacheKey);
  }
  const session = new IncrementalTsSession(filesMap, compilerOptions);
  session._optsKey = optsKey;
  if (cacheKey) {
    if (SESSION_CACHE.size > 12) {
      const oldest = SESSION_CACHE.keys().next().value;
      SESSION_CACHE.delete(oldest);
    }
    SESSION_CACHE.set(cacheKey, session);
  }
  return { session, cacheHit: false };
}

export function clearSessionCache(cacheKey) {
  if (cacheKey) SESSION_CACHE.delete(cacheKey);
  else SESSION_CACHE.clear();
}

export function createTsService(filesMap, extraOpts = {}) {
  const session = new IncrementalTsSession(filesMap, extraOpts);
  return {
    service: session.service,
    vfs: session.vfs,
    fileNames: Array.from(session.vfs.keys()),
    session,
  };
}

export function typecheckFiles(filesMap, extraOpts = {}, session = null) {
  if (session) {
    session.sync(filesMap);
    return session.collectDiagnostics();
  }
  const s = new IncrementalTsSession(filesMap, extraOpts);
  return s.collectDiagnostics();
}

export function computeDiagnosticDelta(beforeFiles, afterFiles, extraOpts = {}, session = null) {
  const s = session || new IncrementalTsSession(beforeFiles, extraOpts);
  const run = () => {
    s.sync(beforeFiles);
    const b = s.collectDiagnostics();
    s.sync(afterFiles);
    return { before: b, after: s.collectDiagnostics() };
  };
  let { before, after } = run();
  const countNew = () => {
    const c = new Map();
    for (const e of before.errors) c.set(e.key, (c.get(e.key) || 0) + 1);
    let n = 0;
    for (const e of after.errors) { const p = c.get(e.key) || 0; if (p > 0) c.set(e.key, p - 1); else n++; }
    return n;
  };
  if (session && countNew() > 0) {
    // Confirm on a cold program: warm incremental state can yield false-positive diagnostics.
    s.resetService();
    ({ before, after } = run());
  }

  const beforeCounts = new Map();
  for (const e of before.errors) {
    beforeCounts.set(e.key, (beforeCounts.get(e.key) || 0) + 1);
  }
  const newErrors = [];
  for (const e of after.errors) {
    const prev = beforeCounts.get(e.key) || 0;
    if (prev > 0) {
      beforeCounts.set(e.key, prev - 1);
    } else {
      newErrors.push(e);
    }
  }
  return {
    beforeCount: before.errors.length,
    beforeExternalNoise: before.errors.filter((e) => e.externalNoise).length,
    afterCount: after.errors.length,
    newErrors,
    ok: newErrors.length === 0,
  };
}

// ============================================================================
// Compact Symbol Map & Surgical Symbol Inspection
// ============================================================================
export function buildSymbolMap(filesMap, opts = {}) {
  // v0.5.26: optional filters — glob (file path; `*`/`**` or plain substring), query (case-insensitive symbol/file substring), maxTokens (truncate).
  const globOpt = opts && opts.glob ? String(opts.glob) : '';
  const queryOpt = opts && opts.query ? String(opts.query).toLowerCase() : '';
  const maxTokens = opts && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : 0;
  const globRe = globOpt && /[*?]/.test(globOpt) ? new RegExp('^' + globOpt.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*') + '$') : null;
  const lines = [];
  let totalSourceChars = 0;
  for (const [rel, src] of Object.entries(filesMap).sort()) {
    totalSourceChars += src.length;
    if (globOpt && !(globRe ? globRe.test(rel) : rel.includes(globOpt))) continue;
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.ESNext, true);
    const items = [];
    const imports = [];
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteral(st.moduleSpecifier)) {
        const mod = st.moduleSpecifier.text;
        const names = [];
        if (st.importClause.name) names.push(st.importClause.name.text);
        if (st.importClause.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
          for (const el of st.importClause.namedBindings.elements) names.push(el.name.text);
        }
        if (names.length) imports.push(`${mod}:{${names.join(',')}}`);
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        items.push(`reexport * from ${st.moduleSpecifier.text}`);
      } else if (ts.isFunctionDeclaration(st) && st.name) {
        if (!st.body) continue;
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
        const params = st.parameters.map((p) => p.getText(sf)).join(', ');
        const ret = st.type ? `: ${st.type.getText(sf)}` : '';
        items.push(`${exp}fn ${st.name.text}(${params})${ret}`);
      } else if (ts.isClassDeclaration(st) && st.name) {
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
        const members = st.members
          .filter(
            (m) =>
              (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isPropertyDeclaration(m)) &&
              m.name
          )
          .map((m) => m.name.getText(sf));
        items.push(
          `${exp}class ${st.name.text} { ${members.slice(0, 12).join(', ')}${members.length > 12 ? ', ...' : ''} }`
        );
      } else if (ts.isInterfaceDeclaration(st)) {
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
        const props = st.members.map((m) => (m.name ? m.name.getText(sf) : '')).filter(Boolean);
        items.push(`${exp}interface ${st.name.text} { ${props.join(', ')} }`);
      } else if (ts.isTypeAliasDeclaration(st)) {
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
        if (ts.isTypeLiteralNode(st.type)) {
          const props = st.type.members.map((m) => (m.name ? m.name.getText(sf) : '')).filter(Boolean);
          items.push(`${exp}type ${st.name.text} { ${props.join(', ')} }`);
        } else {
          items.push(`${exp}type ${st.name.text}`);
        }
      } else if (ts.isEnumDeclaration(st)) {
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
        const members = st.members.map((m) => m.name.getText(sf));
        items.push(`${exp}enum ${st.name.text} { ${members.join(', ')} }`);
      } else if (ts.isVariableStatement(st)) {
        const exp = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (exp) {
          for (const decl of st.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              if (
                decl.initializer &&
                (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
              ) {
                const params = decl.initializer.parameters.map((p) => p.getText(sf)).join(', ');
                const ret = decl.initializer.type ? `: ${decl.initializer.type.getText(sf)}` : '';
                items.push(`export fn ${decl.name.text}(${params})${ret}`);
              } else {
                items.push(`export const ${decl.name.text}`);
              }
            }
          }
        }
      }
    }
    const lineCount = src.split('\n').length;
    let shown = items;
    if (queryOpt && !rel.toLowerCase().includes(queryOpt)) {
      shown = items.filter((it) => it.toLowerCase().includes(queryOpt));
      if (!shown.length) continue;
    }
    lines.push(`FILE ${rel} (${lineCount}L)${imports.length ? ' | imports: ' + imports.join('; ') : ''}`);
    for (const it of shown) lines.push(`  ${it}`);
  }
  let truncated = false;
  if (maxTokens) {
    let used = 0;
    const kept = [];
    for (const ln of lines) {
      used += estimateTokens(ln) + 1;
      if (used > maxTokens) { truncated = true; break; }
      kept.push(ln);
    }
    if (truncated) { lines.length = 0; lines.push(...kept, `... truncated at maxTokens=${maxTokens}; narrow with glob/query`); }
  }
  const mapText = lines.join('\n');
  return {
    truncated,
    mapText,
    fileCount: Object.keys(filesMap).length,
    sourceTokensEst: estimateTokens('x'.repeat(totalSourceChars)),
    mapTokensEst: estimateTokens(mapText),
    compressionRatio: totalSourceChars > 0 ? +(mapText.length / totalSourceChars).toFixed(3) : 1,
  };
}

function getMemberNameText(nameNode, sf) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) return nameNode.text;
  return nameNode.getText(sf);
}

// Supports top-level symbols + Class.member + Interface.member + TypeAlias.member + Enum.member
function findDeclIdentifier(sf, symbolName) {
  const [topName, memberName] = symbolName.split('.');
  for (const st of sf.statements) {
    if (!memberName && ts.isFunctionDeclaration(st) && st.name?.text === topName && st.body) {
      return st.name;
    } else if (ts.isClassDeclaration(st) && st.name?.text === topName) {
      if (!memberName) return st.name;
      for (const m of st.members) {
        if (m.name && getMemberNameText(m.name, sf) === memberName) return m.name;
      }
    } else if (ts.isInterfaceDeclaration(st) && st.name.text === topName) {
      if (!memberName) return st.name;
      for (const m of st.members) {
        if (m.name && getMemberNameText(m.name, sf) === memberName) return m.name;
      }
    } else if (ts.isTypeAliasDeclaration(st) && st.name.text === topName) {
      if (!memberName) return st.name;
      if (ts.isTypeLiteralNode(st.type)) {
        for (const m of st.type.members) {
          if (m.name && getMemberNameText(m.name, sf) === memberName) return m.name;
        }
      }
    } else if (ts.isEnumDeclaration(st) && st.name.text === topName) {
      if (!memberName) return st.name;
      for (const m of st.members) {
        if (getMemberNameText(m.name, sf) === memberName) return m.name;
      }
    } else if (!memberName && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === topName) return d.name;
      }
    }
  }
  if (!memberName) {
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name?.text === topName) return st.name;
    }
  }
  return null;
}

export function extractSymbolSource(filesMap, relFile, symbolName) {
  const src = filesMap[relFile];
  if (!src) return null;
  const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.ESNext, true);
  const [topName, memberName] = symbolName.split('.');
  const matches = [];
  for (const st of sf.statements) {
    if (!memberName && ts.isFunctionDeclaration(st) && st.name?.text === topName) {
      matches.push(src.slice(st.getStart(sf), st.getEnd()));
    } else if (ts.isClassDeclaration(st) && st.name?.text === topName) {
      if (!memberName) return src.slice(st.getStart(sf), st.getEnd());
      for (const m of st.members) {
        if (memberName === 'constructor' && ts.isConstructorDeclaration(m)) {
          return src.slice(m.getStart(sf), m.getEnd());
        }
        if (m.name && getMemberNameText(m.name, sf) === memberName) {
          return src.slice(m.getStart(sf), m.getEnd());
        }
      }
    } else if (ts.isInterfaceDeclaration(st) && st.name.text === topName) {
      if (!memberName) return src.slice(st.getStart(sf), st.getEnd());
      for (const m of st.members) {
        if (m.name && getMemberNameText(m.name, sf) === memberName) {
          return src.slice(m.getStart(sf), m.getEnd());
        }
      }
    } else if (ts.isTypeAliasDeclaration(st) && st.name.text === topName) {
      if (!memberName) return src.slice(st.getStart(sf), st.getEnd());
      if (ts.isTypeLiteralNode(st.type)) {
        for (const m of st.type.members) {
          if (m.name && getMemberNameText(m.name, sf) === memberName) {
            return src.slice(m.getStart(sf), m.getEnd());
          }
        }
      }
    } else if (ts.isEnumDeclaration(st) && st.name.text === topName) {
      if (!memberName) return src.slice(st.getStart(sf), st.getEnd());
      for (const m of st.members) {
        if (getMemberNameText(m.name, sf) === memberName) {
          return src.slice(m.getStart(sf), m.getEnd());
        }
      }
    } else if (!memberName && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === topName) {
          return src.slice(st.getStart(sf), st.getEnd());
        }
      }
    }
  }
  return matches.length ? matches.join('\n\n') : null;
}

// v0.5.14: single shared normalizer for project-relative paths (Windows backslashes, leading ./).
export function normRelPath(p) { return typeof p === 'string' ? p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '') : p; }

export function inspectSymbol(filesMap, relFile, symbolName, extraOpts = {}, session = null) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const vp = toVPath(relFile);
  const program = service.getProgram();
  const sf = program.getSourceFile(vp);
  const idNode = findDeclIdentifier(sf, symbolName);
  if (!idNode) throw new Error(`Symbol not found: ${symbolName} in ${relFile}`);

  const source = extractSymbolSource(filesMap, relFile, symbolName);
  const refs = service.findReferences(vp, idNode.getStart(sf)) || [];
  const locations = [];
  const seen = new Set();
  for (const group of refs) {
    for (const ref of group.references) {
      const rRel = fromVPath(ref.fileName);
      if (!(rRel in filesMap)) continue;
      const rSf = program.getSourceFile(ref.fileName);
      const lc = rSf.getLineAndCharacterOfPosition(ref.textSpan.start);
      const lineNum = lc.line + 1;
      const k = `${rRel}:${lineNum}:${lc.character}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const lineText = (filesMap[rRel].split('\n')[lc.line] || '').trim();
      locations.push({
        file: rRel,
        line: lineNum,
        isDefinition: !!ref.isDefinition,
        preview: lineText,
      });
    }
  }
  return {
    file: relFile,
    symbol: symbolName,
    source,
    referenceCount: locations.length,
    affectedFiles: [...new Set(locations.map((l) => l.file))],
    references: locations,
  };
}

// ============================================================================
// Core Edit Span & AST Helpers
// ============================================================================
function applySpans(filesMap, editsByFile) {
  const out = { ...filesMap };
  for (const [rel, spans] of editsByFile.entries()) {
    let text = out[rel] ?? '';
    const uniq = [];
    const seen = new Set();
    for (const sp of spans) {
      const k = `${sp.start}:${sp.end}:${sp.newText}`;
      if (!seen.has(k)) {
        seen.add(k);
        uniq.push(sp);
      }
    }
    uniq.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const sp of uniq) {
      text = text.slice(0, sp.start) + sp.newText + text.slice(sp.end);
    }
    out[rel] = text;
  }
  return out;
}

function unwrapCallee(e) {
  while (e && (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)))) e = e.expression;
  return e;
}

// A call only counts when the identifier at `pos` IS the callee (`f(..)`, `ns.f(..)`), not something nested in it
// such as `f.bind(..)(..)` or `g(f)(..)`.
function findEnclosingCall(sf, pos, isConstructor = false) {
  let found = null;
  function visit(node) {
    if (pos < node.getStart(sf) || pos > node.getEnd()) return;
    if ((isConstructor && ts.isNewExpression(node)) || (!isConstructor && ts.isCallExpression(node))) {
      const callee = unwrapCallee(node.expression);
      if (callee && ((ts.isIdentifier(callee) && callee.getStart(sf) === pos) || (ts.isPropertyAccessExpression(callee) && callee.name.getStart(sf) === pos))) found = node;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

// Classify a non-call reference: 'decl' (import/export/type position), 'alias' (const g = f), 'method' (f.bind/call/apply), 'value'.
function classifyNonCallRef(sf, pos) {
  let tok = null;
  (function find(n) {
    if (pos < n.getStart(sf) || pos >= n.getEnd()) return;
    if (ts.isIdentifier(n) && n.getStart(sf) === pos) tok = n;
    ts.forEachChild(n, find);
  })(sf);
  const par = tok && tok.parent;
  if (!par) return 'value';
  if (ts.isImportSpecifier(par) || ts.isExportSpecifier(par) || ts.isImportClause(par) || ts.isNamespaceImport(par) || ts.isTypeReferenceNode(par) || ts.isTypeQueryNode(par) || ts.isImportEqualsDeclaration(par)) return 'decl';
  if (ts.isVariableDeclaration(par) && par.initializer === tok && ts.isIdentifier(par.name)) return 'alias';
  if (ts.isPropertyAccessExpression(par) && par.expression === tok && ['bind', 'call', 'apply'].includes(par.name.text)) return 'method';
  return 'value';
}

const isThisParam = (p) => ts.isIdentifier(p.name) && p.name.text === 'this';
const realParams = (fn) => fn.parameters.filter((p) => !isThisParam(p));

function bodyUsesArguments(fn) {
  let used = false;
  (function walk(n) {
    if (used) return;
    if (ts.isIdentifier(n) && n.text === 'arguments' && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) { used = true; return; }
    if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n))) return; // own `arguments`
    ts.forEachChild(n, walk);
  })(fn);
  return used;
}

const isLiteralish = (n) =>
  ts.isNumericLiteral(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ||
  n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword || n.kind === ts.SyntaxKind.NullKeyword ||
  (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand));

const hasEffect = (n) => {
  let eff = false;
  const walk = (x) => {
    if (eff) return;
    if (
      ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isAwaitExpression(x) || ts.isYieldExpression(x) ||
      ts.isDeleteExpression(x) || ts.isTaggedTemplateExpression(x) ||
      (ts.isPrefixUnaryExpression(x) && (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken)) ||
      ts.isPostfixUnaryExpression(x) ||
      (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
    ) { eff = true; return; }
    ts.forEachChild(x, walk);
  };
  walk(n);
  return eff;
};

// Stricter than hasEffect: property reads (getters), element access, template/operator coercion and
// object/array literals with computed keys can all run user code, so only trivially pure expressions pass.
function mayRunUserCode(n) {
  if (isLiteralish(n)) return false;
  if (ts.isIdentifier(n) || n.kind === ts.SyntaxKind.ThisKeyword) return false;
  if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return false;
  if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression?.(n)) return mayRunUserCode(n.expression);
  if (ts.isTypeOfExpression(n)) return mayRunUserCode(n.expression);
  if (ts.isArrayLiteralExpression(n)) return n.elements.some((e) => ts.isSpreadElement(e) || mayRunUserCode(e));
  if (ts.isObjectLiteralExpression(n)) {
    return n.properties.some((pr) =>
      !(ts.isPropertyAssignment(pr) && !ts.isComputedPropertyName(pr.name) && !mayRunUserCode(pr.initializer)) &&
      !(ts.isShorthandPropertyAssignment(pr)) && !ts.isMethodDeclaration(pr));
  }
  return true;
}

// Explain WHY a function target was not found so the caller fixes the op in one retry instead of guessing.
function functionNotFoundError(sf, funcName, relFile) {
  const parts = funcName.split('.');
  const [top, member] = parts;
  const base = `Function not found: ${funcName} in ${relFile}.`;
  if (parts.length > 2) return new Error(`${base} Only "name" or "Class.method" are supported (no nested paths).`);
  for (const st of sf.statements) {
    if (ts.isClassDeclaration(st) && st.name?.text === top && member) {
      const names = st.members.filter((m) => ts.isMethodDeclaration(m) && m.name).map((m) => getMemberNameText(m.name, sf)).filter(Boolean);
      return new Error(`${base} Class ${top} has no method "${member}"${names.length ? ` (methods: ${[...new Set(names)].join(', ')})` : ''}. Properties holding arrow functions are not supported; use a method.`);
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== top) continue;
        if (member && d.initializer && ts.isObjectLiteralExpression(d.initializer)) return new Error(`${base} ${top} is an object literal; object-literal methods are not supported by compiler-backed signature ops. Convert it to a class or standalone function, or edit the method and its callers by hand.`);
        if (!member) return new Error(`${base} ${top} is a variable whose value is not an arrow/function expression (e.g. a call result or wrapped function); edit it by hand.`);
      }
    }
  }
  const avail = sf.statements.filter((st) => ts.isFunctionDeclaration(st) && st.name).map((st) => st.name.text);
  const hint = member && !sf.statements.some((st) => ts.isClassDeclaration(st) && st.name?.text === top) ? ` No class "${top}" in this file; check the file path (it may live in another file).` : avail.length ? ` Top-level functions here: ${avail.slice(0, 12).join(', ')}.` : ' Check the file path and exact name.';
  return new Error(base + hint);
}

function findFunctionTargets(sf, funcName) {
  const [topName, memberName] = funcName.split('.');
  const decls = [];
  let nameNode = null;
  let isConstructor = false;
  for (const st of sf.statements) {
    if (!memberName && ts.isFunctionDeclaration(st) && st.name?.text === topName) {
      decls.push(st);
      if (st.body || !nameNode) nameNode = st.name;
    } else if (!memberName && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (
          ts.isIdentifier(d.name) &&
          d.name.text === topName &&
          d.initializer &&
          (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
        ) {
          decls.push(d.initializer);
          nameNode = d.name;
        }
      }
    } else if (memberName && ts.isClassDeclaration(st) && st.name?.text === topName) {
      if (memberName === 'constructor') {
        isConstructor = true;
        nameNode = st.name;
        for (const m of st.members) {
          if (ts.isConstructorDeclaration(m)) decls.push(m);
        }
      } else {
        const sameName = st.members.filter((m) => ts.isMethodDeclaration(m) && m.name && getMemberNameText(m.name, sf) === memberName);
        const isStat = (m) => (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0;
        if (sameName.some(isStat) && sameName.some((m) => !isStat(m))) {
          throw new Error(`${funcName} is ambiguous: ${topName} declares both a static and an instance method named "${memberName}". Rename one first; refusing to guess which call sites belong to which.`);
        }
        for (const m of st.members) {
          if (ts.isMethodDeclaration(m) && m.name && getMemberNameText(m.name, sf) === memberName) {
            decls.push(m);
            if (m.body || !nameNode) nameNode = m.name;
          }
        }
      }
    }
  }
  return { decls, nameNode, isConstructor };
}

// ============================================================================
// Semantic Edit Operations
// ============================================================================
// ECMAScript IdentifierName (Unicode-aware): Hangul / CJK / accented identifiers are legal TypeScript.
const TS_IDENT_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*$/u;

const TS_RESERVED_WORDS = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'await', 'arguments', 'eval', 'undefined']);

export function opRename(filesMap, relFile, symbolName, newName, extraOpts = {}, session = null) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  if (!TS_IDENT_RE.test(newName.startsWith('#') ? newName.slice(1) : newName)) throw new Error(`Invalid identifier: ${newName}`);
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const vp = toVPath(relFile);
  const program = service.getProgram();
  const sf = program.getSourceFile(vp);
  if (symbolName.includes('.')) {
    const [topName, memberName] = symbolName.split('.');
    for (const st of sf.statements) {
      if (ts.isClassDeclaration(st) && st.name?.text === topName) {
        const sameName = st.members.filter((m) => m.name && getMemberNameText(m.name, sf) === memberName && !ts.isConstructorDeclaration(m));
        const isStat = (m) => (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0;
        if (sameName.some(isStat) && sameName.some((m) => !isStat(m))) {
          throw new Error(`${symbolName} is ambiguous: ${topName} declares both a static and an instance member named "${memberName}". Rename one first; refusing to guess which belongs to which.`);
        }
      }
    }
  }
  const idNode = findDeclIdentifier(sf, symbolName);
  if (!idNode) throw new Error(`Symbol not found: ${symbolName} in ${relFile}`);
  // ES private fields (`#x`) keep their `#`: renaming to a plain name would silently make them public.
  if (ts.isPrivateIdentifier(idNode) && !newName.startsWith('#')) newName = '#' + newName;
  {
    const p0 = idNode.parent, c0 = p0 && p0.parent;
    const memberLike0 = p0 && p0.name === idNode && c0 && (ts.isClassLike(c0) || ts.isInterfaceDeclaration(c0) || ts.isObjectLiteralExpression(c0) || ts.isTypeLiteralNode(c0) || ts.isEnumDeclaration(c0));
    // V8-15: a reserved word cannot be a binding name (members may use them as property names).
    if (!memberLike0 && TS_RESERVED_WORDS.has(newName)) throw new Error(`Invalid identifier: ${newName} is a reserved word and cannot be used as a name for ${symbolName}.`);
  }

  const editsByFile = new Map();
  const seenEdits = new Set();
  const visitedStarts = new Set();
  // Worklist: a rename location that is a barrel re-export specifier (`export { x } from './y'`)
  // hides the symbol's downstream consumers from TS (it keeps the public name via `as`), so we
  // re-run the rename from that specifier to reach importers of the barrel.
  const queue = [{ fileName: vp, pos: idNode.getStart(sf) }];
  let first = true;
  while (queue.length) {
    const { fileName, pos } = queue.shift();
    const vkey = `${fileName}:${pos}`;
    if (visitedStarts.has(vkey)) continue;
    visitedStarts.add(vkey);
    const locs = service.findRenameLocations(fileName, pos, false, false, {
      providePrefixAndSuffixTextForRename: true,
    });
    if (first && (!locs || !locs.length)) throw new Error(`No rename locations for ${symbolName}`);
    first = false;
    for (const loc of locs || []) {
      const rel = fromVPath(loc.fileName);
      if (!(rel in filesMap)) continue;
      const ekey = `${rel}:${loc.textSpan.start}`;
      // Keep object shorthand/destructuring prefix/suffix (`: localVar`), but drop import/export `as OldName` aliasing
      const rawPre = loc.prefixText || '';
      const rawSuf = loc.suffixText || '';
      const droppedAlias = /^\s+as\b/.test(rawSuf) || /\bas\s+$/.test(rawPre);
      if (droppedAlias) {
        const rsf = program.getSourceFile(loc.fileName);
        let n;
        (function find(x) {
          if (loc.textSpan.start >= x.getStart(rsf) && loc.textSpan.start < x.getEnd()) {
            n = x;
            ts.forEachChild(x, find);
          }
        })(rsf);
        const exportSpec = n && n.parent && ts.isExportSpecifier(n.parent);
        if (exportSpec) queue.push({ fileName: loc.fileName, pos: loc.textSpan.start });
      }
      if (seenEdits.has(ekey)) continue;
      seenEdits.add(ekey);
      if (!editsByFile.has(rel)) editsByFile.set(rel, []);
      const pre = /\bas\s+$/.test(rawPre) ? '' : rawPre;
      const suf = /^\s+as\b/.test(rawSuf) ? '' : rawSuf;
      editsByFile.get(rel).push({
        start: loc.textSpan.start,
        end: loc.textSpan.start + loc.textSpan.length,
        newText: pre + newName + suf,
      });
    }
  }
  // Collision guard: refuse if newName is already visible (a different symbol) at any renamed site.
  const checker = program.getTypeChecker();
  const flags = ts.SymbolFlags.Value | ts.SymbolFlags.Type | ts.SymbolFlags.Namespace | ts.SymbolFlags.Alias;
  const oldSym = checker.getSymbolAtLocation(idNode);
  for (const key of seenEdits) {
    const ci = key.lastIndexOf(':');
    const rel = key.slice(0, ci);
    const start = Number(key.slice(ci + 1));
    const rsf = program.getSourceFile(toVPath(rel));
    if (!rsf) continue;
    let node = rsf;
    (function find(x) {
      if (start >= x.getStart(rsf) && start < x.getEnd()) {
        node = x;
        ts.forEachChild(x, find);
      }
    })(rsf);
    // `import { x as localX }`: the renamed site is only the exported property name, it binds nothing locally.
    if (node.parent && ts.isImportSpecifier(node.parent) && node.parent.propertyName === node) continue;
    // V8-11: member-name sites (`c.foo`, `foo() {}` in a class/interface, `{ foo: 1 }`) bind nothing in lexical scope,
    // so an unrelated lexical variable named newName is not a collision (sibling members are checked separately).
    {
      const np = node.parent;
      if (np && np.name === node && (ts.isPropertyAccessExpression(np) || ts.isPropertySignature(np) || ts.isMethodSignature(np) || ts.isMethodDeclaration(np) || ts.isPropertyDeclaration(np) || ts.isGetAccessorDeclaration(np) || ts.isSetAccessorDeclaration(np) || ts.isPropertyAssignment(np))) continue;
      if (np && ts.isQualifiedName(np) && np.right === node) continue;
    }
    for (const sym of checker.getSymbolsInScope(node, flags)) {
      if (sym.getName() !== newName || sym === oldSym) continue;
      const decls = sym.declarations || [];
      if (decls.length && decls.every((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()))) {
        // A default-lib global (isNaN, parseInt, Number, ...) is only safe to shadow if nothing in the
        // project actually uses it; otherwise those uses would silently bind to the renamed symbol.
        let used = false;
        for (const psf of program.getSourceFiles()) {
          if (used) break;
          if (program.isSourceFileDefaultLibrary(psf) || !(fromVPath(psf.fileName) in filesMap)) continue;
          (function scan(n) {
            if (used) return;
            if (ts.isIdentifier(n) && n.text === newName && checker.getSymbolAtLocation(n) === sym) used = true;
            else ts.forEachChild(n, scan);
          })(psf);
        }
        if (used) {
          throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: ${newName} is a global (lib) symbol used in this project and would be hijacked. Choose a different name.`);
        }
        continue;
      }
      throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: ${newName} is already declared in scope at ${rel}. Choose a different name.`);
    }
  }
  // v0.5.20 object-spread guard: renaming a property can make a literal key collide with a spread's key,
  // so a later spread silently overwrites an earlier literal value ({ ...other, a: 1 } -> value of `b` lost).
  if (oldSym && newName !== idNode.text && (oldSym.flags & (ts.SymbolFlags.Property | ts.SymbolFlags.Method | ts.SymbolFlags.Accessor))) {
    const isOld = (p) => p === oldSym || !!(p.declarations && oldSym.declarations && p.declarations.some((d) => oldSym.declarations.includes(d)));
    for (const psf of program.getSourceFiles()) {
      if (program.isSourceFileDefaultLibrary(psf) || !(fromVPath(psf.fileName) in filesMap)) continue;
      (function scan(n) {
        // v0.5.23: also treat Object.assign(target, ...sources) as spread-like (later sources overwrite earlier keys), and
        // expand union/intersection spread types to the properties of EVERY member (getPropertiesOfType(A|B) only returns shared ones).
        const isObjAssign = ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'assign'
          && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Object' && n.arguments.length > 1;
        const isSpreadLit = ts.isObjectLiteralExpression(n) && n.properties.some((q) => ts.isSpreadAssignment(q));
        if (isSpreadLit || isObjAssign) {
          const allProps = (t) => {
            const parts = t.isUnion() ? t.types : [t];
            const seen = new Map();
            for (const pt of parts) for (const p of checker.getPropertiesOfType(pt)) if (!seen.has(p.getName())) seen.set(p.getName(), p);
            return [...seen.values()];
          };
          const items = isObjAssign ? [...n.arguments].map((e) => (ts.isObjectLiteralExpression(e) ? { lit: e } : { spreadExpr: e })) : n.properties.map((q) => (ts.isSpreadAssignment(q) ? { spreadExpr: q.expression } : { prop: q }));
          const flat = [];
          for (const it of items) { if (it.lit) for (const q of it.lit.properties) flat.push(ts.isSpreadAssignment(q) ? { spreadExpr: q.expression } : { prop: q }); else flat.push(it); }
          const keys = (rename, sub) => {
            const out = [];
            for (const it of flat) {
              const q = it.prop;
              if (it.spreadExpr) {
                const t = checker.getTypeAtLocation(it.spreadExpr);
                for (const p of (sub && sub.it === it ? checker.getPropertiesOfType(sub.t) : allProps(t))) out.push(rename && isOld(p) ? newName : p.getName());
              } else if (q.name && (ts.isIdentifier(q.name) || ts.isStringLiteralLike(q.name))) {
                const ps = checker.getSymbolAtLocation(q.name);
                let hit = !!(ps && isOld(ps));
                if (!hit && rename && q.name.text === idNode.text) {
                  const ct = checker.getContextualType(ts.isObjectLiteralExpression(q.parent) ? q.parent : n);
                  const cp = ct && checker.getPropertyOfType(ct, q.name.text);
                  hit = !!(cp && isOld(cp));
                }
                out.push(rename && hit ? newName : q.name.text);
              }
            }
            return out;
          };
          const dup = (arr) => new Set(arr.filter((k, i) => arr.indexOf(k) !== i));
          // one scenario per union member of each spread (a spread of A|B takes only ONE branch at runtime)
          const scenarios = [undefined];
          for (const it of flat) if (it.spreadExpr) { const t = checker.getTypeAtLocation(it.spreadExpr); if (t.isUnion()) for (const m of t.types.slice(0, 8)) scenarios.push({ it, t: m }); }
          for (const sc of scenarios) for (const k of dup(keys(true, sc))) {
            if (!dup(keys(false, sc)).has(k)) {
              throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: object literal with spread in ${fromVPath(psf.fileName)} would get a duplicate key "${k}" so a later value silently overwrites an earlier one. Choose a different name.`);
            }
          }
        }
        ts.forEachChild(n, scan);
      })(psf);
    }
  }
  // v0.5.18 re-export collision guard: if any module exposes the renamed symbol under its old name (directly, via
  // `export *`, or `export { x } from`) AND already exports `newName` from a different symbol, the rename would
  // silently change which binding wins (explicit export beats `export *`) without any type error.
  if (oldSym && newName !== idNode.text) {
    const resolve = (s) => ((s.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(s) : s);
    const target = resolve(oldSym);
    for (const psf of program.getSourceFiles()) {
      if (program.isSourceFileDefaultLibrary(psf) || !(fromVPath(psf.fileName) in filesMap)) continue;
      const modSym = checker.getSymbolAtLocation(psf);
      if (!modSym) continue;
      let exps;
      try { exps = checker.getExportsOfModule(modSym); } catch { continue; }
      const viaOld = exps.find((e) => e.getName() === idNode.text && resolve(e) === target);
      if (!viaOld) continue;
      const clash = exps.find((e) => e.getName() === newName && resolve(e) !== target);
      if (clash) {
        throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: ${fromVPath(psf.fileName)} re-exports ${idNode.text} and also exports a different "${newName}"; the rename would silently change which binding consumers of that module receive. Choose a different name.`);
      }
    }
  }
  // Implicit-protocol guard: renaming a member to a name JS runtimes call implicitly changes behavior silently.
  {
    const IMPLICIT = new Set(['toString', 'valueOf', 'toLocaleString', 'toJSON', 'then', 'constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', '__proto__', 'catch', 'finally', 'next', 'return', 'throw']);
    const par = idNode.parent;
    const container = par && par.parent;
    const isMemberLike = par && par.name === idNode && container && (ts.isClassDeclaration(container) || ts.isClassExpression(container) || ts.isInterfaceDeclaration(container) || ts.isObjectLiteralExpression(container) || ts.isTypeLiteralNode(container));
    const isStaticMember = isMemberLike && ts.isClassLike(container) && (ts.getCombinedModifierFlags(par) & ts.ModifierFlags.Static) !== 0;
    const FN_STATIC = new Set(['name', 'length', 'call', 'apply', 'bind', 'prototype', 'caller', 'arguments']);
    if (isStaticMember && FN_STATIC.has(newName) && symbolName.split('.').pop() !== newName) {
      throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: static member "${newName}" would shadow Function.prototype / class metadata. Choose a different name.`);
    }
    if (isMemberLike && IMPLICIT.has(newName) && !IMPLICIT.has(symbolName.split('.').pop())) {
      throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: "${newName}" is invoked implicitly by the JS runtime (e.g. String(x), JSON.stringify, await) and would change behavior. Choose a different name.`);
    }
  }
  // Member rename guard: a related class (ancestor/descendant) that already has a member named newName
  // would be silently overridden/overriding after the rename.
  {
    const par = idNode.parent;
    const container = par && par.parent;
    const isMember = par && par.name === idNode && container && (ts.isClassDeclaration(container) || ts.isClassExpression(container) || ts.isInterfaceDeclaration(container)) && !ts.isConstructorDeclaration(par);
    if (isMember) {
      const memberNameOf = (m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) || ts.isPrivateIdentifier(m.name) || ts.isNoSubstitutionTemplateLiteral(m.name)) ? m.name.text : (m.name && ts.isComputedPropertyName(m.name) && ts.isStringLiteralLike(m.name.expression) ? m.name.expression.text : null));
      const symOf = (d) => (d.name ? checker.getSymbolAtLocation(d.name) : null);
      const ancestors = (d, seen = new Set()) => {
        const sym = symOf(d);
        if (!sym) return seen;
        const t = checker.getDeclaredTypeOfSymbol(sym);
        for (const b of (t && t.getBaseTypes && t.getBaseTypes()) || []) {
          const bs = b.symbol;
          if (bs && !seen.has(bs)) { seen.add(bs); for (const bd of bs.declarations || []) if (ts.isClassLike(bd) || ts.isInterfaceDeclaration(bd)) ancestors(bd, seen); }
        }
        return seen;
      };
      // V8-12/13/14: a sibling member already named newName (same static-ness) would be silently merged
      // (get/set pairing, interface overloads) or collide (#a -> #b); TS only reports some of these.
      {
        const isStatM = (m) => (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0;
        const oldMemberName = memberNameOf(par);
        for (const m of container.members) {
          if (m === par || ts.isConstructorDeclaration(m)) continue;
          const mn = memberNameOf(m);
          if (mn === newName && mn !== oldMemberName && isStatM(m) === isStatM(par)) {
            throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: the same ${ts.isInterfaceDeclaration(container) ? 'interface' : 'class'} already declares a member named ${newName} (it would be silently merged/overloaded or collide).`);
          }
        }
      }
      const cSym = symOf(container);
      const cAnc = ancestors(container);
      for (const psf of program.getSourceFiles()) {
        if (program.isSourceFileDefaultLibrary(psf) || !(fromVPath(psf.fileName) in filesMap)) continue;
        (function scan(n) {
          if ((ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isInterfaceDeclaration(n)) && n !== container) {
            const dSym = symOf(n);
            const related = (dSym && cAnc.has(dSym)) || (cSym && ancestors(n).has(cSym));
            const isParamProp = (p) => ts.isIdentifier(p.name) && p.name.text === newName && (ts.getCombinedModifierFlags(p) & (ts.ModifierFlags.Public | ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Readonly)) !== 0;
            if (related && n.members.some((m) => memberNameOf(m) === newName || (ts.isConstructorDeclaration(m) && m.parameters.some(isParamProp)))) {
              throw new Error(`@rename cannot safely rename ${symbolName} -> ${newName}: related class ${n.name ? n.name.text : '(anonymous)'} already has a member ${newName} (it would override or be overridden).`);
            }
          }
          ts.forEachChild(n, scan);
        })(psf);
      }
    }
  }
  return applySpans(filesMap, editsByFile);
}

// v0.5.20: findReferences only follows declared relations. A call through a structurally compatible type
// (`type Runner = { calc(a, b): number }` receiving a class instance) is invisible to it, so changing the
// parameter list of a method would leave such callers silently mis-ordered. Refuse when one exists.
function assertNoStructuralCallers(program, filesMap, decls, funcName, opName) {
  const first = decls[0];
  if (!first || !first.parent || !(ts.isClassLike(first.parent) || ts.isInterfaceDeclaration(first.parent) || ts.isTypeLiteralNode(first.parent) || ts.isObjectLiteralExpression(first.parent))) return;
  const mname = first.name && (ts.isIdentifier(first.name) || ts.isStringLiteralLike(first.name)) ? first.name.text : null;
  if (!mname) return;
  const checker = program.getTypeChecker();
  let ownerType = null;
  try {
    if (ts.isClassLike(first.parent) && first.parent.name) ownerType = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(first.parent.name));
  } catch { /* ignore */ }
  for (const psf of program.getSourceFiles()) {
    if (program.isSourceFileDefaultLibrary(psf) || !(fromVPath(psf.fileName) in filesMap)) continue;
    let bad = null;
    (function walk(n) {
      if (bad) return;
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === mname) {
        const sym = checker.getSymbolAtLocation(n.expression.name);
        const ds = (sym && sym.declarations) || [];
        const sigDecl = ds.length && ds.every((d) => !decls.includes(d)) && ds.some((d) => ts.isMethodSignature(d) || ts.isPropertySignature(d));
        if (sigDecl) {
          let assignable = true;
          try {
            if (ownerType && typeof checker.isTypeAssignableTo === 'function') assignable = checker.isTypeAssignableTo(ownerType, checker.getTypeAtLocation(n.expression.expression));
          } catch { /* conservative */ }
          if (assignable) bad = fromVPath(psf.fileName);
        }
      }
      ts.forEachChild(n, walk);
    })(psf);
    if (bad) throw new Error(`${opName} cannot safely change ${funcName}: ${bad} calls a method of the same name through a structurally compatible type (interface/type literal), which reference search cannot see. Update that type and its callers by hand, or add an explicit \`implements\`.`);
  }
}

export function opAddParam(filesMap, relFile, funcName, paramDecl, defaultCallArg = '_', extraOpts = {}, session = null) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const vp = toVPath(relFile);
  const program = service.getProgram();
  const sf = program.getSourceFile(vp);

  const { decls, nameNode, isConstructor } = findFunctionTargets(sf, funcName);
  if (!decls.length || !nameNode) throw functionNotFoundError(sf, funcName, relFile);
  if (defaultCallArg && defaultCallArg !== '_') assertNoStructuralCallers(program, filesMap, decls, funcName, '@addparam');

  const editsByFile = new Map();
  const addEdit = (rel, start, end, newText) => {
    if (!editsByFile.has(rel)) editsByFile.set(rel, []);
    editsByFile.get(rel).push({ start, end, newText });
  };

  // Collect every binding name the new parameter introduces (plain, rest, destructured, constructor modifiers, Unicode).
  const newNames = [];
  {
    const psf = ts.createSourceFile('__p.ts', `function __f(${paramDecl}) {}`, ts.ScriptTarget.ESNext, true);
    const fdecl = psf.statements[0];
    if (!fdecl || !ts.isFunctionDeclaration(fdecl) || fdecl.parameters.length !== 1 || psf.statements.length !== 1) {
      throw new Error(`@addparam: cannot parse parameter declaration "${paramDecl}" (expected exactly one parameter)`);
    }
    (function collect(n) {
      if (ts.isIdentifier(n)) newNames.push(n.text);
      else if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) n.elements.forEach((e) => { if (ts.isBindingElement(e)) collect(e.name); });
    })(fdecl.parameters[0].name);
  }
  if (newNames.length) {
    const nameSet = new Set(newNames);
    for (const fn of decls) {
      let clash = false;
      const walk = (n) => {
        if (clash) return;
        if (ts.isIdentifier(n) && nameSet.has(n.text) && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(n.parent && ts.isPropertyAssignment(n.parent) && n.parent.name === n)) clash = true;
        ts.forEachChild(n, walk);
      };
      if (fn.body) walk(fn.body);
      for (const prm of fn.parameters) walk(prm);
      if (clash) throw new Error(`@addparam: name "${newNames.join(', ')}" is already used inside ${funcName}; the new parameter would shadow an outer variable. Pick another name.`);
    }
  }
  const hasCallArg = !!(defaultCallArg && defaultCallArg !== '_');
  if (hasCallArg) {
    for (const fn of decls) {
      if (bodyUsesArguments(fn)) throw new Error(`@addparam cannot safely add a call argument: ${funcName} reads \`arguments\` (arguments.length / indexing would change). Use call:_ or rewrite the function first.`);
    }
  }
  // Overloaded function: appending the new parameter at the end of an overload that has fewer parameters than the
  // implementation would line it up against a different implementation parameter (TS2394) — refuse instead of guessing.
  {
    const implD = decls.find((d) => d.body);
    if (implD && decls.length > 1) {
      const implCount = realParams(implD).filter((q) => !q.dotDotDotToken).length;
      for (const d of decls) {
        if (d.body) continue;
        if (realParams(d).filter((q) => !q.dotDotDotToken).length < implCount) {
          throw new Error(`@addparam cannot safely add a parameter to ${funcName}: an overload signature has fewer parameters than the implementation, so the new parameter would not line up with the implementation signature. Add it to each overload and the implementation by hand (@replace) instead.`);
        }
      }
    }
  }
  // Overload signatures / ambient declarations cannot carry an initializer (TS2371): make the parameter optional instead.
  let sigParamDecl = paramDecl;
  {
    const psf2 = ts.createSourceFile('__p2.ts', `function __f(${paramDecl}) {}`, ts.ScriptTarget.ESNext, true);
    const prm = psf2.statements[0].parameters[0];
    if (prm.initializer && ts.isIdentifier(prm.name)) {
      const txt = psf2.text;
      const ty = prm.type ? `: ${txt.slice(prm.type.getStart(psf2), prm.type.getEnd())}` : '';
      sigParamDecl = `${prm.name.text}?${ty}`;
    } else if (prm.initializer) {
      sigParamDecl = null; // destructured with default: cannot express on a body-less signature
    }
  }
  // V8-18: a parameter appended after a rest parameter is a syntax error (TS1014) — refuse instead of emitting it.
  for (const fn of decls) {
    if (fn.parameters.length && fn.parameters[fn.parameters.length - 1].dotDotDotToken) {
      throw new Error(`@addparam cannot safely add a parameter to ${funcName}: it ends with a rest parameter (...${fn.parameters[fn.parameters.length - 1].name.getText(sf)}), and a parameter cannot follow a rest parameter. Use @replace or reorder by hand.`);
    }
  }
  for (const fn of decls) {
    const isSigOnly = !fn.body && (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isConstructorDeclaration(fn));
    const pd = isSigOnly ? sigParamDecl : paramDecl;
    if (pd === null) throw new Error('@addparam: a destructured parameter with a default cannot be added to a function that has overload signatures.');
    if (fn.parameters.length === 0) {
      // NodeArray.pos sits right after the "(" token, so comments/type-parameter text cannot mislead us.
      const at = fn.parameters.pos;
      addEdit(relFile, at, at, pd);
    } else {
      const last = fn.parameters[fn.parameters.length - 1];
      const afterLast = filesMap[relFile].slice(last.getEnd()).replace(/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*/, '');
      if (ts.isArrowFunction(fn) && fn.parameters.length === 1 && afterLast.startsWith('=>') && !(ts.isIdentifier(last.name) === false)) {
        // `x => ...` has no parentheses: wrap the parameter list
        addEdit(relFile, last.getStart(sf), last.getEnd(), `(${filesMap[relFile].slice(last.getStart(sf), last.getEnd())}, ${pd})`);
      } else {
        addEdit(relFile, last.getEnd(), last.getEnd(), `, ${pd}`);
      }
    }
  }

  if (defaultCallArg && defaultCallArg !== '_') {
    const checker = program.getTypeChecker();
    const seenCalls = new Set();
    // The new param is appended after the existing non-rest params, so a call site that
    // omitted optional/defaulted ones must pad them with `void 0` (immune to a shadowed `undefined`).
    const implDecl = decls.find((d) => d.body) || decls[0];
    const oldParamCount = realParams(implDecl).filter((p) => !p.dotDotDotToken).length;
    const callFreeIds = [];
    {
      const esf = ts.createSourceFile('__e.ts', `(${defaultCallArg});`, ts.ScriptTarget.ESNext, true);
      (function w(n) {
        if (ts.isIdentifier(n)) {
          const par = n.parent;
          const skip = par && ((ts.isPropertyAccessExpression(par) && par.name === n) || (ts.isPropertyAssignment(par) && par.name === n) || ts.isParameter(par) || (ts.isBindingElement(par) && par.name === n));
          if (!skip && !callFreeIds.includes(n.text) && n.text !== 'undefined') callFreeIds.push(n.text);
        }
        ts.forEachChild(n, w);
      })(esf);
    }
    // Worklist: the function itself plus any `const g = f` aliases (their call sites are found via g).
    const symQueue = [{ fileName: vp, pos: nameNode.getStart(sf) }];
    const seenSyms = new Set([`${vp}:${nameNode.getStart(sf)}`]);
    while (symQueue.length) {
      const { fileName, pos } = symQueue.shift();
      const refs = service.findReferences(fileName, pos) || [];
      for (const sym of refs) {
        for (const ref of sym.references) {
          if (ref.isDefinition) continue;
          const rRel = fromVPath(ref.fileName);
          if (!(rRel in filesMap)) continue;
          const rSf = program.getSourceFile(ref.fileName);
          const callNode = findEnclosingCall(rSf, ref.textSpan.start, isConstructor);
          if (!callNode) {
            const kind = classifyNonCallRef(rSf, ref.textSpan.start);
            if (kind === 'alias') {
              // alias: `const g = f;` -> follow g
              const idn = deepestNodeAt(rSf, ref.textSpan.start);
              const vd = idn && idn.parent;
              if (vd && ts.isVariableDeclaration(vd) && vd.initializer === idn && ts.isIdentifier(vd.name)) {
                const key = `${ref.fileName}:${vd.name.getStart(rSf)}`;
                if (!seenSyms.has(key)) {
                  seenSyms.add(key);
                  symQueue.push({ fileName: ref.fileName, pos: vd.name.getStart(rSf) });
                }
              }
            } else if (kind === 'method') {
              throw new Error(`@addparam cannot safely add an argument: ${funcName} is used with bind/call/apply in ${rRel}`);
            } else if (kind === 'value') {
              throw new Error(`@addparam cannot safely add an argument: ${funcName} is passed or used as a value (not called) in ${rRel}; a callback caller could feed the new parameter.`);
            }
            continue;
          }
          const callKey = `${rRel}:${callNode.getStart(rSf)}`;
          if (seenCalls.has(callKey)) continue;
          seenCalls.add(callKey);
          const args = callNode.arguments || [];
          // Effective positional arg count; spreads count only when their tuple length is statically known.
          let effective = 0;
          for (const a of args) {
            if (a.kind !== ts.SyntaxKind.SpreadElement) { effective++; continue; }
            const t = checker.getTypeAtLocation(a.expression);
            const tg = t && t.target;
            if (tg && (tg.objectFlags & ts.ObjectFlags.Tuple) && !tg.hasRestElement && tg.minLength === tg.fixedLength) {
              effective += tg.fixedLength;
            } else {
              const lc = rSf.getLineAndCharacterOfPosition(a.getStart(rSf));
              throw new Error(`Cannot safely add an argument at ${rRel}:${lc.line + 1}: spread of a non-tuple value hides the argument count. Rewrite the call without spread, then retry.`);
            }
          }
          let sigParamCount = oldParamCount;
          if (decls.length > 1) {
            // Overloaded: pad only up to the parameter count of the overload this call actually resolves to.
            try {
              const rd = checker.getResolvedSignature(callNode)?.declaration;
              if (rd && decls.includes(rd)) sigParamCount = realParams(rd).filter((p) => !p.dotDotDotToken).length;
            } catch { /* fall back to the implementation count */ }
          }
          // v0.5.20: a free identifier in `call:EXPR` must mean the same thing at this call site as at the declaration.
          if (callFreeIds.length) {
            const SF = ts.SymbolFlags.Value | ts.SymbolFlags.Alias;
            const atCall = checker.getSymbolsInScope(callNode, SF);
            const atDecl = checker.getSymbolsInScope(nameNode, SF);
            for (const idName of callFreeIds) {
              const cs = atCall.find((q) => q.getName() === idName);
              const ds = atDecl.find((q) => q.getName() === idName);
              if (cs && cs !== ds && !(cs.declarations || []).every((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()))) {
                const lc = rSf.getLineAndCharacterOfPosition(callNode.getStart(rSf));
                throw new Error(`@addparam cannot safely pass call:${defaultCallArg}: at ${rRel}:${lc.line + 1} the name "${idName}" refers to a different binding than at the declaration of ${funcName} (shadowed). Rename the local or use a literal.`);
              }
            }
          }
          const pad = Math.max(0, sigParamCount - effective);
          const fill = pad ? Array(pad).fill('void 0').join(', ') : '';
          const callText = fill ? `${fill}, ${defaultCallArg}` : defaultCallArg;
          if (!callNode.arguments) {
            addEdit(rRel, callNode.getEnd(), callNode.getEnd(), `(${callText})`);
          } else if (args.length === 0) {
            const at = callNode.arguments.pos; // right after "(" — never inside a comment
            addEdit(rRel, at, at, callText);
          } else {
            const lastArg = args[args.length - 1];
            addEdit(rRel, lastArg.getEnd(), lastArg.getEnd(), `, ${callText}`);
          }
        }
      }
    }
  }
  if (!(defaultCallArg && defaultCallArg !== '_')) {
    // v0.5.20: an optional/defaulted new parameter is invisible at call sites, but a callback caller
    // (arr.map(f), setTimeout(f), f.bind(...)) may feed an extra argument into it. Refuse unless the
    // receiving signature provably passes no more arguments than the function had parameters.
    const checker = program.getTypeChecker();
    const implDecl = decls.find((d) => d.body) || decls[0];
    const oldCount = realParams(implDecl).filter((p) => !p.dotDotDotToken).length;
    // v0.5.26: follow `const g = f` aliases so a callback passed through g (arr.map(g)) is guarded too.
    const optQueue = [{ fileName: vp, pos: nameNode.getStart(sf) }];
    const optSeen = new Set([`${vp}:${nameNode.getStart(sf)}`]);
    while (optQueue.length) {
    const { fileName: qFile, pos: qPos } = optQueue.shift();
    const refs = service.findReferences(qFile, qPos) || [];
    for (const sym of refs) {
      for (const ref of sym.references) {
        if (ref.isDefinition) continue;
        const rRel = fromVPath(ref.fileName);
        if (!(rRel in filesMap)) continue;
        const rSf = program.getSourceFile(ref.fileName);
        if (findEnclosingCall(rSf, ref.textSpan.start, isConstructor)) continue;
        const kind = classifyNonCallRef(rSf, ref.textSpan.start);
        if (kind === 'alias') {
          const idn0 = deepestNodeAt(rSf, ref.textSpan.start);
          const vd = idn0 && idn0.parent;
          if (vd && ts.isVariableDeclaration(vd) && vd.initializer === idn0 && ts.isIdentifier(vd.name)) {
            const key = `${ref.fileName}:${vd.name.getStart(rSf)}`;
            if (!optSeen.has(key)) { optSeen.add(key); optQueue.push({ fileName: ref.fileName, pos: vd.name.getStart(rSf) }); }
          }
          continue;
        }
        if (kind === 'method') throw new Error(`@addparam cannot safely add an optional parameter: ${funcName} is used with bind/call/apply in ${rRel}, so the new parameter could receive a caller-supplied value.`);
        if (kind === 'value') {
          const idn = deepestNodeAt(rSf, ref.textSpan.start);
          let maxArgs = Infinity;
          try {
            const ct = idn && checker.getContextualType(idn);
            const sigs = ct ? checker.getSignaturesOfType(ct, ts.SignatureKind.Call) : [];
            if (sigs.length && sigs.every((g) => !g.declaration || !g.getParameters().some((q) => q.valueDeclaration && q.valueDeclaration.dotDotDotToken))) {
              maxArgs = Math.max(...sigs.map((g) => g.getParameters().length));
            }
          } catch { /* unknown receiver: stay conservative */ }
          if (maxArgs > oldCount) {
            throw new Error(`@addparam cannot safely add an optional parameter: ${funcName} is passed as a callback in ${rRel}, and the caller may pass extra arguments (e.g. Array.map index) into the new parameter. Wrap the callback (x => ${funcName}(x)) first.`);
          }
        }
      }
    }
    }
  }
  return applySpans(filesMap, editsByFile);
}

function deepestNodeAt(sf, pos) {
  let best = null;
  (function visit(n) {
    if (pos >= n.getStart(sf) && pos < n.getEnd()) { best = n; ts.forEachChild(n, visit); }
  })(sf);
  return best;
}

// Evaluation that runs user code without a visible call: computed property keys, object/array spread.
function hasHiddenEvaluation(node) {
  let hit = false;
  const isFn = (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
  const nonConstKey = (cp) => !isLiteralish(cp.expression);
  const visit = (n) => {
    if (hit) return;
    if (ts.isComputedPropertyName(n) && nonConstKey(n)) { hit = true; return; }
    if (ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) { hit = true; return; }
    if (isFn(n)) {
      if (n.name && ts.isComputedPropertyName(n.name) && nonConstKey(n.name)) hit = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return hit;
}

export function opDropParam(filesMap, relFile, funcName, paramName, extraOpts = {}, session = null) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const vp = toVPath(relFile);
  const program = service.getProgram();
  const sf = program.getSourceFile(vp);

  const { decls, nameNode, isConstructor } = findFunctionTargets(sf, funcName);
  if (!decls.length || !nameNode) throw functionNotFoundError(sf, funcName, relFile);
  assertNoStructuralCallers(program, filesMap, decls, funcName, '@dropparam');

  const impl = decls.find((d) => d.body) || decls[0];
  const paramIdx = realParams(impl).findIndex((p) => p.name.getText(sf) === paramName);
  if (paramIdx < 0) throw new Error(`Param not found: ${paramName} in ${funcName}`);
  for (const fn of decls) {
    if (bodyUsesArguments(fn)) throw new Error(`@dropparam cannot safely drop a parameter: ${funcName} reads \`arguments\``);
  }
  {
    const pn = realParams(impl)[paramIdx];
    if (pn.initializer && (hasEffect(pn.initializer) || mayRunUserCode(pn.initializer) || hasHiddenEvaluation(pn.initializer))) throw new Error(`@dropparam cannot drop ${paramName}: its default value has side effects or may run user code (getter/call/coercion)`);
    if (ts.canHaveModifiers(pn) && (ts.getModifiers(pn) || []).length > 0) throw new Error(`@dropparam cannot drop ${paramName}: it is a parameter property (declares a class field), so dropping it would remove the property`);
    if (ts.isIdentifier(pn.name)) {
      const used = (service.findReferences(vp, pn.name.getStart(sf)) || []).some((sym) => sym.references.some((r) => !r.isDefinition));
      if (used) throw new Error(`@dropparam cannot drop ${paramName}: it is still used inside ${funcName}`);
    } else {
      throw new Error(`@dropparam cannot drop destructured parameter ${paramName}`);
    }
  }

  const editsByFile = new Map();
  const addEdit = (rel, start, end, newText) => {
    if (!editsByFile.has(rel)) editsByFile.set(rel, []);
    editsByFile.get(rel).push({ start, end, newText });
  };

  for (const fn of decls) {
    const ps = realParams(fn);
    if (paramIdx >= ps.length) continue;
    const p = ps[paramIdx];
    if (ps.length === 1 && ts.isArrowFunction(fn) && fn.parameters.length === 1 && !/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\)/.test(filesMap[relFile].slice(p.getEnd()).replace(/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*,/, ''))) {
      // V8-16: unparenthesized single-parameter arrow (`x => 42`): the parameter list needs its own `()`.
      addEdit(relFile, p.getStart(sf), p.getEnd(), '()');
    } else if (ps.length === 1) {
      addEdit(relFile, p.getStart(sf), fn.parameters.length === 1 && fn.parameters.hasTrailingComma ? fn.parameters.end : p.getEnd(), '');
    } else if (paramIdx === ps.length - 1) {
      const prev = ps[paramIdx - 1];
      addEdit(relFile, prev.getEnd(), p.getEnd(), '');
    } else {
      const next = ps[paramIdx + 1];
      addEdit(relFile, p.getStart(sf), next.getStart(sf), '');
    }
  }

  const refs = service.findReferences(vp, nameNode.getStart(sf)) || [];
  const seenCalls = new Set();
  for (const sym of refs) {
    for (const ref of sym.references) {
      if (ref.isDefinition) continue;
      const rRel = fromVPath(ref.fileName);
      if (!(rRel in filesMap)) continue;
      const rSf = program.getSourceFile(ref.fileName);
      const callNode = findEnclosingCall(rSf, ref.textSpan.start, isConstructor);
      if (!callNode) {
        const kind = classifyNonCallRef(rSf, ref.textSpan.start);
        if (kind === 'alias') throw new Error(`@dropparam cannot safely drop: ${funcName} is aliased (const g = ${funcName}) in ${rRel}, so calls through the alias cannot be found`);
        if (kind === 'method') throw new Error(`@dropparam cannot safely drop: ${funcName} is used with bind/call/apply in ${rRel}`);
        if (kind === 'value') throw new Error(`@dropparam cannot safely drop: ${funcName} is passed or stored as a value (not called) in ${rRel}, so its callers cannot all be found`);
        continue;
      }
      if (!callNode.arguments) continue;
      const callKey = `${rRel}:${callNode.getStart(rSf)}`;
      if (seenCalls.has(callKey)) continue;
      seenCalls.add(callKey);
      const args = callNode.arguments;
      if (args.slice(0, paramIdx + 1).some((x) => ts.isSpreadElement(x))) throw new Error(`@dropparam cannot safely drop with a spread argument in ${rRel}`);
      if (paramIdx >= args.length) continue;
      if (realParams(impl)[paramIdx].dotDotDotToken) {
        // Dropping a rest parameter: every trailing argument from paramIdx on was consumed by it.
        const tail = args.slice(paramIdx);
        for (const t of tail) {
          if (ts.isSpreadElement(t) || hasEffect(t) || mayRunUserCode(t) || hasHiddenEvaluation(t)) throw new Error(`@dropparam cannot drop: an argument consumed by rest parameter ${paramName} may have side effects (call, getter, spread) at a call in ${rRel}. Hoist it into a variable first.`);
        }
        const lastT = tail[tail.length - 1];
        if (paramIdx === 0) addEdit(rRel, args[0].getStart(rSf), args.hasTrailingComma ? args.end : lastT.getEnd(), '');
        else addEdit(rRel, args[paramIdx - 1].getEnd(), lastT.getEnd(), '');
        continue;
      }
      const a = args[paramIdx];
      if (hasEffect(a) || mayRunUserCode(a) || hasHiddenEvaluation(a)) throw new Error(`@dropparam cannot drop: the argument may have side effects (call, getter, coercion) at a call in ${rRel}. Hoist it into a variable first.`);
      if (args.length === 1) {
        addEdit(rRel, a.getStart(rSf), args.hasTrailingComma ? args.end : a.getEnd(), '');
      } else if (paramIdx === args.length - 1) {
        const prev = args[paramIdx - 1];
        addEdit(rRel, prev.getEnd(), a.getEnd(), '');
      } else {
        const next = args[paramIdx + 1];
        addEdit(rRel, a.getStart(rSf), next.getStart(rSf), '');
      }
    }
  }
  return applySpans(filesMap, editsByFile);
}

export function opReorderParams(filesMap, relFile, funcName, newOrderList, extraOpts = {}, session = null) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const vp = toVPath(relFile);
  const program = service.getProgram();
  const sf = program.getSourceFile(vp);

  const { decls, nameNode, isConstructor } = findFunctionTargets(sf, funcName);
  if (!decls.length || !nameNode) throw functionNotFoundError(sf, funcName, relFile);
  assertNoStructuralCallers(program, filesMap, decls, funcName, '@reorderparam');

  const impl = decls.find((d) => d.body) || decls[0];
  const implReal = realParams(impl);
  const normParam = (x) => String(x).replace(/\s+/g, ' ').replace(/\s*([{}\[\],:])\s*/g, '$1').trim();
  const oldNames = implReal.map((p) => normParam(p.name.getText(sf).replace(/^\.\.\./, '')));
  // Split only on top-level commas so destructured parameters like `{ x, y }` stay whole.
  const splitTop = (str) => {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const ch of String(str)) {
      if ('{[('.includes(ch)) depth++;
      else if ('}])'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const wanted = (Array.isArray(newOrderList) ? newOrderList : splitTop(newOrderList)).map(normParam).filter(Boolean);

  if (wanted.length !== oldNames.length) {
    throw new Error(`@reorderparam length mismatch for ${funcName}: expected [${oldNames.join(', ')}], got [${wanted.join(', ')}]`);
  }
  const perm = wanted.map((w) => {
    const idx = oldNames.indexOf(w);
    if (idx < 0) throw new Error(`@reorderparam unknown parameter "${w}" in ${funcName} (has: ${oldNames.join(', ')})`);
    return idx;
  });
  if (new Set(perm).size !== perm.length) {
    throw new Error(`@reorderparam duplicate parameter in order list: ${wanted.join(', ')}`);
  }
  const isIdentityPerm = perm.every((v, i) => v === i);
  if (!isIdentityPerm) {
    for (const fn of decls) {
      if (bodyUsesArguments(fn)) throw new Error(`@reorderparam cannot safely reorder: ${funcName} reads \`arguments\``);
    }
    const ps = implReal;
    const restIdx = ps.findIndex((p) => p.dotDotDotToken);
    if (restIdx >= 0 && perm[perm.length - 1] !== restIdx) throw new Error(`@reorderparam cannot move the rest parameter of ${funcName}; it must stay last`);
    // Default initializers run in parameter order: reordering is only safe when at most one is non-literal and it reads no sibling.
    const sibNames = new Set(oldNames);
    const patternInits = (p) => {
      const out = [];
      if (p.initializer) out.push(p.initializer);
      (function w(n) {
        if (ts.isBindingElement(n) && n.initializer) out.push(n.initializer);
        if (ts.isComputedPropertyName(n)) out.push(n.expression);
        ts.forEachChild(n, w);
      })(p.name);
      return out;
    };
    const nonLit = ps.filter((p) => patternInits(p).some((e) => !isLiteralish(e)));
    if (nonLit.length > 1) throw new Error(`@reorderparam cannot safely reorder: ${funcName} has several non-literal default values whose evaluation order would change`);
    for (const p of nonLit) {
      let reads = false;
      for (const init of patternInits(p)) {
        (function w(n) { if (ts.isIdentifier(n) && sibNames.has(n.text)) reads = true; ts.forEachChild(n, w); })(init);
        if (hasEffect(init) || mayRunUserCode(init) && !isLiteralish(init)) reads = true;
      }
      if (reads) throw new Error(`@reorderparam cannot safely reorder: default value of ${p.name.getText(sf)} has side effects or reads another parameter`);
    }
  }

  const editsByFile = new Map();
  const addEdit = (rel, start, end, newText) => {
    if (!editsByFile.has(rel)) editsByFile.set(rel, []);
    editsByFile.get(rel).push({ start, end, newText });
  };

  for (const fn of decls) {
    const ps = realParams(fn);
    if (ps.length !== oldNames.length) continue;
    const paramTexts = ps.map((p) => filesMap[relFile].slice(p.getStart(sf), p.getEnd()));
    const reordered = perm.map((oldIdx) => paramTexts[oldIdx]).join(', ');
    addEdit(relFile, ps[0].getStart(sf), ps[ps.length - 1].getEnd(), reordered);
  }

  const rChecker = program.getTypeChecker();
  const refs = service.findReferences(vp, nameNode.getStart(sf)) || [];
  const seenCalls = new Set();
  const callsByFile = new Map(); // rel -> [{ s, e, sf, args: [{s,e}] }]
  for (const sym of refs) {
    for (const ref of sym.references) {
      if (ref.isDefinition) continue;
      const rRel = fromVPath(ref.fileName);
      if (!(rRel in filesMap)) continue;
      const rSf = program.getSourceFile(ref.fileName);
      const callNode = findEnclosingCall(rSf, ref.textSpan.start, isConstructor);
      if (!callNode) {
        // A reference that is not a call (callback / value use / alias assignment / bind) cannot be rewritten safely.
        if (classifyNonCallRef(rSf, ref.textSpan.start) !== 'decl') {
          throw new Error(`@reorderparam cannot safely reorder: ${funcName} is used as a value (not called) in ${rRel}`);
        }
        continue;
      }
      if (!callNode.arguments || callNode.arguments.length === 0) continue;
      const callKey = `${rRel}:${callNode.getStart(rSf)}`;
      if (seenCalls.has(callKey)) continue;
      seenCalls.add(callKey);

      const args = callNode.arguments;
      for (const a of args) {
        if (ts.isSpreadElement(a)) {
          throw new Error(`@reorderparam cannot safely reorder spread argument in ${rRel}`);
        }
      }
      if (!isIdentityPerm && args.length > 1) {
        // Only trivially order-independent arguments may move: literals, identifiers, `this`, function values.
        // Property reads may hit getters, so at most one non-trivial argument is allowed, and then the rest must be literals.
        const trivial = (a) => isLiteralish(a) || ts.isIdentifier(a) || a.kind === ts.SyntaxKind.ThisKeyword || ts.isArrowFunction(a) || ts.isFunctionExpression(a);
        const nontrivial = args.filter((a) => !trivial(a));
        // A single non-trivial arg (getter / call / coercion) may mutate a variable another argument reads, so everything else must be a literal.
        // Identifiers bound once (const / import / function / class) cannot be changed by a getter, so they may stay.
        const stableId = (a) => {
          if (!ts.isIdentifier(a)) return false;
          const sym = rChecker.getSymbolAtLocation(a);
          if (!sym) return false;
          let sym0 = sym;
          if (sym0.flags & ts.SymbolFlags.Alias) {
            // Imported binding is live: only stable when the original is const / function / class / enum.
            let target;
            try { target = rChecker.getAliasedSymbol(sym0); } catch { return false; }
            if (!target || !target.valueDeclaration) return false;
            const td = target.valueDeclaration;
            if (ts.isVariableDeclaration(td)) return !!(td.parent.flags & ts.NodeFlags.Const);
            return ts.isFunctionDeclaration(td) || ts.isClassDeclaration(td) || ts.isEnumDeclaration(td);
          }
          const d = sym.valueDeclaration;
          if (!d) return false;
          // Ambient / lib globals (`var name` from lib.dom, `declare var x`) can be mutated from anywhere (globalThis).
          if (d.getSourceFile().isDeclarationFile) return false;
          if ((d.flags & ts.NodeFlags.Ambient) || (ts.isVariableDeclaration(d) && d.parent.parent && ts.isVariableStatement(d.parent.parent) && d.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))) return false;
          if (ts.isVariableDeclaration(d) && (d.parent.flags & ts.NodeFlags.Const)) return true;
          if (ts.isParameter(d) || ts.isVariableDeclaration(d)) {
            // local let/var/param: stable only when nothing in this file ever assigns to that name
            const exported = ts.isVariableDeclaration(d) && d.parent.parent && ts.isVariableStatement(d.parent.parent) && d.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
            if (exported) return false;
            let written = false;
            (function w(n) {
              if (written) return;
              if (ts.isIdentifier(n) && n.text === a.text) {
                // any write position, including destructuring assignment targets and for-in/of heads
                let c = n;
                let p = n.parent;
                while (p && (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isParenthesizedExpression(p) || (ts.isPropertyAssignment(p) && p.initializer === c) || ts.isShorthandPropertyAssignment(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === c && false))) {
                  c = p;
                  p = p.parent;
                }
                if (p && ts.isBinaryExpression(p) && p.left === c && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) written = true;
                else if (p && (ts.isForInStatement(p) || ts.isForOfStatement(p)) && p.initializer === c) written = true;
              }
              if (written) return;
              if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) {
                let o = n.operand;
                while (ts.isParenthesizedExpression(o) || ts.isNonNullExpression(o) || ts.isAsExpression(o) || ts.isTypeAssertionExpression(o) || ts.isSatisfiesExpression(o)) o = o.expression;
                if (ts.isIdentifier(o) && o.text === a.text) written = true;
              }
              ts.forEachChild(n, w);
            })(rSf);
            return !written;
          }
          return ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d);
        };
        const ok = nontrivial.length === 0 || (nontrivial.length === 1 && args.every((a) => a === nontrivial[0] || isLiteralish(a) || stableId(a)));
        if (!ok) throw new Error(`@reorderparam cannot safely reorder arguments whose evaluation order may matter (calls, getters, side effects) in ${rRel}. Hoist them into variables first.`);
      }
      if (!callsByFile.has(rRel)) callsByFile.set(rRel, []);
      callsByFile.get(rRel).push({
        s: args[0].getStart(rSf),
        e: args[args.length - 1].getEnd(),
        args: args.map((a) => ({ s: a.getStart(rSf), e: a.getEnd() })),
      });
    }
  }
  // Compose nested calls: inner rewrites are folded into the outer argument text (no overlapping edits).
  for (const [rRel, calls] of callsByFile) {
    const src = filesMap[rRel];
    const renderSpan = (start, end, self = null) => {
      const inner = calls.filter((c) => c !== self && c.s >= start && c.e <= end);
      const top = inner
        .filter((c) => !inner.some((o) => o !== c && o.s <= c.s && o.e >= c.e && (o.s !== c.s || o.e !== c.e)))
        .sort((x, y) => x.s - y.s);
      let out = '';
      let pos = start;
      for (const c of top) {
        out += src.slice(pos, c.s) + renderCall(c);
        pos = c.e;
      }
      return out + src.slice(pos, end);
    };
    const renderCall = (c) => {
      const argTexts = c.args.map((a) => renderSpan(a.s, a.e, c));
      const newArgs = perm.map((oldIdx) => (oldIdx < argTexts.length ? argTexts[oldIdx] : undefined));
      while (newArgs.length > 0 && newArgs[newArgs.length - 1] === undefined) newArgs.pop();
      // Extra arguments (they feed a trailing rest parameter) keep their position after the permuted ones.
      const extra = argTexts.slice(perm.length);
      if (extra.length) while (newArgs.length < perm.length) newArgs.push(undefined);
      return newArgs.map((v) => (v === undefined ? 'void 0' : v)).concat(extra).join(', ');
    };
    const top = calls.filter((c) => !calls.some((o) => o !== c && o.s <= c.s && o.e >= c.e && c.s !== o.s));
    // A call is nested if it lies strictly inside another call's argument span.
    for (const c of calls) {
      const nested = calls.some((o) => o !== c && o.s <= c.s && o.e >= c.e && (o.s < c.s || o.e > c.e));
      if (!nested) addEdit(rRel, c.s, c.e, renderCall(c));
    }
  }
  return applySpans(filesMap, editsByFile);
}

// Compute relative import specifier from `fromRel` to `toRel` preserving extension style ('.js', '.ts', or '')
function computeModuleSpecifier(fromRel, toRel, extStyle = '') {
  const fromDir = posix.dirname(fromRel.replace(/\\/g, '/'));
  let rel = posix.relative(fromDir, toRel.replace(/\\/g, '/'));
  if (!rel.startsWith('.')) rel = './' + rel;
  const noExt = rel.replace(/\.(ts|tsx|mts|cts)$/, '');
  if (extStyle === '.js') return noExt + '.js';
  if (extStyle === '.ts') return rel;
  return noExt;
}

function detectImportExtStyle(filesMap, preferredFile) {
  const scan = [filesMap[preferredFile], ...Object.values(filesMap)].filter(Boolean);
  let jsCount = 0;
  let tsCount = 0;
  let bareCount = 0;
  for (const src of scan) {
    const sf = ts.createSourceFile('probe.ts', src, ts.ScriptTarget.ESNext, false);
    for (const st of sf.statements) {
      if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        if (!spec.startsWith('.')) continue;
        if (spec.endsWith('.js') || spec.endsWith('.mjs')) jsCount++;
        else if (spec.endsWith('.ts') || spec.endsWith('.tsx')) tsCount++;
        else bareCount++;
      }
    }
    if (jsCount + tsCount + bareCount >= 3) break;
  }
  if (jsCount > bareCount && jsCount >= tsCount) return '.js';
  if (tsCount > bareCount && tsCount > jsCount) return '.ts';
  return '';
}

function collectDeclaredTopLevelNames(sf) {
  const names = new Map(); // name -> statement
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) {
      names.set(st.name.text, st);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) names.set(d.name.text, st);
      }
    }
  }
  return names;
}

function collectReferencedIdentifiers(nodes, sf) {
  const refs = new Set();
  function walk(node) {
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      // Ignore property accesses right-hand side (`obj.prop`) and property assignment names (`{ key: val }`)
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (parent && ts.isPropertyAssignment(parent) && parent.name === node) return;
      if (parent && ts.isPropertySignature(parent) && parent.name === node) return;
      if (parent && ts.isMethodDeclaration(parent) && parent.name === node) return;
      if (parent && ts.isParameter(parent) && parent.name === node) return;
      refs.add(node.text);
    }
    ts.forEachChild(node, walk);
  }
  for (const n of nodes) walk(n);
  return refs;
}

function bindingNamesOf(nameNode, out) {
  if (!nameNode) return out;
  if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
  else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) if (ts.isBindingElement(el)) bindingNamesOf(el.name, out);
  }
  return out;
}

// Names that appear in `nodes` as references NOT bound by a declaration inside the same code (scope-aware).
function collectFreeIdentifierNames(nodes) {
  const free = new Set();
  const declCache = new Map();
  const isFnLike = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
  const addStmtDecls = (stmts, out, lexicalOnly) => {
    for (const st of stmts) {
      if (ts.isVariableStatement(st)) {
        const isVar = !(st.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const));
        if (isVar === !lexicalOnly || !isVar) for (const d of st.declarationList.declarations) bindingNamesOf(d.name, out);
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) out.add(st.name.text);
    }
  };
  const hoistVars = (node, out) => {
    const v = (n) => {
      if (isFnLike(n) || ts.isClassLike(n)) return;
      if (ts.isVariableDeclarationList(n) && !(n.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))) for (const d of n.declarations) bindingNamesOf(d.name, out);
      ts.forEachChild(n, v);
    };
    ts.forEachChild(node, v);
  };
  const declared = (scope) => {
    if (declCache.has(scope)) return declCache.get(scope);
    const out = new Set();
    if (isFnLike(scope)) {
      for (const p of scope.parameters) bindingNamesOf(p.name, out);
      if (ts.isFunctionExpression(scope) && scope.name) out.add(scope.name.text);
      out.add('arguments');
      if (scope.body) {
        hoistVars(scope.body, out);
        if (ts.isBlock(scope.body)) addStmtDecls(scope.body.statements, out, true);
      }
    } else if (ts.isBlock(scope)) addStmtDecls(scope.statements, out, true);
    else if (ts.isCaseBlock(scope)) for (const c of scope.clauses) addStmtDecls(c.statements, out, true);
    else if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
      const init = scope.initializer;
      if (init && ts.isVariableDeclarationList(init)) for (const d of init.declarations) bindingNamesOf(d.name, out);
    } else if (ts.isCatchClause(scope)) bindingNamesOf(scope.variableDeclaration?.name, out);
    else if (ts.isClassLike(scope) && scope.name) out.add(scope.name.text);
    else if (ts.isTypeAliasDeclaration(scope) || ts.isInterfaceDeclaration(scope) || isFnLike(scope)) { /* type params below */ }
    if (scope.typeParameters) for (const tp of scope.typeParameters) out.add(tp.name.text);
    declCache.set(scope, out);
    return out;
  };
  const isDeclName = (n) => {
    const p = n.parent;
    if (!p) return false;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
    if (ts.isQualifiedName(p) && p.right === n) return true;
    if (ts.isBindingElement(p) && p.propertyName === n) return true;
    if (p.name === n && (ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isEnumDeclaration(p) || ts.isEnumMember(p) || ts.isPropertyAssignment(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isTypeParameterDeclaration(p))) return true;
    return false;
  };
  const visit = (n) => {
    if (ts.isIdentifier(n) && !isDeclName(n)) {
      let bound = false;
      for (let a = n.parent; a && !bound; a = a.parent) {
        if (isFnLike(a) || ts.isBlock(a) || ts.isCaseBlock(a) || ts.isForStatement(a) || ts.isForInStatement(a) || ts.isForOfStatement(a) || ts.isCatchClause(a) || ts.isClassLike(a) || ts.isTypeAliasDeclaration(a) || ts.isInterfaceDeclaration(a)) {
          if (declared(a).has(n.text)) bound = true;
        }
      }
      if (!bound) free.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  for (const n of nodes) visit(n);
  return free;
}

// Offset where new imports may be inserted: after BOM, shebang line and the directive prologue ('use client', 'use strict', ...).
function headerInsertOffset(text) {
  let off = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (text.startsWith('#!', off)) {
    const nl = text.indexOf('\n', off);
    if (nl === -1) return text.length;
    off = nl + 1;
  }
  try {
    const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.ESNext, true);
    let last = -1;
    for (const st of sf.statements) {
      if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) last = st.getEnd();
      else break;
    }
    if (last >= 0) {
      let e = last;
      if (text[e] === '\r') e++;
      if (text[e] === '\n') e++;
      else if (e === text.length) return -e; // no trailing newline
      off = Math.max(off, e);
    }
  } catch {
    // keep off
  }
  return off;
}

function prependAfterShebang(text, header) {
  if (!header) return text;
  let off = headerInsertOffset(text);
  if (off < 0) return text + '\n' + header;
  if (off > 0 && off === text.length && !text.endsWith('\n')) return text + '\n' + header;
  return text.slice(0, off) + header + text.slice(off);
}

// v0.5.22: does this expression/node evaluate anything with observable effects at load time (calls, new, tagged templates,
// assignments, ++/--, delete, await, dynamic import)? Function/class bodies are skipped (not executed at declaration) except where noted.
function nodeHasLoadEffect(root) {
  let eff = false;
  (function w(n) {
    if (eff) return;
    if (ts.isFunctionLike(n)) return;
    if (ts.isClassLike(n)) { if (classHasLoadEffect(n)) eff = true; return; }
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n) || ts.isDeleteExpression(n) || ts.isAwaitExpression(n)) { eff = true; return; }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) { eff = true; return; }
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) { eff = true; return; }
    ts.forEachChild(n, w);
  })(root);
  return eff;
}
// class declarations run static blocks / static field initializers / decorators / computed keys at definition time.
function classHasLoadEffect(c) {
  if (ts.canHaveDecorators(c) && (ts.getDecorators(c) || []).length) return true;
  if (c.heritageClauses && c.heritageClauses.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword && h.types.some((t) => nodeHasLoadEffect(t.expression)))) return true;
  for (const m of c.members) {
    if (ts.isClassStaticBlockDeclaration(m)) return true;
    if (ts.canHaveDecorators(m) && (ts.getDecorators(m) || []).length) return true;
    if (m.name && ts.isComputedPropertyName(m.name) && nodeHasLoadEffect(m.name.expression)) return true;
    if (ts.isPropertyDeclaration(m) && m.initializer && (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) && nodeHasLoadEffect(m.initializer)) return true;
  }
  return false;
}
// v0.5.20/0.5.22: does this top-level statement do work at module load (init code), beyond pure declarations?
function stmtHasTopLevelSideEffect(st) {
  if (st.kind === ts.SyntaxKind.EmptyStatement || ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isFunctionDeclaration(st)) return false;
  if (ts.isClassDeclaration(st)) return classHasLoadEffect(st);
  if (ts.isExportAssignment(st)) return nodeHasLoadEffect(st.expression);
  if (ts.isEnumDeclaration(st)) return st.members.some((m) => m.initializer && nodeHasLoadEffect(m.initializer));
  if (ts.isModuleDeclaration(st)) {
    if (st.modifiers && st.modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return false;
    const body = st.body;
    if (!body) return false;
    if (ts.isModuleBlock(body)) return body.statements.some(stmtHasTopLevelSideEffect);
    return stmtHasTopLevelSideEffect(body);
  }
  if (ts.isVariableStatement(st)) {
    if (st.modifiers && st.modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return false;
    return nodeHasLoadEffect(st.declarationList);
  }
  return true;
}

export function opMoveSymbol(filesMap, fromRel, symbolName, toRel, extraOpts = {}) {
  const normRel = (r) => {
    const n = posix.normalize(String(r).replace(/\\/g, '/'));
    return n.startsWith('./') ? n.slice(2) : n;
  };
  fromRel = normRel(fromRel);
  toRel = normRel(toRel);
  if (!filesMap[fromRel]) throw new Error(`Unknown source file: ${fromRel}`);
  if (fromRel === toRel) throw new Error(`@move source and destination are identical: ${fromRel}`);
  if (!/\.(?:[cm]?ts|tsx)$/i.test(toRel) || /\.d\.[cm]?ts$/i.test(toRel)) {
    throw new Error(`@move destination "${toRel}" must be a TypeScript source file (.ts/.tsx/.mts/.cts, not .d.ts).`);
  }
  if (toRel.split('/').some((seg) => { const l = seg.toLowerCase().replace(/[. ]+$/, ''); return seg === '..' || l === '.git' || l === '.tsop' || l === 'node_modules'; })) {
    throw new Error(`@move destination "${toRel}" is inside a protected/internal directory (.git, .tsop, node_modules) or escapes the project.`);
  }
  // V8-20: absolute destinations (`/x.ts`, `C:/x.ts`, `\\x.ts`) would escape the project root.
  if (/^[\\/]/.test(toRel) || /^[A-Za-z]:/.test(toRel) || isAbsolute(toRel)) {
    throw new Error(`@move destination "${toRel}" is an absolute path; use a project-relative path.`);
  }
  // V8-19: a dynamic import()/require() of the source module reads the moved symbol off the module object at runtime;
  // static analysis cannot rewrite that, so refuse instead of breaking it silently.
  {
    const vfsAll = new Set(Object.keys(filesMap).map(toVPath));
    const fromV = toVPath(fromRel);
    for (const [k, src] of Object.entries(filesMap)) {
      if (typeof src !== 'string' || !/\b(?:import|require)\s*\(/.test(src) || !/\.[cm]?[jt]sx?$/i.test(k)) continue;
      const dsf = ts.createSourceFile(k, src, ts.ScriptTarget.ESNext, true);
      let bad = false;
      (function walk(n) {
        if (bad) return;
        if (ts.isCallExpression(n) && n.arguments.length >= 1 && ts.isStringLiteralLike(n.arguments[0]) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
          const r = resolveAnySpecVPath(toVPath(k), n.arguments[0].text, vfsAll, extraOpts || {});
          if (r === fromV) bad = true;
        }
        ts.forEachChild(n, walk);
      })(dsf);
      if (bad) throw new Error(`@move cannot safely move ${symbolName}: ${k} loads ${fromRel} through a dynamic import()/require(), so its consumers of ${symbolName} cannot be rewritten. Move it by hand or convert to a static import first.`);
    }
  }
  for (const k of Object.keys(filesMap)) {
    if (k !== toRel && k.toLowerCase() === toRel.toLowerCase()) {
      throw new Error(`@move destination "${toRel}" collides with existing file "${k}" differing only by letter case (silent overwrite on case-insensitive filesystems).`);
    }
  }
  const fromSrc = filesMap[fromRel];
  const fromSf = ts.createSourceFile(fromRel, fromSrc, ts.ScriptTarget.ESNext, true);

  // 1. Find all top-level statements belonging to `symbolName` in fromRel
  const movedStmts = [];
  let isTypeOnlyMoved = false;
  for (const st of fromSf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === symbolName) {
      movedStmts.push(st);
    } else if (ts.isClassDeclaration(st) && st.name?.text === symbolName) {
      movedStmts.push(st);
    } else if (ts.isInterfaceDeclaration(st) && st.name.text === symbolName) {
      movedStmts.push(st);
    } else if (ts.isTypeAliasDeclaration(st) && st.name.text === symbolName) {
      movedStmts.push(st);
    } else if (ts.isEnumDeclaration(st) && st.name.text === symbolName) {
      movedStmts.push(st);
    } else if (ts.isVariableStatement(st)) {
      const hasMatch = st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === symbolName);
      if (hasMatch) {
        if (st.declarationList.declarations.length > 1) {
          throw new Error(`@move cannot split multi-declarator statement containing ${symbolName}`);
        }
        movedStmts.push(st);
      }
    }
  }
  if (!movedStmts.length) throw new Error(`Symbol not found for @move: ${symbolName} in ${fromRel}`);
  isTypeOnlyMoved = movedStmts.every((st) => ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st));
  for (const st of movedStmts) {
    if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      throw new Error(`@move cannot safely move ${symbolName}: it is a default export of ${fromRel} (importers use default-import syntax). Convert it to a named export first.`);
    }
  }
  // Names declared inside the moved code itself (params, locals, nested functions) are not free references.
  const movedLocalNames = new Set();
  const collectLocals = (n) => {
    if ((ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) movedLocalNames.add(n.name.text);
    else if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassExpression(n)) && n.name && !movedStmts.includes(n)) movedLocalNames.add(n.name.text);
    else if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) movedLocalNames.add(n.variableDeclaration.name.text);
    ts.forEachChild(n, collectLocals);
  };
  for (const st of movedStmts) ts.forEachChild(st, collectLocals);

  const extStyle = detectImportExtStyle(filesMap, fromRel);
  const vfsLookup = new Set(Object.keys(filesMap).map(toVPath));
  vfsLookup.add(toVPath(toRel));

  // v0.5.20: code that depends on its own module location changes meaning when the directory changes.
  if (posix.dirname(fromRel) !== posix.dirname(toRel)) {
    let locDep = null;
    const walkLoc = (n) => {
      if (locDep) return;
      if (ts.isIdentifier(n) && (n.text === '__dirname' || n.text === '__filename') && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) locDep = n.text;
      else if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) locDep = 'import.meta';
      else if (ts.isCallExpression(n) && ((ts.isIdentifier(n.expression) && n.expression.text === 'require') || n.expression.kind === ts.SyntaxKind.ImportKeyword)
        && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && n.arguments[0].text.startsWith('.')) locDep = 'relative require/import()';
      else if (ts.isStringLiteralLike(n) && /^\.\.?\//.test(n.text) && n.parent && ts.isCallExpression(n.parent) && ts.isPropertyAccessExpression(n.parent.expression) && /^(?:readFile|readFileSync|resolve|join|existsSync|createReadStream)$/.test(n.parent.expression.name.text)) locDep = `relative path "${n.text}"`;
      ts.forEachChild(n, walkLoc);
    };
    for (const st of movedStmts) walkLoc(st);
    if (locDep) throw new Error(`@move cannot safely move ${symbolName} from ${fromRel} to ${toRel}: it depends on its module location (${locDep}) and the directory changes, which would silently change runtime behavior. Keep it in the same directory or rewrite the path first.`);
  }

  // 2. Analyze dependencies used by movedStmts
  const movedRefs = collectReferencedIdentifiers(movedStmts, fromSf);
  movedRefs.delete(symbolName);
  const movedFreeNames = collectFreeIdentifierNames(movedStmts);
  // Only free (non-shadowed) references need imports/exports; a local `secret` inside the moved code is not the module-level one.
  for (const r of [...movedRefs]) if (!movedFreeNames.has(r)) movedRefs.delete(r);

  // Map imported names in fromRel -> { spec, isTypeOnly, kind: 'named'|'default'|'ns', importedName, localName }
  const fromImports = new Map();
  for (const st of fromSf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const isDeclTypeOnly = !!st.importClause.isTypeOnly;
    if (st.importClause.name) {
      fromImports.set(st.importClause.name.text, {
        spec,
        isTypeOnly: isDeclTypeOnly,
        kind: 'default',
        localName: st.importClause.name.text,
      });
    }
    if (st.importClause.namedBindings) {
      if (ts.isNamespaceImport(st.importClause.namedBindings)) {
        const local = st.importClause.namedBindings.name.text;
        fromImports.set(local, { spec, isTypeOnly: isDeclTypeOnly, kind: 'ns', localName: local });
      } else if (ts.isNamedImports(st.importClause.namedBindings)) {
        for (const el of st.importClause.namedBindings.elements) {
          fromImports.set(el.name.text, {
            spec,
            isTypeOnly: isDeclTypeOnly || !!el.isTypeOnly,
            kind: 'named',
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
            localName: el.name.text,
          });
        }
      }
    }
  }

  const importedFromDest = new Set();
  const fromDecls = collectDeclaredTopLevelNames(fromSf);
  const toImportLines = [];
  const helpersToExportInFrom = new Set();

  // Group transferred imports by rewritten module specifier
  const transferredNamed = new Map(); // spec -> [{ text, isTypeOnly }]
  const transferredOther = [];

  for (const refName of movedRefs) {
    if (fromImports.has(refName)) {
      const imp = fromImports.get(refName);
      let newSpec = imp.spec;
      if (!imp.spec.startsWith('.')) {
        const aliasVp = resolveAnySpecVPath(toVPath(fromRel), imp.spec, vfsLookup, extraOpts);
        if (aliasVp && fromVPath(aliasVp) === toRel) {
          if (imp.kind === 'named' && imp.importedName === imp.localName) { importedFromDest.add(imp.localName); continue; } // already lives in destination file (via path alias)
          throw new Error(`@move cannot safely move ${symbolName}: it uses "${imp.localName}", an aliased/default/namespace import of the destination file ${toRel}. Rewrite it as a plain named import first.`);
        }
      }
      if (imp.spec.startsWith('.')) {
        const resolvedVp = resolveRelativeVPath(toVPath(fromRel), imp.spec, (c) => vfsLookup.has(c));
        if (resolvedVp) {
          const targetRel = fromVPath(resolvedVp);
          if (targetRel === toRel) {
            if (imp.kind === 'named' && imp.importedName === imp.localName) { importedFromDest.add(imp.localName); continue; } // already lives in destination file!
            throw new Error(`@move cannot safely move ${symbolName}: it uses "${imp.localName}", an aliased/default/namespace import of the destination file ${toRel}. Rewrite it as a plain named import first.`);
          }
          newSpec = computeModuleSpecifier(toRel, targetRel, extStyle);
        }
      }
      if (imp.kind === 'default') {
        transferredOther.push(`import ${imp.isTypeOnly ? 'type ' : ''}${imp.localName} from '${newSpec}';`);
      } else if (imp.kind === 'ns') {
        transferredOther.push(`import ${imp.isTypeOnly ? 'type ' : ''}* as ${imp.localName} from '${newSpec}';`);
      } else {
        if (!transferredNamed.has(newSpec)) transferredNamed.set(newSpec, []);
        const specText =
          imp.importedName !== imp.localName ? `${imp.importedName} as ${imp.localName}` : imp.localName;
        transferredNamed.get(newSpec).push({ text: specText, isTypeOnly: imp.isTypeOnly });
      }
    } else if (fromDecls.has(refName)) {
      helpersToExportInFrom.add(refName);
      const backSpec = computeModuleSpecifier(toRel, fromRel, extStyle);
      const declStmt = fromDecls.get(refName);
      const isHelperType = ts.isInterfaceDeclaration(declStmt) || ts.isTypeAliasDeclaration(declStmt);
      if (!transferredNamed.has(backSpec)) transferredNamed.set(backSpec, []);
      transferredNamed.get(backSpec).push({ text: refName, isTypeOnly: isHelperType });
    }
  }

  for (const line of transferredOther) toImportLines.push(line);
  for (const [spec, entries] of transferredNamed.entries()) {
    const allType = entries.every((e) => e.isTypeOnly);
    const items = entries.map((e) => (!allType && e.isTypeOnly ? `type ${e.text}` : e.text));
    toImportLines.push(`import ${allType ? 'type ' : ''}{ ${items.join(', ')} } from '${spec}';`);
  }

  // 3. Build moved code (ensuring `export`)
  const movedCodeParts = movedStmts.map((st) => {
    let chunk = fromSrc.slice(st.getStart(fromSf), st.getEnd());
    const hasExport = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!hasExport) chunk = `export ${chunk}`;
    return chunk;
  });
  const movedCode = movedCodeParts.join('\n\n');

  // 4. Update `fromRel`: remove movedStmts, export any helper referenced by toRel, and import symbolName if still used in fromRel
  const remainingStmts = fromSf.statements.filter((st) => !movedStmts.includes(st));
  const remainingRefs = collectReferencedIdentifiers(remainingStmts, fromSf);
  // v0.5.20: a local that merely shadows the moved name (`const x` inside another function) is not a use.
  const fromStillUsesMoved = remainingRefs.has(symbolName) && collectFreeIdentifierNames(remainingStmts).has(symbolName);
  // v0.5.20: top-level side effects in the origin (init code) must keep running for consumers that only imported the moved symbol.
  const fromHasSideEffects = remainingStmts.some(stmtHasTopLevelSideEffect);

  const editsByFile = new Map();
  const addEdit = (rel, start, end, newText) => {
    if (!editsByFile.has(rel)) editsByFile.set(rel, []);
    if (start === 0 && end === 0 && typeof filesMap[rel] === 'string') {
      // keep BOM, shebang and directive prologue ('use client') as the very first lines
      const off = headerInsertOffset(filesMap[rel]);
      if (off < 0) {
        start = end = filesMap[rel].length;
        newText = '\n' + newText;
      } else if (off > 0) {
        start = end = off;
        if (off === filesMap[rel].length && !filesMap[rel].endsWith('\n')) newText = '\n' + newText;
      }
    }
    editsByFile.get(rel).push({ start, end, newText });
  };

  for (const st of movedStmts) {
    let start = st.getStart(fromSf);
    let end = st.getEnd();
    while (end < fromSrc.length && (fromSrc[end] === '\n' || fromSrc[end] === '\r')) end++;
    addEdit(fromRel, start, end, '');
  }

  // A sole named dependency can become unused after extraction. Preserve runtime initialization.
  for (const st of fromSf.statements) {
    if (!ts.isImportDeclaration(st) || st.attributes) continue;
    const ic = st.importClause, nb = ic?.namedBindings;
    if (!nb || ic.name || !ts.isNamedImports(nb) || nb.elements.length !== 1) continue;
    const el = nb.elements[0], name = el.name.text;
    if (!movedRefs.has(name) || /\/[*\/]/.test(st.getText(fromSf))) continue;
    if (fromSf.statements.some(other => other !== st && !movedStmts.includes(other) && other.getFullText(fromSf).includes(name))) continue;
    const bare = ic.isTypeOnly || el.isTypeOnly ? '' : "import " + st.moduleSpecifier.getText(fromSf) + (st.getText(fromSf).endsWith(';') ? ';' : '');
    addEdit(fromRel, st.getStart(fromSf), st.getEnd(), bare);
  }

  for (const helperName of helpersToExportInFrom) {
    const st0 = fromDecls.get(helperName);
    const group = ts.isFunctionDeclaration(st0) ? fromSf.statements.filter((o) => ts.isFunctionDeclaration(o) && o.name?.text === helperName) : [st0];
    for (const st of group) {
      const hasExport = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!hasExport) {
        addEdit(fromRel, st.getStart(fromSf), st.getStart(fromSf), 'export ');
      }
    }
  }

  if (fromStillUsesMoved) {
    const toSpecFromOrigin = computeModuleSpecifier(fromRel, toRel, extStyle);
    const importLine = `import ${isTypeOnlyMoved ? 'type ' : ''}{ ${symbolName} } from '${toSpecFromOrigin}';\n`;
    addEdit(fromRel, 0, 0, importLine);
  }

  // 5. Update `toRel` (existing or newly created)
  const existingTo = filesMap[toRel] || '';
  const toSf = existingTo ? ts.createSourceFile(toRel, existingTo, ts.ScriptTarget.ESNext, true) : null;
  const existingToDeclared = toSf ? collectDeclaredTopLevelNames(toSf) : new Map();
  if (existingToDeclared.has(symbolName)) {
    throw new Error(`@move conflict: ${toRel} already declares ${symbolName}`);
  }
  // v0.5.20: const/let/class/enum are not hoisted and the moved code is appended at the END of the destination, so any
  // load-time use of the symbol there (directly or through a helper called at load time) would hit the TDZ.
  if (toSf && movedStmts.some((st) => !ts.isFunctionDeclaration(st) && !ts.isInterfaceDeclaration(st) && !ts.isTypeAliasDeclaration(st))) {
    const tainted = new Set([symbolName]);
    const declName = (st) => (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name ? st.name.text
      : ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 && ts.isIdentifier(st.declarationList.declarations[0].name) ? st.declarationList.declarations[0].name.text : null;
    const mentions = (nodes, names) => {
      let hit = null;
      const w = (n, evalOnly) => {
        if (hit) return;
        if (evalOnly && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))) return;
        if (ts.isIdentifier(n) && names.has(n.text)) {
          const par = n.parent;
          const isDeclName = par && par.name === n && (ts.isVariableDeclaration(par) || ts.isFunctionDeclaration(par) || ts.isClassDeclaration(par));
          const isMember = par && ts.isPropertyAccessExpression(par) && par.name === n;
          if (!isDeclName && !isMember && !ts.isImportSpecifier(par) && !ts.isImportClause(par)) hit = n.text;
        }
        ts.forEachChild(n, (c) => w(c, evalOnly));
      };
      for (const nd of nodes) w(nd, false);
      return hit;
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const st of toSf.statements) {
        if (ts.isImportDeclaration(st)) continue;
        // v0.5.26: multi-declarator statements (`const a = 1, f = () => MOVED;`) taint each declarator by name.
        if (ts.isVariableStatement(st) && st.declarationList.declarations.length > 1) {
          for (const dc of st.declarationList.declarations) {
            if (!ts.isIdentifier(dc.name) || tainted.has(dc.name.text)) continue;
            if (mentions([dc], tainted)) { tainted.add(dc.name.text); changed = true; }
          }
          continue;
        }
        const nm = declName(st);
        if (!nm || tainted.has(nm)) continue;
        if (mentions([st], tainted)) { tainted.add(nm); changed = true; }
      }
    }
    let evalHit = null;
    for (const st of toSf.statements) {
      if (ts.isImportDeclaration(st) || ts.isFunctionDeclaration(st) || ts.isExportDeclaration(st)) continue;
      const w = (n) => {
        if (evalHit) return;
        if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return;
        if (ts.isIdentifier(n) && tainted.has(n.text)) {
          const par = n.parent;
          const isDeclName = par && par.name === n && (ts.isVariableDeclaration(par) || ts.isFunctionDeclaration(par) || ts.isClassDeclaration(par));
          if (!isDeclName && !(par && ts.isPropertyAccessExpression(par) && par.name === n)) evalHit = n.text;
        }
        ts.forEachChild(n, w);
      };
      w(st);
    }
    if (evalHit) throw new Error(`@move cannot safely move ${symbolName} into ${toRel}: ${toRel} uses "${evalHit}" while the module loads, and the moved declaration is appended at the end of the file (temporal dead zone / undefined at load time). Reorder ${toRel} or move it by hand.`);
  }

  // Filter out imports already present in toRel
  const boundInTo = new Set();
  const boundInfo = new Map(); // local name -> { vp, typeOnly }
  if (toSf) for (const st of toSf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const ic = st.importClause;
    const vpTo = ts.isStringLiteral(st.moduleSpecifier)
      ? (st.moduleSpecifier.text.startsWith('.') ? resolveAnySpecVPath(toVPath(toRel), st.moduleSpecifier.text, vfsLookup, extraOpts) || st.moduleSpecifier.text : st.moduleSpecifier.text)
      : null;
    const note = (n, typeOnly, imp) => { boundInTo.add(n); boundInfo.set(n, { vp: vpTo, typeOnly: !!typeOnly, imp }); };
    if (ic.name) note(ic.name.text, ic.isTypeOnly, 'default');
    if (ic.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings)) note(ic.namedBindings.name.text, ic.isTypeOnly, '*');
      else for (const el of ic.namedBindings.elements) note(el.name.text, ic.isTypeOnly || el.isTypeOnly, (el.propertyName || el.name).text);
    }
  }
  for (const dn of existingToDeclared.keys()) {
    if (movedRefs.has(dn) && fromImports.has(dn) && !importedFromDest.has(dn)) {
      throw new Error(`@move conflict: ${toRel} already declares ${dn}, which the moved code imports from another module`);
    }
    if (movedRefs.has(dn) && movedFreeNames.has(dn) && !importedFromDest.has(dn)) {
      throw new Error(`@move conflict: ${toRel} already declares "${dn}", which the moved code references from ${fromRel} (global or helper). Moving would silently rebind it.`);
    }
  }
  for (const bn of boundInTo) {
    if (movedRefs.has(bn) && !fromImports.has(bn) && movedFreeNames.has(bn)) {
      throw new Error(`@move conflict: ${toRel} imports "${bn}", but the moved code uses a different "${bn}" (global or local helper of ${fromRel}). Moving would silently rebind it.`);
    }
  }
  // Circular-import guard: the destination would import helpers from the origin while the origin imports the moved symbol back.
  // If either side touches the other at module-evaluation time (outside any function body) the cycle crashes (TDZ / undefined).
  let cycleReach = fromStillUsesMoved;
  if (helpersToExportInFrom.size && !cycleReach) {
    // Indirect cycle: origin -> ... -> (importer of the moved symbol, now importing the destination) -> destination -> origin.
    const edges = new Map();
    for (const rel of Object.keys(filesMap)) {
      const targets = new Set();
      let specs = [];
      try { specs = ts.preProcessFile(filesMap[rel], true, true).importedFiles.map((f) => f.fileName); } catch { /* ignore */ }
      for (const spec of specs) {
        const vp = resolveAnySpecVPath(toVPath(rel), spec, vfsLookup, extraOpts);
        if (vp) targets.add(fromVPath(vp));
      }
      if (targets.has(fromRel)) targets.add(toRel);
      edges.set(rel, targets);
    }
    const seen = new Set([fromRel]);
    const queue = [fromRel];
    while (queue.length && !cycleReach) {
      const cur = queue.shift();
      for (const nx of edges.get(cur) || []) {
        if (nx === toRel) { cycleReach = true; break; }
        if (!seen.has(nx)) { seen.add(nx); queue.push(nx); }
      }
    }
  }
  const fromVpForCycle = toVPath(fromRel);
  const destFromNames = new Set([...boundInfo.entries()].filter(([, v]) => v.vp === fromVpForCycle).map(([k]) => k));
  if ((helpersToExportInFrom.size && cycleReach) || (destFromNames.size && fromStillUsesMoved)) {
    const evalTimeRefs = (nodes, names) => {
      const hit = new Set();
      const visit = (n) => {
        if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return;
        if (ts.isIdentifier(n) && names.has(n.text)) {
          const par = n.parent;
          // Binding a deferred function does not execute its body. Calls still count.
          if (par && ts.isVariableDeclaration(par) && par.name === n && par.initializer &&
              (ts.isArrowFunction(par.initializer) || ts.isFunctionExpression(par.initializer))) return;
          if (!(par && ts.isPropertyAccessExpression(par) && par.name === n)) hit.add(n.text);
        }
        ts.forEachChild(n, visit);
      };
      for (const nd of nodes) visit(nd);
      return hit;
    };
    // Transitive taint: top-level functions/arrow consts in the origin that (indirectly) use the moved symbol.
    const taintedNames = new Set([symbolName]);
    const declNameOf = (st) => ts.isFunctionDeclaration(st) && st.name ? st.name.text
      : ts.isClassDeclaration(st) && st.name ? st.name.text
      : ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 && ts.isIdentifier(st.declarationList.declarations[0].name) ? st.declarationList.declarations[0].name.text : null;
    for (let changed = true; changed;) {
      changed = false;
      for (const st of remainingStmts) {
        const nm = declNameOf(st);
        if (!nm || taintedNames.has(nm)) continue;
        const refs = collectReferencedIdentifiers([st], fromSf);
        if ([...taintedNames].some((t) => refs.has(t))) { taintedNames.add(nm); changed = true; }
      }
    }
    const originEval = evalTimeRefs(remainingStmts.filter((st) => !ts.isFunctionDeclaration(st)), taintedNames);
    const movedEval = evalTimeRefs(movedStmts.filter((st) => !ts.isFunctionDeclaration(st)), helpersToExportInFrom);
    const destEval = toSf && destFromNames.size ? evalTimeRefs(toSf.statements.filter((st) => !ts.isFunctionDeclaration(st) && !ts.isImportDeclaration(st)), destFromNames) : new Set();
    if (originEval.size || movedEval.size || destEval.size) {
      throw new Error(`@move cannot safely move ${symbolName}: it would create a circular import between ${fromRel} and ${toRel} that is evaluated at module load time (${[...originEval, ...movedEval, ...destEval].join(', ')}). Move the shared helpers first or break the cycle.`);
    }
  }
  const checkBoundConflict = (name, lineSpec, lineTypeOnly, lineImp) => {
    const info = boundInfo.get(name);
    if (!info) return;
    const lineVp = lineSpec.startsWith('.') ? resolveAnySpecVPath(toVPath(toRel), lineSpec, vfsLookup, extraOpts) || lineSpec : lineSpec;
    if (info.vp !== lineVp || (lineImp && info.imp && info.imp !== lineImp)) {
      throw new Error(`@move conflict: ${toRel} already imports "${name}" from a different module or under a different imported name than the moved code needs`);
    }
    if (info.typeOnly && !lineTypeOnly) {
      throw new Error(`@move conflict: ${toRel} imports "${name}" as type-only but the moved code needs it as a value`);
    }
  };
  const filteredToImports = [];
  for (const line of toImportLines) {
    if (existingTo.includes(line.trim())) continue;
    const lsf = ts.createSourceFile('x.ts', line, ts.ScriptTarget.ESNext, true);
    const ist = lsf.statements[0];
    const ic = ist && ts.isImportDeclaration(ist) ? ist.importClause : null;
    if (ic && ts.isStringLiteral(ist.moduleSpecifier)) {
      const q0 = ist.moduleSpecifier.text;
      if (ic.name) checkBoundConflict(ic.name.text, q0, ic.isTypeOnly, 'default');
      if (ic.namedBindings) {
        if (ts.isNamespaceImport(ic.namedBindings)) checkBoundConflict(ic.namedBindings.name.text, q0, ic.isTypeOnly, '*');
        else for (const el of ic.namedBindings.elements) checkBoundConflict(el.name.text, q0, ic.isTypeOnly || el.isTypeOnly, (el.propertyName || el.name).text);
      }
    }
    if (ic && ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
      const keep = ic.namedBindings.elements.filter((el) => !boundInTo.has(el.name.text));
      if (keep.length === 0) continue;
      if (keep.length < ic.namedBindings.elements.length) {
        const q = ist.moduleSpecifier.text;
        filteredToImports.push(`import ${ic.isTypeOnly ? 'type ' : ''}{ ${keep.map((el) => el.getText(lsf)).join(', ')} } from '${q}';`);
        continue;
      }
    } else if (ic) {
      const nm = ic.name ? ic.name.text : ic.namedBindings && ts.isNamespaceImport(ic.namedBindings) ? ic.namedBindings.name.text : null;
      if (nm && boundInTo.has(nm)) continue;
    }
    filteredToImports.push(line);
  }
  let nextToContent;
  if (!existingTo.trim()) {
    nextToContent = (filteredToImports.length ? filteredToImports.join('\n') + '\n\n' : '') + movedCode + '\n';
  } else {
    const header = filteredToImports.length ? filteredToImports.join('\n') + '\n' : '';
    const sep = existingTo.endsWith('\n\n') ? '' : existingTo.endsWith('\n') ? '\n' : '\n\n';
    nextToContent = prependAfterShebang(existingTo + sep + movedCode + '\n', header);
  }

  // 6. Rewrite imports & barrel re-exports in ALL other files in the repository
  const fromVp = toVPath(fromRel);
  for (const [rel, src] of Object.entries(filesMap)) {
    // Named bindings mention the symbol, namespace and wildcard clauses use *.
    // Escapes can hide identifiers, so always parse those files.
    if (rel === fromRel) continue;
    if (!src.includes('\\') && (!src.includes('from') ||
        (!src.includes(symbolName) && !src.includes('*')))) continue;
    const sf = rel === toRel && toSf ? toSf : ts.createSourceFile(rel, src, ts.ScriptTarget.ESNext, true);
    const newImportsForFile = [];

    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        const resolved = resolveAnySpecVPath(toVPath(rel), spec, vfsLookup, extraOpts);
        if (resolved !== fromVp) continue;

        const nb = st.importClause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          // `import * as A from './from'`: A.<symbol> / "<symbol>" in A / spread / passing A around would silently change after the move.
          const local = nb.name.text;
          let unsafe = false;
          const scan = (n) => {
            if (unsafe) return;
            if (n === nb.name) return;
            if (ts.isIdentifier(n) && n.text === local) {
              const par = n.parent;
              const okUse =
                (par && ts.isPropertyAccessExpression(par) && par.expression === n && par.name.text !== symbolName) ||
                (par && ts.isQualifiedName(par) && par.left === n && par.right.text !== symbolName) ||
                (par && ts.isElementAccessExpression(par) && par.expression === n && ts.isStringLiteralLike(par.argumentExpression) && par.argumentExpression.text !== symbolName) ||
                (par && ts.isTypeQueryNode(par) && false);
              if (!okUse) unsafe = true;
            }
            ts.forEachChild(n, scan);
          };
          for (const other of sf.statements) if (other !== st) scan(other);
          if (unsafe) {
            throw new Error(`@move cannot safely move ${symbolName}: ${rel} namespace-imports ${fromRel} (\`import * as ${local}\`) and uses it in a way that may observe ${symbolName}. Rewrite those uses as named imports first.`);
          }
          continue;
        }
        if (!nb || !ts.isNamedImports(nb)) continue;
        const matched = [];
        const kept = [];
        for (const el of nb.elements) {
          const origName = el.propertyName ? el.propertyName.text : el.name.text;
          if (origName === symbolName) matched.push(el);
          else kept.push(el);
        }
        if (!matched.length) continue;
        if (rel === toRel && matched.some((el) => el.propertyName && el.propertyName.text !== el.name.text)) {
          throw new Error(`@move cannot safely move ${symbolName}: ${toRel} imports it under an alias ("${matched[0].name.text}"). Rewrite it as a plain named import first.`);
        }

        const isWholeType = !!st.importClause.isTypeOnly;
        const localExt = spec.endsWith('.js') ? '.js' : spec.endsWith('.ts') ? '.ts' : extStyle;

        if (rel !== toRel) {
          const newSpec = computeModuleSpecifier(rel, toRel, localExt);
          if (!kept.length && !st.importClause.name && (!fromHasSideEffects || isWholeType)) {
            const start = st.moduleSpecifier.getStart(sf);
            const literal = src[start] === "'" && !newSpec.includes("'") ? "'" + newSpec + "'" : JSON.stringify(newSpec);
            addEdit(rel, start, st.moduleSpecifier.getEnd(), literal);
            continue;
          }
          for (const el of matched) {
            const isElType = isWholeType || !!el.isTypeOnly;
            const aliasPart = el.propertyName ? `${el.propertyName.text} as ${el.name.text}` : el.name.text;
            newImportsForFile.push(`import ${isElType ? 'type ' : ''}{ ${aliasPart} } from '${newSpec}';`);
          }
        }

        if (kept.length === 0 && !st.importClause.name) {
          let end = st.getEnd();
          if (src[end] === '\n') end++;
          // Keep the module load (and its init side effects) when the origin does work at import time.
          addEdit(rel, st.getStart(sf), end, fromHasSideEffects ? `import '${spec}';\n` : '');
        } else if (kept.length === 0 && st.importClause.name) {
          // Keep default import only: `import Def from '...'`
          addEdit(rel, st.getStart(sf), st.getEnd(), `import ${isWholeType ? 'type ' : ''}${st.importClause.name.text} from '${spec}';`);
        } else {
          const keptText = kept.map((el) => src.slice(el.getStart(sf), el.getEnd())).join(', ');
          addEdit(rel, nb.getStart(sf), nb.getEnd(), `{ ${keptText} }`);
        }
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        const resolved = resolveAnySpecVPath(toVPath(rel), spec, vfsLookup, extraOpts);
        if (resolved !== fromVp) continue;
        const localExt = spec.endsWith('.js') ? '.js' : spec.endsWith('.ts') ? '.ts' : extStyle;
        const newSpec = computeModuleSpecifier(rel, toRel, localExt);

        if (st.exportClause && ts.isNamespaceExport(st.exportClause)) {
          throw new Error(`@move cannot safely move ${symbolName}: ${rel} re-exports ${fromRel} as a namespace (\`export * as ${st.exportClause.name.text}\`), so the moved symbol would silently disappear from that namespace.`);
        }
        if (!st.exportClause) {
          // `export * from './fromFile'` barrel! Add explicit re-export from toRel so public API doesn't break
          const alreadyExposed = sf.statements.some((o) => {
            if (!ts.isExportDeclaration(o) || !o.moduleSpecifier || !ts.isStringLiteral(o.moduleSpecifier)) return false;
            if (resolveAnySpecVPath(toVPath(rel), o.moduleSpecifier.text, vfsLookup, extraOpts) !== toVPath(toRel)) return false;
            if (!o.exportClause) return true;
            return ts.isNamedExports(o.exportClause) && o.exportClause.elements.some((el) => (el.propertyName ? el.propertyName.text : el.name.text) === symbolName && el.name.text === symbolName);
          });
          if (!alreadyExposed && rel !== toRel) {
            const expKind = isTypeOnlyMoved ? 'export type' : 'export';
            addEdit(rel, st.getEnd(), st.getEnd(), `\n${expKind} { ${symbolName} } from '${newSpec}';`);
          }
        } else if (ts.isNamedExports(st.exportClause)) {
          const matched = [];
          const kept = [];
          for (const el of st.exportClause.elements) {
            const origName = el.propertyName ? el.propertyName.text : el.name.text;
            if (origName === symbolName) matched.push(el);
            else kept.push(el);
          }
          if (!matched.length) continue;
          const isWholeType = !!st.isTypeOnly;
          const mText = matched.map((el) => src.slice(el.getStart(sf), el.getEnd())).join(', ');
          const reexportLine = `export ${isWholeType ? 'type ' : ''}{ ${mText} } from '${newSpec}';`;
          if (kept.length === 0) {
            addEdit(rel, st.getStart(sf), st.getEnd(), reexportLine);
          } else {
            const kText = kept.map((el) => src.slice(el.getStart(sf), el.getEnd())).join(', ');
            addEdit(rel, st.exportClause.getStart(sf), st.exportClause.getEnd(), `{ ${kText} }`);
            addEdit(rel, st.getEnd(), st.getEnd(), `\n${reexportLine}`);
          }
        }
      }
    }

    if (newImportsForFile.length > 0) {
      addEdit(rel, 0, 0, newImportsForFile.join('\n') + '\n');
    }
  }

  let updated = applySpans(filesMap, editsByFile);
  // Apply toRel updates on top if toRel already existed and had imports rewritten
  if (toRel in filesMap && editsByFile.has(toRel)) {
    const rewrittenTo = updated[toRel];
    const header = filteredToImports.filter((l) => !rewrittenTo.includes(l.trim())).join('\n');
    const sep = rewrittenTo.endsWith('\n\n') ? '' : rewrittenTo.endsWith('\n') ? '\n' : '\n\n';
    updated[toRel] = prependAfterShebang(rewrittenTo + sep + movedCode + '\n', header ? header + '\n' : '');
  } else {
    updated[toRel] = nextToContent;
  }

  return updated;
}

export function opOrganizeImports(filesMap, targetFile, extraOpts = {}, session = null) {
  if (targetFile !== '*') targetFile = normRelPath(targetFile);
  const targets = targetFile === '*' ? Object.keys(filesMap).sort() : [targetFile];
  for (const t of targets) {
    if (!(t in filesMap)) throw new Error(`Unknown file for @organize: ${t}`);
  }
  const s = session || new IncrementalTsSession(filesMap, extraOpts);
  s.sync(filesMap);
  const service = s.service;
  const editsByFile = new Map();

  for (const rel of targets) {
    const vp = toVPath(rel);
    // v0.5.13: a file with side-effect imports (`import './polyfill'`) depends on import ORDER (ESM init), so only
    // remove unused imports there (mode RemoveUnused) instead of re-sorting; and keep `{ a, b }` spacing.
    let hasSideEffect = /^\s*import\s*['"]/m.test(filesMap[rel]);
    if (!hasSideEffect) {
      // v0.5.20: importing a LOCAL module that does work at load time (sets globals, registers, ...) also makes import order significant.
      const vfsOrg = new Set(Object.keys(filesMap).map(toVPath));
      try {
        for (const spec of ts.preProcessFile(filesMap[rel], true, true).importedFiles.map((f) => f.fileName)) {
          const rv = resolveAnySpecVPath(toVPath(rel), spec, vfsOrg, extraOpts || {});
          const tr = rv && fromVPath(rv);
          if (!tr || typeof filesMap[tr] !== 'string') continue;
          const tsf = ts.createSourceFile(tr, filesMap[tr], ts.ScriptTarget.ESNext, true);
          if (tsf.statements.some(stmtHasTopLevelSideEffect)) { hasSideEffect = true; break; }
        }
      } catch { /* keep default */ }
    }
    const fmt = { insertSpaceAfterCommaDelimiter: true, insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true, semicolons: 'ignore' };
    const changes = service.organizeImports(
      hasSideEffect ? { type: 'file', fileName: vp, mode: ts.OrganizeImportsMode.RemoveUnused } : { type: 'file', fileName: vp },
      fmt, {}) || [];
    for (const ch of changes) {
      const cRel = fromVPath(ch.fileName);
      if (!(cRel in filesMap)) continue;
      if (!editsByFile.has(cRel)) editsByFile.set(cRel, []);
      for (const tc of ch.textChanges) {
        editsByFile.get(cRel).push({
          start: tc.span.start,
          end: tc.span.start + tc.span.length,
          newText: tc.newText,
        });
      }
    }
  }
  return applySpans(filesMap, editsByFile);
}

export function opReplaceSymbol(filesMap, relFile, symbolName, newCode) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const src = filesMap[relFile];
  const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.ESNext, true);
  const [topName, memberName] = symbolName.split('.');
  let start = -1;
  let end = -1;
  if (!memberName) {
    // Declaration merging (type + const, interface + interface, class + namespace, ...): replacing only the first
    // declaration would silently duplicate or drop the others.
    const declaring = sf.statements.filter((st) => {
      if (ts.isVariableStatement(st)) return st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === topName);
      return (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) && st.name?.text === topName;
    });
    if (declaring.length > 1 && !declaring.every((st) => ts.isFunctionDeclaration(st))) {
      throw new Error(`@replace cannot safely replace ${topName}: ${declaring.length} merged declarations share this name in ${relFile} (e.g. type + const, interface + interface). Replace the whole group by editing each declaration separately.`);
    }
  }
  for (const st of sf.statements) {
    if (!memberName && ts.isFunctionDeclaration(st) && st.name?.text === topName && st.body) {
      start = st.getStart(sf);
      end = st.getEnd();
      break;
    } else if (ts.isClassDeclaration(st) && st.name?.text === topName) {
      if (!memberName) {
        start = st.getStart(sf);
        end = st.getEnd();
        break;
      }
      {
        const sameNm = st.members.filter((x) => x.name && !ts.isConstructorDeclaration(x) && getMemberNameText(x.name, sf) === memberName);
        const isStat = (x) => (ts.getCombinedModifierFlags(x) & ts.ModifierFlags.Static) !== 0;
        if (sameNm.some(isStat) && sameNm.some((x) => !isStat(x))) {
          throw new Error(`@replace cannot safely replace ${symbolName}: ${topName} declares both a static and an instance member named "${memberName}" (ambiguous). Rename one first.`);
        }
      }
      for (const m of st.members) {
        if (memberName === 'constructor' && ts.isConstructorDeclaration(m)) {
          // Overloaded constructor: the replacement targets the implementation (the one with a body), not the first signature.
          const impl = st.members.find((x) => ts.isConstructorDeclaration(x) && x.body) || m;
          start = impl.getStart(sf);
          end = impl.getEnd();
          break;
        }
        if (m.name && getMemberNameText(m.name, sf) === memberName) {
          // Overloaded member: the replacement targets the implementation (the one with a body), not the first signature.
          const same = st.members.filter((x) => x.name && getMemberNameText(x.name, sf) === memberName);
          const accessors = same.filter((x) => ts.isGetAccessorDeclaration(x) || ts.isSetAccessorDeclaration(x));
          if (accessors.length > 1 && accessors.length === same.length) {
            // get/set pair: replace the whole pair, and require the new code to redefine every accessor kind it removes.
            const idxs = same.map((x) => st.members.indexOf(x));
            if (Math.max(...idxs) - Math.min(...idxs) + 1 !== same.length) {
              throw new Error(`@replace cannot safely replace ${symbolName}: its getter and setter are not adjacent. Replace the whole class or reorder them first.`);
            }
            const psf = ts.createSourceFile('__r.ts', `class __R {\n${newCode}\n}`, ts.ScriptTarget.ESNext, true);
            const pcls = psf.statements[0];
            const newKinds = new Set((pcls && ts.isClassDeclaration(pcls) ? pcls.members : []).filter((x) => x.name && getMemberNameText(x.name, psf) === memberName).map((x) => x.kind));
            for (const a of accessors) {
              if (!newKinds.has(a.kind)) {
                throw new Error(`@replace cannot safely replace ${symbolName}: it is a get/set pair and the new code does not define the ${ts.isGetAccessorDeclaration(a) ? 'getter' : 'setter'} (it would be silently deleted). Provide both accessors.`);
              }
            }
            start = Math.min(...same.map((x) => x.getStart(sf)));
            end = Math.max(...same.map((x) => x.getEnd()));
            break;
          }
          const target = same.find((x) => x.body) || same[0];
          start = target.getStart(sf);
          end = target.getEnd();
          break;
        }
      }
      if (start >= 0) break;
    } else if (memberName && (ts.isInterfaceDeclaration(st) || ts.isEnumDeclaration(st)) && st.name.text === topName) {
      const same = st.members.filter((x) => x.name && getMemberNameText(x.name, sf) === memberName);
      if (same.length > 1) throw new Error(`@replace cannot safely replace ${symbolName}: ${same.length} members share this name (overloads). Replace the whole ${ts.isEnumDeclaration(st) ? 'enum' : 'interface'} instead.`);
      if (same.length === 1) {
        start = same[0].getStart(sf);
        end = same[0].getEnd();
        break;
      }
    } else if (
      !memberName &&
      (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) &&
      st.name.text === topName
    ) {
      start = st.getStart(sf);
      end = st.getEnd();
      break;
    } else if (!memberName && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === topName) {
          if (st.declarationList.declarations.length > 1) {
            throw new Error(`@replace cannot safely replace ${topName}: it shares a declaration with sibling variables. Split it into separate statements first.`);
          }
          start = st.getStart(sf);
          end = st.getEnd();
          break;
        }
      }
      if (start >= 0) break;
    }
  }
  if (start < 0) throw new Error(`Symbol not found for replace: ${symbolName} in ${relFile}`);
  const code = typeof newCode === 'function' ? newCode(src.slice(start, end)) : newCode.trim();
  return { ...filesMap, [relFile]: src.slice(0, start) + code + src.slice(end) };
}

// v0.5.12 @patch: replace ONE snippet inside a symbol (function / Class.member / ...) instead of resending the whole body.
export function opPatchSymbol(filesMap, relFile, symbolName, oldSnippet, newSnippet) {
  if (!oldSnippet.trim()) throw new Error(`@patch ${symbolName}: the text before === is empty`);
  return opReplaceSymbol(filesMap, relFile, symbolName, (cur) => {
    const count = cur.split(oldSnippet).length - 1;
    if (count === 0) throw new Error(`@patch ${symbolName}: the snippet to replace was not found inside ${symbolName} in ${relFile} (exact text incl. whitespace must match). Use @replace for the whole symbol.`);
    if (count > 1) throw new Error(`@patch ${symbolName}: the snippet matches ${count} places inside ${symbolName}; include more surrounding lines so it is unique.`);
    return cur.replace(oldSnippet, () => newSnippet);
  });
}

function assertNewTsPath(filesMap, relFile, opName) {
  if (!relFile || /^([a-zA-Z]:|[\\/])/.test(relFile)) throw new Error(`${opName} path "${relFile}" must be project-relative.`);
  const segs = relFile.split(/[\\/]/);
  if (segs.some((seg) => { const l = seg.toLowerCase().replace(/[. ]+$/, ''); return seg === '..' || l === '.git' || l === '.tsop' || l === 'node_modules'; })) {
    throw new Error(`${opName} path "${relFile}" is inside a protected/internal directory (.git, .tsop, node_modules) or escapes the project.`);
  }
  if (!/\.(?:ts|tsx|mts|cts)$/.test(relFile) || /\.d\.[cm]?ts$/.test(relFile)) throw new Error(`${opName} only creates TypeScript source files (.ts/.tsx/.mts/.cts, not .d.ts): ${relFile}`);
  const lower = relFile.toLowerCase();
  for (const k of Object.keys(filesMap)) {
    if (k === relFile) throw new Error(`${opName} refused: ${relFile} already exists (use @replace / @patch to change it).`);
    if (k.toLowerCase() === lower) throw new Error(`${opName} path "${relFile}" collides with existing file "${k}" differing only by letter case.`);
  }
}

// v0.5.12 @create: new TS file with the given content (fails if it exists).
export function opCreateFile(filesMap, relFile, content) {
  relFile = normRelPath(relFile);
  assertNewTsPath(filesMap, relFile, '@create');
  const body = content.replace(/\s+$/, '');
  return { ...filesMap, [relFile]: body + '\n' };
}

// v0.5.12 @addimport: add an import to a file; merges into an existing import of the same module, no-op if already imported.
export function opAddImport(filesMap, relFile, importText) {
  relFile = normRelPath(relFile);
  if (!filesMap[relFile]) throw new Error(`Unknown file: ${relFile}`);
  const src = filesMap[relFile];
  const wantSf = ts.createSourceFile('__imp.ts', importText, ts.ScriptTarget.ESNext, true);
  const want = wantSf.statements;
  if (want.length !== 1 || !ts.isImportDeclaration(want[0])) throw new Error(`@addimport expects exactly one import statement, got: ${importText.slice(0, 80)}`);
  const imp = want[0];
  const mod = imp.moduleSpecifier.text;
  const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.ESNext, true);
  const imports = sf.statements.filter(ts.isImportDeclaration);
  const wantNamed = imp.importClause?.namedBindings && ts.isNamedImports(imp.importClause.namedBindings) ? imp.importClause.namedBindings.elements : null;
  const wantDefault = imp.importClause?.name?.text;
  const wantTypeOnly = !!imp.importClause?.isTypeOnly;
  const same = imports.filter((d) => d.moduleSpecifier.text === mod && !!d.importClause?.isTypeOnly === wantTypeOnly && d.importClause);
  const decl = (d) => d.importClause;
  // Already fully present?
  const haveNames = new Set();
  let haveDefault = null;
  for (const d of imports) {
    if (d.moduleSpecifier.text !== mod || !!d.importClause?.isTypeOnly !== wantTypeOnly) continue;
    if (d.importClause?.name) haveDefault = d.importClause.name.text;
    const nb = d.importClause?.namedBindings;
    if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) haveNames.add(e.propertyName ? `${e.propertyName.text} as ${e.name.text}` : e.name.text);
    if (nb && ts.isNamespaceImport(nb)) haveNames.add('* as ' + nb.name.text);
  }
  const wantKeys = [];
  if (wantDefault) wantKeys.push(['default', wantDefault]);
  if (wantNamed) for (const e of wantNamed) wantKeys.push(['named', e.propertyName ? `${e.propertyName.text} as ${e.name.text}` : e.name.text]);
  const wantNs = imp.importClause?.namedBindings && ts.isNamespaceImport(imp.importClause.namedBindings) ? '* as ' + imp.importClause.namedBindings.name.text : null;
  if (!imp.importClause) {
    if (imports.some((d) => !d.importClause && d.moduleSpecifier.text === mod)) return filesMap; // side-effect import already there
  } else {
    const missingNamed = wantKeys.filter(([k, v]) => k === 'named' && !haveNames.has(v));
    const missingDefault = wantDefault && haveDefault !== wantDefault;
    const missingNs = wantNs && !haveNames.has(wantNs);
    if (!missingNamed.length && !missingDefault && !missingNs) return filesMap;
    // Merge named specifiers into an existing `import { a } from 'mod'` (plain, same type-ness) when only names are missing.
    if (wantNamed && !wantDefault && !wantNs) {
      const target = same.find((d) => d.importClause.namedBindings && ts.isNamedImports(d.importClause.namedBindings) && !d.importClause.name);
      if (target) {
        const nb = target.importClause.namedBindings;
        const names = [...nb.elements.map((e) => e.getText(sf)), ...missingNamed.map(([, v]) => v)];
        const text = `{ ${names.join(', ')} }`;
        return { ...filesMap, [relFile]: src.slice(0, nb.getStart(sf)) + text + src.slice(nb.getEnd()) };
      }
    }
    // Same local name already bound by a different module -> conflict, not a silent duplicate.
    for (const d of imports) {
      if (d.moduleSpecifier.text === mod) continue;
      const c = d.importClause; if (!c) continue;
      const locals = [c.name?.text, ...(c.namedBindings ? (ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements.map((e) => e.name.text) : [c.namedBindings.name.text]) : [])].filter(Boolean);
      const wl = [wantDefault, ...(wantNamed ? [...wantNamed].map((e) => e.name.text) : []), wantNs ? wantNs.slice(5) : null].filter(Boolean);
      const clash = wl.find((n) => locals.includes(n));
      if (clash) throw new Error(`@addimport conflict: "${clash}" is already imported from "${d.moduleSpecifier.text}" in ${relFile}.`);
    }
  }
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const line = importText.trim().replace(/;?\s*$/, ';');
  if (imports.length) {
    const last = imports[imports.length - 1];
    const pos = last.getEnd();
    return { ...filesMap, [relFile]: src.slice(0, pos) + eol + line + src.slice(pos) };
  }
  // No imports: insert after leading comments/directives (shebang, 'use strict', header comments) at first statement.
  const isDirective = (st) => ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression);
  let lastDir = null;
  for (const st of sf.statements) { if (isDirective(st)) lastDir = st; else break; }
  if (lastDir) {
    const pos = lastDir.getEnd();
    return { ...filesMap, [relFile]: src.slice(0, pos) + eol + line + src.slice(pos) };
  }
  const first = sf.statements[0];
  const at = first ? first.getStart(sf) : src.length;
  // v0.5.20: comment-only file without a trailing newline — the import must not be glued onto (and commented out by) the last comment line.
  if (!first && src.length && !/\n$/.test(src)) return { ...filesMap, [relFile]: src + eol + line + eol };
  return { ...filesMap, [relFile]: src.slice(0, at) + line + eol + src.slice(at) };
}

// Parses "@addparam FILE FUNC (param decl) [call:EXPR]" with a balanced-paren scan so types like
// "cb: (n: number) => number" survive. Returns [line, file, func, param, call?] or null.
function parseAddParamLine(line) {
  const head = line.match(/^@addparam\s+(\S+)\s+([\p{ID_Start}_$#][\p{ID_Continue}$#\u200c\u200d.]*)\s*\(/u);
  if (!head) return null;
  const open = head[0].length - 1;
  let depth = 0, q = null, end = -1;
  const tplSt = []; // '`' (inside template text) / '${' (inside a template substitution), supports nesting
  for (let k = open; k < line.length; k++) {
    const c = line[k];
    const tplTop = tplSt[tplSt.length - 1];
    if (tplTop === '`') {
      if (c === '\\') k++;
      else if (c === '`') tplSt.pop();
      else if (c === '$' && line[k + 1] === '{') { tplSt.push('${'); k++; }
      continue;
    }
    if (q) { if (c === '\\') k++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '`') { tplSt.push('`'); continue; }
    if (tplTop === '${' || tplTop === '{') {
      if (c === '{') { tplSt.push('{'); continue; }
      if (c === '}') { tplSt.pop(); continue; }
    }
    if (c === '/' && line[k + 1] === '*') {
      const ce = line.indexOf('*/', k + 2);
      if (ce < 0) return null;
      k = ce + 1;
      continue;
    }
    if (c === '/' && depth > 0 && line[k + 1] !== '/' && line[k + 1] !== '*') {
      // Regex literal (after an operator, `(`, `,`, `:` or `return`): skip it, including character classes.
      if (/(?:[=(,:?!&|>+\-*%<~;{[]|\breturn|\btypeof)\s*$/.test(line.slice(0, k))) {
        let j = k + 1, inClass = false, closed = false;
        for (; j < line.length; j++) {
          const d = line[j];
          if (d === '\\') { j++; continue; }
          if (inClass) { if (d === ']') inClass = false; continue; }
          if (d === '[') inClass = true;
          else if (d === '/') { closed = true; break; }
        }
        if (closed) { k = j; while (/[a-z]/i.test(line[k + 1] || '')) k++; continue; }
      }
    }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) { end = k; break; } }
  }
  if (end < 0) return null;
  const param = line.slice(open + 1, end).trim();
  if (!param) return null;
  const rest = line.slice(end + 1);
  if (!rest.trim()) return [line, head[1], head[2], param, undefined];
  const cm = rest.match(/^\s+call:(.+)$/);
  if (!cm) return null;
  return [line, head[1], head[2], param, cm[1].trim()];
}

// Rename dry-run aid: after a rename, list string / template literals that still contain the OLD name as a whole word.
// The language service never touches string contents, so these may be runtime keys (`obj["price"]`, JSON fields,
// `getAttribute('price')`) that now point at nothing. Informational only: never blocks or edits anything.
export function baselineNoiseWarnings(delta) {
  const n = delta?.beforeExternalNoise || 0;
  if (!n) return [];
  return [`baselineErrors includes ${n} environment-noise diagnostic(s) (implicit-any TS7006/TS7031... in files importing unloaded node_modules packages, and missing ambient types such as TS2591 "process" when @types/node is absent). They also appear before the edit, so they are NOT caused by it and do not block apply; run tsc --noEmit in your project for the authoritative baseline.`];
}

export function collectOpWarnings(executedOps) {
  const w = [];
  for (const e of executedOps || []) {
    if (e.op === 'rename' && e.stringMatchTotal) {
      const shown = e.stringMatches.slice(0, 5).map((x) => `${x.file}:${x.line} ${JSON.stringify(x.text)}`).join('; ');
      w.push(`rename ${e.from} -> ${e.to}: ${e.stringMatchTotal} string/template literal(s) still contain "${e.from.split('.').pop()}" and were NOT changed (runtime keys, JSON fields, selectors?). Review: ${shown}${e.stringMatchTotal > 5 ? ' ...' : ''}`);
    }
  }
  return w;
}

export function findStringNameMatches(afterFiles, oldName, { limit = 20 } = {}) {
  const word = String(oldName).replace(/^#/, '').split('.').pop();
  const out = { matches: [], total: 0 };
  if (!word) return out;
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\p{ID_Continue}$])${esc}(?![\\p{ID_Continue}$])`, 'u');
  for (const rel of Object.keys(afterFiles).sort()) {
    const text = afterFiles[rel];
    if (typeof text !== 'string' || !/\.(?:[cm]?[jt]sx?)$/.test(rel) || !text.includes(word)) continue;
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ESNext, true, /\.[jt]sx$/.test(rel) ? ts.ScriptKind.TSX : undefined);
    (function walk(n) {
      const isLit = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
      if (isLit) {
        const par = n.parent;
        const isModuleSpec = par && ((ts.isImportDeclaration(par) || ts.isExportDeclaration(par)) && par.moduleSpecifier === n || ts.isExternalModuleReference(par) || ts.isImportTypeNode(par) || ts.isLiteralTypeNode(par) && par.parent && ts.isImportTypeNode(par.parent));
        if (!isModuleSpec && re.test(n.text)) {
          out.total++;
          if (out.matches.length < limit) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
            const snippet = n.text.length > 60 ? n.text.slice(0, 57) + '...' : n.text;
            out.matches.push({ file: rel, line: line + 1, kind: ts.isStringLiteral(n) ? 'string' : 'template', text: snippet });
          }
        }
      }
      ts.forEachChild(n, walk);
    })(sf);
  }
  return out;
}

export function applyTsOpsInMemory(filesMap, rawText, extraOpts = {}, session = null) {
  // Strip only an OUTER markdown fence around the whole op text; fences inside <<< >>> bodies (template literals) stay intact.
  let text = rawText.trim();
  {
    const fm = text.match(/^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/);
    if (fm) text = fm[1].trim();
  }
  let cur = { ...filesMap };
  const executedOps = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    // Trailing `// note` on literal-free op lines is a comment, not part of the op.
    if (/^@(rename|dropparam|move|organize|reorderparam|replace|patch|create)\s/.test(line)) line = line.replace(/\s+\/\/.*$/, '').trim();

    let m;
    if ((m = line.match(/^@rename\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      cur = opRename(cur, m[1], m[2], m[3], extraOpts, session);
      const sm = findStringNameMatches(cur, m[2]);
      executedOps.push({ op: 'rename', file: m[1], from: m[2], to: m[3], ...(sm.total ? { stringMatches: sm.matches, stringMatchTotal: sm.total } : {}) });
    } else if ((m = parseAddParamLine(line))) {
      cur = opAddParam(cur, m[1], m[2], m[3], m[4] || '_', extraOpts, session);
      executedOps.push({ op: 'addparam', file: m[1], func: m[2], param: m[3], call: m[4] || '_' });
    } else if ((m = line.match(/^@dropparam\s+(\S+)\s+(\S+)\s+(\S+)$/))) {
      cur = opDropParam(cur, m[1], m[2], m[3], extraOpts, session);
      executedOps.push({ op: 'dropparam', file: m[1], func: m[2], param: m[3] });
    } else if ((m = line.match(/^@reorderparam\s+(\S+)\s+(\S+)\s+(.+)$/))) {
      const order = m[3].replace(/[()]/g, '').trim();
      cur = opReorderParams(cur, m[1], m[2], order, extraOpts, session);
      executedOps.push({ op: 'reorderparam', file: m[1], func: m[2], order });
    } else if ((m = line.match(/^@move\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      cur = opMoveSymbol(cur, m[1], m[2], m[3], extraOpts);
      executedOps.push({ op: 'move', fromFile: m[1], symbol: m[2], toFile: m[3] });
    } else if ((m = line.match(/^@organize\s+(\S+)$/))) {
      cur = opOrganizeImports(cur, m[1], extraOpts, session);
      executedOps.push({ op: 'organize', target: m[1] });
    } else if ((m = line.match(/^@replace\s+(\S+)\s+(\S+)$/))) {
      const [, relFile, sym] = m;
      const body = [];
      let inBlock = false;
      let closed = false;
      while (++i < lines.length) {
        if (!inBlock && lines[i].trim() === '<<<') {
          inBlock = true;
          continue;
        }
        if (!inBlock && lines[i].trim() !== '') throw new Error(`Malformed @replace block for ${sym}: unexpected line before <<< (ops must not be written between the @replace header and its <<< delimiter): ${lines[i].trim().slice(0, 80)}`);
        if (inBlock && lines[i].trim() === '>>>') { closed = true; break; }
        if (inBlock) body.push(lines[i]);
      }
      if (!inBlock || !closed || !body.length) throw new Error(`Malformed @replace block for ${sym}`);
      cur = opReplaceSymbol(cur, relFile, sym, body.join('\n'));
      executedOps.push({ op: 'replace', file: relFile, symbol: sym });
    } else if ((m = line.match(/^@create\s+(\S+)$/)) || (m = line.match(/^@patch\s+(\S+)\s+(\S+)$/))) {
      const isPatch = line.startsWith('@patch');
      const opName = isPatch ? '@patch' : '@create';
      const body = [];
      let inBlock = false;
      let closed = false;
      while (++i < lines.length) {
        if (!inBlock && lines[i].trim() === '<<<') { inBlock = true; continue; }
        if (!inBlock && lines[i].trim() !== '') throw new Error(`Malformed ${opName} block for ${m[1]}: unexpected line before <<<: ${lines[i].trim().slice(0, 80)}`);
        if (inBlock && lines[i].trim() === '>>>') { closed = true; break; }
        if (inBlock) body.push(lines[i]);
      }
      if (!inBlock || !closed || !body.length) throw new Error(`Malformed ${opName} block for ${m[1]}`);
      if (isPatch) {
        const sep = body.findIndex((l) => l.trim() === '===');
        if (sep < 0 || body.slice(sep + 1).some((l) => l.trim() === '===')) throw new Error(`@patch ${m[2]}: block must contain exactly one "===" line separating old text and new text`);
        cur = opPatchSymbol(cur, m[1], m[2], body.slice(0, sep).join('\n'), body.slice(sep + 1).join('\n'));
        executedOps.push({ op: 'patch', file: m[1], symbol: m[2] });
      } else {
        cur = opCreateFile(cur, m[1], body.join('\n'));
        executedOps.push({ op: 'create', file: m[1] });
      }
    } else if ((m = line.match(/^@addimport\s+(\S+)\s+(import\s.+)$/))) {
      cur = opAddImport(cur, m[1], m[2]);
      executedOps.push({ op: 'addimport', file: m[1] });
    } else if ((m = line.match(/^@move\s+(\S+)\s*->\s*(\S+)$/))) {
      throw new Error(`File-level @move is not supported (it would need file deletion + import rewiring). Use the symbol form per export: "@move ${m[1]} <Symbol> -> ${m[2]}" (the destination file is created if missing). Only symbol moves are atomic and verified.`);
    } else {
      throw new Error(`Unrecognized TS-Op syntax: ${line.slice(0, 100)}`);
    }
  }
  if (!executedOps.length) throw new Error('No TS-Op commands parsed');
  return { afterFiles: cur, executedOps };
}

// ============================================================================
// Unified Diff & Search-Replace Equivalent Token Estimator
// ============================================================================
export function buildUnifiedDiffAndMetrics(beforeFiles, afterFiles, opsText) {
  const diffChunks = [];
  const changedFiles = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let srEquivalentChars = 0;

  for (const rel of Object.keys(afterFiles).sort()) {
    const a = beforeFiles[rel] ?? '';
    const b = afterFiles[rel] ?? '';
    if (rel in beforeFiles && a === b) continue;

    changedFiles.push(rel);
    const aLines = a ? a.split('\n') : [];
    const bLines = b ? b.split('\n') : [];

    const hunks = computeLineHunks(aLines, bLines, 2);
    diffChunks.push(`--- ${rel in beforeFiles ? `a/${rel}` : '/dev/null'}`);
    diffChunks.push(`+++ b/${rel}`);
    srEquivalentChars += `### ${rel}\n`.length;

    for (const h of hunks) {
      diffChunks.push(`@@ -${h.aStart + 1},${h.aLen} +${h.bStart + 1},${h.bLen} @@`);
      const searchBuf = [];
      const replaceBuf = [];
      for (const entry of h.lines) {
        if (entry.type === '=') {
          diffChunks.push(` ${entry.text}`);
          searchBuf.push(entry.text);
          replaceBuf.push(entry.text);
        } else if (entry.type === '-') {
          diffChunks.push(`-${entry.text}`);
          searchBuf.push(entry.text);
          totalRemoved++;
        } else if (entry.type === '+') {
          diffChunks.push(`+${entry.text}`);
          replaceBuf.push(entry.text);
          totalAdded++;
        }
      }
      srEquivalentChars +=
        '<<<<<<< SEARCH\n'.length +
        searchBuf.join('\n').length +
        '\n=======\n'.length +
        replaceBuf.join('\n').length +
        '\n>>>>>>> REPLACE\n'.length;
    }
  }

  const tsopTokensEst = estimateTokens(opsText);
  const srOutputTokensEst = estimateTokens('x'.repeat(srEquivalentChars));
  const savedTokensEst = Math.max(0, srOutputTokensEst - tsopTokensEst);
  const savingsPct =
    srOutputTokensEst > 0 ? +(((srOutputTokensEst - tsopTokensEst) / srOutputTokensEst) * 100).toFixed(1) : 0;

  return {
    changedFiles,
    linesAdded: totalAdded,
    linesRemoved: totalRemoved,
    diff: diffChunks.join('\n'),
    metrics: {
      tsopTokensEst,
      searchReplaceOutputTokensEst: srOutputTokensEst,
      savedOutputTokensEst: savedTokensEst,
      outputTokenSavingsPct: savingsPct,
    },
  };
}

function computeLineHunks(a, b, context = 2) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const aMid = a.slice(prefix, aEnd);
  const bMid = b.slice(prefix, bEnd);

  let midOps;
  if (aMid.length === bMid.length && aMid.length * bMid.length > 250000) {
    midOps = [];
    for (let i = 0; i < aMid.length; i++) {
      if (aMid[i] === bMid[i]) {
        midOps.push({ type: '=', text: aMid[i], ai: prefix + i, bi: prefix + i });
      } else {
        midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + i });
        midOps.push({ type: '+', text: bMid[i], ai: prefix + i, bi: prefix + i });
      }
    }
  } else if (aMid.length * bMid.length <= 250000) {
    const n = aMid.length;
    const m = bMid.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    midOps = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        midOps.push({ type: '=', text: aMid[i], ai: prefix + i, bi: prefix + j });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + j });
        i++;
      } else {
        midOps.push({ type: '+', text: bMid[j], ai: prefix + i, bi: prefix + j });
        j++;
      }
    }
    while (i < n) {
      midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + j });
      i++;
    }
    while (j < m) {
      midOps.push({ type: '+', text: bMid[j], ai: prefix + i, bi: prefix + j });
      j++;
    }
  } else {
    midOps = [];
    let i = 0;
    let j = 0;
    const lookahead = 64;
    while (i < aMid.length && j < bMid.length) {
      if (aMid[i] === bMid[j]) {
        midOps.push({ type: '=', text: aMid[i], ai: prefix + i, bi: prefix + j });
        i++;
        j++;
      } else {
        let matchI = -1;
        let matchJ = -1;
        for (let k = 1; k <= lookahead; k++) {
          if (i + k < aMid.length && aMid[i + k] === bMid[j]) {
            matchI = i + k;
            break;
          }
          if (j + k < bMid.length && aMid[i] === bMid[j + k]) {
            matchJ = j + k;
            break;
          }
        }
        if (matchI !== -1) {
          while (i < matchI) {
            midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + j });
            i++;
          }
        } else if (matchJ !== -1) {
          while (j < matchJ) {
            midOps.push({ type: '+', text: bMid[j], ai: prefix + i, bi: prefix + j });
            j++;
          }
        } else {
          midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + j });
          midOps.push({ type: '+', text: bMid[j], ai: prefix + i, bi: prefix + j });
          i++;
          j++;
        }
      }
    }
    while (i < aMid.length) {
      midOps.push({ type: '-', text: aMid[i], ai: prefix + i, bi: prefix + j });
      i++;
    }
    while (j < bMid.length) {
      midOps.push({ type: '+', text: bMid[j], ai: prefix + i, bi: prefix + j });
      j++;
    }
  }

  const allOps = [
    ...a.slice(0, prefix).map((text, idx) => ({ type: '=', text, ai: idx, bi: idx })),
    ...midOps,
    ...a.slice(aEnd).map((text, idx) => ({ type: '=', text, ai: aEnd + idx, bi: bEnd + idx })),
  ];

  const changeIndices = [];
  for (let i = 0; i < allOps.length; i++) {
    if (allOps[i].type !== '=') changeIndices.push(i);
  }
  if (!changeIndices.length) return [];

  const hunks = [];
  let hStart = Math.max(0, changeIndices[0] - context);
  let hEnd = Math.min(allOps.length - 1, changeIndices[0] + context);

  for (let k = 1; k < changeIndices.length; k++) {
    const nextStart = Math.max(0, changeIndices[k] - context);
    const nextEnd = Math.min(allOps.length - 1, changeIndices[k] + context);
    if (nextStart <= hEnd + 1) {
      hEnd = nextEnd;
    } else {
      hunks.push(finalizeHunk(allOps.slice(hStart, hEnd + 1)));
      hStart = nextStart;
      hEnd = nextEnd;
    }
  }
  hunks.push(finalizeHunk(allOps.slice(hStart, hEnd + 1)));
  return hunks;
}

function finalizeHunk(lines) {
  const aStart = lines[0].ai;
  const bStart = lines[0].bi;
  let aLen = 0;
  let bLen = 0;
  for (const l of lines) {
    if (l.type === '=') {
      aLen++;
      bLen++;
    } else if (l.type === '-') {
      aLen++;
    } else if (l.type === '+') {
      bLen++;
    }
  }
  return { aStart, aLen, bStart, bLen, lines };
}

// ============================================================================
// Persistent Transaction Journal & Conflict-Safe Undo
// ============================================================================
export function getJournalFile(absRoot, policy) {
  const root = resolve(absRoot);
  const jf = resolve(root, policy.journalPath || '.tsop/journal.jsonl');
  const rel = relative(root, jf);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`journalPath "${policy.journalPath}" escapes the project root.`);
  return jf;
}

export function readJournalEntries(journalFile) {
  if (!existsSync(journalFile)) return [];
  const raw = readFileSync(journalFile, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function appendJournalEntry(journalFile, entry) {
  const jdir = dirname(journalFile);
  mkdirSync(jdir, { recursive: true });
  // Keep the journal dir out of the user's git working tree (self-ignoring dir, like .pytest_cache).
  if (basename(jdir) === '.tsop') {
    try { writeFileSync(join(jdir, '.gitignore'), '*\n', { encoding: 'utf8', flag: 'wx' }); } catch {}
  }
  appendFileSync(journalFile, JSON.stringify(entry) + '\n', 'utf8');
}

export function getTransactionHistory(rootDir, opts = {}) {
  const absRoot = resolve(rootDir);
  const policy = loadPolicy(absRoot);
  const journalFile = getJournalFile(absRoot, policy);
  const all = readJournalEntries(journalFile);
  const undoneIds = new Set(all.filter((e) => e.type === 'undo').map((e) => e.targetTxId));
  const applies = all
    .filter((e) => e.type === 'apply')
    .map((e) => ({
      txId: e.txId,
      timestamp: e.timestamp,
      subDir: e.subDir || null,
      ops: e.executedOps,
      changedFiles: e.changedFiles,
      createdFiles: e.createdFiles || [],
      metrics: e.metrics,
      elapsedMs: e.elapsedMs,
      undone: undoneIds.has(e.txId),
    }));

  const limit = opts.limit || 20;
  const recent = applies.slice(-limit).reverse();
  const totalSavedOutputTokens = applies.reduce((s, a) => s + (a.metrics?.savedOutputTokensEst || 0), 0);
  const totalFilesTouched = applies.reduce((s, a) => s + (a.changedFiles?.length || 0), 0);
  const avgElapsedMs = applies.length
    ? Math.round(applies.reduce((s, a) => s + (a.elapsedMs || 0), 0) / applies.length)
    : 0;

  return {
    ok: true,
    journalFile,
    totalTransactions: applies.length,
    activeTransactions: applies.filter((a) => !a.undone).length,
    totalSavedOutputTokens,
    totalFilesTouched,
    avgElapsedMs,
    transactions: recent,
  };
}

export function undoTransactionOnDisk(rootDir, opts = {}) {
  const { txId, force = false } = opts;
  const absRoot = resolve(rootDir);
  const policy = loadPolicy(absRoot);
  const journalFile = getJournalFile(absRoot, policy);
  const all = readJournalEntries(journalFile);
  const undoneIds = new Set(all.filter((e) => e.type === 'undo').map((e) => e.targetTxId));
  const activeApplies = all.filter((e) => e.type === 'apply' && !undoneIds.has(e.txId));

  if (!activeApplies.length) {
    return { ok: false, error: 'No active TS-Op transactions available to undo.' };
  }

  const target = txId ? activeApplies.find((e) => e.txId === txId) : activeApplies[activeApplies.length - 1];
  if (!target) {
    return { ok: false, error: `Active transaction not found: ${txId}` };
  }

  const scanRoot = target.subDir ? resolve(absRoot, target.subDir) : absRoot;
  const conflicts = [];

  {
    const rootR = resolve(absRoot);
    const bad = [scanRoot, ...target.changedFiles.map((rel) => resolve(scanRoot, rel))].filter((abs) => {
      const r = relative(rootR, abs);
      return r.startsWith('..') || isAbsolute(r);
    });
    if (bad.length) {
      return { ok: false, txId: target.txId, error: 'Undo rejected: journal references paths outside the project root.' };
    }
  }

  const undoBoms = {};
  for (const rel of target.changedFiles) {
    const full = join(scanRoot, rel);
    const expectedHash = target.afterHashes?.[rel];
    if (!existsSync(full)) {
      conflicts.push({ file: rel, reason: 'File was deleted after transaction' });
      continue;
    }
    let curRaw = readFileSync(full, 'utf8');
    if (curRaw.charCodeAt(0) === 0xfeff) { curRaw = curRaw.slice(1); undoBoms[rel] = true; } // BOM files (Python adapter strips it)
    const curNorm = curRaw.replace(/\r\n/g, '\n');
    if (expectedHash && sha256(curNorm) !== expectedHash) {
      conflicts.push({ file: rel, reason: 'File was modified externally after transaction' });
    }
  }

  if (conflicts.length > 0 && !force) {
    return {
      ok: false,
      txId: target.txId,
      conflicts,
      error: `Undo aborted due to ${conflicts.length} external modification conflict(s). Pass force:true to override.`,
    };
  }

  const restoredFiles = [];
  const deletedFiles = [];
  for (const rel of target.changedFiles) {
    const full = join(scanRoot, rel);
    const snap = target.beforeSnapshots?.[rel];
    if (snap === null || snap === undefined) {
      if (existsSync(full)) {
        unlinkSync(full);
        deletedFiles.push(rel);
      }
    } else {
      mkdirSync(dirname(full), { recursive: true });
      const eol = target.lineEndings?.[rel] || '\n';
      const outText0 = eol === '\r\n' ? snap.replace(/\n/g, '\r\n') : snap;
      const outText = undoBoms[rel] && outText0.charCodeAt(0) !== 0xfeff ? '\ufeff' + outText0 : outText0;
      writeFileSync(full, outText, 'utf8');
      restoredFiles.push(rel);
    }
  }

  appendJournalEntry(journalFile, {
    type: 'undo',
    targetTxId: target.txId,
    timestamp: new Date().toISOString(),
    restoredFiles,
    deletedFiles,
    forced: !!force,
  });

  // Invalidate cached session and disk cache so next call reads restored files cleanly
  clearSessionCache(scanRoot);
  clearProjectDiskCache(scanRoot);

  return {
    ok: true,
    txId: target.txId,
    restoredFiles,
    deletedFiles,
    forced: !!force,
    message: `Successfully rolled back transaction ${target.txId} (${restoredFiles.length} restored, ${deletedFiles.length} removed).`,
  };
}

// ============================================================================
// Intelligent Hybrid Auto-Router
// ============================================================================
export function routeEditTask(taskDescription, stats = {}) {
  const text = String(taskDescription || '').toLowerCase();
  const fileCount = stats.fileCount || 20;
  const mapTokens = stats.mapTokensEst || Math.min(3500, fileCount * 100);

  const structuralPatterns = [
    { re: /\brename\b|이름\s*변경|리네임|개명/, op: '@rename', weight: 3 },
    { re: /\b(?:add|append|introduce)\s+(?:a\s+|an\s+|the\s+|new\s+|extra\s+|optional\s+)*(?:param(?:eter)?s?|arg(?:ument)?s?)\b|\bnew\s+param(?:eter)?\b|(?:인자|인수|파라미터|매개\s*변수)(?:를|을|도)?\s*(?:새로\s*)?(?:추가|넣)|시그니처\s*(?:변경|수정)/, op: '@addparam', weight: 3 },
    { re: /\b(?:drop|remove)\s+param|인자\s*(?:제거|삭제)|파라미터\s*(?:삭제|제거)|매개변수\s*(?:삭제|제거)/, op: '@dropparam', weight: 3 },
    { re: /\b(?:reorder|swap\s+param)\b|순서\s*변경|인자\s*순서/, op: '@reorderparam', weight: 3 },
    { re: /\b(?:move\s+\S+\s+to|move\s+(?:symbol|function|class|interface|type|file|to)|extract\s+to)\b|분리|파일\s*이동|모듈\s*분리/, op: '@move', weight: 3 },
    { re: /\b(?:organize\s+imports|unused\s+imports)\b|임포트\s*정리|import\s*정리/, op: '@organize', weight: 2 },
    { re: /\b(?:across\s+all|project[- ]wide|every\s+call|all\s+references)\b|전체\s*파일|호출부|다중\s*파일/, op: 'multi-file', weight: 2 },
  ];

  const logicPatterns = [
    { re: /\b(?:fix\s+bug|edge\s+case|return\s+value|condition|if\s+check)\b|버그\s*수정|로직\s*수정|조건\s*추가|예외\s*처리|알고리즘/, weight: 2 },
    { re: /\b(?:inside\s+function|single\s+function|body\s+only)\b|단일\s*함수|내부\s*구현/, weight: 2 },
  ];

  let structuralScore = 0;
  const matchedOps = [];
  for (const p of structuralPatterns) {
    if (p.re.test(text)) {
      structuralScore += p.weight;
      if (p.op.startsWith('@')) matchedOps.push(p.op);
    }
  }
  let logicScore = 0;
  for (const p of logicPatterns) {
    if (p.re.test(text)) logicScore += p.weight;
  }

  let recommendedMode;
  let confidence;
  let reason;
  let estTsopOut = 18;
  let estSrOut = 1200;

  if (structuralScore >= 3 && logicScore >= 2) {
    recommendedMode = 'hybrid';
    confidence = 0.85;
    reason =
      'Task mixes cross-file structural changes with internal logic changes: run TS-Op first for zero-drift multi-file refactoring, then apply surgical logic replacement.';
    estTsopOut = 180;
    estSrOut = 950;
  } else if (structuralScore >= 2) {
    recommendedMode = 'tsop';
    confidence = Math.min(0.98, 0.72 + structuralScore * 0.06);
    reason =
      'Multi-file structural refactoring detected. TS-Op eliminates Search-Replace mismatch failures and cuts output tokens by ~89-99% with atomic tsc verification.';
    estTsopOut = 16;
    estSrOut = Math.max(450, Math.min(3500, fileCount * 65));
  } else {
    recommendedMode = 'search-replace';
    confidence = logicScore >= 2 ? 0.9 : 0.7;
    reason =
      'Pure single-file logic change detected. Direct Search-Replace avoids loading a project-wide symbol map (preventing unnecessary input token overhead), while optionally using TS-Op tsc guard.';
    estTsopOut = 90;
    estSrOut = 110;
  }

  return {
    recommendedMode,
    confidence: +confidence.toFixed(2),
    suggestedOps: [...new Set(matchedOps)],
    reason,
    estimatedTokens: {
      tsopOutputEst: estTsopOut,
      searchReplaceOutputEst: estSrOut,
      symbolMapInputOverheadEst: mapTokens,
      estimatedOutputSavingsPct:
        estSrOut > 0 ? +Math.max(0, ((estSrOut - estTsopOut) / estSrOut) * 100).toFixed(1) : 0,
    },
  };
}

// ============================================================================
// High-Level Transactional Runner on Disk (with Incremental Cache, Policy & Journal)
// ============================================================================
export function executeTransactionOnDisk(rootDir, opsText, opts = {}) {
  const {
    subDir,
    dryRun = false,
    strictCheck,
    useCache = true,
    trustWatcher = false,
    watch: wantWatch = false,
    recordJournal = true,
    policyOverrides = {},
  } = opts;

  const t0 = Date.now();
  const project = loadProjectFromDisk(rootDir, {
    subDir,
    useDiskCache: useCache,
    trustWatcher,
    watch: wantWatch,
  });
  const tLoad = Date.now();

  const policy = loadPolicy(project.absRoot, {
    ...policyOverrides,
    ...(strictCheck !== undefined ? { strictCheck } : {}),
  });

  const cacheKey = useCache ? project.scanRoot : null;
  const { session, cacheHit } = getOrCreateSession(cacheKey, project.files, project.compilerOptions);

  const { afterFiles, executedOps } = applyTsOpsInMemory(project.files, opsText, project.compilerOptions, session);
  const tApply = Date.now();

  // Never let a newly created file silently overwrite something already on disk that the project
  // loader skipped (dist/, build/, ignored dirs) or that differs only by case on a case-insensitive FS.
  for (const rel of Object.keys(afterFiles)) {
    if (rel in project.files) continue;
    let full;
    try { full = join(project.scanRoot, rel); } catch { continue; }
    if (existsSync(full)) {
      session.sync(project.files);
      return {
        ok: false,
        applied: false,
        rolledBack: true,
        dryRun,
        elapsedMs: Date.now() - t0,
        executedOps,
        changedFiles: [],
        policyViolations: [],
        newTypeErrors: [],
        message: `Refusing to create ${rel}: a file already exists at that path on disk (not part of the loaded project, e.g. an ignored directory). Choose a different destination.`,
      };
    }
  }

  const delta = computeDiagnosticDelta(project.files, afterFiles, project.compilerOptions, session);
  const tCheck = Date.now();

  const diffInfo = buildUnifiedDiffAndMetrics(project.files, afterFiles, opsText);
  const policyEval = evaluatePolicy(policy, diffInfo, diffInfo.changedFiles, subDir ? relative(resolve(rootDir), resolveContainedSubDir(rootDir, subDir)) : '');

  if (!policyEval.ok) {
    // Restore session back to disk state
    session.sync(project.files);
    return {
      ok: false,
      applied: false,
      rolledBack: true,
      dryRun,
      cacheHit,
      elapsedMs: Date.now() - t0,
      timings: { loadMs: tLoad - t0, applyMs: tApply - tLoad, typecheckMs: tCheck - tApply },
      executedOps,
      changedFiles: diffInfo.changedFiles,
      linesAdded: diffInfo.linesAdded,
      linesRemoved: diffInfo.linesRemoved,
      baselineErrors: delta.beforeCount,
      baselineExternalNoise: delta.beforeExternalNoise,
      policyViolations: policyEval.violations,
      newTypeErrors: delta.newErrors.map((e) => e.formatted),
      diff: diffInfo.diff,
      metrics: diffInfo.metrics,
      message: `Transaction aborted by policy guardrail: ${policyEval.violations[0]}`,
    };
  }

  if (policy.strictCheck && !delta.ok) {
    session.sync(project.files);
    return {
      ok: false,
      applied: false,
      rolledBack: true,
      dryRun,
      cacheHit,
      elapsedMs: Date.now() - t0,
      timings: { loadMs: tLoad - t0, applyMs: tApply - tLoad, typecheckMs: tCheck - tApply },
      executedOps,
      changedFiles: diffInfo.changedFiles,
      linesAdded: diffInfo.linesAdded,
      linesRemoved: diffInfo.linesRemoved,
      baselineErrors: delta.beforeCount,
      baselineExternalNoise: delta.beforeExternalNoise,
      policyViolations: [],
      newTypeErrors: delta.newErrors.map((e) => e.formatted),
      diff: diffInfo.diff,
      metrics: diffInfo.metrics,
      message: `Transaction aborted & rolled back: ${delta.newErrors.length} new TypeScript diagnostic(s) detected.`,
    };
  }

  let writtenFiles = [];
  let createdFiles = [];
  let txId = null;

  if (!dryRun) {
    const resWrite = writeChangedFilesToDisk(project.scanRoot, project.files, afterFiles, project.lineEndings);
    writtenFiles = resWrite.written;
    createdFiles = resWrite.created;
    session.sync(afterFiles);

    if (recordJournal && writtenFiles.length > 0) {
      txId = `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const beforeSnapshots = {};
      const beforeHashes = {};
      const afterHashes = {};
      const lineEndingsSubset = {};
      for (const rel of writtenFiles) {
        const prev = rel in project.files ? project.files[rel] : null;
        beforeSnapshots[rel] = prev;
        beforeHashes[rel] = prev === null ? null : sha256(prev);
        afterHashes[rel] = sha256(afterFiles[rel]);
        if (project.lineEndings[rel]) lineEndingsSubset[rel] = project.lineEndings[rel];
      }
      appendJournalEntry(getJournalFile(project.absRoot, policy), {
        type: 'apply',
        txId,
        timestamp: new Date().toISOString(),
        engineVersion: ENGINE_VERSION,
        tsVersion: ts.version,
        subDir: subDir || null,
        opsText,
        executedOps,
        changedFiles: writtenFiles,
        createdFiles,
        baselineErrors: delta.beforeCount,
        newTypeErrorCount: delta.newErrors.length,
        beforeSnapshots,
        beforeHashes,
        afterHashes,
        lineEndings: lineEndingsSubset,
        metrics: diffInfo.metrics,
        elapsedMs: Date.now() - t0,
      });
    }
  } else {
    // dryRun: restore cached session back to untouched disk files
    session.sync(project.files);
  }

  return {
    ok: true,
    txId,
    applied: !dryRun,
    rolledBack: false,
    dryRun,
    cacheHit,
    elapsedMs: Date.now() - t0,
    timings: { loadMs: tLoad - t0, applyMs: tApply - tLoad, typecheckMs: tCheck - tApply },
    executedOps,
    warnings: [...collectOpWarnings(executedOps), ...baselineNoiseWarnings(delta)],
    changedFiles: diffInfo.changedFiles,
    writtenFiles,
    createdFiles,
    linesAdded: diffInfo.linesAdded,
    linesRemoved: diffInfo.linesRemoved,
    baselineErrors: delta.beforeCount,
    baselineExternalNoise: delta.beforeExternalNoise,
    newTypeErrors: delta.newErrors.map((e) => e.formatted),
    policyViolations: [],
    diff: diffInfo.diff,
    metrics: diffInfo.metrics,
  };
}

// ============================================================================
// v0.3.0 Blast-Radius Plan Simulator (`planTransactionOnDisk`)
// ============================================================================
export function planTransactionOnDisk(rootDir, opsText, opts = {}) {
  const res = executeTransactionOnDisk(rootDir, opsText, {
    ...opts,
    dryRun: true,
    recordJournal: false,
  });

  const fileCount = res.changedFiles?.length || 0;
  const totalLinesChanged = (res.linesAdded || 0) + (res.linesRemoved || 0);
  const hasViolations = (res.policyViolations?.length || 0) > 0;
  const hasTypeErrors = (res.newTypeErrors?.length || 0) > 0;

  let riskLevel = 'LOW';
  if (hasViolations || hasTypeErrors) {
    riskLevel = 'BLOCKED';
  } else if (fileCount >= 10 || totalLinesChanged >= 120) {
    riskLevel = 'HIGH';
  } else if (fileCount >= 4 || totalLinesChanged >= 30) {
    riskLevel = 'MEDIUM';
  }

  // Extract per-file hunk summary from unified diff
  const fileImpacts = [];
  if (res.diff) {
    // Split on `--- a/<file>` and `--- /dev/null` (created files, e.g. @move targets) so created files are listed
    // and their lines are not mis-attributed to the preceding file.
    const chunks = res.diff.split(/^--- (?=a\/|\/dev\/null)/m).slice(1);
    for (const c of chunks) {
      const lines = c.split('\n');
      const file = lines[0].startsWith('/dev/null')
        ? String(lines[1] || '').replace(/^\+\+\+ b\//, '').trim()
        : lines[0].replace(/^a\//, '').trim();
      let added = 0;
      let removed = 0;
      let hunks = 0;
      for (const l of lines.slice(2)) {
        if (l.startsWith('@@ ')) hunks++;
        else if (l.startsWith('+') && !l.startsWith('+++')) added++;
        else if (l.startsWith('-') && !l.startsWith('---')) removed++;
      }
      fileImpacts.push({ file, hunks, added, removed });
    }
  }

  return {
    ok: res.ok,
    canApply: res.ok,
    riskLevel,
    blastRadius: {
      changedFileCount: fileCount,
      linesAdded: res.linesAdded || 0,
      linesRemoved: res.linesRemoved || 0,
      fileImpacts,
    },
    executedOps: res.executedOps || [],
    warnings: res.warnings || [],
    baselineErrors: res.baselineErrors ?? null,
    baselineExternalNoise: res.baselineExternalNoise ?? 0,
    newTypeErrors: res.newTypeErrors || [],
    policyViolations: res.policyViolations || [],
    metrics: res.metrics,
    timings: res.timings,
    elapsedMs: res.elapsedMs,
    cacheHit: res.cacheHit,
    diff: res.diff,
    message: res.ok
      ? `Plan SAFE (${riskLevel} risk): ${fileCount} file(s), +${res.linesAdded || 0}/-${res.linesRemoved || 0} lines, 0 new tsc errors, est. ${res.metrics?.outputTokenSavingsPct ?? 0}% output token savings.`
      : res.message,
  };
}

// ============================================================================
// v0.4.0 Tamper-Evident Cryptographic PR Verification Receipts + Ed25519 Signing
// ============================================================================
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
}

export function computeReceiptHash(payload) {
  return sha256Full(canonicalStringify(payload));
}

export function generateSigningKeyPair(rootDir, opts = {}) {
  const {
    writeFiles = true,
    force = false,
    owner = null,
    role = 'developer',
    registerTrust = false,
  } = opts;
  const absRoot = resolve(rootDir);
  const keyDir = join(absRoot, '.tsop', 'keys');
  const privPath = join(keyDir, 'tsop.key.pem');
  const pubPath = join(keyDir, 'tsop.pub.pem');

  if (writeFiles && !force && (existsSync(privPath) || existsSync(pubPath))) {
    const existingPub = existsSync(pubPath) ? readFileSync(pubPath, 'utf8') : null;
    return {
      ok: true,
      reused: true,
      keyId: existingPub ? sha256(existingPub) : null,
      publicKeyPath: pubPath,
      privateKeyPath: privPath,
      publicKeyPem: existingPub,
      message: 'Existing Ed25519 key pair retained (pass --force to rotate).',
    };
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const keyId = sha256(publicKey);

  if (writeFiles) {
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(privPath, privateKey, { encoding: 'utf8', mode: 0o600 });
    writeFileSync(pubPath, publicKey, 'utf8');
    const giPath = join(keyDir, '.gitignore');
    if (!existsSync(giPath)) {
      writeFileSync(giPath, '# Never commit private signing keys\ntsop.key.pem\n*.key.pem\n', 'utf8');
    }
    if (registerTrust || owner) {
      registerTrustedKey(absRoot, {
        publicKeyPem: publicKey,
        owner: owner || 'default-signer',
        role,
      });
    }
  }

  return {
    ok: true,
    reused: false,
    alg: 'Ed25519',
    keyId,
    publicKeyPath: writeFiles ? pubPath : null,
    privateKeyPath: writeFiles ? privPath : null,
    publicKeyPem: publicKey,
    privateKeyPem: writeFiles ? undefined : privateKey,
    message: `Generated Ed25519 signing key pair (keyId=${keyId}). Commit .tsop/keys/tsop.pub.pem; keep tsop.key.pem secret.`,
  };
}

// ============================================================================
// v0.5.0 Enterprise Multi-Key Trust Store (.tsop/trusted-keys.json)
// ============================================================================
export function getTrustStorePath(rootDir) {
  return join(resolve(rootDir), '.tsop', 'trusted-keys.json');
}

export function loadTrustStore(rootDir) {
  const storePath = getTrustStorePath(rootDir);
  if (!existsSync(storePath)) {
    return { schema: 'op-trust-store/v1', keys: [] };
  }
  // Fail closed: a malformed trust store must never be treated as "no revocations".
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch (e) {
    const err = new Error(`Trust store ${storePath} is unreadable or malformed (${e.message}); refusing to continue.`);
    err.code = 'TRUST_STORE_INVALID';
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) {
    const err = new Error(`Trust store ${storePath} has an invalid structure (expected { keys: [] }); refusing to continue.`);
    err.code = 'TRUST_STORE_INVALID';
    throw err;
  }
  return parsed;
}

export function registerTrustedKey(rootDir, opts = {}) {
  const absRoot = resolve(rootDir);
  const { publicKeyPem, publicKeyPath, owner = 'unknown', role = 'developer' } = opts;
  let pem = publicKeyPem || null;
  if (!pem && publicKeyPath) {
    const absPem = resolve(publicKeyPath);
    if (!existsSync(absPem)) throw new Error(`Public key file not found: ${absPem}`);
    pem = readFileSync(absPem, 'utf8');
  }
  if (!pem) {
    const defPub = join(absRoot, '.tsop', 'keys', 'tsop.pub.pem');
    if (!existsSync(defPub)) throw new Error('No public key provided and .tsop/keys/tsop.pub.pem not found.');
    pem = readFileSync(defPub, 'utf8');
  }
  // Validate PEM & normalize SPKI export
  const normalizedPem = String(createPublicKey(pem).export({ type: 'spki', format: 'pem' }));
  const keyId = sha256(normalizedPem);
  const store = loadTrustStore(absRoot);
  const existingIdx = store.keys.findIndex((k) => k.keyId === keyId);
  const entry = {
    keyId,
    alg: 'Ed25519',
    owner,
    role,
    status: 'active',
    addedAt: existingIdx >= 0 ? store.keys[existingIdx].addedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    publicKeyPem: normalizedPem,
  };
  if (existingIdx >= 0) store.keys[existingIdx] = entry;
  else store.keys.push(entry);

  const storePath = getTrustStorePath(absRoot);
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return { ok: true, keyId, owner, role, status: 'active', storePath };
}

export function revokeTrustedKey(rootDir, keyId, reason = 'revoked by administrator') {
  const absRoot = resolve(rootDir);
  const store = loadTrustStore(absRoot);
  const wanted = typeof keyId === 'string' ? keyId.trim() : '';
  if (wanted.length < 8) {
    return { ok: false, error: 'revokeTrustedKey requires a key id (or an unambiguous prefix of at least 8 characters).' };
  }
  const exact = store.keys.filter((k) => k.keyId === wanted);
  const matches = exact.length ? exact : store.keys.filter((k) => String(k.keyId).startsWith(wanted));
  if (matches.length > 1) {
    return { ok: false, error: `Key prefix "${wanted}" is ambiguous (${matches.length} keys match); use a longer prefix.` };
  }
  const entry = matches[0];
  if (!entry) {
    return { ok: false, error: `Key "${keyId}" not found in trust store.` };
  }
  entry.status = 'revoked';
  entry.revokedAt = new Date().toISOString();
  entry.revokedReason = reason;
  const storePath = getTrustStorePath(absRoot);
  writeFileSync(storePath, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return { ok: true, keyId: entry.keyId, owner: entry.owner, status: 'revoked', reason, storePath };
}

export function listTrustedKeys(rootDir) {
  const store = loadTrustStore(rootDir);
  return {
    ok: true,
    storePath: getTrustStorePath(rootDir),
    totalKeys: store.keys.length,
    activeKeys: store.keys.filter((k) => k.status === 'active').length,
    revokedKeys: store.keys.filter((k) => k.status === 'revoked').length,
    keys: store.keys.map(({ publicKeyPem: _pem, ...meta }) => meta),
  };
}

export function signReceiptPayload(payload, privateKeyPem) {
  const privKey = createPrivateKey(privateKeyPem);
  const pubPem = createPublicKey(privKey).export({ type: 'spki', format: 'pem' });
  const keyId = sha256(String(pubPem));
  const data = Buffer.from(canonicalStringify(payload), 'utf8');
  const sig = cryptoSign(null, data, privKey).toString('base64');
  return { alg: 'Ed25519', keyId, sig };
}

export function verifyReceiptSignature(payload, signatureObj, publicKeyPem) {
  if (!signatureObj || signatureObj.alg !== 'Ed25519' || !signatureObj.sig) {
    return { valid: false, reason: 'missing_or_unsupported_signature' };
  }
  try {
    const pubKey = createPublicKey(publicKeyPem);
    const expectedKeyId = sha256(String(pubKey.export({ type: 'spki', format: 'pem' })));
    const data = Buffer.from(canonicalStringify(payload), 'utf8');
    const sigBuf = Buffer.from(signatureObj.sig, 'base64');
    const valid = cryptoVerify(null, data, pubKey, sigBuf);
    return {
      valid,
      keyId: expectedKeyId,
      keyIdMatches: !signatureObj.keyId || signatureObj.keyId === expectedKeyId,
      reason: valid ? 'ok' : 'signature_mismatch',
    };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

export function generateReceipt(rootDir, opts = {}) {
  const { txId, writeFile = false, sign = false, privateKeyPem, allowExternalPaths = false } = opts;
  let { outPath, privateKeyPath } = opts;
  const absRoot = resolve(rootDir);
  try {
    if (outPath) outPath = containUserPath(absRoot, outPath, 'outPath', allowExternalPaths);
    if (privateKeyPath) privateKeyPath = containUserPath(absRoot, privateKeyPath, 'privateKeyPath', allowExternalPaths);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const policy = loadPolicy(absRoot);
  const journalFile = getJournalFile(absRoot, policy);
  const all = readJournalEntries(journalFile);
  const undoneIds = new Set(all.filter((e) => e.type === 'undo').map((e) => e.targetTxId));
  const applies = all.filter((e) => e.type === 'apply');

  if (!applies.length) {
    return { ok: false, error: 'No TS-Op transactions found in journal to generate a receipt.' };
  }

  const target = txId
    ? applies.find((e) => e.txId === txId)
    : [...applies].reverse().find((e) => !undoneIds.has(e.txId)) || applies[applies.length - 1];

  if (!target) {
    return { ok: false, error: `Transaction not found in journal: ${txId}` };
  }

  const beforeHashes = target.beforeHashes || {};
  if (!target.beforeHashes && target.beforeSnapshots) {
    for (const [k, v] of Object.entries(target.beforeSnapshots)) {
      beforeHashes[k] = v === null || v === undefined ? null : sha256(v);
    }
  }

  const payload = {
    schema: target.language && target.language !== 'typescript'
      ? 'op-verification-receipt/v1'
      : 'tsop-verification-receipt/v1',
    language: target.language || 'typescript',
    txId: target.txId,
    timestamp: target.timestamp,
    engineVersion: target.engineVersion || ENGINE_VERSION,
    tsVersion:
      target.tsVersion ||
      (target.language && target.language !== 'typescript'
        ? target.runtimeVersion || target.language
        : ts.version),
    subDir: target.subDir || null,
    undone: undoneIds.has(target.txId),
    ops: target.executedOps || [],
    changedFiles: [...(target.changedFiles || [])].sort(),
    createdFiles: [...(target.createdFiles || [])].sort(),
    beforeHashes,
    afterHashes: target.afterHashes || {},
    compilerCheck: (() => {
      // A transaction whose compiler check was skipped (strictCheck:false) or never measured
      // must not be recorded as a passed check.
      const skipped = target.compilerSkipped === true || target.strictCheck === false && !Number.isFinite(target.newTypeErrorCount);
      const measured = Number.isFinite(target.newTypeErrorCount);
      const n = measured ? target.newTypeErrorCount : 0;
      const cc = {
        baselineErrors: target.baselineErrors ?? 0,
        newTypeErrors: n,
        passed: !skipped && n === 0 && (measured || target.strictCheck !== false),
      };
      if (skipped || (target.strictCheck === false && target.language && target.language !== 'typescript')) { cc.skipped = true; cc.passed = false; }
      return cc;
    })(),
    policyCheck: {
      passed: true,
    },
    metrics: target.metrics || {},
    elapsedMs: target.elapsedMs || 0,
  };

  const receiptHash = computeReceiptHash(payload);
  const receipt = {
    ...payload,
    receiptHash,
  };

  // Optional Ed25519 cryptographic signature
  let resolvedPrivPem = privateKeyPem || null;
  if (!resolvedPrivPem && privateKeyPath) {
    if (!existsSync(resolve(privateKeyPath))) {
      return { ok: false, error: `Private signing key not found: ${resolve(privateKeyPath)}` };
    }
    resolvedPrivPem = readFileSync(resolve(privateKeyPath), 'utf8');
  } else if (!resolvedPrivPem && sign) {
    const defaultPriv = join(absRoot, '.tsop', 'keys', 'tsop.key.pem');
    if (process.env.TSOP_SIGNING_KEY) {
      resolvedPrivPem = process.env.TSOP_SIGNING_KEY.replace(/\\n/g, '\n');
    } else if (existsSync(defaultPriv)) {
      resolvedPrivPem = readFileSync(defaultPriv, 'utf8');
    } else {
      return {
        ok: false,
        error: 'Signing requested (--sign) but no private key found. Run `tsop keygen <dir>` or set TSOP_SIGNING_KEY.',
      };
    }
  }
  if (resolvedPrivPem) {
    receipt.signature = signReceiptPayload(payload, resolvedPrivPem);
  }

  let savedPath = null;
  if (writeFile || outPath) {
    const dest = outPath
      ? resolve(outPath)
      : resolve(absRoot, '.tsop', 'receipts', `${target.txId}.json`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    savedPath = dest;
  }

  return {
    ok: true,
    signed: !!receipt.signature,
    receipt,
    savedPath,
    markdown: renderPrBadgeMarkdown(receipt),
  };
}

export function verifyReceipt(rootDir, opts = {}) {
  const {
    txId,
    receiptPath,
    receiptObj,
    typecheck = false,
    publicKeyPem,
    requireSignature = false,
    precomputedTypecheck = null,
    allowExternalPaths = false,
  } = opts;
  let { publicKeyPath } = opts;
  const absRoot = resolve(rootDir);
  try {
    if (publicKeyPath) publicKeyPath = containUserPath(absRoot, publicKeyPath, 'publicKeyPath', allowExternalPaths);
  } catch (e) {
    return { ok: false, status: 'INVALID', error: e.message };
  }

  let receipt = receiptObj || null;
  if (!receipt && receiptPath) {
    let absReceipt;
    try {
      absReceipt = containUserPath(absRoot, receiptPath, 'receiptPath', allowExternalPaths);
    } catch (e) {
      return { ok: false, status: 'INVALID', error: e.message };
    }
    if (!existsSync(absReceipt)) {
      return { ok: false, status: 'NOT_FOUND', error: `Receipt file not found: ${absReceipt}` };
    }
    try {
      receipt = JSON.parse(readFileSync(absReceipt, 'utf8'));
    } catch (e) {
      return { ok: false, status: 'INVALID_JSON', error: `Invalid receipt JSON: ${e.message}` };
    }
  } else if (!receipt) {
    const gen = generateReceipt(absRoot, { txId });
    if (!gen.ok) return { ok: false, status: 'NO_TX', error: gen.error };
    receipt = gen.receipt;
    // v0.5.13: a receipt already written for this tx (`apply --write-receipt [--sign]`) is the real one; the journal
    // reconstruction is always unsigned, which made `verify --require-signature` fail with UNSIGNED on signed txs.
    try {
      const rdir = join(absRoot, '.tsop', 'receipts');
      if (existsSync(rdir)) {
        const saved = readdirSync(rdir).filter((f) => f.endsWith('.json')).map((f) => join(rdir, f))
          .map((fp) => { try { return { fp, r: JSON.parse(readFileSync(fp, 'utf8')), t: statSync(fp).mtimeMs }; } catch { return null; } })
          .filter((x) => x && x.r && x.r.txId === receipt.txId)
          .sort((a, b) => (b.r.signature ? 1 : 0) - (a.r.signature ? 1 : 0) || b.t - a.t);
        if (saved.length) receipt = saved[0].r;
      }
    } catch { /* fall back to the reconstructed receipt */ }
  }

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, status: 'INVALID', txId: null, error: 'Receipt must be a JSON object.' };
  }
  const { receiptHash, signature, ...payload } = receipt;
  const expectedHash = computeReceiptHash(payload);
  if (!receiptHash || receiptHash !== expectedHash) {
    return {
      ok: false,
      status: 'TAMPERED',
      txId: receipt.txId || null,
      expectedHash,
      actualHash: receiptHash || null,
      signatureStatus: signature ? 'UNCHECKED' : 'UNSIGNED',
      error: 'Receipt cryptographic hash mismatch — receipt payload was modified.',
    };
  }

  if ((signature || requireSignature) && existsSync(getTrustStorePath(absRoot))) {
    try { loadTrustStore(absRoot); } catch (e) {
      return { ok: false, status: 'INVALID_SIGNATURE', txId: receipt.txId || null, receiptHash, signatureStatus: 'UNCHECKED', error: e.message };
    }
  }

  // Ed25519 cryptographic signature check (supports Org Multi-Key Trust Store + key revocation)
  let resolvedPubPem = publicKeyPem || null;
  let signerMeta = null;
  if (!resolvedPubPem && publicKeyPath) {
    if (!existsSync(resolve(publicKeyPath))) {
      return {
        ok: false,
        status: 'INVALID_SIGNATURE',
        txId: receipt.txId,
        signatureStatus: 'INVALID',
        error: `Public key file not found: ${resolve(publicKeyPath)}`,
      };
    }
    resolvedPubPem = readFileSync(resolve(publicKeyPath), 'utf8');
  } else if (!resolvedPubPem && (requireSignature || signature)) {
    const trustStorePresent = existsSync(getTrustStorePath(absRoot));
    // 1. Consult Enterprise Trust Store (.tsop/trusted-keys.json) by signature.keyId
    if (signature?.keyId) {
      const trustStore = loadTrustStore(absRoot);
      const trustedEntry = trustStore.keys.find((k) => k.keyId === signature.keyId);
      if (trustedEntry) {
        if (trustedEntry.status === 'revoked') {
          return {
            ok: false,
            status: 'KEY_REVOKED',
            txId: receipt.txId,
            receiptHash,
            signatureStatus: 'REVOKED',
            signer: {
              keyId: trustedEntry.keyId,
              owner: trustedEntry.owner,
              role: trustedEntry.role,
              revokedAt: trustedEntry.revokedAt,
              revokedReason: trustedEntry.revokedReason,
            },
            error: `Signing key ${trustedEntry.keyId} (${trustedEntry.owner}) has been revoked: ${trustedEntry.revokedReason || 'revoked'}.`,
          };
        }
        resolvedPubPem = trustedEntry.publicKeyPem;
        signerMeta = {
          keyId: trustedEntry.keyId,
          owner: trustedEntry.owner,
          role: trustedEntry.role,
          trustSource: 'trusted-keys.json',
        };
      }
    }
    // 2. Fallback to env var or default single key (.tsop/keys/tsop.pub.pem) — ONLY when no org trust store
    //    exists. Once a trust store is present it is the sole authority; an unlisted key is never trusted.
    if (!resolvedPubPem && trustStorePresent) {
      if (signature) {
        return {
          ok: false,
          status: 'INVALID_SIGNATURE',
          txId: receipt.txId,
          receiptHash,
          signatureStatus: 'UNTRUSTED',
          error: `Signing key ${signature.keyId || '(unknown)'} is not listed in the org trust store (.tsop/trusted-keys.json).`,
        };
      }
    } else if (!resolvedPubPem) {
      const defaultPub = join(absRoot, '.tsop', 'keys', 'tsop.pub.pem');
      if (process.env.TSOP_PUBLIC_KEY) {
        resolvedPubPem = process.env.TSOP_PUBLIC_KEY.replace(/\\n/g, '\n');
      } else if (existsSync(defaultPub)) {
        resolvedPubPem = readFileSync(defaultPub, 'utf8');
      }
    }
  }

  let signatureStatus = 'UNSIGNED';
  if (signature) {
    if (resolvedPubPem) {
      const sigRes = verifyReceiptSignature(payload, signature, resolvedPubPem);
      signatureStatus = sigRes.valid ? 'VALID' : 'INVALID';
      if (sigRes.valid) {
        // keyId inside the signature object is NOT covered by the signature: always re-derive it
        // from the key that actually verified, reject mismatches, and re-check revocation on it.
        if (sigRes.keyIdMatches === false) {
          return {
            ok: false,
            status: 'INVALID_SIGNATURE',
            txId: receipt.txId,
            receiptHash,
            signatureStatus: 'INVALID',
            error: `signature.keyId (${signature.keyId}) does not match the verifying key (${sigRes.keyId}).`,
          };
        }
        const revokedEntry = loadTrustStore(absRoot).keys.find((k) => k.keyId === sigRes.keyId && k.status === 'revoked');
        if (revokedEntry) {
          return {
            ok: false,
            status: 'KEY_REVOKED',
            txId: receipt.txId,
            receiptHash,
            signatureStatus: 'REVOKED',
            signer: { keyId: revokedEntry.keyId, owner: revokedEntry.owner, role: revokedEntry.role, revokedAt: revokedEntry.revokedAt, revokedReason: revokedEntry.revokedReason },
            error: `Signing key ${revokedEntry.keyId} (${revokedEntry.owner}) has been revoked: ${revokedEntry.revokedReason || 'revoked'}.`,
          };
        }
      }
      if (!sigRes.valid) {
        return {
          ok: false,
          status: 'INVALID_SIGNATURE',
          txId: receipt.txId,
          receiptHash,
          signatureStatus: 'INVALID',
          error: `Ed25519 signature verification failed (${sigRes.reason}).`,
        };
      }
    } else if (requireSignature) {
      return {
        ok: false,
        status: 'INVALID_SIGNATURE',
        txId: receipt.txId,
        receiptHash,
        signatureStatus: 'UNCHECKED',
        error: 'Signature required but no public key found (.tsop/keys/tsop.pub.pem or --pubkey).',
      };
    } else if (opts.allowUnverifiedSignature) {
      signatureStatus = 'UNCHECKED';
    } else {
      // A receipt that carries a signature we cannot verify must not be reported as VERIFIED.
      return {
        ok: false,
        status: 'INVALID_SIGNATURE',
        txId: receipt.txId,
        receiptHash,
        signatureStatus: 'UNCHECKED',
        error: 'Receipt carries a signature but no trusted public key is available to verify it (.tsop/keys/tsop.pub.pem, trust store, or --pubkey).',
      };
    }
  } else if (requireSignature) {
    return {
      ok: false,
      status: 'UNSIGNED',
      txId: receipt.txId,
      receiptHash,
      signatureStatus: 'UNSIGNED',
      error: 'Receipt is unsigned, but --require-signature policy is enabled.',
    };
  }

  if (receipt.undone) {
    return {
      ok: false,
      status: 'UNDONE',
      txId: receipt.txId,
      signatureStatus,
      error: `Transaction ${receipt.txId} has already been rolled back via tsop undo.`,
    };
  }

  let scanRoot;
  try {
    scanRoot = resolveContainedSubDir(absRoot, receipt.subDir, 'receipt.subDir');
  } catch (e) {
    return { ok: false, status: 'INVALID', txId: receipt.txId, signatureStatus, error: e.message };
  }
  const fileResults = [];
  const drifts = [];

  if (receipt.changedFiles != null && !Array.isArray(receipt.changedFiles)) {
    return { ok: false, status: 'INVALID', txId: receipt.txId, signatureStatus, error: 'receipt.changedFiles must be an array.' };
  }
  for (const rel of receipt.changedFiles || []) {
    let full;
    try {
      if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new Error('invalid path');
      full = resolveContainedSubDir(scanRoot, rel, 'receipt.changedFiles entry');
    } catch (e) {
      return { ok: false, status: 'INVALID', txId: receipt.txId, signatureStatus, error: `Receipt changedFiles entry ${JSON.stringify(rel)} escapes the project root or is invalid.` };
    }
    const expectedFileHash = receipt.afterHashes?.[rel];
    if (!existsSync(full)) {
      drifts.push({ file: rel, reason: 'missing_on_disk' });
      fileResults.push({ file: rel, ok: false, reason: 'missing_on_disk' });
      continue;
    }
    let curNorm;
    try {
      if (!statSync(full).isFile()) throw new Error('not a regular file');
      curNorm = readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      drifts.push({ file: rel, reason: 'not_a_file' });
      fileResults.push({ file: rel, ok: false, reason: 'not_a_file' });
      continue;
    }
    const actualFileHash = sha256(curNorm);
    if (!expectedFileHash) {
      drifts.push({ file: rel, reason: 'missing_expected_hash' });
      fileResults.push({ file: rel, ok: false, reason: 'missing_expected_hash' });
    } else if (actualFileHash !== expectedFileHash) {
      drifts.push({ file: rel, reason: 'hash_mismatch', expected: expectedFileHash, actual: actualFileHash });
      fileResults.push({ file: rel, ok: false, reason: 'hash_mismatch', expected: expectedFileHash, actual: actualFileHash });
    } else {
      fileResults.push({ file: rel, ok: true, sha256: actualFileHash });
    }
  }

  let typecheckResult = null;
  if (typecheck && (receipt.language || 'typescript') === 'typescript') {
    const tc = precomputedTypecheck || (() => {
      const proj = loadProjectFromDisk(absRoot, { subDir: receipt.subDir || undefined });
      return typecheckFiles(proj.files, proj.compilerOptions);
    })();
    typecheckResult = {
      ok: tc.errors.length <= (receipt.compilerCheck?.baselineErrors ?? 0),
      errorCount: tc.errors.length,
      baselineErrors: receipt.compilerCheck?.baselineErrors ?? 0,
      errors: tc.errors.slice(0, 10).map((e) => e.formatted),
    };
    // Split environment noise (unloaded node_modules / missing @types) from real diagnostics, as plan/apply do.
    const noise = tc.errors.filter((e) => e.externalNoise);
    typecheckResult.externalNoise = noise.length;
    typecheckResult.errors = tc.errors.filter((e) => !e.externalNoise).slice(0, 10).map((e) => e.formatted);
    if (noise.length) {
      typecheckResult.warnings = [`${noise.length} of ${tc.errors.length} diagnostic(s) are environment noise (TS7006/TS7031 from unloaded node_modules, TS2591 missing @types/node). They are part of the baseline and do not indicate a regression; run tsc --noEmit in your project for the authoritative result.`];
    }
  }

  const hashOk = drifts.length === 0;
  const tcOk = !typecheckResult || typecheckResult.ok;
  // A receipt that itself records a failed compiler check (newTypeErrors > 0) is never VERIFIED.
  const cc = receipt.compilerCheck;
  const recordedFail =
    !cc || typeof cc !== 'object' ||
    cc.passed !== true ||
    !(Number(cc.newTypeErrors) === 0) ||
    (receipt.policyCheck && receipt.policyCheck.passed === false) ||
    !receipt.policyCheck;
  const ok = hashOk && tcOk && !recordedFail;
  const status = !hashOk ? 'DRIFT_DETECTED' : !tcOk ? 'TYPECHECK_FAILED' : recordedFail ? 'COMPILER_CHECK_FAILED' : 'VERIFIED';

  return {
    ok,
    status,
    txId: receipt.txId,
    language: receipt.language || 'typescript',
    receiptHash,
    signatureStatus,
    signer: signerMeta,
    checkedFiles: fileResults.length,
    verifiedFiles: fileResults.filter((f) => f.ok).length,
    drifts,
    fileResults,
    typecheckResult,
    metrics: receipt.metrics,
    message:
      status === 'VERIFIED'
        ? `VERIFIED (${signatureStatus}): Receipt ${receipt.txId} (${receiptHash.slice(0, 12)}) matches all ${fileResults.length} file(s) on disk.`
        : status === 'DRIFT_DETECTED'
        ? `DRIFT_DETECTED: ${drifts.length} of ${fileResults.length} file(s) changed since transaction ${receipt.txId}.`
        : status === 'COMPILER_CHECK_FAILED'
        ? `COMPILER_CHECK_FAILED: receipt ${receipt.txId} recorded ${receipt.compilerCheck?.newTypeErrors ?? '?'} new type error(s) when it was created.`
        : `TYPECHECK_FAILED: ${typecheckResult.errorCount} TypeScript diagnostic(s) exceed baseline (${typecheckResult.baselineErrors}).`,
  };
}

export function verifyAllReceipts(rootDir, opts = {}) {
  const {
    receiptsDir,
    typecheck = false,
    publicKeyPem,
    publicKeyPath,
    requireSignature = false,
    allowExternalPaths = false,
  } = opts;
  const absRoot = resolve(rootDir);
  let dir;
  try {
    dir = receiptsDir ? containUserPath(absRoot, receiptsDir, 'receiptsDir', allowExternalPaths) : join(absRoot, '.tsop', 'receipts');
  } catch (e) {
    return { ok: false, status: 'INVALID', totalReceipts: 0, verifiedCount: 0, failedCount: 1, signedCount: 0, results: [], error: e.message, message: e.message };
  }
  if (!existsSync(dir)) {
    return {
      ok: true,
      status: 'NO_RECEIPTS',
      totalReceipts: 0,
      verifiedCount: 0,
      failedCount: 0,
      signedCount: 0,
      results: [],
      message: `No receipts directory found at ${dir}.`,
    };
  }

  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => join(dir, f));

  if (!files.length) {
    return {
      ok: true,
      status: 'NO_RECEIPTS',
      totalReceipts: 0,
      verifiedCount: 0,
      failedCount: 0,
      signedCount: 0,
      results: [],
      message: 'No receipt JSON files found.',
    };
  }

  // Share a single typecheck pass per unique subDir across all TS receipts
  const tcCache = new Map();
  const results = [];
  let verifiedCount = 0;
  let failedCount = 0;
  let signedCount = 0;

  for (const fp of files) {
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(fp, 'utf8'));
    } catch (e) {
      failedCount++;
      results.push({ file: relative(absRoot, fp).replace(/\\/g, '/'), ok: false, status: 'INVALID_JSON', error: e.message });
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      failedCount++;
      results.push({ file: relative(absRoot, fp).replace(/\\/g, '/'), ok: false, status: 'INVALID', error: 'Receipt must be a JSON object.' });
      continue;
    }
    if (parsed.subDir != null) {
      try {
        resolveContainedSubDir(absRoot, parsed.subDir, 'receipt.subDir');
      } catch (e) {
        failedCount++;
        results.push({ file: relative(absRoot, fp).replace(/\\/g, '/'), ok: false, status: 'INVALID', txId: parsed.txId || null, error: e.message });
        continue;
      }
    }
    let preTc = null;
    if (typecheck && (parsed.language || 'typescript') === 'typescript') {
      const subKey = parsed.subDir || '__root__';
      if (!tcCache.has(subKey)) {
        try {
          const proj = loadProjectFromDisk(absRoot, { subDir: parsed.subDir || undefined });
          tcCache.set(subKey, typecheckFiles(proj.files, proj.compilerOptions));
        } catch (e) {
          failedCount++;
          results.push({ file: relative(absRoot, fp).replace(/\\/g, '/'), ok: false, status: 'INVALID', txId: parsed.txId || null, error: e.message });
          continue;
        }
      }
      preTc = tcCache.get(subKey);
    }

    const r = verifyReceipt(absRoot, {
      receiptObj: parsed,
      typecheck,
      publicKeyPem,
      publicKeyPath,
      requireSignature,
      allowExternalPaths,
      precomputedTypecheck: preTc,
    });
    if (r.ok) verifiedCount++;
    else failedCount++;
    if (r.signatureStatus === 'VALID') signedCount++;
    results.push({ file: relative(absRoot, fp).replace(/\\/g, '/'), ...r });
  }

  const ok = failedCount === 0;
  const status = ok ? 'ALL_VERIFIED' : 'FAILED';
  const rows = results.map(
    (r) =>
      `| \`${r.txId || r.file}\` | ${r.language || 'ts'} | **${r.status}** | ${r.signatureStatus || '-'} | ${r.verifiedFiles ?? 0}/${r.checkedFiles ?? 0} |`
  );
  const markdownSummary = [
    `### TS-Op Batch PR Gate — **${status}** (${verifiedCount}/${files.length} receipts verified, ${signedCount} Ed25519 signed)`,
    '',
    '| Transaction | Lang | Status | Signature | Files |',
    '| :--- | :--- | :--- | :--- | ---: |',
    ...rows,
  ].join('\n');

  return {
    ok,
    status,
    totalReceipts: files.length,
    verifiedCount,
    failedCount,
    signedCount,
    results,
    markdownSummary,
    message: `${status}: ${verifiedCount}/${files.length} receipts verified (${signedCount} Ed25519 signed).`,
  };
}

export function renderPrBadgeMarkdown(receipt, verifyResult = null) {
  const status = verifyResult ? verifyResult.status : receipt.undone ? 'UNDONE' : 'VERIFIED';
  const badgeColor = status === 'VERIFIED' ? 'brightgreen' : status === 'DRIFT_DETECTED' ? 'yellow' : 'red';
  const badgeLabel = encodeURIComponent(`TS-Op_${status}`);
  const opsList = (receipt.ops || []).map((o) => `\`@${o.op}\``).join(', ') || '`(none)`';
  const savedPct = receipt.metrics?.outputTokenSavingsPct ?? 0;
  const savedTok = receipt.metrics?.savedOutputTokensEst ?? 0;
  const shortHash = (receipt.receiptHash || '').slice(0, 16);
  const sigText = receipt.signature
    ? `Ed25519 Signed (\`keyId:${receipt.signature.keyId}\`)`
    : 'Unsigned (SHA-256 only)';

  const lines = [
    `### ![TS-Op Verified](https://img.shields.io/badge/TS--Op-${badgeLabel}-${badgeColor}) Compiler-Verified AI Refactoring Receipt`,
    '',
    `| Field | Value |`,
    `| :--- | :--- |`,
    `| **Transaction ID** | \`${receipt.txId}\` |`,
    `| **Language** | \`${receipt.language || 'typescript'}\` |`,
    `| **Status** | **${status}** (new errors: \`${receipt.compilerCheck?.newTypeErrors ?? 0}\`) |`,
    `| **Attestation** | ${sigText} |`,
    `| **Semantic Ops** | ${opsList} |`,
    `| **Files Verified** | \`${receipt.changedFiles?.length ?? 0}\` file(s) |`,
    `| **Token Efficiency** | \`${savedPct}%\` output token saved (~${savedTok} tok) |`,
    `| **Latency** | \`${receipt.elapsedMs ?? 0}ms\` (${receipt.tsVersion || ts.version}) |`,
    `| **Receipt SHA-256** | \`${shortHash}...\` |`,
    '',
    `<details><summary>Verified File SHA-256 Manifest (${receipt.changedFiles?.length ?? 0} files)</summary>`,
    '',
    '| File | After SHA-256 |',
    '| :--- | :--- |',
    ...(receipt.changedFiles || []).map((f) => `| \`${f}\` | \`${receipt.afterHashes?.[f] || '-'}\` |`),
    '',
    '</details>',
  ];
  return lines.join('\n');
}
