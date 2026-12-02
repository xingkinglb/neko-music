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
module.exports = {inspectFile};
