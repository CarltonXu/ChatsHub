'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openWechatMediaCredentials } = require('../src/wechat/wechat-media-credentials');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'chatshub-media-keys-'));
try {
  // This is a test double for Electron safeStorage, not production encryption.
  const mock = { isEncryptionAvailable:()=>true, encryptString:(s)=>Buffer.from([...Buffer.from(s)].map((b)=>b^42)), decryptString:(s)=>Buffer.from([...s].map((b)=>b^42)).toString('utf8') };
  const store = openWechatMediaCredentials(root,mock), own = { aes:'fixture-1234-key', xor:'0x40' };
  store.save('/fixture/one',own);
  assert.ok(!fs.readFileSync(path.join(root,fs.readdirSync(root)[0])).includes(own.aes));
  assert.deepEqual(store.read('/fixture/one'),own);
  assert.equal(store.read('/fixture/two'),null);
  assert.equal(openWechatMediaCredentials(root,{...mock,getSelectedStorageBackend:()=> 'basic_text'}).read('/fixture/one'),null);
  store.forget('/fixture/one');
  assert.equal(store.read('/fixture/one'),null);
  console.log('WeChat media settings: account isolation, encryption-only storage, forget.');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
