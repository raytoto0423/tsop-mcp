// Regression tests for V8-34..V8-42 (Rs-Op). Type-checked with rustc --emit=metadata (no linker needed).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executeRustTransactionOnDisk, extractRustSymbols, runRustCompileCheck, parseRsOps } from './Gemini-rsop-adapter.mjs';

function proj(files) {
  const d = mkdtempSync(join(tmpdir(), 'rs063-'));
  for (const [r, c] of Object.entries(files)) { mkdirSync(dirname(join(d, r)), { recursive: true }); writeFileSync(join(d, r), c); }
  return d;
}
const rd = (d, r) => readFileSync(join(d, r), 'utf8');
const done = (...ds) => ds.forEach((d) => rmSync(d, { recursive: true, force: true }));
const run = (d, ops, o = {}) => { try { return executeRustTransactionOnDisk(d, ops, o); } catch (e) { return { ok: false, message: e.message }; } };
function typeck(d, entry, crate = 'lib') {
  const c = spawnSync('rustc', ['--edition', '2021', '--crate-type', crate, '--emit=metadata', '-o', join(d, '_o.rmeta'), join(d, entry)], { encoding: 'utf8', timeout: 30000 });
  assert.equal(c.status, 0, c.stderr);
}
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }

t('V8-34 raw identifier r#type: rename and addparam', () => {
  const d = proj({ 'src/lib.rs': 'pub fn r#type(x: i32) -> i32 { x }\npub fn caller() -> i32 { r#type(1) }\n' });
  assert.equal(run(d, '@rename src/lib.rs r#type -> kind').ok, true);
  assert.match(rd(d, 'src/lib.rs'), /fn kind\(x: i32\)[\s\S]*kind\(1\)/); typeck(d, 'src/lib.rs');
  const d2 = proj({ 'src/lib.rs': 'pub fn r#type(x: i32) -> i32 { x }\npub fn caller() -> i32 { r#type(1) }\n' });
  assert.equal(run(d2, '@addparam src/lib.rs r#type (y: i32) call:2').ok, true);
  assert.match(rd(d2, 'src/lib.rs'), /r#type\(1, 2\)/); typeck(d2, 'src/lib.rs'); done(d, d2);
});
t('V8-35 repeated receiver use in one block is resolved', () => {
  const d = proj({ 'src/lib.rs': 'pub struct S { pub x: i32 }\nimpl S { pub fn run(&self) -> i32 { self.x } }\npub fn test() -> i32 { let s = S { x: 1 }; let a = s.run(); let b = s.run(); a + b }\n' });
  assert.equal(run(d, '@rename src/lib.rs S.run -> exec').ok, true);
  assert.equal((rd(d, 'src/lib.rs').match(/s\.exec\(\)/g) || []).length, 2); typeck(d, 'src/lib.rs');
  // non-regression: a rebinding of the receiver by a different value is still refused
  const d2 = proj({ 'src/lib.rs': 'pub struct S { pub x: i32 }\nimpl S { pub fn run(&self) -> i32 { self.x } }\nfn mk() -> S { S { x: 2 } }\npub fn go() -> i32 { let s = S { x: 1 }; let a = s.run(); let s = mk(); a + s.run() }\n' });
  assert.equal(run(d2, '@rename src/lib.rs S.run -> exec').ok, false);
  done(d, d2);
});
t('V8-36 tuple struct with const-generic block keeps its full span', () => {
  const src = 'pub struct Buf<const N: usize>([u8; { N + 1 }]);\npub fn after() {}\n';
  const syms = extractRustSymbols(src).symbols;
  const b = syms.find((s) => s.name === 'Buf');
  assert.ok(src.slice(b.itemStart, b.itemEnd).endsWith(']);'));
  assert.ok(syms.some((s) => s.name === 'after'));
  const p = extractRustSymbols('pub struct P(i32, i32);\nstruct Q { a: i32 }\n').symbols;
  assert.ok(p.find((s) => s.name === 'P') && p.find((s) => s.name === 'Q'));
});
t('V8-37 addparam finds call with `>` inside const-generic block', () => {
  const d = proj({ 'src/lib.rs': 'pub fn foo<const B: bool>(x: i32) -> i32 { if B { x } else { 0 } }\npub fn caller() -> i32 { foo::<{ 1 > 0 }>(5) }\n' });
  assert.equal(run(d, '@addparam src/lib.rs foo (y: i32) call:10').ok, true);
  assert.match(rd(d, 'src/lib.rs'), /foo::<\{ 1 > 0 \}>\(5, 10\)/); typeck(d, 'src/lib.rs'); done(d);
});
t('V8-38 compile check covers src/main.rs next to src/lib.rs', () => {
  const bad = runRustCompileCheck({ 'src/lib.rs': 'pub fn ok_fn() -> i32 { 1 }\n', 'src/main.rs': 'fn main() { let x: i32 = "BROKEN_TYPE"; }\n' });
  assert.equal(bad.ok, false); assert.ok(bad.errorCount > 0);
  const good = runRustCompileCheck({ 'src/lib.rs': 'pub fn ok_fn() -> i32 { 1 }\n', 'src/main.rs': 'use mycrate::ok_fn;\nfn main() { println!("{}", ok_fn()); }\n' });
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  const good2 = runRustCompileCheck({ 'src/lib.rs': 'pub fn ok_fn() -> i32 { 1 }\n', 'src/main.rs': 'fn main() { println!("hi"); }\n' });
  assert.equal(good2.ok, true, JSON.stringify(good2.errors));
});
t('V8-39 move refuses a destination that already defines the symbol', () => {
  const d = proj({ 'src/lib.rs': 'pub mod a;\npub mod b;\n', 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/b.rs': 'pub fn foo() -> i32 { 2 }\n' });
  const r = run(d, '@move src/a.rs foo -> src/b.rs', { strictCheck: false });
  assert.equal(r.ok, false); assert.match(r.message, /already defines/); assert.match(rd(d, 'src/a.rs'), /foo/);
  const d2 = proj({ 'src/lib.rs': 'pub mod a;\npub mod b;\n', 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/b.rs': 'pub fn other() -> i32 { 2 }\n' });
  assert.equal(run(d2, '@move src/a.rs foo -> src/b.rs').ok, true); done(d, d2);
});
t('V8-40 rename S.run targets the inherent method, not the trait impl', () => {
  const d = proj({ 'src/lib.rs': 'pub trait T { fn run(&self) -> i32; }\npub struct S;\nimpl T for S { fn run(&self) -> i32 { 1 } }\nimpl S { pub fn run(&self) -> i32 { 2 } }\n' });
  const r = run(d, '@rename src/lib.rs S.run -> exec', { strictCheck: false });
  assert.equal(r.ok, true);
  const a = rd(d, 'src/lib.rs');
  assert.match(a, /impl T for S \{ fn run/); assert.match(a, /impl S \{ pub fn exec/);
  const d2 = proj({ 'src/lib.rs': 'pub trait T { fn run(&self) -> i32; }\npub struct S;\nimpl T for S { fn run(&self) -> i32 { 1 } }\n' });
  const r2 = run(d2, '@rename src/lib.rs S.run -> exec', { strictCheck: false });
  assert.equal(r2.ok, false); assert.match(r2.message, /trait/); done(d, d2);
});
t('V8-41 char literal `)` inside addparam declaration', () => {
  const ops = parseRsOps("@addparam src/lib.rs foo (a: [u8; { ')' as usize }]) call:[0; 41]");
  assert.equal(ops[0].paramDecl, "a: [u8; { ')' as usize }]"); assert.equal(ops[0].callArg, '[0; 41]');
  const l = parseRsOps("@addparam src/lib.rs foo (s: &'a str) call:\"x\"");
  assert.equal(l[0].paramDecl, "s: &'a str");
});
t('V8-42 move imports sibling helper used by the moved fn', () => {
  const d = proj({ 'src/lib.rs': 'pub mod a;\npub mod b;\n', 'src/a.rs': 'pub fn helper() -> i32 { 10 }\npub fn calc() -> i32 { helper() + 1 }\n', 'src/b.rs': 'pub fn existing() -> i32 { 2 }\n' });
  assert.equal(run(d, '@move src/a.rs calc -> src/b.rs').ok, true);
  assert.match(rd(d, 'src/b.rs'), /use crate::a::helper;/); typeck(d, 'src/lib.rs');
  const d2 = proj({ 'src/lib.rs': 'pub mod a;\npub mod b;\n', 'src/a.rs': 'fn helper() -> i32 { 10 }\npub fn calc() -> i32 { helper() + 1 }\n', 'src/b.rs': 'pub fn existing() -> i32 { 2 }\n' });
  const r = run(d2, '@move src/a.rs calc -> src/b.rs', { strictCheck: false });
  assert.equal(r.ok, false); assert.match(r.message, /private sibling/); done(d, d2);
});
console.log(`${n} tests passed`);
