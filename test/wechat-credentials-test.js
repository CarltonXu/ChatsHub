'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { openWechatCredentials } = require('../src/wechat/wechat-credentials');
const { formatExport } = require('../src/shared/workspace-tools');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-credentials-'));
try {
  const file = path.join(dir, 'credentials.json');
  const material = randomBytes(32);
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value) { const iv = randomBytes(16); const enc = createCipheriv('aes-256-ctr', material, iv); return Buffer.concat([iv, enc.update(value), enc.final()]); },
    decryptString(value) { const dec = createDecipheriv('aes-256-ctr', material, value.subarray(0,16)); return Buffer.concat([dec.update(value.subarray(16)),dec.final()]).toString(); },
  };
  const key = 'd9'.repeat(32), credential = openWechatCredentials(file, storage);
  assert.equal(credential.saved(), false);
  assert.throws(() => credential.remember(dir, 'not-a-key'), /secure_storage_unavailable/);
  assert.equal(credential.saved(), false);
  credential.remember(dir, key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key));
  assert.deepEqual(openWechatCredentials(file, storage).read(), { directory: dir, key });
  const disabled = openWechatCredentials(file, { ...storage, getSelectedStorageBackend: () => 'basic_text' });
  assert.throws(() => disabled.read(), /saved_unavailable/);
  assert.throws(() => disabled.remember(dir, key), /secure_storage_unavailable/);
  credential.forget();
  assert.equal(credential.saved(), false);
  assert.equal(JSON.parse(formatExport({ source: 'wechat', title: 'fixture', format: 'json', messages: [{ body: '合成样例' }] }).content).source, '微信本机');
  console.log('WeChat credentials/export passed: encrypt, restart, no plaintext fallback, forgot, source label.');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
