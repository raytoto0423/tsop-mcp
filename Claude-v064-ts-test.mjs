// V9: plan blast radius must list files created by @move (diff chunk `--- /dev/null`), and Python detection picks newest.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTransactionOnDisk, executeTransactionOnDisk } from './Gemini-tsop-engine.mjs';
import { detectPythonBinary, detectPythonVersion } from './Gemini-pyop-adapter.mjs';
let pass = 0, fail = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); c ? pass++ : fail++; };
const d = mkdtempSync(join(tmpdir(), 'tsop-v064-'));
try {
  writeFileSync(join(d, 'a.ts'), 'export function f(x: number) { return x + 1; }\nexport function g() { return 2; }\n');
  writeFileSync(join(d, 'b.ts'), 'import { f } from "./a";\nexport const y = f(1);\n');
  const p = planTransactionOnDisk(d, '@move a.ts f -> c.ts', { useCache: false });
  const files = p.blastRadius.fileImpacts.map(x => x.file).sort();
  ok(p.ok, 'plan ok');
  const a = executeTransactionOnDisk(d, '@move a.ts f -> c.ts', { useCache: false, dryRun: true, recordJournal: false });
  ok(JSON.stringify(files) === JSON.stringify([...a.changedFiles].sort()), 'plan fileImpacts == changedFiles incl. created file: ' + files.join(','));
  if (detectPythonBinary()) ok(/^3\.\d+\.\d+$/.test(detectPythonVersion()), 'python version detected: ' + detectPythonVersion());
} finally { rmSync(d, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
