import { appendJournalEntry } from './Gemini-tsop-engine.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-'));
const j = path.join(d, '.tsop', 'journal.jsonl');
fs.mkdirSync(path.join(d, '.tsop'));            // 0.5.19 이전: 기존 .tsop (gitignore 없음)
appendJournalEntry(j, { a: 1 });
const gi = path.join(d, '.tsop', '.gitignore');
let ok = fs.existsSync(gi) && fs.readFileSync(gi, 'utf8') === '*\n';
fs.writeFileSync(gi, 'custom\n'); appendJournalEntry(j, { a: 2 });   // 기존 파일 덮어쓰지 않음
ok = ok && fs.readFileSync(gi, 'utf8') === 'custom\n' && fs.readFileSync(j, 'utf8').trim().split('\n').length === 2;
console.log(ok ? 'PASS gitignore backfill' : 'FAIL'); process.exit(ok ? 0 : 1);
