'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const validKey = (key) => typeof key === 'string' && /^[a-f\d]{64}$/i.test(key);

function openWechatCredentials(file, storage, accessFile = `${file}.access`) {
  const available = () => { try { return !!storage?.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text'; } catch { return false; } };
  function load() {
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      return typeof entry.directory === 'string' && path.isAbsolute(entry.directory) && typeof entry.secret === 'string' && entry.secret.length < 8192 ? entry : null;
    } catch { return null; }
  }
  function write(entry) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } finally { try { fs.unlinkSync(tmp); } catch { /* no temporary file */ } }
  }
  function loadAccess() {
    try {
      const entry = JSON.parse(fs.readFileSync(accessFile, 'utf8'));
      return typeof entry.directory === 'string' && entry.apiAccess === true ? entry : null;
    } catch { return null; }
  }
  function writeAccess(directory, enabled) {
    const tmp = `${accessFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ directory, apiAccess: enabled === true }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, accessFile);
    } finally { try { fs.unlinkSync(tmp); } catch { /* no temporary file */ } }
  }
  return {
    available,
    saved: () => load() != null,
    autoConnect: () => load()?.autoConnect !== false,
    setAutoConnect(enabled) {
      const entry = load();
      if (!entry) throw new Error('saved_unavailable');
      write({ ...entry, autoConnect: enabled === true });
    },
    matches: (directory) => !!directory && load()?.directory === directory,
    apiAccess(directory) {
      const entry = load();
      return (!!entry && entry.directory === directory && entry.apiAccess === true)
        || (loadAccess()?.directory === directory);
    },
    setApiAccess(directory, enabled) {
      const entry = load();
      if (entry && entry.directory === directory) {
        if ((entry.apiAccess === true) !== (enabled === true)) write({ ...entry, apiAccess: enabled === true });
        writeAccess(directory, enabled);
        return true;
      }
      if (!enabled && directory && loadAccess()?.directory === directory) {
        writeAccess(directory, false);
        return true;
      }
      return false;
    },
    read() {
      const entry = load();
      if (!entry || !available()) throw new Error('saved_unavailable');
      try {
        const key = storage.decryptString(Buffer.from(entry.secret, 'base64'));
        if (!validKey(key)) throw new Error();
        return { directory: entry.directory, key };
      } catch { throw new Error('saved_unavailable'); }
    },
    remember(directory, key) {
      if (!available() || !validKey(key) || !path.isAbsolute(directory)) throw new Error('secure_storage_unavailable');
      try {
        const previous = load();
        const access = loadAccess();
        const sameSaved = previous?.directory === directory;
        const apiAccess = (sameSaved && previous.apiAccess === true) || (access?.directory === directory);
        if (access && access.directory !== directory) writeAccess(directory, false);
        write({ directory, secret: storage.encryptString(key).toString('base64'), autoConnect: previous?.autoConnect !== false, apiAccess });
      } catch {
        throw new Error('secure_storage_unavailable');
      }
    },
    forget() {
      try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw new Error('forget_failed'); }
      try { fs.unlinkSync(accessFile); } catch (e) { if (e.code !== 'ENOENT') throw new Error('forget_failed'); }
    },
  };
}
module.exports = { openWechatCredentials };
