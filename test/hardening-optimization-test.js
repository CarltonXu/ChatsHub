'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('renderer index.html enforces strict CSP matching the inline titlebar script hash', () => {
  const html = read('renderer/index.html');
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'CSP meta tag must exist');
  const csp = cspMatch[1];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);

  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineScripts.length, 1, 'only the titlebar initialization script may be inline');
  const hash = crypto.createHash('sha256').update(inlineScripts[0][1]).digest('base64');
  assert.ok(csp.includes(`'sha256-${hash}'`), 'CSP script-src must authorize the exact inline script SHA-256');
});

test('formatMessageText escapes regex metacharacters in mention IDs and preserves $ tokens in names', () => {
  const js = read('renderer/renderer.js');
  const slice = js.slice(js.indexOf('function escapeHtml('), js.indexOf('const GROUP_AVATAR_TONES'))
    + '\n' + js.slice(js.indexOf('function escapeRegExp('), js.indexOf('// ---- 页面切换'));
  const ctx = vm.createContext({});
  vm.runInContext(slice, ctx);

  const formatted = ctx.formatMessageText('Hi @123+456.789[a] and @user1', [
    { id: '123+456.789[a]@c.us', name: 'Alice $& $1' },
    { id: 'user1@lid', name: 'Bob <script>' },
  ]);
  assert.equal(formatted, 'Hi @Alice $&amp; $1 and @Bob &lt;script&gt;');
});

test('conversation-list delegates row clicks through the root container across re-renders', () => {
  const source = read('renderer/conversation-list.js');
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      attrs: {},
      className: '',
      parentElement: null,
      listeners: new Map(),
      classList: { toggle() {} },
      append(...items) { for (const item of items) if (item && typeof item === 'object') { item.parentElement = node; node.children.push(item); } },
      prepend(item) { if (item && typeof item === 'object') { item.parentElement = node; node.children.unshift(item); } },
      replaceChildren(frag) {
        node.children = frag.children || [];
        for (const item of node.children) if (item && typeof item === 'object') item.parentElement = node;
      },
      setAttribute(k, v) { node.attrs[k] = v; },
      addEventListener(type, fn) { node.listeners.set(type, fn); },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === node) return true; cur = cur.parentElement; }
        return false;
      },
      closest(selector) {
        let cur = node;
        while (cur) {
          if (selector === 'button.chat-row' && cur.tagName === 'BUTTON' && cur.className === 'chat-row') return cur;
          if (selector === 'li[data-chat-id]' && cur.tagName === 'LI' && cur.dataset.chatId) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector() { return null; },
    };
    return node;
  };
  const rootEl = makeNode('div');
  const ctx = vm.createContext({
    escapeHtml: (s) => String(s),
    chatTime: () => '12:00',
    mediaPlaceholder: () => '[媒体]',
    senderLabel: () => '我',
    setAvatar() {},
    nativeUnread: () => 0,
    document: {
      createDocumentFragment: () => makeNode('fragment'),
      createElement: (tag) => makeNode(tag),
    },
  });
  vm.runInContext(source, ctx);

  const opened = [];
  ctx.renderConversationGroups(rootEl, [{ id: 'c1@c.us', name: 'Chat 1' }], {
    provider: 'whatsapp',
    activeId: null,
    query: '',
    expansion: new Map(),
    open: (row) => opened.push(['first', row.id]),
  });
  ctx.renderConversationGroups(rootEl, [{ id: 'c2@c.us', name: 'Chat 2' }], {
    provider: 'whatsapp',
    activeId: null,
    query: '',
    expansion: new Map(),
    open: (row) => opened.push(['second', row.id]),
  });

  const secondButton = rootEl.children[1].children[1].children[0].children[0];
  assert.equal(secondButton.onclick, undefined, 'per-row onclick closure must not be attached');
  rootEl.listeners.get('click')({ target: secondButton });
  const fixtures = [{ id: 'group@chatroom', lastMessageTime: 10, unreadCount: 1 }, { id: 'gh_channel', lastMessageTime: 20, unreadCount: 1 }, { id: 'contact', lastMessageTime: 30 }];
  const options = { provider: 'wechat', expansion: new Map(), unreadFor: (row) => row.unreadCount, open() {} };
  ctx.renderConversationGroups(rootEl, fixtures, options);
  assert.equal(rootEl.children[0].className, 'conversation-group conversation-unread-group');
  assert.deepEqual(rootEl.children[0].children[1].children.map((entry) => entry.dataset.chatId), ['gh_channel', 'group@chatroom']);
  assert.deepEqual(rootEl.children.slice(1).flatMap((section) => section.children[1].children.map((entry) => entry.dataset.chatId)), ['contact']);
  ctx.renderConversationGroups(rootEl, fixtures, { ...options, mode: 'flat' });
  assert.equal(rootEl.children.length, 1);
  assert.deepEqual(rootEl.children[0].children.map((entry) => entry.dataset.chatId), ['contact', 'gh_channel', 'group@chatroom']);
  assert.deepEqual(opened, [['second', 'c2@c.us']]);
});

test('main.js saveConfig writes atomically, logLine writes asynchronously with rotation, and createWindow installs navigation guards', async () => {
  const main = read('main.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-hardening-'));
  try {
    const configPath = path.join(tmpDir, 'config.json');
    const logPath = path.join(tmpDir, 'app.log');
    const slice = main.slice(main.indexOf('const LOG_MAX_BYTES ='), main.indexOf('function loadConfig()'))
      + '\n' + main.slice(main.indexOf('function saveConfig('), main.indexOf('function apiHostCandidates('));
    const ctx = vm.createContext({
      fs,
      process,
      console: { log() {}, error() {} },
      timestamp: () => '2026-12-02 18:00:00',
      logBuffer: { append: () => true },
      publishLogs() {},
      logPath,
      configPath,
      config: { token: 'abc', autoLaunch: false },
    });
    const exported = vm.runInContext(`${slice}\n;({ saveConfig, logLine, getQueue: () => logWriteQueue })`, ctx);
    exported.saveConfig(true);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { token: 'abc', autoLaunch: false });
    assert.equal(fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')).length, 0);

    fs.writeFileSync(logPath, 'x'.repeat(5 * 1024 * 1024));
    exported.logLine('rotated-entry');
    await exported.getQueue();
    assert.ok(fs.existsSync(`${logPath}.1`), 'oversized log must rotate to .1');
    assert.match(fs.readFileSync(logPath, 'utf8'), /rotated-entry/);

    let openHandler, navHandler;
    const windowCode = main.slice(main.indexOf('function createWindow()'), main.indexOf('function getTrayIcon()'));
    const winCtx = vm.createContext({
      BrowserWindow: class {
        constructor() {
          this.webContents = {
            setWindowOpenHandler(fn) { openHandler = fn; },
            on(ev, fn) { if (ev === 'will-navigate') navHandler = fn; },
          };
        }
        loadFile() {}
        on() {}
      },
      nativeTheme: { shouldUseDarkColors: false },
      __dirname: root,
      path,
      pathToFileURL: require('node:url').pathToFileURL,
      mainWindow: null,
      isQuitting: false,
      process,
    });
    vm.runInContext(windowCode + '\ncreateWindow();', winCtx);
    assert.equal(openHandler({ url: 'https://example.com' })?.action, 'deny');
    let prevented = false;
    navHandler({ preventDefault() { prevented = true; } }, 'https://evil.example/');
    assert.equal(prevented, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updateLogText skips hidden log DOM writes until logs page becomes active', () => {
  const source = read('renderer/renderer.js');
  const logView = { scrollTop: 0, scrollHeight: 40, textContent: 'initial' };
  const ids = { logShowDetails: { checked: false }, connectionLogPreview: { replaceChildren() {} } };
  const ctx = vm.createContext({
    $: (id) => ids[id],
    currentPage: 'chats',
    logAutoScroll: true,
    logView,
    logRevision: -1,
    logLines: [],
    detailedLogLines: [],
    document: { createElement: () => ({}) },
  });
  vm.runInContext(source.slice(source.indexOf('function updateLogText()'), source.indexOf('// ---- 事件绑定')), ctx);
  ctx.renderLogs({ revision: 1, lines: ['[wa] connected'], detailedLines: ['[wa] connected'] });
  assert.equal(logView.textContent, 'initial');
  ctx.currentPage = 'logs';
  ctx.updateLogText();
  assert.equal(logView.textContent, '[wa] connected');
});

test('BrowserWindow enables sandbox=true and preload.js has zero relative src requires', () => {
  const preload = read('preload.js');
  assert.doesNotMatch(preload, /require\(['"]\.\/src\//, 'sandboxed preload must not require ./src modules');
  const main = read('main.js');
  const windowCode = main.slice(main.indexOf('function createWindow()'), main.indexOf('function getTrayIcon()'));
  let capturedPrefs;
  const winCtx = vm.createContext({
    BrowserWindow: class {
      constructor(opts) { capturedPrefs = opts.webPreferences; }
      loadFile() {}
      on() {}
    },
    nativeTheme: { shouldUseDarkColors: false },
    __dirname: root,
    path,
    pathToFileURL: require('node:url').pathToFileURL,
    mainWindow: null,
    isQuitting: false,
    process,
  });
  vm.runInContext(windowCode + '\ncreateWindow();', winCtx);
  assert.equal(capturedPrefs.contextIsolation, true);
  assert.equal(capturedPrefs.nodeIntegration, false);
  assert.equal(capturedPrefs.sandbox, true);
});

test('renderer/shared-tools.js works in browser globals and stays identical to Node adapters', () => {
  const browserWindow = {};
  vm.runInNewContext(read('renderer/shared-tools.js'), {
    window: browserWindow,
    TextEncoder,
    URLSearchParams,
  });
  const nodeCatalog = require('../src/api/api-catalog');
  const nodeWorkspace = require('../src/shared/workspace-tools');
  assert.equal(JSON.stringify(browserWindow.chatshubShared.catalog), JSON.stringify(nodeCatalog.catalog));
  assert.equal(
    browserWindow.chatshubShared.archiveFileStem('  bad:/name*?.txt  '),
    nodeWorkspace.archiveFileStem('  bad:/name*?.txt  ')
  );
  assert.equal(
    browserWindow.chatshubShared.buildCatalogRequest({ id: 'health' }).path,
    nodeCatalog.buildCatalogRequest({ id: 'health' }).path
  );
});

test('searchLoadedWaMessages and jumpToLoadedWaMessage locate loaded rows without hiding DOM nodes', () => {
  const js = read('renderer/renderer.js');
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      className: '',
      hidden: false,
      parentElement: null,
      classList: {
        contains: (c) => el.className.split(/\s+/).filter(Boolean).includes(c),
        add: (...cls) => {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          el.className = [...set].join(' ');
        },
        remove: (...cls) => {
          const drop = new Set(cls);
          el.className = el.className.split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
        },
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') { item.parentElement = el; el.children.push(item); }
        }
      },
      appendChild(item) { el.append(item); return item; },
      insertBefore(node, ref) {
        node.parentElement = el;
        const idx = el.children.indexOf(ref);
        if (idx >= 0) el.children.splice(idx, 0, node);
        else el.children.push(node);
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
    };
    return el;
  };
  const stack = makeEl('div');
  const rowA = makeEl('article'); rowA.className = 'msg'; rowA.dataset.timestamp = '1700000000'; rowA.dataset.messageId = 'a';
  const rowB = makeEl('article'); rowB.className = 'msg'; rowB.dataset.timestamp = '1700000100'; rowB.dataset.messageId = 'b';
  for (const r of [rowA, rowB]) {
    r.scrolled = null;
    r.focused = false;
    r.scrollIntoView = (opts) => { r.scrolled = opts; };
    r.focus = () => { r.focused = true; };
  }
  stack.append(rowA, rowB);

  const messageList = { scrollTop: 100 };
  const messages = [
    { id: 'a', body: 'hello alice', senderName: 'Alice', timestamp: 1700000000 },
    { id: 'b', body: 'deploy report', senderName: 'Bob', timestamp: 1700000100 },
  ];
  let paused = 0, jumped = 0;

  const ctx = vm.createContext({
    $: (id) => ({ messageStack: stack, messageList }[id]),
    currentChat: { id: 'chat-1', name: 'Project' },
    currentChatName: 'Project',
    currentChatIsGroup: true,
    latestStatus: { me: { pushname: 'Me' } },
    currentMessages: messages,
    focusedMessageId: null,
    focusScrollPending: false,
    senderLabel: (m) => m.senderName || 'User',
    waMessageEdge: { pause() { paused++; } },
    updateThreadJumps() { jumped++; },
    mediaPlaceholder: () => '',
  });
  vm.runInContext(js.slice(js.indexOf('function messageSearchIndexText('), js.indexOf('function renderMessages(')), ctx);

  const hits = ctx.searchLoadedWaMessages({ q: 'deploy' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].message.id, 'b');
  assert.equal(ctx.jumpToLoadedWaMessage('b'), true);
  assert.ok(rowB.classList.contains('message-search-hit'));
  assert.equal(rowA.hidden, false);
  assert.equal(rowB.hidden, false);
  assert.equal(paused, 1);
  assert.equal(jumped, 1);
  assert.equal(rowB.scrolled.block, 'center');
  assert.equal(rowB.scrolled.behavior, 'instant');
  assert.equal(rowB.focused, true);

  assert.equal(ctx.jumpToLoadedWaMessage('a'), true);
  assert.equal(rowB.classList.contains('message-search-hit'), false);
  assert.ok(rowA.classList.contains('message-search-hit'));
  assert.equal(ctx.jumpToLoadedWaMessage('missing-term'), false);
});

test('createSqliteSession reuses worker across queries, recovers from SQL errors, and closes cleanly', async () => {
  const { createSqliteSession } = require('../src/shared/sqlite-worker');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-sqlite-session-'));
  try {
    const dbFile = path.join(tmpDir, 'test.sqlite');
    const session = createSqliteSession(dbFile);
    await session.execute('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT);');
    await session.execute("INSERT INTO items VALUES(1, 'alpha'), (2, 'beta');");
    const rows = await session.execute('SELECT id, name FROM items ORDER BY id;');
    assert.deepEqual(rows, [{ id: 1, name: 'alpha' }, { id: 2, name: 'beta' }]);
    await assert.rejects(() => session.execute('SELECT * FROM nonexistent_table;'));
    const afterError = await session.execute('SELECT count(*) AS n FROM items;');
    assert.deepEqual(afterError, [{ n: 2 }]);
    await session.close();
    await assert.rejects(() => session.execute('SELECT 1;'), /已关闭/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registerExportIpc handles tasks listing and validates export inputs cleanly', async () => {
  const { registerExportIpc } = require('../src/archive/export-ipc');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-export-ipc-'));
  try {
    const handlers = new Map();
    const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
    const controller = registerExportIpc({
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      dialog: {},
      shell: {},
      window: () => ({ webContents }),
      historyPath: path.join(tmpDir, 'export-tasks.json'),
      getSource: () => ({ service: null, readyAt: null, mode: 'web' }),
      getAccountId: () => null,
      stickers: null,
      logLine() {},
      push() {},
      onTaskCountChange() {},
    });
    assert.equal(controller.isBusy(), false);
    assert.equal(controller.isActive(), false);
    const listRes = await handlers.get('bridge:export-tasks')(event);
    assert.deepEqual(listRes, { ok: true, tasks: [] });
    const badRes = await handlers.get('bridge:export-thread')(event, { provider: 'invalid' });
    assert.equal(badRes.ok, false);
    assert.equal((await handlers.get('bridge:export-tasks')({ sender: webContents, senderFrame: {} })).ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
