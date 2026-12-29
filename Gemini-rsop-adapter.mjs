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
        i += 3; // quote, backslash and the escaped char (so '\'' does not close early)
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

    // Raw identifier r#type
    if (ch === 'r' && src[i + 1] === '#' && i + 2 < n && isIdentStart(src[i + 2])) {
      const start = i;
      i += 2;
      while (i < n && isIdentCont(src[i])) i++;
      tokens.push({ type: 'ident', text: src.slice(start, i), start, end: i, line });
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
      let q0 = start - 1;
      while (q0 >= 0 && /\s/.test(src[q0])) q0--;
      const tupleIndex = q0 >= 0 && src[q0] === '.' && src[q0 - 1] !== '.';
      while (i < n && /[0-9A-Za-z_.]/.test(src[i])) {
        if (src[i] === '.') {
          // `pair.0.run()` / `1.max(2)` / `0..n`: the dot is a separator unless it starts a float fraction
          if (tupleIndex || src[i + 1] === '.' || /[A-Za-z_]/.test(src[i + 1] || '')) break;
        }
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

// Accept a receiver bound by `let [mut] name = Owner { ... };` in the SAME block (nested braces in the literal are fine,
// a later rebinding or a binding in an outer block is not provable and is refused).
function localStructReceiver(ts, i, owner) {
  const name = ts[i - 2]?.text;
  if (!name || ts[i - 1]?.text !== '.' || ts[i - 2]?.type !== 'ident' || ['.', '::'].includes(ts[i - 3]?.text)) return false;
  let depth = 0;
  for (let k = i - 3; k >= 0; k--) {
    const tx = ts[k].text;
    if (tx === '}') depth++;
    else if (tx === '{') { if (depth === 0) return false; depth--; }
    else if (depth === 0 && tx === name && ts[k].type === 'ident') {
      if (ts[k + 1]?.text === '.' && !['.', '::', 'let', 'mut', 'ref'].includes(ts[k - 1]?.text)) continue; // a plain `name.method` use, not a binding
      let l = k - 1;
      if (ts[l]?.text === 'mut') l--;
      if (ts[l]?.text !== 'let' || ts[k + 1]?.text !== '=' || ts[k + 2]?.text !== owner || ts[k + 3]?.text !== '{') return false;
      if (![';', '{', '}'].includes(ts[l - 1]?.text) && l > 0) return false;
      const close = findMatchingDelim(ts, k + 3, '{', '}');
      return close !== -1 && close < i && ts[close + 1]?.text === ';';
    }
  }
  return false;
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
    else if (ctoks[i].text === '{') {
      const close = findMatchingDelim(ctoks, i, '{', '}'); // const-generic block expression: `>` inside is not a closer
      if (close !== -1) i = close;
    } else if (ctoks[i].text === '>' && !(['-', '='].includes(ctoks[i - 1]?.text) && ctoks[i - 1].end === ctoks[i].start)) {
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
        let j = skipGenerics(ctoks, k + 2);
        while (j < ctoks.length && ctoks[j].text !== '{' && ctoks[j].text !== ';') {
          // skip `( ... )` / `[ ... ]` groups whole: tuple-struct fields may hold `{ N + 1 }` const-generic blocks
          const cl = ctoks[j].text === '(' ? ')' : ctoks[j].text === '[' ? ']' : null;
          const m2 = cl ? findMatchingDelim(ctoks, j, ctoks[j].text, cl) : -1;
          j = m2 !== -1 ? m2 + 1 : j + 1;
        }
        let endOffset = nameTok.end;
        let nextIdx = j + 1;
        if (kw === 'const' || kw === 'static' || kw === 'type') {
          // initializer may contain braces (`Cfg { x: 7 }`); the item ends at the first depth-0 `;`
          let d0 = 0;
          let q2 = k + 2;
          for (; q2 < ctoks.length; q2++) {
            const tx = ctoks[q2].text;
            if (tx === '(' || tx === '[' || tx === '{') d0++;
            else if (tx === ')' || tx === ']' || tx === '}') d0--;
            else if (tx === ';' && d0 === 0) break;
          }
          if (q2 < ctoks.length) { j = q2; }
        }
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
                if (forPos !== -1) parsed.symbol.traitImpl = true; // `impl Trait for Type`: part of the trait's contract, not an inherent method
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
    else if (c === "'") {
      const cm = line.slice(k).match(/^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\])'/);
      if (cm) k += cm[0].length - 1;
    } else if (c === '(') depth++;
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

// Crate root file (lib.rs/main.rs), also inside a subdirectory such as `rs/`; module paths are relative to its directory.
export function crateRootFileOf(files) {
  const keys = Object.keys(files).map(normRsRel);
  for (const c of ['src/lib.rs', 'lib.rs', 'src/main.rs', 'main.rs']) if (keys.includes(c)) return c;
  const roots = keys.filter((k) => /(^|\/)(lib|main)\.rs$/.test(k)).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  return roots[0] || null;
}
let CRATE_DIR = '';
function setCrateDir(files) {
  const r = crateRootFileOf(files);
  CRATE_DIR = r ? r.replace(/[^/]*$/, '') : '';
}

function fileToModulePath(relPath) {
  // e.g. "src/pricing.rs" -> "pricing", "pricing.rs" -> "pricing", "src/math/tax.rs" -> "math::tax"
  let p = relPath.replace(/\\/g, '/');
  if (CRATE_DIR && p.startsWith(CRATE_DIR)) p = p.slice(CRATE_DIR.length); else p = p.replace(/^src\//, '');
  p = p.replace(/\.rs$/, '');
  if (p.endsWith('/mod')) p = p.slice(0, -4);
  return p.split('/').filter(Boolean).join('::');
}

// True when ctoks[i] sits inside the parameter list of a closure (`|a, b|`), decided by scanning the statement left to right
// so the CLOSING `|` of `|v: i32| calc(v)` is not mistaken for an opening one.
function closureParamBinding(ctoks, i) {
  let b = i - 1;
  while (b >= 0 && ctoks[b].text !== ';' && ctoks[b].text !== '{' && ctoks[b].text !== '}') b--;
  const NOT_OPERAND = new Set(['move', 'return', 'in', 'let', 'if', 'while', 'match', 'else', 'mut', 'ref', 'break']);
  let inside = false;
  for (let j = b + 1; j < i; j++) {
    if (ctoks[j].text !== '|') continue;
    if (inside) { inside = false; continue; }
    const p = ctoks[j - 1];
    const operand = p && ((p.type === 'ident' && !NOT_OPERAND.has(p.text)) || p.type === 'number' || p.type === 'string' || p.type === 'char' || p.text === ')' || p.text === ']');
    if (!operand) inside = true;
  }
  return inside;
}

// Local names under which `name` of module `modPath` is imported by an ALIASED use (`use crate::a::Svc as SvcA;`).
function aliasesFromModule(ctoks, modPath, name, rel) {
  const modStem = modPath.split('::').pop();
  const out = new Set();
  for (let i = 0; i < ctoks.length; i++) {
    if (ctoks[i].text !== 'use') continue;
    let e = i;
    while (e < ctoks.length && ctoks[e].text !== ';') e++;
    for (let k = i + 1; k < e; k++) {
      if (ctoks[k].text !== modStem || ctoks[k + 1]?.text !== '::' || !modRefMatches(ctoks, k, modPath, rel)) continue;
      const end = useBranchEnd(ctoks, k, e);
      for (let q = k + 2; q < end; q++) {
        if (ctoks[q].type === 'ident' && ctoks[q].text === name && ctoks[q + 1]?.text === 'as' && ctoks[q + 2]?.type === 'ident' && ctoks[q + 2].text !== '_') out.add(ctoks[q + 2].text);
      }
    }
  }
  return out;
}

// Names brought into scope by `use` statements: Map(localName -> full path text), plus glob prefixes.
function useBindingsOf(content) {
  const ct = codeTokensOnly(tokenizeRust(content));
  const out = { names: new Map(), globs: [] };
  const tree = (p, e, prefix) => {
    const path = [...prefix];
    while (p < e) {
      const t = ct[p];
      if (t.text === '::') { p++; continue; }
      if (t.text === '{') {
        p++;
        while (p < e && ct[p].text !== '}') { p = tree(p, e, path); if (ct[p]?.text === ',') p++; }
        return p + 1;
      }
      if (t.text === '*') { out.globs.push(path.join('::')); return p + 1; }
      if (t.type === 'ident' || t.text === 'crate' || t.text === 'self' || t.text === 'super') {
        if (ct[p + 1]?.text === '::') { path.push(t.text); p += 2; continue; }
        let name = t.text;
        let full = [...path, t.text];
        p++;
        if (name === 'self') { full = [...path]; name = path[path.length - 1]; }
        if (ct[p]?.text === 'as' && ct[p + 1]) { name = ct[p + 1].text; p += 2; }
        if (name && name !== '_') out.names.set(name, full.join('::'));
        return p;
      }
      p++;
    }
    return p;
  };
  for (let i = 0; i < ct.length; i++) {
    if (ct[i].text !== 'use') continue;
    let e = i;
    while (e < ct.length && ct[e].text !== ';') e++;
    tree(i + 1, e, []);
    i = e;
  }
  return out;
}

// Insert a top-level declaration after any leading inner attributes (`#![...]`) and inner doc comments (`//!`).
function insertTopDecl(src, decl) {
  const toks = tokenizeRust(src);
  let pos = 0;
  let idx = 0;
  for (;;) {
    const t = toks[idx];
    if (!t) break;
    if (t.type === 'comment' && (t.text.startsWith('//!') || t.text.startsWith('/*!'))) { pos = t.end; idx++; continue; }
    if (t.text === '#' && toks[idx + 1]?.text === '!' && toks[idx + 2]?.text === '[') {
      let d = 0, j = idx + 2;
      for (; j < toks.length; j++) {
        if (toks[j].text === '[') d++;
        else if (toks[j].text === ']') { d--; if (d === 0) break; }
      }
      if (j >= toks.length) break;
      pos = toks[j].end; idx = j + 1; continue;
    }
    if (t.type === 'comment') { idx++; continue; }
    break;
  }
  if (pos === 0) return decl + '\n' + src;
  return src.slice(0, pos) + '\n' + decl + (src[pos] === '\n' ? '' : '\n') + src.slice(pos);
}

// True when ctoks[i] sits inside a destructuring/binding pattern: `let (a, b) = ..`, `Some(x) =>`, `for (a, b) in`, `|a, b|`.
function inPatternContext(ctoks, i) {
  const PAT = new Set([',', '(', ')', '[', ']', '&', '@', '_', '{', '}', '::']);
  let j = i - 1;
  while (j >= 0 && (PAT.has(ctoks[j].text) || ctoks[j].type === 'ident' || ctoks[j].text === 'mut' || ctoks[j].text === 'ref')) j--;
  const back = ctoks[j]?.text;
  if (back === 'let') return true;
  if (back === 'for') {
    // `impl Trait for Type {` / `impl<T> Trait for Type<T>`: this `for` is not a loop, so Type is not a pattern binding.
    let q = j - 1;
    while (q >= 0 && !['{', '}', ';'].includes(ctoks[q].text) && ctoks[q].text !== 'impl') q--;
    if (!(q >= 0 && ctoks[q].text === 'impl')) return true;
  }
  if (back === '|' && closureParamBinding(ctoks, i)) return true;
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

// Inline `mod name { ... }` bodies: [{start,end,name,declares:Set of type names declared directly or deeper inside}]
function inlineModRangesOf(ctoks) {
  const out = [];
  for (let k = 0; k < ctoks.length; k++) {
    if (ctoks[k].text !== 'mod' || ctoks[k + 1]?.type !== 'ident' || ctoks[k + 2]?.text !== '{') continue;
    const close = findMatchingDelim(ctoks, k + 2, '{', '}');
    if (close === -1) continue;
    const declares = new Set();
    for (let q = k + 3; q < close; q++) {
      if (['struct', 'enum', 'union', 'trait', 'type'].includes(ctoks[q].text) && ctoks[q + 1]?.type === 'ident') declares.add(ctoks[q + 1].text);
    }
    out.push({ start: ctoks[k + 2].start, end: ctoks[close].end, name: ctoks[k + 1].text, declares });
  }
  return out;
}

// `fn` items with parameter-list and body ranges (token indexes), for local-shadowing checks.
function fnRangesOf(ctoks) {
  const out = [];
  for (let k = 0; k < ctoks.length; k++) {
    if (ctoks[k].text !== 'fn' || ctoks[k + 1]?.type !== 'ident') continue;
    let j = k + 2;
    if (ctoks[j]?.text === '<') j = skipGenerics(ctoks, j);
    if (ctoks[j]?.text !== '(') continue;
    const pc = findMatchingDelim(ctoks, j, '(', ')');
    if (pc === -1) continue;
    let b = pc + 1;
    while (b < ctoks.length && ctoks[b].text !== '{' && ctoks[b].text !== ';') b++;
    const end = ctoks[b]?.text === '{' ? findMatchingDelim(ctoks, b, '{', '}') : b;
    if (end === -1) continue;
    out.push({ start: k, parenOpen: j, parenClose: pc, end });
  }
  return out;
}

// Is the bare name at ctoks[i] bound by a local (let / pattern / closure param / fn param) earlier in its enclosing fn?
function shadowedLocally(ctoks, fnRanges, i) {
  let best = null;
  for (const f of fnRanges) if (f.start < i && i <= f.end && (!best || f.start > best.start)) best = f;
  if (!best) return false;
  const name = ctoks[i].text;
  for (let j = best.start + 2; j < i; j++) {
    const t = ctoks[j];
    if (t.type !== 'ident' || t.text !== name) continue;
    const pv = ctoks[j - 1]?.text;
    if (pv === '.' || pv === '::' || pv === 'fn' || ctoks[j + 1]?.text === '!') continue;
    if (pv === 'let' || pv === 'mut' || pv === 'ref' || inPatternContext(ctoks, j)) return true;
    if (j > best.parenOpen && j < best.parenClose && ctoks[j + 1]?.text === ':') return true;
  }
  return false;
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
  if (segs.length === 1) {
    // `crate::sub::util::calc` is NOT the top-level module `util`: a preceding path must be crate/self/super only.
    if (ctoks[k - 1]?.text === '::') return ['crate', 'self', 'super'].includes(ctoks[k - 2]?.text);
    return true;
  }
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

// Token ranges [from,to) of the use-tree branch that begins right after an anchor `modStem ::` at ctoks[anchor]
// (stops at the sibling `,` or the closing `}` of the enclosing group, so `use crate::{a::x, b::x}` is split correctly).
function useBranchEnd(ctoks, anchor, stmtEnd) {
  let depth = 0;
  for (let k = anchor + 2; k < stmtEnd; k++) {
    const tx = ctoks[k].text;
    if (tx === '{') depth++;
    else if (tx === '}') {
      if (depth === 0) return k;
      depth--;
    } else if (tx === ',' && depth === 0) return k;
  }
  return stmtEnd;
}

// Does this file bring `name` from module `modPath` into scope via a `use` (unaliased, or via a glob)?
function importsFromModule(ctoks, modPath, name, rel) {
  const modStem = modPath.split('::').pop();
  for (let i = 0; i < ctoks.length; i++) {
    if (ctoks[i].text !== 'use') continue;
    let e = i;
    while (e < ctoks.length && ctoks[e].text !== ';') e++;
    for (let k = i + 1; k < e; k++) {
      if (ctoks[k].text !== modStem || ctoks[k + 1]?.text !== '::' || !modRefMatches(ctoks, k, modPath, rel)) continue;
      const end = useBranchEnd(ctoks, k, e);
      for (let q = k + 2; q < end; q++) {
        if (ctoks[q].type === 'ident' && ctoks[q].text === name && ctoks[q - 1]?.text !== 'as' && ctoks[q + 1]?.text !== 'as') return true;
        if (ctoks[q].text === '*' && ctoks[q - 1]?.text === '::') return true;
      }
    }
  }
  return false;
}

// Does this file declare its own type with that name (so `self.m()` there is NOT the target module's type)?
function declaresOwnType(content, ownerType) {
  return extractRustSymbols(content).symbols.some((s2) => s2.ownerType === ownerType || s2.name === ownerType);
}

// Code tokens with raw identifiers (`r#foo`) normalised to their plain name so they compare equal to `foo`.
function codeToks(content) {
  return codeTokensOnly(tokenizeRust(content)).map((t) => (t.type === 'ident' && t.text.startsWith('r#') ? { ...t, text: t.text.slice(2) } : t));
}


// Module path segments of a file (the crate root lib.rs/main.rs is the empty path).
function modSegsOf(rel) {
  const n = rel.replace(/\\/g, '/');
  if (n === CRATE_DIR + 'lib.rs' || n === CRATE_DIR + 'main.rs') return [];
  return fileToModulePath(n).split('::').filter(Boolean);
}

// Resolve a use/expression path (crate::/self::/super::/bare) written in file `rel` to absolute module segments.
function resolveRsPath(path, rel) {
  const cur = modSegsOf(rel);
  const out = [];
  let i = 0;
  if (path[0] === 'crate') { i = 1; }
  else if (path[0] === 'self') { out.push(...cur); i = 1; }
  else if (path[0] === 'super') { out.push(...cur.slice(0, -1)); i = 1; while (path[i] === 'super') { out.pop(); i++; } }
  else out.push(...cur);
  return [...out, ...path.slice(i)];
}

// Flatten a `use` statement (tokens i..e) into leaves: { path, idx, aliased, glob } where idx is the token of the last segment.
function useLeavesOf(ctoks, i, e) {
  const leaves = [];
  const tree = (p, prefix) => {
    const path = [...prefix];
    while (p < e) {
      const t = ctoks[p];
      if (t.text === '::') { p++; continue; }
      if (t.text === '{') {
        p++;
        while (p < e && ctoks[p].text !== '}') { p = tree(p, path); if (ctoks[p]?.text === ',') p++; }
        return p + 1;
      }
      if (t.text === '*') { leaves.push({ path: [...path], idx: p, aliased: false, glob: true }); return p + 1; }
      if (t.type === 'ident' || t.text === 'crate' || t.text === 'self' || t.text === 'super') {
        if (ctoks[p + 1]?.text === '::') { path.push(t.text); p += 2; continue; }
        const full = t.text === 'self' ? [...path] : [...path, t.text];
        const aliased = ctoks[p + 1]?.text === 'as';
        leaves.push({ path: full, idx: p, aliased, glob: false, selfLeaf: t.text === 'self' });
        return aliased ? p + 3 : p + 1;
      }
      p++;
    }
    return p;
  };
  tree(i + 1, []);
  return leaves;
}

// Does the `::`-path ending at ctoks[i] (e.g. `super::name`, `crate::m::name`) resolve to module `targetSegs` + name?
function exprPathResolvesTo(ctoks, i, rel, targetMods) {
  const path = [ctoks[i].text];
  let k = i;
  while (ctoks[k - 1]?.text === '::' && ctoks[k - 2] && (ctoks[k - 2].type === 'ident' || ['crate', 'self', 'super'].includes(ctoks[k - 2].text))) { path.unshift(ctoks[k - 2].text); k -= 2; }
  if (path.length < 2 || ctoks[k - 1]?.text === '::') return false;
  const abs = resolveRsPath(path, rel);
  return targetMods.some((m) => abs.length === m.length + 1 && m.every((x, j) => x === abs[j]));
}


// Is ctoks[i] the name of a variant declared directly in an `enum X { ... }` body?
function enumVariantDecl(ctoks, i) {
  const pv = ctoks[i - 1]?.text;
  if (pv !== '{' && pv !== ',' && pv !== ']') return false;
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const tx = ctoks[k].text;
    if (tx === '}' || tx === ')' ) depth++;
    else if (tx === '(') { if (depth === 0) return false; depth--; }
    else if (tx === '{') {
      if (depth === 0) {
        let q = k - 1;
        while (q >= 0 && !['{', '}', ';'].includes(ctoks[q].text) && ctoks[q].text !== 'enum') q--;
        return q >= 0 && ctoks[q].text === 'enum';
      }
      depth--;
    }
  }
  return false;
}

function applyRsRename(files, op) {
  setCrateDir(files);
  const src = files[op.file];
  if (src === undefined) throw new Error(`Rust file not found: ${op.file}`);
  validateRustIdentifier(op.newName);

  const parsed = extractRustSymbols(src);
  const sym = parsed.symbols.find((s) => s.name === op.symbol && !s.traitImpl);
  if (!sym) {
    if (parsed.symbols.some((s) => s.name === op.symbol && s.traitImpl)) throw new Error(`Rust symbol "${op.symbol}" in ${op.file} is a trait-impl method; rename it on the trait itself (renaming only the impl would break the trait contract).`);
    throw new Error(`Rust symbol "${op.symbol}" not found in ${op.file}`);
  }

  if (parsed.symbols.some((s) => s.name === (sym.ownerType ? `${sym.ownerType}.${op.newName}` : op.newName))) {
    throw new Error(`Symbol "${op.newName}" already exists in ${op.file}`);
  }

  const nextFiles = { ...files };
  const targetShort = sym.shortName.replace(/^r#/, '');

  // Modules through which the item is re-exported (`pub use self::limit::Limit;` in buf/mod.rs): importers may reach it as `crate::buf::Limit`.
  const targetMods = [modSegsOf(op.file)];
  if (!sym.ownerType) {
    const sameSegs = (a, b) => a.length === b.length && a.every((x, j) => x === b[j]);
    for (let round = 0; round < 4; round++) {
      let grew = false;
      for (const [rel2, content2] of Object.entries(files)) {
        if (rel2 === op.file) continue;
        const ct2 = codeToks(content2);
        for (let i = 0; i < ct2.length; i++) {
          if (ct2[i].text !== 'use') continue;
          const isPub = ct2[i - 1]?.text === 'pub' || (ct2[i - 1]?.text === ')' && [2, 3, 4, 5].some((d) => ct2[i - d]?.text === 'pub'));
          let e = i;
          while (e < ct2.length && ct2[e].text !== ';') e++;
          if (!isPub) { i = e; continue; }
          for (const lf of useLeavesOf(ct2, i, e)) {
            if (lf.glob || lf.aliased || lf.selfLeaf || ct2[lf.idx].text !== targetShort) continue;
            const abs = resolveRsPath(lf.path, rel2);
            if (abs.length >= 1 && targetMods.some((m) => sameSegs(abs.slice(0, -1), m))) {
              const me = modSegsOf(rel2);
              if (!targetMods.some((m) => sameSegs(m, me))) { targetMods.push(me); grew = true; }
            }
          }
          i = e;
        }
      }
      if (!grew) break;
    }
  }
  const hitsTargetMod = (abs, extra) => targetMods.some((m) => abs.length === m.length + extra && m.every((x, j) => x === abs[j]));

  for (const [rel, content] of Object.entries(nextFiles)) {
    const ctoks = codeToks(content);
    const edits = [];

    if (sym.ownerType) {
      // Method rename: update fn def inside impl ownerType AND .method( or OwnerType::method( calls
      const fParsed = extractRustSymbols(content);
      const defSym = rel === op.file ? fParsed.symbols.find((s) => s.name === op.symbol && !s.traitImpl) : null;
      if (defSym) {
        edits.push({ start: defSym.nameToken.start, end: defSym.nameToken.end, text: op.newName });
      }
      const ownerAliases = rel === op.file ? new Set() : aliasesFromModule(ctoks, fileToModulePath(op.file), sym.ownerType, rel);
      // An inline `mod` that declares its own same-named type owns its calls: they never resolve to the target.
      const shadowMods = inlineModRangesOf(ctoks).filter((m) => m.declares.has(sym.ownerType));
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== targetShort) continue;
        if (shadowMods.some((m) => m.start <= tok.start && tok.start < m.end)) continue;
        if (defSym && tok.start === defSym.nameToken.start) continue;
        const prev = ctoks[i - 1];
        const next = ctoks[i + 1];
        const isDotMethodCall = prev?.text === '.' && (next?.text === '(' || next?.text === '::');
        const viaAlias = prev?.text === '::' && ctoks[i - 3]?.text !== '::' && ownerAliases.has(ctoks[i - 2]?.text) && (next?.text === '(' || next?.text === '::');
        if (viaAlias) { edits.push({ start: tok.start, end: tok.end, text: op.newName }); continue; }
        const isAssocCall =
          prev?.text === '::' &&
          (ctoks[i - 2]?.text === sym.ownerType || ctoks[i - 2]?.text === 'Self') &&
          (next?.text === '(' || next?.text === '::');
        if (isDotMethodCall || isAssocCall) {
          if (isAssocCall && ctoks[i - 2]?.text === sym.ownerType) {
            // Module-qualified (`b::Svc::run()`) or imported (`Svc::run()`) paths must resolve to the defining module's type.
            const modPathM = fileToModulePath(op.file);
            const modStemM = modPathM.split('::').pop();
            if (ctoks[i - 3]?.text === '::') {
              const q = ctoks[i - 4]?.text;
              if (q === modStemM && modRefMatches(ctoks, i - 4, modPathM, rel)) {
                // qualified to the target module
              } else if ((q === 'crate' || q === 'self' || q === 'super') && rel !== op.file) {
                throw new Error('@rename ' + op.symbol + ': ambiguous path ' + q + '::' + sym.ownerType + ' at ' + rel + ':' + tok.line);
              } else if (!(rel === op.file && (q === 'self' || q === 'crate'))) {
                continue; // a different module's same-named type
              }
            } else if (rel !== op.file) {
              if (extractRustSymbols(content).symbols.some((s2) => s2.ownerType === sym.ownerType || s2.name === sym.ownerType)) continue;
              if (!importsFromModule(ctoks, modPathM, sym.ownerType, rel)) continue;
            }
          }
          const localOwner = isDotMethodCall && localStructReceiver(ctoks, i, sym.ownerType) &&
            (rel === op.file || (!declaresOwnType(content, sym.ownerType) &&
              importsFromModule(ctoks, fileToModulePath(op.file), sym.ownerType, rel)));
          if (!localOwner && (isDotMethodCall || ctoks[i - 2]?.text === 'Self')) {
            const innerImpl = innermostImpl(implRangesOf(ctoks), tok.start);
            const enclosing = innerImpl ? { ownerType: innerImpl.type } : fParsed.symbols.find(s => s.ownerType && s.itemStart <= tok.start && tok.start < s.itemEnd);
            if (!enclosing || (isDotMethodCall && (ctoks[i - 2]?.text !== 'self' || ctoks[i - 3]?.text === '.'))) {
              throw new Error('@rename ' + op.symbol + ': unresolved receiver at ' + rel + ':' + tok.line);
            }
            if (enclosing.ownerType !== sym.ownerType) continue;
            if (rel !== op.file && declaresOwnType(content, sym.ownerType) && !importsFromModule(ctoks, fileToModulePath(op.file), sym.ownerType, rel)) continue;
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
      const modAliases = new Set(); // local names bound to the target module (`use crate::nfa::noncontiguous;`)
      const inlineMods = isDefFile ? inlineModRangesOf(ctoks) : [];
      const implTraitRanges = implRangesOf(ctoks);
      for (let k = 0; k < ctoks.length; k++) {
        if (ctoks[k].text === 'trait' && ctoks[k + 1]?.type === 'ident') {
          let j = k + 2;
          while (j < ctoks.length && ctoks[j].text !== '{' && ctoks[j].text !== ';') j++;
          const c = ctoks[j]?.text === '{' ? findMatchingDelim(ctoks, j, '{', '}') : -1;
          if (c !== -1) implTraitRanges.push({ start: ctoks[j].start, end: ctoks[c].end });
        }
      }
      const bareShadow = (i) => {
        const pv = ctoks[i - 1]?.text;
        const nx = ctoks[i + 1]?.text;
        return pv === 'let' || pv === 'mut' || pv === 'ref' || (pv === '|' && closureParamBinding(ctoks, i)) || (nx === ':' && pv !== '::') || inPatternContext(ctoks, i);
      };
      if (!isDefFile) {
        for (let i = 0; i < ctoks.length; i++) {
          if (ctoks[i].text !== 'use') continue;
          let e = i;
          while (e < ctoks.length && ctoks[e].text !== ';') e++;
          let anchored = false;
          for (let a = i + 1; a < e; a++) {
            if (!(ctoks[a].text === modStem && ctoks[a + 1]?.text === '::' && modRefMatches(ctoks, a, modPath, rel))) continue;
            anchored = true;
            const bEnd = useBranchEnd(ctoks, a, e);
            for (let k = a + 2; k < bEnd; k++) {
              const t2 = ctoks[k];
              if (t2.type === 'ident' && t2.text === targetShort && ctoks[k - 1]?.text !== '.' && ctoks[k - 1]?.text !== 'as') {
                const aliased = ctoks[k + 1]?.text === 'as';
                edits.push({ start: t2.start, end: t2.end, text: op.newName });
                if (!aliased) imported = true;
              } else if (t2.text === '*' && ctoks[k - 1]?.text === '::') {
                imported = true;
              }
            }
          }
          // Nested use-groups (`use crate::a::{b::Name}`), `super::Name`, `self::Name`, root `crate::Name`: resolve the full leaf path.
          for (const lf of useLeavesOf(ctoks, i, e)) {
            const abs = resolveRsPath(lf.path, rel);
            if (!lf.glob && hitsTargetMod(abs, 0) && abs.length > 0) modAliases.add(lf.aliased ? ctoks[lf.idx + 2]?.text : abs[abs.length - 1]);
            const hit = (lf.glob && hitsTargetMod(abs, 0)) ||
              (!lf.glob && !lf.selfLeaf && hitsTargetMod(abs, 1) && ctoks[lf.idx].text === targetShort);
            if (!hit) continue;
            anchored = true;
            if (lf.glob) { imported = true; continue; }
            if (!edits.some((x) => x.start === ctoks[lf.idx].start)) edits.push({ start: ctoks[lf.idx].start, end: ctoks[lf.idx].end, text: op.newName });
            if (!lf.aliased) imported = true;
          }
          if (!anchored) continue;
          for (let k = i; k < e; k++) handled.add(k);
        }
      }
      const importedInMods = [];
      if (isDefFile && inlineMods.length) {
        // `mod tests { use super::{Name, ..}; }` inside the defining file: `super` is the defining module.
        for (let i = 0; i < ctoks.length; i++) {
          if (ctoks[i].text !== 'use') continue;
          let e = i;
          while (e < ctoks.length && ctoks[e].text !== ';') e++;
          const mm = inlineMods.filter((m) => m.start <= ctoks[i].start && ctoks[i].start < m.end);
          if (mm.length === 1) {
            for (const lf of useLeavesOf(ctoks, i, e)) {
              if (lf.glob || lf.selfLeaf || lf.path.length !== 2 || lf.path[0] !== 'super' || ctoks[lf.idx].text !== targetShort) continue;
              edits.push({ start: ctoks[lf.idx].start, end: ctoks[lf.idx].end, text: op.newName });
              handled.add(lf.idx);
              if (!lf.aliased) { imported = true; if (!importedInMods.includes(mm[0])) importedInMods.push(mm[0]); }
            }
          }
          i = e;
        }
      }
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== targetShort || handled.has(i)) continue;
        const prev = ctoks[i - 1];
        if (prev?.text === '.') continue; // struct fields / methods with the same name
        const modsAround = inlineMods.filter((m) => m.start <= tok.start && tok.start < m.end);
        if ((prev?.text === 'fn' || prev?.text === 'type' || prev?.text === 'const') && tok.start !== sym.nameToken?.start && (modsAround.length || implTraitRanges.some((r2) => r2.start <= tok.start && tok.start < r2.end))) continue; // method / inner-module fn with the same name
        if (modsAround.length && !(prev?.text === '::' && ctoks[i - 2]?.text === 'super' && modsAround.length === 1)) {
          if (prev?.text !== '::' && !(modsAround.length === 1 && importedInMods.includes(modsAround[0]))) continue; // bare name inside an inline module resolves in that module, not to the target (unless it imported it via `use super::`)
        }
        if (ctoks[i + 1]?.text === '!' || (prev?.text === '!' && ctoks[i - 2]?.text === 'macro_rules')) continue; // macro namespace
        if (enumVariantDecl(ctoks, i)) continue; // `enum E { Name, .. }`: a variant is not the renamed item
        if (prev?.text === '::') {
          if (!isDefFile && ((ctoks[i - 3]?.text !== '::' && modAliases.has(ctoks[i - 2]?.text)) || exprPathResolvesTo(ctoks, i, rel, targetMods))) {
            edits.push({ start: tok.start, end: tok.end, text: op.newName });
            continue;
          }
          if (isDefFile ? ((ctoks[i - 2]?.text === 'super' && modsAround.length === 1) || (!modsAround.length && ctoks[i - 2]?.text === 'self') || (!modsAround.length && ctoks[i - 2]?.text === 'crate') || ctoks[i - 2]?.text === 'crate' || (ctoks[i - 2]?.text === modStem && modRefMatches(ctoks, i - 2, modPath, rel))) : (ctoks[i - 2]?.text === modStem && modRefMatches(ctoks, i - 2, modPath, rel))) {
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
      if (!sym.ownerType) {
        // A same-named binding (local, closure, parameter) in a rewritten file would capture the renamed references.
        const editStarts = new Set(edits.map((e2) => e2.start));
        for (let i = 0; i < ctoks.length; i++) {
          const t3 = ctoks[i];
          if (t3.type !== 'ident' || t3.text !== op.newName || editStarts.has(t3.start)) continue;
          const pv = ctoks[i - 1]?.text;
          if (pv === '.' || pv === '::' || ctoks[i + 1]?.text === '!' || (pv === '!' && ctoks[i - 2]?.text === 'macro_rules')) continue;
          if (rel === op.file && ctoks[i - 1]?.text === 'fn') continue;
          throw new Error(`@rename ${op.symbol} -> ${op.newName}: ${rel}:${t3.line} already uses "${op.newName}" as a local name; refusing a rename that could be captured or shadowed.`);
        }
      }
      nextFiles[rel] = applySpans(content, edits);
    }
  }
  return nextFiles;
}

function applyRsAddParam(files, op) {
  setCrateDir(files);
  const src = files[op.file];
  if (src === undefined) throw new Error(`Rust file not found: ${op.file}`);
  const parsed = extractRustSymbols(src);
  const sym = parsed.symbols.find((s) => s.name === op.symbol && (s.kind === 'fn' || s.kind === 'method'));
  if (!sym) throw new Error(`Rust function/method "${op.symbol}" not found in ${op.file}`);

  // A new parameter must not capture (or be captured by) a same-named item/binding used inside the function.
  {
    const pt = tokenizeRust(op.paramDecl).filter((t) => t.type !== 'comment');
    const pnames = [];
    let depth = 0, inPat = true;
    for (let q = 0; q < pt.length; q++) {
      const tx = pt[q].text;
      if (tx === ',' && depth === 0) { inPat = true; continue; }
      if (inPat && tx === ':' && depth === 0) { inPat = false; continue; }
      if (inPat && pt[q].type === 'ident' && !['mut', 'ref', 'self', '_'].includes(tx) && !['(', '{', '::'].includes(pt[q + 1]?.text) && pt[q - 1]?.text !== '::') pnames.push(tx);
      if (tx.length === 1 && '([{<'.includes(tx)) depth++;
      else if (tx.length === 1 && ')]}>'.includes(tx)) depth--;
    }
    const bodyToks = codeTokensOnly(tokenizeRust(src.slice(sym.itemStart, sym.itemEnd)));
    for (const pn of pnames) {
      if (pn === 'self' || pn === '_') continue;
      const hit = bodyToks.find((bt, q) => bt.type === 'ident' && bt.text === pn && bodyToks[q - 1]?.text !== '.' && bodyToks[q - 1]?.text !== '::' && bodyToks[q + 1]?.text !== '!');
      if (hit) throw new Error('@addparam ' + op.symbol + ': new parameter "' + pn + '" would shadow the "' + pn + '" already used inside ' + op.symbol + ' (' + op.file + ':' + (src.slice(0, sym.itemStart).split('\n').length + hit.line - 1) + '); choose another parameter name.');
    }
  }
  const nextFiles = { ...files };
  // 1. Update function signature in declaring file
  const paramCode = codeTokensOnly(tokenizeRust(sym.paramsText));
  const existingParams = paramCode.length ? 'x' : '';
  const insertText =
    existingParams.length === 0
      ? op.paramDecl
      : paramCode[paramCode.length - 1].text === ','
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
      const ctoks = codeToks(content);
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
              const bEnd = useBranchEnd(ctoks, k, e);
              for (let q = k + 2; q < bEnd; q++) {
                if ((ctoks[q].type === 'ident' && ctoks[q].text === sym.shortName.replace(/^r#/, '') && ctoks[q + 1]?.text !== 'as') || (ctoks[q].text === '*' && ctoks[q - 1]?.text === '::')) imported = true;
              }
            }
          }
        }
      }
      const implRanges = sym.ownerType ? implRangesOf(ctoks) : [];
      const fnRanges = sym.ownerType ? [] : fnRangesOf(ctoks);
      const ownerAliases = sym.ownerType && !isDefFile ? aliasesFromModule(ctoks, modPath, sym.ownerType, rel) : new Set();
      for (let i = 0; i < ctoks.length; i++) {
        const tok = ctoks[i];
        if (tok.type !== 'ident' || tok.text !== sym.shortName.replace(/^r#/, '')) continue;
        const prev = ctoks[i - 1];
        if (prev?.text === 'fn') continue; // skip declaration
        const viaAliasA = sym.ownerType && prev?.text === '::' && ctoks[i - 3]?.text !== '::' && ownerAliases.has(ctoks[i - 2]?.text);

        if (sym.ownerType) {
          const isMethod = prev?.text === '.';
          const isAssoc = prev?.text === '::' && (ctoks[i - 2]?.text === sym.ownerType || ctoks[i - 2]?.text === 'Self');
          if (!isMethod && !isAssoc && !viaAliasA) continue;
          if (viaAliasA) {
            // aliased import of the owner type: resolves unambiguously to the target
          } else if (isMethod) {
            // Only `self.method(..)` inside an impl of the owner is resolvable without type inference; anything else
            // (`self.v.push(x)`, `bag.push(1)`) may be a std/other-type method, so refuse instead of guessing.
            const innerImpl = innermostImpl(implRanges, tok.start);
            if (ctoks[i - 2]?.text !== 'self' || ctoks[i - 3]?.text === '.' || !innerImpl) {
              throw new Error('@addparam ' + op.symbol + ': unresolved receiver at ' + rel + ':' + tok.line + ' (cannot prove the receiver is ' + sym.ownerType + ')');
            }
            if (innerImpl.type !== sym.ownerType) continue;
            if (!isDefFile && declaresOwnType(content, sym.ownerType) && !importsFromModule(ctoks, modPath, sym.ownerType, rel)) continue;
          } else if (isAssoc && ctoks[i - 2]?.text === sym.ownerType && ctoks[i - 3]?.text === '::') {
            const q = ctoks[i - 4]?.text;
            const mp = fileToModulePath(op.file);
            if (!(q === mp.split('::').pop() && modRefMatches(ctoks, i - 4, mp, rel)) && !(rel === op.file && (q === 'self' || q === 'crate'))) continue;
          } else if (isAssoc && ctoks[i - 2]?.text === sym.ownerType && rel !== op.file) {
            if (extractRustSymbols(content).symbols.some((s2) => s2.ownerType === sym.ownerType || s2.name === sym.ownerType)) continue;
            if (!importsFromModule(ctoks, modPath, sym.ownerType, rel)) continue;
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
          } else if (shadowedLocally(ctoks, fnRanges, i)) {
            continue; // a local binding (closure, let, parameter) named like the function shadows it here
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

        const argInsert =
          closeIdx === pIdx + 1
            ? op.callArg
            : ctoks[closeIdx - 1].text === ','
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

// Destination of @move/new files must be a plain .rs file inside the project, never a hidden/tooling path.
export function assertSafeRustTarget(rel) {
  const norm = normRsRel(rel);
  const segs = norm.split('/');
  if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || segs.some((sg) => sg === '..' || sg === '' )) {
    throw new Error('Unsafe Rust target path: ' + rel);
  }
  if (segs.some((sg) => sg.startsWith('.') || RS_IGNORE_DIRS.has(sg.toLowerCase()))) {
    throw new Error('Refusing to write into a hidden or tooling path: ' + rel);
  }
  if (!norm.endsWith('.rs')) throw new Error('@move destination must be a .rs file: ' + rel);
  return norm;
}

function applyRsMove(files, op) {
  setCrateDir(files);
  if (op.fromFile === op.toFile) {
    throw new Error('@move source and destination are identical: ' + op.fromFile);
  }
  assertSafeRustTarget(op.toFile);
  const fromSrc = files[op.fromFile];
  if (fromSrc === undefined) throw new Error('Rust source file not found: ' + op.fromFile);

  const parsed = extractRustSymbols(fromSrc);
  const sym = parsed.symbols.find((s) => s.name === op.symbol && !s.ownerType);
  if (!sym) throw new Error('Top-level Rust symbol "' + op.symbol + '" not found in ' + op.fromFile);

  const nextFiles = { ...files };
  let extracted = fromSrc.slice(sym.itemStart, sym.itemEnd);
  if (op.toFile in files) {
    if (extractRustSymbols(files[op.toFile]).symbols.some((s2) => !s2.ownerType && s2.name === op.symbol)) {
      throw new Error('@move ' + op.symbol + ': ' + op.toFile + ' already defines "' + op.symbol + '"; moving would create a duplicate definition.');
    }
    // Bare names inside the moved item that resolve to siblings in the source file must not be captured by same-named
    // items already defined in the destination.
    const destTop = new Set(extractRustSymbols(files[op.toFile]).symbols.filter((s2) => !s2.ownerType && s2.name !== op.symbol).map((s2) => s2.name));
    const srcTop = new Set(parsed.symbols.filter((s2) => !s2.ownerType && s2.name !== op.symbol).map((s2) => s2.name));
    const bt = codeTokensOnly(tokenizeRust(extracted));
    const sB = useBindingsOf(fromSrc);
    const dB = useBindingsOf(files[op.toFile]);
    const fromModP = fileToModulePath(op.fromFile);
    const toModP = fileToModulePath(op.toFile);
    for (let q = 0; q < bt.length; q++) {
      const nm = bt[q].text;
      if (bt[q].type === 'ident' && bt[q - 1]?.text !== '.' && bt[q - 1]?.text !== '::' && bt[q + 1]?.text !== '!') {
        const sU = sB.names.get(nm), dU = dB.names.get(nm);
        const sD = srcTop.has(nm), dD = destTop.has(nm);
        const bad = (sU && dD && sU !== 'crate::' + toModP + '::' + nm) || (sD && dU && dU !== 'crate::' + fromModP + '::' + nm) || (sU && dU && sU !== dU);
        if (bad) throw new Error('@move ' + op.symbol + ': "' + nm + '" resolves differently in ' + op.fromFile + ' and ' + op.toFile + ' (use/definition conflict); moving would silently rebind it. Rename or align the imports first.');
      }
      if (bt[q].type === 'ident' && srcTop.has(nm) && destTop.has(nm) && bt[q - 1]?.text !== '.' && bt[q - 1]?.text !== '::') {
        throw new Error('@move ' + op.symbol + ': "' + nm + '" is defined in both ' + op.fromFile + ' and ' + op.toFile + '; moving would silently rebind it. Rename one first.');
      }
    }
  }
  {
    // Visibility is decided from the item itself (token based), NOT from doc comments / attributes (which may contain "pub " or "]").
    const et = codeTokensOnly(tokenizeRust(extracted));
    let q = 0;
    while (et[q]?.text === '#' && et[q + 1]?.text === '[') {
      const c = findMatchingDelim(et, q + 1, '[', ']');
      if (c === -1) break;
      q = c + 1;
    }
    if (et[q] && et[q].text !== 'pub') extracted = extracted.slice(0, et[q].start) + 'pub ' + extracted.slice(et[q].start);
  }

  // Sibling items of the source module used by the moved item must be imported by its new home.
  const siblingImports = [];
  {
    const fromModP2 = fileToModulePath(op.fromFile);
    const toModP2 = fileToModulePath(op.toFile);
    const sibs = new Map(parsed.symbols.filter((s2) => !s2.ownerType && s2.name !== op.symbol && s2.kind !== 'mod').map((s2) => [s2.name, s2]));
    const bt2 = codeTokensOnly(tokenizeRust(extracted));
    const destSrc = files[op.toFile] || '';
    const destB = useBindingsOf(destSrc);
    const wanted = (fromModP2 ? 'crate::' + fromModP2 + '::' : 'crate::');
    for (let q = 0; q < bt2.length; q++) {
      const nm = bt2[q].text;
      if (bt2[q].type !== 'ident' || !sibs.has(nm) || siblingImports.includes(nm)) continue;
      if (['.', '::'].includes(bt2[q - 1]?.text) || bt2[q + 1]?.text === '!' || fromModP2 === toModP2) continue;
      if (destB.names.get(nm) === wanted + nm) continue;
      if (!sibs.get(nm).isPub) throw new Error('@move ' + op.symbol + ': it uses private sibling "' + nm + '" of ' + op.fromFile + ', which would not be reachable from ' + op.toFile + '. Make it pub first.');
      siblingImports.push(nm);
    }
    siblingImports.forEach((nm, ix) => { siblingImports[ix] = 'use ' + wanted + nm + ';'; });
  }

  // Remove from source file cleanly
  const before = fromSrc.slice(0, sym.itemStart).replace(/\n{3,}$/, '\n\n');
  const after = fromSrc.slice(sym.itemEnd).replace(/^\n{2,}/, '\n');
  nextFiles[op.fromFile] = (before + after).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');

  // Append to destination file (create if new)
  const isNewFile = !(op.toFile in nextFiles);
  const prevTo = nextFiles[op.toFile] || '';
  nextFiles[op.toFile] = prevTo
    ? prevTo.replace(/\s*$/, '') + '\n\n' + extracted + '\n'
    : extracted + '\n';
  for (const u of siblingImports) nextFiles[op.toFile] = insertTopDecl(nextFiles[op.toFile], u);

  const fromMod = fileToModulePath(op.fromFile);
  const toMod = fileToModulePath(op.toFile);
  const toModLeaf = toMod.split('::').pop();
  const fromSegs = fromMod.split('::');
  const newPath = 'crate::' + toMod + '::' + op.symbol;

  // Token-based rewrite of every reference to `crate::<fromMod>::Symbol` (strings/comments/attributes are never touched).
  for (const [rel, content] of Object.entries(nextFiles)) {
    const ctoks = codeTokensOnly(tokenizeRust(content));
    const edits = [];
    const handled = new Set();
    const isPathAt = (k, segs) => segs.every((sg, d) => ctoks[k + 2 * d]?.text === sg && (d === segs.length - 1 || ctoks[k + 2 * d + 1]?.text === '::'));

    for (let i = 0; i < ctoks.length; i++) {
      if (ctoks[i].text !== 'use') continue;
      let e = i;
      while (e < ctoks.length && ctoks[e].text !== ';') e++;
      let stmtStart = ctoks[i].start;
      let visText = '';
      {
        let vj = i - 1;
        if (ctoks[vj]?.text === ')') { while (vj >= 0 && ctoks[vj].text !== '(') vj--; vj--; }
        if (ctoks[vj]?.text === 'pub') { stmtStart = ctoks[vj].start; visText = content.slice(ctoks[vj].start, ctoks[i].start).replace(/\s+$/, '') + ' '; }
      }
      const stmtEndOff = ctoks[e]?.end ?? content.length;
      // find "crate :: fromSegs ::" prefix anywhere in this statement
      let touched = false;
      for (let k = i + 1; k < e; k++) {
        if (ctoks[k].text === 'crate' && ctoks[k + 1]?.text === '::' && isPathAt(k + 2, fromSegs) && ctoks[k + 2 + 2 * (fromSegs.length - 1) + 1]?.text === '::') {
          const after0 = k + 2 + 2 * (fromSegs.length - 1) + 2; // token after "fromMod ::"
          touched = true;
          if (ctoks[after0]?.text === op.symbol && (after0 + 1 >= e || ctoks[after0 + 1].text === 'as')) {
            // single: use crate::from::Symbol [as x];
            const aliasText = ctoks[after0 + 1]?.text === 'as' ? ' as ' + ctoks[after0 + 2].text : '';
            if (rel === op.toFile && !aliasText) edits.push({ start: stmtStart, end: stmtEndOff, text: '' });
            else edits.push({ start: ctoks[k].start, end: ctoks[after0].end, text: newPath });
          } else if (ctoks[after0]?.text === '{' && k === i + 1) {
            const close = findMatchingDelim(ctoks, after0, '{', '}');
            if (close === -1 || close + 1 !== e) throw new Error('@move: unsupported use-tree form in ' + rel + ':' + ctoks[i].line);
            // split top-level items
            const items = [];
            let depth = 0, from = after0 + 1;
            for (let q = after0 + 1; q <= close; q++) {
              const tx = ctoks[q].text;
              if (tx === '{') depth++;
              else if (tx === '}' && q !== close) depth--;
              if ((tx === ',' && depth === 0) || q === close) {
                if (q > from) items.push({ from, to: q });
                from = q + 1;
              }
            }
            const isMoved = (it) => ctoks[it.from].text === op.symbol && (it.to - it.from === 1 || ctoks[it.from + 1].text === 'as');
            const moved = items.filter(isMoved);
            if (!moved.length) continue;
            const keep = items.filter((it) => !isMoved(it)).map((it) => content.slice(ctoks[it.from].start, ctoks[it.to - 1].end));
            const prefixText = content.slice(ctoks[k].start, ctoks[after0 - 1].start).replace(/::s*$/, '');
            const newUses = moved
              .map((it) => (it.to - it.from === 1 ? visText + 'use ' + newPath + ';' : visText + 'use ' + newPath + ' as ' + ctoks[it.from + 2].text + ';'))
              .filter((u) => !(rel === op.toFile && !u.includes(' as ')));
            const keptUse = keep.length === 0 ? '' : keep.length === 1 ? visText + 'use ' + prefixText + '::' + keep[0] + ';' : visText + 'use ' + prefixText + '::{' + keep.join(', ') + '};';
            edits.push({ start: stmtStart, end: stmtEndOff, text: [keptUse, ...newUses].filter(Boolean).join('\n') });
          } else if (ctoks[after0]?.text === '*') {
            // glob import: the moved symbol is no longer reachable through it
            if (rel !== op.fromFile && rel !== op.toFile) {
              const uses = ctoks.some((t, q) => t.type === 'ident' && t.text === op.symbol && ctoks[q - 1]?.text !== '.' && ctoks[q - 1]?.text !== '::' && !(q > i && q < e));
              if (uses) edits.push({ start: stmtEndOff, end: stmtEndOff, text: '\n' + visText + 'use ' + newPath + ';' });
            }
          } else {
            // another item of the same module, or a form we cannot prove irrelevant
            let mentions = false;
            for (let q = after0; q < e; q++) if (ctoks[q].text === op.symbol && ctoks[q - 1]?.text !== 'as') mentions = true;
            if (mentions) throw new Error('@move: unsupported use-tree form in ' + rel + ':' + ctoks[i].line);
          }
        }
      }
      if (!touched) {
        // use statements that reach the module without the "crate::" prefix and mention the symbol cannot be rewritten safely
        let mentionsMod = false, mentionsSym = false;
        for (let q = i + 1; q < e; q++) {
          if (ctoks[q].text === fromSegs[fromSegs.length - 1] && (ctoks[q + 1]?.text === '::' || ctoks[q + 1]?.text === '{' || ctoks[q + 1]?.text === ',')) mentionsMod = true;
          if (ctoks[q].text === op.symbol && ctoks[q - 1]?.text !== 'as') mentionsSym = true;
        }
        if (mentionsMod && mentionsSym && rel !== op.fromFile && !isPathAt(0, ['__never__'])) {
          throw new Error('@move: unsupported use path to ' + op.symbol + ' in ' + rel + ':' + ctoks[i].line + ' (use crate::' + fromMod + '::' + op.symbol + ' form is required)');
        }
      }
      for (let q = i; q <= e; q++) handled.add(q);
    }

    // direct qualified paths outside use statements
    for (let i = 0; i < ctoks.length; i++) {
      if (handled.has(i) || ctoks[i].text !== 'crate' || ctoks[i + 1]?.text !== '::') continue;
      if (!isPathAt(i + 2, fromSegs)) continue;
      const symIdx = i + 2 + 2 * (fromSegs.length - 1) + 2;
      if (ctoks[symIdx - 1]?.text === '::' && ctoks[symIdx]?.text === op.symbol) {
        if (rel === op.toFile) edits.push({ start: ctoks[i].start, end: ctoks[symIdx].end, text: op.symbol });
        else edits.push({ start: ctoks[i].start, end: ctoks[symIdx].end, text: newPath });
      }
    }

    // If fromFile itself still references the symbol, import it from the new home
    let updated = edits.length ? applySpans(content, edits) : content;
    if (rel === op.fromFile) {
      const ct2 = codeTokensOnly(tokenizeRust(updated));
      const stillReferenced = ct2.some((t, idx) => t.type === 'ident' && t.text === op.symbol && ct2[idx - 1]?.text !== '.' && ct2[idx - 1]?.text !== '::');
      if (stillReferenced && !updated.includes('use ' + newPath + ';')) updated = insertTopDecl(updated, 'use ' + newPath + ';');
    }
    nextFiles[rel] = updated.replace(/^\n+/, '');
  }

  // Register `pub mod <toModLeaf>;` in crate root (lib.rs / main.rs) if new file
  if (isNewFile && toModLeaf && toMod.includes('::')) {
    // nested module: declare it in its parent module file, which must already exist
    const normTo = normRsRel(op.toFile);
    const parentDir = normTo.replace(/\/[^/]*$/, '');
    const parentCands = [parentDir + '/mod.rs', parentDir + '.rs'];
    const parentFile = parentCands.find((c2) => c2 in nextFiles);
    if (!parentFile) throw new Error('@move: destination ' + op.toFile + ' is a nested module but its parent module file (' + parentCands.join(' or ') + ') does not exist; create it first.');
    const pt = codeTokensOnly(tokenizeRust(nextFiles[parentFile]));
    const declaredP = pt.some((t, q) => t.text === 'mod' && pt[q + 1]?.text === toModLeaf && pt[q + 2]?.text === ';');
    if (!declaredP) nextFiles[parentFile] = insertTopDecl(nextFiles[parentFile], 'pub mod ' + toModLeaf + ';');
  } else if (isNewFile && toModLeaf) {
    const rootCandidates = [crateRootFileOf(nextFiles)].filter(Boolean);
    for (const rootFile of rootCandidates) {
      if (rootFile in nextFiles) {
        const modDecl = 'pub mod ' + toModLeaf + ';';
        const rt = codeTokensOnly(tokenizeRust(nextFiles[rootFile]));
        const declared = rt.some((t, q) => t.text === 'mod' && rt[q + 1]?.text === toModLeaf && rt[q + 2]?.text === ';');
        if (!declared) nextFiles[rootFile] = insertTopDecl(nextFiles[rootFile], modDecl);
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
    let r2 = null;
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
      const entry = crateRootFileOf(files) || Object.keys(files).sort()[0];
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
      // A package may hold both `lib.rs` and `main.rs`: type-check the binary too (against the library as an extern crate).
      const mainRel = join(dirname(entry), 'main.rs').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!isBin && typeof files[mainRel] === 'string') {
        const mainSrc = files[mainRel];
        const ownMods = new Set([...mainSrc.matchAll(/\bmod\s+([A-Za-z_]\w*)/g)].map((m2) => m2[1]));
        const cands = [...new Set([...mainSrc.matchAll(/\buse\s+([A-Za-z_]\w*)\s*::/g)].map((m2) => m2[1]))]
          .filter((c) => !['std', 'core', 'alloc', 'crate', 'self', 'super'].includes(c) && !ownMods.has(c));
        const libName = cands.length === 1 ? cands[0] : 'check';
        const libMeta = join(work, `lib${libName}.rmeta`);
        spawnSync('rustc', ['--edition', '2021', '--crate-type', 'lib', '--crate-name', libName, '--emit=metadata', '-o', libMeta, join(work, entry)], { cwd: work, encoding: 'utf8', timeout: 25000 });
        r2 = spawnSync('rustc', ['--edition', '2021', '--crate-type', 'bin', '--crate-name', 'tsop_bin_check', '--error-format=json', '--emit=metadata', '--extern', `${libName}=${libMeta}`, '-o', join(work, 'check-bin.rmeta'), join(work, mainRel)], { cwd: work, encoding: 'utf8', timeout: 25000 });
      }
    }

    const errors = [];
    const lines = ((r.stdout || '') + '\n' + (r.stderr || '') + (r2 ? '\n' + (r2.stdout || '') + '\n' + (r2.stderr || '') : '')).split(/\r?\n/).filter(Boolean);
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

    if ((r.status !== 0 || (r2 && r2.status !== 0)) && errors.length === 0) {
      const fallback = (r.stderr || r.stdout || 'rustc failed').trim().split('\n').slice(0, 5).join(' | ');
      errors.push(fallback);
    }

    return {
      ok: r.status === 0 && (!r2 || r2.status === 0) && errors.length === 0,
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
  const { subDir, dryRun = false, recordJournal = true } = opts;
  // .tsoprc.json `strictCheck:false` applies when the caller does not pass strictCheck explicitly.
  let strictCheck = opts.strictCheck;
  if (strictCheck === undefined) { try { strictCheck = loadPolicy(resolve(rootDir)).strictCheck !== false; } catch { strictCheck = true; } }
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
  for (const rel of Object.keys(currentFiles)) {
    if (rel in proj.files) continue;
    try {
      assertSafeRustTarget(rel);
      if (existsSync(join(proj.scanRoot, rel))) throw new Error('refusing to overwrite an existing file that is not part of the Rust project: ' + rel);
    } catch (err) {
      return { ok: false, language: 'rust', applied: false, rolledBack: true, dryRun, changedFiles: [], newTypeErrors: [], message: 'Rs-Op transaction rejected: ' + err.message };
    }
  }
  const writtenFiles = [];
  const createdFiles = [];
  let txId = null;
  // With strictCheck:false the compiler was not consulted for gating; the receipt must still be truthful, so measure the real
  // error count (non-blocking) or mark the check as skipped rather than claiming 0 new errors.
  let recordedNewErrors = 0;
  let compilerSkipped = false;
  if (!strictCheck && !dryRun && recordJournal) {
    const rc = tc.available ? runRustCompileCheck(currentFiles, { cargoTomlPath: proj.cargoTomlPath, subDir }) : { skipped: true };
    if (rc.skipped) { recordedNewErrors = null; compilerSkipped = true; }
    else recordedNewErrors = rc.errorCount;
  }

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
        newTypeErrorCount: recordedNewErrors,
        strictCheck,
        compilerSkipped,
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
