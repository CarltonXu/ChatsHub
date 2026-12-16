'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  detectTranslationDirection,
  prepareTranslationEntries,
  decodeTranslationBatch,
  formatTranslationClipboard,
  createTranslationTaskStore,
  createTranslationService,
} = require('../src/summary/chat-translation');

test('detectTranslationDirection handles Chinese, mixed acronyms, English, and non-text cleanly', () => {
  assert.equal(detectTranslationDirection('明天上午我们确认 HyperBDR 与 OBS 对接方案'), 'zh-to-en');
  assert.equal(detectTranslationDirection('HyperBDR OBS EIP'), 'en-to-zh');
  assert.equal(detectTranslationDirection('Can we confirm the HKT deployment schedule tomorrow?'), 'en-to-zh');
  assert.equal(detectTranslationDirection('请看下这个 PPT 的第 2 页'), 'zh-to-en');
  assert.equal(detectTranslationDirection('123456 😀👍 ...'), null);
  assert.equal(detectTranslationDirection('   '), null);
});

test('prepareTranslationEntries deduplicates, skips non-text, keeps chronological order, and chunks batches', () => {
  const raw = [
    { id: 'm3', senderName: 'Alice', timestamp: 300, type: 'chat', body: 'Thanks for the quick update!' },
    { id: 'm1', senderName: 'Bob', timestamp: 100, type: 'chat', body: '我们先把这个需求拆解下' },
    { id: 'm1', senderName: 'Bob', timestamp: 100, type: 'chat', body: '我们先把这个需求拆解下' },
    { id: 'm2', senderName: 'Bob', timestamp: 200, type: 'image', body: '' },
    { id: 'm4', senderName: 'Sys', timestamp: 350, type: 'revoked', body: '撤回了一条消息' },
  ];
  const prepared = prepareTranslationEntries(raw);
  assert.equal(prepared.items.length, 2);
  assert.deepEqual(prepared.items.map((i) => i.id), ['m1', 'm3']);
  assert.deepEqual(prepared.items.map((i) => i.direction), ['zh-to-en', 'en-to-zh']);
  assert.equal(prepared.skipped.length, 2);
  assert.equal(prepared.chunks.length, 1);

  const many = Array.from({ length: 26 }, (_, idx) => ({
    id: `msg-${idx}`,
    senderName: 'User',
    timestamp: 100 + idx,
    type: 'chat',
    body: idx % 2 === 0 ? `第 ${idx} 条中文测试消息` : `English test message ${idx}`,
  }));
  const chunked = prepareTranslationEntries(many);
  assert.equal(chunked.items.length, 26);
  assert.ok(chunked.chunks.length >= 3);
});

test('decodeTranslationBatch verifies refs and accepts fenced JSON payloads', () => {
  const expected = [{ ref: 1 }, { ref: 2 }];
  const fenced = '```json\n{"translations":[{"ref":1,"translated":"Confirmed the schedule."},{"ref":2,"translated":"明天安排对齐会议。"},{"ref":999,"translated":"Ignore unknown ref"}]}\n```';
  const map = decodeTranslationBatch(fenced, expected);
  assert.equal(map.size, 2);
  assert.equal(map.get(1), 'Confirmed the schedule.');
  assert.equal(map.get(2), '明天安排对齐会议。');
  assert.throws(() => decodeTranslationBatch('not-json-at-all', expected), /JSON/);
});

test('createTranslationService streams batch updates, supports backup failover, persists history, and recovers crashes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-translate-'));
  const historyPath = path.join(dir, 'translation-tasks.json');
  const events = [];
  let copiedText = '';

  const primary = { id: 'p1', name: 'PrimaryGPT', type: 'openai', protocol: 'openai/chat_completions', base: 'https://primary.test', model: 'gpt-4.1-mini', tested: true };
  const backup = { id: 'b1', name: 'BackupQwen', type: 'compatible', protocol: 'openai/chat_completions', base: 'https://backup.test/v1', model: 'qwen-plus', tested: true };
  const store = {
    resolveScene: () => ({ primary, backup, policy: { autoFailover: true, lowReasoning: true } }),
    credentials: (rec) => (rec.id === 'p1' ? 'k-primary' : 'k-backup'),
  };

  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputRows = JSON.parse(body.messages.at(-1).content);
    if (String(url).startsWith('https://primary.test')) {
      return { ok: false, status: 503, headers: new Headers(), body: (async function* () { yield Buffer.from('{}'); })() };
    }
    const translations = inputRows.map((row) => ({
      ref: row.ref,
      translated: row.direction === 'zh-to-en' ? 'Can we align tomorrow?' : '已收到，明天同步结果。',
    }));
    const payload = JSON.stringify({ translations });
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\ndata: [DONE]\n\n`;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: (async function* () { yield Buffer.from(sse); })(),
      json: async () => ({ choices: [{ message: { content: payload } }] }),
    };
  };

  const service = createTranslationService({
    store,
    historyPath,
    currentSource: () => ({ service: {}, readyAt: 1001 }),
    clipboardWriter: (txt) => { copiedText = txt; },
    notify: (ev) => events.push(ev),
    fetcher,
  });

  const result = await service.translateRun({
    provider: 'wechat',
    chatId: 'chat-hkt',
    chatName: 'HKT 项目群',
    isGroup: true,
    readyAt: 1001,
    scopeType: 'selected',
    messages: [
      { id: 'm1', senderName: 'Eric', fromMe: false, timestamp: 1700000100, type: 'chat', body: '明天可以对齐方案吗？' },
      { id: 'm2', senderName: 'CarltonXu', fromMe: true, timestamp: 1700000200, type: 'chat', body: 'Got it, will share updates tomorrow.' },
      { id: 'm3', senderName: 'Eric', fromMe: false, timestamp: 1700000250, type: 'image', body: '' },
    ],
  });

  assert.equal(result.status, 'done');
  assert.equal(result.results.length, 2);
  assert.equal(result.stats.zhToEn, 1);
  assert.equal(result.stats.enToZh, 1);
  assert.equal(result.stats.skipped, 1);
  assert.match(result.modelName, /BackupQwen/);

  assert.deepEqual(events.map((e) => e.type), ['start', 'batch', 'done']);
  assert.equal(events[0].messageIds.length, 2);
  assert.equal(events[1].results[0].translatedText, 'Can we align tomorrow?');
  assert.equal(events[1].results[1].translatedText, '已收到，明天同步结果。');

  const persisted = service.listTaskRecords();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].taskKind, 'chat_translation');
  assert.equal(persisted[0].items.length, 2);

  const savedTranslations = service.listChatTranslations({ provider: 'wechat', chatId: 'chat-hkt' });
  assert.equal(savedTranslations.length, 2);
  assert.equal(savedTranslations[0].translatedText, 'Can we align tomorrow?');

  // Context drawer saved-record translation works even when currentSource is offline/null.
  const offlineContextService = createTranslationService({
    store,
    historyPath,
    currentSource: () => null,
    fetcher,
  });
  const ctxRes = await offlineContextService.translateRun({
    provider: 'wechat',
    chatId: 'chat-2@chatroom',
    chatName: '已存档上下文',
    fromContextDrawer: true,
    scopeType: 'single',
    messages: [{ id: 'ctx-1', senderName: 'Bob', fromMe: false, timestamp: 1700000300, type: 'chat', body: 'Can we align tomorrow?' }],
  });
  assert.equal(ctxRes.status, 'done');
  assert.equal(offlineContextService.listChatTranslations({ provider: 'wechat', chatId: 'chat-2@chatroom' }).length, 1);

  // Verify bilingual clipboard export helper.
  const bilingualText = formatTranslationClipboard(persisted[0], true);
  assert.match(bilingualText, /# HKT 项目群 · 中英互译记录/);
  assert.match(bilingualText, /原文：明天可以对齐方案吗？/);
  assert.match(bilingualText, /译文：Can we align tomorrow\?/);
  void copiedText;

  // Simulate restart recovery when a stale running record is on disk.
  const rawStore = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
  rawStore.records.push({ id: 'stale-running', status: 'running', updatedAt: Date.now() - 5000, chat: { id: 'c2', name: '旧会话' } });
  fs.writeFileSync(historyPath, JSON.stringify(rawStore), 'utf8');
  const recoveredStore = createTranslationTaskStore(historyPath);
  const stale = recoveredStore.get('stale-running');
  assert.equal(stale.status, 'failed');
  assert.match(stale.error, /应用重启/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('thread-tools-ui renders shimmer skeleton loading and transitions into inline bilingual bubbles', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/thread-tools-ui'), 'utf8');

  function makeNode(tag, cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
      hidden: false,
      disabled: false,
      textContent: '',
      children: [],
      dataset: {},
      style: {},
      parentElement: null,
      setAttribute() {},
      removeAttribute() {},
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          it.parentElement = node;
          this.children.push(it);
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
        contains: (n) => classes.has(n),
      },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const name = sel.slice(1);
          const find = (root) => {
            for (const c of root.children) {
              if (c.classList?.contains(name)) return c;
              const hit = find(c);
              if (hit) return hit;
            }
            return null;
          };
          return find(node);
        }
        return null;
      },
      querySelectorAll() { return []; },
      closest(sel) {
        if (sel === 'article.msg[data-message-id]') {
          let cur = node;
          while (cur) {
            if (cur.tagName === 'ARTICLE' && cur.dataset?.messageId) return cur;
            cur = cur.parentElement;
          }
        }
        return null;
      },
    };
    return node;
  }

  const byId = new Map();
  for (const id of [
    'page-chats', 'threadSelectBar', 'threadSelectCount', 'threadSelectAll',
    'threadSelectCopy', 'threadSelectTranslate', 'threadSelectAsk', 'threadSelectExport', 'threadSelectCancel',
    'threadTranslateBar', 'threadTranslateText', 'threadTranslateStop',
    'threadTranslateCopyAll', 'threadTranslateCollapseAll', 'threadTranslateClose',
  ]) {
    const el = makeNode('div');
    el.id = id;
    if (id === 'page-chats') el.classList.add('active');
    byId.set(id, el);
  }

  const stream = makeNode('div');
  const article = makeNode('article', 'msg');
  article.dataset.messageId = 'wx-1';
  const bubble = makeNode('div', 'message-bubble');
  const body = makeNode('div', 'body');
  body.textContent = 'Can you review the backup plan today?';
  bubble.append(body);
  article.append(bubble);
  stream.append(article);

  let progressCb = null;
  let capturedInput = null;
  const msgObj = { id: 'wx-1', senderName: 'Eric', fromMe: false, timestamp: 1700000100, type: 'chat', body: 'Can you review the backup plan today?' };
  const windowObj = {
    bridge: {
      onTranslateProgress: (cb) => { progressCb = cb; },
      translateMessages: async (input) => {
        capturedInput = input;
        progressCb?.({
          type: 'start',
          taskId: input.operationId,
          provider: input.provider,
          chatId: input.chatId,
          messageIds: ['wx-1'],
          modelName: 'DeepSeek',
          completed: 0,
          total: 1,
        });
        assert.ok(bubble.querySelector('.msg-translation-card')?.classList.contains('is-loading'));
        assert.equal(byId.get('threadTranslateBar').hidden, false);
        assert.match(byId.get('threadTranslateText').textContent, /0 \/ 1/);

        const translatedItem = {
          id: 'wx-1',
          sender: 'Eric',
          sourceText: msgObj.body,
          translatedText: '今天可以审阅一下备份方案吗？',
          direction: 'en-to-zh',
          modelName: 'DeepSeek',
        };
        progressCb?.({
          type: 'batch',
          taskId: input.operationId,
          provider: input.provider,
          chatId: input.chatId,
          completed: 1,
          total: 1,
          modelName: 'DeepSeek',
          results: [translatedItem],
          task: { items: [translatedItem], stats: { translated: 1, zhToEn: 0, enToZh: 1 } },
        });
        progressCb?.({
          type: 'done',
          taskId: input.operationId,
          provider: input.provider,
          chatId: input.chatId,
          status: 'done',
          stats: { translated: 1, zhToEn: 0, enToZh: 1 },
          task: { items: [translatedItem], stats: { translated: 1, zhToEn: 0, enToZh: 1 } },
        });
        return { ok: true, taskId: input.operationId, status: 'done', results: [translatedItem], stats: { translated: 1, zhToEn: 0, enToZh: 1 } };
      },
      copyText: async () => {},
    },
    notifyApp: () => {},
  };

  const docBody = makeNode('body');
  const documentObj = {
    body: docBody,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeNode(tag),
    addEventListener: () => {},
  };

  vm.runInNewContext(source, {
    window: windowObj,
    document: documentObj,
    globalThis: { window: windowObj },
    requestAnimationFrame: (fn) => fn(),
    crypto: { randomUUID: () => 'op-translate-1' },
  });

  const ctxBubble = makeNode('div', 'message-bubble');
  const ctxArticle = makeNode('article', 'msg');
  ctxArticle.dataset.messageId = 'wx-1';
  ctxArticle.append(ctxBubble);
  let drawerSyncCount = 0;
  windowObj.ChatsHubThreadTools.registerTranslationView({
    isActiveView: () => true,
    syncTranslations: () => {
      drawerSyncCount++;
      windowObj.ChatsHubThreadTools.syncTranslationNode(ctxArticle, msgObj, { provider: 'wechat', chatId: 'chat-1' });
    },
  });

  const controller = windowObj.ChatsHubThreadTools.createSelectionController({
    getStream: () => stream,
    getRowMessage: (n) => (n.dataset.messageId === 'wx-1' ? msgObj : null),
    getChatContext: () => ({ provider: 'wechat', chatId: 'chat-1', chatName: 'HKT', isGroup: true, readyAt: 99 }),
    isActiveView: () => true,
  });

  controller.sync();
  controller.setEnabled(true, msgObj);
  assert.equal(byId.get('threadSelectTranslate').disabled, false);

  await byId.get('threadSelectTranslate').onclick();
  assert.equal(capturedInput.scopeType, 'selected');
  assert.equal(byId.get('threadSelectBar').hidden, true);
  assert.equal(byId.get('threadTranslateBar').hidden, false);
  assert.match(byId.get('threadTranslateText').textContent, /互译完成：共 1 条/);

  const card = bubble.querySelector('.msg-translation-card');
  assert.ok(card && !card.classList.contains('is-loading'));
  assert.equal(card.querySelector('.msg-translation-dir').textContent, 'En → 中');
  assert.equal(card.querySelector('.msg-translation-body').textContent, '今天可以审阅一下备份方案吗？');

  // Context drawer view automatically synced and displays identical bilingual bubble.
  assert.ok(drawerSyncCount >= 1);
  const drawerCard = ctxBubble.querySelector('.msg-translation-card');
  assert.ok(drawerCard && !drawerCard.classList.contains('is-loading'));
  assert.equal(drawerCard.querySelector('.msg-translation-body').textContent, '今天可以审阅一下备份方案吗？');
});
