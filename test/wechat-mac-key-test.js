'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  ARCH_MISMATCH_X64_ON_ARM_ERROR,
  SIP_ENABLED_ERROR,
  resolveMacKeyFlow,
  getMacArchSnapshot,
  resolveXkeyHelperMode,
  buildAppleSiliconXkeyInvocation,
  mapXkeyHelperFailure,
  parseXkeyHelperOutput,
  getIntelEnvironmentStatus,
  installIntelKeyRuntime,
  startMacAutoKey,
} = require('../src/wechat/wechat-key-mac');
const { registerWechat } = require('../src/wechat/wechat-ipc');

function mockSpawn(linesOrStdout, { stderrText = '', code = 0, stdoutChunks } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const chunks = stdoutChunks || (linesOrStdout ? [linesOrStdout] : []);
      for (const chunk of chunks) child.stdout.emit('data', Buffer.from(chunk, 'utf8'));
      if (stderrText) child.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
      child.emit('close', code);
    });
    return child;
  };
}

test('resolveMacKeyFlow & getMacArchSnapshot distinguish Apple Silicon, Intel, and x64-under-Rosetta', () => {
  assert.equal(resolveMacKeyFlow({ platform: 'darwin', runtimeArch: 'arm64', hardwareArch: 'arm64', underARM64Translation: false }), 'apple-silicon');
  assert.equal(resolveMacKeyFlow({ platform: 'darwin', runtimeArch: 'x64', hardwareArch: 'x64', underARM64Translation: false }), 'intel');
  assert.equal(resolveMacKeyFlow({ platform: 'darwin', runtimeArch: 'x64', hardwareArch: 'arm64', underARM64Translation: false }), 'arch-mismatch');
  assert.equal(resolveMacKeyFlow({ platform: 'darwin', runtimeArch: 'x64', hardwareArch: 'x64', underARM64Translation: true }), 'arch-mismatch');
  assert.equal(resolveMacKeyFlow({ platform: 'win32', runtimeArch: 'x64' }), 'unsupported');

  const mismatch = getMacArchSnapshot({
    platform: 'darwin',
    runtimeArch: 'x64',
    hardwareArch: 'arm64',
    underARM64Translation: false,
    useCache: false,
  });
  assert.equal(mismatch.macKeyFlow, 'arch-mismatch');

  const intel = getMacArchSnapshot({
    platform: 'darwin',
    runtimeArch: 'x64',
    execSync: () => '0\n',
    underARM64Translation: false,
    useCache: false,
  });
  assert.equal(intel.hardwareArch, 'x64');
  assert.equal(intel.macKeyFlow, 'intel');
});

test('buildAppleSiliconXkeyInvocation picks helper binary & flags by WeChat version', () => {
  assert.equal(resolveXkeyHelperMode('4.1.13.8'), 'wechat-4.1.13');
  assert.equal(resolveXkeyHelperMode('4.0.6'), 'legacy');

  const v413 = buildAppleSiliconXkeyInvocation('4.1.13.12', 4567, 60000);
  assert.equal(v413.resourceName, 'xkey_helper_4_1_13');
  assert.equal(v413.waitMs, 120000);
  assert.deepEqual(v413.args, ['4567', '120000', '--profile', 'wechat-4.1.13', '--account']);

  const legacy = buildAppleSiliconXkeyInvocation('4.0.3', 789, 45000);
  assert.equal(legacy.resourceName, 'xkey_helper');
  assert.equal(legacy.waitMs, 45000);
  assert.deepEqual(legacy.args, ['789', '45000']);
});

test('parseXkeyHelperOutput and mapXkeyHelperFailure parse payloads cleanly', () => {
  const key = 'a1'.repeat(32);
  assert.deepEqual(parseXkeyHelperOutput(`noise\n{"success":true,"key":"0x${key.toUpperCase()}"}\n`), { ok: true, key });
  assert.equal(parseXkeyHelperOutput('not json').ok, false);
  assert.equal(parseXkeyHelperOutput('not json').code, 'helper_failed');

  assert.equal(mapXkeyHelperFailure('ERROR:CAPTURE_TIMEOUT:timeout').code, 'capture_timeout');
  assert.equal(mapXkeyHelperFailure('ERROR:SCAN_FAILED:Sink pattern not found').code, 'scan_failed');
  assert.equal(mapXkeyHelperFailure('ERROR:PERMISSION_DENIED:denied').code, 'permission_denied');
  assert.equal(mapXkeyHelperFailure('ERROR:SIP_ENABLED:blocked').code, 'sip_enabled');
});

test('startMacAutoKey checks arch, SIP status, and executes Apple Silicon osascript helper', async () => {
  const mismatch = await startMacAutoKey({
    resources: '/tmp',
    archSnapshot: { platform: 'darwin', macKeyFlow: 'arch-mismatch' },
  }).promise;
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'arch_mismatch');
  assert.equal(mismatch.error, ARCH_MISMATCH_X64_ON_ARM_ERROR);

  const sipBlocked = await startMacAutoKey({
    resources: '/tmp',
    archSnapshot: { platform: 'darwin', macKeyFlow: 'apple-silicon' },
    readSip: async () => 'enabled',
  }).promise;
  assert.equal(sipBlocked.ok, false);
  assert.equal(sipBlocked.code, 'sip_enabled');
  assert.equal(sipBlocked.error, SIP_ENABLED_ERROR);

  const noProcess = await startMacAutoKey({
    resources: '/tmp',
    archSnapshot: { platform: 'darwin', macKeyFlow: 'apple-silicon' },
    readSip: async () => 'disabled',
    findPid: async () => null,
  }).promise;
  assert.equal(noProcess.ok, false);
  assert.equal(noProcess.code, 'wechat_not_running');

  const key = 'b4'.repeat(32);
  const statuses = [];
  const success = await startMacAutoKey({
    resources: '/tmp/res',
    archSnapshot: { platform: 'darwin', macKeyFlow: 'apple-silicon' },
    readSip: async () => 'disabled',
    findPid: async () => 999,
    detectVersion: async () => '4.1.13.8',
    existsSync: (file) => file === path.join('/tmp/res', 'xkey_helper_4_1_13'),
    onStatus: (msg) => statuses.push(msg),
    spawnHelper: mockSpawn(`OK::{"success":true,"key":"${key}","elapsedMs":1200}`),
  }).promise;
  assert.equal(success.ok, true);
  assert.equal(success.key, key);
  assert.ok(statuses.some((m) => m.includes('管理员授权')));

  const canceled = await startMacAutoKey({
    resources: '/tmp/res',
    archSnapshot: { platform: 'darwin', macKeyFlow: 'apple-silicon' },
    readSip: async () => 'disabled',
    findPid: async () => 999,
    detectVersion: async () => '4.0.3',
    existsSync: () => true,
    spawnHelper: mockSpawn('ERR::-128::User canceled.'),
  }).promise;
  assert.equal(canceled.ok, false);
  assert.equal(canceled.code, 'cancelled');
});

test('Intel macOS environment check, runtime install, and capture normalize NDJSON events', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-intel-key-'));
  try {
    const toolDir = path.join(dir, 'macos-key-tool');
    await fs.mkdir(toolDir, { recursive: true });
    await fs.writeFile(path.join(toolDir, 'intel_mac_key_helper'), '');

    const archSnapshot = { platform: 'darwin', macKeyFlow: 'intel' };
    const envStatus = await getIntelEnvironmentStatus({
      resources: dir,
      userDataDir: dir,
      archSnapshot,
      spawnTool: mockSpawn('{"type":"status","sipDisabled":true,"pythonAvailable":true,"fridaAvailable":false,"wechatAdhocSigned":false}\n'),
    });
    assert.deepEqual(envStatus, {
      sipDisabled: true,
      pythonAvailable: true,
      fridaAvailable: false,
      wechatAdhocSigned: false,
    });

    const installStatuses = [];
    const installRes = await installIntelKeyRuntime({
      resources: dir,
      userDataDir: dir,
      archSnapshot,
      onStatus: (msg) => installStatuses.push(msg),
      spawnTool: mockSpawn(null, {
        stdoutChunks: [
          '{"type":"progress","message":"正在下载 Frida 依赖"}\n',
          '{"type":"result","success":true}\n',
        ],
      }),
    });
    assert.equal(installRes.ok, true);
    assert.ok(installStatuses.some((msg) => msg.includes('连接组件')));

    const key = 'd9'.repeat(32);
    const captureRes = await startMacAutoKey({
      resources: dir,
      accountRoot: path.join(dir, 'wxid_demo'),
      userDataDir: dir,
      logDir: dir,
      archSnapshot,
      readSip: async () => 'disabled',
      spawnHelper: mockSpawn(`{"type":"result","success":true,"key":"${key}"}\n`),
    }).promise;
    assert.equal(captureRes.ok, true);
    assert.equal(captureRes.key, key);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('registerWechat on darwin exposes macOS autoKey metadata and connects without leaking key', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-mac-ipc-'));
  try {
    const accountDir = path.join(dir, 'wxid_mac_1234');
    await fs.mkdir(path.join(accountDir, 'db_storage', 'session'), { recursive: true });
    await fs.writeFile(path.join(accountDir, 'db_storage', 'session', 'session.db'), 'fixture');
    await fs.writeFile(path.join(dir, 'wechat-reader'), '', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'xkey_helper'), '', { mode: 0o755 });
    await fs.mkdir(path.join(dir, 'macos-key-tool'), { recursive: true });
    await fs.writeFile(path.join(dir, 'macos-key-tool', 'intel_mac_key_helper'), '', { mode: 0o755 });

    const handlers = new Map();
    const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
    const key = 'e5'.repeat(32);
    let mismatch = false;
    const wechat = registerWechat({
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      dialog: { showOpenDialog: async () => ({ filePaths: [accountDir] }) },
      window: () => ({ webContents }),
      resources: dir,
      platform: 'darwin',
      macAutoKey: () => ({ promise: Promise.resolve({ ok: true, key }), cancel() {} }),
      openSource: async (opts) => {
        if (mismatch) throw new Error('db_open_failed');
        assert.equal(opts.key, key);
        return { ready: () => true, stop: async () => {}, mediaAccount: () => accountDir, hasImageKeys: () => false, imageVerified: () => false };
      },
    });

    const selected = await handlers.get('bridge:wx-select')(event);
    assert.equal(selected.autoKeySupported, true);

    const env = await handlers.get('bridge:wx-environment')(event);
    assert.equal(env.host.platform, 'darwin');
    assert.equal(env.autoKeySupported, true);
    assert.ok('sipStatus' in env);
    assert.ok('macKeyFlow' in env);

    const connected = await handlers.get('bridge:wx-auto-key')(event, 0, false);
    assert.equal(connected.ok, true);
    assert.equal(connected.connected, true);
    assert.equal(connected.autoKeySupported, true);
    assert.ok(!JSON.stringify(connected).includes(key));

    mismatch = true;
    const failed = await handlers.get('bridge:wx-auto-key')(event, 0, false);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'account_mismatch');
    await wechat.stop();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
