'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseSipStatus, readSipStatus, inspectWechatHost } = require('../src/wechat/wechat-preflight');
const { registerWechat } = require('../src/wechat/wechat-ipc');

async function main() {
  assert.equal(parseSipStatus('System Integrity Protection status: enabled.\r\n'), 'enabled');
  assert.equal(parseSipStatus('System Integrity Protection status: disabled.\n'), 'disabled');
  assert.equal(parseSipStatus('System Integrity Protection status: unknown (Custom Configuration).\nConfiguration:'), 'custom');
  assert.equal(parseSipStatus('arbitrary text enabled.'), 'unknown');
  assert.equal(await readSipStatus({ platform: 'darwin', run: async (cmd, args) => {
    assert.equal(cmd, '/usr/bin/csrutil');
    assert.deepEqual(args, ['status']);
    return { stdout: 'System Integrity Protection status: enabled.\n' };
  } }), 'enabled');
  assert.equal(await readSipStatus({ platform: 'darwin', run: async () => { throw new Error('timeout'); } }), 'unknown');
  assert.equal(await readSipStatus({ platform: 'linux', run: async () => { throw new Error('must not run'); } }), 'unavailable');
  const host = await inspectWechatHost({ platform: 'darwin', arch: 'arm64', run: async (cmd, args) => {
    if (cmd === '/usr/bin/sw_vers') { assert.deepEqual(args, ['-productVersion']); return { stdout: '26.1\n' }; }
    if (cmd === '/usr/bin/plutil') return { stdout: '4.1.13.8' };
    assert.deepEqual(args, ['-x', 'WeChat']);
    return { stdout: '1234\n' };
  } });
  assert.deepEqual(host, { platform: 'darwin', arch: 'arm64', version: '26.1', clientVersion: '4.1.13.8', clientRunning: true });
  assert.equal((await inspectWechatHost({ platform: 'darwin', run: async () => { throw new Error('not accessible'); } })).clientRunning, null);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-preflight-'));
  try {
    const directory = path.join(root, 'sample_account');
    const db = path.join(directory, 'db_storage', 'session', 'session.db');
    await fs.mkdir(path.dirname(db), { recursive: true });
    await fs.writeFile(db, 'test file, not a real database');
    const routes = new Map();
    const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
    const instance = registerWechat({ ipcMain: { handle: (name, fn) => routes.set(name, fn) },
      dialog: { showOpenDialog: async () => ({ filePaths: [directory] }) }, window: () => ({ webContents }), resources: root });
    const invoke = (operation, ...args) => routes.get(`bridge:wx-${operation}`)(event, ...args);
    assert.equal((await invoke('check-permission', 0)).ok, false);
    assert.deepEqual((await invoke('select')).accounts, ['sample_account']);
    assert.deepEqual(await invoke('check-permission', 0), { ok: true });
    const report = await invoke('environment');
    assert.equal(report.pathMode, 'custom');
    assert.equal(report.layout, 'found');
    assert.ok(!JSON.stringify(report).includes(root));
    assert.equal((await invoke('check-permission', 50)).ok, false);
    assert.equal(await fs.readFile(db, 'utf8'), 'test file, not a real database');
    assert.equal((await invoke('status')).connected, false, 'opening the file is not a successful decryption or connection');
    await fs.unlink(db);
    assert.notEqual((await invoke('environment')).layout, 'found', 'a retry must probe the current state');
    await invoke('select');
    await fs.writeFile(db, 'test file, not a real database');
    await invoke('select');
    await fs.unlink(db);
    const missing = await invoke('check-permission', 0);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'not_readable');
    assert.equal(missing.error.includes(root), false);
    await instance.stop();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
  console.log('WeChat preflight passed: SIP status only, account binding, read-only open and failure mapping.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
