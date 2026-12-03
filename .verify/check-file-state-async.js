const assert=require('node:assert/strict');
const path=require('node:path');
const {inspectFiles}=require('../src/file-state');
(async()=>{
  const root=path.parse(path.resolve('.')).root;
  const good=path.join(root,'fixture-present.mp3'), missing=path.join(root,'fixture-missing.mp3'), denied=path.join(root,'fixture-denied.mp3');
  let active=0, peak=0, rootAccessible=true;
  const io={async stat(file){
    active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,2));
    active--;
    if(file===good)return {isFile:()=>true,size:73};
    if(file===root&&rootAccessible)return {isDirectory:()=>true};
    throw Object.assign(new Error('fixture'),{code:file===denied?'EACCES':'ENOENT'});
  }};
  const result=await inspectFiles([good,missing,denied,'relative.mp3',good],io);
  assert.deepEqual(result.map(row=>row.state),['present','missing','unknown','unknown','present']);
  assert.deepEqual(result.map(row=>row.path),[good,missing,denied,'relative.mp3',good]);
  assert.equal(result[0].size,73);
  assert.ok(peak<=2,'file queries stay within two concurrent operations');
  rootAccessible=false;
  assert.equal((await inspectFiles([missing],io))[0].state,'unknown','unavailable root is never a cleanup candidate');
  console.log('PASS asynchronous file states, unavailable roots, input order and concurrency <= 2');
})().catch(e=>{console.error(e);process.exitCode=1;});
