const assert = require('node:assert/strict');
const { run, handle, wrap, until } = require('./offline-player');
const { app, ipcMain } = require('electron');
const path = require('node:path');
const { createArchive } = require('../src/archive-store');
const { FULL_MIN_W } = require('../src/win-mini');
const folders = [{ id:'A', title:'Album', count:61 }, { id:'B', title:'Box', count:0 }];
const tracks = Array.from({length:61}, (_, i) => ({bvid:'BV'+i, title:'Song '+(61-i), duration:120}));
// Stub only the Bilibili transport so page size, uploader and hasMore pass through the real adapter.
const bili = require('../src/bilibili');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
require('node:https').request = (opts, respond) => {
  const q = new URL(opts.path, 'https://fixture.invalid').searchParams;
  const list = q.get('media_id') === 'A' ? tracks : [];
  const end = Number(q.get('pn')) * Number(q.get('ps'));
  const medias = list.slice(end - Number(q.get('ps')), end).map(t => ({...t, upper: { name: 'Uploader '+t.bvid }}));
  const req = new EventEmitter();
  req.end = () => respond(Readable.from([JSON.stringify({code:0, data:{medias, has_more:end<list.length}})]));
  return req;
};
const calls = [], plays = [];
let failSecond = false, hold = false, release;
handle('queue:load', () => null);
handle('bili:myInfo', () => ({mid:1,name:'Fixture'}));
handle('bili:favFolders', () => folders);
handle('bili:audioUrl', bvid => { plays.push(bvid); return {url:'bili://fixture'}; });
ipcMain.handle('bili:favMedias', async (_, id, page) => {
  calls.push([id,page]);
  if (id === 'A' && hold) { hold = false; await new Promise(r => { release = r; }); }
  if (page === 2 && failSecond) { failSecond = false; return {ok:false,error:'page two failed'}; }
  return wrap(await bili.getFavMedias(id,page));
});
run('test-my-folders', async ({ev, click, wait, win}) => {
  const home = async () => { await click('[data-view="my"]'); await wait('!!document.querySelector("[data-myfav]")'); };
  const folder = id => click(`[data-myfav="${id}"]`);
  const input = (sel,value,event='input') => ev(`{ const el=document.querySelector(${JSON.stringify(sel)}); el.value=${JSON.stringify(value)}; el.dispatchEvent(new Event('${event}',{bubbles:true})); }`);
  const rows = () => ev(`Array.from(document.querySelectorAll('#listBody .t'), e=>e.textContent)`);
  const sort = async () => { await click('#btnSort'); await click('[data-by="title"]'); };
  await home();
  // Release the old request only after the empty folder is already on screen.
  hold=true; await folder('A'); await until(()=>release, 'pending A'); await click('#btnMyBack'); await folder('B');
  await wait(`content().textContent.includes('空的')`); release();
  await new Promise(r=>setTimeout(r,100)); assert.deepEqual(await rows(), [], 'late A replaced B');
  await click('#btnMyBack'); await input('#myFolderQuery','missing'); assert.equal(await ev(`document.querySelectorAll('[data-myfav]').length`),0);
  await input('#myFolderQuery','alb'); assert.equal(await ev(`document.querySelector('[data-myfav]').dataset.myfav`),'A');
  await input('#myFolderQuery','');
  for (const [order, first] of [['count-asc','B'],['count-desc','A'],['name-desc','B'],['name-asc','A']]) {
    await input('#myFolderOrder', order, 'change'); assert.equal(await ev(`document.querySelector('[data-myfav]').dataset.myfav`),first);
  }
  const from=calls.length; await folder('A'); await wait(`document.querySelectorAll('#listBody .t').length===30`);
  await sort(); assert.equal((await rows())[0],'Song 32'); await click('#listBody .track'); await until(()=>plays.at(-1)==='BV29','ascending row playback');
  await sort(); assert.equal((await rows())[0],'Song 61'); await click('#listBody .track'); await until(()=>plays.at(-1)==='BV0','descending row playback');
  await click('#btnListSearch'); await input('#listSearchInput','absent'); assert.deepEqual(await rows(),[]);
  await input('#listSearchInput','Uploader BV0'); assert.deepEqual(await rows(),['Song 61'], 'search actual uploader'); await click('#btnSelectFolder'); await click('#btnSelPickAll');
  win.webContents.debugger.attach();
  for (const w of [1180,FULL_MIN_W]) {
    await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width:w, height:760, deviceScaleFactor:1, mobile:false }); await wait(`innerWidth===${w}`);
    assert.deepEqual(await ev(`Array.from(document.querySelectorAll('#content .block-head button:not(.sort-item), #content .pick-bar button, #listSearchInput')).filter(el=>{const r=el.getBoundingClientRect();return !el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}).map(e=>e.id)`),[], 'toolbar hit targets at '+w);
  }
  await click('#btnListSearchClear'); await click('.pager-num[data-page="2"]'); await wait(`document.querySelector('#listBody .t')?.textContent==='Song 31'`);
  await click('#listBody .track'); assert.equal(await ev(`document.querySelector('.imp-count b').textContent`),'2');
  assert.deepEqual(calls.slice(from),[['A',1],['A',2]],'browse fetches just the requested page');
  await click('#btnSelFav'); await wait('DB.favorites.length===2');
  assert.deepEqual(await ev('DB.favorites.map(t=>t.bvid).sort()'),['BV0','BV30']);
  await click('#btnSelAddPl'); await click('.pl-row[data-pl="local"]'); await wait('DB.playlists[0].tracks.length===2');
  assert.deepEqual(await ev('DB.playlists[0].tracks.map(t=>t.bvid).sort()'),['BV0','BV30']);
  await click('#btnSelDownload'); await wait(`currentView==='downloads'`);
  assert.deepEqual(require('./stub-download-ipc').calls.add.at(-1).map(t=>t.bvid).sort(),['BV0','BV30']);
  await home(); await folder('A'); await wait(`!!document.querySelector('#listBody .track')`);
  failSecond=true; await click('#btnImportMyFolder'); await wait(`content().textContent.includes('page two failed')`);
  assert.equal(await ev('DB.playlists.length'),1);
  const archive = createArchive(path.join(app.getPath('userData'), 'test-library.json'));
  archive.load();
  let rejectImport, rejected = false, leakedDuringCommit = false;
  ipcMain.removeHandler('store:save');
  ipcMain.handle('store:save', async (_, snapshot) => {
    if (snapshot.playlists.length === 2 && !rejectImport) {
      await new Promise(resolve => { rejectImport = resolve; });
      rejected = true;
      return {ok:false,error:'test commit failed'};
    }
    if (!rejected && snapshot.playlists.length === 2) leakedDuringCommit = true;
    archive.save(snapshot);
    return wrap(true);
  });
  await click('#btnImportMyFolder'); await until(() => rejectImport, 'pending archive commit');
  const visibleDuringCommit = await ev('DB.playlists.length');
  await ev('void (DB.settings.searchRank = false, window.concurrentSave = persist())');
  rejectImport(); await until(() => rejected, 'rejected archive commit');
  await wait(`content().textContent.includes('本地歌单保存失败')`);
  assert.equal(await ev('window.concurrentSave'), true);
  const persisted = archive.load();
  assert.equal(visibleDuringCommit, 1, 'pending import stays out of DB');
  assert.equal(leakedDuringCommit, false, 'pending import stays out of unrelated writes');
  assert.equal(persisted.playlists.length, 1, 'unrelated save excludes failed import');
  assert.equal(persisted.settings.searchRank, false, 'unrelated change saved');
  await click('#btnImportMyFolder'); await wait(`currentView.startsWith('playlist:')`);
  assert.equal(await ev('DB.playlists.length'),2); assert.deepEqual(await ev('DB.playlists[1].tracks.map(t=>t.bvid)'),tracks.map(t=>t.bvid));
  await click('#btnRenamePl'); await input('#promptInput','Renamed'); await click('#promptOk'); await wait(`DB.playlists[1].name==='Renamed'`);
  await click('#btnDelPl'); await click('#promptOk'); await wait('DB.playlists.length===1'); await home();
  assert.equal(await ev(`document.querySelector('[data-myfav="A"]').dataset.name`),'Album');
  await folder('A'); await wait(`!!document.querySelector('#listBody .track')`); await click('#btnListSearch'); await input('#listSearchInput','Song 61'); await click('#btnSelectFolder'); await click('#btnSelPickAll');
  await click('#btnMyBack'); await folder('B'); await wait(`content().textContent.includes('空的')`);
  assert.equal(await ev(`!!document.querySelector('#listSearchInput, .imp-count')`),false);

  // The adapter omitted its total. Even a stale card count cannot hide Next.
  await click('#btnMyBack');
  await ev('myPageState.folders[0].count = 1');
  await folder('A'); await wait(`!!document.querySelector('#listBody .track')`);
  await click('#listBody .track'); await until(() => plays.at(-1) === 'BV0', 'play from A');
  release = null; hold = true;
  await click('.pager-btn[data-page="2"]:not([disabled])');
  await until(() => release, 'pending page 2');
  await click('#btnMyBack'); release();
  await wait('!myFolderState.loading');
  assert.equal(await ev('currentView'), 'my', 'offscreen response does not steal navigation');
  await click('#btnLocate');
  await wait(`document.querySelector('#listBody .t')?.textContent === 'Song 31'`);

  // Hold A's row preparation, choose another source, then complete A's request.
  await ev(`{
    const original = buildSequence;
    buildSequence = async tracks => {
      if (tracks[0]?.bvid === 'BV30' && !window.releaseOldRow) await new Promise(resolve => { window.releaseOldRow = resolve; });
      return original(tracks);
    };
    void 0;
  }`);
  await click('#listBody .track'); await wait('!!window.releaseOldRow');
  await click('[data-view="favorites"]'); await click('#content .track');
  await wait(`queue.source?.view === 'favorites'`);
  await ev('window.releaseOldRow(); new Promise(resolve => setTimeout(resolve, 0))');
  assert.equal(await ev('queue.source?.view'), 'favorites', 'obsolete row cannot replace a newer queue');
});
