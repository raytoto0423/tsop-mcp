// v0.5.13: `verify --require-signature` (no --all) uses the saved signed receipt instead of the unsigned journal reconstruction
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const cli = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL:', m); } else console.log('ok:', m); };
const run = (...a) => spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8' });
const d = mkdtempSync(join(tmpdir(), 'tsop-v0513v-'));
writeFileSync(join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}');
writeFileSync(join(d, 'a.ts'), 'export const price = 1;\nexport const use = price + 1;\n');
console.log(run('keygen', d).stdout.slice(0, 200));
const ap = run('op', 'apply', d, '--ops', '@rename a.ts price -> total', '--sign', '--write-receipt');
ok(ap.status === 0, 'apply --sign --write-receipt ok: ' + (ap.stdout + ap.stderr).slice(0, 300));
const v = run('verify', d, '--require-signature');
ok(v.status === 0 && /VERIFIED/.test(v.stdout), 'verify --require-signature passes on saved signed receipt: ' + (v.stdout + v.stderr).slice(0, 300));
console.log(fail ? `${fail} FAILED` : 'ALL PASSED');
process.exit(fail ? 1 : 0);
