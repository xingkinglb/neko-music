const fs = require('node:fs');
const path = require('node:path');

/** A disconnected drive and an inaccessible share must never be cleanup candidates. */
function inspectFile(file, io = fs) {
  const result = {path:file, exists:false, size:0, state:'unknown'};
  if (!path.isAbsolute(file)) return result;
  try {
    const stat = io.statSync(file);
    return {...result, exists:stat.isFile(), size:stat.size, state:stat.isFile() ? 'present' : 'missing'};
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      try { if (io.statSync(path.parse(file).root).isDirectory()) result.state = 'missing'; } catch (_) {}
    }
    return result;
  }
}
/** Keep slow disks off the main event loop, with at most two outstanding stat calls. */
async function inspectFiles(files, io = fs.promises) {
  const results = new Array(files.length);
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const index = next++;
      const file = String(files[index] || '');
      const result = {path:file, exists:false, size:0, state:'unknown'};
      results[index] = result;
      if (!path.isAbsolute(file)) continue;
      try {
        const stat = await io.stat(file);
        Object.assign(result, {exists:stat.isFile(), size:stat.size, state:stat.isFile() ? 'present' : 'missing'});
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          try { if ((await io.stat(path.parse(file).root)).isDirectory()) result.state = 'missing'; } catch (_) {}
        }
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return results;
}
module.exports = {inspectFile, inspectFiles};
