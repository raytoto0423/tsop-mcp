// v0.5.12: @create (new file), @addimport, @patch (snippet inside a symbol)
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, executeTransactionOnDisk } from './Gemini-tsop-engine.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const d = mkdtempSync(join(tmpdir(), 'tsop-v0512-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}');
writeFileSync(join(d, 'a.ts'), "import { x } from './x';\nexport function score(n: number): string {\n  if (n > 10) return 'high';\n  return x(n);\n}\nexport class K {\n  m(n: number) {\n    return n + 1;\n  }\n}\n");
writeFileSync(join(d, 'x.ts'), "export function x(n: number): string { return String(n); }\nexport const y = 1;\nexport type T = { a: number };\n");

// @create + @addimport(merge) + @patch in one batch
const ops = [
  '@create util.ts', '<<<', "import { y } from './x';", 'export function twice(): number { return y * 2; }', '>>>',
  "@addimport a.ts import { y } from './x'",
  "@addimport a.ts import type { T } from './x'",
  '@patch a.ts score', '<<<', "  if (n > 10) return 'high';", '===', "  if (n > 10) return 'high';\n  if (n < 0) return 'neg';", '>>>',
  '@patch a.ts K.m', '<<<', 'return n + 1;', '===', 'return n + 2;', '>>>',
].join('\n');
const p = planTransactionOnDisk(d, ops);
ok(p.ok && p.canApply, `plan ok (${p.message || ''})`);
const a = executeTransactionOnDisk(d, ops);
ok(a.ok, `apply ok (${a.message || ''})`);
const A = readFileSync(join(d, 'a.ts'), 'utf8');
ok(A.includes("import { x, y } from './x';"), 'named import merged into existing import');
ok(A.includes("import type { T } from './x';"), 'type-only import added separately');
ok(A.includes("if (n < 0) return 'neg';"), '@patch inserted branch in function');
ok(A.includes('return n + 2;') && !A.includes('return n + 1;'), '@patch on Class.member');
ok(existsSync(join(d, 'util.ts')) && readFileSync(join(d, 'util.ts'), 'utf8').includes('twice'), '@create wrote the new file');

// idempotent addimport -> still must not error on a no-diff? (second batch with only a no-op import + a real patch)
const a2 = executeTransactionOnDisk(d, "@addimport a.ts import { y } from './x'\n@patch a.ts score\n<<<\nneg\n===\nnegative\n>>>");
ok(a2.ok && readFileSync(join(d, 'a.ts'), 'utf8').match(/import \{ x, y \}/g).length === 1, 'duplicate @addimport is a no-op');

// failures roll back atomically
const before = readFileSync(join(d, 'a.ts'), 'utf8');
const bad = [
  ['@create a.ts\n<<<\nexport const q = 1;\n>>>', 'create over existing file'],
  ['@create node_modules/z.ts\n<<<\nexport const q = 1;\n>>>', 'create in node_modules'],
  ['@create data.json\n<<<\n{}\n>>>', 'create non-ts'],
  ['@patch a.ts score\n<<<\nnot there\n===\nz\n>>>', 'patch snippet missing'],
  ['@patch a.ts score\n<<<\nreturn\n===\nz\n>>>', 'patch snippet ambiguous'],
  ['@patch a.ts score\n<<<\nreturn x(n);\n>>>', 'patch without ==='],
  ["@addimport a.ts import { x } from './other'", 'addimport name clash'],
  ['@addimport a.ts const q = 1', 'addimport non-import'],
  ["@patch a.ts score\n<<<\nreturn x(n);\n===\nreturn 5;\n>>>", 'patch causing type error (string vs number)'],
];
for (const [o, name] of bad) {
  let r; try { r = executeTransactionOnDisk(d, o); } catch (e) { r = { ok: false, thrown: e.message }; }
  ok(r.ok === false, `rejected: ${name}`);
}
ok(readFileSync(join(d, 'a.ts'), 'utf8') === before, 'rejected ops left files untouched');
process.exit(fail ? 1 : 0);
