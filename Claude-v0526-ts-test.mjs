// v0.5.26: router (parameter/Korean), alias-callback @addparam guard, multi-declarator @move taint, tsop_map filters.
import { mk, run } from './Claude-v0523-probe.mjs';
import { routeEditTask, buildSymbolMap } from './Gemini-tsop-engine.mjs';
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
ok(routeEditTask('fix parameter validation inside function').recommendedMode === 'search-replace', 'logic fix mentioning "parameter" is not @addparam');
ok(routeEditTask('매개변수를 추가해').suggestedOps.includes('@addparam'), 'Korean 매개변수를 추가해 -> @addparam');
ok(routeEditTask('add a param to foo').suggestedOps.includes('@addparam'), 'add a param -> @addparam');
let d = mk({ 'a.ts': 'export function f(x: number) { return x; }\nconst g = f;\nexport const r = [1, 2].map(g);\n' });
ok(run(d, '@addparam a.ts f (y: number = 0) call:_').status !== 0, 'alias callback g=f passed to map refused');
d = mk({ 'a.ts': 'export function f(x: number) { return x; }\nconst g = f;\nexport const r = g(1);\n' });
ok(run(d, '@addparam a.ts f (y: number = 0) call:_').status === 0, 'alias direct call still applies');
d = mk({ 'a.ts': 'export const RATE = 3;\n', 'b.ts': 'const x = 1, y = () => RATE;\nexport const z = x + y();\nexport {};\n' });
ok(run(d, '@move a.ts RATE -> b.ts').status !== 0, 'multi-declarator load-time use of moved symbol refused');
const f = { 'src/a.ts': 'export function alpha() {}\n', 'src/api/b.ts': 'export function gamma() {}\n' };
ok(!/alpha/.test(buildSymbolMap(f, { glob: 'src/api/**' }).mapText), 'map glob filter');
ok(/gamma/.test(buildSymbolMap(f, { query: 'gam' }).mapText) && !/alpha/.test(buildSymbolMap(f, { query: 'gam' }).mapText), 'map query filter');
ok(buildSymbolMap(f, { maxTokens: 5 }).truncated === true, 'map maxTokens truncates');
console.log(fails ? `FAILED ${fails}` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
