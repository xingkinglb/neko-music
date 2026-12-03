// Process-cold renderer benchmark. Disk latency is synthetic; no user's library is read.
const {app, BrowserWindow, ipcMain, session} = require('electron');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {spawnSync}=require('node:child_process');
const scenario=process.env.NEKO_STARTUP_SCENARIO;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'neko-startup-bench-'));
app.setPath('userData',root); app.disableHardwareAcceleration();
function benchmark() {
  const report={kind:'process-cold renderer with 300ms simulated file-stat latency',scenarios:{}};
  for (const name of ['empty','5000','offline']) {
    const runs=[];
    for(let i=0;i<5;i++) {
      const child=spawnSync(process.execPath,[__filename],{env:{...process.env,NEKO_STARTUP_SCENARIO:name},encoding:'utf8',windowsHide:true,timeout:15000});
      const match=child.stdout.match(/MEASURE (\{[^\n]+\})/);
      if(child.status!==0 || !match) {console.error(child.stderr||child.stdout);return app.exit(1);}
      runs.push(JSON.parse(match[1]));
    }
    report.scenarios[name]={runs,medianMs:runs.map(r=>r.ms).sort((a,b)=>a-b)[2]};
  }
  const dest=process.env.NEKO_STARTUP_REPORT || path.join(__dirname,'tmp-library-startup-result.json');
  fs.writeFileSync(dest,JSON.stringify(report,null,2));
  console.log(JSON.stringify(report)); app.exit(0);
}
if (!scenario) benchmark();
else {
  let calls=0;
  const songs=scenario==='empty'?[]:Array.from({length:5000},(_,i)=>({id:'s'+i,path:path.join(root,i+'.mp3'),title:'Song '+i,src:'file'}));
  const answer=(channel,fn)=>ipcMain.handle(channel,async(_, ...args)=>({ok:true,data:await fn(...args)}));
  for(const [key,value] of Object.entries({'store:load':{local:songs,settings:{}},'queue:load':null,'cache-collect:load':null,'download:list':{tasks:[]},'bili:search':{list:[]},'store:save':true}))answer(key,()=>value);
  answer('local:stat',async paths=>{calls++;await new Promise(r=>setTimeout(r,300));return paths.map(path=>({path,state:scenario==='offline'?'unknown':'present',exists:scenario!=='offline',size:100}));});
  app.whenReady().then(async()=>{
    session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,cb)=>cb({cancel:true}));
    const win=new BrowserWindow({show:false,webPreferences:{offscreen:true,backgroundThrottling:false,preload:path.resolve(__dirname,'../src/preload.js')}});
    const start=performance.now();
    await win.loadFile(path.resolve(__dirname,'../src/ui/index.html'));
    for(let i=0;i<300;i++) {
      if(await win.webContents.executeJavaScript('!!document.querySelector("#content .block-head, #content .empty, #content .loading-block")')) {
        console.log('MEASURE '+JSON.stringify({ms:Math.round(performance.now()-start),statCallsAtFirstRender:calls}));return app.exit(0);
      }
      await new Promise(r=>setTimeout(r,10));
    }
    app.exit(1);
  }).catch(e=>{console.error(e);app.exit(1);});
}
