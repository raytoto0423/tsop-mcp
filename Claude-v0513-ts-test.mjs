// v0.5.13: node_modules relative imports, @organize side-effect order/spacing, saved-receipt verify, poly_map python, @addimport directive, @create backslash escape
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, executeTransactionOnDisk, opAddImport, opCreateFile, opOrganizeImports } from './Gemini-tsop-engine.mjs';
import { defaultRegistry } from './Gemini-op-protocol.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };

// 1) @addimport after directives
const s1 = opAddImport({ 'a.ts': "'use client';\nexport const a = 1;\n" }, 'a.ts', "import { x } from './x'")['a.ts'];
ok(s1.startsWith("'use client';\nimport { x } from './x';"), '@addimport goes after the directive');
const s1b = opAddImport({ 'a.ts': "'use strict';\n'use client';\nexport const a = 1;\n" }, 'a.ts', "import { x } from './x'")['a.ts'];
ok(/^'use strict';\n'use client';\nimport/.test(s1b), '@addimport after multiple directives');

// 2) @create backslash escape
for (const p of ['..\\escape.ts', 'node_modules\\evil.ts', 'sub\\..\\..\\x.ts', '.git\\h.ts']) {
  let e = ''; try { opCreateFile({}, p, 'export const q = 1;'); } catch (x) { e = x.message; }
  ok(/protected|escapes|project-relative/.test(e), `@create rejects ${JSON.stringify(p)}`);
}
ok(Object.keys(opCreateFile({}, 'sub\\ok.ts', 'export const q = 1;'))[0] === 'sub/ok.ts', '@create normalises backslash to /');

// 3) @organize: side-effect order + comma spacing + backslash path
const files = {
  'tsconfig.json': '{}',
  'poly.ts': 'export const p = 1;\n',
  'b.ts': 'export const b = 1; export const c = 2; export const d = 3;\n',
  'm.ts': "import './poly';\nimport { d, b, c } from './b';\nexport const z = b + c + d;\n",
  'sub/n.ts': "import { c, b } from '../b';\nexport const n = b + c;\n",
};
const out = opOrganizeImports(files, '*', {});
ok(out['m.ts'].startsWith("import './poly';\n"), 'side-effect import stays first');
ok(!/\{\s*\w+,\w+/.test(out['m.ts']) && !/\{\w/.test(out['sub/n.ts']), 'named imports keep spaces after commas/braces');
const out2 = opOrganizeImports(files, 'sub\\n.ts', {});
ok(out2['sub/n.ts'] !== undefined, '@organize accepts backslash path');

// 4) relative import inside node_modules resolves (no TS7006 noise from unresolved ./ files)
const d = mkdtempSync(join(tmpdir(), 'tsop-v0513-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}');
mkdirSync(join(d, 'node_modules', 'pkg'), { recursive: true });
writeFileSync(join(d, 'node_modules', 'pkg', 'package.json'), '{"name":"pkg","version":"1.0.0","types":"index.d.ts"}');
writeFileSync(join(d, 'node_modules', 'pkg', 'index.d.ts'), "export * from './inner';\n");
writeFileSync(join(d, 'node_modules', 'pkg', 'inner.d.ts'), 'export declare function hello(cb: (n: number) => void): string;\n');
writeFileSync(join(d, 'a.ts'), "import { hello } from 'pkg';\nexport const price = hello((n) => { void n; });\n");
const r = planTransactionOnDisk(d, '@rename a.ts price -> total');
ok(r.ok && r.canApply && !r.baselineErrors, `relative import inside node_modules resolved (baselineErrors=${r.baselineErrors})`);

// 5) poly_map python section
const pd = mkdtempSync(join(tmpdir(), 'tsop-v0513py-'));
writeFileSync(join(pd, 'm.py'), 'def f(x):\n    return x\n');
writeFileSync(join(pd, 'a.ts'), 'export const a = 1;\n');
try {
  const pm = defaultRegistry.mapPolyglot(pd, {});
  ok(!/undefined/.test(pm.combinedMapText) && /def f|function f|f\b/.test(pm.combinedMapText) && pm.mapTokensEst > 0, 'poly_map has no "undefined" and Python tokens counted');
} catch (e) { ok(false, 'poly_map threw ' + e.message); }

console.log(fail ? `${fail} FAILED` : 'ALL PASSED');
process.exit(fail ? 1 : 0);
