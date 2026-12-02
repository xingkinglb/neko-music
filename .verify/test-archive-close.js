// Production close handshake with an isolated user-data directory in each child process.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {spawnSync} = require('node:child_process');
const {app, session} = require('electron');
const phase = process.env.NEKO_ARCHIVE_TEST_PHASE;
const corrupt = Buffer.from('{"playlists":[{"name":"truncated"}');
const healthy = {playlists:[{id:'p',name:'restored',tracks:[]}],settings:{}};

if (!phase) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-archive-close-'));
  app.setPath('userData', path.join(root, 'launcher'));
  let result;
  try {
    const stable = path.join(root, 'neko-music');
    const file = path.join(stable, 'neko-data.json');
    fs.mkdirSync(stable);
    fs.writeFileSync(file, corrupt);
    for (const name of ['native-close','quit','recover']) {
      const child = spawnSync(process.execPath, [__filename, '--silent'], {
        env:{...process.env, NEKO_ARCHIVE_TEST_ROOT:root, NEKO_ARCHIVE_TEST_PHASE:name},
        windowsHide:true, encoding:'utf8', timeout:25000,
      });
      assert.equal(child.status,0,`${name}: ${child.error || ''} ${child.stdout} ${child.stderr}`);
      if (name !== 'recover') assert.deepEqual(fs.readFileSync(file),corrupt);
    }
    assert.equal(JSON.parse(fs.readFileSync(file)).playlists[0].name,'saved at close');
    result = 'PASS archive bytes survive two launches and saves resume after recovery';
  } catch (error) {
    result = `FAIL ${error.stack}`;
  }
  fs.writeFileSync(path.join(__dirname, 'test-archive-close-report.txt'), result + '\n');
  app.exit(result.startsWith('FAIL') ? 1 : 0);
} else {
  const root = process.env.NEKO_ARCHIVE_TEST_ROOT;
  const file = path.join(root,'neko-music','neko-data.json');
  app.setPath('appData',root);
  app.setPath('userData',path.join(root,'legacy'));
  app.disableHardwareAcceleration();
  if (typeof app.setUserTasks === 'function') app.setUserTasks = () => true;
  require('../src/bilibili').searchVideos = async () => ({list:[],total:0});
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_, cb) => cb({cancel:true}));
  });
  const until = async (win, script) => {
    for (let i=0; i<200; i++) {
      if (await win.webContents.executeJavaScript(script)) return;
      await new Promise(resolve => setTimeout(resolve,25));
    }
    throw new Error('Timed out: '+script);
  };
  app.once('browser-window-created', (_event, win) => {
    win.webContents.once('did-finish-load', async () => {
      try {
        await until(win,'!!document.querySelector("dialog[open] [data-retry]")');
        const rejected = await win.webContents.executeJavaScript('window.neko.saveData({playlists:[]})');
        assert.equal(rejected.ok,false);
        await win.webContents.executeJavaScript('window.neko.storeSaveNow({playlists:[]})');
        assert.deepEqual(fs.readFileSync(file),corrupt);
        if (phase === 'native-close') win.close();
        else if (phase === 'quit') app.quit();
        else {
          fs.writeFileSync(file,JSON.stringify(healthy));
          await win.webContents.executeJavaScript('document.querySelector("[data-retry]").click()');
          await until(win,`typeof DB !== 'undefined' && DB.playlists[0]?.name === 'restored' && !!document.querySelector('[data-pl]')`);
          await win.webContents.executeJavaScript(`DB.playlists[0].name='saved at close'; window.neko.closeChoice('quit', false);`);
        }
      } catch (error) { console.error(error); app.exit(1); }
    });
  });
  require('../src/main');
}
