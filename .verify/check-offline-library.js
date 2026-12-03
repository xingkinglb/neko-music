const assert = require('node:assert/strict');
const {renderer} = require('./renderer-fixture');
(async () => {
 const song={path:'R:/album/song.mp3',folderRoot:'R:/album',src:'folder'};
 let state='missing';
 const ctx=renderer(['sweepMissingLocal','checkLocalMissing','cleanLocalMissing','joinPath','rebuildDlKeys','revealOrRedownload','dropLocalEntryOf','dlRemoveOne','probeLocalPaths','applyLocalFileStates','removeDownloadRecords'],{
   DB:{local:[song]}, localSweepBusy:false,localSweepAt:0,localCheckPromise:null,dlTasks:[],taskAvailability:new Map(),
   api: async (_,paths) => paths.map(path=>({path,state,exists:state==='present',size:3})),
   persistLater(){}, renderAll(){},toast(){},dlKeys:new Set(),persist:async()=>true });
 await ctx.sweepMissingLocal(true); assert.equal(ctx.DB.local[0],song); assert.equal(song.missing,true);
 state='unknown'; await ctx.cleanLocalMissing(); assert.equal(ctx.DB.local[0],song);
 state='present'; await ctx.cleanLocalMissing(); assert.equal(song.missing,false);
 state='missing'; await ctx.sweepMissingLocal(true); await ctx.cleanLocalMissing(); assert.equal(ctx.DB.local.length,0);

 const missing='R:/album/missing.mp3', offline='S:/album/offline.mp3', bound='T:\\audio\\song.mp3';
 const key='BVtest:222', track={bvid:'BVtest',cid:222};
 ctx.DB.local=[{key,path:missing},{key,path:offline}];
 ctx.dlTasks=[{id:'found',status:'done',targetDir:'T:\\audio',file:'song.mp3',key}];
 const disk=new Map([[missing,'missing'],[offline,'unknown'],[bound,'present']]);
 const reveals=[], enqueues=[];
 ctx.api=async (name, arg) => {
   if (name==='localStat') return arg.map(path=>({path,state:disk.get(path),exists:disk.get(path)==='present',size:3}));
   if (name==='downloadReveal') reveals.push(arg);
 };
 ctx.enqueueDownloads=async tracks=>enqueues.push(...tracks);
 await ctx.revealOrRedownload(track);
 assert.equal(reveals[0]?.id,'found','confirmed second copy wins over missing and offline paths');
 assert.equal(ctx.DB.local[0].missing,true);
 disk.set(bound,'missing');
 await ctx.revealOrRedownload(track); assert.equal(enqueues.length,0,'offline candidate is not confirmed missing');
 disk.set(offline,'missing');
 await ctx.revealOrRedownload(track); assert.equal(enqueues[0],track,'confirmed missing copies allow re-download');

 ctx.DB.local=[{path:bound},{path:offline}];
 ctx.askRemoveTask=async()=>({deleteFile:true});
 ctx.refreshDownloads=async()=>{};
 ctx.api=async()=>({removed:[{id:'late',path:bound}],failed:[]});
 await ctx.dlRemoveOne({id:'late',file:'',targetDir:'T:\\audio'});
 assert.deepEqual(ctx.DB.local.map(e=>e.path),[offline],'use the binding returned after confirmation');
 ctx.api=async()=>({removed:[],failed:[{id:'offline',error:'unavailable'}]});
 await ctx.dlRemoveOne({id:'offline',file:'offline.mp3',targetDir:'S:/album'});
 assert.deepEqual(ctx.DB.local.map(e=>e.path),[offline],'failed removal leaves the library entry');
})().catch(e=>{console.error(e);process.exitCode=1;});
