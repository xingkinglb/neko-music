const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {Readable} = require('node:stream');
const {createDownloader} = require('../src/downloader');
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-paths-'));
  const a = path.join(root, 'A'), b = path.join(root, 'B');
  try {
    fs.mkdirSync(a); fs.mkdirSync(b);
    let dir = a, finish;
    const completed = new Promise(r => { finish = r; });
    const dl = createDownloader({ getDir: () => dir, getAudioUrl: async () => ({url:'fixture'}),
      fetchStream: async () => ({status:200,body:Readable.from([Buffer.from('new audio')])}), onFinish: finish });
    fs.writeFileSync(path.join(a,'song.m4a.part'),'old partial');
    dl.add([{title:'song',bvid:'BVsample',cid:2}]);
    dir = b;
    const task = await completed;
    assert.equal(task.targetDir,a);
    assert.notEqual(task.file,'song.m4a');
    const remote = path.join(b,task.file); fs.writeFileSync(remote,'other file');
    assert.equal(fs.readFileSync(path.join(a,task.file),'utf8'),'new audio');
    dl.adopt(dl.list()); await dl.remove(task.id,true);
    assert.equal(fs.existsSync(path.join(a,task.file)),false);
    assert.equal(fs.readFileSync(remote,'utf8'),'other file');
    assert.equal(fs.readFileSync(path.join(a,'song.m4a.part'),'utf8'),'old partial');
    dl.adopt([{id:'legacy',file:task.file,status:'done'}]);
    await dl.remove('legacy',true); assert.equal(fs.readFileSync(remote,'utf8'),'other file');
    dl.stopAll();

    // The binding written before streaming must survive creation of a fresh downloader.
    const state = path.join(root, 'downloads.json');
    let persisted, releaseResponse, responseRequested;
    const requested = new Promise(r => { responseRequested = r; });
    const start = createDownloader({getDir: () => a, getAudioUrl: async () => ({url:'fixture'}),
      onBind(tasks) { fs.writeFileSync(state, JSON.stringify(tasks)); },
      fetchStream: () => { responseRequested(); return new Promise(r => { releaseResponse = r; }); }});
    start.add([{title:'resume me',bvid:'BVresume',cid:3}]);
    await requested;
    assert.ok(fs.existsSync(state), 'binding must be on disk before request/stream');
    persisted = JSON.parse(fs.readFileSync(state));
    assert.ok(persisted[0].file);
    const part = path.join(a, persisted[0].file) + '.part';
    fs.writeFileSync(part, 'first');
    start.stopAll();
    releaseResponse({status:200, body:Readable.from(['discard'])});
    const reopened = createDownloader({getDir: () => b, getAudioUrl: async () => ({url:'fixture'}),
      fetchStream: async (_url,{headers}) => {
        assert.equal(headers.Range, 'bytes=5-');
        return {status:206, headers:{get:key => key === 'content-range' ? 'bytes 5-10/11' : '6'}, body:Readable.from([Buffer.from('second')])};
      }});
    reopened.adopt(persisted);
    reopened.resume(persisted[0].id);
    for (let i=0; i<100 && reopened.list()[0].status !== 'done'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(reopened.list()[0].status, 'done');
    assert.equal(fs.readFileSync(part.slice(0,-5),'utf8'), 'firstsecond');
    assert.equal(fs.existsSync(path.join(b,persisted[0].file)), false);

    // An unavailable bound location must not silently discard the task record.
    reopened.adopt([{ ...persisted[0], targetDir:path.join(root,'offline-disk') }]);
    await assert.rejects(async () => reopened.remove(persisted[0].id,true), /目录|文件/);
    assert.equal(reopened.list().length, 1);

    // Names are reserved even when both paths point at the same directory via an alias.
    const alias = path.join(root, 'alias');
    fs.symlinkSync(a, alias, 'junction');
    let destination = a;
    let requestedCount = 0;
    const aliases = createDownloader({concurrent:2, getDir:() => destination, getAudioUrl:async () => ({url:'fixture'}),
      fetchStream:async () => { requestedCount++; return new Promise(() => {}); }});
    aliases.add([{title:'same title',bvid:'BValias1',cid:4}]);
    destination = alias;
    aliases.add([{title:'same title',bvid:'BValias2',cid:4}]);
    for (let i=0; i<100 && requestedCount !== 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(requestedCount, 2);
    assert.equal(new Set(aliases.list().map(t => t.file)).size, 2);
    aliases.stopAll();
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
})().catch(e=>{ console.error(e); process.exitCode=1; });
