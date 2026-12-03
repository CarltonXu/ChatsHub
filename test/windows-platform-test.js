'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveSqliteBin, sqliteNullDevice, sqliteInitArgs } = require('../src/shared/sqlite-bin');
const { externalMergeSortTabFile, createZipArchive, verifyZipArchive } = require('../src/archive/platform-archive-tools');
const { findUpdate } = require('../src/shared/release-updates');
const { createWinUpdateInstaller } = require('../src/shared/update-install');
const { findBrowsers } = require('../src/whatsapp/browser-options');
const { readSipStatus, inspectWechatHost } = require('../src/wechat/wechat-preflight');

test('sqlite-bin resolves platform paths and null devices', () => {
  assert.equal(resolveSqliteBin({ platform: 'darwin', env: {} }), '/usr/bin/sqlite3');
  const bundledWinSqlite = path.join(__dirname, '..', 'build', 'wechat-runtime-win', 'sqlite3.exe');
  assert.equal(
    resolveSqliteBin({ platform: 'win32', env: {}, resourcesPath: '' }),
    fsSync.existsSync(bundledWinSqlite) ? bundledWinSqlite : 'sqlite3.exe'
  );
  assert.equal(sqliteNullDevice('darwin'), '/dev/null');
  assert.equal(sqliteNullDevice('win32'), 'NUL');
  assert.deepEqual(sqliteInitArgs('win32'), ['-init', 'NUL']);
  assert.deepEqual(sqliteInitArgs('darwin'), ['-init', '/dev/null']);
});

test('externalMergeSortTabFile sorts multi-chunk tab files numerically and lexically', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-sort-test-'));
  try {
    const input = path.join(dir, 'in.tsv');
    const output = path.join(dir, 'out.tsv');
    const lines = [
      '200\tb\tsecond',
      '10\tz\tfirst-z',
      '10\ta\tfirst-a',
      '50\tm\tmid',
    ];
    await fs.writeFile(input, `${lines.join('\n')}\n`, 'utf8');
    // Force tiny chunkBytes so K-way merge path is exercised
    await externalMergeSortTabFile(input, output, {
      staging: dir,
      keys: ['-k1,1n', '-k2,2'],
      chunkBytes: 16,
    });
    const sorted = (await fs.readFile(output, 'utf8')).trim().split('\n');
    assert.deepEqual(sorted, [
      '10\ta\tfirst-a',
      '10\tz\tfirst-z',
      '50\tm\tmid',
      '200\tb\tsecond',
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('platform-archive-tools dispatches tar.exe on win32', async () => {
  const calls = [];
  const fakeRun = async (bin, args) => { calls.push({ bin, args }); };
  await createZipArchive('C:\\src', 'C:\\out.zip', { platform: 'win32', run: fakeRun });
  await verifyZipArchive('C:\\out.zip', { platform: 'win32', run: fakeRun });
  assert.equal(calls[0].bin, 'tar.exe');
  assert.deepEqual(calls[0].args, ['-a', '-c', '-f', 'C:\\out.zip', '-C', 'C:\\src', '.']);
  assert.equal(calls[1].bin, 'tar.exe');
  assert.deepEqual(calls[1].args, ['-tf', 'C:\\out.zip']);
});

test('release-updates matches Windows NSIS installers for x64 and arm64', () => {
  const releases = [
    {
      tag_name: 'v2.3.0',
      draft: false,
      prerelease: false,
      published_at: '2026-12-01T00:00:00Z',
      body: 'Windows support',
      assets: [
        { name: 'ChatsHub-Setup-2.3.0-x64.exe', state: 'uploaded', size: 80_000_000 },
        { name: 'ChatsHub-Setup-2.3.0-arm64.exe', state: 'uploaded', size: 78_000_000 },
        { name: 'chatshub-2.3.0-arm64.dmg', state: 'uploaded', size: 90_000_000 },
      ],
    },
  ];
  const winX64 = findUpdate(releases, '2.2.35', { platform: 'win32', arch: 'x64' });
  assert.equal(winX64?.filename, 'ChatsHub-Setup-2.3.0-x64.exe');
  const winArm64 = findUpdate(releases, '2.2.35', { platform: 'win32', arch: 'arm64' });
  assert.equal(winArm64?.filename, 'ChatsHub-Setup-2.3.0-arm64.exe');
  const macX64Releases = [
    {
      tag_name: 'v2.3.0',
      draft: false,
      prerelease: false,
      published_at: '2026-12-01T00:00:00Z',
      assets: [{ name: 'chatshub-2.3.0-x64.dmg', state: 'uploaded', size: 90_000_000 }],
    },
  ];
  const macX64 = findUpdate(macX64Releases, '2.2.35', { platform: 'darwin', arch: 'x64' });
  assert.equal(macX64?.filename, 'chatshub-2.3.0-x64.dmg');
});

test('createWinUpdateInstaller validates PE MZ header and launches installer', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-win-upd-'));
  try {
    const exe = path.join(dir, 'ChatsHub-Setup-2.3.0-x64.exe');
    const bad = path.join(dir, 'bad.exe');
    const buf = Buffer.alloc(2048);
    buf.write('MZ', 0, 'ascii');
    await fs.writeFile(exe, buf);
    await fs.writeFile(bad, Buffer.alloc(2048));

    let launched = null;
    const installer = createWinUpdateInstaller({
      execPath: 'C:\\Program Files\\ChatsHub\\ChatsHub.exe',
      tempDir: dir,
      startProcess: (file, args) => {
        launched = { file, args };
        return {
          once(ev, cb) { if (ev === 'spawn') queueMicrotask(cb); },
          unref() {},
        };
      },
    });
    await assert.rejects(() => installer.prepare(bad, '2.3.0'), { code: 'signature' });
    await installer.prepare(exe, '2.3.0');
    const ok = await installer.restart('2.3.0');
    assert.equal(ok, true);
    assert.ok(launched?.file.endsWith('ChatsHub-Setup-2.3.0-x64.exe'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('browser-options discovers Windows Chrome and Edge and marks default', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
  };
  const existing = new Set([
    path.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]);
  const res = findBrowsers({
    platform: 'win32',
    env,
    canRun: (file) => existing.has(file),
    systemDefault: { id: 'system-edge', executable: null },
  });
  assert.equal(res.installed.length, 2);
  assert.equal(res.installed.find((b) => b.mode === 'system-edge')?.systemDefault, true);
  assert.equal(res.installed.find((b) => b.mode === 'system-chrome')?.systemDefault, false);
});

test('wechat-preflight inspects Windows host without SIP', async () => {
  assert.equal(await readSipStatus({ platform: 'win32' }), 'unavailable');
  const host = await inspectWechatHost({
    platform: 'win32',
    arch: 'x64',
    run: async () => ({ stdout: '"WeChat.exe","1234","Console","1","120,000 K"\r\n' }),
  });
  assert.equal(host.platform, 'win32');
  assert.equal(host.arch, 'x64');
  assert.equal(host.clientRunning, true);
});

test('electron-builder config and Windows icon exist', () => {
  const cfg = require('../electron-builder.config.js');
  assert.ok(cfg.win);
  assert.ok(cfg.nsis);
  assert.equal(cfg.win.icon, 'build/ChatsHub.ico');
  assert.ok(fsSync.existsSync(path.join(__dirname, '..', 'build', 'ChatsHub.ico')));
});
