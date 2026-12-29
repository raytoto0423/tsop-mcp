// Gemini-pyop-adapter.mjs — v0.4.0 Op-Protocol v1 Python Adapter (Py-Op)
// Shares the exact same Op-Protocol v1 syntax, unified diff metrics, transaction journal,
// and SHA-256 / Ed25519 cryptographic PR verification receipts as TS-Op.

import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { join, relative, dirname, resolve, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_VERSION,
  sha256,
  loadPolicy,
  evaluatePolicy,
  resolveContainedSubDir,
  buildUnifiedDiffAndMetrics,
  getJournalFile,
  appendJournalEntry,
} from './Gemini-tsop-engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(__dirname, 'Gemini-pyop-worker.py');

const PY_IGNORE_DIRS = new Set([
  '__pycache__',
  '.venv',
  'venv',
  '.git',
  '.tsop',
  '.mypy_cache',
  '.pytest_cache',
  'node_modules',
  'dist',
  'build',
]);

let cachedPythonBin = null;
let cachedPythonVer = null;
// Picks the NEWEST Python 3 among TSOP_PYTHON / python / python3 / py (not just the first on PATH),
// so syntax newer than an old PATH-first interpreter (e.g. `match`, 3.10+) is not rejected as "invalid syntax".
export function detectPythonBinary() {
  if (cachedPythonBin) return cachedPythonBin;
  const cands = [process.env.TSOP_PYTHON, 'python', 'python3', 'py'].filter(Boolean);
  if (process.platform === 'win32') { // Windows py launcher: also consider every installed interpreter it lists
    const l = spawnSync('py', ['-0p'], { encoding: 'utf8', timeout: 5000 });
    if (l.status === 0) for (const m of String(l.stdout || '').matchAll(/^\s*-\S+\s+(\S.*?python(?:w)?\.exe)\s*$/gim)) cands.push(m[1].trim());
  }
  let best = null;
  for (const bin of cands) {
    const r = spawnSync(bin, ['-c', 'import sys;print("%d.%d.%d"%sys.version_info[:3])'], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) continue;
    const v = String(r.stdout || '').trim().split('.').map(Number);
    if (v.length < 3 || v.some(Number.isNaN) || v[0] < 3) continue;
    if (bin === process.env.TSOP_PYTHON) { best = { bin, v }; break; } // explicit override wins
    if (!best || v[0] > best.v[0] || (v[0] === best.v[0] && (v[1] > best.v[1] || (v[1] === best.v[1] && v[2] > best.v[2])))) best = { bin, v };
  }
  if (!best) return null;
  cachedPythonBin = best.bin;
  cachedPythonVer = best.v;
  return best.bin;
}
export function detectPythonVersion() { detectPythonBinary(); return cachedPythonVer ? cachedPythonVer.join('.') : null; }
function oldPyHint() {
  const v = cachedPythonVer;
  return v && (v[0] === 3 && v[1] < 10)
    ? ` Hint: the Python in use is ${v.join('.')}; files using newer syntax (e.g. match statements, 3.10+) fail to parse. Install a newer Python or set TSOP_PYTHON to its path.`
    : '';
}

export function loadPythonProjectFromDisk(rootDir, opts = {}) {
  const absRoot = resolve(rootDir);
  const scanRoot = resolveContainedSubDir(absRoot, opts.subDir);
  if (!existsSync(scanRoot)) throw new Error(`Directory not found: ${scanRoot}`);

  const files = {};
  const lineEndings = {};
  const boms = {};

  function walk(dir) {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (PY_IGNORE_DIRS.has(dirent.name)) continue;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile() && extname(dirent.name) === '.py') {
        const rel = relative(scanRoot, full).replace(/\\/g, '/');
        let raw = readFileSync(full, 'utf8');
        // UTF-8 BOM (Windows editors, Korean Notepad): ast.parse rejects U+FEFF, so strip it and restore on write.
        if (raw.charCodeAt(0) === 0xfeff) { raw = raw.slice(1); boms[rel] = true; }
        lineEndings[rel] = raw.includes('\r\n') ? '\r\n' : '\n';
        files[rel] = raw.replace(/\r\n/g, '\n');
      }
    }
  }
  walk(scanRoot);
  return { absRoot, scanRoot, files, lineEndings, boms };
}

// Parses `@addparam <file> <symbol> (<decl with nested parens>) [call:<expr>]` with balanced parentheses/quotes.
function parsePyAddParamLine(line) {
  const head = line.match(/^@addparam\s+(\S+)\s+(\S+)\s+\(/);
  if (!head) return null;
  const open = head[0].length - 1;
  let depth = 0;
  let q = null;
  let end = -1;
  for (let k = open; k < line.length; k++) {
    const c = line[k];
    if (q) {
      if (c === '\\') k++;
      else if (q.length === 3 ? line.startsWith(q, k) : c === q) { k += q.length - 1; q = null; }
      continue;
    }
    if (c === '"' || c === "'") q = line.startsWith(c.repeat(3), k) ? (k += 2, c.repeat(3)) : c;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) {
        end = k;
        break;
      }
    }
  }
  if (end < 0) return null;
  const decl = line.slice(open + 1, end).trim();
  if (!decl) return null;
  const rest = line.slice(end + 1);
  if (!rest.trim()) return [line, head[1], head[2], decl, undefined];
  const cm = rest.match(/^\s+call:(.+)$/);
  if (!cm) return null;
  return [line, head[1], head[2], decl, cm[1].trim()];
}

export function parsePyOps(opsText) {
  const ops = [];
  const lines = String(opsText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  for (const line of lines) {
    let m;
    if ((m = line.match(/^@rename\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      ops.push({ op: 'rename', file: m[1].replace(/\\/g, '/'), symbol: m[2], newName: m[3] });
    } else if ((m = parsePyAddParamLine(line))) {
      ops.push({
        op: 'addparam',
        file: m[1].replace(/\\/g, '/'),
        symbol: m[2],
        paramDecl: m[3].trim(),
        callArg: m[4] ? m[4].trim() : null,
      });
    } else if ((m = line.match(/^@move\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      ops.push({
        op: 'move',
        fromFile: m[1].replace(/\\/g, '/'),
        symbol: m[2],
        toFile: m[3].replace(/\\/g, '/'),
      });
    } else {
      throw new Error(`Unsupported Py-Op syntax: ${line}`);
    }
  }
  if (!ops.length) throw new Error('No Py-Op commands provided.');
  return ops;
}

function runPyWorker(payload) {
  const pyBin = detectPythonBinary();
  if (!pyBin) {
    throw new Error('Python 3.8+ runtime not found on PATH (required for Py-Op adapter).');
  }
  const r = spawnSync(pyBin, [WORKER_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error) throw r.error;
  const out = (r.stdout || '').trim();
  if (!out) {
    throw new Error(`Py-Op worker returned empty output: ${(r.stderr || '').trim()}`);
  }
  return JSON.parse(out);
}

export function buildPythonSymbolMap(rootDir, opts = {}) {
  const t0 = Date.now();
  const proj = loadPythonProjectFromDisk(rootDir, opts);
  const res = runPyWorker({ command: 'map', files: proj.files });
  if (!res.ok) throw new Error(res.error || 'Py-Op map failed');
  // v0.5.13: normalise to the same fields Rs-Op/TS-Op return (mapText, *TokensEst) so poly_map never prints "undefined".
  const mapText = res.mapText ?? res.symbolMap ?? '';
  const fullTokensEst = res.fullTokensEst ?? Math.ceil((res.totalSourceChars || 0) / 4);
  const mapTokensEst = res.mapTokensEst ?? Math.ceil(mapText.length / 4);
  return { ...res, mapText, symbolMap: res.symbolMap ?? mapText, fullTokensEst, mapTokensEst, elapsedMs: Date.now() - t0 };
}

export function executePythonTransactionOnDisk(rootDir, opsText, opts = {}) {
  const { subDir, dryRun = false, recordJournal = true } = opts;
  // .tsoprc.json `strictCheck:false` applies when the caller does not pass strictCheck explicitly.
  let strictCheck = opts.strictCheck;
  if (strictCheck === undefined) { try { strictCheck = loadPolicy(resolve(rootDir)).strictCheck !== false; } catch { strictCheck = true; } }
  const t0 = Date.now();
  const proj = loadPythonProjectFromDisk(rootDir, { subDir });
  const parsedOps = parsePyOps(opsText);
  const workerRes = runPyWorker({ command: 'apply', files: proj.files, ops: parsedOps });

  if (workerRes.error) {
    return {
      ok: false,
      language: 'python',
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps: [],
      changedFiles: [],
      newTypeErrors: [],
      message: `Py-Op error: ${workerRes.error}${/syntax/i.test(String(workerRes.error)) ? oldPyHint() : ""}`,
    };
  }

  const afterFiles = workerRes.afterFiles || proj.files;
  const diffInfo = buildUnifiedDiffAndMetrics(proj.files, afterFiles, opsText);

  if (strictCheck && !workerRes.ok) {
    return {
      ok: false,
      language: 'python',
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps: workerRes.executedOps || parsedOps,
      changedFiles: diffInfo.changedFiles,
      newTypeErrors: workerRes.newErrors || [],
      diff: diffInfo.diff,
      metrics: diffInfo.metrics,
      message: `Py-Op transaction aborted & rolled back: ${(workerRes.newErrors || []).length} Python syntax error(s) detected.${oldPyHint()}`,
    };
  }

  {
    const policy = loadPolicy(proj.absRoot);
    const policyRes = evaluatePolicy(policy, diffInfo, diffInfo.changedFiles, relative(proj.absRoot, proj.scanRoot));
    if (!policyRes.ok) {
      return {
        ok: false,
        language: 'python',
        applied: false,
        rolledBack: true,
        dryRun,
        elapsedMs: Date.now() - t0,
        executedOps: workerRes.executedOps || parsedOps,
        changedFiles: diffInfo.changedFiles,
        policyViolations: policyRes.violations,
        newTypeErrors: [],
        diff: diffInfo.diff,
        metrics: diffInfo.metrics,
        message: `Py-Op blocked by policy: ${policyRes.violations.join('; ')}`,
      };
    }
  }
  {
    const escaped = Object.keys(afterFiles).filter((rel) => {
      const abs = resolve(proj.scanRoot, rel);
      const r = relative(resolve(proj.scanRoot), abs);
      return !r || r.startsWith('..') || isAbsolute(r);
    });
    if (escaped.length) {
      return { ok: false, error: `Py-Op transaction rejected: path escapes project root: ${escaped.join(', ')}` };
    }
  }
  {
    const bad = [];
    for (const rel of Object.keys(afterFiles)) {
      if (rel in proj.files) continue;
      const norm = rel.replace(/\\/g, '/');
      const segs = norm.split('/');
      const target = join(proj.scanRoot, rel);
      if (!norm.endsWith('.py')) bad.push(`${rel} (not a .py file)`);
      else if (segs.some((s) => s.startsWith('.') && s !== '.' && s !== '..')) bad.push(`${rel} (hidden or tool directory)`);
      else if (segs.some((s) => ['node_modules', 'target', '__pycache__'].includes(s.toLowerCase()))) bad.push(`${rel} (node_modules or build directory)`);
      else if (existsSync(target)) bad.push(`${rel} (already exists on disk and is not a tracked Python source file)`);
    }
    if (bad.length) {
      return {
        ok: false,
        language: 'python',
        applied: false,
        rolledBack: true,
        dryRun,
        elapsedMs: Date.now() - t0,
        executedOps: workerRes.executedOps || parsedOps,
        changedFiles: [],
        newTypeErrors: [],
        message: `Py-Op transaction rejected: refusing to create/overwrite ${bad.join(', ')}`,
      };
    }
  }
  const writtenFiles = [];
  const createdFiles = [];
  let txId = null;

  if (!dryRun) {
    for (const [rel, nextText] of Object.entries(afterFiles)) {
      if (proj.files[rel] !== nextText) {
        const target = join(proj.scanRoot, rel);
        const isNew = !(rel in proj.files);
        mkdirSync(dirname(target), { recursive: true });
        const eol = proj.lineEndings[rel] || '\n';
        const outText0 = eol === '\r\n' ? nextText.replace(/\n/g, '\r\n') : nextText;
        const outText = proj.boms && proj.boms[rel] ? '\ufeff' + outText0 : outText0;
        writeFileSync(target, outText, 'utf8');
        writtenFiles.push(rel);
        if (isNew) createdFiles.push(rel);
      }
    }

    if (recordJournal && writtenFiles.length > 0) {
      const policy = loadPolicy(proj.absRoot);
      txId = `pytx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const beforeSnapshots = {};
      const beforeHashes = {};
      const afterHashes = {};
      const lineEndingsSubset = {};
      for (const rel of writtenFiles) {
        const prev = rel in proj.files ? proj.files[rel] : null;
        beforeSnapshots[rel] = prev;
        beforeHashes[rel] = prev === null ? null : sha256(prev);
        afterHashes[rel] = sha256(afterFiles[rel]);
        if (proj.lineEndings[rel]) lineEndingsSubset[rel] = proj.lineEndings[rel];
      }
      appendJournalEntry(getJournalFile(proj.absRoot, policy), {
        type: 'apply',
        language: 'python',
        txId,
        timestamp: new Date().toISOString(),
        engineVersion: ENGINE_VERSION,
        runtimeVersion: `Python ${workerRes.pythonVersion}`,
        subDir: subDir || null,
        opsText,
        executedOps: workerRes.executedOps || parsedOps,
        changedFiles: writtenFiles,
        createdFiles,
        baselineErrors: workerRes.baselineErrors ?? 0,
        newTypeErrorCount: (workerRes.newErrors || []).length,
        beforeSnapshots,
        beforeHashes,
        afterHashes,
        lineEndings: lineEndingsSubset,
        metrics: diffInfo.metrics,
        elapsedMs: Date.now() - t0,
      });
    }
  }

  return {
    ok: true,
    language: 'python',
    runtimeVersion: `Python ${workerRes.pythonVersion}`,
    txId,
    applied: !dryRun,
    rolledBack: false,
    dryRun,
    elapsedMs: Date.now() - t0,
    executedOps: workerRes.executedOps || parsedOps,
    changedFiles: diffInfo.changedFiles,
    writtenFiles,
    createdFiles,
    linesAdded: diffInfo.linesAdded,
    linesRemoved: diffInfo.linesRemoved,
    baselineErrors: workerRes.baselineErrors ?? 0,
    newTypeErrors: workerRes.newErrors || [],
    diff: diffInfo.diff,
    metrics: diffInfo.metrics,
  };
}

export function planPythonTransactionOnDisk(rootDir, opsText, opts = {}) {
  const res = executePythonTransactionOnDisk(rootDir, opsText, {
    ...opts,
    dryRun: true,
    recordJournal: false,
  });
  const fileCount = res.changedFiles?.length || 0;
  const totalLines = (res.linesAdded || 0) + (res.linesRemoved || 0);
  const riskLevel = !res.ok ? 'BLOCKED' : fileCount >= 10 || totalLines >= 120 ? 'HIGH' : fileCount >= 4 ? 'MEDIUM' : 'LOW';
  return {
    ok: res.ok,
    language: 'python',
    canApply: res.ok,
    riskLevel,
    blastRadius: {
      changedFileCount: fileCount,
      linesAdded: res.linesAdded || 0,
      linesRemoved: res.linesRemoved || 0,
    },
    executedOps: res.executedOps || [],
    newTypeErrors: res.newTypeErrors || [],
    metrics: res.metrics,
    elapsedMs: res.elapsedMs,
    diff: res.diff,
    message: res.ok
      ? `Py-Op Plan SAFE (${riskLevel} risk): ${fileCount} file(s), +${res.linesAdded || 0}/-${res.linesRemoved || 0} lines, 0 syntax errors, est. ${res.metrics?.outputTokenSavingsPct ?? 0}% output token savings.`
      : res.message,
  };
}
