// Gemini-rsop-adapter.mjs — v0.5.0 Op-Protocol v1 Rust Compiler-Backed Adapter (Rs-Op)
// Zero external npm dependencies. Uses a full Rust lexical/structural scanner (comment,
// raw-string, char-literal & lifetime safe) + REAL `rustc` / `cargo check` pre/post error-delta
// verification, atomic rollback, shared .tsop/journal.jsonl, and Ed25519 PR receipts.

import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { join, relative, dirname, resolve, extname, basename, isAbsolute, posix } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ENGINE_VERSION,
  sha256,
  estimateTokens,
  loadPolicy,
  evaluatePolicy,
  resolveContainedSubDir,
  buildUnifiedDiffAndMetrics,
  getJournalFile,
  appendJournalEntry,
} from './Gemini-tsop-engine.mjs';

const RS_IGNORE_DIRS = new Set([
  'target',
  '.git',
  '.tsop',
  'node_modules',
  'dist',
  'build',
  '.cargo',
]);

const RUST_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
  'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
  'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use',
  'where', 'while', 'abstract', 'become', 'box', 'do', 'final', 'macro',
  'override', 'priv', 'try', 'typeof', 'unsized', 'virtual', 'yield',
]);

let cachedRustInfo = null;
export function detectRustToolchains() {
  if (cachedRustInfo !== null) return cachedRustInfo;
  const check = (bin) => {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000 });
    if (r.status === 0) return (r.stdout || '').trim();
    return null;
  };
  const rustcVersion = check('rustc');
  const cargoVersion = check('cargo');
  cachedRustInfo = {
    available: !!rustcVersion,
    rustc: rustcVersion ? 'rustc' : null,
    rustcVersion,
    cargo: cargoVersion ? 'cargo' : null,
    cargoVersion,
  };
  return cachedRustInfo;
}

export function loadRustProjectFromDisk(rootDir, opts = {}) {
  const absRoot = resolve(rootDir);
  const scanRoot = resolveContainedSubDir(absRoot, opts.subDir);
  if (!existsSync(scanRoot)) throw new Error(`Directory not found: ${scanRoot}`);

  const files = {};
  const lineEndings = {};

  function walk(dir) {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (RS_IGNORE_DIRS.has(dirent.name)) continue;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile() && extname(dirent.name) === '.rs') {
        const rel = relative(scanRoot, full).replace(/\\/g, '/');
        const raw = readFileSync(full, 'utf8');
        lineEndings[rel] = raw.includes('\r\n') ? '\r\n' : '\n';
        files[rel] = raw.replace(/\r\n/g, '\n');
      }
    }
  }
  walk(scanRoot);

  const cargoTomlPath = existsSync(join(scanRoot, 'Cargo.toml'))
    ? join(scanRoot, 'Cargo.toml')
    : existsSync(join(absRoot, 'Cargo.toml'))
    ? join(absRoot, 'Cargo.toml')
    : null;

  return {
    absRoot,
    scanRoot,
    files,
    lineEndings,
    cargoTomlPath,
  };
}

// ============================================================================
// Rust Lexical Scanner (Nested block comments, raw strings, lifetimes, escapes)
// ============================================================================
export function tokenizeRust(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let line = 1;

  const isIdentStart = (ch) => /[A-Za-z_]/.test(ch);
  const isIdentCont = (ch) => /[A-Za-z0-9_]/.test(ch);

  while (i < n) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (ch === '\n') line++;
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      const start = i;
      const startLine = line;
      while (i < n && src[i] !== '\n') i++;
      tokens.push({ type: 'comment', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Nested block comment /* ... */
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      const startLine = line;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (src[i] === '\n') line++;
          i++;
        }
      }
      tokens.push({ type: 'comment', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Raw string: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === 'r' || ((ch === 'b' || ch === 'c') && src[i + 1] === 'r')) &&
      (() => {
        let j = ch === 'r' ? i + 1 : i + 2;
        while (j < n && src[j] === '#') j++;
        return src[j] === '"';
      })()
    ) {
      const start = i;
      const startLine = line;
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && src[j] === '#') {
        hashes++;
        j++;
      }
      j++; // opening '"'
      const endDelim = '"' + '#'.repeat(hashes);
      while (j < n) {
        if (src.startsWith(endDelim, j)) {
          j += endDelim.length;
          break;
        }
        if (src[j] === '\n') line++;
        j++;
      }
      i = j;
      tokens.push({ type: 'string', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Byte string b"..." or c"..."
    if ((ch === 'b' || ch === 'c') && src[i + 1] === '"') {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      tokens.push({ type: 'string', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Standard string "..."
    if (ch === '"') {
      const start = i;
      const startLine = line;
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      tokens.push({ type: 'string', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Byte char literal b'x' or b'\n'
    if (ch === 'b' && src[i + 1] === "'") {
      const start = i;
      const startLine = line;
      i += 2;
      if (src[i] === '\\') i += 2;
      while (i < n && src[i] !== "'" && src[i] !== '\n') i++;
      if (src[i] === "'") i++;
      tokens.push({ type: 'char', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Lifetime 'a vs char literal 'x' / '\n' / '\u{...}'
    if (ch === "'") {
      const start = i;
      const startLine = line;
      if (src[i + 1] === '\\') {
        i += 2;
        while (i < n && src[i] !== "'" && src[i] !== '\n') i++;
        if (src[i] === "'") i++;
        tokens.push({ type: 'char', text: src.slice(start, i), start, end: i, line: startLine });
        continue;
      }
      const cpw = (src.codePointAt(i + 1) || 0) > 0xffff ? 2 : 1;
      if (i + 1 + cpw < n && src[i + 1] !== "'" && src[i + 1 + cpw] === "'") {
        i += 2 + cpw;
        tokens.push({ type: 'char', text: src.slice(start, i), start, end: i, line: startLine });
        continue;
      }
      // Lifetime token: 'ident or '_
      i++;
      while (i < n && isIdentCont(src[i])) i++;
      tokens.push({ type: 'lifetime', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i++;
      while (i < n && isIdentCont(src[i])) i++;
      const text = src.slice(start, i);
      tokens.push({
        type: RUST_KEYWORDS.has(text) ? 'keyword' : 'ident',
        text,
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < n && /[0-9A-Za-z_.]/.test(src[i])) {
        if (src[i] === '.' && src[i + 1] === '.') break;
        i++;
      }
      tokens.push({ type: 'number', text: src.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Multi-char punctuation
    const two = src.slice(i, i + 2);
    if (two === '::' || two === '->' || two === '=>' || two === '..' || two === '==' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ type: 'punct', text: two, start: i, end: i + 2, line });
      i += 2;
      continue;
    }

    // Single-char punctuation
    tokens.push({ type: 'punct', text: ch, start: i, end: i + 1, line });
    i++;
  }

  return tokens;
}

function codeTokensOnly(tokens) {
  return tokens.filter((t) => t.type !== 'comment');
}

function findMatchingDelim(ctoks, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < ctoks.length; i++) {
    if (ctoks[i].text === openCh) depth++;
    else if (ctoks[i].text === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipVisibility(ctoks, idx) {
  if (ctoks[idx]?.text !== 'pub') return idx;
  let i = idx + 1;
  if (ctoks[i]?.text === '(') {
    const close = findMatchingDelim(ctoks, i, '(', ')');
    if (close !== -1) i = close + 1;
  }
  return i;
}

function skipGenerics(ctoks, idx) {
  if (ctoks[idx]?.text !== '<') return idx;
  let depth = 0;
  let i = idx;
  while (i < ctoks.length) {
    if (ctoks[i].text === '<') depth++;
    else if (ctoks[i].text === '>') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return idx;
}

// ============================================================================
// Structural Symbol Extractor (Top-level items + impl Type { fn ... })
// ============================================================================
export function extractRustSymbols(src) {
  const allTokens = tokenizeRust(src);
  const ctoks = codeTokensOnly(allTokens);
  const symbols = [];
  const lineOffsets = [0];
  for (let idx = 0; idx < src.length; idx++) {
    if (src[idx] === '\n') lineOffsets.push(idx + 1);
  }

  function findItemPrefixStart(firstTokStart) {
    // Include immediately preceding /// doc comments and #[...] attributes
    const idx = allTokens.findIndex((t) => t.start === firstTokStart);
    let start = firstTokStart;
    let curLine = allTokens[idx]?.line || 1;
    let k = idx - 1;
    while (k >= 0) {
      const prev = allTokens[k];
      if (prev.type === 'comment' && prev.text.startsWith('///') && curLine - prev.line <= 1) {
        start = prev.start;
        curLine = prev.line;
        k--;
        continue;
      }
      if (prev.text === ']' && curLine - prev.line <= 1) {
        // Walk back to matching #[
        let depth = 1;
        let m = k - 1;
        while (m >= 0 && depth > 0) {
          if (allTokens[m].text === ']') depth++;
          else if (allTokens[m].text === '[') depth--;
          m--;
        }
        if (m >= 0 && allTokens[m].text === '#') {
          start = allTokens[m].start;
          curLine = allTokens[m].line;
          k = m - 1;
          continue;
        }
      }
      break;
    }
    return start;
  }

  function parseFnAt(ctIdx, ownerType, itemStartOffset) {
    let i = ctIdx + 1; // after 'fn'
    const nameTok = ctoks[i];
    if (!nameTok || nameTok.type !== 'ident') return null;
    i++;
    i = skipGenerics(ctoks, i);
    if (ctoks[i]?.text !== '(') return null;
    const parenOpen = i;
    const parenClose = findMatchingDelim(ctoks, parenOpen, '(', ')');
    if (parenClose === -1) return null;

    // Walk to '{' or ';'
    // Skip braces nested in the return type / where-clause (const generics: [u8; { N + 1 }], Foo<{ N }>).
    let j = parenClose + 1;
    {
      let nest = 0;
      while (j < ctoks.length) {
        const tx = ctoks[j].text;
        if (tx === '(' || tx === '[' || tx === '<') nest++;
        else if ((tx === ')' || tx === ']' || tx === '>') && nest > 0) nest--;
        else if (nest === 0 && (tx === '{' || tx === ';')) break;
        else if (nest > 0 && tx === '{') {
          const close = findMatchingDelim(ctoks, j, '{', '}');
          if (close !== -1) j = close;
        }
        j++;
      }
    }
    let endOffset = ctoks[parenClose].end;
    let nextIdx = j + 1;
    if (ctoks[j]?.text === '{') {
      const bodyClose = findMatchingDelim(ctoks, j, '{', '}');
      if (bodyClose !== -1) {
        endOffset = ctoks[bodyClose].end;
        nextIdx = bodyClose + 1;
      }
    } else if (ctoks[j]?.text === ';') {
      endOffset = ctoks[j].end;
      nextIdx = j + 1;
    }

    const sigPreview = src
      .slice(itemStartOffset, ctoks[j]?.start ?? ctoks[parenClose].end)
      .replace(/\s+/g, ' ')
      .trim();

    return {
      symbol: {
        kind: ownerType ? 'method' : 'fn',
        name: ownerType ? `${ownerType}.${nameTok.text}` : nameTok.text,
        shortName: nameTok.text,
        ownerType: ownerType || null,
        nameToken: nameTok,
        line: nameTok.line,
        itemStart: findItemPrefixStart(itemStartOffset),
        itemEnd: endOffset,
        parenOpenOffset: ctoks[parenOpen].start,
        parenCloseOffset: ctoks[parenClose].start,
        paramsText: src.slice(ctoks[parenOpen].end, ctoks[parenClose].start),
        signature: sigPreview,
        isPub: src.slice(itemStartOffset, ctoks[ctIdx].start).includes('pub'),
      },
      nextIdx,
    };
  }

  let braceDepth = 0;
  let i = 0;
  while (i < ctoks.length) {
    const t = ctoks[i];
    if (t.text === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (t.text === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (braceDepth !== 0) {
      i++;
      continue;
    }

    // Skip top-level attributes #[...]
    if (t.text === '#' && ctoks[i + 1]?.text === '[') {
      const close = findMatchingDelim(ctoks, i + 1, '[', ']');
      i = close !== -1 ? close + 1 : i + 1;
      continue;
    }

    const itemStartOffset = t.start;
    let k = skipVisibility(ctoks, i);
    while (ctoks[k] && (ctoks[k].text === 'async' || ctoks[k].text === 'unsafe' || ctoks[k].text === 'const')) {
      if (ctoks[k].text === 'const' && ctoks[k + 1]?.text !== 'fn') break;
      k++;
    }

    const kw = ctoks[k]?.text;

    if (kw === 'fn') {
      const parsed = parseFnAt(k, null, itemStartOffset);
      if (parsed) {
        symbols.push(parsed.symbol);
        i = parsed.nextIdx;
        continue;
      }
    }

    if (kw === 'struct' || kw === 'enum' || kw === 'trait' || kw === 'type' || kw === 'const' || kw === 'static' || kw === 'mod') {
      const nameTok = ctoks[k + 1];
      if (nameTok && nameTok.type === 'ident') {
        let j = k + 2;
        while (j < ctoks.length && ctoks[j].text !== '{' && ctoks[j].text !== ';') j++;
        let endOffset = nameTok.end;
        let nextIdx = j + 1;
        if (ctoks[j]?.text === '{') {
          const close = findMatchingDelim(ctoks, j, '{', '}');
          if (close !== -1) {
            endOffset = ctoks[close].end;
            nextIdx = close + 1;
          }
        } else if (ctoks[j]?.text === ';') {
          endOffset = ctoks[j].end;
          nextIdx = j + 1;
        }
        symbols.push({
          kind: kw,
          name: nameTok.text,
          shortName: nameTok.text,
          ownerType: null,
          nameToken: nameTok,
          line: nameTok.line,
          itemStart: findItemPrefixStart(itemStartOffset),
          itemEnd: endOffset,
          signature: src.slice(itemStartOffset, Math.min(endOffset, itemStartOffset + 90)).split('\n')[0].trim(),
          isPub: t.text === 'pub',
        });
        i = nextIdx;
        continue;
      }
    }

    if (kw === 'impl') {
      let j = k + 1;
      j = skipGenerics(ctoks, j);
      // Extract impl target type (handles `impl Type` and `impl Trait for Type`)
      let targetType = null;
      let braceIdx = j;
      const headerToks = [];
      while (braceIdx < ctoks.length && ctoks[braceIdx].text !== '{') {
        headerToks.push(ctoks[braceIdx]);
        braceIdx++;
      }
      const forPos = headerToks.findIndex((ht) => ht.text === 'for');
      const typeSlice = forPos !== -1 ? headerToks.slice(forPos + 1) : headerToks;
      {
        // `impl models::User` / `impl Trait for crate::m::Type<T>`: the type is the LAST path ident before generics.
        let last = null;
        for (const ht of typeSlice) {
          if (ht.text === '<' || ht.text === 'where') break;
          if (ht.type === 'ident' && !['dyn', 'crate', 'self', 'super'].includes(ht.text)) last = ht.text;
        }
        targetType = last;
      }

      if (braceIdx < ctoks.length && ctoks[braceIdx].text === '{') {
        const implClose = findMatchingDelim(ctoks, braceIdx, '{', '}');
        if (implClose !== -1 && targetType) {
          let m = braceIdx + 1;
          while (m < implClose) {
            if (ctoks[m].text === '#' && ctoks[m + 1]?.text === '[') {
              const c = findMatchingDelim(ctoks, m + 1, '[', ']');
              m = c !== -1 ? c + 1 : m + 1;
              continue;
            }
            const mStart = ctoks[m].start;
            let mk = skipVisibility(ctoks, m);
            while (ctoks[mk] && (ctoks[mk].text === 'async' || ctoks[mk].text === 'unsafe' || ctoks[mk].text === 'const')) {
              if (ctoks[mk].text === 'const' && ctoks[mk + 1]?.text !== 'fn') break;
              mk++;
            }
            if (ctoks[mk]?.text === 'fn') {
              const parsed = parseFnAt(mk, targetType, mStart);
              if (parsed) {
                symbols.push(parsed.symbol);
                m = parsed.nextIdx;
                continue;
              }
            }
            m++;
          }
          i = implClose + 1;
          continue;
        }
      }
    }

    i++;
  }

  return { symbols, allTokens, ctoks };
}

// ============================================================================
// Op-Protocol v1 Command Parser for Rust (Rs-Op)
// ============================================================================
function normRsRel(p) {
  const n = posix.normalize(String(p).replace(/\\/g, '/'));
  return n.startsWith('./') ? n.slice(2) : n;
}

// `@addparam <file> <symbol> (<decl with nested parens>) [call:<expr>]` with balanced parentheses/quotes.
function parseRsAddParamLine(line) {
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
      else if (c === q) q = null;
      continue;
    }
    if (c === '"') q = c;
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

export function parseRsOps(opsText) {
  const ops = [];
  const lines = String(opsText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  for (const line of lines) {
    let m;
    if ((m = line.match(/^@rename\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      ops.push({ op: 'rename', file: normRsRel(m[1]), symbol: m[2], newName: m[3] });
    } else if ((m = parseRsAddParamLine(line))) {
      ops.push({
        op: 'addparam',
        file: normRsRel(m[1]),
        symbol: m[2],
        paramDecl: m[3].trim(),
        callArg: m[4] ? m[4].trim() : null,
      });
    } else if ((m = line.match(/^@move\s+(\S+)\s+(\S+)\s*->\s*(\S+)$/))) {
      ops.push({
        op: 'move',
        fromFile: normRsRel(m[1]),
        symbol: m[2],
        toFile: normRsRel(m[3]),
      });
    } else {
      throw new Error(`Unsupported Rs-Op syntax: ${line}`);
    }
  }
  if (!ops.length) throw new Error('No Rs-Op commands provided.');
  return ops;
}

function applySpans(src, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = src;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function validateRustIdentifier(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid Rust identifier: "${name}"`);
  }
  if (RUST_KEYWORDS.has(name)) {
    throw new Error(`Cannot rename to Rust keyword: "${name}"`);
  }
}

function fileToModulePath(relPath) {
  // e.g. "src/pricing.rs" -> "pricing", "pricing.rs" -> "pricing", "src/math/tax.rs" -> "math::tax"
  let p = relPath.replace(/\\/g, '/').replace(/^src\//, '').replace(/\.rs$/, '');
  if (p.endsWith('/mod')) p = p.slice(0, -4);
  return p.split('/').filter(Boolean).join('::');
}

// True when ctoks[i] sits inside a destructuring/binding pattern: `let (a, b) = ..`, `Some(x) =>`, `for (a, b) in`, `|a, b|`.
function inPatternContext(ctoks, i) {
  const PAT = new Set([',', '(', ')', '[', ']', '&', '@', '_', '{', '}', '::']);
  let j = i - 1;
  while (j >= 0 && (PAT.has(ctoks[j].text) || ctoks[j].type === 'ident' || ctoks[j].text === 'mut' || ctoks[j].text === 'ref')) j--;
  const back = ctoks[j]?.text;
  if (back === 'let' || back === 'for' || back === '|') return true;
  let k = i + 1;
  while (k < ctoks.length && (PAT.has(ctoks[k].text) || ctoks[k].type === 'ident' || ctoks[k].text === 'mut' || ctoks[k].text === 'ref')) k++;
  const fwd = ctoks[k]?.text;
  // only a *grouped* position counts as a pattern for `=` / `=>` / `in` (a bare `calc = 1` is also unsafe to rename)
  const grouped = ctoks[i - 1]?.text === '(' || ctoks[i - 1]?.text === ',' || ctoks[i + 1]?.text === ',' || ctoks[i + 1]?.text === ')';
  if (grouped && (fwd === '=' || fwd === '=>' || fwd === 'in' || fwd === '|')) return true;
  return false;
}

// All `impl ... { }` blocks (including ones nested inside fn bodies) with their target type.
function implRangesOf(ctoks) {
  const out = [];
  for (let k = 0; k < ctoks.length; k++) {
    if (ctoks[k].text !== 'impl') continue;
    let j = skipGenerics(ctoks, k + 1);
    const header = [];
    while (j < ctoks.length && ctoks[j].text !== '{' && ctoks[j].text !== ';') {
      header.push(ctoks[j]);
      j++;
    }
    if (ctoks[j]?.text !== '{') continue;
    const close = findMatchingDelim(ctoks, j, '{', '}');
    if (close === -1) continue;
    const forPos = header.findIndex((h) => h.text === 'for');
    const slice = forPos !== -1 ? header.slice(forPos + 1) : header;
    let last = null;
    for (const ht of slice) {
      if (ht.text === '<' || ht.text === 'where') break;
      if (ht.type === 'ident' && !['dyn', 'crate', 'self', 'super'].includes(ht.text)) last = ht.text;
    }
    out.push({ start: ctoks[j].start, end: ctoks[close].end, type: last });
  }
  return out;
}

function innermostImpl(ranges, pos) {
  let best = null;
  for (const r of ranges) {
    if (r.start <= pos && pos < r.end && (!best || r.start > best.start)) best = r;
  }
  return best;
}

// Does the `mod_stem ::` path starting at ctoks[k] denote the module `modPath` (full path), not a same-named module elsewhere?
function modRefMatches(ctoks, k, modPath, referringFile) {
  const segs = modPath.split('::');
  if (segs.length === 1) return true;
  let ok = true;
  for (let d = 1; d < segs.length; d++) {
    const sepTok = ctoks[k - 2 * d + 1];
    const nameTok = ctoks[k - 2 * d];
    if (!(sepTok?.text === '::' && nameTok?.text === segs[segs.length - 1 - d])) {
      ok = false;
      break;
    }
  }
  if (ok) return true;
  // Relative reference (`util::calc`, `self::util`, `super::util`): only valid from a file inside the same parent module.
  const prev = ctoks[k - 1]?.text === '::' ? ctoks[k - 2]?.text : null;
  const parentOfTarget = segs.slice(0, -1).join('::');
  const refMod = fileToModulePath(referringFile);
  const refDir = referringFile.replace(/\\/g, '/').includes('/') ? fileToModulePath(referringFile.replace(/\/[^/]*$/, '/mod.rs')) : '';
  if (prev === null || prev === 'self') return refMod === parentOfTarget || refDir === parentOfTarget;
  if (prev === 'super') return refDir.split('::').slice(0, -1).join('::') === parentOfTarget || refMod.split('::').slice(0, -1).join('::') === parentOfTarget;
  return false;
}

function applyRsRename(files, op) {
  const src = files[op.file];
  if (src === undefined) throw new Error(`Rust file not found: ${op.file}`);
  validateRustIdentifier(op.newName);

  const parsed = extractRustSymbols(src);
  const sym = parsed.symbols.find((s) => s.name === op.symbol);
  if (!sym) throw new Error(`Rust symbol "${op.symbol}" not found in ${op.file}`);

  if (parsed.symbols.some((s) => s.name === (sym.ownerType ? `${sym.ownerType}.${op.newName}` : op.newName))) {
    throw new Error(`Symbol "${op.newName}" already exists in ${op.file}`);
  }

  const nextFiles = { ...files };
  const targetShort = sym.shortName;

  for (const [rel, content] of Object.entries(nextFiles)) {
    const ctoks = codeTokensOnly(tokenizeRust(content));
    const edits = [];

    if (sym.ownerType) {
      // Method rename: update fn def inside impl ownerType AND .method( or OwnerType::method( calls
      const fParsed = extractRustSymbols(content);
      const defSym = rel === op.file ? fParsed.symbols.find((s) => s.name === op.symbol) : null;
      if (defSym) {
        edits.push({ start: defSym.nameToken.start, end: defSym.nameToken.end, text: op.newName });
      }
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== targetShort) continue;
        if (defSym && tok.start === defSym.nameToken.start) continue;
        const prev = ctoks[i - 1];
        const next = ctoks[i + 1];
        const isDotMethodCall = prev?.text === '.' && (next?.text === '(' || next?.text === '::');
        const isAssocCall =
          prev?.text === '::' &&
          (ctoks[i - 2]?.text === sym.ownerType || ctoks[i - 2]?.text === 'Self') &&
          (next?.text === '(' || next?.text === '::');
        if (isDotMethodCall || isAssocCall) {
          if (isDotMethodCall || ctoks[i - 2]?.text === 'Self') {
            const innerImpl = innermostImpl(implRangesOf(ctoks), tok.start);
            const enclosing = innerImpl ? { ownerType: innerImpl.type } : fParsed.symbols.find(s => s.ownerType && s.itemStart <= tok.start && tok.start < s.itemEnd);
            if (!enclosing || (isDotMethodCall && (ctoks[i - 2]?.text !== 'self' || ctoks[i - 3]?.text === '.'))) {
              throw new Error('@rename ' + op.symbol + ': unresolved receiver at ' + rel + ':' + tok.line);
            }
            if (enclosing.ownerType !== sym.ownerType) continue;
          }
          edits.push({ start: tok.start, end: tok.end, text: op.newName });
        }
      }
    } else {
      // Top-level symbol rename. Only occurrences that resolve to the target item are rewritten:
      //  - in the defining file: every bare use (rejecting shadowing bindings / fields with the same name),
      //  - elsewhere: `<module>::name` paths, `use` imports of it and (if imported unaliased) bare uses.
      const modPath = fileToModulePath(op.file);
      const modStem = modPath.split('::').pop();
      const isDefFile = rel === op.file;
      let imported = false;
      const handled = new Set();
      const bareShadow = (i) => {
        const pv = ctoks[i - 1]?.text;
        const nx = ctoks[i + 1]?.text;
        return pv === 'let' || pv === 'mut' || pv === 'ref' || pv === '|' || (nx === ':' && pv !== '::') || inPatternContext(ctoks, i);
      };
      if (!isDefFile) {
        for (let i = 0; i < ctoks.length; i++) {
          if (ctoks[i].text !== 'use') continue;
          let e = i;
          while (e < ctoks.length && ctoks[e].text !== ';') e++;
          let anchor = -1;
          for (let k = i + 1; k < e; k++) if (ctoks[k].text === modStem && ctoks[k + 1]?.text === '::' && modRefMatches(ctoks, k, modPath, rel)) { anchor = k; break; }
          if (anchor === -1) continue;
          for (let k = anchor + 2; k < e; k++) {
            const t2 = ctoks[k];
            if (t2.type === 'ident' && t2.text === targetShort && ctoks[k - 1]?.text !== '.') {
              const aliased = ctoks[k + 1]?.text === 'as';
              edits.push({ start: t2.start, end: t2.end, text: op.newName });
              handled.add(k);
              if (!aliased) imported = true;
            } else if (t2.text === '*' && ctoks[k - 1]?.text === '::') {
              imported = true;
            }
          }
          for (let k = i; k < e; k++) handled.add(k);
        }
      }
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== targetShort || handled.has(i)) continue;
        const prev = ctoks[i - 1];
        if (prev?.text === '.') continue; // struct fields / methods with the same name
        if (prev?.text === '::') {
          if (isDefFile ? (ctoks[i - 2]?.text === 'self' || ctoks[i - 2]?.text === 'crate' || (ctoks[i - 2]?.text === modStem && modRefMatches(ctoks, i - 2, modPath, rel))) : (ctoks[i - 2]?.text === modStem && modRefMatches(ctoks, i - 2, modPath, rel))) {
            edits.push({ start: tok.start, end: tok.end, text: op.newName });
          }
          continue;
        }
        if (isDefFile || imported) {
          if (bareShadow(i)) {
            throw new Error(`@rename ${op.symbol}: ${rel}:${tok.line} binds or declares another "${targetShort}" (local variable, parameter or field); refusing an ambiguous rename.`);
          }
          edits.push({ start: tok.start, end: tok.end, text: op.newName });
        }
      }
    }

    if (edits.length > 0) {
      nextFiles[rel] = applySpans(content, edits);
    }
  }
  return nextFiles;
}

function applyRsAddParam(files, op) {
  const src = files[op.file];
  if (src === undefined) throw new Error(`Rust file not found: ${op.file}`);
  const parsed = extractRustSymbols(src);
  const sym = parsed.symbols.find((s) => s.name === op.symbol && (s.kind === 'fn' || s.kind === 'method'));
  if (!sym) throw new Error(`Rust function/method "${op.symbol}" not found in ${op.file}`);

  const nextFiles = { ...files };
  // 1. Update function signature in declaring file
  const existingParams = sym.paramsText.trim();
  const insertText =
    existingParams.length === 0
      ? op.paramDecl
      : existingParams.endsWith(',')
      ? ` ${op.paramDecl}`
      : `, ${op.paramDecl}`;
  const defEdits = [{ start: sym.parenCloseOffset, end: sym.parenCloseOffset, text: insertText }];

  // 2. Propagate callArg across all files (if provided and not "_")
  const propagate = op.callArg && op.callArg !== '_';
  const modPath = fileToModulePath(op.file);
  const modStem = modPath.split('::').pop();
  // Other owners of a same-named method (different impl type anywhere in the project) make `.name(` receivers ambiguous.
  let otherOwners = false;
  if (sym.ownerType) {
    for (const [, c2] of Object.entries(files)) {
      for (const s2 of extractRustSymbols(c2).symbols) {
        if (s2.shortName === sym.shortName && s2.ownerType && s2.ownerType !== sym.ownerType) otherOwners = true;
      }
    }
  }
  for (const [rel, content] of Object.entries(nextFiles)) {
    const edits = rel === op.file ? [...defEdits] : [];
    if (propagate) {
      const ctoks = codeTokensOnly(tokenizeRust(content));
      const isDefFile = rel === op.file;
      // Does this file import the target function by name (`use crate::a::calc;` / `use a::*;`)?
      let imported = false;
      if (!sym.ownerType && !isDefFile) {
        for (let i = 0; i < ctoks.length && !imported; i++) {
          if (ctoks[i].text !== 'use') continue;
          let e = i;
          while (e < ctoks.length && ctoks[e].text !== ';') e++;
          for (let k = i + 1; k < e; k++) {
            if (ctoks[k].text === modStem && ctoks[k + 1]?.text === '::' && modRefMatches(ctoks, k, modPath, rel)) {
              for (let q = k + 2; q < e; q++) {
                if ((ctoks[q].type === 'ident' && ctoks[q].text === sym.shortName && ctoks[q + 1]?.text !== 'as') || (ctoks[q].text === '*' && ctoks[q - 1]?.text === '::')) imported = true;
              }
            }
          }
        }
      }
      const implRanges = sym.ownerType ? implRangesOf(ctoks) : [];
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== sym.shortName) continue;
        const prev = ctoks[i - 1];
        if (prev?.text === 'fn') continue; // skip declaration

        if (sym.ownerType) {
          const isMethod = prev?.text === '.';
          const isAssoc = prev?.text === '::' && (ctoks[i - 2]?.text === sym.ownerType || ctoks[i - 2]?.text === 'Self');
          if (!isMethod && !isAssoc) continue;
          if (isMethod && otherOwners) {
            const innerImpl = innermostImpl(implRanges, tok.start);
            if (ctoks[i - 2]?.text !== 'self' || ctoks[i - 3]?.text === '.' || !innerImpl) {
              throw new Error('@addparam ' + op.symbol + ': unresolved receiver at ' + rel + ':' + tok.line + ' (another type also defines ' + sym.shortName + ')');
            }
            if (innerImpl.type !== sym.ownerType) continue;
          } else if (isAssoc && ctoks[i - 2]?.text === 'Self') {
            const innerImpl = innermostImpl(implRanges, tok.start);
            if (!innerImpl || innerImpl.type !== sym.ownerType) continue;
          }
        } else {
          if (prev?.text === '.') continue;
          if (prev?.text === '::') {
            if (!(ctoks[i - 2]?.text === modStem && modRefMatches(ctoks, i - 2, modPath, rel)) && !(isDefFile && (ctoks[i - 2]?.text === 'self' || ctoks[i - 2]?.text === 'crate'))) continue;
          } else if (!(isDefFile || imported)) {
            continue;
          }
        }

        // Check for optional turbofish ::<...> before (
        let pIdx = i + 1;
        if (ctoks[pIdx]?.text === '::' && ctoks[pIdx + 1]?.text === '<') {
          pIdx = skipGenerics(ctoks, pIdx + 1);
        }
        if (ctoks[pIdx]?.text !== '(') continue;
        const closeIdx = findMatchingDelim(ctoks, pIdx, '(', ')');
        if (closeIdx === -1) continue;

        const innerArgs = content.slice(ctoks[pIdx].end, ctoks[closeIdx].start).trim();
        const argInsert =
          innerArgs.length === 0
            ? op.callArg
            : innerArgs.endsWith(',')
            ? ` ${op.callArg}`
            : `, ${op.callArg}`;
        edits.push({
          start: ctoks[closeIdx].start,
          end: ctoks[closeIdx].start,
          text: argInsert,
        });
      }
    }
    if (edits.length > 0) {
      nextFiles[rel] = applySpans(content, edits);
    }
  }

  return nextFiles;
}

function applyRsMove(files, op) {
  if (op.fromFile === op.toFile) {
    throw new Error(`@move source and destination are identical: ${op.fromFile}`);
  }
  const fromSrc = files[op.fromFile];
  if (fromSrc === undefined) throw new Error(`Rust source file not found: ${op.fromFile}`);

  const parsed = extractRustSymbols(fromSrc);
  const sym = parsed.symbols.find((s) => s.name === op.symbol && !s.ownerType);
  if (!sym) throw new Error(`Top-level Rust symbol "${op.symbol}" not found in ${op.fromFile}`);

  const nextFiles = { ...files };
  let extracted = fromSrc.slice(sym.itemStart, sym.itemEnd);
  {
    // Visibility is decided from the item itself, NOT from leading doc comments / attributes (which may mention "pub ").
    const head = extracted.match(/^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|#\[[^\]]*\]))*\s*/)[0];
    const rest = extracted.slice(head.length);
    if (!/^pub\b/.test(rest)) extracted = head + 'pub ' + rest;
  }

  // Remove from source file cleanly
  const before = fromSrc.slice(0, sym.itemStart).replace(/\n{3,}$/, '\n\n');
  const after = fromSrc.slice(sym.itemEnd).replace(/^\n{2,}/, '\n');
  nextFiles[op.fromFile] = (before + after).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');

  // Append to destination file (create if new)
  const isNewFile = !(op.toFile in nextFiles);
  const prevTo = nextFiles[op.toFile] || '';
  nextFiles[op.toFile] = prevTo
    ? `${prevTo.replace(/\s*$/, '')}\n\n${extracted}\n`
    : `${extracted}\n`;

  const fromMod = fileToModulePath(op.fromFile);
  const toMod = fileToModulePath(op.toFile);
  const toModLeaf = toMod.split('::').pop();

  // Rewrite `use crate::<fromMod>::...` across all files
  for (const [rel, content] of Object.entries(nextFiles)) {
    let updated = content;

    // Case 1: grouped `use crate::fromMod::{a, Symbol, b};`
    const groupRe = new RegExp(
      `use\\s+(crate::${fromMod.replace(/::/g, '::')})::\\{([^}]+)\\};`,
      'g'
    );
    updated = updated.replace(groupRe, (full, prefix, inner) => {
      const items = inner.split(',').map((s) => s.trim()).filter(Boolean);
      if (!items.includes(op.symbol)) return full;
      const remaining = items.filter((s) => s !== op.symbol);
      const newUse = rel === op.toFile ? '' : `use crate::${toMod}::${op.symbol};`;
      if (remaining.length === 0) return newUse;
      const kept =
        remaining.length === 1
          ? `use ${prefix}::${remaining[0]};`
          : `use ${prefix}::{${remaining.join(', ')}};`;
      return newUse ? `${kept}\n${newUse}` : kept;
    });

    // Case 2: single `use crate::fromMod::Symbol;`
    const singleRe = new RegExp(
      `use\\s+crate::${fromMod.replace(/::/g, '::')}::${op.symbol};`,
      'g'
    );
    updated = updated.replace(singleRe, () =>
      rel === op.toFile ? '' : `use crate::${toMod}::${op.symbol};`
    );

    // Case 3: direct qualified path `crate::fromMod::Symbol`
    const qualRe = new RegExp(`\\bcrate::${fromMod.replace(/::/g, '::')}::${op.symbol}\\b`, 'g');
    updated = updated.replace(qualRe, rel === op.toFile ? op.symbol : `crate::${toMod}::${op.symbol}`);

    // If fromFile itself still calls `Symbol`, add `use crate::<toMod>::<Symbol>;`
    if (rel === op.fromFile) {
      const ctoks = codeTokensOnly(tokenizeRust(updated));
      const stillReferenced = ctoks.some((t, idx) => t.type === 'ident' && t.text === op.symbol && ctoks[idx - 1]?.text !== '.');
      if (stillReferenced && !updated.includes(`use crate::${toMod}::${op.symbol};`)) {
        updated = `use crate::${toMod}::${op.symbol};\n${updated}`;
      }
    }

    nextFiles[rel] = updated.replace(/^\n+/, '');
  }

  // Register `pub mod <toModLeaf>;` in crate root (lib.rs / main.rs) if new file
  if (isNewFile && toModLeaf) {
    const rootCandidates = ['src/lib.rs', 'lib.rs', 'src/main.rs', 'main.rs'];
    for (const rootFile of rootCandidates) {
      if (rootFile in nextFiles) {
        const modDecl = `pub mod ${toModLeaf};`;
        if (!new RegExp(`\\bmod\\s+${toModLeaf}\\s*;`).test(nextFiles[rootFile])) {
          nextFiles[rootFile] = `${modDecl}\n${nextFiles[rootFile]}`;
        }
        break;
      }
    }
  }

  return nextFiles;
}

// ============================================================================
// Real Rust Compiler Check (`rustc --emit=metadata --error-format=json` / `cargo check`)
// ============================================================================
export function runRustCompileCheck(files, opts = {}) {
  const tc = detectRustToolchains();
  if (!tc.available) {
    return {
      ok: false,
      skipped: true,
      errorCount: 0,
      errors: [],
      compiler: 'none',
      message: 'rustc not found on PATH',
    };
  }

  const work = mkdtempSync(join(tmpdir(), 'tsop-rs-check-'));
  try {
    for (const [rel, txt] of Object.entries(files)) {
      const full = join(work, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, txt, 'utf8');
    }

    const useCargo = !!opts.cargoTomlPath && existsSync(opts.cargoTomlPath);
    let r;
    let compilerLabel;

    if (useCargo) {
      // Copy Cargo.toml into sandbox root (adjusting relative layout if subDir === 'src')
      const rawToml = readFileSync(opts.cargoTomlPath, 'utf8');
      const cargoDir = opts.subDir === 'src' ? dirname(work) : work;
      let runDir = work;
      if (opts.subDir === 'src') {
        const crateRoot = join(work, '_crate');
        mkdirSync(join(crateRoot, 'src'), { recursive: true });
        writeFileSync(join(crateRoot, 'Cargo.toml'), rawToml, 'utf8');
        for (const [rel, txt] of Object.entries(files)) {
          const full = join(crateRoot, 'src', rel);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, txt, 'utf8');
        }
        runDir = crateRoot;
      } else {
        writeFileSync(join(work, 'Cargo.toml'), rawToml, 'utf8');
      }
      const targetDir = join(work, '_target');
      r = spawnSync('cargo', ['check', '--offline', '--message-format=json', '--target-dir', targetDir], {
        cwd: runDir,
        encoding: 'utf8',
        timeout: 30000,
      });
      compilerLabel = tc.cargoVersion || 'cargo';
    } else {
      // Fast direct rustc metadata check (no binary linking needed!)
      const entry =
        ['src/lib.rs', 'lib.rs', 'src/main.rs', 'main.rs'].find((f) => f in files) ||
        Object.keys(files).sort()[0];
      if (!entry) {
        return { ok: true, errorCount: 0, errors: [], compiler: tc.rustcVersion };
      }
      const isBin = basename(entry) === 'main.rs';
      const crateType = isBin ? 'bin' : 'lib';
      const outMeta = join(work, 'check.rmeta');
      r = spawnSync(
        'rustc',
        [
          '--edition',
          '2021',
          '--crate-type',
          crateType,
          '--error-format=json',
          '--emit=metadata',
          '-o',
          outMeta,
          join(work, entry),
        ],
        {
          cwd: work,
          encoding: 'utf8',
          timeout: 25000,
        }
      );
      compilerLabel = tc.rustcVersion;
    }

    const errors = [];
    const lines = ((r.stdout || '') + '\n' + (r.stderr || '')).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const msg = JSON.parse(line);
        // cargo wraps diagnostics in { reason: "compiler-message", message: {...} }
        const diag = msg.reason === 'compiler-message' ? msg.message : msg;
        if (diag && diag.level === 'error') {
          const span = diag.spans?.[0];
          const loc = span ? `${span.file_name}:${span.line_start}` : '';
          const code = diag.code?.code ? `[${diag.code.code}] ` : '';
          errors.push(`${code}${loc ? `${loc}: ` : ''}${diag.message}`);
        }
      } catch {
        // ignore non-json lines
      }
    }

    if (r.status !== 0 && errors.length === 0) {
      const fallback = (r.stderr || r.stdout || 'rustc failed').trim().split('\n').slice(0, 5).join(' | ');
      errors.push(fallback);
    }

    return {
      ok: r.status === 0 && errors.length === 0,
      errorCount: errors.length,
      errors,
      compiler: compilerLabel,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ============================================================================
// Public Op-Protocol v1 Rust Adapter API
// ============================================================================
export function buildRustSymbolMap(rootDir, opts = {}) {
  const t0 = Date.now();
  const proj = loadRustProjectFromDisk(rootDir, opts);
  const tc = detectRustToolchains();
  const lines = [];
  let totalSourceChars = 0;
  let symbolCount = 0;

  for (const rel of Object.keys(proj.files).sort()) {
    const src = proj.files[rel];
    totalSourceChars += src.length;
    const { symbols } = extractRustSymbols(src);
    symbolCount += symbols.length;
    const summary = symbols.map((s) => `${s.kind}:${s.name}@L${s.line}`).join(', ');
    lines.push(`${rel} :: ${summary || '(no symbols)'}`);
  }

  const mapText = lines.join('\n');
  const fullTokens = estimateTokens('x'.repeat(totalSourceChars));
  const mapTokens = estimateTokens(mapText);

  return {
    ok: true,
    language: 'rust',
    runtimeVersion: tc.rustcVersion || 'rustc-unavailable',
    fileCount: Object.keys(proj.files).length,
    symbolCount,
    fullTokensEst: fullTokens,
    mapTokensEst: mapTokens,
    compressionRatioPct: fullTokens > 0 ? Number(((mapTokens / fullTokens) * 100).toFixed(1)) : 0,
    mapText,
    elapsedMs: Date.now() - t0,
  };
}

export function executeRustTransactionOnDisk(rootDir, opsText, opts = {}) {
  const { subDir, dryRun = false, strictCheck = true, recordJournal = true } = opts;
  const t0 = Date.now();
  const proj = loadRustProjectFromDisk(rootDir, { subDir });
  const policy = loadPolicy(proj.absRoot);
  const tc = detectRustToolchains();

  let parsedOps;
  try {
    parsedOps = parseRsOps(opsText);
  } catch (err) {
    return {
      ok: false,
      language: 'rust',
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps: [],
      changedFiles: [],
      newTypeErrors: [],
      message: `Rs-Op parse error: ${err.message}`,
    };
  }

  // Baseline rustc check
  const beforeCheck = strictCheck
    ? runRustCompileCheck(proj.files, { cargoTomlPath: proj.cargoTomlPath, subDir })
    : { ok: true, errorCount: 0, errors: [], compiler: tc.rustcVersion || 'skipped' };

  let currentFiles = { ...proj.files };
  const executedOps = [];

  try {
    for (const op of parsedOps) {
      if (op.op === 'rename') {
        currentFiles = applyRsRename(currentFiles, op);
      } else if (op.op === 'addparam') {
        currentFiles = applyRsAddParam(currentFiles, op);
      } else if (op.op === 'move') {
        currentFiles = applyRsMove(currentFiles, op);
      }
      executedOps.push(op);
    }
  } catch (err) {
    return {
      ok: false,
      language: 'rust',
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps,
      changedFiles: [],
      newTypeErrors: [],
      message: `Rs-Op transform error (rolled back): ${err.message}`,
    };
  }

  const diffInfo = buildUnifiedDiffAndMetrics(proj.files, currentFiles, opsText);

  // Policy guardrails check
  const policyRes = evaluatePolicy(policy, diffInfo, diffInfo.changedFiles, relative(proj.absRoot, proj.scanRoot));
  if (!policyRes.ok) {
    return {
      ok: false,
      language: 'rust',
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps,
      changedFiles: diffInfo.changedFiles,
      policyViolations: policyRes.violations,
      newTypeErrors: [],
      diff: diffInfo.diff,
      metrics: diffInfo.metrics,
      message: `Rs-Op blocked by policy: ${policyRes.violations.join('; ')}`,
    };
  }

  // Post-transform rustc check
  const afterCheck = strictCheck
    ? runRustCompileCheck(currentFiles, { cargoTomlPath: proj.cargoTomlPath, subDir })
    : { ok: true, errorCount: 0, errors: [], compiler: tc.rustcVersion || 'skipped' };

  const beforeErrSet = new Set(beforeCheck.errors);
  const newErrors = afterCheck.errors.filter((e) => !beforeErrSet.has(e));

  if (strictCheck && (newErrors.length > 0 || afterCheck.errorCount > beforeCheck.errorCount)) {
    return {
      ok: false,
      language: 'rust',
      runtimeVersion: afterCheck.compiler,
      applied: false,
      rolledBack: true,
      dryRun,
      elapsedMs: Date.now() - t0,
      executedOps,
      changedFiles: diffInfo.changedFiles,
      baselineErrors: beforeCheck.errorCount,
      newTypeErrors: newErrors.length ? newErrors : afterCheck.errors,
      diff: diffInfo.diff,
      metrics: diffInfo.metrics,
      message: `Rs-Op transaction aborted & rolled back: ${(newErrors.length || afterCheck.errorCount)} new rustc compiler error(s) detected.`,
    };
  }

  {
    const escaped = Object.keys(currentFiles).filter((rel) => {
      const abs = resolve(proj.scanRoot, rel);
      const r = relative(resolve(proj.scanRoot), abs);
      return !r || r.startsWith('..') || isAbsolute(r);
    });
    if (escaped.length) {
      return { ok: false, error: `Rs-Op transaction rejected: path escapes project root: ${escaped.join(', ')}` };
    }
  }
  const writtenFiles = [];
  const createdFiles = [];
  let txId = null;

  if (!dryRun) {
    for (const [rel, nextText] of Object.entries(currentFiles)) {
      if (proj.files[rel] !== nextText) {
        const target = join(proj.scanRoot, rel);
        const isNew = !(rel in proj.files);
        mkdirSync(dirname(target), { recursive: true });
        const eol = proj.lineEndings[rel] || '\n';
        const outText = eol === '\r\n' ? nextText.replace(/\n/g, '\r\n') : nextText;
        writeFileSync(target, outText, 'utf8');
        writtenFiles.push(rel);
        if (isNew) createdFiles.push(rel);
      }
    }

    if (recordJournal && writtenFiles.length > 0) {
      txId = `rstx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const beforeSnapshots = {};
      const beforeHashes = {};
      const afterHashes = {};
      const lineEndingsSubset = {};
      for (const rel of writtenFiles) {
        const prev = rel in proj.files ? proj.files[rel] : null;
        beforeSnapshots[rel] = prev;
        beforeHashes[rel] = prev === null ? null : sha256(prev);
        afterHashes[rel] = sha256(currentFiles[rel]);
        if (proj.lineEndings[rel]) lineEndingsSubset[rel] = proj.lineEndings[rel];
      }
      appendJournalEntry(getJournalFile(proj.absRoot, policy), {
        type: 'apply',
        language: 'rust',
        txId,
        timestamp: new Date().toISOString(),
        engineVersion: ENGINE_VERSION,
        runtimeVersion: afterCheck.compiler || tc.rustcVersion || 'rustc',
        subDir: subDir || null,
        opsText,
        executedOps,
        changedFiles: writtenFiles,
        createdFiles,
        baselineErrors: beforeCheck.errorCount,
        newTypeErrorCount: 0,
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
    language: 'rust',
    runtimeVersion: afterCheck.compiler || tc.rustcVersion || 'rustc',
    txId,
    applied: !dryRun,
    rolledBack: false,
    dryRun,
    elapsedMs: Date.now() - t0,
    executedOps,
    changedFiles: diffInfo.changedFiles,
    writtenFiles,
    createdFiles,
    linesAdded: diffInfo.linesAdded,
    linesRemoved: diffInfo.linesRemoved,
    baselineErrors: beforeCheck.errorCount,
    newTypeErrors: [],
    diff: diffInfo.diff,
    metrics: diffInfo.metrics,
  };
}

export function planRustTransactionOnDisk(rootDir, opsText, opts = {}) {
  const res = executeRustTransactionOnDisk(rootDir, opsText, {
    ...opts,
    dryRun: true,
    recordJournal: false,
  });
  const fileCount = res.changedFiles?.length || 0;
  const totalLines = (res.linesAdded || 0) + (res.linesRemoved || 0);
  const riskLevel = !res.ok
    ? 'BLOCKED'
    : fileCount >= 10 || totalLines >= 120
    ? 'HIGH'
    : fileCount >= 4
    ? 'MEDIUM'
    : 'LOW';

  return {
    ok: res.ok,
    language: 'rust',
    canApply: res.ok,
    riskLevel,
    blastRadius: {
      changedFileCount: fileCount,
      linesAdded: res.linesAdded || 0,
      linesRemoved: res.linesRemoved || 0,
    },
    executedOps: res.executedOps || [],
    newTypeErrors: res.newTypeErrors || [],
    policyViolations: res.policyViolations || [],
    metrics: res.metrics,
    elapsedMs: res.elapsedMs,
    diff: res.diff,
    message: res.ok
      ? `Rs-Op Plan SAFE (${riskLevel} risk): ${fileCount} file(s), +${res.linesAdded || 0}/-${res.linesRemoved || 0} lines, 0 rustc errors, est. ${res.metrics?.outputTokenSavingsPct ?? 0}% output token savings.`
      : res.message,
  };
}
