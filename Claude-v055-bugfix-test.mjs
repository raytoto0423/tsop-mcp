// Regression tests for the v0.5.5 bug-fix pass: Hangul routing/identifiers, MCP argument validation,
// JSON-RPC error codes, lite toolset consistency, Content-Length framing with multibyte args, write atomicity.
import { spawn } from 'node:child_process';
import { existsSync, cpSync, rmSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { routeEditTask, writeChangedFilesToDisk, ts, opAddParam, opDropParam, opReorderParams, typecheckFiles, opRename, opReplaceSymbol, opMoveSymbol } from './Gemini-tsop-engine.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
let fails = 0, n = 0;
const ok = (c, m) => { n++; console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const tmps = [];
const freshProject = (label) => {
  const w = mkdtempSync(join(tmpdir(), `tsop 한글 ${label}-`));
  cpSync(join(dir, 'GPT-example'), w, { recursive: true });
  tmps.push(w);
  return w;
};

function session(env = {}, framing = 'ndjson') {
  const p = spawn(process.execPath, [join(dir, 'Gemini-tsop-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
  const got = {}; let buf = Buffer.alloc(0);
  p.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (framing === 'cl') {
        const he = buf.indexOf('\r\n\r\n'); if (he < 0) return;
        const len = +buf.subarray(0, he).toString().match(/content-length:\s*(\d+)/i)[1];
        if (buf.length < he + 4 + len) return;
        const m = JSON.parse(buf.subarray(he + 4, he + 4 + len).toString('utf8')); buf = buf.subarray(he + 4 + len); got[m.id] = m;
      } else {
        const i = buf.indexOf(0x0a); if (i < 0) return;
        const l = buf.subarray(0, i).toString('utf8').trim(); buf = buf.subarray(i + 1); if (l) { const m = JSON.parse(l); got[m.id] = m; }
      }
    }
  });
  let id = 100;
  const raw = (m) => {
    const j = JSON.stringify(m);
    p.stdin.write(framing === 'cl' ? `Content-Length: ${Buffer.byteLength(j, 'utf8')}\r\n\r\n${j}` : j + '\n');
  };
  const rpc = async (method, params) => {
    const i = id++; raw({ jsonrpc: '2.0', id: i, method, params });
    for (let t = 0; t < 400 && !got[i]; t++) await new Promise((r) => setTimeout(r, 25));
    return got[i];
  };
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const text = (r) => { try { return JSON.parse(r.result.content[0].text); } catch { return {}; } };
  return { p, raw, rpc, call, text, got, close: () => p.kill() };
}

// 1. Hangul routing (\b is ASCII-only in JS regex)
for (const [t, expect] of [
  ['price 함수 이름 변경해서 전체 파일 호출부 반영', ['tsop', 'hybrid']],
  ['calculateTotal 이름 변경', ['tsop', 'hybrid']],
  ['인자 추가: 모든 호출부', ['tsop', 'hybrid']],
  ['단일 함수 내부 버그 수정 조건 추가', ['search-replace']],
]) {
  const r = routeEditTask(t, {});
  ok(expect.includes(r.recommendedMode), `route(ko) "${t}" -> ${r.recommendedMode}`);
}
ok(routeEditTask('rename price across all files', {}).recommendedMode !== 'search-replace', 'route(en) rename still structural');

// 2. atomicity of multi-file writes
{
  const w = mkdtempSync(join(tmpdir(), 'tsop 원자성-')); tmps.push(w);
  writeFileSync(join(w, 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(w, 'b.ts')); // a directory where a file must be written -> rename fails
  let threw = false;
  try { writeChangedFilesToDisk(w, { 'a.ts': 'export const a = 1;\n', 'b.ts': 'x\n' }, { 'a.ts': 'export const a = 2;\n', 'b.ts': 'export const b = 1;\n' }); } catch { threw = true; }
  ok(threw, 'write failure surfaces as error');
  ok(readFileSync(join(w, 'a.ts'), 'utf8') === 'export const a = 1;\n', 'earlier file restored after later write failure (atomic)');
}

// 3. MCP over NDJSON
{
  const w = freshProject('ndjson');
  const s = session();
  const init = await s.rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  ok(init.result.protocolVersion === '2025-11-25', `unsupported protocolVersion negotiates to latest (${init.result.protocolVersion})`);
  const init2 = await s.rpc('initialize', { protocolVersion: '2024-11-05' });
  ok(init2.result.protocolVersion === '2024-11-05', 'supported protocolVersion echoed');

  let r = await s.call('tsop_map', {});
  ok(r.result.isError && /Missing required argument: projectDir/.test(s.text(r).error), 'missing projectDir -> clear message');
  r = await s.call('tsop_apply', { projectDir: w, ops: 123 });
  ok(r.result.isError && /ops must be a string/.test(s.text(r).error), 'ops non-string -> clear message');
  r = await s.call('tsop_map', [1]);
  ok(r.result.isError && /arguments must be a JSON object/.test(s.text(r).error), 'array arguments rejected');
  r = await s.call('tsop_signature', { projectDir: w, action: 'explode', file: 'x.ts', funcName: 'f' });
  ok(r.result.isError && /action must be one of/.test(s.text(r).error), 'enum violation -> clear message');
  r = await s.call('no_such_tool', {});
  ok(r.error?.code === -32602, 'unknown tool -> JSON-RPC -32602');
  r = await s.rpc('tools/call');
  ok(r.error?.code === -32602, 'tools/call without params -> -32602, no crash');
  s.raw({ jsonrpc: '2.0', id: 77 });
  for (let t = 0; t < 40 && !s.got[77]; t++) await new Promise((x) => setTimeout(x, 25));
  ok(s.got[77]?.error?.code === -32600, 'request without method -> -32600 with its id');

  // string booleans must not be truthy: dryRun:"false" really applies; strictCheck:"false" accepted
  r = await s.call('tsop_rename', { projectDir: w, file: 'GPT-price.ts', oldName: 'price', newName: '합계가격', dryRun: 'false' });
  const t = s.text(r);
  ok(!r.result.isError && t.applied === true && t.dryRun === false, 'dryRun:"false" (string) applies for real; Hangul identifier accepted');
  ok(/합계가격/.test(readFileSync(join(w, 'GPT-price.ts'), 'utf8')) && /합계가격/.test(readFileSync(join(w, 'GPT-cart.ts'), 'utf8')), 'Hangul rename written to both files');
  r = await s.call('tsop_undo', { projectDir: w });
  ok(!r.result.isError && !/합계가격/.test(readFileSync(join(w, 'GPT-price.ts'), 'utf8')), 'undo restores Hangul rename');
  r = await s.call('tsop_history', { projectDir: w, limit: '1' });
  ok(!r.result.isError, 'history limit as numeric string accepted');
  s.close();
}

// 4. @addparam with a Hangul function name
{
  const w = mkdtempSync(join(tmpdir(), 'tsop 한글 addparam-')); tmps.push(w);
  writeFileSync(join(w, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, moduleResolution: 'bundler' }, include: ['*.ts'] }));
  writeFileSync(join(w, 'a.ts'), 'export function 합계(x: number): number { return x; }\n');
  writeFileSync(join(w, 'b.ts'), "import { 합계 } from './a';\nexport const v = 합계(1);\n");
  const s = session();
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await s.call('tsop_signature', { projectDir: w, action: 'add', file: 'a.ts', funcName: '합계', paramDecl: 'y: number = 0', callArg: '0' });
  ok(!r.result.isError && /y: number = 0/.test(readFileSync(join(w, 'a.ts'), 'utf8')), 'addparam on Hangul-named function works');
  s.close();
}

// 4b. @addparam callArg must land in the right slot when call sites omit defaulted params
{
  const w = mkdtempSync(join(tmpdir(), 'tsop addparam-omit-')); tmps.push(w);
  writeFileSync(join(w, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, moduleResolution: 'bundler' }, include: ['*.ts'] }));
  writeFileSync(join(w, 'a.ts'), 'export function total(items: number[], taxRate: number = 0, extra?: number): number { return items.length + taxRate + (extra ?? 0); }\n');
  writeFileSync(join(w, 'b.ts'), "import { total } from './a';\nexport const v1 = total([1]);\nexport const v2 = total([1], 0.1);\nexport const v3 = total([1], 0.1, 5);\n");
  const s = session();
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await s.call('tsop_signature', { projectDir: w, action: 'add', file: 'a.ts', funcName: 'total', paramDecl: "label: string = ''", callArg: "'x'" });
  const b = readFileSync(join(w, 'b.ts'), 'utf8');
  ok(!r.result.isError, 'addparam with omitted-default call sites succeeds (no type errors)');
  ok(b.includes("total([1], void 0, void 0, 'x')"), 'zero optional args padded (void 0) to the 4th slot');
  ok(b.includes("total([1], 0.1, void 0, 'x')"), 'one optional arg padded to the 4th slot');
  ok(b.includes("total([1], 0.1, 5, 'x')"), 'fully specified call appends without padding');
  s.close();
}

// 4c. @addparam edge cases: spread tuple, alias call, shadowed undefined, comments containing "("
async function addParamCase(label, aTs, bTs, paramDecl, callArg, funcName = 'f') {
  const w = mkdtempSync(join(tmpdir(), 'tsop addparam-' + label + '-')); tmps.push(w);
  writeFileSync(join(w, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, moduleResolution: 'bundler' }, include: ['*.ts'] }));
  writeFileSync(join(w, 'a.ts'), aTs); writeFileSync(join(w, 'b.ts'), bTs);
  const s = session();
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await s.call('tsop_signature', { projectDir: w, action: 'add', file: 'a.ts', funcName, paramDecl, callArg });
  const out = { r, a: readFileSync(join(w, 'a.ts'), 'utf8'), b: readFileSync(join(w, 'b.ts'), 'utf8') };
  s.close();
  return out;
}
{
  const A = "export function f(a: string = 'A', b: string = 'B'): string { return a + b; }\n";
  let o = await addParamCase('spread', A, "import { f } from './a';\nconst t: [string] = ['T'];\nexport const v = f(...t);\n", "label: string = ''", "'x'");
  ok(!o.r.result.isError && o.b.includes("f(...t, void 0, 'x')"), 'spread of fixed tuple pads by tuple length');
  o = await addParamCase('spread-arr', A, "import { f } from './a';\nconst t: string[] = ['T'];\nexport const v = f(...t);\n", "label: string = ''", "'x'");
  ok(o.r.result.isError && o.b.includes('f(...t)') && !o.a.includes('label'), 'spread of non-tuple array is refused and nothing is written');
  o = await addParamCase('alias', A, "import { f } from './a';\nconst g = f;\nexport const v = g();\n", "label: string = ''", "'x'");
  ok(!o.r.result.isError && o.b.includes("g(void 0, void 0, 'x')"), 'alias call site (const g = f) is updated');
  o = await addParamCase('shadow', A, "import { f } from './a';\nexport function h(undefined: string) { return f(); }\n", "label: string = ''", "'x'");
  ok(!o.r.result.isError && o.b.includes("f(void 0, void 0, 'x')") && !/f\(undefined/.test(o.b), 'shadowed undefined cannot change meaning (void 0)');
  o = await addParamCase('comment', A, "import { f } from './a';\nexport const v = f(/* ( */);\nexport const w = f /* ( */ ();\n", "label: string = ''", "'x'");
  ok(!o.r.result.isError && /f\(void 0, void 0, 'x'\/\* \( \*\/\)/.test(o.b) && /f \/\* \( \*\/ \(void 0, void 0, 'x'\)/.test(o.b), 'parens inside comments do not misplace insertion (call site)');
  o = await addParamCase('comment-decl', "export function f /* ( */ (): number { return 1; }\n", "import { f } from './a';\nexport const v = f();\n", "n: number = 0", "5");
  ok(!o.r.result.isError && /f \/\* \( \*\/ \(n: number = 0\)/.test(o.a) && o.b.includes('f(5)'), 'parens inside comments do not misplace insertion (declaration)');
}

// 5. lite toolset consistency
{
  const s = session({ TSOP_TOOLSET: 'lite' });
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const list = await s.rpc('tools/list');
  const names = list.result.tools.map((x) => x.name);
  ok(names.length === 8, `lite lists 8 tools (${names.length})`);
  const mentioned = [...init.result.instructions.matchAll(/tsop_[a-z_]+/g)].map((m) => m[0]);
  ok(mentioned.every((m) => names.includes(m)), `lite instructions only mention exposed tools (${mentioned.filter((m) => !names.includes(m)).join(',') || 'none missing'})`);
  const r = await s.call('tsop_history', { projectDir: join(dir, 'GPT-example') });
  ok(r.error && r.error.code === -32602, 'hidden tool is rejected (-32602) in lite mode');
  const descs = list.result.tools.map((x) => x.description).join('\n');
  const refs = [...descs.matchAll(/tsop_[a-z_]+/g)].map((m) => m[0]).filter((m) => !names.includes(m));
  ok(refs.length === 0, `lite tool descriptions only mention exposed tools (${refs.join(',') || 'none missing'})`);
  s.close();
}

// 6. Content-Length framing with multibyte payload
{
  const w = freshProject('cl');
  const s = session({}, 'cl');
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await s.call('tsop_plan', { projectDir: w, ops: '@rename GPT-price.ts price -> 합계가격' });
  ok(!r.result.isError && s.text(r).ok === true, 'Content-Length framing + Hangul args/paths (byte length) works');
  s.close();
}

// 7. strict input contract (typos, null, enums, hidden tools)
{
  const w = freshProject('strict');
  const before = readFileSync(join(w, 'GPT-price.ts'), 'utf8');
  const unchanged = () => readFileSync(join(w, 'GPT-price.ts'), 'utf8') === before;
  const s = session();
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const base = { projectDir: w, ops: '@rename GPT-price.ts price -> totalPrice' };
  let r = await s.call('tsop_apply', { ...base, dryrun: true });
  ok(r.result.isError && /dryRun/.test(r.result.content[0].text) && unchanged(), 'typo "dryrun" rejected with hint, file unchanged');
  r = await s.call('tsop_apply', { ...base, bogus: 1 });
  ok(r.result.isError && /Unknown argument/.test(r.result.content[0].text) && unchanged(), 'unknown argument rejected, file unchanged');
  r = await s.call('tsop_apply', { ...base, strictCheck: null });
  ok(r.result.isError && /strictCheck/.test(r.result.content[0].text) && unchanged(), 'strictCheck:null rejected, file unchanged');
  r = await s.call('tsop_apply', { ...base, dryRun: null });
  ok(r.result.isError && unchanged(), 'dryRun:null rejected, file unchanged');
  for (const bad of [0, 1, 'yes', [], {}]) {
    r = await s.call('tsop_apply', { ...base, dryRun: bad });
    ok(r.result.isError && unchanged(), `dryRun:${JSON.stringify(bad)} rejected, file unchanged`);
  }
  r = await s.call('tsop_apply', { ...base, strictCheck: 'maybe' });
  ok(r.result.isError && unchanged(), 'strictCheck:"maybe" rejected, file unchanged');
  r = await s.call('tsop_verify', { projectDir: w, mode: 'verfy' });
  ok(r.result.isError && /one of/.test(r.result.content[0].text), 'enum typo mode:"verfy" rejected');
  r = await s.call('tsop_plan', base);
  ok(!r.result.isError && unchanged(), 'omitted strictCheck/dryRun accepted; plan leaves files unchanged');
  r = await s.call('tsop_apply', { ...base, dryRun: true });
  ok(!r.result.isError && s.text(r).applied === false && unchanged(), 'valid dryRun:true previews without writing');
  s.close();
  const lite = session({ TSOP_TOOLSET: 'lite' });
  await lite.rpc('initialize', { protocolVersion: '2025-06-18' });
  r = await lite.call('tsop_rename', { projectDir: w, file: 'GPT-price.ts', oldName: 'price', newName: 'totalPrice' });
  ok(r.error && r.error.code === -32602 && unchanged(), 'lite: hidden tsop_rename cannot write');
  lite.close();
}

// ---- v0.5.6: semantic safety gate (shadow-VM: run before/after, refuse when unsure) ----
{
  const runVm = (files) => {
    const cache = {};
    const load = (k) => {
      if (cache[k]) return cache[k];
      const out = (cache[k] = {});
      const js = ts.transpileModule(files[k], { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
      new Function('exports', 'require', js)(out, (q) => load(q.slice(2) + '.ts'));
      return out;
    };
    return JSON.stringify(load('main.ts').result);
  };
  const R = 'export const result=';
  const F = 'export function f(a:number,b:number){return 10*a+b} ';
  // [id, source, op, args] — must be REFUSED or keep identical runtime result with 0 type errors
  const cases = [
    ['getter order', F + 'let i=0;const o={get x(){return ++i}};' + R + 'o && f(o.x,o.x)', 'reorder', 'b,a'],
    ['default order', 'let i=0;export function f(a=++i,b=++i){return 10*a+b} ' + R + 'f()', 'reorder', 'b,a'],
    ['optional arg omitted (stack overflow)', 'export function f(a=1,b=2){return 10*a+b} ' + R + 'f(3)', 'reorder', 'b,a'],
    ['single identity (stack overflow)', 'export function f(a:number){return a} ' + R + 'f(1)', 'reorder', 'a'],
    ['rest args kept', 'export function f(a:number,b:number,...xs:number[]){return [a,b,...xs]} ' + R + 'f(1,2,3,4)', 'reorder', 'b,a,xs'],
    ['arguments[0]', 'export function f(a:number,b:number){return arguments[0]} ' + R + 'f(1,2)', 'reorder', 'b,a'],
    ['bind', F + 'const g=f.bind(null,1);' + R + 'g(2)', 'reorder', 'b,a'],
    ['drop arg side effect', 'export function f(a=1,b=2){return a} let i=0;' + R + '[f(1,++i),i]', 'drop', 'b'],
    ['drop default side effect', 'let i=0;export function f(a=1,b=++i){return a} ' + R + '[f(),i]', 'drop', 'b'],
    ['drop captured name', 'const b=9;export function f(a=1,b=2){return a+b} ' + R + 'f(1,2)', 'drop', 'b'],
    ['drop used as value', 'export function f(this:{k:number},u:number,b=100){return this.k+b} const o={k:5,f};' + R + 'o.f(1,20)', 'drop', 'u'],
    ['add with this param', 'export function f(this:void,a=1){return arguments.length} ' + R + 'f()', 'add', ''],
  ];
  for (const [id, src, op, arg] of cases) {
    const files = { 'main.ts': src };
    const expected = runVm(files);
    let after = null, refused = null;
    try {
      after = op === 'drop' ? opDropParam(files, 'main.ts', 'f', arg) : op === 'add' ? opAddParam(files, 'main.ts', 'f', 'c=0', '9') : opReorderParams(files, 'main.ts', 'f', arg);
    } catch (e) { refused = e.message; }
    if (refused !== null) { ok(/^@(add|drop|reorder)param/.test(refused), `semantic gate refuses: ${id}`); continue; }
    const tc = typecheckFiles(after);
    const got = tc.ok ? runVm(after) : 'TYPE_ERROR';
    ok(op === 'add' ? got === '2' : got === expected, `semantic gate keeps behaviour: ${id} (${got})`);
  }
  // callback value-use must not silently receive the new parameter
  let msg = '';
  try { opAddParam({ 'main.ts': F + R + '[1,2].map(f as any)' }, 'main.ts', 'f', 'c=0', '9'); } catch (e) { msg = e.message; }
  ok(/value|callback/.test(msg), 'addparam refuses function passed as callback');
  // path traversal
  const cage = mkdtempSync(join(tmpdir(), 'tsop-trav-')); tmps.push(cage);
  mkdirSync(join(cage, 'proj'));
  let blocked = false;
  try { writeChangedFilesToDisk(join(cage, 'proj'), {}, { '../escaped.ts': 'x' }); } catch { blocked = true; }
  ok(blocked && !existsSync(join(cage, 'escaped.ts')), 'write outside project root is refused');
}
  // rename collision / multi-declarator replace / move import dedup
  let r1 = '';
  try { opRename({ 'a.ts': 'export const tax = 10;\n', 'main.ts': "import { tax } from './a';\nexport function run() { const fee = 999; return tax + fee; }\n" }, 'a.ts', 'tax', 'fee'); } catch (e) { r1 = e.message; }
  ok(/already declared in scope/.test(r1), 'rename refuses name that shadows/collides at a use site');
  const okRen = opRename({ 'a.ts': 'export const tax = 10;\n', 'main.ts': "import { tax } from './a';\nexport const q = tax;\n" }, 'a.ts', 'tax', 'vat');
  ok(/vat/.test(okRen['main.ts'] || okRen.afterFiles?.['main.ts'] || JSON.stringify(okRen)), 'rename without collision still works');
  let r2 = '';
  try { opReplaceSymbol({ 'a.ts': 'export const a = 1, b = 2;\n' }, 'a.ts', 'a', 'export const a = 10;'); } catch (e) { r2 = e.message; }
  ok(/sibling/.test(r2), 'replace refuses multi-declarator statement');
  const mv = opMoveSymbol({ 'dep.ts': 'export const val = 10;\n', 'a.ts': "import { val } from './dep';\nexport function f1(): number { return val + 1; }\n", 'b.ts': 'import { val } from "./dep";\nexport function f2(): number { return val + 2; }\n' }, 'a.ts', 'f1', 'b.ts');
  const bsrc = typeof mv === 'object' ? (mv['b.ts'] ?? mv.afterFiles?.['b.ts'] ?? JSON.stringify(mv)) : String(mv);
  ok((bsrc.match(/import \{ val \}/g) || []).length === 1, 'move does not duplicate an import already present with other quotes');

for (const w of tmps) try { rmSync(w, { recursive: true, force: true }); } catch {}
console.log(fails ? `${fails}/${n} FAILED` : `ALL ${n} PASSED`);
process.exit(fails ? 1 : 0);
