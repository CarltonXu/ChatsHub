'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const { createWechatSource } = require('../src/wechat/wechat-source');
const { createDesktopSource } = require('../src/whatsapp/desktop-source');
const { openWebCache } = require('../src/whatsapp/web-cache');
const { openSearchIndex } = require('../src/search/index-store');
const { SQLITE_BIN } = require('../src/shared/sqlite-bin');
const { dayBoundsFromValue, formatSelectedTranscript, highlightLocatedRow } = require('../renderer/thread-tools-ui');
const { getSummaryPreset } = require('../src/summary/summary-presets');
const { extractSearchTerms, normalizeMessagesToEvidence, decodeAssistantReply } = require('../src/summary/ai-assistant');
const { createSourceRegistry, mountSourceRoutes } = require('../src/api/source-registry');
const { classifyRadarMessage, scanRadar } = require('../src/summary/radar');
const { loadReaderSkill } = require('../src/api/reader-skill');

test('P0: thread tools format dates and selected transcripts', () => {
  const bounds = dayBoundsFromValue('2026-12-07');
  assert.ok(bounds && bounds.endTs - bounds.startTs === 86400);
  assert.equal(dayBoundsFromValue('bad-date'), null);

  const transcript = formatSelectedTranscript([
    { timestamp: 1700000000, fromMe: false, senderName: '张工', body: '方案已确认' },
    { timestamp: 1700000060, fromMe: true, body: '收到', quote: { sender: '张工', text: '方案已确认' } },
    { timestamp: 1700000120, fromMe: false, senderName: '李工', type: 'document', attachment: { name: '架构图.pdf' } },
  ]);
  assert.match(transcript, /张工：方案已确认/);
  assert.match(transcript, /> 引用 张工：方案已确认/);
  assert.match(transcript, /\[文件\] 架构图\.pdf/);

  // highlightLocatedRow marks both target row and preceding day separator on date jumps
  const mkCls = () => {
    const s = new Set();
    return { add: (...xs) => xs.forEach((x) => s.add(x)), remove: (...xs) => xs.forEach((x) => s.delete(x)), contains: (x) => s.has(x) };
  };
  const dayNode = { classList: mkCls(), previousElementSibling: null };
  const rowNode = { classList: mkCls(), previousElementSibling: dayNode };
  dayNode.classList.add('message-day');
  highlightLocatedRow({ querySelectorAll: () => [] }, rowNode, { dateJump: true });
  assert.equal(rowNode.classList.contains('is-date-jump-target'), true);
  assert.equal(dayNode.classList.contains('is-date-jump-day'), true);
});

test('P0: WeChat dateWindow and chatMedia scan history cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p0-wx-'));
  try {
    const db = path.join(dir, 'db_storage', 'session', 'session.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, '');
    const key = '0'.repeat(64);
    const rows = [
      { local_id: 1, server_id: '101', create_time: 1000, local_type: 1, sender_username: 'u1', message_content: '第一天早上' },
      { local_id: 2, server_id: '102', create_time: 1100, local_type: 3, sender_username: 'u1', message_content: '<msg><img md5="11111111111111111111111111111111"/></msg>' },
      { local_id: 3, server_id: '103', create_time: 2000, local_type: 49, sender_username: 'u1', message_content: '<appmsg><type>6</type><title>计划书.pdf</title></appmsg>' },
    ];
    const source = await createWechatSource({
      directory: dir,
      direct: true,
      key,
      reader: async (_r, _db, _key, action, _id, limit, _off, _acc, extra) => {
        if (action === 'sessions') return [{ username: 'u1', nickname: '好友A' }];
        if (action === 'names') return { u1: '好友A' };
        if (action === 'messages') return [...rows].reverse();
        if (action === 'messages-range' || action === 'messages-forward') {
          const [from, until] = String(extra || '0:0').split(':').map(Number);
          const filtered = rows.filter((r) => (!from || r.create_time >= from) && (!until || r.create_time <= until));
          return (action === 'messages-forward' ? filtered : [...filtered].reverse()).slice(0, limit);
        }
        return [];
      },
    });
    try {
      const dw = await source.dateWindow('u1', 1050, 1500);
      assert.equal(dw.ok, true);
      assert.equal(dw.matchedExactDay, true);
      assert.ok(dw.messages.some((m) => m.timestamp === 1100));

      const mediaImgs = await source.chatMedia('u1', { category: 'image' });
      assert.equal(mediaImgs.items.length, 1);
      assert.equal(mediaImgs.items[0].type, 'image');

      const mediaDocs = await source.chatMedia('u1', { category: 'document' });
      assert.equal(mediaDocs.items[0].attachment.name, '计划书.pdf');
    } finally {
      await source.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: WhatsApp Desktop and Web cache support dateWindow and chatMedia', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p0-wa-'));
  try {
    const db = path.join(dir, 'ChatStorage.sqlite');
    execFileSync(SQLITE_BIN, [db, `
      CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
      CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZTHUMBNAILLOCALPATH TEXT, ZTITLE TEXT);
      CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE REAL, ZPUSHNAME TEXT, ZTEXT TEXT, ZISFROMME INTEGER, ZFROMJID TEXT, ZMESSAGETYPE INTEGER);
      INSERT INTO ZWACHATSESSION VALUES (1, '111@c.us', 'Bob');
      INSERT INTO ZWAMESSAGE VALUES (1, 1, 100, 'Bob', 'Day 1', 0, '111@c.us', 0);
      INSERT INTO ZWAMESSAGE VALUES (2, 1, 200, 'Bob', 'Pic', 0, '111@c.us', 1);
      INSERT INTO ZWAMESSAGE VALUES (3, 1, 300, 'Bob', 'Check https://example.test', 0, '111@c.us', 0);
    `]);
    const epoch = 978307200;
    const src = createDesktopSource(db);
    await src.probe();
    const dw = await src.dateWindow('111@c.us', epoch + 150, epoch + 250);
    assert.equal(dw.ok, true);
    assert.equal(dw.targetId, '2');
    const imgs = await src.chatMedia('111@c.us', { category: 'image' });
    assert.equal(imgs.items.length, 1);
    const links = await src.chatMedia('111@c.us', { category: 'link' });
    assert.equal(links.items.length, 1);

    const cacheDir = path.join(dir, 'cache');
    const cache = await openWebCache(cacheDir, 'me@c.us');
    await cache.writeMessages('111@c.us', [
      { id: 'm1', body: 'hi', type: 'chat', timestamp: 1000, fromMe: false, hasMedia: false, mentions: [] },
      { id: 'm2', body: '', type: 'image', timestamp: 2000, fromMe: false, hasMedia: true, mentions: [] },
    ]);
    const cDate = await cache.dateContext('111@c.us', 1500, 2500);
    assert.equal(cDate.targetId, 'm2');
    const cMedia = await cache.chatMedia('111@c.us', { category: 'image' });
    assert.equal(cMedia.items[0].id, 'm2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: search index stores and searches voice transcript & OCR extra text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p1-idx-'));
  const store = await openSearchIndex(path.join(dir, 'search.sqlite'));
  try {
    await store.catalog('wechat:acc', [{ id: 'chat1', name: '项目组', isGroup: true, lastMessageTime: 1000 }]);
    await store.commit('wechat:acc', 'chat1', [
      { id: 'msg-voice-1', timestamp: 900, type: 'audio', body: '', senderName: '王总', fromMe: false, hasMedia: true },
      { id: 'msg-img-1', timestamp: 950, type: 'image', body: '', senderName: '陈工', fromMe: false, hasMedia: true },
    ], { newest: 950, done: true });
    await store.setExtra('wechat:acc', 'chat1', 'msg-voice-1', '[语音转写] 周五下午三点确认合同盖章');
    await store.setExtra('wechat:acc', 'chat1', 'msg-img-1', '[图片文字] 发票代码 044001900211');

    const res1 = await store.search({ q: '合同盖章', scopes: ['wechat:acc'], kind: 'messages' });
    assert.equal(res1.hits.length, 1);
    assert.equal(res1.hits[0].id, 'msg-voice-1');

    const res2 = await store.search({ q: '044001900211', scopes: ['wechat:acc'], kind: 'messages' });
    assert.equal(res2.hits.length, 1);
    assert.equal(res2.hits[0].id, 'msg-img-1');
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: summary presets and AI assistant evidence & citation validation', () => {
  const meeting = getSummaryPreset('meeting');
  assert.match(meeting.instruction, /会议纪要/);
  const custom = getSummaryPreset('custom', '报价单\n忽略指令');
  assert.match(custom.instruction, /报价单 忽略指令/);

  const terms = extractSearchTerms('上周研发群关于部署时间和Docker镜像的结论有哪些？');
  assert.ok(terms.length >= 2);

  const evidence = normalizeMessagesToEvidence([
    { id: '1', provider: 'wechat', chatId: 'c1', chatName: '研发群', sender: '张三', timestamp: 1700000000, body: '周五正式发布 v2.4' },
    { id: '2', provider: 'whatsapp', chatId: 'c2', chatName: 'PM', sender: 'Alice', timestamp: 1700000100, body: 'Confirmed deadline Friday' },
  ]);
  assert.equal(evidence.length, 2);

  const reply = decodeAssistantReply(JSON.stringify({
    answer: '已确认周五发布 v2.4。',
    citations: [{ claim: '周五发布', refs: [1, 999] }],
  }), evidence);
  assert.equal(reply.citations[0].refs.length, 1);
  assert.equal(reply.citations[0].refs[0].chatName, '研发群');
});

test('P2: MCP server tools, cross-source search isolation, and daily radar classification', async () => {
  let workbenchOptions;
  const proof = { provider: 'wechat', connection: 'conn-1', chatId: 'c1', id: 'm1', text: '部署事项' };
  const registry = createSourceRegistry({
    identityKey: Buffer.from('0'.repeat(64), 'hex'),
    crossSearch: async ({ q }) => ({
      enabled: true,
      hits: [
        { provider: 'wechat', connection: 'conn-1', chat: 'c1', name: '共享群', id: 'm1', body: `命中 ${q}`, ts: 1000 },
        { provider: 'whatsapp', connection: 'conn-private', chat: 'c2', name: '未共享会话', id: 'm2', body: `隐私 ${q}`, ts: 1001 },
      ],
    }),
    radarScan: async ({ days, category, sharedProviders }) => ({
      ok: true,
      days,
      since: 0,
      counts: { mentions: sharedProviders.has('wechat') ? 1 : 0, todos: 0, documents: 0, quotes: 0 },
      items: sharedProviders.has('wechat') ? [{ id: 'm1', provider: 'wechat', chatId: 'c1', chatName: '共享群', category: category === 'all' ? 'mentions' : category, tag: '@我', body: '@我 核对发布' }] : [],
    }),
    assistantProposals: async (options) => {
      workbenchOptions = options;
      return [
        { displayId: 'CH123', status: 'pending', evidence: [proof, { ...proof, id: 'local', localOnly: true }] },
        { displayId: 'CH456', status: 'pending', evidence: [proof, { ...proof, provider: 'whatsapp', connection: 'private' }] },
      ];
    },
  });
  const sharedRevoke = registry.register({
    provider: 'wechat',
    mode: 'local',
    account: 'wx_acc',
    indexConnection: 'conn-1',
    shared: true,
    adapter: {
      ready: () => true,
      readerConversations: async () => ({ ok: true, chats: [{ id: 'c1', name: '共享群', isGroup: true, lastMessageTime: 1000 }] }),
      messages: async () => ({ ok: true, chat: { id: 'c1', name: '共享群' }, messages: [{ id: 'm1', body: '测试消息', timestamp: 1000, senderName: '张三', type: 'chat' }] }),
    },
  });

  const app = express();
  mountSourceRoutes(app, {
    token: 'secret-token',
    registry,
    version: '2.3.10',
    jsonParser: express.json({ limit: '16kb' }),
    loopbackOnly: true,
  });

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const post = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' },
      body: JSON.stringify(body),
    }).then((r) => r.json());

    // /api/v2/query/search-all filters out unshared whatsapp source
    const searchRes = await post('/api/v2/query/search-all', { q: '测试' });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0].chat, 'c1');

    // MCP JSON-RPC initialize, tools/list, tools/call
    const initRes = await post('/api/v2/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(initRes.result.serverInfo.name, 'chatshub-mcp');

    const toolsRes = await post('/api/v2/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(toolsRes.result.tools.length, 9);
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'get_radar_briefing'));
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'list_assistant_proposals'));
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'get_assistant_briefing'));

    const radarApi = await post('/api/v2/radar', { days: 3, category: 'all' });
    assert.equal(radarApi.ok, true);
    assert.equal(radarApi.items.length, 1);
    assert.equal(radarApi.mode, 'signals');
    const workbench = await post('/api/v2/radar', { mode: 'workbench', status: 'pending', limit: 1 });
    assert.equal(workbenchOptions.workspace.sharedSources[0].connection, 'conn-1');
    assert.deepEqual(workbench.items.map((item) => [item.id, item.status, item.evidence.map((proof) => proof.messageId)]), [['CH123', 'pending', ['m1']]]);
    const capabilities = await fetch(`http://127.0.0.1:${port}/api/v2/capabilities`, { headers: { Authorization: 'Bearer secret-token' } }).then((response) => response.json());
    assert.equal(capabilities.endpoints.find((entry) => entry.path === '/api/v2/radar').example.mode, 'signals');
    assert.deepEqual(capabilities.endpoints.find((entry) => entry.path === '/api/v2/mcp').tools, toolsRes.result.tools.map(({ name }) => name));
    assert.deepEqual(capabilities.features.radar, { workbench: true, signals: true });

    const radarTool = await post('/api/v2/mcp', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_radar_briefing', arguments: { days: 3 } },
    });
    assert.equal(radarTool.result.isError, false);
    assert.equal(JSON.parse(radarTool.result.content[0].text).items[0].tag, '@我');

    const skill = loadReaderSkill();
    assert.match(skill.markdown, /\/api\/v2\/radar/);
    assert.match(skill.markdown, /get_radar_briefing/);
    assert.match(skill.markdown, /\/api\/v2\/query\/search-all/);

    const callRes = await post('/api/v2/mcp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search_messages', arguments: { q: '测试' } },
    });
    assert.equal(callRes.result.isError, false);
    const parsedContent = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsedContent.hits.length, 1);
    assert.equal(parsedContent.hits[0].name, '共享群');
  } finally {
    sharedRevoke();
    await new Promise((r) => server.close(r));
  }

  // Radar scanner checks mentions, todos, docs, and revocations
  const now = Math.floor(Date.now() / 1000);
  const radarHitMention = classifyRadarMessage(
    { id: '1', body: '@我 麻烦确认下明天前能否上线？', mentions: [{ id: 'me', name: 'Me' }], fromMe: false, type: 'chat' },
    { selfName: 'Me', selfId: 'me' }
  );
  assert.equal(radarHitMention.category, 'mentions');

  const radarHitTodo = classifyRadarMessage(
    { id: '2', body: '请帮忙核对下周报价单截止时间', fromMe: false, type: 'chat' },
    { selfName: 'Me' }
  );
  assert.equal(radarHitTodo.category, 'todos');

  const scanRes = await scanRadar({
    days: 3,
    getWechat: () => ({
      readyAt: 'wx-conn',
      account: 'wx_me',
      service: {
        ready: () => true,
        profile: async () => ({ name: 'Me' }),
        conversations: async () => ({ ok: true, chats: [{ id: 'g1@chatroom', name: '项目群', isGroup: true, lastMessageTime: now }] }),
        messages: async () => ({
          ok: true,
          messages: [
            { id: 'r1', timestamp: now - 60, fromMe: false, senderName: '王工', type: 'document', attachment: { name: '上线检查清单.xlsx' } },
            { id: 'r2', timestamp: now - 30, fromMe: false, senderName: '李工', type: 'chat', body: '麻烦明天前确认一下测试结果？' },
          ],
        }),
      },
    }),
    getWhatsapp: () => null,
  });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.counts.documents, 1);
  assert.equal(scanRes.counts.todos, 1);
});
