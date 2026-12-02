const assert=require('node:assert/strict');
const {renderer}=require('./renderer-fixture');
(async()=>{
 const pending=new Map(), box={innerHTML:''};
 const ctx=renderer(['doSearch','renderSearch'],{DB:{settings:{}},currentView:'search',searchRequest:0,searchStatus:'idle',searchError:'',searchResults:[],content:()=>box,
   api:(_,q)=>new Promise((yes,no)=>pending.set(q,{yes,no})),syncNavHighlight(){},parseDuration:()=>0,ic:x=>x,esc:x=>x,trackListHTML:list=>list.map(t=>t.title).join(' ')});
 const old=ctx.doSearch('old'), recent=ctx.doSearch('new');
 await ctx.renderSearch(); assert.match(box.innerHTML,/正在/);
 assert.match(box.innerHTML,/id="btnNextPage"/);
 assert.match(box.innerHTML,/id="btnRankToggle"/);
 assert.match(box.innerHTML,/id="btnPlayAll" disabled/);
 pending.get('new').yes({list:[{title:'NEW_RESULT'}]});await recent;
 pending.get('old').yes({list:[{title:'OLD_RESULT'}]});await old;
 assert.equal(ctx.searchResults[0].title,'NEW_RESULT');
 const failed=ctx.doSearch('failed');pending.get('failed').no(new Error('current error'));await failed;await ctx.renderSearch();assert.match(box.innerHTML,/current error/);
 const late=ctx.doSearch('late');ctx.currentView='favorites';box.innerHTML='favorites';pending.get('late').no(new Error('late error'));await late;assert.equal(box.innerHTML,'favorites');
})().catch(e=>{console.error(e);process.exitCode=1;});
