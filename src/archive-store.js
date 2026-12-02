const fs = require('node:fs');
const path = require('node:path');

function createArchive(file, io = fs, legacyFile = null) {
  let writable = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function readFile(location) {
    let bytes;
    try {
      bytes = io.readFileSync(location);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const data = JSON.parse(decoder.decode(bytes));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('存档格式无效');
    return data;
  }
  function read() {
    return readFile(file) ?? (legacyFile ? readFile(legacyFile) : null);
  }
  function load(prepare = data => data) {
    writable = false;
    try {
      const result = prepare(read());
      writable = true;
      return result;
    } catch (error) {
      error.reason = 'archive-unreadable';
      throw error;
    }
  }
  function save(data) {
    if (!writable) throw new Error('请先恢复并读取原存档');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('存档数据格式无效');
    io.mkdirSync(path.dirname(file), {recursive:true});
    const tmp = file + '.tmp';
    try {
      io.writeFileSync(tmp, JSON.stringify(data,null,2),'utf8');
      io.renameSync(tmp,file);
    } catch (error) {
      try { io.unlinkSync(tmp); } catch (_) {}
      throw error;
    }
  }
  return {read, load, save};
}
module.exports = { createArchive };
