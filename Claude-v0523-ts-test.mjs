// v0.5.23: @rename spread guard covers union-typed spreads and Object.assign; TDZ multi-decl and structural addparam stay blocked.
import { mk, run, rd } from './Claude-v0523-probe.mjs';
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const U = 'export interface A { p: number }\nexport interface B { q: number }\n';
let d = mk({ 'a.ts': U + 'export function mk(c: boolean, a: A, b: B) { return { ...(c ? a : b), q: 9 }; }\n' });
ok(run(d, '@rename a.ts A.p -> q').status !== 0 && /p: number/.test(rd(d, 'a.ts')), 'union spread collision refused, file untouched');
d = mk({ 'a.ts': U + 'export function mk(a: A, b: B) { return Object.assign({}, a, { q: 9 }); }\n' });
ok(run(d, '@rename a.ts A.p -> q').status !== 0 && /p: number/.test(rd(d, 'a.ts')), 'Object.assign collision refused');
d = mk({ 'a.ts': U + 'export function mk(c: boolean, a: A, b: B) { return { ...(c ? a : b), z: 9 }; }\n' });
ok(run(d, '@rename a.ts A.p -> r').status === 0 && /r: number/.test(rd(d, 'a.ts')), 'benign union spread rename still applies');
d = mk({ 'a.ts': U + 'export function mk(a: A) { return Object.assign({}, a, { z: 1 }); }\n' });
ok(run(d, '@rename a.ts A.p -> r').status === 0, 'benign Object.assign rename still applies');
d = mk({ 'a.ts': 'export const mv = 5;\n', 'b.ts': 'const x = 1, y = mv + 1;\nexport const z = x + y;\n' });
ok(run(d, '@move a.ts mv -> b.ts').status !== 0, 'TDZ multi-declaration move refused');
d = mk({ 'a.ts': 'export class S { go(a: number) { return a; } }\nexport type G = { go(a: number): number };\nexport function use(g: G) { return g.go(1); }\nexport const r = use(new S());\n' });
ok(run(d, '@addparam a.ts S.go b: number = 0').status !== 0, 'structural addparam refused');
console.log(fails ? `FAILED ${fails}` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
