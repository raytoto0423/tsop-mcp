// Regression tests for Rs-Op @rename found by external-code testing (bytes, aho-corasick): nested use-groups,
// super::/crate:: paths, re-exports, module-alias paths, enum variants, `impl Trait for Type`, associated types.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { executeRustTransactionOnDisk } from './Gemini-rsop-adapter.mjs';
const proj = (files) => { const d = mkdtempSync(join(tmpdir(), 'rs065-')); for (const [r, c] of Object.entries(files)) { mkdirSync(dirname(join(d, r)), { recursive: true }); writeFileSync(join(d, r), c); } return d; };
const rd = (d, r) => readFileSync(join(d, r), 'utf8');
const run = (d, ops) => { try { return executeRustTransactionOnDisk(d, ops, {}); } catch (e) { return { ok: false, message: e.message }; } };
const typeck = (d) => { const c = spawnSync('rustc', ['--edition', '2021', '--crate-type', 'lib', '--emit=metadata', '-o', join(d, '_o.rmeta'), join(d, 'src/lib.rs')], { encoding: 'utf8', timeout: 30000 }); assert.equal(c.status, 0, c.stderr); };
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok', name); };
const ok = (d, ops) => { const r = run(d, ops); assert.equal(r.ok, true, r.message); typeck(d); rmSync(d, { recursive: true, force: true }); };

t('nested use group `use crate::{a::{ext::Ptr}}`', () => ok(proj({
  'src/lib.rs': 'mod a;\nmod b;\n', 'src/a/mod.rs': 'pub mod ext;\n', 'src/a/ext.rs': 'pub struct Ptr(pub u8);\n',
  'src/b.rs': 'use crate::a::{ext::Ptr};\npub fn f() -> Ptr { Ptr(1) }\n' }), '@rename src/a/ext.rs Ptr -> Handle'));
t('super:: and crate:: root fn paths', () => ok(proj({
  'src/lib.rs': 'mod m;\npub fn abort() {}\n', 'src/m.rs': 'pub fn g() { crate::abort(); }\nmod inner { pub fn h() { super::super::abort(); } }\n' }), '@rename src/lib.rs abort -> stop'));
t('sibling `use super::Name` via mod.rs', () => ok(proj({
  'src/lib.rs': 'mod fmt;\n', 'src/fmt/mod.rs': 'mod dbg;\nstruct Ref(u8);\n', 'src/fmt/dbg.rs': 'use super::Ref;\nimpl core::fmt::Debug for Ref { fn fmt(&self, f: &mut core::fmt::Formatter<\'_>) -> core::fmt::Result { write!(f, "{}", self.0) } }\n' }), '@rename src/fmt/mod.rs Ref -> View'));
t('re-export chain `pub use self::lim::Lim` + crate::buf::Lim', () => ok(proj({
  'src/lib.rs': 'pub mod buf;\nuse crate::buf::Lim;\npub fn f(x: Lim) -> Lim { x }\n', 'src/buf/mod.rs': 'mod lim;\npub use self::lim::Lim;\n', 'src/buf/lim.rs': 'pub struct Lim;\n' }), '@rename src/buf/lim.rs Lim -> Cap'));
t('module alias path `nc::Nfa`', () => ok(proj({
  'src/lib.rs': 'mod nfa;\nuse crate::nfa::nc;\npub fn f(_x: nc::Nfa) {}\n', 'src/nfa/mod.rs': 'pub mod nc;\n', 'src/nfa/nc.rs': 'pub struct Nfa;\n' }), '@rename src/nfa/nc.rs Nfa -> Auto'));
t('enum variant with the same name is not renamed', () => ok(proj({
  'src/lib.rs': 'pub struct Rk;\npub enum Kind { Rk, Other }\npub fn f() -> Kind { let _ = Rk; Kind::Rk }\n' }), '@rename src/lib.rs Rk -> Karp'));
t('associated type with the same name is not renamed', () => ok(proj({
  'src/lib.rs': 'pub struct IntoIter;\nimpl Iterator for IntoIter { type Item = u8; fn next(&mut self) -> Option<u8> { None } }\npub struct W;\nimpl IntoIterator for W { type Item = u8; type IntoIter = IntoIter; fn into_iter(self) -> IntoIter { IntoIter } }\n' }), '@rename src/lib.rs IntoIter -> Walker'));
t('inline `mod tests { use super::{Name}; }` bare uses', () => ok(proj({
  'src/lib.rs': 'pub struct Srch;\n#[cfg(test)]\nmod tests { use super::{Srch}; fn _f(_s: Srch) {} }\n' }), '@rename src/lib.rs Srch -> Finder'));
console.log(n + ' tests passed');
