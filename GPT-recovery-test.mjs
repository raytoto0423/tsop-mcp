import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const calls=['missing','conflict','tsc','price'].map((oldName,id)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'tsop_rename',arguments:{projectDir:process.cwd()+'/GPT-example',file:'GPT-price.ts',oldName,newName:'totalPrice',dryRun:true}}}));
for(const file of ['conflict.ts','shadow.ts','missing.ts','GPT-price.ts']){
 const call=structuredClone(calls[3]);
 call.id=calls.length;
 Object.assign(call.params.arguments,{file,newName:'total'});
 calls.push(call);
}
for(const funcName of ['shadow','price']){
 const call=structuredClone(calls[3]);
 call.id=calls.length;
 const {projectDir,file,dryRun}=call.params.arguments;
 call.params={name:'tsop_signature',arguments:{projectDir,file,dryRun,funcName,action:'drop',paramName:'conflict'}};
 calls.push(call);
}
const p=spawnSync(process.execPath,['Gemini-tsop-mcp.mjs'],{input:calls.map(x=>JSON.stringify(x)).join('\n')+'\n',encoding:'utf8',timeout:30000});
assert.equal(p.status,0,p.stderr);
const rows=p.stdout.trim().split('\n').map(x=>JSON.parse(x)).sort((a,b)=>a.id-b.id);
assert.equal(rows.length,calls.length);
for(const {id,result} of rows){
 const data=JSON.parse(result.content[0].text);
 console.log(id,JSON.stringify(data).slice(0,400));
 if(id===3){assert.ok(data.ok);assert.ok(!data.nextStep)}
 else if(id===9){assert.match(data.nextStep,/parameter/)}
 else if(id===7){assert.ok(result.isError);assert.match(data.nextStep,/clash/)}
 else {assert.ok(result.isError);assert.match(data.nextStep,/tsop_map/)}
}
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {writeChangedFilesToDisk} from './Gemini-tsop-engine.mjs';
const {writeFileSync,readFileSync,renameSync}=fs;
for(const mode of ['partial','restore','read','success']){
 const root=fs.mkdtempSync(join(process.cwd(),'GPT-recovery-'));
 const a=join(root,'a.ts'), b=join(root,'b.ts');
 const before={'a.ts':'export const x=1;\n','b.ts':"import {x} from './a';\n"};
 const after={'a.ts':'export const y=1;\n','index.ts':"export * from './a';\n",'b.ts':"import {y} from './index';\n"};
 writeFileSync(a,before['a.ts'].replace('\n','\r\n'));
 writeFileSync(b,before['b.ts']);
 const bytes=readFileSync(a);
 try{
  fs.renameSync=(src,dst)=>{
   if(dst===b && mode==='partial')throw Object.assign(new Error('locked'),{code:'EBUSY'});
   if(dst===b && mode==='restore')throw new Error('disk full');
   return renameSync(src,dst);
  };
  fs.readFileSync=(path,...args)=>{
   if(path===b && mode==='read')throw Object.assign(new Error('unreadable'),{code:'EACCES'});
   return readFileSync(path,...args);
  };
  fs.writeFileSync=(path,...args)=>{
   if(path===b && mode==='partial' && !Buffer.isBuffer(args[0])){writeFileSync(b,'torn');throw new Error('short write')}
   if(path===a && mode==='restore')throw new Error('restore denied');
   return writeFileSync(path,...args);
  };
  syncBuiltinESMExports();
  const run=()=>writeChangedFilesToDisk(root,before,after,{'a.ts':'\r\n'});
  if(mode==='success'){
   run();
   for(const [name,value] of Object.entries(after))assert.equal(readFileSync(join(root,name),'utf8').replaceAll('\r\n','\n'),value);
  }else{
   assert.throws(run,mode==='restore'?/rollback failed.*a\.ts/i:mode==='read'?/unreadable/:/short write/);
   assert.deepEqual(fs.readdirSync(root).sort(),['a.ts','b.ts']);
   if(mode!=='restore')assert.deepEqual(readFileSync(a),bytes);
   assert.equal(readFileSync(b,'utf8'),before['b.ts']);
  }
  console.log('PASS',mode);
 }finally{
  Object.assign(fs,{writeFileSync,readFileSync,renameSync});syncBuiltinESMExports();
  fs.rmSync(root,{recursive:true});
 }
}
import { opMoveSymbol } from './Gemini-tsop-engine.mjs';
for (const init of ['() => moved()', 'function () { return moved() }']) {
  const source = 'const helper = 1; export const moved = () => helper; export const later = ' + init + ';';
  const move = suffix => opMoveSymbol({'a.ts': source + suffix}, 'a.ts', 'moved', 'b.ts');
  assert.match(move('')['b.ts'], /export const moved/);
  assert.throws(() => move('later();'), /circular import/);
  assert.throws(() => move('const via = () => later(); via();'), /circular import/);
}
console.log('Deferred move and eager cycle checks passed (6/6)');
{
  const files = {'a.ts':"import { dep } from './d'\nexport const fn = () => dep()", 'd.ts':'export function dep() {}', 'use.ts':"// keep\nimport { fn as run } from './a'\nrun()"};
  const move = extra => opMoveSymbol({...files,'a.ts':files['a.ts']+extra},'a.ts','fn','b.ts');
  assert.match(move('')['a.ts'], /import '\.\/d'/);
  assert.match(move('\nexport const other = dep')['a.ts'], /import \{ dep \}/);
  assert.equal(move('')['use.ts'], files['use.ts'].replace('./a','./b'));
}
