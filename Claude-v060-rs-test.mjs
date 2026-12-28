// Regression tests for V5-26..V5-31 (Rs-Op).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { executeRustTransactionOnDisk, tokenizeRust } from './Gemini-rsop-adapter.mjs';

function proj(files) {
  const d = mkdtempSync(join(tmpdir(), 'rs060-'));
  for (const [r, c] of Object.entries(files)) { mkdirSync(dirname(join(d, r)), { recursive: true }); writeFileSync(join(d, r), c); }
  return d;
}
const rd = (d, r) => readFileSync(join(d, r), 'utf8');
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }
const safe = (fn) => { try { return fn(); } catch (e) { return { ok: false, error: e.message }; } };

t('V5-26 rename rejects capture by local closure', () => {
  const d = proj({ 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/b.rs': 'use crate::a::foo;\npub fn calc() -> i32 { let bar = || 100; foo() + bar() }\n', 'src/lib.rs': 'pub mod a;\npub mod b;\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@rename src/a.rs foo -> bar'));
  assert.equal(r.ok, false); assert.match(rd(d, 'src/b.rs'), /foo\(\) \+ bar\(\)/); rmSync(d, { recursive: true, force: true });
});
t('V5-27 rename/addparam leave other module Svc alone', () => {
  const files = { 'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run(&self, x: i32) -> i32 { x + 1 } }\n', 'src/b.rs': 'pub struct Svc;\nimpl Svc {\n    pub fn run(&self, x: i32) -> i32 { x * 10 }\n    pub fn go(&self) -> i32 { self.run(2) }\n}\n', 'src/lib.rs': 'pub mod a;\npub mod b;\n' };
  const d = proj(files);
  safe(() => executeRustTransactionOnDisk(d, '@rename src/a.rs Svc.run -> exec'));
  assert.match(rd(d, 'src/b.rs'), /self\.run\(2\)/);
  const d2 = proj(files);
  safe(() => executeRustTransactionOnDisk(d2, '@addparam src/a.rs Svc.run (y: i32) call:5'));
  assert.match(rd(d2, 'src/b.rs'), /self\.run\(2\)/); assert.doesNotMatch(rd(d2, 'src/b.rs'), /2, 5/);
  rmSync(d, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true });
});
t('V5-28 rename keeps macro names untouched', () => {
  const d = proj({ 'src/a.rs': 'macro_rules! item { () => { 10 }; }\npub fn item() -> i32 { item!() + 1 }\n', 'src/lib.rs': 'pub mod a;\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@rename src/a.rs item -> val'));
  const a = rd(d, 'src/a.rs');
  if (r.ok) { assert.match(a, /macro_rules! item/); assert.match(a, /item!\(\)/); assert.match(a, /fn val\(/); }
  rmSync(d, { recursive: true, force: true });
});
t('V5-29 move rejects destination helper capture', () => {
  const d = proj({ 'src/a.rs': 'fn helper() -> i32 { 10 }\npub fn calc() -> i32 { helper() }\n', 'src/b.rs': 'fn helper() -> i32 { 999 }\n', 'src/lib.rs': 'pub mod a;\npub mod b;\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@move src/a.rs calc -> src/b.rs'));
  assert.equal(r.ok, false); assert.doesNotMatch(rd(d, 'src/b.rs'), /calc/); rmSync(d, { recursive: true, force: true });
});
t('V5-30 addparam respects use-branch; nested move needs parent module', () => {
  const d = proj({ 'src/a.rs': 'pub fn helper() -> i32 { 1 }\npub fn calc(x: i32) -> i32 { x + 1 }\n', 'src/b.rs': 'pub fn calc(x: i32) -> i32 { x * 10 }\n', 'src/c.rs': 'use crate::{a::helper, b::calc};\npub fn run() -> i32 { helper() + calc(3) }\n', 'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\n' });
  safe(() => executeRustTransactionOnDisk(d, '@addparam src/a.rs calc (y: i32) call:5'));
  assert.match(rd(d, 'src/c.rs'), /calc\(3\)/);
  const d2 = proj({ 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/lib.rs': 'pub mod a;\n' });
  const r = safe(() => executeRustTransactionOnDisk(d2, '@move src/a.rs foo -> src/sub/target.rs'));
  assert.equal(r.ok, false); assert.doesNotMatch(rd(d2, 'src/lib.rs'), /mod target/);
  rmSync(d, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true });
});
t('V5-31 tuple index tokenization', () => {
  const tx = (s) => tokenizeRust(s).filter((x) => x.type !== 'ws').map((x) => x.text);
  assert.ok(tx('pair.0.run()').includes('0') && tx('pair.0.run()').includes('run'));
  assert.ok(tx('let a = 1.5;').includes('1.5'));
  assert.ok(tx('1.max(2)').includes('max') && tx('1.max(2)').includes('1'));
  assert.ok(tx('0..n').includes('0') && tx('0..n').includes('..'));
});
console.log(`\n${n} passed`);
