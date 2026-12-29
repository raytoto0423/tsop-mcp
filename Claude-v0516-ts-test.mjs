// v0.5.17: duplicate separators in @organize and @create (missed by 0.5.15 normRelPath rollout)
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk } from './Gemini-tsop-engine.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const d = mkdtempSync(join(tmpdir(), 'tsop-v0517-'));
mkdirSync(join(d, 'src'), { recursive: true });
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}');
writeFileSync(join(d, 'src/core.ts'), 'export function f(a: number): number { return a; }\n');
writeFileSync(join(d, 'src/consumer.ts'), 'import { f } from "./core";\nimport { f as g } from "./core";\nexport const x = f(1) + g(2);\n');
const tryPlan = (t) => { try { return planTransactionOnDisk(d, t); } catch (e) { return { ok: false, error: e.message }; } };
for (const p of ['src\\\\consumer.ts', 'src//consumer.ts', 'src\\/consumer.ts']) {
  const r = tryPlan(`@organize ${p}`);
  ok(r.ok !== false && !/Unknown file/.test(JSON.stringify(r)), `@organize ${JSON.stringify(p)} resolves (${r.error || 'ok'})`);
}
for (const p of ['src\\\\new.ts', 'src//new.ts', '.\\\\src\\\\\\\\new.ts']) {
  const r = tryPlan(`@create ${p}\n<<<\nexport const n = 1;\n>>>`);
  ok(r.ok !== false && r.canApply !== false && !/Could not find/.test(JSON.stringify(r)), `@create ${JSON.stringify(p)} plans (${r.error || 'ok'})`);
}
const r2 = tryPlan('@create src\\\\..\\\\esc.ts\n<<<\nexport const e = 1;\n>>>');
ok(r2.ok === false || r2.canApply === false, '@create escape still blocked');
const r3 = tryPlan('@create src\\\\core.ts\n<<<\nexport const e = 1;\n>>>');
ok(r3.ok === false || r3.canApply === false, '@create existing file (doubled sep) still refused');
process.exit(fail ? 1 : 0);
