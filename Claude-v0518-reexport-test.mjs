// v0.5.18: renaming a symbol re-exported (export * / export {x} from) must not collide with another export of the new name.
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok: ' : 'FAIL: ') + m); if (!c) fails++; };
const cli = join(import.meta.dirname, 'Gemini-tsop-cli.mjs');
const TS = '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","noEmit":true}}';
function mk(files) { const d = mkdtempSync(join(tmpdir(), 'tsop-reexp-')); mkdirSync(join(d, 'src')); writeFileSync(join(d, 'tsconfig.json'), TS); for (const [k, v] of Object.entries(files)) writeFileSync(join(d, k), v); return d; }
const run = (d, op) => spawnSync(process.execPath, [cli, 'op', 'apply', d, '--ops', op, '--json'], { encoding: 'utf8' });
const star = { 'src/a.ts': 'export const price = 1;\n', 'src/b.ts': 'export const cost = 9;\n', 'src/index.ts': "export * from './a';\nexport { cost } from './b';\n", 'src/u.ts': "import * as I from './index';\nexport const r = [I.price, I.cost];\n" };
const dirs = [];
try {
  let d = mk(star); dirs.push(d);
  let r = run(d, '@rename src/a.ts price -> cost');
  ok(r.status !== 0 && /re-exports price|different "cost"/.test(r.stdout + r.stderr), 'export * vs explicit export {cost}: rejected');
  ok(readFileSync(join(d, 'src/a.ts'), 'utf8') === 'export const price = 1;\n' && /I\.price/.test(readFileSync(join(d, 'src/u.ts'), 'utf8')), 'files untouched after rejection');
  // wildcard chain through two barrels
  d = mk({ ...star, 'src/index.ts': "export * from './mid';\nexport { cost } from './b';\n", 'src/mid.ts': "export * from './a';\n" }); dirs.push(d);
  r = run(d, '@rename src/a.ts price -> cost');
  ok(r.status !== 0 && /different "cost"/.test(r.stdout + r.stderr), 'two-level barrel: rejected');
  // safe rename still works
  d = mk(star); dirs.push(d);
  r = run(d, '@rename src/a.ts price -> amount');
  ok(r.status === 0 && /I\.amount/.test(readFileSync(join(d, 'src/u.ts'), 'utf8')), 'non-colliding rename through barrel still applies');
  // same symbol exported twice under same target is not a collision
  d = mk({ ...star, 'src/index.ts': "export * from './a';\nexport { cost } from './b';\n", 'src/b.ts': 'export const cost = 9;\n' }); dirs.push(d);
  d = mk({ 'src/a.ts': 'export const price = 1;\n', 'src/index.ts': "export * from './a';\n", 'src/u.ts': "import { price } from './index';\nexport const r = price;\n" }); dirs.push(d);
  r = run(d, '@rename src/a.ts price -> cost');
  ok(r.status === 0 && /cost/.test(readFileSync(join(d, 'src/u.ts'), 'utf8')), 'plain barrel rename without collision applies');
} finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
console.log(fails ? `FAILED ${fails}` : 'ALL OK');
process.exit(fails ? 1 : 0);
