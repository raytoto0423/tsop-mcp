// v0.6.9: file-level @move gives an actionable error; baseline implicit-any noise from unresolved packages is flagged.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk } from './Gemini-tsop-engine.mjs';

let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const d = mkdtempSync(join(tmpdir(), 'tsop-v069-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"moduleResolution":"bundler","module":"esnext"}}');
writeFileSync(join(d, 'a.ts'), "import { Hono } from 'some-missing-pkg';\nconst app = new Hono();\napp.use('*', async (c, next) => { await next(); });\nexport const price = 1;\n");

let err = '';
try { planTransactionOnDisk(d, '@move a.ts -> lib/a.ts'); } catch (e) { err = e.message; }
ok(/File-level @move is not supported/.test(err) && /@move a\.ts <Symbol> -> lib\/a\.ts/.test(err), 'file-level @move: actionable error, not "Unrecognized"');

const r = planTransactionOnDisk(d, '@rename a.ts price -> total');
ok(r.ok && r.canApply, 'plan succeeds');
ok(r.baselineErrors >= 2 && r.baselineExternalNoise === r.baselineErrors, 'implicit-any from unresolved package counted as external noise');
ok(r.warnings.some((w) => /not loaded into TS-Op's virtual FS/.test(w)), 'warning explains the noise');
ok(r.newTypeErrors.length === 0, 'no new errors');
process.exit(fail ? 1 : 0);
