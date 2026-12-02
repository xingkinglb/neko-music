const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../src/ui/app.js'),'utf8').split(/\r?\n/);
function renderer(names, env) {
  const ctx = vm.createContext(env);
  for (const name of names) {
    const start = source.findIndex(line => line.startsWith(`function ${name}(`) || line.startsWith(`async function ${name}(`));
    assert.ok(start >= 0, name);
    const end = source.findIndex((line, i) => i > start && line === '}');
    vm.runInContext(source.slice(start,end+1).join('\n'),ctx);
  }
  return ctx;
}
module.exports = {renderer};
