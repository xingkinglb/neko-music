const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const store = require('../src/stats-store');
const {renderer} = require('./renderer-fixture');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'neko-stats-'));
try {
  const file = path.join(dir,'stats.json'), stats = store.empty();
  const ctx = renderer(['statsEntry','statTrackFrom'],{statsCache:stats});
  const entry = ctx.statsEntry({bvid:'BVtest',cid:222,page:2,title:'P2'});
  store.record(stats,entry,'play'); store.save(file,stats); ctx.statsCache = store.load(file);
  assert.equal(ctx.statTrackFrom(entry.key).cid,222); assert.equal(ctx.statTrackFrom(entry.key).page,2);
  ctx.statsCache.tracks['BVtest|333'] = {bvid:'BVtest',title:'P3'};
  assert.equal(ctx.statTrackFrom('BVtest|333').cid,333);
  assert.equal(ctx.statsEntry(ctx.statTrackFrom('BVtest|333')).page,0);
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
