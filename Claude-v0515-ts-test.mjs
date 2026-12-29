// v0.5.15: duplicate separators in paths; BLOCKED plan keeps baselineErrors/lines stats
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, normRelPath } from './Gemini-tsop-engine.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
ok(normRelPath('src\\\\core.ts') === 'src/core.ts' && normRelPath('src//a//b.ts') === 'src/a/b.ts' && normRelPath('.\\\\a.ts') === 'a.ts', 'normRelPath collapses duplicate separators');
const d = mkdtempSync(join(tmpdir(), 'tsop-v0515-'));
mkdirSync(join(d, 'src'), { recursive: true });
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}');
writeFileSync(join(d, 'src/core.ts'), 'export function f(a: number, b: number): number { return a + b; }\n');
const r = planTransactionOnDisk(d, '@rename src\\\\core.ts f -> g');
ok(r.ok && r.canApply !== false, 'plan with doubled backslashes succeeds');
const bad = planTransactionOnDisk(d, '@replace src/core.ts f\n<<<\nexport function f(a: number, b: number): number { return "x"; }\n>>>');
ok(bad.canApply === false, 'TS2322 blocked');
ok(bad.baselineErrors === 0, `BLOCKED baselineErrors is a number (got ${bad.baselineErrors})`);
ok(bad.blastRadius.linesAdded > 0 && bad.blastRadius.linesRemoved > 0, `BLOCKED lines stats populated (+${bad.blastRadius.linesAdded}/-${bad.blastRadius.linesRemoved})`);
process.exit(fail ? 1 : 0);
