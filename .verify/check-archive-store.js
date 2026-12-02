const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {createArchive} = require('../src/archive-store');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'neko-archive-'));
const file = path.join(dir,'data.json');
try {
  const archive = createArchive(file);
  assert.throws(()=>archive.save({}));
  assert.equal(archive.load(),null);
  archive.save({playlists:['a']});
  assert.deepEqual(archive.load(),{playlists:['a']});
  for (const bad of ['{"playlists":[', 'null','[]']) {
    fs.writeFileSync(file,bad); assert.throws(()=>archive.load(),{reason:'archive-unreadable'});
    assert.throws(()=>archive.save({})); assert.equal(fs.readFileSync(file,'utf8'),bad);
  }
  const invalidUtf8 = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  fs.writeFileSync(file, invalidUtf8);
  assert.throws(() => archive.load(), { reason: 'archive-unreadable' });
  assert.throws(() => archive.save({}));
  assert.deepEqual(fs.readFileSync(file), invalidUtf8);
  fs.writeFileSync(file,'{"ok":true}');
  const denied=createArchive(file,{...fs,readFileSync(){throw Object.assign(new Error('denied'),{code:'EACCES'});}});
  assert.throws(()=>denied.load(),{reason:'archive-unreadable'}); assert.throws(()=>denied.save({}));
  assert.throws(() => archive.load(() => { throw Error('migration failed'); }), { reason: 'archive-unreadable' });
  assert.throws(() => archive.save({}));
  assert.deepEqual(archive.load(),{ok:true}); archive.save({recovered:true});
  const legacy = path.join(dir, 'legacy.json');
  const stable = path.join(dir, 'stable.json');
  const oldBytes = '{"playlists":["legacy"]}';
  fs.writeFileSync(legacy, oldBytes);
  let blocked = true;
  const moved = createArchive(stable, {...fs, readFileSync(name, ...args) {
    if (name === legacy && blocked) throw Object.assign(new Error('denied'), {code:'EACCES'});
    return fs.readFileSync(name, ...args);
  }}, legacy);
  assert.throws(() => moved.load(), {reason:'archive-unreadable'});
  assert.throws(() => moved.save({}));
  assert.equal(fs.existsSync(stable), false);
  blocked = false;
  assert.deepEqual(moved.load(), {playlists:['legacy']});
  moved.save({playlists:['updated']});
  assert.equal(fs.readFileSync(legacy,'utf8'), oldBytes);
  assert.deepEqual(moved.load(), {playlists:['updated']});
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
