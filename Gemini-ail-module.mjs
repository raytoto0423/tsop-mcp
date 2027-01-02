// Gemini-ail-module.mjs — Experimental Opt-In AIL (AI Line-Edit & Top-Level Insertion) module for tsop-mcp
// Zero external deps beyond TypeScript compiler API.
// Preserves TS-Op v0.5.x baseline; enabled in MCP only when TSOP_EXPERIMENTAL_AIL=1, or imported via "tsop-mcp/ail".
// Incorporates v10 repair layer (prose stripping, structural @k+ relocation, duplicate merge, semantic/stray checks)
// and v104c output cleaner (closing XML tag stripping, trailing single-word junk after delete headers, self-correction tail).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const AIL_MODULE_VERSION = '0.1.0-exp';

export const AIL_SYSTEM_PROMPT = [
  'Edit code per request. Output ONLY edit blocks (no prose, ``` fences, or N| prefixes). Use real line numbers:',
  '@2',
  '  return x + 1;',
  '@3-5',
  '  return fallback;',
  '@1+',
  '  if (!x) return;',
  'Empty body deletes. @1+ inserts after line 1; @0+ before line 1. Empty=no change.',
  'To insert a new top-level declaration without replacing a function, emit "@+after <symbol>" or "@+before <symbol>" followed by raw new code (separate from function edit with "--- @<fnName>").',
].join('\n');

const sfOf = (name, text) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, /x$/i.test(name) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const synCount = (file, text) => (sfOf(file, text).parseDiagnostics ?? []).length;
export const hashSource = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

const SEM_OPTS = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.ReactJSX,
  strict: false,
  noEmit: true,
  noLib: true,
  skipLibCheck: true,
  noResolve: true,
  noUnusedLocals: true,
  allowUnreachableCode: false,
};
const SEM_STRUCT_CODES = new Set([1104, 1105, 1108, 2451, 2300, 2364, 2365, 2393, 2392, 2403, 2448, 2449, 2454, 2588, 2695, 7027]);

function isPureExpression(expr) {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) return isPureExpression(expr.expression);
  if (ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression?.(expr)) {
    return isPureExpression(expr.expression);
  }
  if (
    ts.isIdentifier(expr) ||
    ts.isStringLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    ts.isBigIntLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.ThisKeyword
  ) return true;
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    return isPureExpression(expr.expression) && (!ts.isElementAccessExpression(expr) || isPureExpression(expr.argumentExpression));
  }
  if (ts.isTypeOfExpression(expr) || ts.isVoidExpression(expr)) return isPureExpression(expr.expression);
  if (ts.isPrefixUnaryExpression(expr)) {
    return expr.operator !== ts.SyntaxKind.PlusPlusToken && expr.operator !== ts.SyntaxKind.MinusMinusToken && isPureExpression(expr.operand);
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return false;
    return isPureExpression(expr.left) && isPureExpression(expr.right);
  }
  if (ts.isConditionalExpression(expr)) {
    return isPureExpression(expr.condition) && isPureExpression(expr.whenTrue) && isPureExpression(expr.whenFalse);
  }
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.every(isPureExpression);
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every((p) => (ts.isPropertyAssignment(p) ? isPureExpression(p.initializer) : ts.isShorthandPropertyAssignment(p)));
  }
  if (ts.isTemplateExpression(expr)) return expr.templateSpans.every((s) => isPureExpression(s.expression));
  return false;
}

function collectAstSignals(sf, text) {
  let danglingPure = 0;
  let emptyCtrlBlocks = 0;
  const checkCtrlBlock = (stmt) => {
    if (stmt && ts.isBlock(stmt) && stmt.statements.length === 0) {
      const inner = text.slice(stmt.getStart(sf) + 1, stmt.getEnd() - 1).trim();
      if (!inner) emptyCtrlBlocks++;
    }
  };
  (function walk(n) {
    if (ts.isExpressionStatement(n) && !ts.isStringLiteral(n.expression) && isPureExpression(n.expression)) danglingPure++;
    if (ts.isIfStatement(n)) {
      checkCtrlBlock(n.thenStatement);
      checkCtrlBlock(n.elseStatement);
    } else if (
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n)
    ) {
      checkCtrlBlock(n.statement);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return { danglingPure, emptyCtrlBlocks };
}

function unwrapFnBody(node) {
  if (!node) return null;
  if (ts.isVariableDeclaration(node) && node.initializer) return unwrapFnBody(node.initializer);
  if ((ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer) return unwrapFnBody(node.initializer);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isParenthesizedExpression(node)) return unwrapFnBody(node.expression);
  return node.body ?? node;
}

function countValueReturns(node) {
  const target = unwrapFnBody(node);
  if (!target) return 0;
  if (!ts.isBlock(target)) return 1;
  let count = 0;
  (function walk(n, root) {
    if (!root && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
    if (ts.isReturnStatement(n) && n.expression) count++;
    ts.forEachChild(n, (ch) => walk(ch, false));
  })(target, true);
  return count;
}

function hasAnyThrow(node) {
  const target = unwrapFnBody(node);
  if (!target) return false;
  let found = false;
  (function walk(n, root) {
    if (found || (!root && (ts.isFunctionLike(n) || ts.isClassLike(n)))) return;
    if (ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, (ch) => walk(ch, false));
  })(target, true);
  return found;
}

function isLocalInFn(sf, pos) {
  let insideFn = false;
  let isVarInFn = false;
  (function walk(n) {
    if (pos < n.getStart(sf) || pos > n.getEnd()) return;
    const fn = ts.isFunctionLike(n);
    const prev = insideFn;
    if (fn) insideFn = true;
    if (insideFn && ts.isVariableDeclaration(n) && n.name && pos >= n.name.getStart(sf) && pos <= n.name.getEnd()) isVarInFn = true;
    ts.forEachChild(n, walk);
    insideFn = prev;
  })(sf);
  return isVarInFn;
}

function semAnalyze(file, text) {
  const fname = '/v/' + String(file).replace(/^\/+/, '');
  const sf = ts.createSourceFile(fname, text, ts.ScriptTarget.ES2022, true, /x$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const host = {
    getSourceFile: (f) => (f === fname ? sf : undefined),
    writeFile: () => {},
    getDefaultLibFileName: () => '',
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => '/v',
    getNewLine: () => '\n',
    fileExists: (f) => f === fname,
    readFile: (f) => (f === fname ? text : undefined),
  };
  const prog = ts.createProgram([fname], SEM_OPTS, host);
  const locals = new Set();
  (function walk(n) {
    if (
      (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    ) {
      locals.add(n.name.text);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return { sf, locals, diags: prog.getSemanticDiagnostics(sf), signals: collectAstSignals(sf, text) };
}

function semRegressions(file, beforeText, afterText, snap = null, { allowUnusedLocals = false } = {}) {
  const b = semAnalyze(file, beforeText);
  const a = semAnalyze(file, afterText);
  const key = (d) => d.code + '|' + ts.flattenDiagnosticMessageText(d.messageText, ' ');
  const bMap = new Map();
  for (const d of b.diags) bMap.set(key(d), (bMap.get(key(d)) || 0) + 1);
  const added = [];
  for (const d of a.diags) {
    const k = key(d);
    const c = bMap.get(k) || 0;
    if (c > 0) {
      bMap.set(k, c - 1);
      continue;
    }
    if (SEM_STRUCT_CODES.has(d.code)) {
      added.push(k);
      continue;
    }
    if (d.code === 6133 && d.start != null && !allowUnusedLocals) {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      const nm = msg.match(/'([^']+)'/)?.[1];
      if (nm && !nm.startsWith('_') && isLocalInFn(a.sf, d.start)) added.push(k);
      continue;
    }
    if (d.code === 2304) {
      const m = ts.flattenDiagnosticMessageText(d.messageText, ' ').match(/Cannot find name '([^']+)'/);
      if (m && b.locals.has(m[1])) added.push(k);
    }
  }
  if (a.signals.danglingPure > b.signals.danglingPure) added.push('AST|dangling pure expression statement');
  if (a.signals.emptyCtrlBlocks > b.signals.emptyCtrlBlocks) added.push('AST|empty control-flow block introduced');
  if (snap && snap.mode === 'slice' && snap.fn) {
    const bHits = findFn(b.sf, snap.fn);
    const aHits = findFn(a.sf, snap.fn);
    if (bHits.length === 1 && aHits.length === 1) {
      const bRet = countValueReturns(bHits[0]);
      const aRet = countValueReturns(aHits[0]);
      if (bRet > 0 && aRet === 0 && !hasAnyThrow(aHits[0])) added.push('AST|value return statement lost in target function');
    }
  }
  return added;
}

function callableInit(init) {
  if (!init) return false;
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return true;
  if (ts.isCallExpression(init) && init.arguments.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a))) return true;
  if (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init)) return callableInit(init.expression);
  return false;
}

export function findTopStmt(sf, name) {
  for (const st of sf.statements) {
    if (
      (ts.isFunctionDeclaration(st) ||
        ts.isInterfaceDeclaration(st) ||
        ts.isTypeAliasDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name?.text === name
    ) {
      return st;
    }
    if (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) {
      return st;
    }
  }
  return null;
}

export function findFn(sf, spec, lineHint = null) {
  let raw = String(spec);
  let line = lineHint;
  const lm = raw.match(/:(\d+)$/);
  if (lm) {
    raw = raw.slice(0, -lm[0].length);
    line ??= +lm[1];
  }
  const parts = raw.includes('>') ? raw.split('>') : null;
  const last = parts ? parts.at(-1) : raw;
  const outer = parts ? parts.at(-2) : null;
  const [cls, mRaw] = last.includes('.') ? last.split('.') : [null, last];
  const accM = mRaw.match(/^(get|set)\s+(.+)$/);
  const accKind = accM ? accM[1] : null;
  const m = accM ? accM[2] : mRaw;
  const t1 = [];
  const t2 = [];
  (function walk(n, curCls, curFn) {
    const ok = (!cls || curCls === cls) && (!outer || curFn === outer);
    let nm = null;
    let isFn = false;
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n)) &&
      n.name &&
      n.body
    ) {
      nm = n.name.getText(sf);
      isFn = true;
      const accOk = !accKind || (accKind === 'get' ? ts.isGetAccessorDeclaration(n) : ts.isSetAccessorDeclaration(n));
      if (nm === m && ok && accOk) t1.push(n);
    } else if (ts.isFunctionExpression(n) && n.name && n.body) {
      nm = n.name.getText(sf);
      isFn = true;
      const p = n.parent;
      const ownedBySameName =
        p &&
        (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) &&
        p.name?.getText(sf) === nm;
      if (!accKind && !ownedBySameName && nm === m && ok) t1.push(n);
    } else if (ts.isConstructorDeclaration(n) && n.body) {
      nm = 'constructor';
      isFn = true;
      if (!accKind && m === nm && ok) t1.push(n);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      nm = n.name.text;
      if (callableInit(n.initializer)) {
        isFn = true;
        if (!accKind && nm === m && ok) t1.push(n);
      } else if (!accKind && nm === m && ok && ts.isVariableStatement(n.parent?.parent) && n.parent.parent.parent === sf) {
        t2.push(n);
      }
    } else if ((ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) && n.name && callableInit(n.initializer)) {
      nm = n.name.getText(sf);
      isFn = true;
      if (!accKind && nm === m && ok) t2.push(n);
    }
    const nc = ts.isClassLike(n) && n.name ? n.name.getText(sf) : curCls;
    ts.forEachChild(n, (ch) => walk(ch, nc, isFn ? nm : curFn));
  })(sf, null, null);
  let res = t1.length ? t1 : t2;
  if (res.length > 1 && !outer) {
    const top = res.filter(
      (n) => n.parent === sf || ts.isClassLike(n.parent) || (ts.isVariableDeclaration(n) && n.parent?.parent?.parent === sf)
    );
    if (top.length === 1) res = top;
  }
  if (res.length > 1 && line != null) {
    const bySpan = res.filter((n) => {
      const sL = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      const eL = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
      return line >= sL && line <= eL;
    });
    if (bySpan.length === 1) return bySpan;
    const sorted = [...res].sort(
      (a, b) =>
        Math.abs(sf.getLineAndCharacterOfPosition(a.getStart(sf)).line + 1 - line) -
        Math.abs(sf.getLineAndCharacterOfPosition(b.getStart(sf)).line + 1 - line)
    );
    return [sorted[0]];
  }
  return res;
}

const sig = (src, sf, st) =>
  st.body ? src.slice(st.getStart(sf), st.body.getStart(sf)).trim().replace(/\s+/g, ' ') + ';' : st.getText(sf).replace(/\r/g, '').split('\n')[0].trim().slice(0, 100);
const ids = (t) => new Set([...t.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]+\b/g)].map((m) => m[0]));
const idsAll = (t) => new Set([...t.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)].map((m) => m[0]));

function refContext(sf, src, start, end, fnText, instr, mode) {
  const toks1 = idsAll(fnText + '\n' + instr);
  const prefixes = new Set();
  for (const id of toks1) {
    const u = id.match(/^([A-Z][A-Z0-9]{1,8}_)/);
    if (u) prefixes.add(u[1]);
    const c = id.match(/^(Is|Get|Set|Has|Parse|Format|Create|Build|Validate|Check|Normalize)[A-Z]/);
    if (c) prefixes.add(c[1]);
  }
  const entries = [];
  let clsHdr = '';
  const sibs = [];
  for (const st of sf.statements) {
    const s0 = st.getStart(sf);
    const e0 = st.getEnd();
    if (s0 <= start && e0 >= end) {
      if (ts.isClassDeclaration(st)) {
        clsHdr = src.slice(s0, st.members.pos).trim().replace(/\s+/g, ' ');
        for (const mem of st.members) {
          if (mem.getStart(sf) >= start && mem.getEnd() <= end) continue;
          const nm = mem.name?.getText(sf);
          if (nm) sibs.push({ name: nm, sig: '  ' + sig(src, sf, mem) });
        }
      }
      continue;
    }
    if (ts.isImportDeclaration(st)) {
      const txt = st.getText(sf).replace(/\r/g, '');
      const sp = [];
      const c = st.importClause;
      if (c?.name) sp.push(c.name.text);
      if (c?.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) sp.push(c.namedBindings.name.text);
        else for (const el of c.namedBindings.elements) sp.push(el.name.text);
      }
      const mod = st.moduleSpecifier.getText(sf);
      entries.push({
        kind: 'import',
        names: sp,
        text: txt,
        sel: (hit) => {
          const k = sp.filter((x) => hit.has(x));
          if (!k.length) return null;
          if (k.length === sp.length || txt.length <= 90) return txt;
          return `import ${c?.isTypeOnly ? 'type ' : ''}{ ${k.join(', ')} } from ${mod};`;
        },
      });
    } else if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isEnumDeclaration(st)) {
      const t = st.getText(sf).replace(/\r/g, '');
      entries.push({ kind: 'type', names: [st.name.text], text: t.length <= 240 ? t : t.split('\n')[0] + ' /* ... */' });
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      entries.push({ kind: 'fn', names: [st.name.text], text: sig(src, sf, st) });
    } else if (ts.isClassDeclaration(st) && st.name) {
      entries.push({ kind: 'class', names: [st.name.text], text: src.slice(s0, st.members.pos).trim().replace(/\s+/g, ' ') + ' { ... }' });
    } else if (ts.isVariableStatement(st)) {
      const names = [];
      const parts = [];
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          names.push(d.name.text);
          parts.push(d.name.text + (d.type ? ': ' + d.type.getText(sf).slice(0, 60) : ''));
        } else {
          names.push(...idsAll(d.name.getText(sf)));
          parts.push(d.name.getText(sf).slice(0, 40));
        }
      }
      entries.push({ kind: 'var', names, text: ('const ' + parts.join(', ')).slice(0, 140) + ';' });
    }
  }
  const out = [];
  const seen = new Set();
  const push = (l) => {
    if (l && !seen.has(l)) {
      seen.add(l);
      out.push(l);
    }
  };
  const pickSet = (toks) => {
    for (const e of entries) if (e.names.some((n) => toks.has(n))) push(e.sel ? e.sel(toks) : e.text);
  };
  if (mode === 'R1' || mode === 'R3') {
    const mem = sibs.filter((x) => toks1.has(x.name)).map((x) => x.sig);
    if (clsHdr && mem.length) push(clsHdr + ' {\n' + mem.join('\n') + '\n}');
    pickSet(toks1);
    if (mode === 'R3') {
      const shown = ids(out.join('\n'));
      for (const e of entries) {
        if (e.kind !== 'import' && e.names.some((n) => !shown.has(n) && [...prefixes].some((p) => n.startsWith(p)))) push(e.text);
      }
      const sh2 = ids(out.join('\n'));
      const dir = [...new Set([...sibs.map((s) => s.name), ...entries.flatMap((e) => e.names)])].filter((n) => !sh2.has(n));
      if (dir.length) out.push('// file symbols: ' + dir.slice(0, 80).join(', '));
    }
  } else {
    const mem = sibs.filter((x) => toks1.has(x.name)).map((x) => x.sig);
    const r2 = [];
    if (clsHdr && mem.length) r2.push(clsHdr + ' {\n' + mem.join('\n') + '\n}');
    for (const e of entries) if (e.names.some((n) => toks1.has(n))) r2.push(e.sel ? e.sel(toks1) : e.text);
    const toks2 = new Set([...toks1, ...ids(r2.filter(Boolean).join('\n'))]);
    if (clsHdr && sibs.length) push(clsHdr + ' {\n' + sibs.map((x) => x.sig).join('\n') + '\n}');
    for (const e of entries) {
      const hit =
        e.names.some((n) => toks2.has(n)) ||
        (e.kind !== 'import' && e.names.some((n) => [...prefixes].some((p) => n.startsWith(p))));
      if (hit) push(e.sel ? e.sel(toks2) : e.text);
    }
    const shown = ids(out.join('\n'));
    const dir = [...new Set(entries.flatMap((e) => e.names))].filter((n) => !shown.has(n));
    if (dir.length) out.push('// other file symbols: ' + dir.slice(0, 80).join(', '));
  }
  return out.filter(Boolean).join('\n');
}

export function sliceFunction(file, source, fn, { refs = false, instr = '', includeDoc = false, autoFull = false, fullFileIfLe = 0, line = null } = {}) {
  const sf = sfOf(file, source);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const sourceHash = hashSource(source);
  const baseSyntax = synCount(file, source);
  const buildFull = () => {
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    const width = String(lines.length).length;
    const code = lines.map((l, i) => `${String(i + 1).padStart(width)}|${l}`).join('\n');
    const prompt = `${file} ${fn}\n${code}`;
    return { file, source, sourceHash, fn, mode: 'full', start: 0, end: source.length, lines, eol, overloads: 0, prompt, skel: '', baseSyntax };
  };
  if (fullFileIfLe > 0 && source.length <= fullFileIfLe) return buildFull();
  const hits = findFn(sf, fn, line);
  let node;
  let end;
  if (
    hits.length === 2 &&
    hits[0].parent === hits[1].parent &&
    ((ts.isGetAccessorDeclaration(hits[0]) && ts.isSetAccessorDeclaration(hits[1])) ||
      (ts.isSetAccessorDeclaration(hits[0]) && ts.isGetAccessorDeclaration(hits[1])))
  ) {
    const mems = hits[0].parent.members ?? hits[0].parent.properties ?? [];
    const i0 = mems.indexOf(hits[0]);
    const i1 = mems.indexOf(hits[1]);
    if (i0 >= 0 && i1 >= 0 && Math.abs(i0 - i1) === 1) {
      const first = i0 < i1 ? hits[0] : hits[1];
      const second = i0 < i1 ? hits[1] : hits[0];
      node = first;
      end = second.getEnd();
    }
  }
  if (!node) {
    if (hits.length !== 1) {
      const code = hits.length ? 'AMBIG_TARGET' : 'NO_TARGET';
      throw Object.assign(new Error(`${code} ${fn}`), { code });
    }
    node = hits[0];
    if (
      ts.isVariableDeclaration(node) &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.declarations.length === 1 &&
      ts.isVariableStatement(node.parent.parent)
    ) {
      node = node.parent.parent;
    }
    end = node.getEnd();
  }
  let from = node.getStart(sf);
  let overloads = 0;
  const sibsList = ts.isFunctionDeclaration(node)
    ? node.parent.statements ?? []
    : ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)
      ? node.parent.members
      : null;
  if (sibsList && node.name) {
    const i = sibsList.indexOf(node);
    const nm = node.name.getText(sf);
    for (let k = i - 1; k >= 0; k--) {
      const p = sibsList[k];
      if (p.kind === node.kind && !p.body && p.name?.getText(sf) === nm) {
        from = p.getStart(sf);
        overloads++;
      } else break;
    }
  }
  if (includeDoc) {
    const comments = ts.getLeadingCommentRanges(source, from === node.getStart(sf) ? node.getFullStart() : source.lastIndexOf('\n', from - 1));
    if (comments?.length) {
      const lastC = comments.at(-1);
      if (/^\s*$/.test(source.slice(lastC.end, from))) from = comments[0].pos;
    }
  }
  const ls = source.lastIndexOf('\n', from - 1) + 1;
  const start = /^[ \t]*$/.test(source.slice(ls, from)) ? ls : from;
  const fnText = source.slice(start, end);
  const lines = fnText.replace(/\r\n/g, '\n').split('\n');
  const width = String(lines.length).length;
  const code = lines.map((l, i) => `${String(i + 1).padStart(width)}|${l}`).join('\n');
  const mode = refs === true ? 'R4' : refs || null;
  const skel = mode ? refContext(sf, source, start, end, fnText, instr, mode) : '';
  const prompt = `${file} ${fn}${skel ? '\n' + skel : ''}\n${code}`;
  if (autoFull) {
    const full = buildFull();
    if (full.prompt.length <= prompt.length) return full;
  }
  return { file, source, sourceHash, fn, mode: 'slice', start, end, lines, eol, overloads, prompt, skel, baseSyntax };
}

const ZERO_PLUS_ALLOWED =
  /^\s*(?:$|\/\/|\/\*|\*|@|import\b|export\b|type\b|interface\b|enum\b|function\b|async\s+function\b|class\b|abstract\b|declare\b|const\b|let\b|var\b|public\b|private\b|protected\b|readonly\b|static\b|get\b|set\b|override\b)/;
const HDR = /^@{1,2}\s*(\d+)(?:\s*-\s*(\d+)|\s*(\+))?\s*(?:@@\s*)?(?:(?:\([^)]*\)|\/\/.*|:)\s*)?$/;
const FENCE_OPEN = /^\s*```[A-Za-z0-9_+-]*\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const PARTIAL_LINENUM =
  /^\s*\d+\|(?:\s|$|(?:export|import|const|let|var|return|if|else|for|while|do|switch|case|default|try|catch|finally|throw|function|class|async|await|break|continue|interface|type|enum|public|private|protected|readonly|static|get|set)\b|\/\/|\/\*|[}\]);])/;

function advanceTpl(line, inTpl) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inTpl) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '`') inTpl = false;
    } else if (q) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === q) q = null;
    } else {
      if (ch === '/' && line[i + 1] === '/') break;
      if (ch === "'" || ch === '"') q = ch;
      else if (ch === '`') inTpl = true;
    }
  }
  return inTpl;
}
const hasLaterBacktick = (arr, from) => {
  for (let j = from; j < arr.length; j++) if (/(^|[^\\])(\\\\)*`/.test(arr[j])) return true;
  return false;
};

function extractFencedBlocks(rawLines, fromIdx) {
  const blocks = [];
  let i = fromIdx;
  while (i < rawLines.length) {
    if (FENCE_OPEN.test(rawLines[i])) {
      let j = i + 1;
      while (j < rawLines.length && !FENCE_CLOSE.test(rawLines[j])) j++;
      blocks.push({ lines: rawLines.slice(i + 1, j), closed: j < rawLines.length });
      i = j + 1;
    } else i++;
  }
  return blocks;
}

// v104c output cleaner: removes trailing closing XML tags, stray single-word junk after delete headers, and self-correction prefixes.
export function cleanAilOutput(text0) {
  let text = String(text0 ?? '').replace(/\r\n/g, '\n');
  text = text.replace(/(\s*<\/[A-Za-z_][\w:.-]*>)+\s*$/, '');
  text = text.replace(/(^|\n)(@\d+(?:-\d+)?)\n[a-z_]\w*[ \t]*$/, '$1$2');
  const lines = text.split('\n');
  let last = -1;
  lines.forEach((l, i) => {
    if (/^\s*(Wait\b|Actually\b|Hmm\b|Oops\b|Let me (redo|re-?do|fix|correct)|That'?s wrong|No,? wait)/i.test(l)) last = i;
  });
  if (last < 0) return text;
  const tail = lines.slice(last + 1).join('\n');
  return /^(?:@\d|(?:---\s+)?@\+(?:after|before)\s|---\s+@)/m.test(tail) ? tail.replace(/^\s*\n/, '') : text;
}

export function parseAilEdits(resp) {
  let t = String(resp ?? '').replace(/\r\n/g, '\n');
  const rawLines = t.split('\n');
  const f0 = rawLines.findIndex((l) => l.trim() !== '');
  if (f0 >= 0 && FENCE_OPEN.test(rawLines[f0])) {
    const blocks = extractFencedBlocks(rawLines, f0);
    if (blocks.length === 1) {
      t = blocks[0].lines.join('\n') + (blocks[0].closed ? '\n' : '');
    } else {
      const hdrBlocks = blocks.filter((b) => b.lines.some((l) => HDR.test(l.trimEnd())));
      const pick = hdrBlocks.length ? hdrBlocks : [blocks[0]];
      t = pick.map((b) => b.lines.join('\n')).join('\n') + (pick.at(-1).closed ? '\n' : '');
    }
  } else if (f0 >= 0 && !HDR.test(rawLines[f0].trimEnd())) {
    const ff = rawLines.findIndex((l) => FENCE_OPEN.test(l));
    if (ff > f0 && rawLines.slice(f0, ff).every((l) => !HDR.test(l.trimEnd()))) {
      const blocks = extractFencedBlocks(rawLines, ff);
      const hdrBlocks = blocks.filter((b) => b.lines.some((l) => HDR.test(l.trimEnd())));
      if (hdrBlocks.length) t = hdrBlocks.map((b) => b.lines.join('\n')).join('\n') + (hdrBlocks.at(-1).closed ? '\n' : '');
    }
  }
  if (!t.trim()) return { hold: true, edits: [] };
  if (t.endsWith('\n')) t = t.slice(0, -1);
  const edits = [];
  const lines = t.split('\n');
  let cur = null;
  let inTpl = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = HDR.exec(line.trimEnd());
    if (m && !(cur && inTpl && hasLaterBacktick(lines, i + 1))) {
      cur = (edits.push({ a: +m[1], b: m[3] ? null : m[2] ? +m[2] : +m[1], body: [] }), edits.at(-1));
      inTpl = false;
    } else if (cur) {
      cur.body.push(line);
      inTpl = advanceTpl(line, inTpl);
    } else if (line.trim()) {
      return { err: ['FORMAT', line.slice(0, 60)] };
    }
  }
  for (const e of edits) {
    if (e.body.length >= 2 && FENCE_OPEN.test(e.body[0])) {
      let last = e.body.length - 1;
      while (last > 0 && e.body[last].trim() === '') last--;
      if (last > 0 && FENCE_CLOSE.test(e.body[last])) e.body = e.body.slice(1, last);
    }
    let tpl = false;
    for (const l of e.body) {
      if (!tpl && /^\s*```/.test(l)) return { err: ['FORMAT', 'unexpected code fence in edit body'] };
      tpl = advanceTpl(l, tpl);
    }
    const ne = e.body.filter((l) => l !== '');
    if (ne.length && ne.every((l) => /^\s*\d+\|/.test(l))) {
      e.body = e.body.map((l) => l.replace(/^\s*\d+\|/, ''));
    } else if (ne.some((l) => PARTIAL_LINENUM.test(l))) {
      let tpl2 = false;
      e.body = e.body.map((l) => {
        const out = !tpl2 && PARTIAL_LINENUM.test(l) ? l.replace(/^\s*\d+\|/, '') : l;
        tpl2 = advanceTpl(out, tpl2);
        return out;
      });
    }
  }
  return { edits };
}

const STMT_KINDS = new Set([
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
]);
const STMT_START =
  /^\s*(?:if|for|while|do|switch|try|return|throw|break|continue|await|this|else)\b|^\s*(?:[A-Za-z_$][\w$.]*(?:\[[^\]]*\])?\s*(?:=(?!=)|\+=|-=|\|\|=|&&=|\?\?=|\(|\.)|\+\+|--)/;
const DECL_START =
  /^\s*(?:export|import|function|async\s+function|class|abstract|interface|type|enum|declare|namespace|module|const|let|var|@|\/\/|\/\*|\*)/;
const PROSE_STARTERS =
  /^(?:wait|note|notes|actually|correction|oops|sorry|hmm|explanation|this|these|the|here|i|we|so|since|because|let me|now|also|however|above|in|to|it|my)\b/i;
const CODEISH = /[;{}=<>`$|&[\]()]|=>|\/\//;

const proseLine = (l) => {
  const t = l.trim();
  return !!t && !CODEISH.test(t.replace(/'[^']*'|"[^"]*"/g, '')) && t.split(/\s+/).length >= 3 && /^[A-Za-z]/.test(t);
};
function isProseParagraph(ls) {
  if (!ls.length || !ls.every(proseLine)) return false;
  const first = ls[0].trim();
  const last = ls.at(-1).trim();
  return /[.!?:]$/.test(last) && (/^[A-Z]/.test(first) || PROSE_STARTERS.test(first));
}
export function stripTailProse(body) {
  let b = body.slice();
  let removed = 0;
  for (;;) {
    let end = b.length;
    while (end > 0 && b[end - 1].trim() === '') end--;
    if (end === 0) break;
    let s = end;
    while (s > 0 && b[s - 1].trim() !== '') s--;
    const para = b.slice(s, end);
    const sep = s > 0 && b[s - 1].trim() === '';
    if (
      (sep || (s > 0 && para.length === 1 && PROSE_STARTERS.test(para[0].trim()) && para[0].trim().split(/\s+/).length >= 4)) &&
      isProseParagraph(para)
    ) {
      b = b.slice(0, s);
      removed++;
      if (s === 0) break;
    } else break;
  }
  while (b.length && b.at(-1).trim() === '') b.pop();
  return { body: b, removed };
}
export const normBody = (b) => b.map((l) => l.trim()).filter(Boolean).join('\n');

export function bodyInfo(snap) {
  if (snap._bi !== undefined) return snap._bi;
  let info = null;
  try {
    const sf = sfOf(snap.file, snap.source);
    let node = null;
    const target = snap.target ?? (snap.fn && snap.fn !== '<file>' ? snap.fn : null);
    if (target) {
      const hits = findFn(sf, target);
      if (hits.length === 1) node = hits[0];
    }
    if (node) {
      let body = node.body ?? node.initializer?.body ?? null;
      if (!body && ts.isVariableDeclaration(node) && node.initializer) {
        const ini = node.initializer;
        body = ini.body ?? ini.arguments?.find((a) => a.body)?.body ?? null;
      }
      if (body && ts.isBlock(body)) {
        const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
        const base = lineOf(snap.start ?? 0) - 1;
        const open = lineOf(body.getStart(sf)) - base;
        const close = lineOf(body.getEnd() - 1) - base;
        const start = lineOf(node.getStart(sf)) - base;
        const fnNode = node.parameters
          ? node
          : node.initializer?.parameters
            ? node.initializer
            : node.initializer?.arguments?.find((x) => x.parameters) ?? null;
        const params = new Set();
        const addNames = (nm) => {
          if (ts.isIdentifier(nm)) params.add(nm.text);
          else nm.elements?.forEach((el) => el.name && addNames(el.name));
        };
        fnNode?.parameters?.forEach((pa) => addNames(pa.name));
        info = { open, close, start: Math.max(1, start), multiline: close > open, params };
      }
    }
  } catch {
    // ignore
  }
  return (snap._bi = info);
}
const bodyHint = (snap) => {
  const bi = bodyInfo(snap);
  return bi ? ` — first statement inside the function body goes after line ${bi.open}: use @${bi.open}+` : '';
};

function relocate(e, snap, notes) {
  if (e.b !== null || !e.body.length) return;
  const bi = bodyInfo(snap);
  if (!bi || !bi.multiline) return;
  const first = e.body.find((l) => l.trim() !== '');
  if (first === undefined) return;
  const usesParam =
    /^\s*(?:const|let|var)\b/.test(first) &&
    [...(bi.params ?? [])].some((pn) => e.body.some((l) => new RegExp('(^|[^\\w$.])' + pn.replace(/\$/g, '\\$') + '(?![\\w$])').test(l)));
  if (!usesParam && (DECL_START.test(first) || !STMT_START.test(first))) return;
  const inRange = snap.mode === 'slice' ? e.a >= 0 && e.a < bi.open : e.a >= bi.start - 1 && e.a < bi.open;
  if (!inRange) return;
  const from = e.a;
  e.a = bi.open;
  const nextIdx = Math.min(bi.open, snap.lines.length - 1);
  const ref = snap.lines[nextIdx] ?? '';
  const ind = ref.match(/^[ \t]*/)?.[0] || '  ';
  if (!/^[ \t]/.test(first)) e.body = e.body.map((l) => (l.trim() === '' ? l : ind + l));
  notes.push(`RELOCATED @${from}+ -> @${bi.open}+`);
}

export function parseAilV10(resp, snap) {
  const notes = [];
  const t = String(resp ?? '').replace(/\r\n/g, '\n');
  let lines = t.split('\n');
  const f0 = lines.findIndex((l) => l.trim() !== '');
  if (f0 >= 0 && !FENCE_OPEN.test(lines[f0]) && !HDR.test(lines[f0].trimEnd())) {
    const h = lines.findIndex((l) => HDR.test(l.trimEnd()));
    if (h > f0) {
      const pre = lines.slice(0, h);
      const nonBlank = pre.filter((l) => l.trim() !== '');
      if (!nonBlank.some((l) => FENCE_OPEN.test(l)) && isProseParagraph(nonBlank)) {
        lines = lines.slice(h);
        notes.push('STRIPPED leading prose');
      }
    }
  }
  const p = parseAilEdits(lines.join('\n'));
  if (p.err || p.hold) return p;
  for (const e of p.edits) {
    const r = stripTailProse(e.body);
    if (r.removed) {
      e.body = r.body;
      notes.push(`STRIPPED ${r.removed} trailing prose paragraph(s) in @${e.a}${e.b === null ? '+' : ''}`);
    }
  }
  for (const e of p.edits) relocate(e, snap, notes);
  const out = [];
  for (const e of p.edits) {
    const key = normBody(e.body);
    const dupIdx = out.findIndex((o) => o.a === e.a && o.b === e.b && normBody(o.body) === key && key !== '');
    if (dupIdx >= 0) {
      out[dupIdx] = e;
      notes.push(`MERGED duplicate block @${e.a}${e.b === null ? '+' : ''}`);
    } else out.push(e);
  }
  p.edits = out;
  p.notes = notes;
  return p;
}

function strayStatements(file, before, after) {
  const cnt = (src) => {
    const sf = sfOf(file, src);
    let n = 0;
    const hasJump = (node) => {
      let f = false;
      (function w(x) {
        if (f) return;
        if (ts.isFunctionLike(x) || ts.isClassLike(x)) return;
        if (ts.isReturnStatement(x)) {
          f = true;
          return;
        }
        ts.forEachChild(x, w);
      })(node);
      return f;
    };
    for (const st of sf.statements) if (STMT_KINDS.has(st.kind) && hasJump(st)) n++;
    return n;
  };
  const b = cnt(before);
  const a = cnt(after);
  return a > b ? `return statement inserted outside any function (${a - b} new)` : null;
}

export function applyAilEdits(
  snap,
  resp,
  { syntaxCheck = true, semanticCheck = syntaxCheck, allowUnusedLocals = false, currentSource, truncated = false, repair = true, clean = true } = {}
) {
  const fail = (c, d) => ({ ok: false, diag: [c, d], error: `${c} ${d}` });
  if (truncated) return fail('TRUNCATED', 'response exceeded token limit');
  if (currentSource !== undefined && currentSource !== snap.source) return fail('STALE_SOURCE', 'source changed since slice');
  const cleaned = clean ? cleanAilOutput(resp) : String(resp ?? '');
  const p = repair ? parseAilV10(cleaned, snap) : parseAilEdits(cleaned);
  if (p.err) return fail('FORMAT', p.err[1]);
  if (p.hold) return { ok: true, hold: true, text: snap.source, edits: 0, notes: [] };
  const n = snap.lines.length;
  const spans = [];
  const notes = p.notes ?? [];
  for (const e of p.edits) {
    const ins = e.b === null;
    const lo = ins ? e.a + 1 : e.a;
    const hi = ins ? e.a : e.b;
    if (ins ? e.a < 0 || e.a > n : e.a < 1 || e.b < e.a || e.b > n) return fail('RANGE', `${e.a}-${e.b ?? '+'} / 1..${n}`);
    if (ins && !e.body.length) return fail('EMPTY_INSERT', `${e.a}+`);
    if (ins && e.a === 0 && snap.mode === 'slice') {
      const firstCode = e.body.find((l) => l.trim() !== '');
      if (firstCode && !ZERO_PLUS_ALLOWED.test(firstCode)) {
        return fail('INVALID_LOC', '@0+ inserts executable statement before function signature; use @1+ for inside body');
      }
    }
    if (ins && e.a >= 1 && e.body.length >= 2 && e.body[0] === snap.lines[e.a - 1] && !/^[}\]);,\s]*$/.test(e.body[0])) {
      return fail('ANCHOR_ECHO', `line ${e.a} repeated at start of @${e.a}+`);
    }
    spans.push({ lo, hi, body: e.body, ins });
  }
  spans.sort((x, y) => x.lo - y.lo || x.hi - y.hi);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].lo <= spans[i - 1].hi || (spans[i].lo === spans[i - 1].lo && spans[i].ins && spans[i - 1].ins)) {
      return fail('OVERLAP', `${spans[i - 1].lo}-${spans[i - 1].hi} & ${spans[i].lo}-${spans[i].hi}`);
    }
  }
  const out = [];
  let at = 1;
  for (const s of spans) {
    for (; at < s.lo; at++) out.push(snap.lines[at - 1]);
    out.push(...s.body);
    at = s.hi + 1;
  }
  for (; at <= n; at++) out.push(snap.lines[at - 1]);
  const text = snap.source.slice(0, snap.start) + out.join(snap.eol ?? '\n') + snap.source.slice(snap.end);
  if (text === snap.source) return fail('NOOP', '');
  if (syntaxCheck) {
    const s = synCount(snap.file, text);
    if (s > snap.baseSyntax) return fail('SYNTAX', `syntax errors increased by ${s - snap.baseSyntax}`);
  }
  if (semanticCheck) {
    const sem = semRegressions(snap.file, snap.source, text, snap, { allowUnusedLocals });
    if (sem.length) return fail('SEMANTIC', sem[0].slice(0, 120));
  }
  if (repair) {
    const st = strayStatements(snap.file, snap.source, text);
    if (st) return fail('STRAY_STATEMENT', st + bodyHint(snap));
  }
  return { ok: true, text, edits: spans.length, notes };
}

function stripOuterFence(raw) {
  const t = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  const m = t.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  return m ? m[1] : t;
}

// Applies combined AIL programs: top-level insertions (@+after/@+before <sym>), multi-function blocks (--- @<fn>), and single-target edits.
export function applyAilProgram(
  file,
  baseSrc,
  resp,
  { targetFn = null, syntaxCheck = true, semanticCheck = syntaxCheck, allowUnusedLocals = false, repair = true, clean = true } = {}
) {
  const raw = clean ? cleanAilOutput(resp) : String(resp ?? '');
  const stripped = stripOuterFence(raw);
  if (!stripped.trim()) return { ok: false, error: 'EMPTY_RESPONSE' };

  const lines0 = stripped.split('\n').filter((l) => !/^\s*<\/?br\s*\/?>\s*$/i.test(l));
  const isDirective = (l) =>
    /^(?:---\s+)?@\+(?:after|before)\s+[A-Za-z_$][\w$]*\s*$/.test(l.trim()) ||
    /^---\s+@[A-Za-z_$][\w$.>:]+\s*$/.test(l.trim());
  const isAnyHeader = (l) => isDirective(l) || /^@{1,2}\s*\d/.test(l.trim());

  const segs = [];
  let curSeg = null;
  for (const l of lines0) {
    if (isAnyHeader(l)) {
      curSeg = [l];
      segs.push(curSeg);
    } else if (curSeg) curSeg.push(l);
    else segs.push([l]);
  }
  const seen = new Set();
  const lines = [];
  for (const sg of segs) {
    if (!isAnyHeader(sg[0])) {
      lines.push(...sg);
      continue;
    }
    const r = stripTailProse(sg.slice(1));
    const key = sg[0].trim() + '\u0000' + normBody(r.body);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(sg[0], ...r.body);
  }

  const firstIdx = lines.findIndex(isAnyHeader);
  if (firstIdx < 0) return { ok: false, error: `UNRECOGNIZED_HEADER ${stripped.split('\n')[0].slice(0, 60)}` };

  const blocks = [];
  let curBlock = null;
  for (let i = firstIdx; i < lines.length; i++) {
    const t = lines[i].trim();
    const mIns = t.match(/^(?:---\s+)?@\+(after|before)\s+([A-Za-z_$][\w$]*)\s*$/);
    const mFn = !mIns && t.match(/^---\s+@([A-Za-z_$][\w$.>:]+)\s*$/);
    if (mIns) {
      curBlock = { kind: 'insert', dir: mIns[1], sym: mIns[2], lines: [] };
      blocks.push(curBlock);
    } else if (mFn) {
      curBlock = { kind: 'fn', fn: mFn[1], lines: [] };
      blocks.push(curBlock);
    } else {
      if (!curBlock) {
        curBlock = { kind: 'le', lines: [] };
        blocks.push(curBlock);
      }
      curBlock.lines.push(lines[i]);
    }
  }

  for (const b of blocks) {
    const r = stripTailProse(b.lines);
    if (r.removed) b.lines = r.body;
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    const key = normBody(b.lines);
    if (b.kind === 'le' || !key) continue;
    const j = blocks.findIndex(
      (o, k) => k < i && o.kind === b.kind && o.dir === b.dir && o.sym === b.sym && o.fn === b.fn && normBody(o.lines) === key
    );
    if (j >= 0) blocks.splice(i, 1);
  }

  const eol = baseSrc.includes('\r\n') ? '\r\n' : '\n';
  let cur = baseSrc;
  const allNotes = [];
  let editCount = 0;

  for (const b of blocks) {
    const body = b.lines.join('\n').replace(/\n+$/, '');
    if (!body.trim()) continue;
    if (b.kind === 'insert') {
      const sf = sfOf(file, cur);
      const st = findTopStmt(sf, b.sym);
      if (!st) return { ok: false, error: `ANCHOR_NOT_FOUND ${b.sym}` };
      const codeEol = body.replace(/\n/g, eol);
      if (b.dir === 'before') {
        cur = cur.slice(0, st.getStart(sf)) + codeEol + eol + eol + cur.slice(st.getStart(sf));
      } else {
        cur = cur.slice(0, st.end) + eol + eol + codeEol + cur.slice(st.end);
      }
      editCount++;
    } else if (b.kind === 'fn') {
      let snap;
      try {
        snap = sliceFunction(file, cur, b.fn, { refs: false });
      } catch (e) {
        return { ok: false, error: `SLICE_ERR ${b.fn}: ${e.message}` };
      }
      const r = applyAilEdits(snap, body + '\n', { syntaxCheck, semanticCheck, allowUnusedLocals, repair, clean: false });
      if (!r.ok) return r;
      cur = r.text;
      editCount += r.edits || 1;
      if (r.notes?.length) allNotes.push(...r.notes);
    } else {
      let snap;
      if (targetFn) {
        try {
          snap = sliceFunction(file, cur, targetFn, { refs: false });
        } catch (e) {
          return { ok: false, error: `SLICE_ERR ${targetFn}: ${e.message}` };
        }
      } else {
        const flines = cur.replace(/\r\n/g, '\n').split('\n');
        snap = {
          file,
          source: cur,
          sourceHash: hashSource(cur),
          fn: '<file>',
          mode: 'full',
          start: 0,
          end: cur.length,
          lines: flines,
          eol,
          baseSyntax: synCount(file, cur),
        };
      }
      const r = applyAilEdits(snap, body + '\n', { syntaxCheck, semanticCheck, allowUnusedLocals, repair, clean: false });
      if (!r.ok) return r;
      cur = r.text;
      editCount += r.edits || 1;
      if (r.notes?.length) allNotes.push(...r.notes);
    }
  }

  if (cur === baseSrc) return { ok: false, error: 'NOOP' };
  if (syntaxCheck) {
    const baseSyn = synCount(file, baseSrc);
    const curSyn = synCount(file, cur);
    if (curSyn > baseSyn) return { ok: false, error: `SYNTAX_INCREASED ${baseSyn}->${curSyn}` };
  }
  return { ok: true, text: cur, edits: editCount, notes: allNotes };
}

export function oracleEdits(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const hunks = [];
  if (A.length * B.length <= 160000) {
    const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
    for (let i = A.length - 1; i >= 0; i--) {
      for (let j = B.length - 1; j >= 0; j--) {
        L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    let h = null;
    const flush = () => {
      if (h) {
        hunks.push(h);
        h = null;
      }
    };
    while (i < A.length || j < B.length) {
      if (i < A.length && j < B.length && A[i] === B[j]) {
        flush();
        i++;
        j++;
      } else {
        h ??= { s: pre + i, e: pre + i, body: [] };
        if (j < B.length && (i >= A.length || L[i][j + 1] >= L[i + 1][j])) h.body.push(B[j++]);
        else {
          i++;
          h.e = pre + i;
        }
      }
    }
    flush();
  } else {
    hunks.push({ s: pre, e: pre + A.length, body: B });
  }
  return (
    hunks
      .map((h) =>
        h.s === h.e
          ? `@${h.s}+\n${h.body.join('\n')}`
          : `@${h.s + 1 === h.e ? h.e : `${h.s + 1}-${h.e}`}${h.body.length ? '\n' + h.body.join('\n') : ''}`
      )
      .join('\n') + '\n'
  );
}

function resolveSafeFile(projectDir, relFile) {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Directory not found: ${projectDir}`);
  }
  const abs = path.resolve(root, relFile);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes projectDir: ${relFile}`);
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`File not found: ${relFile}`);
  }
  return { root, abs, rel: rel.replace(/\\/g, '/') };
}

export function sliceOnDisk(projectDir, relFile, targetFn, opts = {}) {
  const { abs, rel } = resolveSafeFile(projectDir, relFile);
  const source = fs.readFileSync(abs, 'utf8');
  const snap = sliceFunction(rel, source, targetFn, opts);
  return {
    ok: true,
    file: rel,
    fn: snap.fn,
    mode: snap.mode,
    sourceHash: snap.sourceHash,
    lineCount: snap.lines.length,
    overloads: snap.overloads,
    slicePrompt: snap.prompt,
    systemHint: AIL_SYSTEM_PROMPT,
  };
}

export function applyAilOnDisk(
  projectDir,
  relFile,
  patch,
  {
    targetFn = null,
    sourceHash = null,
    dryRun = false,
    syntaxCheck = true,
    semanticCheck = true,
    allowUnusedLocals = false,
  } = {}
) {
  const { abs, rel } = resolveSafeFile(projectDir, relFile);
  const before = fs.readFileSync(abs, 'utf8');
  const actualHash = hashSource(before);
  if (sourceHash && sourceHash !== actualHash) {
    return { ok: false, error: `STALE_SOURCE expected=${sourceHash} actual=${actualHash}`, file: rel };
  }
  const r = applyAilProgram(rel, before, patch, { targetFn, syntaxCheck, semanticCheck, allowUnusedLocals });
  if (!r.ok) return { ok: false, error: r.error, file: rel };
  const afterHash = hashSource(r.text);
  const lineDiff = {
    beforeLines: before.replace(/\r\n/g, '\n').split('\n').length,
    afterLines: r.text.replace(/\r\n/g, '\n').split('\n').length,
  };
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      applied: false,
      file: rel,
      edits: r.edits,
      notes: r.notes,
      beforeHash: actualHash,
      afterHash,
      ...lineDiff,
      diff: oracleEdits(before.replace(/\r\n/g, '\n').split('\n'), r.text.replace(/\r\n/g, '\n').split('\n')).trimEnd(),
    };
  }
  try {
    fs.writeFileSync(abs, r.text, 'utf8');
  } catch (err) {
    try {
      fs.writeFileSync(abs, before, 'utf8');
    } catch {
      return { ok: false, error: `Rollback failed after write error: ${err.message}`, file: rel };
    }
    return { ok: false, error: `Write failed (rolled back): ${err.message}`, file: rel };
  }
  return {
    ok: true,
    dryRun: false,
    applied: true,
    file: rel,
    changedFiles: [rel],
    edits: r.edits,
    notes: r.notes,
    beforeHash: actualHash,
    afterHash,
    ...lineDiff,
    diff: oracleEdits(before.replace(/\r\n/g, '\n').split('\n'), r.text.replace(/\r\n/g, '\n').split('\n')).trimEnd(),
  };
}
