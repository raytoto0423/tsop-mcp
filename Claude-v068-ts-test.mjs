// v0.6.8: rename dry-run warns about string/template literals that still contain the old name (informational only).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, executeTransactionOnDisk } from './Gemini-tsop-engine.mjs';

let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const d = mkdtempSync(join(tmpdir(), 'tsop-sw-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
writeFileSync(join(d, 'a.ts'), 'export const price = 10;\nexport function get(o: any) { return o["price"] + `${1} price tag` + o.price + "priceless" + "totalPrice"; }\n');
writeFileSync(join(d, 'b.ts'), "import { price } from './a';\nimport x from './price';\nconsole.log(price, 'price: ok', 'unrelated');\n");

const r = planTransactionOnDisk(d, '@rename a.ts price -> total2');
ok(r.ok && r.canApply, 'plan still succeeds (warning never blocks)');
ok(r.warnings.length === 1 && /3 string\/template/.test(r.warnings[0]), 'one warning, 3 literals');
const sm = r.executedOps[0].stringMatches.map((x) => `${x.file}:${x.line}`).sort();
ok(JSON.stringify(sm) === JSON.stringify(['a.ts:2', 'a.ts:2', 'b.ts:3']), 'locations reported');
ok(!r.warnings[0].includes('priceless') && !r.warnings[0].includes('./price'), 'word boundary + module specifier ignored');

const r2 = planTransactionOnDisk(d, '@rename a.ts price -> total2');
ok(r2.warnings.length === 1, 'repeatable');
const clean = mkdtempSync(join(tmpdir(), 'tsop-sw2-'));
writeFileSync(join(clean, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
writeFileSync(join(clean, 'a.ts'), 'export const price = 1;\nexport const y = price + 1;\n');
const r3 = planTransactionOnDisk(clean, '@rename a.ts price -> total2');
ok(r3.ok && r3.warnings.length === 0 && !('stringMatches' in r3.executedOps[0]), 'no warning when no literals match');
const r4 = executeTransactionOnDisk(d, '@rename a.ts price -> total2', { dryRun: true, recordJournal: false });
ok(r4.ok && r4.warnings.length === 1, 'execute dry-run carries warnings');
ok(readFileSync(join(d, 'a.ts'), 'utf8').includes('o["price"]') && readFileSync(join(d, 'a.ts'), 'utf8').includes('export const price'), 'dry-run leaves disk untouched');
process.exit(fail ? 1 : 0);
