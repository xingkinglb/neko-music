const fs = require('node:fs');
const path = require('node:path');

const MAGIC = Buffer.from('NEKO-COOKIE-1\n');

/** Credentials stay in the main process. Plaintext is removed only after verified encryption. */
function createCookieStore(file, safeStorage, legacyFiles = [], io = fs) {
  const legacy = [...new Set(legacyFiles.map(name => path.resolve(name)))];
  const fail = (reason, message) => Object.assign(new Error(message), { reason });
  function encryption() {
    if (!safeStorage?.isEncryptionAvailable()) {
      throw fail('cookie-encryption-unavailable', '系统加密暂时不可用，登录凭据已保留，请稍后重试');
    }
  }
  function read(location) {
    try { return io.readFileSync(location); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function remove(location) {
    try { io.unlinkSync(location); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function decrypt(bytes) {
    encryption();
    if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid cookie file');
    return safeStorage.decryptString(bytes.subarray(MAGIC.length));
  }
  function cleanLegacy() {
    for (const location of legacy) remove(location);
  }
  function save(value) {
    const text = String(value || '').trim();
    try {
      if (!text) {
        // Delete old copies first so a partial logout cannot resurrect a plaintext login.
        cleanLegacy();
        remove(file);
        return '';
      }
      encryption();
      io.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      try {
        const encrypted = Buffer.concat([MAGIC, safeStorage.encryptString(text)]);
        io.writeFileSync(tmp, encrypted);
        if (decrypt(io.readFileSync(tmp)) !== text) throw new Error('Cookie readback mismatch');
        io.renameSync(tmp, file);
      } finally {
        remove(tmp);
      }
      cleanLegacy();
      return text;
    } catch (error) {
      if (error.reason === 'cookie-encryption-unavailable') throw error;
      // Native crypto / IO errors never include submitted credential text in IPC or logs.
      throw fail('cookie-save-failed', '登录凭据保存失败，请检查应用数据目录权限后重试');
    }
  }
  function load() {
    try {
      const bytes = read(file);
      if (bytes !== null) {
        const text = decrypt(bytes);
        cleanLegacy();
        return text;
      }
      for (const location of legacy) {
        const plain = read(location);
        if (plain !== null) return save(new TextDecoder('utf-8', { fatal: true }).decode(plain));
      }
      return '';
    } catch (error) {
      if (error.reason) throw error;
      throw fail('cookie-unreadable', '无法读取本机登录凭据，原文件已保留，请重试或重新登录');
    }
  }
  return { load, save };
}

module.exports = { createCookieStore };
