const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCookieStore } = require('../src/cookie-store');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-cookie-'));
const file = path.join(root, 'cookie.bin');
const legacy = path.join(root, 'cookie.txt');
const oldLegacy = path.join(root, 'old', 'cookie.txt');
const secret = 'SESSDATA=synthetic-test-value; bili_jct=fixture';
let available = true;
// Deterministic test cipher; production receives Electron safeStorage.
const storage = {
  isEncryptionAvailable: () => available,
  encryptString: text => Buffer.from([...Buffer.from(text)].map(byte => byte ^ 0xa5)),
  decryptString: bytes => Buffer.from([...bytes].map(byte => byte ^ 0xa5)).toString(),
};
const make = (io = fs) => createCookieStore(file, storage, [legacy, oldLegacy], io);
try {
  fs.mkdirSync(path.dirname(oldLegacy));
  fs.writeFileSync(legacy, secret);
  fs.writeFileSync(oldLegacy, secret);
  available = false;
  assert.throws(() => make().load(), { reason: 'cookie-encryption-unavailable' });
  assert.equal(fs.readFileSync(legacy, 'utf8'), secret);
  assert.equal(fs.existsSync(file), false);

  available = true;
  const interrupted = make({ ...fs, renameSync() { throw new Error('fixture rename failure'); } });
  assert.throws(() => interrupted.load());
  assert.equal(fs.readFileSync(legacy, 'utf8'), secret);
  assert.equal(fs.existsSync(file), false);

  assert.equal(make().load(), secret);
  assert.equal(fs.readFileSync(file).includes(Buffer.from(secret)), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(oldLegacy), false);
  assert.equal(make().load(), secret, 'encrypted credential survives a new store instance');

  const original = fs.readFileSync(file);
  available = false;
  assert.throws(() => make().save('replacement'), { reason: 'cookie-encryption-unavailable' });
  assert.deepEqual(fs.readFileSync(file), original);
  available = true;
  const wrongReadback = createCookieStore(file, { ...storage, decryptString: () => 'wrong' }, [], fs);
  assert.throws(() => wrongReadback.save(secret));
  assert.deepEqual(fs.readFileSync(file), original, 'failed readback cannot replace good credentials');

  fs.writeFileSync(legacy, 'obsolete');
  make().save('SESSDATA=replacement');
  assert.equal(make().load(), 'SESSDATA=replacement');
  assert.equal(fs.existsSync(legacy), false);
  make().save('');
  assert.equal(make().load(), '');
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(legacy), false);
  console.log('PASS cookie migration, interrupted writes, unavailable encryption, restart and logout');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
