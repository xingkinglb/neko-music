const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-startup-'));
app.setPath('userData', root); app.disableHardwareAcceleration();
const wrap = fn => async (_, ...args) => ({ok:true, data:await fn(...args)});
const songs = Array.from({length:5000}, (_, i) => ({id:'s'+i, path:path.join(root, i+'.mp3'), title:'Song '+i, src:'file'}));
for (const [channel, value] of Object.entries({
  'store:load':{local:songs, settings:{}}, 'cache-collect:load':null, 'queue:load':null,
  'download:list':{tasks:[],dir:null}, 'bili:search':{list:[],total:0},
  'store:save':true, 'cookie:info':{hasCookie:false},
})) ipcMain.handle(channel, wrap(() => value));
let calls = 0, running = 0, peak = 0, release;
let missingPath = null;
const gate = new Promise(resolve => { release=resolve; });
const sizes = [];
ipcMain.handle('local:stat', wrap(async paths => {
  calls++; running++; peak=Math.max(peak,running); sizes.push(paths.length);
  await gate;
  running--;
  return paths.map(path => ({path,state:path === missingPath ? 'missing' : 'present',exists:path !== missingPath,size:100}));
}));
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
const finish = error => {
  const result = error ? `FAIL ${error.stack}` : 'PASS first render before slow disk, navigation, 5000 paths, bounded batches and shared scan';
  fs.writeFileSync(path.join(__dirname, 'test-library-startup-report.txt'), result + '\n');
  console.log(result);
  app.exit(error ? 1 : 0);
};
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_,cb) => cb({cancel:true}));
  const win = new BrowserWindow({show:false, webPreferences:{offscreen:true, backgroundThrottling:false, preload:path.resolve(__dirname,'../src/preload.js')}});
  const ev = code => win.webContents.executeJavaScript(code);
  await win.loadFile(path.resolve(__dirname,'../src/ui/index.html'));
  for (let i=0;i<100 && !calls;i++) await delay(20);
  assert.ok(calls, 'startup launches file checking');
  const visible = await ev('!!document.querySelector("#content .block-head, #content .empty, #content .loading-block")');
  assert.equal(visible, true, 'saved interface must render before the slow disk answers');
  await ev('document.querySelector("[data-view=favorites]").click()');
  assert.equal(await ev('currentView'), 'favorites');
  assert.equal(await ev('content().innerText.includes("收藏")'), true);
  await ev('void checkLocalMissing(); void checkLocalMissing()');
  assert.equal(calls,1,'concurrent requests share the existing scan');
  release();
  await ev('checkLocalMissing()');
  assert.equal(await ev('DB.local.length'),5000);
  assert.equal(await ev('DB.local.every(song => song.size===100 && !song.missing)'),true);
  assert.equal(peak,1,'renderer sends only one batch at a time');
  assert.ok(Math.max(...sizes)<=128, 'IPC batches are bounded');
  assert.equal(sizes.reduce((a,b)=>a+b,0),5000,'no duplicate startup scan');
  assert.equal(await ev('currentView'),'favorites','background completion preserves navigation');
  // A file deleted between sessions must also clear checkmarks on an already visible list.
  missingPath = songs[0].path;
  await ev(`(() => {
    const track = {bvid:'BVscan',cid:1,title:'Removed download'};
    DB.local[0].key = 'BVscan:1';
    DB.favorites = [track]; queue = {tracks:[track],index:0};
    dlTasks = [{id:'scan',key:'BVscan:1',status:'done',targetDir:${JSON.stringify(root)},file:'0.mp3'}];
    rebuildDlKeys(); renderAll(); syncDownloadBtn();
  })()`);
  assert.equal(await ev('!!content().querySelector("[data-act=download].done")'),true);
  await ev('refreshLocalStatus()');
  assert.deepEqual(await ev('[content().querySelector("[data-act=download]").classList.contains("done"), $("btnDownload").classList.contains("done")]'),
    [false,false], 'background scan clears list and player download checkmarks');
  win.destroy();
  finish();
}).catch(finish);
