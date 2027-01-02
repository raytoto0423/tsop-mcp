// v0.5.30: actionable "Function not found" diagnostics (object-literal, missing method, missing class, non-function variable); refusals leave files untouched.
import { mk, run, rd } from './Claude-v0523-probe.mjs';
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const err = (d, op) => { const r = run(d, op); return { st: r.status, t: (r.stderr || '') + (r.stdout || '') }; };
let src = 'export const o = { sub(a: number, b: number) { return a - b; } };\nexport const r = o.sub(5, 2);\n';
let d = mk({ 'a.ts': src }); let e = err(d, '@reorderparam a.ts o.sub b,a');
ok(e.st !== 0 && /object literal/.test(e.t) && rd(d, 'a.ts') === src, 'object-literal method: clear reason, file untouched');
src = 'export class C { go(a: number) { return a; } run() {} }\n'; d = mk({ 'a.ts': src }); e = err(d, '@addparam a.ts C.nope (b: number = 0) call:_');
ok(e.st !== 0 && /no method "nope"/.test(e.t) && /go, run/.test(e.t) && rd(d, 'a.ts') === src, 'missing method lists available methods');
d = mk({ 'a.ts': 'export function f(a: number) { return a; }\n' }); e = err(d, '@addparam a.ts Ghost.m (b: number = 0) call:_');
ok(e.st !== 0 && /No class "Ghost"/.test(e.t), 'missing class hints file path');
d = mk({ 'a.ts': 'export function f(a: number) { return a; }\n' }); e = err(d, '@addparam a.ts g (b: number = 0) call:_');
ok(e.st !== 0 && /Top-level functions here: f/.test(e.t), 'missing function lists top-level functions');
d = mk({ 'a.ts': 'const w = <T>(x: T) => x;\nexport const f = w((a: number) => a);\n' }); e = err(d, '@addparam a.ts f (b: number = 0) call:_');
ok(e.st !== 0 && /not an arrow\/function expression/.test(e.t), 'wrapped-function variable explained');
d = mk({ 'a.ts': 'export function f(a: number) { return a; }\nexport const r = f(1);\n' }); e = err(d, '@addparam a.ts f (b: number = 0) call:_');
ok(e.st === 0, 'normal addparam still applies');
console.log(fails ? `FAILED ${fails}` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
