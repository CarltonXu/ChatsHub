'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('sqlite-worker rolls back failed multi-statement transactions with -bail, handles large responses and concurrent close', async () => {
  const { createSqliteSession } = require('../src/shared/sqlite-worker');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-sql-worker-'));
  const db = path.join(tmpDir, 'test.sqlite');
  try {
    const session = createSqliteSession(db, { idleMs: 60000 });
    await session.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT);');
    await session.execute("INSERT INTO t VALUES(1, 'init');");

    await assert.rejects(() =>
      session.execute("BEGIN IMMEDIATE;\nINSERT INTO t VALUES(2, 'partial');\nINSERT INTO missing_table VALUES(1);\nCOMMIT;")
    );
    const rows = await session.execute('SELECT id, body FROM t ORDER BY id;');
    assert.deepEqual(rows, [{ id: 1, body: 'init' }]);

    const bigText = 'x'.repeat(250000);
    await session.execute(`INSERT INTO t VALUES(3, '${bigText}');`);
    const bigRows = await session.execute('SELECT id, length(body) AS len, body FROM t WHERE id=3;');
    assert.equal(bigRows[0].len, 250000);
    assert.equal(bigRows[0].body, bigText);

    const ac = new AbortController();
    ac.abort(new Error('canceled_by_test'));
    await assert.rejects(() => session.execute('SELECT 1;', { signal: ac.signal }), /canceled_by_test/);

    await Promise.all([session.close(), session.close()]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('wechat-credentials isolates .access across accounts and allows revoking stale access', async () => {
  const { openWechatCredentials } = require('../src/wechat/wechat-credentials');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-wx-cred-'));
  try {
    const storage = {
      isEncryptionAvailable: () => true,
      encryptString: (v) => Buffer.from(v, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const file = path.join(tmpDir, 'creds.json');
    const creds = openWechatCredentials(file, storage);
    const dirA = path.join(tmpDir, 'accountA');
    const dirB = path.join(tmpDir, 'accountB');
    const keyA = 'a'.repeat(64);
    const keyB = 'b'.repeat(64);

    creds.remember(dirA, keyA);
    assert.equal(creds.setApiAccess(dirA, true), true);
    assert.equal(creds.apiAccess(dirA), true);

    creds.remember(dirB, keyB);
    assert.equal(creds.apiAccess(dirB), false);
    assert.equal(creds.apiAccess(dirA), false, 'saving Account B must clear stale .access for Account A');

    fsSync.writeFileSync(`${file}.access`, JSON.stringify({ directory: dirA, apiAccess: true }));
    assert.equal(creds.setApiAccess(dirA, false), true, 'must revoke stale .access for non-saved Account A');
    assert.equal(creds.apiAccess(dirA), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('wechat-source hydrate evicts names cache beyond 4096 instead of freezing', async () => {
  const { createWechatSource } = require('../src/wechat/wechat-source');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-wx-names-'));
  try {
    const accountDir = path.join(tmpDir, 'wx_acc');
    await fs.mkdir(path.join(accountDir, 'db_storage', 'session'), { recursive: true });
    await fs.writeFile(path.join(accountDir, 'db_storage', 'session', 'session.db'), 'fixture');
    const reader = async (_r, _db, _k, action, id) => {
      if (action === 'sessions') return Array.from({ length: 42 }, (_, b) => ({ username: `chat:${b}`, nickname: `Chat ${b}` }));
      if (action === 'names') {
        const list = JSON.parse(id);
        return Object.fromEntries(list.map((u) => [u, `Name-${u}`]));
      }
      if (action === 'messages') {
        const batch = Number(id.split(':')[1] || 0);
        return Array.from({ length: 100 }, (_, i) => ({
          local_id: i + 1,
          create_time: 1700000000 + batch * 100 + i,
          local_type: 1,
          sender_username: `wxid_${batch}_${i}`,
          message_content: 'hi',
        }));
      }
      return [];
    };
    const source = await createWechatSource({ directory: accountDir, key: 'c'.repeat(64), resources: tmpDir, direct: true, reader });
    try {
      for (let b = 0; b < 42; b++) {
        const page = await source.messages(`chat:${b}`, 100, 0);
        assert.equal(page.ok, true);
        assert.equal(page.messages[0].senderName, `Name-wxid_${b}_0`);
      }
    } finally {
      await source.stop();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('update-install retries hdiutil detach -force and resets prepared state on restart failure', async () => {
  const { createMacUpdateInstaller } = require('../src/shared/update-install');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-upd-'));
  try {
    const currentApp = path.join(tmpDir, 'ChatsHub.app');
    const execPath = path.join(currentApp, 'Contents', 'MacOS', 'ChatsHub');
    const swapPath = path.join(tmpDir, 'update-swap');
    const dmgFile = path.join(tmpDir, 'update.dmg');
    await fs.mkdir(path.dirname(execPath), { recursive: true });
    await fs.writeFile(execPath, '');
    await fs.writeFile(swapPath, '');
    await fs.writeFile(dmgFile, '');

    const calls = [];
    let allowCodesign = true;
    const installer = createMacUpdateInstaller({
      execPath,
      swapPath,
      resultPath: path.join(tmpDir, 'result'),
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === '/usr/bin/hdiutil' && args[0] === 'attach') {
          const mount = args[args.indexOf('-mountpoint') + 1];
          await fs.mkdir(path.join(mount, 'ChatsHub.app', 'Contents'), { recursive: true });
        }
        if (cmd === '/usr/bin/ditto') {
          const dst = args[1];
          await fs.mkdir(path.join(dst, 'Contents'), { recursive: true });
        }
        if (cmd === '/usr/bin/hdiutil' && args[0] === 'detach' && !args.includes('-force')) {
          throw new Error('Resource busy');
        }
        if (cmd === '/usr/libexec/PlistBuddy') {
          const key = args[1];
          if (key.includes('CFBundleIdentifier')) return { stdout: 'com.muse.chatshub\n', stderr: '' };
          if (key.includes('CFBundleShortVersionString')) return { stdout: '2.2.17\n', stderr: '' };
          if (key.includes('CFBundleExecutable')) return { stdout: 'ChatsHub\n', stderr: '' };
        }
        if (cmd === '/usr/bin/codesign') {
          if (!allowCodesign) throw new Error('tampered');
          if (args.includes('-d')) return { stdout: '', stderr: 'Signature=adhoc\n' };
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      startProcess: () => { throw new Error('unused'); },
    });

    await installer.prepare(dmgFile, '2.2.17');
    assert.ok(calls.some((c) => c[0] === '/usr/bin/hdiutil' && c[1] === 'detach' && c[2] === '-force'));
    allowCodesign = false;
    const ok = await installer.restart('2.2.17');
    assert.equal(ok, false);
    allowCodesign = true;
    assert.equal(await installer.restart('2.2.17'), false, 'prepared must be discarded after failed restart');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('reader-evidence handles finished iterator without TypeError and formatExport excludes undated rows under until', async () => {
  const express = require('express');
  const http = require('node:http');
  const { createSourceRegistry, mountSourceRoutes } = require('../src/api/source-registry');
  const { formatExport } = require('../src/shared/workspace-tools');

  assert.throws(() => formatExport({ title: 'T', format: 'json', until: 100, messages: [{ id: '1', timestamp: 0, body: 'undated' }] }), /empty_export/);
  assert.throws(() => formatExport({ title: 'T', format: 'json', until: 100, messages: [{ id: '1', timestamp: null, body: 'undated' }] }), /empty_export/);

  const registry = createSourceRegistry();
  const revoke = registry.register({
    provider: 'wechat',
    mode: 'local',
    account: 'acc-1',
    shared: true,
    adapter: {
      ready: () => true,
      readerConversations: async () => ({ ok: true, chats: [{ id: 'c1', name: 'Chat 1' }] }),
      async *readerSearch() {
        return; // completes immediately with { done: true, value: undefined }
      },
    },
  });
  const app = express();
  mountSourceRoutes(app, { token: 'secret-token-value', registry, version: '2.2.17', jsonParser: express.json() });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const sourceId = registry.list()[0].id;
    const unauth = await fetch(`http://127.0.0.1:${port}/api/v2/status`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(unauth.status, 401);
    const res = await fetch(`http://127.0.0.1:${port}/api/v2/query/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token-value', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId, q: 'hello' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.nextCursor, null);
    assert.deepEqual(body.hits, []);
  } finally {
    revoke();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('preload exposes disposers for all event listeners without leaking ipcRenderer', () => {
  const listeners = new Map();
  let exposed;
  const ipcRenderer = {
    invoke: async () => ({}),
    on: (ch, fn) => { listeners.set(ch, fn); return ipcRenderer; },
    removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
  };
  const code = fsSync.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  vm.runInNewContext(code, {
    require: (id) => ({
      electron: { contextBridge: { exposeInMainWorld: (_k, api) => { exposed = api; } }, ipcRenderer },
    }[id]),
    process,
  });
  for (const fnName of ['onAppUpdateState', 'onWxStatus', 'onWxDataChanged', 'onWxStorageProgress', 'onSearchIndexState', 'onBackupChange', 'onExportProgress', 'onStatusUpdate', 'onRequestActivity']) {
    const dispose = exposed[fnName](() => {});
    assert.equal(typeof dispose, 'function', `${fnName} must return an unsubscribe function`);
    dispose();
  }
  assert.equal(listeners.size, 0);
});

test('main.js declares summary at module scope and quitApp isolates cleanup failures before app.quit()', async () => {
  const src = fsSync.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const regIndex = src.indexOf('function registerIpc()');
  assert.ok(regIndex > 0);
  const topSrc = src.slice(0, regIndex);
  const ipcSrc = src.slice(regIndex);
  assert.match(topSrc, /^let summary;/m, 'summary must be declared at module scope for quitApp');
  assert.doesNotMatch(ipcSrc, /^\s*let summary;/m, 'registerIpc must not shadow module-level summary');

  const wtStart = src.indexOf('const withTimeout =');
  const quitEnd = src.indexOf('\n// ---- Token', wtStart);
  assert.ok(wtStart > 0 && quitEnd > wtStart);
  const snippet = src.slice(wtStart, quitEnd);

  const calls = [];
  const ctx = vm.createContext({
    isQuitting: false,
    logLine: (msg) => calls.push(`log:${msg}`),
    gatewayStartup: Promise.resolve(),
    readerGateway: { close: async () => { calls.push('readerGateway.close'); } },
    searchIndex: { stop: () => { throw new Error('sync searchIndex error'); } },
    backup: { stop: async () => { calls.push('backup.stop'); } },
    exportController: { stop: async () => { calls.push('export.stop'); } },
    wechatStorage: { revoke: () => { throw new Error('sync revoke error'); } },
    summary: { invalidate: () => { calls.push('summary.invalidate'); } },
    wechatBot: { stop: () => { calls.push('wechatBot.stop'); throw new Error('sync bot stop error'); } },
    wechat: { stop: async () => { calls.push('wechat.stop'); } },
    service: { stop: async () => { calls.push('service.stop'); } },
    apiAudit: { close: async () => { calls.push('apiAudit.close'); } },
    logWriteQueue: Promise.resolve(),
    discardAppUpdate: undefined,
    app: { quit: () => { calls.push('app.quit'); } },
    setTimeout,
    Promise,
  });
  vm.runInContext(snippet, ctx);
  await ctx.quitApp();
  assert.ok(calls.includes('summary.invalidate'));
  assert.ok(calls.includes('wechatBot.stop'));
  assert.ok(calls.includes('service.stop'));
  assert.equal(calls.at(-1), 'app.quit');
});
