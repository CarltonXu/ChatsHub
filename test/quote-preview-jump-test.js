'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const { createWechatSource } = require('../src/wechat/wechat-source');
const { createDesktopSource } = require('../src/whatsapp/desktop-source');
const { openWebCache } = require('../src/whatsapp/web-cache');
const { SQLITE_BIN } = require('../src/shared/sqlite-bin');
const { renderQuoteBlock, closeQuoteContextMenu } = require('../renderer/quote-ui');

function makeDomEnv() {
  const listeners = new Map();
  const makeNode = (tag) => {
    const cls = new Set();
    const attrs = new Map();
    const nodeListeners = new Map();
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      children: [],
      dataset: {},
      style: {},
      hidden: false,
      disabled: false,
      tabIndex: 0,
      isConnected: true,
      _text: '',
      classList: {
        add: (...names) => names.forEach((n) => n && cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        contains: (n) => cls.has(n),
      },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((n) => cls.add(n)); },
      get textContent() {
        if (this.children.length) return this.children.map((c) => c.textContent).join('');
        return this._text;
      },
      set textContent(v) { this.children = []; this._text = String(v ?? ''); },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append: (...items) => items.forEach((item) => { if (item) el.children.push(item); }),
      appendChild: (item) => { if (item) el.children.push(item); return item; },
      replaceChildren: (...items) => { el.children = items.filter(Boolean); },
      addEventListener: (ev, fn) => {
        if (!nodeListeners.has(ev)) nodeListeners.set(ev, []);
        nodeListeners.get(ev).push(fn);
      },
      dispatchEvent: (ev) => {
        for (const fn of nodeListeners.get(ev.type) || []) fn(ev);
      },
      click: () => {
        const ev = { type: 'click', stopPropagation: () => {}, preventDefault: () => {} };
        if (typeof el.onclick === 'function') el.onclick(ev);
        for (const fn of nodeListeners.get('click') || []) fn(ev);
      },
      contains: (other) => other === el || el.children.some((c) => c.contains?.(other)),
      getBoundingClientRect: () => ({ width: 180, height: 112, left: 0, top: 0 }),
      querySelectorAll: (sel) => {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel.startsWith('.') ? c.classList?.contains(sel.slice(1)) : c.tagName === sel.toUpperCase()) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      focus: () => {},
    };
    return el;
  };
  const body = makeNode('body');
  const byId = new Map();
  const origAppend = body.appendChild;
  body.appendChild = (node) => {
    if (node.id) byId.set(node.id, node);
    return origAppend(node);
  };
  globalThis.document = {
    body,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: () => {},
  };
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { body, cleanup: () => { closeQuoteContextMenu(); delete globalThis.document; delete globalThis.window; } };
}

test('WeChat source resolves quoted image/video/file targets in page and across history pages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-wx-quote-'));
  try {
    const db = path.join(dir, 'db_storage', 'session', 'session.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, '');
    const key = '0'.repeat(64);
    const oldRows = [
      { local_id: 1, server_id: '91001', create_time: 100, local_type: 3, sender_username: 'wxid_alice', message_content: '<msg><img md5="11111111111111111111111111111111"/></msg>' },
      { local_id: 2, server_id: '91002', create_time: 105, local_type: 43, sender_username: 'wxid_bob', message_content: '<msg><videomsg md5="22222222222222222222222222222222" playlength="12"/></msg>' },
    ];
    const recentRows = [
      { local_id: 3, server_id: '91003', create_time: 200, local_type: 49, sender_username: 'wxid_alice', message_content: '<appmsg><type>57</type><title>看看原图</title><refermsg><type>3</type><svrid>91001</svrid><displayname>Alice</displayname></refermsg></appmsg>' },
      { local_id: 4, server_id: '91004', create_time: 205, local_type: 49, sender_username: 'wxid_bob', message_content: '<appmsg><type>57</type><title>回复这段视频</title><refermsg><type>43</type><svrid>91002</svrid><displayname>Bob</displayname></refermsg></appmsg>' },
      { local_id: 5, server_id: '91005', create_time: 206, local_type: 1, sender_username: 'wxid_alice', message_content: '同页原文消息' },
      { local_id: 6, server_id: '91006', create_time: 207, local_type: 49, sender_username: 'wxid_bob', message_content: '<appmsg><type>57</type><title>收到</title><refermsg><type>1</type><svrid>91005</svrid><displayname>Alice</displayname><content>同页原文消息</content></refermsg></appmsg>' },
    ];
    const source = await createWechatSource({
      directory: dir,
      direct: true,
      key,
      reader: async (_r, _db, _key, action, _id, limit, _offset, _acct, extra) => {
        if (action === 'sessions') return [{ username: 'group@chatroom' }];
        if (action === 'group-names') return { wxid_alice: 'Alice', wxid_bob: 'Bob' };
        if (action === 'names') return { wxid_alice: 'Alice', wxid_bob: 'Bob' };
        if (action === 'messages') return [...recentRows].reverse();
        if (action === 'messages-range') {
          const [, untilStr] = String(extra || '0:0').split(':');
          const until = Number(untilStr) || 0;
          const pool = until && until <= 201 ? oldRows : [...oldRows, ...recentRows];
          return [...pool].filter((r) => !until || r.create_time <= until).sort((a, b) => b.create_time - a.create_time).slice(0, limit);
        }
        return [];
      },
    });
    try {
      const page = await source.messages('group@chatroom', 20, 0, { includeAvatars: false });
      assert.equal(page.ok, true);
      const replySamePage = page.messages.find((m) => m.body === '收到');
      assert.equal(replySamePage.quote.type, 'text');
      assert.equal(replySamePage.quote.targetId, page.messages.find((m) => m.body === '同页原文消息').id);
      assert.equal(replySamePage.quote.targetTimestamp, 206);

      const replyImg = page.messages.find((m) => m.body === '看看原图');
      assert.equal(replyImg.quote.type, 'image');
      assert.equal(replyImg.quote.targetServerId, '91001');
      assert.equal(replyImg.quote.targetId, undefined);

      const resolvedImg = await source.resolveQuote('group@chatroom', replyImg.quote.targetServerId, replyImg.quote.maxTimestamp);
      assert.equal(resolvedImg.found, true);
      assert.equal(resolvedImg.type, 'image');
      assert.equal(resolvedImg.targetId, undefined);
      assert.ok(/^[a-f0-9]{32}$/.test(resolvedImg.id));
      assert.equal(resolvedImg.timestamp, 100);

      const replyVideo = page.messages.find((m) => m.body === '回复这段视频');
      const resolvedVideo = await source.resolveQuote('group@chatroom', replyVideo.quote.targetServerId, replyVideo.quote.maxTimestamp);
      assert.equal(resolvedVideo.found, true);
      assert.equal(resolvedVideo.type, 'video');
      assert.equal(resolvedVideo.timestamp, 105);
    } finally {
      await source.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WhatsApp Desktop source resolves ZPARENTMESSAGE quotes for text, image, video and document', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-wa-desk-quote-'));
  try {
    const db = path.join(dir, 'ChatStorage.sqlite');
    const thumbImg = path.join(dir, 'Media', 'photo.jpg');
    const videoPoster = path.join(dir, 'Media', 'video.thumb.jpg');
    const videoFile = path.join(dir, 'Media', 'video.mp4');
    fs.mkdirSync(path.dirname(thumbImg), { recursive: true });
    fs.writeFileSync(thumbImg, Buffer.from('jpg'));
    fs.writeFileSync(videoPoster, Buffer.from('thumb'));
    fs.writeFileSync(videoFile, Buffer.from('mp4'));

    execFileSync(SQLITE_BIN, [db, `
      CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMEMBERJID TEXT, ZCONTACTNAME TEXT);
      CREATE TABLE ZWAGROUPINFO (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZPICTUREPATH TEXT);
      CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZTHUMBNAILLOCALPATH TEXT, ZTITLE TEXT);
      CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE REAL, ZPUSHNAME TEXT, ZTEXT TEXT, ZISFROMME INTEGER, ZFROMJID TEXT, ZGROUPMEMBER INTEGER, ZMESSAGETYPE INTEGER, ZPARENTMESSAGE INTEGER);
      INSERT INTO ZWACHATSESSION VALUES (1, 'team@g.us', '研发群');
      INSERT INTO ZWAGROUPMEMBER VALUES (10, 1, '8613800001111@s.whatsapp.net', '张工');
      INSERT INTO ZWAMESSAGE VALUES (1, 1, 100, '张工', '原图说明', 0, '8613800001111@s.whatsapp.net', 10, 1, NULL);
      INSERT INTO ZWAMEDIAITEM VALUES (1, 1, 'Media/photo.jpg', 'Media/photo.jpg', NULL);
      INSERT INTO ZWAMESSAGE VALUES (2, 1, 101, '张工', '演示视频', 0, '8613800001111@s.whatsapp.net', 10, 2, NULL);
      INSERT INTO ZWAMEDIAITEM VALUES (2, 2, 'Media/video.mp4', 'Media/video.thumb.jpg', NULL);
      INSERT INTO ZWAMESSAGE VALUES (3, 1, 102, '张工', '', 0, '8613800001111@s.whatsapp.net', 10, 8, NULL);
      INSERT INTO ZWAMEDIAITEM VALUES (3, 3, 'Media/plan.pdf', NULL, '发布计划.pdf');
      INSERT INTO ZWAMESSAGE VALUES (4, 1, 200, 'Me', '回复图片', 1, NULL, NULL, 0, 1);
      INSERT INTO ZWAMESSAGE VALUES (5, 1, 201, 'Me', '回复视频', 1, NULL, NULL, 0, 2);
      INSERT INTO ZWAMESSAGE VALUES (6, 1, 202, 'Me', '回复文件', 1, NULL, NULL, 0, 3);
    `]);

    const src = createDesktopSource(db);
    await src.probe();
    const res = await src.getMessages('team@g.us', 20);
    assert.equal(res.ok, true);
    const byId = new Map(res.messages.map((m) => [m.id, m]));

    assert.equal(byId.get('4').quote.type, 'image');
    assert.equal(byId.get('4').quote.targetId, '1');
    assert.equal(byId.get('4').quote.text, '原图说明');
    assert.match(byId.get('4').quote.mediaUrl, /^file:\/\/\/.+photo\.jpg$/);

    assert.equal(byId.get('5').quote.type, 'video');
    assert.equal(byId.get('5').quote.targetId, '2');
    assert.match(byId.get('5').quote.mediaUrl, /^file:\/\/\/.+video\.thumb\.jpg$/);

    assert.equal(byId.get('6').quote.type, 'document');
    assert.equal(byId.get('6').quote.targetId, '3');
    assert.equal(byId.get('6').quote.filename, '发布计划.pdf');

    const ctx = await src.messageContext('team@g.us', '2');
    assert.ok(ctx.some((m) => m.id === '2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Web cache preserves quotes and resolves stanza context lookups', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-wa-cache-quote-'));
  try {
    const cache = await openWebCache(dir, '8613800001111@c.us');
    await cache.writeMessages('chat@c.us', [
      { id: 'true_chat@c.us_STANZA1', body: '最早的一条图', type: 'image', timestamp: 100, time: '2026-01-01T00:01:40.000Z', senderName: '我', fromMe: true, hasMedia: true, mentions: [] },
      {
        id: 'false_chat@c.us_STANZA2',
        body: '回复图片消息',
        type: 'chat',
        timestamp: 200,
        time: '2026-01-01T00:03:20.000Z',
        senderName: '朋友',
        fromMe: false,
        hasMedia: false,
        mentions: [],
        quote: { sender: '我', text: '[图片]', type: 'image', stanzaId: 'STANZA1', hasMedia: true },
      },
    ]);
    const thread = await cache.thread('chat@c.us');
    assert.equal(thread[1].quote.stanzaId, 'STANZA1');
    const ctx = await cache.messageContext('chat@c.us', 'stanza:STANZA1');
    assert.equal(ctx[0].id, 'true_chat@c.us_STANZA1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Shared quote UI renders image/video/document/text previews, context menu, and triggers jump', async () => {
  const env = makeDomEnv();
  try {
    const jumps = [], previews = [], copies = [];
    const safeThumb = 'data:image/jpeg;base64,/9j/4AAQ';

    const imgBlock = renderQuoteBlock(
      { sender: 'Alice', text: '[图片]', type: 'image', targetId: 'msg-img-1', mediaUrl: safeThumb, hasMedia: true },
      { baseClass: 'wx-quote', onJump: (q) => jumps.push(q.targetId), onPreview: (q) => previews.push(q.targetId), onCopy: (t) => copies.push(t) }
    );
    assert.ok(imgBlock.querySelector('img'));
    assert.equal(imgBlock.querySelector('img').src, safeThumb);

    const videoBlock = renderQuoteBlock(
      { sender: 'Bob', text: '[视频]', type: 'video', targetId: 'msg-vid-1', mediaUrl: 'http://unsafe.example/x.jpg', durationMs: 12000, hasMedia: true },
      { baseClass: 'wa-quote', onJump: (q) => jumps.push(q.targetId), onPreview: (q) => previews.push(q.targetId) }
    );
    assert.equal(videoBlock.querySelector('img'), null);
    assert.ok(videoBlock.querySelector('.msg-quote-play'));

    const docBlock = renderQuoteBlock(
      { sender: 'Carol', text: '季度汇报.pdf', filename: '季度汇报.pdf', type: 'document', targetId: 'msg-doc-1' },
      { onJump: (q) => jumps.push(q.targetId), onCopy: (t) => copies.push(t) }
    );
    assert.equal(docBlock.querySelector('.msg-quote-file-badge').textContent, 'PDF');

    // Right-click opens context menu for ANY quote type and Find in Chat action invokes onJump while keeping SVG icon intact
    docBlock.dispatchEvent({ type: 'contextmenu', clientX: 50, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} });
    const menu = globalThis.document.getElementById('quoteContextMenu');
    assert.equal(menu.hidden, false);
    const items = menu.querySelectorAll('.quote-context-item');
    assert.deepEqual(items.map((i) => i.children[1].textContent), ['Find in Chat · 定位原消息', '复制引用内容']);
    assert.equal(items[0].children[0].children[0].tagName, 'SVG');
    items[0].click();
    assert.deepEqual(jumps, ['msg-doc-1']);

    // Left-click toggles the preview card on the right of the quote block (does NOT jump)
    docBlock.click();
    const hoverCard = globalThis.document.getElementById('quoteHoverPreview');
    assert.ok(hoverCard);
    assert.equal(hoverCard.hidden, false);
    assert.equal(hoverCard.style.left, '190px');
    assert.match(hoverCard.textContent, /Carol/);
    assert.match(hoverCard.textContent, /季度汇报\.pdf/);
    assert.deepEqual(jumps, ['msg-doc-1']);

    // Clicking again toggles preview closed cleanly
    docBlock.click();
    assert.equal(hoverCard.hidden, true);

    // Right-click on video quote includes preview & Find in Chat
    videoBlock.dispatchEvent({ type: 'contextmenu', clientX: 120, clientY: 80, preventDefault: () => {}, stopPropagation: () => {} });
    const vItems = menu.querySelectorAll('.quote-context-item');
    assert.deepEqual(vItems.map((i) => i.children[1].textContent), ['Find in Chat · 定位原消息', '预览引用视频']);
    vItems[1].click();
    assert.deepEqual(previews, ['msg-vid-1']);

    // Right-click Find in Chat on imgBlock jumps to original message
    imgBlock.dispatchEvent({ type: 'contextmenu', clientX: 50, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} });
    const iItems = menu.querySelectorAll('.quote-context-item');
    assert.equal(iItems[0].children[1].textContent, 'Find in Chat · 定位原消息');
    iItems[0].click();
    assert.deepEqual(jumps, ['msg-doc-1', 'msg-img-1']);
  } finally {
    env.cleanup();
  }
});

test('highlightLocatedRow flashes whole located row and auto-clears classes; detached quote and bare-media styles are wired', (t) => {
  const timers = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    const entry = { fn, ms, cleared: false, unref() {} };
    timers.push(entry);
    return entry;
  };
  globalThis.clearTimeout = (entry) => {
    if (entry && typeof entry === 'object') entry.cleared = true;
  };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const { highlightLocatedRow } = require('../renderer/thread-tools-ui');
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      contains: (n) => set.has(n),
    };
  };
  const dayEl = { classList: makeClassList(['message-day']) };
  const rowEl = {
    classList: makeClassList(['msg', 'me', 'wx-search-jump-target']),
    previousElementSibling: dayEl,
    offsetWidth: 400,
  };
  const container = { querySelectorAll: () => [dayEl, rowEl] };

  highlightLocatedRow(container, rowEl, { dateJump: true, flash: true });
  assert.equal(rowEl.classList.contains('is-locate-flash'), true);
  assert.equal(rowEl.classList.contains('is-date-jump-target'), true);
  assert.equal(dayEl.classList.contains('is-date-jump-day'), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2700);

  timers[0].fn();
  assert.equal(rowEl.classList.contains('is-locate-flash'), false);
  assert.equal(rowEl.classList.contains('wx-search-jump-target'), false);
  assert.equal(rowEl.classList.contains('is-date-jump-target'), false);
  assert.equal(dayEl.classList.contains('is-date-jump-day'), false);

  const rootDir = path.resolve(__dirname, '..');
  const styles = fs.readFileSync(path.join(rootDir, 'renderer/styles.css'), 'utf8');
  const wechatUi = fs.readFileSync(path.join(rootDir, 'renderer/wechat-ui.js'), 'utf8');
  const waUi = fs.readFileSync(path.join(rootDir, 'renderer/renderer.js'), 'utf8');

  assert.match(styles, /@keyframes row-locate-pulse/);
  assert.match(styles, /\.msg:is\(\.is-locate-flash,\s*\.message-search-hit,\s*\.wx-search-jump-target,\s*\.is-date-jump-target\)::before/);
  assert.match(styles, /\.message-bubble\.is-bare-media[\s\S]*?align-self:\s*flex-start;/);
  assert.match(styles, /\.wx-bubble-media\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;\s*align-items:\s*flex-start;/);
  assert.match(styles, /\.wx-image-frame\.message-media-button:hover:not\(:disabled\)\s*\{[^}]*inline-size:\s*fit-content;[^}]*background:\s*transparent;/);
  assert.match(styles, /\.message-media-button:hover:not\(:disabled\)\s*\{[^}]*background:\s*transparent;/);
  assert.match(styles, /\.msg\.me\s+\.message-content\s*\{\s*align-items:\s*flex-end;/);
  assert.match(styles, /\.msg-quote\s*\{[^}]*max-width:\s*min\(100%,\s*320px\);[^}]*background:\s*transparent;/);
  assert.match(styles, /\.msg-quote-text\s*\{[^}]*-webkit-line-clamp:\s*2;/);
  assert.match(wechatUi, /quoteBlock = fillWechatBody\(body,\s*m,\s*c,\s*\{\s*detachQuote:\s*true\s*\}\)/);
  assert.match(wechatUi, /content\.append\(header,\s*bubble\);\s*if\s*\(quoteBlock\)\s*content\.append\(quoteBlock\);/);
  assert.match(waUi, /const contentEl = div\.querySelector\('\.message-content'\);[\s\S]*?contentEl\?\.append\?\.\(quoteEl\);/);
});
