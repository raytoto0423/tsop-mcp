// Regression tests for V7-29..V7-37 (Rs-Op). Verified with rustc type-check.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';

function proj(files) {
  const d = mkdtempSync(join(tmpdir(), 'rs062-'));
  for (const [r, c] of Object.entries(files)) { mkdirSync(dirname(join(d, r)), { recursive: true }); writeFileSync(join(d, r), c); }
  return d;
}
const rd = (d, r) => readFileSync(join(d, r), 'utf8');
const done = (...ds) => ds.forEach((d) => rmSync(d, { recursive: true, force: true }));
const run = (d, ops) => { try { return executeRustTransactionOnDisk(d, ops); } catch (e) { return { ok: false, message: e.message }; } };
// No MSVC linker on this machine, so type-check with rustc (--emit=metadata) instead of running the binary.
function exe(d, entry) {
  const c = spawnSync('rustc', ['--edition', '2021', '--emit=metadata', '-o', join(d, '_o.rmeta'), join(d, entry)], { encoding: 'utf8', timeout: 30000 });
  assert.equal(c.status, 0, c.stderr);
}
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }

t('V7-29 top-level rename leaves impl method and inner-mod fn alone', () => {
  const d = proj({ 'main.rs': 'pub fn calc() -> i32 { 1 }\npub struct S;\nimpl S { pub fn calc(&self) -> i32 { 2 } }\npub mod inner { pub fn calc() -> i32 { 3 } pub fn go() -> i32 { calc() } }\nfn main() { println!("{} {} {}", calc(), S.calc(), inner::go()); }\n' });
  assert.equal(run(d, '@rename main.rs calc -> compute').ok, true);
  const a = rd(d, 'main.rs');
  assert.match(a, /impl S \{ pub fn calc/); assert.match(a, /pub mod inner \{ pub fn calc\(\)/); assert.match(a, /pub fn compute\(\)/);
  exe(d, 'main.rs'); done(d);
});
t('V7-30 method rename does not hijack same-named type in inline mod', () => {
  const d = proj({ 'main.rs': 'pub struct Svc { pub x: i32 }\nimpl Svc { pub fn run(&self) -> i32 { self.x } }\npub mod inner {\n    pub struct Svc { pub y: i32 }\n    impl Svc { pub fn run(&self) -> i32 { self.y } pub fn exec_run(&self) -> i32 { 999 } }\n    pub fn go() -> i32 { let s = Svc { y: 9 }; let v = s.run(); v }\n}\nfn main() { let s = Svc { x: 1 }; let v = s.run(); println!("{} {}", v, inner::go()); }\n' });
  assert.equal(run(d, '@rename main.rs Svc.run -> exec_run').ok, true);
  assert.match(rd(d, 'main.rs'), /let s = Svc \{ y: 9 \}; let v = s\.run\(\)/);
  exe(d, 'main.rs'); done(d);
});
t('V7-31 addparam rejects tuple-pattern parameter that shadows a used name', () => {
  const d = proj({ 'main.rs': 'fn helper() -> i32 { 100 }\npub fn calc(a: i32) -> i32 { a + helper() }\nfn main() { println!("{}", calc(5)); }\n' });
  const r = run(d, '@addparam main.rs calc ((helper, _): (fn() -> i32, i32)) call:(|| 1, 0)');
  assert.equal(r.ok, false); assert.match(rd(d, 'main.rs'), /pub fn calc\(a: i32\)/);
  assert.equal(run(d, '@addparam main.rs calc (b: i32) call:1').ok, true); done(d);
});
t('V7-32 crate in a subdirectory: module paths relative to its lib.rs, root checked', () => {
  const d1 = proj({ 'rs/lib.rs': 'pub mod rcore;\npub mod ruser;\n', 'rs/rcore.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n', 'rs/ruser.rs': 'pub fn run(v: i32) -> i32 { crate::rcore::calc(v) }\n' });
  assert.equal(run(d1, '@rename rs/rcore.rs calc -> compute').ok, true);
  assert.match(rd(d1, 'rs/ruser.rs'), /crate::rcore::compute/);
  const d2 = proj({ 'rs/lib.rs': 'pub mod core;\npub mod user;\n', 'rs/core.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\n', 'rs/user.rs': 'pub fn run(v: i32) -> i32 { crate::core::calc(v) }\n' });
  assert.equal(run(d2, '@rename rs/core.rs calc -> compute').ok, true);
  assert.match(rd(d2, 'rs/user.rs'), /crate::core::compute/); done(d1, d2);
});
t('V7-33 receiver bound to a nested struct literal is resolved', () => {
  const d = proj({ 'main.rs': 'pub struct Inner { pub v: i32 }\npub struct Svc { pub inner: Inner }\nimpl Svc { pub fn run(&self) -> i32 { self.inner.v } }\nfn main() { let s = Svc { inner: Inner { v: 7 } }; let x = s.run(); println!("{}", x); }\n' });
  assert.equal(run(d, '@rename main.rs Svc.run -> exec_run').ok, true);
  exe(d, 'main.rs'); done(d);
  const d2 = proj({ 'main.rs': 'pub struct Svc;\nimpl Svc { pub fn run(&self) -> i32 { 1 } }\nfn get() -> Svc { Svc }\nfn main() { let s = Svc {}; let s = get(); println!("{}", s.run()); }\n' });
  assert.equal(run(d2, '@rename main.rs Svc.run -> exec_run').ok, false); done(d2);
});
t('V7-34 move keeps `;` of const struct initializer and accepts dest importing a sibling type', () => {
  const d = proj({ 'lib.rs': 'pub mod c;\npub mod a;\npub mod b;\n', 'c.rs': 'pub struct Cfg { pub x: i32 }\n', 'a.rs': 'pub const DEFAULT_CFG: crate::c::Cfg = crate::c::Cfg { x: 7 };\n', 'b.rs': '// dest\n' });
  assert.equal(run(d, '@move a.rs DEFAULT_CFG -> b.rs').ok, true);
  assert.match(rd(d, 'b.rs'), /Cfg \{ x: 7 \};/); done(d);
  const d2 = proj({ 'lib.rs': 'pub mod a;\npub mod b;\n', 'a.rs': 'pub struct Cfg { pub x: i32 }\npub fn make() -> Cfg { Cfg { x: 7 } }\n', 'b.rs': 'use crate::a::Cfg;\n' });
  assert.equal(run(d2, '@move a.rs make -> b.rs').ok, true); done(d2);
});
t('V7-35 addparam handles trailing comma followed by a line comment', () => {
  const d = proj({ 'main.rs': 'pub fn calc(\n    x: i32, // input\n) -> i32 { x + 1 }\nfn main() { println!("{}", calc(\n    5, // five\n)); }\n' });
  assert.equal(run(d, '@addparam main.rs calc (y: i32) call:2').ok, true);
  exe(d, 'main.rs'); done(d);
});
t('V7-36 addparam skips calls shadowed by a local closure', () => {
  const d = proj({ 'main.rs': 'pub fn calc(x: i32) -> i32 { x + 1 }\nfn other() -> i32 { let calc = |x: i32| x * 10; calc(3) }\nfn main() { println!("{} {}", calc(2), other()); }\n' });
  assert.equal(run(d, '@addparam main.rs calc (y: i32) call:5').ok, true);
  assert.match(rd(d, 'main.rs'), /calc\(3\) \}/);
  exe(d, 'main.rs'); done(d);
});
t('V7-37 rename updates raw identifier references', () => {
  const d = proj({ 'main.rs': 'pub fn foo() -> i32 { 7 }\nfn main() { println!("{}", r#foo()); }\n' });
  assert.equal(run(d, '@rename main.rs foo -> bar').ok, true);
  exe(d, 'main.rs'); done(d);
});
console.log(`${n}/9 passed`);
