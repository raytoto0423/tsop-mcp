#!/usr/bin/env python3
# Gemini-pyop-worker.py — v0.4.0 Op-Protocol v1 Python AST + Tokenize Semantic Refactoring Worker
# Zero external dependencies (Python 3.8+ stdlib `ast` + `tokenize`).
# Supports: map, @rename (Symbol | Class.method), @addparam (Func | Class.method + call-site args), @move

import ast
import os
import io
import json
import keyword
import re
import sys
import tokenize


_PY_LINE_RE = re.compile(r"[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+")


def split_py_lines(src, keepends=True):
    """Split lines the way Python's tokenizer/ast do (only \\n, \\r\\n and \\r end a line).

    str.splitlines() also breaks on \\f \\v \\x1c-\\x1e \\x85 \\u2028 \\u2029, so line numbers drift away from
    ast/tokenize positions and every edit after such a character lands on the wrong text."""
    out = _PY_LINE_RE.findall(src)
    if not keepends:
        out = [l.rstrip("\r\n") for l in out]
    return out


def build_line_index(src):
    lines = split_py_lines(src)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    return lines, offsets


def compute_line_offsets(src):
    _, offsets = build_line_index(src)
    return offsets


def ast_byte_col_to_char_col(lines, lineno, byte_col):
    if lineno < 1 or lineno > len(lines):
        raise ValueError("AST line {} out of range (1..{})".format(lineno, len(lines)))
    line = lines[lineno - 1]
    if byte_col is None:
        return len(line)
    if byte_col < 0:
        raise ValueError("AST column {} is negative on line {}".format(byte_col, lineno))
    if line.isascii():
        if byte_col > len(line):
            raise ValueError("AST column {} beyond line {} length {}".format(byte_col, lineno, len(line)))
        return byte_col
    line_bytes = line.encode("utf-8")
    if byte_col > len(line_bytes):
        raise ValueError("AST column {} beyond line {} length {}".format(byte_col, lineno, len(line_bytes)))
    try:
        return len(line_bytes[:byte_col].decode("utf-8"))
    except UnicodeDecodeError:
        raise ValueError("AST column {} on line {} falls inside a multi-byte character".format(byte_col, lineno))


def ast_pos_to_char_pos(lines, lineno, byte_col):
    return (lineno, ast_byte_col_to_char_col(lines, lineno, byte_col))


def pos_to_offset(offsets, lineno, col, lines=None, is_byte_col=False):
    if is_byte_col and lines is not None:
        col = ast_byte_col_to_char_col(lines, lineno, col)
    return offsets[lineno - 1] + col


def reject_ambiguous_name_positions(rel, tree, symbol):
    """Distinct Name nodes reporting the same span (CPython <3.12 nested f-string format specs) cannot be
    edited reliably: one occurrence would be silently left behind. Refuse instead of half-renaming."""
    seen = {}
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and n.id == symbol:
            key = (n.lineno, n.col_offset, getattr(n, "end_lineno", None), getattr(n, "end_col_offset", None))
            if key in seen and seen[key] is not n:
                raise ValueError("Cannot safely rename '{}' in {}: nested f-string format spec gives ambiguous positions (line {}).".format(symbol, rel, n.lineno))
            seen[key] = n


def count_name_nodes(src, symbol, rel="<file>"):
    return sum(1 for n in ast.walk(ast.parse(src, filename=rel)) if isinstance(n, ast.Name) and n.id == symbol)


def tokenize_source(src):
    tokens = []
    reader = io.StringIO(src).readline
    for tok in tokenize.generate_tokens(reader):
        tokens.append(tok)
    return tokens


def apply_edits(src, edits):
    # edits: list of (start_offset, end_offset, replacement) or (start_offset, end_offset, replacement, expected_old)
    # Verify exact text match & non-overlapping spans before mutating to prevent silent corruption.
    unique = {}
    for item in edits:
        if len(item) == 4:
            s, e, rep, expected = item
        else:
            s, e, rep = item
            expected = None
        if s < 0 or e < s or e > len(src):
            raise ValueError("Edit span ({}, {}) out of bounds for length {}".format(s, e, len(src)))
        if expected is not None and src[s:e] != expected:
            raise ValueError(
                "Edit span guard mismatch at ({}, {}): expected {!r}, found {!r}".format(s, e, expected, src[s:e])
            )
        if (s, e) in unique and unique[(s, e)] != rep:
            raise ValueError("Conflicting edits for span ({}, {})".format(s, e))
        unique[(s, e)] = rep
    ordered_asc = sorted(unique.items(), key=lambda kv: (kv[0][0], kv[0][1]))
    prev_end = -1
    for (s, e), _ in ordered_asc:
        if s < prev_end:
            raise ValueError("Overlapping edit spans detected near offset {}".format(s))
        prev_end = e
    out = src
    for (s, e), rep in reversed(ordered_asc):
        out = out[:s] + rep + out[e:]
    return out


def rel_to_module(rel_path):
    p = rel_path.replace("\\", "/")
    if p.endswith(".py"):
        p = p[:-3]
    if p.endswith("/__init__"):
        p = p[:-9]
    elif p == "__init__":
        p = ""
    return p.replace("/", ".")


_ALL_MODULES = set()
_TARGET_NAMES = set()


def set_project_modules(files):
    _ALL_MODULES.clear()
    for rel in files:
        _ALL_MODULES.add(rel_to_module(rel))


def module_matches(import_mod, target_mod, target_stem):
    """Exact dotted-module match. A shorter/longer dotted suffix (source-root layouts) is accepted only when no other project module could be meant."""
    if not import_mod or not target_mod:
        return False
    if import_mod == target_mod:
        return True
    if target_mod.endswith("." + import_mod):
        if import_mod in _ALL_MODULES:
            return False
        others = [m for m in _ALL_MODULES if m != target_mod and (m == import_mod or m.endswith("." + import_mod))]
        return not others
    if import_mod.endswith("." + target_mod):
        return import_mod not in _ALL_MODULES
    return False


def resolve_from_module(rel, node):
    """Absolute dotted module an ImportFrom refers to (None when it cannot be resolved)."""
    lvl = getattr(node, "level", 0) or 0
    if lvl == 0:
        return node.module
    parts = rel.replace("\\", "/").split("/")[:-1]
    up = lvl - 1
    if up > len(parts):
        return None
    base = parts[: len(parts) - up]
    if node.module:
        base = base + node.module.split(".")
    return ".".join(base)


def dotted_name(expr):
    parts = []
    while isinstance(expr, ast.Attribute):
        parts.append(expr.attr)
        expr = expr.value
    if isinstance(expr, ast.Name):
        parts.append(expr.id)
        return ".".join(reversed(parts))
    return None


def collect_module_refs(rel, tree, target_mod, target_stem):
    """Returns (from_imports, module_aliases): ImportFrom nodes that import FROM the target module, and dotted names that denote the target module."""
    from_nodes = []
    aliases = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            mod = resolve_from_module(rel, node)
            if mod and module_matches(mod, target_mod, target_stem):
                from_nodes.append(node)
            for a in node.names:
                full = (mod + "." + a.name) if mod else a.name
                if mod is not None and module_matches(full, target_mod, target_stem):
                    aliases.add(a.asname or a.name)
        elif isinstance(node, ast.Import):
            for a in node.names:
                if module_matches(a.name, target_mod, target_stem):
                    aliases.add(a.asname or a.name)
    return from_nodes, aliases


def names_in_tree(tree):
    out = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name):
            out.add(n.id)
        elif isinstance(n, ast.arg):
            out.add(n.arg)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(n.name)
        elif isinstance(n, ast.alias):
            out.add(n.asname or n.name.split(".")[0])
        elif isinstance(n, ast.ExceptHandler) and n.name:
            out.add(n.name)
        elif isinstance(n, (ast.Global, ast.Nonlocal)):
            out.update(n.names)
    return out


def _resolve_module_file(rel, mod, files):
    cands = [f for f in files if module_matches(mod, rel_to_module(f), "")]
    return cands[0] if len(cands) == 1 else None


def _resolve_base_ref(rel, tree, b, files):
    """(file, class_name) a base-class expression refers to, or None when it cannot be resolved."""
    if isinstance(b, ast.Name):
        for n in tree.body:
            if isinstance(n, ast.ClassDef) and n.name == b.id:
                return (rel, b.id)
        star = []
        for n in ast.walk(tree):
            if isinstance(n, ast.ImportFrom):
                mod = resolve_from_module(rel, n)
                for a in n.names:
                    if (a.asname or a.name) == b.id and mod:
                        f = _resolve_module_file(rel, mod, files)
                        return (f, a.name) if f else None
                    if a.name == "*":
                        star.append(n)
        return None
    if isinstance(b, ast.Attribute):
        base = dotted_name(b.value)
        if base is None:
            return None
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                for a in n.names:
                    if (a.asname or a.name) == base:
                        f = _resolve_module_file(rel, a.name, files)
                        return (f, b.attr) if f else None
            elif isinstance(n, ast.ImportFrom):
                mod = resolve_from_module(rel, n)
                for a in n.names:
                    if (a.asname or a.name) == base and mod:
                        f = _resolve_module_file(rel, mod + "." + a.name, files)
                        return (f, b.attr) if f else None
    return None


def class_descendants(files, cls_name, target_file=None):
    if target_file is not None:
        classes = []
        for rel0, src0 in files.items():
            t0 = ast.parse(src0, filename=rel0)
            for cn in ast.walk(t0):
                if isinstance(cn, ast.ClassDef):
                    classes.append((rel0, t0, cn))
        found = {(target_file, cls_name)}
        changed = True
        while changed:
            changed = False
            for rel0, t0, cn in classes:
                if (rel0, cn.name) in found:
                    continue
                for b in cn.bases:
                    ref = _resolve_base_ref(rel0, t0, b, files)
                    simple = b.id if isinstance(b, ast.Name) else (b.attr if isinstance(b, ast.Attribute) else None)
                    if (ref is not None and ref in found) or (ref is None and simple in {n for _, n in found}):
                        found.add((rel0, cn.name))
                        changed = True
                        break
        out = {n for _, n in found}
        out.discard(cls_name)
        return out
    bases_of = {}
    for rel0, src0 in files.items():
        for cn in ast.walk(ast.parse(src0, filename=rel0)):
            if isinstance(cn, ast.ClassDef):
                bs = set()
                for b in cn.bases:
                    if isinstance(b, ast.Name):
                        bs.add(b.id)
                    elif isinstance(b, ast.Attribute):
                        bs.add(b.attr)
                bases_of.setdefault(cn.name, set()).update(bs)
    found = {cls_name}
    changed = True
    while changed:
        changed = False
        for name, bs in bases_of.items():
            if name not in found and bs & found:
                found.add(name)
                changed = True
    found.discard(cls_name)
    return found


def _override_owners(files, descendants, name):
    """Descendant classes (project-wide) that define their own `name` (an override the rename/addparam would not follow)."""
    out = []
    for rel0, src0 in files.items():
        for cn in ast.walk(ast.parse(src0, filename=rel0)):
            if isinstance(cn, ast.ClassDef) and cn.name in descendants:
                if any(isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef)) and it.name == name for it in cn.body):
                    out.append("{}:{}".format(rel0, cn.name))
    return out


def _class_member_names(item):
    """Names bound directly in a class body statement (def / class / assignment targets)."""
    out = set()
    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        out.add(item.name)
    elif isinstance(item, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        tg = item.targets if isinstance(item, ast.Assign) else [item.target]
        for t in tg:
            for sub in ast.walk(t):
                if isinstance(sub, ast.Name):
                    out.add(sub.id)
    return out


def class_ancestors(files, cls_name):
    """Project-defined ancestor class names of cls_name (by simple base-name matching)."""
    bases_of = {}
    for rel0, src0 in files.items():
        for cn in ast.walk(ast.parse(src0, filename=rel0)):
            if isinstance(cn, ast.ClassDef):
                bs = bases_of.setdefault(cn.name, set())
                for b in cn.bases:
                    if isinstance(b, ast.Name):
                        bs.add(b.id)
                    elif isinstance(b, ast.Attribute):
                        bs.add(b.attr)
    found = set()
    todo = [cls_name]
    while todo:
        c = todo.pop()
        for b in bases_of.get(c, ()):
            if b not in found and b != cls_name:
                found.add(b)
                todo.append(b)
    return found


def _member_owners(files, class_names, name):
    out = []
    for rel0, src0 in files.items():
        for cn in ast.walk(ast.parse(src0, filename=rel0)):
            if isinstance(cn, ast.ClassDef) and cn.name in class_names:
                if any(name in _class_member_names(it) for it in cn.body):
                    out.append("{}:{}".format(rel0, cn.name))
    return out


def _is_dunder(n):
    return len(n) > 4 and n.startswith("__") and n.endswith("__")


def _plain_import_modules(expr, parents):
    """Names bound by plain `import x` (non-project modules) in the file containing expr."""
    root = expr
    while parents.get(root) is not None:
        root = parents[root]
    names = set()
    for n in ast.walk(root):
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.asname or True:
                    mod = a.name
                    if mod in _ALL_MODULES or any(m.endswith("." + mod) for m in _ALL_MODULES):
                        continue
                    names.add(a.asname or a.name.split(".")[0])
    return names


def _param_name(param_decl):
    m = re.match(r"\s*\*{0,2}\s*([A-Za-z_][A-Za-z0-9_]*)", param_decl or "")
    return m.group(1) if m else None


def _builtin_method_names():
    names = set()
    for t in (dict, list, set, frozenset, str, bytes, bytearray, tuple, int, float, complex, object):
        names.update(x for x in dir(t) if not x.startswith("__"))
    names.update(["read", "write", "close", "flush", "seek", "tell", "readline", "readlines", "start", "join", "acquire", "release", "send", "recv", "put", "submit", "result", "cancel"])
    return names


_BUILTIN_METHOD_NAMES = _builtin_method_names()


def build_symbol_map(files):
    lines = []
    total_chars = 0
    for rel in sorted(files.keys()):
        src = files[rel]
        total_chars += len(src)
        try:
            tree = ast.parse(src, filename=rel)
        except SyntaxError as exc:
            lines.append("{}: <SyntaxError line {}>".format(rel, exc.lineno))
            continue
        entries = []
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                prefix = "async def " if isinstance(node, ast.AsyncFunctionDef) else "def "
                arg_names = [a.arg for a in node.args.args]
                entries.append("{}{}({})".format(prefix, node.name, ", ".join(arg_names)))
            elif isinstance(node, ast.ClassDef):
                methods = []
                for item in node.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        m_args = [a.arg for a in item.args.args]
                        methods.append("{}({})".format(item.name, ", ".join(m_args)))
                entries.append("class {}{{ {} }}".format(node.name, "; ".join(methods)))
            elif isinstance(node, ast.Assign):
                for t in node.targets:
                    if isinstance(t, ast.Name):
                        entries.append("const {}".format(t.id))
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                entries.append("const {}".format(node.target.id))
        lines.append("{}: {}".format(rel, " | ".join(entries) if entries else "(empty)"))
    symbol_map = "\n".join(lines)
    return {
        "ok": True,
        "language": "python",
        "fileCount": len(files),
        "totalSourceChars": total_chars,
        "mapChars": len(symbol_map),
        "compressionPct": round((1.0 - (len(symbol_map) / float(max(1, total_chars)))) * 100.0, 1),
        "symbolMap": symbol_map,
    }


def find_def_name_token(tokens, def_node, target_name):
    # Find the exact NAME token matching target_name after `def` / `class` keyword starting at def_node.lineno
    start_line = def_node.lineno
    end_line = getattr(def_node, "end_lineno", start_line + 5)
    saw_kw = False
    for tok in tokens:
        if tok.start[0] < start_line:
            continue
        if tok.start[0] > end_line:
            break
        if tok.type == tokenize.NAME and tok.string in ("def", "class"):
            saw_kw = True
            continue
        if saw_kw and tok.type == tokenize.NAME and tok.string == target_name:
            return tok
    return None


def find_attr_token(tokens, attr_node, attr_name, lines=None):
    # Locate the exact NAME token for `.attr_name` at the end of attr_node span
    if lines is not None:
        s_pos = ast_pos_to_char_pos(lines, attr_node.lineno, attr_node.col_offset)
        end_lineno = getattr(attr_node, "end_lineno", attr_node.lineno)
        end_col = getattr(attr_node, "end_col_offset", None)
        e_pos = ast_pos_to_char_pos(lines, end_lineno, end_col) if end_col is not None else (end_lineno, 10**9)
    else:
        s_pos = (attr_node.lineno, attr_node.col_offset)
        e_pos = (getattr(attr_node, "end_lineno", attr_node.lineno), getattr(attr_node, "end_col_offset", 10**9))
    candidates = []
    prev_tok = None
    for tok in tokens:
        if tok.start >= s_pos and tok.end <= e_pos:
            if tok.type == tokenize.NAME and tok.string == attr_name:
                if prev_tok is not None and prev_tok.type == tokenize.OP and prev_tok.string == ".":
                    candidates.append(tok)
        if tok.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.COMMENT):
            prev_tok = tok
    return candidates[-1] if candidates else None


def find_import_name_token(tokens, import_node, old_name):
    s_line = import_node.lineno
    e_line = getattr(import_node, "end_lineno", s_line)
    saw_import = False
    prev_tok = None
    for tok in tokens:
        if tok.start[0] < s_line:
            continue
        if tok.start[0] > e_line:
            break
        if tok.type == tokenize.NAME and tok.string == "import":
            saw_import = True
            prev_tok = tok
            continue
        if saw_import and tok.type == tokenize.NAME and tok.string == old_name:
            if prev_tok is None or prev_tok.string != "as":
                return tok
        if tok.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT):
            prev_tok = tok
    return None



_COMPS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
_BUILTIN_CTORS = {"open", "list", "dict", "set", "frozenset", "tuple", "str", "bytes", "bytearray", "int", "float", "bool", "complex", "range", "object", "type", "iter", "zip", "map", "filter", "enumerate", "reversed", "sorted", "memoryview"}


def find_import_name_tokens(tokens, import_node, old_name):
    """All NAME tokens equal to `old_name` imported by name (not as an `as` target) in an ImportFrom statement."""
    s_line = import_node.lineno
    e_line = getattr(import_node, "end_lineno", s_line)
    saw_import = False
    prev = None
    out = []
    for tok in tokens:
        if tok.start[0] < s_line:
            continue
        if tok.start[0] > e_line:
            break
        if tok.type == tokenize.NAME and tok.string == "import" and not saw_import:
            saw_import = True
            prev = tok
            continue
        if saw_import and tok.type == tokenize.NAME and tok.string == old_name:
            if prev is None or prev.string != "as":
                out.append(tok)
        if tok.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT):
            prev = tok
    return out


def _is_nested_scope_node(node, parents):
    cur = parents.get(node)
    while cur is not None:
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return True
        cur = parents.get(cur)
    return False


def reject_nested_target_imports(rel, tree, parents, target_mod, target_stem, symbol, what):
    """Function/class-local imports of the target module/symbol make name resolution scope-dependent; refuse instead of corrupting."""
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        if not _is_nested_scope_node(node, parents):
            continue
        if isinstance(node, ast.ImportFrom):
            mod = resolve_from_module(rel, node)
            hit = False
            if mod and module_matches(mod, target_mod, target_stem):
                hit = any(a.name in (symbol, "*") for a in node.names)
            else:
                for a in node.names:
                    full = (mod + "." + a.name) if mod else a.name
                    if mod is not None and module_matches(full, target_mod, target_stem):
                        hit = True
            if hit:
                raise ValueError("Cannot safely {}: {}:{} imports the target inside a function/class scope; move that import to module level first.".format(what, rel, node.lineno))
        else:
            for a in node.names:
                if module_matches(a.name, target_mod, target_stem):
                    raise ValueError("Cannot safely {}: {}:{} imports the target module inside a function/class scope; move that import to module level first.".format(what, rel, node.lineno))


def _root_name_node(expr):
    while isinstance(expr, ast.Attribute):
        expr = expr.value
    return expr if isinstance(expr, ast.Name) else None


_OTHER_CLS_HERE = False
_CLS_ALIASES = set()
_FILE_ALIASES = set()


def setup_file_class_context(rel, tree, target_file, target_mod, target_stem, cls_name):
    """Decide whether the simple name `cls_name` in this file denotes the renamed class or an unrelated same-named class."""
    global _OTHER_CLS_HERE, _FILE_ALIASES, _CLS_ALIASES
    _OTHER_CLS_HERE = False
    _FILE_ALIASES = set()
    _CLS_ALIASES = set()
    if rel == target_file:
        return
    from_nodes, aliases = collect_module_refs(rel, tree, target_mod, target_stem)
    _FILE_ALIASES = set(aliases)
    for fn0 in from_nodes:
        for a0 in fn0.names:
            if a0.name == cls_name and a0.asname and a0.asname != cls_name:
                _CLS_ALIASES.add(a0.asname)
    from_ids = set(id(n) for n in from_nodes)
    local_cls = any(isinstance(n, ast.ClassDef) and n.name == cls_name for n in ast.walk(tree))
    imports_target = any(a.name in (cls_name, "*") for n in from_nodes for a in n.names)
    imp_other = False
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and id(n) not in from_ids:
            if any((a.asname or a.name) == cls_name for a in n.names):
                imp_other = True
    _OTHER_CLS_HERE = (local_cls or imp_other) and not imports_target


def _class_defines_name(cn, name):
    """True when a class body (or a `self.<name> = ...` store anywhere in it) defines `name` as method/field/attribute."""
    for it in cn.body:
        if name in _class_member_names(it):
            return True
    for n in ast.walk(cn):
        if isinstance(n, ast.Attribute) and n.attr == name and isinstance(n.ctx, ast.Store) and isinstance(n.value, ast.Name) and n.value.id == "self":
            return True
    return False


def _arg_names(args):
    out = []
    for a in list(getattr(args, "posonlyargs", [])) + list(args.args) + list(args.kwonlyargs):
        out.append(a.arg)
    if args.vararg:
        out.append(args.vararg.arg)
    if args.kwarg:
        out.append(args.kwarg.arg)
    return out


def _local_bindings(body_nodes):
    """Names bound directly in a function/class body (nested scopes excluded) minus global/nonlocal declarations."""
    bound = set()
    declared = set()

    def visit(n):
        if isinstance(n, (ast.Global, ast.Nonlocal)):
            declared.update(n.names)
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(n.name)
            return
        if isinstance(n, ast.Lambda):
            return
        if isinstance(n, _COMPS):
            for sub in ast.walk(n):
                if isinstance(sub, ast.NamedExpr) and isinstance(sub.target, ast.Name):
                    bound.add(sub.target.id)
            return
        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
            bound.add(n.id)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            bound.add(n.name)
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            for a in n.names:
                bound.add(a.asname or a.name.split(".")[0])
        elif hasattr(ast, "MatchAs") and isinstance(n, ast.MatchAs) and n.name:
            bound.add(n.name)
        elif hasattr(ast, "MatchStar") and isinstance(n, ast.MatchStar) and n.name:
            bound.add(n.name)
        elif hasattr(ast, "MatchMapping") and isinstance(n, ast.MatchMapping) and n.rest:
            bound.add(n.rest)
        for c in ast.iter_child_nodes(n):
            visit(c)

    for b in body_nodes:
        visit(b)
    return bound - declared, declared


def declared_global_or_nonlocal(tree, name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.Global, ast.Nonlocal)) and name in n.names:
            return True
    return False


def shadowed_name_ids(tree, symbol):
    """ids of ast.Name nodes named `symbol` that are bound by a local scope (parameter / local assignment / comprehension target)
    rather than referring to the module-level symbol."""
    res = set()

    def mark(n):
        for x in ast.walk(n):
            if isinstance(x, ast.Name) and x.id == symbol:
                res.add(id(x))

    def walk(n, shadow):
        if shadow is True:
            mark(n)
            return
        if shadow == "class" and isinstance(n, ast.Name) and n.id == symbol:
            res.add(id(n))
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            outer = shadow == "class"
            for d in n.decorator_list:
                walk(d, True if outer else False)
            for d in list(n.args.defaults) + [x for x in n.args.kw_defaults if x is not None]:
                walk(d, True if outer else False)
            _all_args = list(getattr(n.args, "posonlyargs", [])) + list(n.args.args) + list(n.args.kwonlyargs) + [x for x in (n.args.vararg, n.args.kwarg) if x is not None]
            for d in [a.annotation for a in _all_args if a.annotation is not None] + ([n.returns] if n.returns is not None else []):
                walk(d, True if outer else False)
            local, _ = _local_bindings(n.body)
            local = set(local) | set(_arg_names(n.args))
            sh = symbol in local
            for st in n.body:
                walk(st, sh)
            return
        if isinstance(n, ast.Lambda):
            local = set(_arg_names(n.args))
            for d in list(n.args.defaults) + [x for x in n.args.kw_defaults if x is not None]:
                walk(d, True if shadow == "class" else False)
            walk(n.body, symbol in local)
            return
        if isinstance(n, ast.ClassDef):
            local, _ = _local_bindings(n.body)
            sh = "class" if symbol in local else False
            for d in n.decorator_list + n.bases + [k.value for k in n.keywords]:
                walk(d, False)
            first = None
            if sh == "class":
                for i0, st0 in enumerate(n.body):
                    if symbol in _local_bindings([st0])[0]:
                        first = i0
                        break
            for i0, st in enumerate(n.body):
                if first is None or i0 < first:
                    walk(st, False if first is not None else sh)
                elif i0 == first:
                    if isinstance(st, ast.Assign):
                        for t in st.targets:
                            walk(t, "class")
                        walk(st.value, False)
                    elif isinstance(st, ast.AnnAssign):
                        walk(st.target, "class")
                        walk(st.annotation, False)
                        if st.value is not None:
                            walk(st.value, False)
                    elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                        walk(st, "class")
                    else:
                        if any(isinstance(x, ast.Name) and x.id == symbol and isinstance(x.ctx, ast.Load) for x in ast.walk(st)):
                            raise ValueError("Cannot safely rename '{}': a class body reads and binds it in the same statement (class-vs-global lookup is ambiguous); rename manually.".format(symbol))
                        walk(st, "class")
                else:
                    walk(st, sh)
            return
        if isinstance(n, _COMPS):
            gens = n.generators
            tnames = set()
            for g in gens:
                for sub in ast.walk(g.target):
                    if isinstance(sub, ast.Name):
                        tnames.add(sub.id)
            sh = symbol in tnames
            walk(gens[0].iter, shadow)
            for i, g in enumerate(gens):
                walk(g.target, sh)
                if i > 0:
                    walk(g.iter, sh)
                for c in g.ifs:
                    walk(c, sh)
            if isinstance(n, ast.DictComp):
                walk(n.key, sh)
                walk(n.value, sh)
            else:
                walk(n.elt, sh)
            return
        for c in ast.iter_child_nodes(n):
            walk(c, shadow)

    walk(tree, False)
    return res


def build_parent_map(tree):
    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node
    return parents


def _enclosing(node, parents, kinds):
    cur = parents.get(node)
    while cur is not None:
        if isinstance(cur, kinds):
            return cur
        cur = parents.get(cur)
    return None


_IMPORT_CACHE = {}


def _module_import_names(expr, parents):
    """Names bound by module-level or nested import statements in the file containing `expr` (cached per tree root)."""
    root = expr
    while parents.get(root) is not None:
        root = parents[root]
    key = id(root)
    if key not in _IMPORT_CACHE or _IMPORT_CACHE[key][0] is not root:
        names = set()
        for n in ast.walk(root):
            if isinstance(n, ast.Import):
                for a in n.names:
                    names.add(a.asname or a.name.split(".")[0])
            elif isinstance(n, ast.ImportFrom):
                for a in n.names:
                    names.add(a.asname or a.name)
        _IMPORT_CACHE[key] = (root, names)
    return _IMPORT_CACHE[key][1]


def classify_receiver(expr, parents, project_classes, cls_name, in_target_file, _depth=0):
    """Best-effort receiver typing: 'target' (the renamed class), 'other' (another project class) or 'unknown'."""
    if _depth > 3:
        return "unknown"
    tn = _TARGET_NAMES | {cls_name}
    if _OTHER_CLS_HERE:
        tn = tn - {cls_name}
        project_classes = set(project_classes) | {cls_name}
    if _CLS_ALIASES:
        tn = tn | _CLS_ALIASES
        project_classes = set(project_classes) - _CLS_ALIASES
    if isinstance(expr, ast.Constant) or isinstance(expr, (ast.JoinedStr, ast.List, ast.Dict, ast.Set, ast.Tuple, ast.ListComp, ast.DictComp, ast.SetComp)):
        return "other"
    if isinstance(expr, ast.Call):
        fn = expr.func
        imported = _module_import_names(expr, parents)
        if isinstance(fn, ast.Name) and fn.id == "super" and not expr.args:
            enc = _enclosing(expr, parents, (ast.ClassDef,))
            if enc is not None and enc.name in _TARGET_NAMES:
                return "target"
            return "other"
        if isinstance(fn, ast.Name) and fn.id == "super" and len(expr.args) == 2 and isinstance(expr.args[0], ast.Name):
            return "target" if expr.args[0].id in _TARGET_NAMES else "other"
        if isinstance(fn, ast.Name):
            if fn.id in tn:
                return "target"
            if fn.id in project_classes:
                return "other"
            if fn.id in imported or fn.id in _BUILTIN_CTORS:
                return "other"
            return "unknown"
        if isinstance(fn, ast.Attribute):
            if fn.attr == cls_name and dotted_name(fn.value) not in _FILE_ALIASES and fn.attr in tn:
                rn = _root_name_node(fn.value)
                if rn is not None and rn.id in imported:
                    return "other"
            if fn.attr in tn:
                return "target"
            if fn.attr in project_classes:
                return "other"
            root = fn
            while isinstance(root, ast.Attribute):
                root = root.value
            if isinstance(root, ast.Name) and root.id in imported:
                return "other"
        return "unknown"
    if not isinstance(expr, ast.Name):
        return "unknown"
    name = expr.id
    if name in tn:
        return "target"
    if name in project_classes:
        return "other"
    if name in _plain_import_modules(expr, parents) and name not in ("self", "cls"):
        return "other"
    if name in ("self", "cls"):
        enc = _enclosing(expr, parents, (ast.ClassDef,))
        if enc is None:
            return "unknown"
        if enc.name in tn and (in_target_file or enc.name != cls_name):
            return "target"
        for b in enc.bases:
            if (isinstance(b, ast.Name) and b.id in tn) or (isinstance(b, ast.Attribute) and b.attr in tn):
                return "target"
        return "other"
    scope = _enclosing(expr, parents, (ast.FunctionDef, ast.AsyncFunctionDef))
    if scope is None:
        scope = parents.get(expr)
        while scope is not None and not isinstance(scope, ast.Module):
            scope = parents.get(scope)
    if scope is None:
        return "unknown"
    kinds = []
    if isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
        allargs = list(scope.args.args) + list(scope.args.kwonlyargs) + list(getattr(scope.args, "posonlyargs", []))
        for a in allargs:
            if a.arg == name and a.annotation is not None:
                ann = a.annotation
                if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
                    aid = ann.value
                elif isinstance(ann, ast.Name):
                    aid = ann.id
                elif isinstance(ann, ast.Attribute):
                    aid = ann.attr
                    if aid == cls_name and dotted_name(ann.value) not in _FILE_ALIASES and not in_target_file:
                        aid = "\0other"
                else:
                    aid = None
                if aid == "\0other":
                    kinds.append("other")
                elif aid in tn:
                    kinds.append("target")
                elif aid in project_classes:
                    kinds.append("other")
                else:
                    kinds.append("unknown")
    for n in ast.walk(scope):
        if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in n.targets):
            kinds.append(classify_receiver(n.value, parents, project_classes, cls_name, in_target_file, _depth + 1))
        elif isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.target.id == name:
            if n.value is not None:
                kinds.append(classify_receiver(n.value, parents, project_classes, cls_name, in_target_file, _depth + 1))
            else:
                kinds.append("unknown")
        elif isinstance(n, (ast.With, ast.AsyncWith)) and any(isinstance(it.optional_vars, ast.Name) and it.optional_vars.id == name for it in n.items):
            for it in n.items:
                if isinstance(it.optional_vars, ast.Name) and it.optional_vars.id == name:
                    kinds.append(classify_receiver(it.context_expr, parents, project_classes, cls_name, in_target_file, _depth + 1))
        elif isinstance(n, (ast.For, ast.AsyncFor, ast.With, ast.AsyncWith, ast.NamedExpr)):
            for sub in ast.walk(n):
                if isinstance(sub, ast.Name) and sub.id == name and isinstance(sub.ctx, ast.Store):
                    kinds.append("unknown")
                    break
    if not kinds:
        return "unknown"
    if all(k == "target" for k in kinds):
        return "target"
    if all(k == "other" for k in kinds):
        return "other"
    return "unknown"


_DYNAMIC_ATTR_FUNCS = ("getattr", "hasattr", "setattr", "delattr")


def _call_func_name(call):
    f = call.func
    if isinstance(f, ast.Name):
        return f.id
    if isinstance(f, ast.Attribute):
        return f.attr
    return None


def reject_dynamic_refs(files, name, target_mod=None, target_stem=None, only_files=None):
    """Refuse when the name (or the target module) is reached through a string, which a rename cannot follow."""
    for rel, src in files.items():
        if only_files is not None and rel not in only_files:
            continue
        tree = ast.parse(src, filename=rel)
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fn = _call_func_name(node)
            if fn in _DYNAMIC_ATTR_FUNCS and len(node.args) >= 2:
                a1 = node.args[1]
                if isinstance(a1, ast.Constant) and a1.value == name:
                    raise ValueError("Cannot safely rename '{}': {}:{} reaches it by string ({}(..., '{}')), which a rename cannot follow. Update that call manually first.".format(name, rel, node.lineno, fn, name))
            if target_mod and fn in ("import_module", "__import__") and node.args:
                a0 = node.args[0]
                if isinstance(a0, ast.Constant) and isinstance(a0.value, str) and module_matches(a0.value, target_mod, target_stem):
                    raise ValueError("Cannot safely rename '{}': {}:{} imports the module by string ({}('{}')), so attribute uses of the name cannot be tracked.".format(name, rel, node.lineno, fn, a0.value))


def reject_reexport_users(files, target_file, symbol, reexporters):
    """A module that imports `symbol` from the target and exposes it must not be consumed under the old name elsewhere."""
    for rx in reexporters:
        rx_mod = rel_to_module(rx)
        rx_stem = rx_mod.split(".")[-1] if rx_mod else ""
        if not rx_mod:
            continue
        for rel, src in files.items():
            if rel in (rx, target_file):
                continue
            tree = ast.parse(src, filename=rel)
            fnodes, aliases = collect_module_refs(rel, tree, rx_mod, rx_stem)
            hit = any(a.name in (symbol, "*") for n0 in fnodes for a in n0.names)
            if not hit and aliases:
                for node in ast.walk(tree):
                    if isinstance(node, ast.Attribute) and node.attr == symbol and dotted_name(node.value) in aliases:
                        hit = True
                        break
            if hit:
                raise ValueError("Cannot safely rename '{}': {} re-exports it from {} and {} uses it through that module, so the old name would break there. Update the re-export chain manually first.".format(symbol, rx, target_file, rel))



def op_rename(files, target_file, symbol, new_name):
    if target_file not in files:
        raise ValueError("Target Python file not found: {}".format(target_file))
    if not new_name.isidentifier() or keyword.iskeyword(new_name):
        raise ValueError("Invalid Python identifier: {} (reserved keyword or not an identifier)".format(new_name))

    is_member = "." in symbol
    target_mod = rel_to_module(target_file)
    target_stem = target_mod.split(".")[-1] if target_mod else ""
    set_project_modules(files)
    _TARGET_NAMES.clear()

    if is_member:
        cls_name, method_name = symbol.split(".", 1)
        tree0 = ast.parse(files[target_file], filename=target_file)
        found_cls = None
        found_method = None
        for n in tree0.body:
            if isinstance(n, ast.ClassDef) and n.name == cls_name:
                found_cls = n
                for item in n.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == method_name:
                        found_method = item
                        break
        if found_cls is None or found_method is None:
            raise ValueError("Class method {} not found in {}".format(symbol, target_file))

        project_classes = set()
        other_owners = []
        for rel0, src0 in files.items():
            for cn in ast.walk(ast.parse(src0, filename=rel0)):
                if isinstance(cn, ast.ClassDef):
                    project_classes.add(cn.name)
                    if not (rel0 == target_file and cn.name == cls_name):
                        if _class_defines_name(cn, method_name):
                            other_owners.append(cn.name)
        reject_dynamic_refs(files, method_name)
        project_classes.discard(cls_name)
        descendants = class_descendants(files, cls_name, target_file)
        _TARGET_NAMES.update(descendants)
        project_classes -= descendants
        other_owners = [o for o in other_owners if o not in descendants]
        if _is_dunder(new_name) or _is_dunder(method_name):
            raise ValueError("Cannot rename {}.{} -> {}: dunder/special method names change protocol behaviour; rename manually.".format(cls_name, method_name, new_name))
        ov = _override_owners(files, descendants, method_name)
        if ov:
            raise ValueError("Cannot rename {}.{}: it is overridden in {} (the override would no longer match). Rename the overrides manually first.".format(cls_name, method_name, ", ".join(ov)))
        for item in found_cls.body:
            if new_name in _class_member_names(item):
                raise ValueError("Cannot rename {}.{} -> {}: the class already defines a member named '{}'.".format(cls_name, method_name, new_name, new_name))
        related = descendants | class_ancestors(files, cls_name)
        coll = _member_owners(files, related, new_name)
        if coll:
            raise ValueError("Cannot rename {}.{} -> {}: related class(es) {} already define '{}' (the rename would override or be overridden). Choose a different name.".format(cls_name, method_name, new_name, ", ".join(coll), new_name))

        next_files = dict(files)
        for rel, src in files.items():
            tree = ast.parse(src, filename=rel)
            tokens = tokenize_source(src)
            lines, offsets = build_line_index(src)
            edits = []

            if rel == target_file:
                for n in tree.body:
                    if isinstance(n, ast.ClassDef) and n.name == cls_name:
                        for item in n.body:
                            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == method_name:
                                tok = find_def_name_token(tokens, item, method_name)
                                if tok:
                                    edits.append((pos_to_offset(offsets, *tok.start), pos_to_offset(offsets, *tok.end), new_name, method_name))
                                for dec in item.decorator_list:
                                    if isinstance(dec, ast.Attribute) and dec.attr in ("setter", "getter", "deleter") and isinstance(dec.value, ast.Name) and dec.value.id == method_name:
                                        dn = dec.value
                                        ds = pos_to_offset(offsets, dn.lineno, dn.col_offset, lines=lines, is_byte_col=True)
                                        edits.append((ds, ds + len(method_name), new_name, method_name))

            parents = build_parent_map(tree)
            setup_file_class_context(rel, tree, target_file, target_mod, target_stem, cls_name)
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr == method_name:
                    kind = classify_receiver(node.value, parents, project_classes, cls_name, rel == target_file)
                    if kind == "other":
                        continue
                    if kind == "unknown" and method_name in _BUILTIN_METHOD_NAMES:
                        raise ValueError(
                            "Ambiguous method rename: '{}.{}' at {}:{} cannot be told apart from a built-in/stdlib method of the same name (receiver type unknown). Add a type annotation or rename manually.".format(
                                cls_name, method_name, rel, node.lineno))
                    if kind == "unknown" and other_owners:
                        raise ValueError(
                            "Ambiguous method rename: '{}.{}' at {}:{} cannot be told apart from {}.{} (receiver type unknown). Add a type annotation or rename manually.".format(
                                cls_name, method_name, rel, node.lineno, other_owners[0], method_name))
                    tok = find_attr_token(tokens, node, method_name, lines=lines)
                    if tok:
                        edits.append((pos_to_offset(offsets, *tok.start), pos_to_offset(offsets, *tok.end), new_name, method_name))

            if edits:
                next_files[rel] = apply_edits(src, edits)
        return next_files

    # Top-level symbol rename
    tree0 = ast.parse(files[target_file], filename=target_file)
    found_top = None
    for n in tree0.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == symbol:
            found_top = n
            break
        if isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Name) and t.id == symbol:
                    found_top = n
                    break
        if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.target.id == symbol:
            found_top = n
            break
    if found_top is None:
        raise ValueError("Top-level symbol '{}' not found in {}".format(symbol, target_file))

    if new_name != symbol and new_name in names_in_tree(tree0):
        raise ValueError("Cannot rename '{}' -> '{}': '{}' is already bound or used in {} (would silently merge or capture names).".format(symbol, new_name, new_name, target_file))

    reject_dynamic_refs(files, symbol, target_mod, target_stem)
    _reexporters = []
    for _rel, _src in files.items():
        if _rel == target_file:
            continue
        _fn1, _ = collect_module_refs(_rel, ast.parse(_src, filename=_rel), target_mod, target_stem)
        if any(a.name == symbol and a.asname is None for n1 in _fn1 for a in n1.names):
            _reexporters.append(_rel)
    reject_reexport_users(files, target_file, symbol, _reexporters)

    next_files = dict(files)
    for rel, src in files.items():
        tree = ast.parse(src, filename=rel)
        _fn0, _al0 = collect_module_refs(rel, tree, target_mod, target_stem)
        _refs_target = rel == target_file or any(a.name in (symbol, "*") for n0 in _fn0 for a in n0.names)
        if _refs_target and declared_global_or_nonlocal(tree, symbol):
            raise ValueError("Cannot safely rename '{}': it is declared global/nonlocal in {} (string-named binding).".format(symbol, rel))
        shadow_ids = shadowed_name_ids(tree, symbol)
        reject_ambiguous_name_positions(rel, tree, symbol)
        if rel != target_file:
            reject_nested_target_imports(rel, tree, build_parent_map(tree), target_mod, target_stem, symbol, "rename '{}'".format(symbol))
        tokens = tokenize_source(src)
        lines, offsets = build_line_index(src)
        edits = []

        imported_directly = False
        from_nodes, module_aliases = collect_module_refs(rel, tree, target_mod, target_stem)
        _import_done = {}

        for node in from_nodes:
            for alias in node.names:
                if alias.name == "*" and rel != target_file:
                    raise ValueError("Cannot safely rename '{}': {} uses 'from {} import *', so its uses of the name cannot be tracked.".format(symbol, rel, node.module or "."))
                if alias.name == symbol:
                    if not _import_done.get(id(node)):
                        _import_done[id(node)] = True
                        for tok in find_import_name_tokens(tokens, node, symbol):
                            edits.append((pos_to_offset(offsets, *tok.start), pos_to_offset(offsets, *tok.end), new_name, symbol))
                    if alias.asname is None:
                        imported_directly = True
        if imported_directly and rel != target_file and new_name in names_in_tree(tree):
            raise ValueError("Cannot rename '{}' -> '{}': '{}' is already bound or used in {} (would silently merge or capture names).".format(symbol, new_name, new_name, rel))

        if rel == target_file:
            for n in tree.body:
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == symbol:
                    tok = find_def_name_token(tokens, n, symbol)
                    if tok:
                        edits.append((pos_to_offset(offsets, *tok.start), pos_to_offset(offsets, *tok.end), new_name, symbol))
            for node in ast.walk(tree):
                if isinstance(node, ast.Name) and node.id == symbol and id(node) not in shadow_ids:
                    s = pos_to_offset(offsets, node.lineno, node.col_offset, lines=lines, is_byte_col=True)
                    end_col = getattr(node, "end_col_offset", None)
                    end_line = getattr(node, "end_lineno", None)
                    e = pos_to_offset(offsets, end_line, end_col, lines=lines, is_byte_col=True) if (end_col is not None and end_line is not None) else (s + len(symbol))
                    edits.append((s, e, new_name, symbol))
        else:
            if imported_directly:
                for node in ast.walk(tree):
                    if isinstance(node, ast.Name) and node.id == symbol and id(node) not in shadow_ids:
                        s = pos_to_offset(offsets, node.lineno, node.col_offset, lines=lines, is_byte_col=True)
                        end_col = getattr(node, "end_col_offset", None)
                        end_line = getattr(node, "end_lineno", None)
                        e = pos_to_offset(offsets, end_line, end_col, lines=lines, is_byte_col=True) if (end_col is not None and end_line is not None) else (s + len(symbol))
                        edits.append((s, e, new_name, symbol))
            if module_aliases:
                alias_shadow = set()
                for al in set(a.split(".")[0] for a in module_aliases):
                    alias_shadow |= shadowed_name_ids(tree, al)
                for node in ast.walk(tree):
                    if (
                        isinstance(node, ast.Attribute)
                        and node.attr == symbol
                        and dotted_name(node.value) in module_aliases
                        and not (_root_name_node(node.value) is not None and id(_root_name_node(node.value)) in alias_shadow)
                    ):
                        tok = find_attr_token(tokens, node, symbol, lines=lines)
                        if tok:
                            edits.append((pos_to_offset(offsets, *tok.start), pos_to_offset(offsets, *tok.end), new_name, symbol))

        if rel == target_file or imported_directly:
            for st in tree.body:
                tg = st.targets if isinstance(st, ast.Assign) else ([st.target] if isinstance(st, (ast.AnnAssign, ast.AugAssign)) else [])
                if any(isinstance(t, ast.Name) and t.id == "__all__" for t in tg) and isinstance(getattr(st, "value", None), (ast.List, ast.Tuple)):
                    for el in st.value.elts:
                        if isinstance(el, ast.Constant) and el.value == symbol:
                            es = pos_to_offset(offsets, el.lineno, el.col_offset, lines=lines, is_byte_col=True)
                            ee = pos_to_offset(offsets, el.end_lineno, el.end_col_offset, lines=lines, is_byte_col=True)
                            lit = src[es:ee]
                            if len(lit) >= 2 and lit[0] in "'\"" and lit[-1] == lit[0] and lit[1:-1] == symbol:
                                edits.append((es, ee, lit[0] + new_name + lit[0], lit))

        if edits:
            out_src = apply_edits(src, edits)
            if rel == target_file or imported_directly:
                left = count_name_nodes(out_src, symbol, rel)
                if left != len(shadow_ids):
                    raise ValueError("Cannot safely rename '{}' in {}: {} reference(s) would remain unrenamed (position mismatch).".format(symbol, rel, left - len(shadow_ids)))
            next_files[rel] = out_src
    return next_files


def find_def_param_close_paren(tokens, func_node):
    # Find the matching `)` closing the parameter list of func_node
    start_line = func_node.lineno
    saw_def = False
    depth = 0
    in_params = False
    has_existing_args = (
        len(func_node.args.args) > 0
        or len(getattr(func_node.args, "posonlyargs", [])) > 0
        or len(func_node.args.kwonlyargs) > 0
        or func_node.args.vararg is not None
        or func_node.args.kwarg is not None
    )
    for tok in tokens:
        if tok.start[0] < start_line:
            continue
        if not saw_def:
            if tok.type == tokenize.NAME and tok.string == "def":
                saw_def = True
            continue
        if tok.type == tokenize.OP and tok.string == "(":
            depth += 1
            in_params = True
        elif tok.type == tokenize.OP and tok.string == ")" and in_params:
            depth -= 1
            if depth == 0:
                return tok, has_existing_args
    return None, has_existing_args


def prev_is_comma(tokens, close_tok):
    """True when the last significant token before `close_tok` is a trailing comma."""
    prev = None
    for tok in tokens:
        if tok.start >= close_tok.start:
            break
        if tok.type in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT, tokenize.INDENT, tokenize.DEDENT):
            continue
        prev = tok
    return prev is not None and prev.type == tokenize.OP and prev.string == ","


def find_call_close_paren(tokens, call_node, lines=None):
    if lines is not None:
        end_lineno = getattr(call_node, "end_lineno", call_node.lineno)
        end_col = getattr(call_node, "end_col_offset", None)
        e_pos = ast_pos_to_char_pos(lines, end_lineno, end_col) if end_col is not None else (end_lineno, 10**9)
        fn_end_line = getattr(call_node.func, "end_lineno", call_node.lineno)
        fn_end_col = getattr(call_node.func, "end_col_offset", call_node.col_offset)
        func_end = ast_pos_to_char_pos(lines, fn_end_line, fn_end_col)
    else:
        e_pos = (getattr(call_node, "end_lineno", call_node.lineno), getattr(call_node, "end_col_offset", 10**9))
        func_end = (
            getattr(call_node.func, "end_lineno", call_node.lineno),
            getattr(call_node.func, "end_col_offset", call_node.col_offset),
        )
    depth = 0
    started = False
    for tok in tokens:
        if tok.start < func_end or tok.end > e_pos:
            continue
        if tok.type == tokenize.OP and tok.string == "(":
            depth += 1
            started = True
        elif tok.type == tokenize.OP and tok.string == ")" and started:
            depth -= 1
            if depth == 0:
                return tok
    return None


def op_addparam(files, target_file, func_spec, param_decl, call_arg):
    if target_file not in files:
        raise ValueError("Target Python file not found: {}".format(target_file))
    is_member = "." in func_spec
    target_mod = rel_to_module(target_file)
    target_stem = target_mod.split(".")[-1] if target_mod else ""
    set_project_modules(files)
    _TARGET_NAMES.clear()

    tree0 = ast.parse(files[target_file], filename=target_file)
    target_func = None
    cls_name = None
    func_name = func_spec
    if is_member:
        cls_name, func_name = func_spec.split(".", 1)
        for n in tree0.body:
            if isinstance(n, ast.ClassDef) and n.name == cls_name:
                for item in n.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == func_name:
                        target_func = item
                        break
    else:
        for n in tree0.body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == func_name:
                target_func = n
                break
    if target_func is None:
        raise ValueError("Function '{}' not found in {}".format(func_spec, target_file))

    ta = target_func.args
    do_calls = bool(call_arg) and call_arg != "_"
    if ta.kwarg is not None:
        raise ValueError("Cannot @addparam to '{}': its parameter list ends with **{}; the new parameter cannot be appended safely.".format(func_spec, ta.kwarg.arg))
    if do_calls and (ta.vararg is not None or len(ta.kwonlyargs) > 0):
        raise ValueError("Cannot @addparam with a call argument to '{}': it has *{} / keyword-only parameters, so a new parameter would be keyword-only and a positional call argument would bind wrongly. Use call:_ and update callers manually.".format(func_spec, ta.vararg.arg if ta.vararg else "..."))

    if do_calls and param_decl.strip().startswith("*"):
        raise ValueError("Cannot @addparam with a call argument: '{}' is a *args/**kwargs/keyword-only marker, so a call argument cannot be bound to it. Use call:_.".format(param_decl.strip()))
    if param_decl.strip().startswith("*") and ta.vararg is not None:
        raise ValueError("Cannot @addparam '{}' to '{}': it already has *{}.".format(param_decl.strip(), func_spec, ta.vararg.arg))
    new_pname = _param_name(param_decl)
    if new_pname:
        body_names = set()
        for st in target_func.body:
            body_names |= names_in_tree(st)
        for dec in target_func.decorator_list:
            body_names |= names_in_tree(dec)
        if new_pname in body_names or new_pname in [a.arg for a in ta.args + ta.kwonlyargs + list(getattr(ta, "posonlyargs", []))]:
            raise ValueError("Cannot @addparam '{}' to '{}': the name is already used inside the function (would shadow a global/outer binding or collide with an existing parameter).".format(new_pname, func_spec))
    n_positional = len(ta.args) + len(getattr(ta, "posonlyargs", []))
    _decos = set()
    for d in target_func.decorator_list:
        if isinstance(d, ast.Name):
            _decos.add(d.id)
        elif isinstance(d, ast.Attribute):
            _decos.add(d.attr)
    is_static = is_member and "staticmethod" in _decos
    is_classm = is_member and "classmethod" in _decos

    project_classes = set()
    other_owners = []
    if is_member:
        for rel0, src0 in files.items():
            for cn in ast.walk(ast.parse(src0, filename=rel0)):
                if isinstance(cn, ast.ClassDef):
                    project_classes.add(cn.name)
                    if not (rel0 == target_file and cn.name == cls_name):
                        if _class_defines_name(cn, func_name):
                            other_owners.append(cn.name)
        project_classes.discard(cls_name)
        descendants = class_descendants(files, cls_name, target_file)
        ov = _override_owners(files, descendants, func_name)
        if ov:
            raise ValueError("Cannot @addparam to {}: it is overridden in {} (the overrides would no longer accept the new argument). Update the overrides manually first.".format(func_spec, ", ".join(ov)))
        _TARGET_NAMES.update(descendants)
        project_classes -= descendants
        other_owners = [o for o in other_owners if o not in descendants]

    next_files = dict(files)
    for rel, src in files.items():
        tree = ast.parse(src, filename=rel)
        parents = build_parent_map(tree)
        if is_member:
            setup_file_class_context(rel, tree, target_file, target_mod, target_stem, cls_name)
        elif rel != target_file:
            reject_nested_target_imports(rel, tree, parents, target_mod, target_stem, func_name, "@addparam '{}'".format(func_name))
        tokens = tokenize_source(src)
        lines, offsets = build_line_index(src)
        edits = []

        if rel == target_file:
            t_node = None
            if is_member:
                for n in tree.body:
                    if isinstance(n, ast.ClassDef) and n.name == cls_name:
                        for item in n.body:
                            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == func_name:
                                t_node = item
            else:
                for n in tree.body:
                    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == func_name:
                        t_node = n
            if t_node is not None:
                close_tok, has_args = find_def_param_close_paren(tokens, t_node)
                if close_tok is None:
                    raise ValueError("Could not locate parameter list for {}".format(func_spec))
                ins = (", " if (has_args and not prev_is_comma(tokens, close_tok)) else "") + param_decl
                pos = pos_to_offset(offsets, *close_tok.start)
                edits.append((pos, pos, ins))

        if call_arg and call_arg != "_":
            direct_names = set()
            module_aliases = set()
            shadowed = set()
            if not is_member:
                if rel == target_file:
                    direct_names.add(func_name)
                from_nodes, module_aliases = collect_module_refs(rel, tree, target_mod, target_stem)
                for node in from_nodes:
                    for alias in node.names:
                        if alias.name == func_name:
                            direct_names.add(alias.asname or alias.name)
                        elif alias.name == "*":
                            direct_names.add(func_name)
                for dn in direct_names:
                    shadowed |= shadowed_name_ids(tree, dn)
                alias_shadow = set()
                for al in set(a.split(".")[0] for a in module_aliases):
                    alias_shadow |= shadowed_name_ids(tree, al)

            call_funcs = set(id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call))
            for node in ast.walk(tree):
                if not is_member and isinstance(node, ast.Name) and node.id in direct_names and isinstance(node.ctx, ast.Load) and id(node) not in shadowed and id(node) not in call_funcs:
                    raise ValueError("Cannot @addparam with a call argument: '{}' is referenced as a value (callback/decorator/assignment) at {}:{}; update that use manually or use call:_.".format(func_name, rel, node.lineno))
                if not is_member and isinstance(node, ast.Attribute) and node.attr == func_name and dotted_name(node.value) in module_aliases and id(node) not in call_funcs:
                    raise ValueError("Cannot @addparam with a call argument: '{}' is referenced as a value at {}:{}; update that use manually or use call:_.".format(func_name, rel, node.lineno))
                if is_member and isinstance(node, ast.Attribute) and node.attr == func_name and id(node) not in call_funcs and isinstance(node.ctx, ast.Load):
                    if classify_receiver(node.value, parents, project_classes, cls_name, rel == target_file) != "other":
                        raise ValueError("Cannot @addparam with a call argument: '{}.{}' is referenced as a value at {}:{}; update that use manually or use call:_.".format(cls_name, func_name, rel, node.lineno))
                if not isinstance(node, ast.Call):
                    continue
                matched = False
                if is_member:
                    if isinstance(node.func, ast.Attribute) and node.func.attr == func_name:
                        kind = classify_receiver(node.func.value, parents, project_classes, cls_name, rel == target_file)
                        if kind == "unknown" and func_name in _BUILTIN_METHOD_NAMES:
                            raise ValueError(
                                "Ambiguous method call: '{}.{}' at {}:{} cannot be told apart from a built-in/stdlib method of the same name (receiver type unknown). Add a type annotation or edit manually.".format(
                                    cls_name, func_name, rel, node.lineno))
                        if kind == "unknown" and other_owners:
                            raise ValueError(
                                "Ambiguous method call: '{}.{}' at {}:{} cannot be told apart from {}.{} (receiver type unknown). Add a type annotation or edit manually.".format(
                                    cls_name, func_name, rel, node.lineno, other_owners[0], func_name))
                        matched = kind != "other"
                else:
                    if isinstance(node.func, ast.Name) and node.func.id in direct_names and id(node.func) not in shadowed:
                        matched = True
                    elif (
                        isinstance(node.func, ast.Attribute)
                        and node.func.attr == func_name
                        and dotted_name(node.func.value) in module_aliases
                        and not (_root_name_node(node.func.value) is not None and id(_root_name_node(node.func.value)) in alias_shadow)
                    ):
                        matched = True
                if matched:
                    if any(isinstance(a, ast.Starred) for a in node.args) or any(k.arg is None for k in node.keywords):
                        raise ValueError("Cannot @addparam: call at {}:{} uses *args/**kwargs unpacking, so the new argument cannot be placed safely.".format(rel, node.lineno))
                    close_tok = find_call_close_paren(tokens, node, lines=lines)
                    if close_tok is not None:
                        has_call_args = (len(node.args) + len(node.keywords)) > 0
                        need_pos = n_positional
                        if is_static:
                            need_pos = n_positional
                        elif is_classm:
                            need_pos = max(0, n_positional - 1)
                        elif is_member and not ((isinstance(node.func.value, ast.Name) and node.func.value.id in (_TARGET_NAMES | {cls_name})) or (isinstance(node.func.value, ast.Attribute) and node.func.value.attr in (_TARGET_NAMES | {cls_name}))):
                            need_pos = max(0, n_positional - 1)
                        use_kw = bool(new_pname) and (len(node.keywords) > 0 or len(node.args) < need_pos)
                        carg = ("{}={}".format(new_pname, call_arg) if use_kw and not re.match(r"\s*" + re.escape(new_pname) + r"\s*=", call_arg) else call_arg)
                        ins = (", " if (has_call_args and not prev_is_comma(tokens, close_tok)) else "") + carg
                        pos = pos_to_offset(offsets, *close_tok.start)
                        edits.append((pos, pos, ins))

        if edits:
            next_files[rel] = apply_edits(src, edits)
    return next_files


def _bound_names_of_top(stmt):
    names = []
    if isinstance(stmt, ast.Import):
        for a in stmt.names:
            names.append(a.asname or a.name.split(".")[0])
    elif isinstance(stmt, ast.ImportFrom):
        for a in stmt.names:
            names.append(a.asname or a.name)
    elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        names.append(stmt.name)
    elif isinstance(stmt, ast.Assign):
        for t in stmt.targets:
            for sub in ast.walk(t):
                if isinstance(sub, ast.Name):
                    names.append(sub.id)
    elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
        names.append(stmt.target.id)
    return names


def _import_key(st, a):
    if isinstance(st, ast.ImportFrom):
        return ("from", st.level or 0, st.module or "", a.name)
    return ("import", 0, a.name, a.asname or "")


def _to_import_key(to_tree, bound):
    for st in to_tree.body:
        if isinstance(st, (ast.Import, ast.ImportFrom)):
            for a in st.names:
                b = a.asname or (a.name if isinstance(st, ast.ImportFrom) else a.name.split(".")[0])
                if b == bound:
                    return _import_key(st, a)
    return None


def _deep_bound_names(stmt):
    """Names bound by a top-level statement, including names bound inside compound statements (if/try/with/for/while/match)."""
    names = set(_bound_names_of_top(stmt))
    if not isinstance(stmt, (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        try:
            names |= set(_local_bindings([stmt])[0])
        except Exception:
            pass
    return list(names)


def import_name_for(to_file, files):
    """Dotted module name a file is imported by (drops a leading source-root dir such as 'src' that has no __init__.py)."""
    parts = to_file[:-3].split("/") if to_file.endswith(".py") else to_file.split("/")
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    for i in range(0, len(parts) - 1):
        dirs = parts[i:-1]
        if dirs and all("/".join(parts[: j + 1]) + "/__init__.py" in files for j in range(i, len(parts) - 1)):
            return ".".join(parts[i:])
    return ".".join(parts)


def _free_global_names(target_node, seg_text):
    """Names the moved def/class reads from module scope, resolved with Python's real scoping rules (symtable)."""
    import symtable
    seg = seg_text
    try:
        top = symtable.symtable(seg, "<move>", "exec")
    except (SyntaxError, TypeError, ValueError):
        top = None
    if top is None:
        used = set()
        local = set()
        for n in ast.walk(target_node):
            if isinstance(n, ast.Name):
                (used if isinstance(n.ctx, ast.Load) else local).add(n.id)
            elif isinstance(n, ast.arg):
                local.add(n.arg)
        return used - local
    needed = set()
    own = target_node.name

    def visit(tab, is_top):
        for sym in tab.get_symbols():
            nm = sym.get_name()
            if is_top:
                if sym.is_referenced() and nm != own:
                    needed.add(nm)
            elif sym.is_referenced() or sym.is_global():
                if sym.is_global() or tab.get_type() == "class":
                    needed.add(nm)
        for ch in tab.get_children():
            visit(ch, False)

    visit(top, True)
    return needed


def collect_move_dependencies(tree_from, target_node, from_file, to_file, existing_to_src, seg_text=None):
    for gn in ast.walk(target_node):
        if isinstance(gn, ast.Global):
            raise ValueError("Cannot @move '{}': it declares 'global {}', so it mutates module-level state of {} and would silently start mutating a different module's variable.".format(target_node.name, ", ".join(gn.names), from_file))
    needed = _free_global_names(target_node, seg_text)
    try:
        to_tree = ast.parse(existing_to_src) if existing_to_src else ast.Module(body=[], type_ignores=[])
    except SyntaxError:
        to_tree = ast.Module(body=[], type_ignores=[])
    to_bound = set()
    for st in to_tree.body:
        to_bound.update(_deep_bound_names(st))
    imports = []
    dep_errors = []
    for st in tree_from.body:
        if st is target_node:
            continue
        bound = _bound_names_of_top(st) if isinstance(st, (ast.Import, ast.ImportFrom)) else _deep_bound_names(st)
        hit = [b for b in bound if b in needed]
        if not hit:
            continue
        if isinstance(st, (ast.Import, ast.ImportFrom)):
            if isinstance(st, ast.ImportFrom) and (st.level or 0) > 0:
                if os.path.dirname(from_file) != os.path.dirname(to_file):
                    dep_errors.append("relative import '{}'".format(hit[0]))
                    continue
            if isinstance(st, ast.ImportFrom) and st.module == "__future__":
                continue
            keep = []
            for a in st.names:
                b = a.asname or (a.name if isinstance(st, ast.ImportFrom) else a.name.split(".")[0])
                if b in needed and b in to_bound:
                    if _to_import_key(to_tree, b) != _import_key(st, a):
                        raise ValueError("@move conflict: destination already binds '{}' to something different from what the moved code imports".format(b))
                if b in needed and b not in to_bound:
                    keep.append(a)
            if not keep:
                continue
            spec = ", ".join("{} as {}".format(a.name, a.asname) if a.asname else a.name for a in keep)
            if isinstance(st, ast.Import):
                imports.append("import {}".format(spec))
            else:
                imports.append("from {}{} import {}".format("." * (st.level or 0), st.module or "", spec))
        else:
            for b in hit:
                if b not in to_bound:
                    dep_errors.append(b)
                    break
                key = _to_import_key(to_tree, b)
                from_mod = rel_to_module(from_file)
                if not (key and key[0] == "from" and key[2] == from_mod and key[3] == b):
                    raise ValueError("@move conflict: {} already binds '{}' to something else, so the moved code would silently use that instead of {}.{}".format(to_file, b, from_mod, b))
    star_imports = [st for st in tree_from.body if isinstance(st, ast.ImportFrom) and any(a.name == "*" for a in st.names)]
    if star_imports:
        import builtins
        resolved = set()
        for st in tree_from.body:
            if st is not target_node:
                resolved.update(_deep_bound_names(st))
        unresolved = [n for n in needed if n not in resolved and n not in to_bound and n != target_node.name and not n.startswith("__") and not hasattr(builtins, n)]
        if unresolved:
            for st in star_imports:
                if (st.level or 0) > 0 and os.path.dirname(from_file) != os.path.dirname(to_file):
                    dep_errors.append("relative star import")
                    continue
                line = "from {}{} import *".format("." * (st.level or 0), st.module or "")
                if line not in imports:
                    imports.append(line)
    return imports, dep_errors


def insert_imports(imports, extracted, existing_to_src):
    # Imports are placed above the moved code; when to_file already has content they sit right before the moved block
    # (module-level imports anywhere above their first use are valid Python).
    return "\n".join(imports) + "\n\n\n" + extracted


def insert_import_after_header(src, line):
    """Insert `line` after the module docstring and any `from __future__` imports."""
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return line + "\n" + src
    last = 0
    _ls = split_py_lines(src)
    for _i in range(min(2, len(_ls))):
        if (_i == 0 and _ls[_i].startswith("#!")) or re.match(r"^[ \t\f]*#.*?coding[:=][ \t]*[-\w.]+", _ls[_i]):
            last = _i + 1
        else:
            break
    for i, st in enumerate(tree.body):
        if isinstance(st, ast.Expr) and i == 0 and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
            last = st.end_lineno
            continue
        if isinstance(st, ast.ImportFrom) and st.module == "__future__":
            last = st.end_lineno
            continue
        break
    ls = split_py_lines(src)
    head = "".join(ls[:last])
    rest = "".join(ls[last:])
    if head and not head.endswith("\n"):
        head += "\n"
    return head + line + "\n" + rest


_BLOCKED_SEGS = {"node_modules", "target", "__pycache__", "dist", "build"}


def _norm_rel(p):
    n = os.path.normpath(str(p).replace("\\", "/")).replace("\\", "/")
    return n[2:] if n.startswith("./") else n


def _is_pure_expr(n):
    if isinstance(n, (ast.Constant, ast.Name)):
        return True
    if isinstance(n, (ast.Tuple, ast.List, ast.Set)):
        return all(_is_pure_expr(e) for e in n.elts)
    if isinstance(n, ast.Dict):
        return all(k is None or _is_pure_expr(k) for k in n.keys) and all(_is_pure_expr(v) for v in n.values)
    if isinstance(n, ast.Attribute):
        return _is_pure_expr(n.value)
    return False


def module_has_side_effects(tree):
    """True when a module's top level runs anything beyond defs/classes/imports/literal constants."""
    for st in tree.body:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Import, ast.ImportFrom, ast.Pass)):
            continue
        if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant):
            continue
        if isinstance(st, ast.Assign) and _is_pure_expr(st.value):
            continue
        if isinstance(st, ast.AnnAssign) and (st.value is None or _is_pure_expr(st.value)):
            continue
        if isinstance(st, ast.If):
            t = st.test
            if (isinstance(t, ast.Name) and t.id == "TYPE_CHECKING") or (isinstance(t, ast.Attribute) and t.attr == "TYPE_CHECKING"):
                continue
        return True
    return False


def op_move(files, from_file, symbol, to_file):
    from_file = _norm_rel(from_file)
    if from_file not in files:
        raise ValueError("Source Python file not found: {}".format(from_file))
    to_file = _norm_rel(to_file)
    if from_file not in files:
        raise ValueError("Source Python file not found: {}".format(from_file))
    if from_file == to_file:
        raise ValueError("@move source and destination are identical: {}".format(from_file))
    if not to_file.endswith(".py"):
        raise ValueError("@move destination must be a .py file: {}".format(to_file))
    to_segs = to_file.split("/")
    if os.path.isabs(to_file) or ".." in to_segs or any(sg.startswith(".") and sg != "." for sg in to_segs) or any(sg.lower() in _BLOCKED_SEGS for sg in to_segs):
        raise ValueError("@move destination is not an allowed project source path: {}".format(to_file))
    set_project_modules(files)

    src_from = files[from_file]
    tree_from = ast.parse(src_from, filename=from_file)
    target_node = None
    for n in tree_from.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == symbol:
            target_node = n
            break
    if target_node is None:
        raise ValueError("Movable top-level def/class '{}' not found in {}".format(symbol, from_file))

    if to_file in files:
        try:
            to_tree0 = ast.parse(files[to_file], filename=to_file)
        except SyntaxError:
            to_tree0 = None
        if to_tree0 is not None:
            for st in to_tree0.body:
                if symbol in _bound_names_of_top(st):
                    raise ValueError("@move conflict: {} already defines or imports '{}'".format(to_file, symbol))

    start_line = target_node.lineno
    if getattr(target_node, "decorator_list", None):
        start_line = min(start_line, min(d.lineno for d in target_node.decorator_list))
    end_line = getattr(target_node, "end_lineno", target_node.lineno)

    lines_from = split_py_lines(src_from)
    extracted = "".join(lines_from[start_line - 1 : end_line])
    if not extracted.endswith("\n"):
        extracted += "\n"

    remaining_lines = lines_from[: start_line - 1] + lines_from[end_line:]
    new_from_src = "".join(remaining_lines).lstrip("\n")

    old_mod = rel_to_module(from_file)
    old_stem = old_mod.split(".")[-1] if old_mod else ""
    new_mod = rel_to_module(to_file)
    new_import_mod = import_name_for(to_file, files)

    # If from_file still uses `symbol`, add an import from new_mod
    try:
        rem_tree = ast.parse(new_from_src, filename=from_file)
        _sh = shadowed_name_ids(rem_tree, symbol)
        still_used = any(isinstance(n, ast.Name) and n.id == symbol and id(n) not in _sh for n in ast.walk(rem_tree))
        if still_used and to_file in files:
            try:
                to_tree_c = ast.parse(files[to_file], filename=to_file)
            except SyntaxError:
                to_tree_c = None
            if to_tree_c is not None:
                _fn, _al = collect_module_refs(to_file, to_tree_c, old_mod, old_stem)
                if _fn or _al:
                    raise ValueError("Cannot @move '{}': {} already imports from {} and {} still uses '{}', so the move would create a circular import.".format(symbol, to_file, from_file, from_file, symbol))
        if still_used and to_file in files:
            seen = set()
            todo = [to_file]
            while todo:
                cur_f = todo.pop()
                if cur_f in seen:
                    continue
                seen.add(cur_f)
                try:
                    t_cur = ast.parse(files[cur_f], filename=cur_f)
                except SyntaxError:
                    continue
                for n0 in ast.walk(t_cur):
                    mods = []
                    if isinstance(n0, ast.Import):
                        mods = [a.name for a in n0.names]
                    elif isinstance(n0, ast.ImportFrom):
                        m0 = resolve_from_module(cur_f, n0)
                        if m0 is not None:
                            mods = [m0] + [m0 + "." + a.name for a in n0.names]
                    for m in mods:
                        f2 = _resolve_module_file(cur_f, m, files)
                        if f2 is None or f2 in seen:
                            continue
                        if f2 == from_file:
                            raise ValueError("Cannot @move '{}': {} (transitively) imports {} and {} still uses '{}', so the move would create a circular import.".format(symbol, to_file, from_file, from_file, symbol))
                        todo.append(f2)
        if still_used:
            new_from_src = insert_import_after_header(new_from_src, "from {} import {}".format(new_import_mod, symbol))
    except SyntaxError:
        pass

    carried_imports, dep_errors = collect_move_dependencies(tree_from, target_node, from_file, to_file, files.get(to_file, ""), extracted)
    if dep_errors:
        raise ValueError("Cannot @move '{}': it depends on module-level names of {} that would create a circular import: {}".format(symbol, from_file, ", ".join(dep_errors)))
    if carried_imports:
        extracted = insert_imports(carried_imports, extracted, files.get(to_file, ""))

    future_lines = []
    for st in tree_from.body:
        if isinstance(st, ast.ImportFrom) and st.module == "__future__":
            for a in st.names:
                future_lines.append("from __future__ import {}".format(a.name))
    next_files = dict(files)
    next_files[from_file] = new_from_src
    try:
        source_has_side_effects = module_has_side_effects(ast.parse(new_from_src, filename=from_file))
    except SyntaxError:
        source_has_side_effects = False

    existing_to = files.get(to_file, "")
    if existing_to and not existing_to.endswith("\n\n"):
        sep = "\n" if existing_to.endswith("\n") else "\n\n"
    else:
        sep = ""
    new_to = existing_to + sep + extracted
    for fl in future_lines:
        if fl not in split_py_lines(new_to, False):
            new_to = insert_import_after_header(new_to, fl)
    next_files[to_file] = new_to

    # Update `from old_mod import ...` across all other files
    for rel, src in list(next_files.items()):
        if rel == to_file:
            continue
        tree = ast.parse(src, filename=rel)
        lines = split_py_lines(src)
        changed = False
        # Process bottom-up to preserve line numbers
        # Module-attribute access (`import old_mod; old_mod.symbol`) cannot be rewritten safely: refuse instead of breaking it.
        parents_map = build_parent_map(tree)
        imp_nodes, mod_aliases = collect_module_refs(rel, tree, old_mod, old_stem)
        for imp in imp_nodes:
            if any(a.name == "*" for a in imp.names) and rel != from_file and rel != to_file:
                raise ValueError("@move cannot safely rewrite 'from {} import *' in {}; use an explicit import first.".format(old_mod, rel))
        if mod_aliases:
            for n in ast.walk(tree):
                if isinstance(n, ast.Attribute) and n.attr == symbol and dotted_name(n.value) in mod_aliases:
                    raise ValueError("@move cannot safely rewrite module-attribute access '{}.{}' at {}:{}; use 'from {} import {}' first.".format(dotted_name(n.value), symbol, rel, n.lineno, old_mod, symbol))
        for imp in sorted(imp_nodes, key=lambda n: n.lineno, reverse=True):
            names = imp.names
            matching = [a for a in names if a.name == symbol]
            if not matching:
                continue
            others = [a for a in names if a.name != symbol]
            s_idx = imp.lineno - 1
            e_idx = getattr(imp, "end_lineno", imp.lineno)
            par = parents_map.get(imp)
            if par is not None and not isinstance(par, ast.Module) and par.lineno == imp.lineno:
                raise ValueError("@move cannot safely rewrite the one-line compound statement containing the import at {}:{}; put the import on its own line first.".format(rel, imp.lineno))
            if par is not None:
                for fld in ("body", "orelse", "finalbody", "handlers"):
                    lst = getattr(par, fld, None)
                    if isinstance(lst, list) and imp in lst:
                        for sib in lst:
                            if sib is not imp and sib.lineno <= e_idx and getattr(sib, "end_lineno", sib.lineno) >= imp.lineno:
                                raise ValueError("@move cannot safely rewrite the import at {}:{} because other statements share its line(s) (';'); split the line first.".format(rel, imp.lineno))
            # Determine module prefix style (relative vs dotted)
            new_imp_mod = new_mod
            if (imp.level or 0) == 0 and imp.module and imp.module != old_mod and old_mod.endswith("." + imp.module):
                pre = old_mod[: len(old_mod) - len(imp.module)]
                if new_mod.startswith(pre):
                    new_imp_mod = new_mod[len(pre):]
            elif (imp.level or 0) > 0:
                base = os.path.dirname(rel).replace("\\", "/").split("/") if os.path.dirname(rel) else []
                base = base[: len(base) - (imp.level - 1)] if imp.level - 1 <= len(base) else None
                nparts = new_mod.split(".")
                if base is not None and nparts[: len(base)] == base and len(nparts) > len(base):
                    new_imp_mod = "." * imp.level + ".".join(nparts[len(base):])
                else:
                    new_imp_mod = new_import_mod
            moved_spec = ", ".join(
                "{} as {}".format(a.name, a.asname) if a.asname else a.name for a in matching
            )
            replacement_lines = []
            if source_has_side_effects and not others and rel != from_file and imp.module:
                # The source module runs top-level code; keep importing it so that code still runs for this consumer.
                _ind0 = lines[s_idx][: len(lines[s_idx]) - len(lines[s_idx].lstrip())] if s_idx < len(lines) else ""
                _alias = "_tsop_keep_" + imp.module.replace(".", "_")
                if (imp.level or 0) > 0:
                    _pkg, _, _leaf = imp.module.rpartition(".")
                    replacement_lines.append("{}from {}{} import {} as {}  # noqa: F401 - kept for import side effects\n".format(_ind0, "." * imp.level, _pkg, _leaf, _alias))
                else:
                    replacement_lines.append("{}import {} as {}  # noqa: F401 - kept for import side effects\n".format(_ind0, imp.module, _alias))
            indent = lines[s_idx][: len(lines[s_idx]) - len(lines[s_idx].lstrip())] if s_idx < len(lines) else ""
            if others:
                other_spec = ", ".join(
                    "{} as {}".format(a.name, a.asname) if a.asname else a.name for a in others
                )
                dots = "." * (imp.level or 0)
                replacement_lines.append("{}from {}{} import {}\n".format(indent, dots, imp.module or "", other_spec))
            replacement_lines.append("{}from {} import {}\n".format(indent, new_imp_mod, moved_spec))
            lines = lines[:s_idx] + replacement_lines + lines[e_idx:]
            changed = True
        if changed:
            next_files[rel] = "".join(lines)

    return next_files


def verify_syntax(files):
    errors = []
    for rel, src in sorted(files.items()):
        try:
            compile(src, rel, "exec")
        except SyntaxError as exc:
            errors.append("{}:{}: SyntaxError: {}".format(rel, exc.lineno or 0, exc.msg))
    return errors


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    raw = sys.stdin.read()
    req = json.loads(raw)
    cmd = req.get("command")
    files = req.get("files", {})

    if cmd == "map":
        res = build_symbol_map(files)
        sys.stdout.write(json.dumps(res))
        return

    if cmd == "apply":
        ops = req.get("ops", [])
        cur = dict(files)
        executed = []
        for op in ops:
            kind = op.get("op")
            if kind == "rename":
                cur = op_rename(cur, op["file"], op["symbol"], op["newName"])
                executed.append(op)
            elif kind == "addparam":
                cur = op_addparam(cur, op["file"], op["symbol"], op["paramDecl"], op.get("callArg"))
                executed.append(op)
            elif kind == "move":
                cur = op_move(cur, op["fromFile"], op["symbol"], op["toFile"])
                executed.append(op)
            else:
                raise ValueError("Unsupported Py-Op command: @{}".format(kind))

        before_errors = verify_syntax(files)
        after_errors = verify_syntax(cur)
        new_errors = [e for e in after_errors if e not in set(before_errors)]
        sys.stdout.write(
            json.dumps(
                {
                    "ok": len(new_errors) == 0,
                    "afterFiles": cur,
                    "executedOps": executed,
                    "baselineErrors": len(before_errors),
                    "newErrors": new_errors,
                    "pythonVersion": "{}.{}.{}".format(*sys.version_info[:3]),
                }
            )
        )
        return

    raise ValueError("Unknown worker command: {}".format(cmd))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(0)
