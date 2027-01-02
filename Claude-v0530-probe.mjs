import { mk, run, rd } from './Claude-v0523-probe.mjs';
const P = [
 ['alias 2-step map', { 'a.ts': 'export function f(x: number) { return x; }\nconst g = f;\nconst h = g;\nexport const r = [1,2].map(h);\n' }, '@addparam a.ts f (y: number = 0) call:_', 'a.ts'],
 ['alias via module', { 'a.ts': 'export function f(x: number) { return x; }\n', 'b.ts': 'import { f } from "./a";\nexport const g = f;\n', 'c.ts': 'import { g } from "./b";\nexport const r = [1,2].map(g);\n' }, '@addparam a.ts f (y: number = 0) call:_', 'c.ts'],
 ['alias via re-export rename', { 'a.ts': 'export function f(x: number) { return x; }\n', 'b.ts': 'export { f as g } from "./a";\n', 'c.ts': 'import { g } from "./b";\nexport const r = [1,2].map(g);\n' }, '@addparam a.ts f (y: number = 0) call:_', 'c.ts'],
 ['RATE order same decl', { 'a.ts': 'export const RATE = 3;\n', 'b.ts': 'const y = RATE * 2, x = 1;\nexport const z = x + y;\n' }, '@move a.ts RATE -> b.ts', 'b.ts'],
 ['RATE order same decl 2', { 'a.ts': 'export const RATE = 3;\n', 'b.ts': 'const x = 1, y = RATE * 2;\nexport const z = x + y;\n' }, '@move a.ts RATE -> b.ts', 'b.ts'],
 ['reorder destructure', { 'a.ts': 'export function sub(a: number, b: number) { return a - b; }\nexport const r = sub(5, 2);\nexport const [p, q] = [sub(9, 1), sub(1, 9)];\n' }, '@reorderparam a.ts sub b,a', 'a.ts'],
 ['reorder generic+bracket', { 'a.ts': 'export const o = { sub<T extends number>(a: T, b: T) { return a - b; } };\nexport const r = o["sub"](5, 2);\n' }, '@reorderparam a.ts o.sub b,a', 'a.ts'],
 ['reorder method via interface', { 'a.ts': 'export interface I { sub(a: number, b: number): number }\nexport class C implements I { sub(a: number, b: number) { return a - b; } }\nexport const r = (new C() as I).sub(5, 2);\n' }, '@reorderparam a.ts C.sub b,a', 'a.ts'],
 ['rename shorthand prop', { 'a.ts': 'export const price = 3;\nexport const o = { price };\nexport const s = `${price}`;\n' }, '@rename a.ts price -> total', 'a.ts'],
 ['rename string key usage', { 'a.ts': 'export interface A { price: number }\nexport const a: A = { price: 1 };\nexport const k = (a as any)["price"];\nexport const {price} = a;\n' }, '@rename a.ts A.price -> total', 'a.ts'],
 ['move default-export dependents', { 'a.ts': 'export function helper() { return 1; }\nexport function main() { return helper(); }\n', 'b.ts': 'import { helper } from "./a";\nexport const v = helper();\n' }, '@move a.ts helper -> c.ts', 'a.ts'],
];
for (const [n, f, op, show] of P) { const d = mk(f); const r = run(d, op); console.log('###', n, 'status', r.status, ((r.stdout||'')+(r.stderr||'')).replace(/\s+/g,' ').slice(0,330)); console.log(rd(d, show).trim()); }
