// v0.5.11: real node_modules (@types/node) is overlaid read-only onto the virtual FS, so Buffer/http callbacks
// no longer produce TS2591/TS7006 false positives and strict gating stays meaningful.
import { mkdtempSync, writeFileSync, mkdirSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, executeTransactionOnDisk } from './Gemini-tsop-engine.mjs';
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const src = join(process.env.USERPROFILE || '', 'OneDrive', '문서', 'personality-bot-Claude', 'node_modules', '@types', 'node');
const d = mkdtempSync(join(tmpdir(), 'tsop-v0511-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"NodeNext","moduleResolution":"NodeNext","types":["node"],"skipLibCheck":true,"target":"ES2022"}}');
writeFileSync(join(d, 'package.json'), '{"type":"module"}');
mkdirSync(join(d, 'node_modules', '@types'), { recursive: true });
if (!existsSync(src)) { console.error('SKIP: no @types/node sample at', src); process.exit(0); }
cpSync(src, join(d, 'node_modules', '@types', 'node'), { recursive: true });
writeFileSync(join(d, 'a.ts'), "import http from 'node:http';\nexport function enc(s: string) { return Buffer.from(s).toString('base64'); }\nexport const srv = http.createServer((req, res) => { res.end(String(req.url)); });\n");
const p = planTransactionOnDisk(d, '@rename a.ts enc -> encode');
ok(p.ok && p.canApply, 'plan ok');
ok(p.baselineErrors === 0, `baseline has 0 errors with real @types/node (got ${p.baselineErrors})`);
// a real new error (missing import in a new usage) must still be rejected under strictCheck
writeFileSync(join(d, 'b.ts'), "import { enc } from './a.ts';\nexport const x: number = enc('a');\n");
const p2 = planTransactionOnDisk(d, '@rename a.ts enc -> encode');
ok(p2.baselineErrors >= 1 && p2.baselineExternalNoise === 0, `real type error is not noise (${p2.baselineErrors}/${p2.baselineExternalNoise})`);
const a = executeTransactionOnDisk(d, '@rename a.ts enc -> encode');
ok(a.ok, 'apply ok');
process.exit(fail ? 1 : 0);
