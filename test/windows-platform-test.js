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
        { name: 'ChatsHub-2.3.0-x64.exe', state: 'uploaded', size: 80_000_000 },
        { name: 'ChatsHub-2.3.0-arm64.exe', state: 'uploaded', size: 78_000_000 },
        { name: 'chatshub-2.3.0-arm64.dmg', state: 'uploaded', size: 90_000_000 },
      ],
    },
  ];
  const winX64 = findUpdate(releases, '2.2.35', { platform: 'win32', arch: 'x64' });
  assert.equal(winX64?.filename, 'ChatsHub-2.3.0-x64.exe');
  const winArm64 = findUpdate(releases, '2.2.35', { platform: 'win32', arch: 'arm64' });
  assert.equal(winArm64?.filename, 'ChatsHub-2.3.0-arm64.exe');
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
  const { inspectWindowsKeyEnvironment } = require('../src/wechat/wechat-key');
  assert.equal(await readSipStatus({ platform: 'win32' }), 'unavailable');
  const host = await inspectWechatHost({
    platform: 'win32',
    arch: 'x64',
    run: async (cmd) => cmd === 'powershell.exe'
      ? ({ stdout: '4.1.8.20\r\n' })
      : ({ stdout: '"WeChat.exe","1234","Console","1","120,000 K"\r\n' }),
  });
  assert.equal(host.platform, 'win32');
  assert.equal(host.arch, 'x64');
  assert.equal(host.clientVersion, '4.1.8.20');
  assert.equal(host.clientRunning, true);

  const stopped = await inspectWechatHost({
    platform: 'win32',
    arch: 'x64',
    run: async () => ({ stdout: '"explorer.exe","500","Console","1","40,000 K"\r\n' }),
  });
  assert.equal(stopped.clientRunning, false);
  assert.equal(stopped.clientVersion, null);

  const runtime = inspectWindowsKeyEnvironment({
    resources: 'C:\\mock',
    existsSync: (file) => !file.endsWith('vcruntime140.dll'),
  });
  assert.deepEqual(runtime, { readerReady: true, keyHelperReady: true, vcRuntimeBundled: false });
});

test('electron-builder config and Windows icon exist', () => {
  const cfg = require('../electron-builder.config.js');
  assert.ok(cfg.win);
  assert.ok(cfg.nsis);
  assert.equal(cfg.win.icon, 'build/ChatsHub.ico');
  assert.ok(fsSync.existsSync(path.join(__dirname, '..', 'build', 'ChatsHub.ico')));
});

test('reader diagnostics distinguish startup failures from an unopened database', () => {
  const {readerExitError} = require('../src/wechat/wechat-reader');
  assert.equal(readerExitError(65), 'reader_unavailable');
  assert.equal(readerExitError(66), 'db_open_failed');
  assert.equal(readerExitError(66, 'open_failed rc=-2003'), 'reader_init_failed');
  assert.equal(readerExitError(68), 'reader_library_load');
  assert.equal(readerExitError(69), 'reader_library_abi');
  assert.equal(readerExitError(70), 'reader_init_failed');
  assert.equal(readerExitError(0xc0000135 | 0), 'reader_library_load');
});

test('Windows WeChat root discovery, non-ASCII path handling, and auto-key IPC flow', async () => {
  const { EventEmitter } = require('node:events');
  const { getWindowsRootCandidates, scanWindowsDbRoots, startWindowsAutoKey } = require('../src/wechat/wechat-key');
  const { cleanAccountName, resolveWindowsNativeAccountRoot } = require('../src/wechat/wechat-source');
  const { registerWechat } = require('../src/wechat/wechat-ipc');

  assert.equal(cleanAccountName('wxid_abc123_def4'), 'wxid_abc123');
  assert.equal(cleanAccountName('fixture_account_ab12'), 'fixture_account');
  assert.equal(resolveWindowsNativeAccountRoot('C:\\Users\\Alice\\xwechat_files\\wxid_a', { platform: 'win32' }), 'C:\\Users\\Alice\\xwechat_files\\wxid_a');

  const candidates = getWindowsRootCandidates({ documentsDir: 'D:\\Documents', homeDir: 'C:\\Users\\Tester' });
  assert.deepEqual(candidates, [
    'D:\\Documents\\xwechat_files',
    'C:\\Users\\Tester\\Documents\\xwechat_files',
    'C:\\Users\\Tester\\AppData\\Roaming\\Tencent\\xwechat_files',
  ]);

  const foundRoots = scanWindowsDbRoots(['C:\\'], 3, {
    readdirSync: (dir) => {
      if (dir === 'C:\\') {
        return [
          { name: 'Windows', isDirectory: () => true, isSymbolicLink: () => false },
          { name: 'WeChatData', isDirectory: () => true, isSymbolicLink: () => false },
        ];
      }
      if (dir === 'C:\\WeChatData') {
        return [{ name: 'xwechat_files', isDirectory: () => true, isSymbolicLink: () => false }];
      }
      return [];
    },
  });
  assert.deepEqual(foundRoots, ['C:\\WeChatData\\xwechat_files']);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-win-key-'));
  try {
    await fs.writeFile(path.join(dir, 'wechat-key.exe'), '');
    await fs.writeFile(path.join(dir, 'wx_key.dll'), '');
    await fs.writeFile(path.join(dir, 'wechat-reader.exe'), '');
    const key = 'c2'.repeat(32);
    const statuses = [];
    const job = startWindowsAutoKey({
      resources: dir,
      onStatus: (message) => statuses.push(message),
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"status","phase":"searching","pid":0,"message":"","level":0}\n'));
          child.stdout.emit('data', Buffer.from('{"type":"status","phase":"waiting_login","pid":42,"message":"","level":0}\n'));
          child.stdout.emit('data', Buffer.from(`{"type":"result","ok":true,"key":"${key}"}\n`));
          child.emit('close', 0);
        });
        return child;
      },
    });
    const autoResult = await job.promise;
    assert.equal(autoResult.ok, true);
    assert.equal(autoResult.key, key);
    assert.ok(statuses.some((line) => line.includes('正在查找微信进程')));
    assert.ok(statuses.some((line) => line.includes('42')));

    const accountDir = path.join(dir, 'wxid_demo_1234');
    await fs.mkdir(path.join(accountDir, 'db_storage', 'session'), { recursive: true });
    await fs.writeFile(path.join(accountDir, 'db_storage', 'session', 'session.db'), 'fixture');

    const handlers = new Map();
    const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
    const keyEvents = [];
    let mismatch = false;
    const seenAutoOpts = [];
    const wechat = registerWechat({
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      dialog: { showOpenDialog: async () => ({ filePaths: [accountDir] }) },
      window: () => ({ webContents }),
      resources: dir,
      platform: 'win32',
      onKeyStatus: (ev) => keyEvents.push(ev),
      autoKey: ({ onStatus, elevated }) => {
        seenAutoOpts.push(elevated === true);
        onStatus('请回到微信客户端点击登录…', { phase: 'waiting_login' });
        return { promise: Promise.resolve({ ok: true, key }), cancel() {} };
      },
      openSource: async (opts) => {
        if (mismatch) throw new Error('db_open_failed');
        assert.equal(opts.key, key);
        return { ready: () => true, stop: async () => {}, mediaAccount: () => accountDir, hasImageKeys: () => false, imageVerified: () => false };
      },
    });
    await handlers.get('bridge:wx-select')(event);
    const connected = await handlers.get('bridge:wx-auto-key')(event, 0, false);
    assert.equal(connected.ok, true);
    assert.equal(connected.connected, true);
    assert.equal(connected.autoKeySupported, true);
    assert.equal(seenAutoOpts[0], false);
    assert.ok(!JSON.stringify(connected).includes(key));
    assert.equal(keyEvents[0]?.phase, 'waiting_login');

    await handlers.get('bridge:wx-auto-key')(event, 0, false, { elevated: true });
    assert.equal(seenAutoOpts[1], true);

    mismatch = true;
    const failed = await handlers.get('bridge:wx-auto-key')(event, 0, false);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'account_mismatch');
    assert.match(failed.error, /不匹配/);
    await wechat.stop();

    const { keyHelperLaunch, imageKeyScanLaunch } = require('../src/wechat/wechat-key');
    assert.equal(keyHelperLaunch(dir, 60000, { elevated: true }).args[0], '--elevated');
    assert.equal(imageKeyScanLaunch(dir, '00112233445566778899aabbccddeeff', 60000, { elevated: true }).args[0], '--elevated');

    const deniedAuto = await startWindowsAutoKey({
      resources: dir,
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"result","ok":false,"code":"access_denied","detail":"","elevated":false}\n'));
          child.emit('close', 0);
        });
        return child;
      },
    }).promise;
    assert.equal(deniedAuto.ok, false);
    assert.equal(deniedAuto.code, 'access_denied');
    assert.equal(deniedAuto.canRetryElevated, true);
    assert.match(deniedAuto.error, /以管理员身份重试获取/);

    const alreadyElevatedDenied = await startWindowsAutoKey({
      resources: dir,
      elevated: true,
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"result","ok":false,"code":"access_denied","detail":"","elevated":true}\n'));
          child.emit('close', 0);
        });
        return child;
      },
    }).promise;
    assert.equal(alreadyElevatedDenied.ok, false);
    assert.equal(alreadyElevatedDenied.canRetryElevated, false);
    assert.match(alreadyElevatedDenied.error, /已以管理员权限运行/);

    const uacCancelled = await startWindowsAutoKey({
      resources: dir,
      elevated: true,
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"result","ok":false,"code":"uac_cancelled","detail":""}\n'));
          child.emit('close', 0);
        });
        return child;
      },
    }).promise;
    assert.equal(uacCancelled.code, 'uac_cancelled');
    assert.match(uacCancelled.error, /已取消管理员权限授权/);

    const { startWindowsImageKeyScan } = require('../src/wechat/wechat-key');
    const scanStatuses = [];
    const scanJob = startWindowsImageKeyScan({
      resources: dir,
      ciphertextHex: '00112233445566778899aabbccddeeff',
      onStatus: (msg) => scanStatuses.push(msg),
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"status","phase":"searching","pid":0,"message":"","level":0}\n'));
          child.stdout.emit('data', Buffer.from('{"type":"status","phase":"scanning_image","pid":88,"message":"","level":2}\n'));
          child.stdout.emit('data', Buffer.from('{"type":"result","ok":true,"aes":"AbCdEfGh12345678"}\n'));
          child.emit('close', 0);
        });
        return child;
      },
    });
    const scanResult = await scanJob.promise;
    assert.equal(scanResult.ok, true);
    assert.equal(scanResult.aes, 'AbCdEfGh12345678');
    assert.ok(scanStatuses.some((line) => line.includes('第 2 次扫描微信内存')));

    const deniedScan = startWindowsImageKeyScan({
      resources: dir,
      ciphertextHex: '00112233445566778899aabbccddeeff',
      spawnHelper: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = { write() {} };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"type":"result","ok":false,"code":"access_denied","detail":""}\n'));
          child.emit('close', 0);
        });
        return child;
      },
    });
    const deniedResult = await deniedScan.promise;
    assert.equal(deniedResult.ok, false);
    assert.equal(deniedResult.code, 'access_denied');
    assert.match(deniedResult.error, /管理员身份/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('packaged Windows WCDB starts from a path with Unicode and spaces', {
  skip: process.platform !== 'win32' || !process.env.CHATSHUB_PACKAGED_WCDB,
}, async t => {
  const {execFileSync} = require('node:child_process');
  const {readerLaunch} = require('../src/wechat/wechat-reader');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-wcdb-'));
  t.after(() => fs.rm(temp, {recursive:true, force:true}));
  const resources = path.join(temp, '安装 路径', 'resources', 'wechat-runtime');
  await fs.cp(process.env.CHATSHUB_PACKAGED_WCDB, resources, {recursive:true});
  const {bin, args, options} = readerLaunch(resources, {mode:'probe'});
  execFileSync(bin, args, {...options, timeout:10000});
  execFileSync(path.join(resources, 'wechat-key.exe'), [path.join(resources, 'wx_key.dll'), 'probe'], { ...options, timeout: 10000 });
});

test('packaged Windows SQLite supports read-only storage views and blocks unsupported file cleanup', {
  skip: process.platform !== 'win32' || !process.env.CHATSHUB_PACKAGED_WCDB,
}, async t => {
  const {createStorageService} = require('../src/storage/service');
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-storage-')));
  t.after(() => fs.rm(temp, {recursive:true, force:true}));
  const account = path.join(temp, 'account');
  await fs.mkdir(account);
  const source = {mediaAccount:()=>account};
  const storage = createStorageService({home:temp,connection:()=>({service:source,readyAt:'test'})});
  const input = {connectionId:'test'};
  assert.equal((await storage.call('stats',input)).ok,true);
  for(const action of ['trash','restore'])assert.deepEqual(await storage.call(action,input),{ok:false,code:'cleanup_unsupported'});
});
