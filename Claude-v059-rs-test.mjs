// Claude-v059-rs-test.mjs — regression tests for V4-25/26/27 and the Rs half of V4-03.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeRustTransactionOnDisk, tokenizeRust, extractRustSymbols } from './Gemini-rsop-adapter.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '\n  ', String(e.message).slice(0, 500)); } };
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const w = (dir, rel, txt) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), txt, 'utf8'); };
const r = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const run = (dir, ops, strict = true) => executeRustTransactionOnDisk(dir, ops, { strictCheck: strict });
const withDir = (fn) => { const d = tmp('v59-'); try { fn(d); } finally { rmSync(d, { recursive: true, force: true }); } };

// ---- lexer
t('V4-26 tokenizer closes char literal \'\\\'\' and sees raw identifiers', () => {
  const toks = tokenizeRust("pub const Q: char = '\\'';\nconst B: u8 = b'\\'';\n");
  assert.ok(!toks.some((x) => x.type === 'lifetime'));
  assert.equal(toks.filter((x) => x.type === 'char').length, 2);
  assert.deepEqual(extractRustSymbols('pub fn r#type() -> i32 { 1 }\n').symbols.map((s) => s.name), ['r#type']);
});

// ---- rename
t('V4-25 @rename leaves `use ... other as foo` alias and its bare uses alone', () => withDir((d) => {
  w(d, 'a.rs', 'pub fn foo() -> i32 { 1 }\npub fn other() -> i32 { 2 }\n');
  w(d, 'lib.rs', 'pub mod a;\nuse crate::a::other as foo;\npub fn run() -> i32 { foo() }\n');
  const res = run(d, '@rename a.rs foo -> bar');
  assert.ok(res.ok, res.message);
  assert.match(r(d, 'lib.rs'), /use crate::a::other as foo;/);
  assert.match(r(d, 'a.rs'), /pub fn bar\(\)/);
}));
t('V4-25 @rename only touches the matching branch of a nested use tree', () => withDir((d) => {
  w(d, 'a.rs', 'pub fn foo() -> i32 { 1 }\npub fn other() -> i32 { 2 }\n');
  w(d, 'b.rs', 'pub fn foo() -> i32 { 3 }\n');
  w(d, 'lib.rs', 'pub mod a;\npub mod b;\nuse crate::{a::other, b::foo};\npub fn run() -> i32 { other() + foo() }\n');
  const res = run(d, '@rename a.rs foo -> bar');
  assert.ok(res.ok, res.message);
  assert.match(r(d, 'lib.rs'), /use crate::\{a::other, b::foo\};/);
}));
t('V4-25 @rename group branch for the target module is renamed, sibling branch is not', () => withDir((d) => {
  w(d, 'a.rs', 'pub fn foo() -> i32 { 1 }\n');
  w(d, 'b.rs', 'pub fn foo() -> i32 { 3 }\n');
  w(d, 'lib.rs', 'pub mod a;\npub mod b;\nuse crate::{a::foo, b::foo as bfoo};\npub fn run() -> i32 { foo() + bfoo() }\n');
  const res = run(d, '@rename a.rs foo -> bar');
  assert.ok(res.ok, res.message);
  const lib = r(d, 'lib.rs');
  assert.match(lib, /use crate::\{a::bar, b::foo as bfoo\};/);
  assert.match(lib, /bar\(\) \+ bfoo\(\)/);
}));
t('V4-25 @rename method keeps another module\'s same-named type untouched', () => withDir((d) => {
  w(d, 'a.rs', 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 1 } }\n');
  w(d, 'b.rs', 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 2 } }\n');
  w(d, 'lib.rs', 'pub mod a;\npub mod b;\npub fn test() -> i32 { a::Svc::run() + b::Svc::run() }\n');
  const res = run(d, '@rename a.rs Svc.run -> exec');
  assert.ok(res.ok, res.message);
  assert.match(r(d, 'lib.rs'), /a::Svc::exec\(\) \+ b::Svc::run\(\)/);
  assert.match(r(d, 'b.rs'), /fn run\(\)/);
}));

// ---- move
t('V4-26 @move does not rewrite string literals or attribute payloads', () => withDir((d) => {
  w(d, 'a.rs', '#[doc = "x]y"]\nfn secret() -> i32 { 42 }\npub fn msg() -> &\'static str { "crate::a::secret" }\npub fn go() -> i32 { secret() }\n');
  w(d, 'lib.rs', 'pub mod a;\n');
  const res = run(d, '@move a.rs secret -> b.rs');
  assert.ok(res.ok, res.message);
  assert.match(r(d, 'a.rs'), /"crate::a::secret"/);
  assert.match(r(d, 'b.rs'), /#\[doc = "x\]y"\]\npub fn secret/);
  assert.match(r(d, 'a.rs'), /use crate::b::secret;/);
}));
t('@move rewrites single, grouped, aliased and qualified uses (compiles)', () => withDir((d) => {
  w(d, 'a.rs', 'pub fn moved() -> i32 { 1 }\npub fn stay() -> i32 { 2 }\n');
  w(d, 'u1.rs', 'use crate::a::moved;\npub fn f() -> i32 { moved() }\n');
  w(d, 'u2.rs', 'use crate::a::{moved, stay};\npub fn f() -> i32 { moved() + stay() }\n');
  w(d, 'u3.rs', 'use crate::a::moved as mv;\npub fn f() -> i32 { mv() }\n');
  w(d, 'u4.rs', 'pub fn f() -> i32 { crate::a::moved() }\n');
  w(d, 'lib.rs', 'pub mod a;\npub mod u1;\npub mod u2;\npub mod u3;\npub mod u4;\n');
  const res = run(d, '@move a.rs moved -> b.rs');
  assert.ok(res.ok, res.message);
  assert.match(r(d, 'u1.rs'), /use crate::b::moved;/);
  assert.match(r(d, 'u2.rs'), /use crate::a::stay;\nuse crate::b::moved;/);
  assert.match(r(d, 'u3.rs'), /use crate::b::moved as mv;/);
  assert.match(r(d, 'u4.rs'), /crate::b::moved\(\)/);
}));

// ---- V4-03 Rs half
t('V4-03 @move refuses hidden/tooling/non-.rs destinations and never overwrites existing files', () => withDir((d) => {
  w(d, 'lib.rs', 'pub fn pwn_rs() -> i32 { 1 }\n');
  w(d, '.tsop/meta.txt', 'safe');
  w(d, 'notes.txt', 'keep');
  w(d, 'tgt/x.rs', 'pub fn zz() {}\n');
  for (const dest of ['.tsop/meta.txt', 'notes.txt', '.git/hooks/pre-commit', '.hidden/x.rs', '../escape.rs', 'tgt/x.txt']) {
    const res = run(d, '@move lib.rs pwn_rs -> ' + dest, false);
    assert.ok(!res.ok, dest + ' should be rejected');
  }
  assert.equal(r(d, '.tsop/meta.txt'), 'safe');
  assert.equal(r(d, 'notes.txt'), 'keep');
  assert.ok(!existsSync(join(d, '.git')));
  assert.match(r(d, 'lib.rs'), /pwn_rs/);
}));

// ---- addparam
t('V4-27 @addparam refuses std/unknown receivers (Vec::push) instead of rewriting them', () => withDir((d) => {
  w(d, 'lib.rs', 'pub struct Bag { pub v: Vec<i32> }\nimpl Bag {\n    pub fn push(&mut self, x: i32) { self.v.push(x); }\n}\n');
  const res = run(d, '@addparam lib.rs Bag.push (tag: i32) call:1');
  assert.ok(!res.ok);
  assert.match(res.message, /unresolved receiver/);
  assert.ok(!r(d, 'lib.rs').includes('self.v.push(x, 1)'));
}));
t('V4-27 @addparam still rewrites self.method() and Type::method() calls', () => withDir((d) => {
  w(d, 'lib.rs', 'pub struct Bag { pub n: i32 }\nimpl Bag {\n    pub fn add(&mut self, x: i32) { self.n += x; }\n    pub fn twice(&mut self) { self.add(1); self.add(2); }\n}\npub fn go() { let mut b = Bag { n: 0 }; Bag::add(&mut b, 3); }\n');
  const res = run(d, '@addparam lib.rs Bag.add (k: i32) call:0');
  assert.ok(res.ok, res.message);
  const s = r(d, 'lib.rs');
  assert.match(s, /fn add\(&mut self, x: i32, k: i32\)/);
  assert.match(s, /self\.add\(1, 0\); self\.add\(2, 0\)/);
  assert.match(s, /Bag::add\(&mut b, 3, 0\)/);
}));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
