// Exercise actual transports (drawer, mini, player buttons) with deterministic shuffle and IPC.
const assert = require('node:assert/strict');
const { ipcMain } = require('electron');
const { run, handle, wrap, until, sleep } = require('./offline-player');
const song = title => ({ bvid:title, cid:1, page:1, duration:10, title });
const four = Array.from('ABCD',song);
const failed = new Set(), attempts = [];
handle('queue:load', () => ({tracks:four,index:2,name:'Saved'}));
ipcMain.handle('bili:audioUrl', (_, id, cid) => {
  attempts.push([id,cid]);
  return failed.has(id) ? {ok:false,error:'unavailable'} : wrap({url:'bili://fixture/'+id});
});
run('test-round28', async ({ev,click,wait}) => {
  const started = title => wait(`DB.lastTrack?.title===${JSON.stringify(title)} && $('npTitle').textContent===${JSON.stringify(title)}`);
  const begin = async (list=four) => {
    await ev(`DB.lastTrack=null; playTracks(${JSON.stringify(list)},0,'Fixture')`);
    if (!failed.has(list[0].bvid)) await started(list[0].title);
  };
  const row = (box, i) => click(`#${box} .collect-row[data-qi="${i}"]`);
  const tap = async (id, title) => { await click('#'+id); await started(title); };
  await ev(`Math.random=()=>0.99999; setPlayMode('shuffle',false)`);
  assert.equal(await ev(`$('npTitle').textContent`),'C'); assert.equal(attempts.length,0);
  await tap('btnPlay','C'); await tap('btnNext','A'); await tap('btnNext','B'); await tap('btnNext','D');
  await begin(); await click('#btnQueue'); await row('queueList',3); await started('D');
  await tap('btnNext','B'); await tap('btnPrev','D'); await tap('btnNext','B'); await tap('btnNext','C');
  await begin(); await tap('btnNext','B'); await tap('btnNext','C');
  await click('#queueList [data-qact="remove"][data-qi="0"]'); await tap('btnPrev','B'); await tap('btnNext','C');
  await click('#btnCloseQueue'); await click('#btnMini'); await click('#btnQueue');
  await row('miniList',2); await started('D'); await tap('btnPrev','C'); await tap('btnNext','D');
  assert.equal(await ev(`document.querySelector('#miniList .on .ct').textContent`),'D');
  await click('#btnRestoreFull'); await click('#btnQueue'); await ev('void (Math.random=()=>0)'); await click('#btnQueueShuffle');
  await tap('btnPrev','C'); await tap('btnNext','D');
  await click('#queueList .on [data-qact="remove"]'); await wait(`$('npTitle').textContent!=='D'`);
  assert.equal(await ev(`queue.tracks.some(t=>t.title==='D')`),false);
  // Two occurrences of the very same object must still highlight one drawer row.
  await ev(`{const a={bvid:'same',title:'P1',page:1,cid:null};playTracks([a,a,{...a,title:'P2',page:2,cid:22}],0);}`); await started('P1');
  await row('queueList',1); await wait('queue.index===1 && DB.lastTrack===queue.tracks[1]');
  assert.deepEqual(await ev(`Array.from(document.querySelectorAll('#queueList .collect-row.on'),e=>e.dataset.qi)`),['1']);
  await tap('btnNext','P2'); assert.deepEqual(attempts.at(-1),['same',22]);
  await click('#btnPrev'); await wait('queue.index===1'); await click('#btnPrev'); await wait('queue.index===0');
  const first=attempts.length; await click('#btnPrev'); await sleep(80); assert.equal(attempts.length,first,'previous at history start');
  await ev('void (Math.random=()=>0.99999)'); failed.add('B'); await begin(); await tap('btnNext','C');
  await tap('btnPrev','A'); await tap('btnNext','C');
  failed.add('A'); failed.add('C'); const from=attempts.length; await begin(four.slice(0,3));
  await until(()=>attempts.length>=from+3,'all attempted'); await sleep(1100);
  assert.deepEqual(attempts.slice(from).map(x=>x[0]),['A','B','C'],'all failed stops');
  failed.clear(); await begin([four[0]]);
  const beforeSingleNext = attempts.length;
  await click('#btnNext'); await until(() => attempts.length > beforeSingleNext, 'single track replays');
  assert.equal(attempts.at(-1)[0], 'A');
  await click('#btnQueueClear'); const empty=attempts.length; await click('#btnNext'); await click('#btnPrev'); await sleep(80); assert.equal(attempts.length,empty);
  // Other modes still use queue positions and their existing end-of-track semantics.
  await ev(`setPlayMode('order',false)`); await begin(four.slice(0,2)); await tap('btnNext','B'); await click('#btnNext'); assert.equal(await ev('queue.index'),1);
  await ev(`setPlayMode('list',false)`); await tap('btnNext','A'); await tap('btnPrev','B');
  await ev(`setPlayMode('one',false); audio.dispatchEvent(new Event('ended'))`); assert.equal(await ev('queue.index'),1);
});
