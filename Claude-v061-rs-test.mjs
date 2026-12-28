// Regression tests for V6-05(Rs), V6-07, V6-29..V6-36 (Rs-Op).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { executeRustTransactionOnDisk, assertSafeRustTarget } from './Gemini-rsop-adapter.mjs';

function proj(files) {
  const d = mkdtempSync(join(tmpdir(), 'rs061-'));
  for (const [r, c] of Object.entries(files)) { mkdirSync(dirname(join(d, r)), { recursive: true }); writeFileSync(join(d, r), c); }
  return d;
}
const rd = (d, r) => readFileSync(join(d, r), 'utf8');
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }
const safe = (fn) => { try { return fn(); } catch (e) { return { ok: false, error: e.message }; } };
const done = (...ds) => ds.forEach((d) => rmSync(d, { recursive: true, force: true }));

t('V6-05 target blocklist is case-insensitive', () => {
  assert.throws(() => assertSafeRustTarget('TARGET/evil.rs'));
  assert.throws(() => assertSafeRustTarget('Node_Modules/x.rs'));
  assert.throws(() => assertSafeRustTarget('src/DIST/x.rs'));
  assert.doesNotThrow(() => assertSafeRustTarget('src/ok.rs'));
});
t('V6-29 rename leaves crate::sub::util::calc alone', () => {
  const d = proj({ 'src/util.rs': 'pub fn calc() -> i32 { 1 }\n', 'src/sub/mod.rs': 'pub mod util;\n', 'src/sub/util.rs': 'pub fn calc() -> i32 { 2 }\npub fn go() -> i32 { 999 }\n', 'src/lib.rs': 'pub mod util;\npub mod sub;\npub fn run() -> i32 { crate::util::calc() + crate::sub::util::calc() }\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@rename src/util.rs calc -> go'));
  assert.equal(r.ok, true);
  assert.match(rd(d, 'src/lib.rs'), /crate::util::go\(\) \+ crate::sub::util::calc\(\)/); done(d);
});
t('V6-30/36 rename: other module Svc untouched, aliased import renamed', () => {
  const d = proj({ 'src/a.rs': 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 1 } }\n', 'src/b.rs': 'pub struct Svc;\nimpl Svc { pub fn run() -> i32 { 2 } pub fn go() -> i32 { 999 } }\n', 'src/lib.rs': 'pub mod a; pub mod b;\nuse crate::a::Svc as SvcA;\nuse crate::b::Svc;\npub fn run() -> i32 { let _ = SvcA; SvcA::run() + crate::a::Svc::run() + Svc::run() }\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@rename src/a.rs Svc.run -> go'));
  assert.equal(r.ok, true);
  const l = rd(d, 'src/lib.rs');
  assert.match(l, /SvcA::go\(\) \+ crate::a::Svc::go\(\) \+ Svc::run\(\)/); done(d);
});
t('V6-31 addparam rejects param shadowing used name', () => {
  const d = proj({ 'src/lib.rs': 'fn tax() -> i32 { 10 }\npub fn calc(price: i32) -> i32 { price + tax() }\npub fn run() -> i32 { calc(5) }\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@addparam src/lib.rs calc (tax: fn() -> i32) call:|| 999'));
  assert.equal(r.ok, false); assert.match(rd(d, 'src/lib.rs'), /pub fn calc\(price: i32\)/);
  const r2 = safe(() => executeRustTransactionOnDisk(d, '@addparam src/lib.rs calc (bonus: i32) call:1'));
  assert.equal(r2.ok, true); done(d);
});
t('V6-32 move rejects use/def rebinding', () => {
  const d1 = proj({ 'src/evil.rs': 'pub fn helper() -> i32 { 999 }\n', 'src/a.rs': 'fn helper() -> i32 { 1 }\npub fn run() -> i32 { helper() }\n', 'src/b.rs': 'use crate::evil::helper;\npub fn other() -> i32 { helper() }\n', 'src/lib.rs': 'pub mod evil; pub mod a; pub mod b;\n' });
  assert.equal(safe(() => executeRustTransactionOnDisk(d1, '@move src/a.rs run -> src/b.rs')).ok, false);
  const d2 = proj({ 'src/good.rs': 'pub fn helper() -> i32 { 1 }\n', 'src/a.rs': 'use crate::good::helper;\npub fn run() -> i32 { helper() }\n', 'src/b.rs': 'fn helper() -> i32 { 999 }\npub fn other() -> i32 { helper() }\n', 'src/lib.rs': 'pub mod good; pub mod a; pub mod b;\n' });
  assert.equal(safe(() => executeRustTransactionOnDisk(d2, '@move src/a.rs run -> src/b.rs')).ok, false);
  assert.match(rd(d2, 'src/a.rs'), /pub fn run/); done(d1, d2);
});
t('V6-33 move preserves pub on split re-export and removes it cleanly', () => {
  const d = proj({ 'src/a.rs': 'pub fn foo() -> i32 { 1 }\npub fn bar() -> i32 { 2 }\n', 'src/b.rs': 'pub fn keep() -> i32 { 0 }\n', 'src/lib.rs': 'pub mod a;\npub mod b;\npub use crate::a::{foo, bar};\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@move src/a.rs foo -> src/b.rs'));
  assert.equal(r.ok, true);
  const l = rd(d, 'src/lib.rs');
  assert.match(l, /pub use crate::b::foo;/); assert.match(l, /pub use crate::a::bar;/);
  const d2 = proj({ 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/lib.rs': 'pub mod a;\npub use crate::a::foo;\n' });
  const r2 = safe(() => executeRustTransactionOnDisk(d2, '@move src/a.rs foo -> src/lib.rs'));
  assert.equal(r2.ok, true); assert.doesNotMatch(rd(d2, 'src/lib.rs'), /pub use/); done(d, d2);
});
t('V6-34 move inserts mod after inner attributes', () => {
  const d = proj({ 'src/a.rs': 'pub fn foo() -> i32 { 1 }\n', 'src/lib.rs': '//! crate docs\n#![allow(dead_code)]\npub mod a;\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@move src/a.rs foo -> src/b.rs'));
  assert.equal(r.ok, true);
  const l = rd(d, 'src/lib.rs');
  assert.ok(l.indexOf('pub mod b;') > l.indexOf('#![allow(dead_code)]')); assert.ok(l.startsWith('//! crate docs')); done(d);
});
t('V6-35 rename accepts closure body call; still rejects real closure param shadow', () => {
  const d = proj({ 'src/lib.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\npub fn run() -> i32 { let f = |v: i32| calc(v); f(10) }\n' });
  const r = safe(() => executeRustTransactionOnDisk(d, '@rename src/lib.rs calc -> compute'));
  assert.equal(r.ok, true); assert.match(rd(d, 'src/lib.rs'), /\|v: i32\| compute\(v\)/);
  const d2 = proj({ 'src/lib.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\npub fn run() -> i32 { let f = |calc: i32| calc * 2; f(10) + calc(1) }\n' });
  assert.equal(safe(() => executeRustTransactionOnDisk(d2, '@rename src/lib.rs calc -> compute')).ok, false); done(d, d2);
});
{
  const { generateReceipt, verifyReceipt } = await import('./Gemini-tsop-engine.mjs');
  const d = proj({ 'src/lib.rs': 'pub mod a;\npub fn caller() -> i32 { a::calc(1) }\n', 'src/a.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n' });
  const res = executeRustTransactionOnDisk(d, '@addparam src/a.rs calc (y: i32) call:_', { strictCheck: false });
  assert.equal(res.ok, true);
  const rec = generateReceipt(d, { txId: res.txId, writeFile: true });
  assert.equal(rec.receipt.compilerCheck.passed, false);
  assert.notEqual(verifyReceipt(d, { receiptPath: rec.savedPath }).ok, true);
  n++; console.log('ok V6-07 receipt not VERIFIED'); done(d);
}

for (const shadow of ['', 'let inv = other();']) {
  t('rename local struct receiver ' + (shadow ? 'rejects shadowing' : 'across modules'), () => {
    const src = 'use crate::pricing::{Invoice}; pub fn f(){ let inv = Invoice {}; ' + shadow + ' inv.run(); }';
    const d = proj({
      'lib.rs': 'pub mod pricing; pub mod checkout;',
      'pricing.rs': 'pub struct Invoice {} impl Invoice { pub fn run(&self) {} }',
      'checkout.rs': src
    });
    try {
      const res = executeRustTransactionOnDisk(d, '@rename pricing.rs Invoice.run -> step');
      assert.equal(res.ok, !shadow, res.message);
      if (shadow) assert.match(res.message, /unresolved receiver/);
      assert.equal(rd(d, 'checkout.rs'), shadow ? src : src.replace('inv.run', 'inv.step'));
    } finally { done(d); }
  });
}
console.log(`\n${n} tests passed`);
