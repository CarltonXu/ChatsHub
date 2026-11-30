'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function openWechatMediaCredentials(root, storage) {
  const available = () => { try { return !!storage?.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text'; } catch { return false; } };
  const filename = (account) => path.join(root,`${createHash('sha256').update(account).digest('hex')}.key`);
  return {
    available,
    saved: (account) => fs.existsSync(filename(account)),
    readMeta(account) { try { const value=read(account); return value ? {verified: value.verified === true, verifiedAt: value.verifiedAt || null} : null; } catch { return null; } },
    read(account) {
      if (!available()) return null;
      try { const file = filename(account); if (fs.statSync(file).size > 8192) return null; return JSON.parse(storage.decryptString(fs.readFileSync(file))); } catch { return null; }
    },
    save(account, keys) {
      if (!available()) throw new Error('secure_storage_unavailable');
      const file = filename(account), tmp = `${file}.${randomUUID()}.tmp`;
      try {
        fs.mkdirSync(root,{recursive:true,mode:0o700});
        fs.writeFileSync(tmp,storage.encryptString(JSON.stringify(keys)),{flag:'wx',mode:0o600});
        fs.renameSync(tmp,file);
      } catch { try { fs.unlinkSync(tmp); } catch { /* no temporary file */ } throw new Error('secure_storage_unavailable'); }
    },
    forget(account) { try { fs.unlinkSync(filename(account)); } catch (error) { if (error.code !== 'ENOENT') throw error; } },
  };
}
module.exports = { openWechatMediaCredentials };
