const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const verify = path.join(__dirname, 'verify.js');
const normal = spawnSync(process.execPath, [verify], { stdio: 'inherit' });
assert.equal(normal.status, 0);
// Change only the bytes returned to the child, so the negative control never edits the checkout.
const inject = `const fs = require('node:fs');
const original = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  const value = original.call(this, file, ...args);
  return typeof value === 'string' && require('node:path').basename(file) === 'store-migrate.js'
    ? value.replace("if ('ok' in d) delete d.ok;", '') : value;
}; require(process.argv[1]);`;
const negative = spawnSync(process.execPath, ['-e', inject, verify], { encoding: 'utf8', maxBuffer: 4000000 });
const failures = negative.stdout.split('\n').filter(line => line.startsWith('  ✗'));
assert.equal(failures.length, 1, failures.join('\n'));
assert.match(failures[0], /migrate.*ok\/data/);
assert.equal(negative.status, 1, 'a failing final assertion must fail CI');
console.log('末尾断言的负控通过');
