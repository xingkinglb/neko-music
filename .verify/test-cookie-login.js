const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { app, session, safeStorage } = require('electron');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-cookie-ui-'));
const data = path.join(root, 'neko-music');
const old = path.join(root, 'legacy');
const legacySecret = 'SESSDATA=synthetic-legacy';
fs.mkdirSync(old);
fs.writeFileSync(path.join(old, 'cookie.txt'), legacySecret);
app.setPath('appData', root);
app.setPath('userData', old);
app.disableHardwareAcceleration();
app.setUserTasks = () => true;
const bili = require('../src/bilibili');
bili.searchVideos = async () => ({list:[], total:0});
bili.myInfo = async () => ({name:'Fixture'});
let releasePoll;
require('../src/qr-login').qrPoll = async key => key === 'delayed'
  ? new Promise(resolve => { releasePoll = resolve; }) : {state:'ok', cookie:'SESSDATA=synthetic-qr'};
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest(
  {urls:['http://*/*','https://*/*']}, (_, cb) => cb({cancel:true})));
const finish = error => {
  const result = error ? `FAIL ${error.stack}` : 'PASS encrypted migration, status-only IPC, manual save, QR login and logout';
  fs.writeFileSync(path.join(__dirname, 'test-cookie-login-report.txt'), result + '\n');
  console.log(result);
  app.exit(error ? 1 : 0);
};
setTimeout(() => finish(new Error('Cookie integration timed out')), 30000).unref();
app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const ev = code => win.webContents.executeJavaScript(code);
    const until = async code => {
      for (let i = 0; i < 150; i++) {
        if (await ev(code)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Timed out: ' + code);
    };
    try {
      await until('!!document.querySelector("#content .block-head, #content .empty")');
      assert.equal(await ev('typeof window.neko.cookieGet'), 'undefined', 'renderer must not read credentials');
      const status = await ev('window.neko.cookieInfo()');
      assert.equal(status.ok, true);
      assert.equal(status.data.hasCookie, true);
      assert.equal(JSON.stringify(status).includes('synthetic'), false);
      assert.equal(fs.existsSync(path.join(old, 'cookie.txt')), false);
      assert.equal(fs.existsSync(path.join(data, 'cookie.txt')), false);
      const read = () => safeStorage.decryptString(fs.readFileSync(path.join(data, 'cookie.bin')).subarray(Buffer.byteLength('NEKO-COOKIE-1\n')));
      assert.equal(read(), legacySecret);
      await ev('openSettings()');
      assert.equal(await ev('$("cookieInput").value'), '');
      await ev('$("btnSaveCookie").click()');
      assert.equal(read(), legacySecret, 'blank input must not log out');
      await ev('$("cookieInput").value="SESSDATA=synthetic-manual"; $("btnSaveCookie").click()');
      await until('$("cookieInput").value === ""');
      assert.equal(read(), 'SESSDATA=synthetic-manual');
      const poll = await ev('window.neko.qrPoll("fixture")');
      assert.deepEqual(poll, {ok:true, data:{state:'ok'}});
      assert.equal(read(), 'SESSDATA=synthetic-qr');
      const delayed = ev('window.neko.qrPoll("delayed")');
      for (let i=0; i<100 && !releasePoll; i++) await new Promise(resolve => setTimeout(resolve,10));
      assert.ok(releasePoll);
      await ev('$("btnClearCookie").click()');
      await until('!document.getElementById("cookieInput").value && document.getElementById("qrLoginState").textContent.includes("未登录")');
      assert.equal(bili.hasLoginCookie(), false);
      assert.equal(fs.existsSync(path.join(data, 'cookie.bin')), false);
      releasePoll({state:'ok', cookie:'SESSDATA=stale-login'});
      assert.equal((await delayed).data.state, 'expired');
      assert.equal(bili.hasLoginCookie(), false, 'late QR response must not undo logout');
      assert.equal(fs.existsSync(path.join(data, 'cookie.bin')), false);
      finish();
    } catch (error) { finish(error); }
  });
});
require('../src/main');
