// v0.5.14: shared Windows-backslash path normalisation in every op entry point; cold-path caches keep results identical
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, normRelPath, opRename, opAddImport, opReplaceSymbol, inspectSymbol, opAddParam, opDropParam, opReorderParams } from './Gemini-tsop-engine.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };

ok(normRelPath('src\\utils\\a.ts') === 'src/utils/a.ts' && normRelPath('.\\a.ts') === 'a.ts' && normRelPath('./a.ts') === 'a.ts', 'normRelPath');
const files = {
  'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}',
  'src/utils/p.ts': 'export function f(a: number, b: number): number { return a + b; }\n',
  'src/m.ts': "import { f } from './utils/p';\nexport const x = f(1, 2);\n",
};
const P = 'src\\utils\\p.ts';
const noThrow = (fn, m) => { try { fn(); ok(true, m); } catch (e) { ok(false, `${m}: ${e.message}`); } };
noThrow(() => opRename(files, P, 'f', 'g'), 'opRename backslash');
noThrow(() => inspectSymbol(files, P, 'f'), 'inspect backslash');
noThrow(() => opAddImport(files, 'src\\m.ts', "import { y } from './y'"), 'opAddImport backslash');
noThrow(() => opReplaceSymbol(files, P, 'f', 'export function f(a: number, b: number): number { return a * b; }'), 'opReplaceSymbol backslash');
noThrow(() => opAddParam(files, P, 'f', 'c: number', '0'), 'opAddParam backslash');
noThrow(() => opDropParam({ ...files, 'src/utils/p.ts': 'export function f(a: number, b: number): number { return a; }\n' }, P, 'f', 'b'), 'opDropParam backslash');
noThrow(() => opReorderParams(files, P, 'f', ['b', 'a']), 'opReorderParams backslash');
let e = ''; try { opRename(files, 'nope\\x.ts', 'f', 'g'); } catch (x) { e = x.message; }
ok(/Unknown file/.test(e), 'unknown backslash file still rejected');

const d = mkdtempSync(join(tmpdir(), 'tsop-v0514-'));
mkdirSync(join(d, 'src/utils'), { recursive: true });
for (const [k, v] of Object.entries(files)) writeFileSync(join(d, k), v);
const strict = (op, m) => { let r; try { r = planTransactionOnDisk(d, op); } catch (x) { r = { ok: false, error: x.message }; } ok(r.ok && r.canApply !== false, `plan ${m} with backslash path (${String(r.error || r.message || '').slice(0, 80)})`); };
strict('@rename src\\utils\\p.ts f -> g', '@rename');
strict("@addimport src\\m.ts import { f as ff } from './utils/p'", '@addimport');
strict('@addparam src\\utils\\p.ts f (c: number = 0)', '@addparam');
strict('@replace src\\utils\\p.ts f\n<<<\nexport function f(a: number, b: number): number { return a * b; }\n>>>', '@replace');
strict('@patch src\\utils\\p.ts f\n<<<\nreturn a + b;\n===\nreturn b + a;\n>>>', '@patch');
// real type error still blocked after cache changes
const bad = planTransactionOnDisk(d, '@replace src/utils/p.ts f\n<<<\nexport function f(a: number, b: number): number { return "x"; }\n>>>');
ok(bad && bad.canApply === false, '@replace introducing TS2322 is still blocked');
process.exit(fail ? 1 : 0);
