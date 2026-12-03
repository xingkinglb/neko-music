// Offline renderer with real preload/IPC and a controllable media device.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const wrap = data => ({ ok: true, data });
const handle = (name, fn) => ipcMain.handle(name, async (_, ...args) => wrap(await fn(...args)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  const end = Date.now() + 4000;
  while (!await fn()) { assert.ok(Date.now() < end, label); await sleep(20); }
}
function run(name, test) {
  app.disableHardwareAcceleration();
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'neko-ui-')));
  require('./stub-download-ipc')({ dir: os.tmpdir() });
  handle('store:load', () => ({ playlists: [{ id: 'local', name: 'Local', tracks: [] }], settings: { download: { dir: os.tmpdir() } } }));
  for (const ch of ['store:save', 'queue:save', 'cache-collect:load','cookie:info','bili:hasCookie']) handle(ch, () => null);
  handle('bili:search', () => ({ list: [], total: 0 }));
  handle('bili:videoInfo', bvid => ({ owner: { name: 'UP' }, pages: [{ bvid, cid: 7 }] }));
  const finish = err => {
    const msg = err ? 'FAIL ' + (err.stack || err) : 'PASS ' + name;
    if (!process.env.NEKO_TEST_NO_REPORT) fs.writeFileSync(path.join(__dirname, name + '-report.txt'), msg + '\n');
    console.log(msg); app.exit(err ? 1 : 0);
  };
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*'] }, (_, cb) => cb({ cancel: true }));
    const win = new BrowserWindow({ show: false, frame: false, width: 1180, height: 760,
      webPreferences: { offscreen: true, backgroundThrottling: false, preload: path.join(root,'src/preload.js') } });
    const ev = s => win.webContents.executeJavaScript(s);
    await win.loadFile(path.join(root, 'src/ui/index.html'));
    await until(() => ev(`!!document.querySelector('#content .block-head, #content .empty, #content .err, #content .loading-block')`), 'boot');
    await ev(`audio.play = async () => {}; Object.defineProperty(audio, 'src', { configurable:true, get() { return this._src || ''; }, set(v) {this._src=v;} }); void 0`);
    const click = async sel => {
      assert.ok(await ev(`!!document.querySelector(${JSON.stringify(sel)})`), 'missing ' + sel);
      await ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
    };
    const wait = expr => until(() => ev(expr), expr);
    await test({ ev, click, wait, win });
  }).then(() => finish(), finish);
}
module.exports = { run, handle, wrap, sleep, until };
