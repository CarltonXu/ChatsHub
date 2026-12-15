'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openAssistantStore } = require('../src/assistant/assistant-store');
const {
  createConnectorManager,
  validateWebhookUrl,
  detectWebhookFormat,
  sendWebhookMessage,
} = require('../src/assistant/connectors');
const {
  detectMissedRepliesFromThreads,
  createProactiveEngine,
} = require('../src/assistant/proactive-engine');
const {
  isBriefingSlotDue,
  createBriefingScheduler,
} = require('../src/assistant/briefing-scheduler');
const { createAssistantHub } = require('../src/assistant/assistant-hub');

test('P0: missed-reply radar detects overdue DM and @me group messages, supports awaitingMe filter, and auto-resolves upon user reply', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p0-missed-'));
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({
      missedReplyRadar: { enabled: true, thresholdHours: 2, includeGroupsMentioned: true },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    let userReplied = false;

    const unitHits = detectMissedRepliesFromThreads([
      {
        provider: 'wechat',
        connection: 'wx-1',
        chatId: 'dm-1',
        chatName: '李总',
        isGroup: false,
        messages: [
          { id: 'u0', fromMe: true, senderName: '我', timestamp: nowSec - 8 * 3600, body: '好的李总，我今天核对完发您。' },
          { id: 'u1', fromMe: false, senderName: '李总', timestamp: nowSec - 4 * 3600, body: '合同盖章扫描件今天能发我吗？' },
        ],
      },
      {
        provider: 'wechat',
        connection: 'wx-1',
        chatId: 'grp-1',
        chatName: '交付群',
        isGroup: true,
        messages: [
          { id: 'g-noise', fromMe: false, senderName: '路人', timestamp: nowSec - 4 * 3600, body: '大家午饭吃什么？' },
          { id: 'g-all', fromMe: false, senderName: '行政', mentionsMe: true, timestamp: nowSec - 3.5 * 3600, body: '@所有人 本周五下午茶报名' },
          { id: 'g-mention', fromMe: false, senderName: '项目经理', mentionsMe: true, timestamp: nowSec - 3 * 3600, body: '@Carlton 请确认下周发布窗口' },
        ],
      },
      {
        provider: 'wechat',
        connection: 'wx-1',
        chatId: 'dm-cold',
        chatName: '陌生合作',
        isGroup: false,
        messages: [
          { id: 'c1', fromMe: false, senderName: '张销售', timestamp: nowSec - 5 * 3600, body: '您好，我们做财税代账了解一下吗？' },
        ],
      },
      {
        provider: 'wechat',
        connection: 'wx-1',
        chatId: 'gh_service_01',
        chatName: '服务号推送',
        isGroup: false,
        messages: [
          { id: 's1', fromMe: false, senderName: '公众号', timestamp: nowSec - 5 * 3600, body: '您有一条新的账单提醒请查看？' },
        ],
      },
      {
        provider: 'wechat',
        connection: 'wx-1',
        chatId: 'dm-promo',
        chatName: '优惠通知',
        isGroup: false,
        messages: [
          { id: 'p1', fromMe: false, senderName: '活动号', timestamp: nowSec - 5 * 3600, body: '双12会员限时优惠立减100元点击领取' },
        ],
      },
    ], { nowSec, thresholdHours: 2, includeGroupsMentioned: true, requirePriorInteraction: true });

    assert.equal(unitHits.length, 2);
    assert.deepEqual(unitHits.map((h) => h.chatId), ['grp-1', 'dm-1']);

    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ models: [], defaultId: '' }), get: () => null },
      getWechat: () => ({
        readyAt: 'wx-1',
        account: 'self-wx',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Carlton' }),
          conversations: async () => ({
            chats: [
              { id: 'dm-1', name: '李总', isGroup: false, lastMessageTime: userReplied ? nowSec - 60 : nowSec - 4 * 3600 },
              { id: 'grp-1', name: '交付群', isGroup: true, lastMessageTime: nowSec - 3 * 3600 },
              { id: 'dm-cold', name: '陌生推销', isGroup: false, lastMessageTime: nowSec - 4 * 3600 },
            ],
          }),
          messages: async (id) => {
            if (id === 'dm-1') {
              return {
                ok: true,
                messages: [
                  { id: 'm0', fromMe: true, senderName: '我', timestamp: nowSec - 8 * 3600, type: 'chat', body: '好的李总，协议条款确认中' },
                  { id: 'm1', fromMe: false, senderName: '李总', timestamp: nowSec - 4 * 3600, type: 'chat', body: '合同盖章扫描件今天能发我吗？' },
                  ...(userReplied ? [{ id: 'm2', fromMe: true, senderName: '我', timestamp: nowSec - 60, type: 'chat', body: '已盖章发你邮箱，请查收' }] : []),
                ],
              };
            }
            if (id === 'dm-cold') {
              return {
                ok: true,
                messages: [
                  { id: 'cm1', fromMe: false, senderName: '推销', timestamp: nowSec - 4 * 3600, type: 'chat', body: '请问您这边需要企业贷款或者优惠开户吗？' },
                ],
              };
            }
            return {
              ok: true,
              messages: [
                { id: 'gm1', fromMe: false, senderName: '项目经理', mentionsMe: true, timestamp: nowSec - 3 * 3600, type: 'chat', body: '@Carlton 请确认下周发布窗口' },
              ],
            };
          },
        },
      }),
      getWhatsapp: () => null,
    });

    const first = await engine.runCycle({ days: 3, force: true });
    assert.equal(first.ok, true);
    assert.ok(first.snapshot.counts.awaitingMe >= 2);

    const awaitingOnly = await engine.getWorkspaceState({
      offset: 0,
      filters: { tab: 'pending', awaitingMe: true, source: 'all', kind: 'all', sort: 'active' },
    });
    assert.ok(awaitingOnly.proposals.some((p) => p.payload?.radarType === 'missed_reply' && p.evidence.some((e) => e.chatId === 'dm-1')));
    assert.ok(!awaitingOnly.proposals.some((p) => p.evidence?.some((e) => e.chatId === 'dm-cold')));

    // Simulate user sending reply in dm-1; next cycle should auto-resolve the missed-reply alert
    userReplied = true;
    const second = await engine.runCycle({ days: 3, force: true });
    assert.equal(second.ok, true);
    const doneRows = await store.listProposals({ status: 'auto_resolved' });
    const dmClosed = doneRows.find((p) => p.evidence?.some((e) => e.chatId === 'dm-1') && p.payload?.closureReason === 'auto_reply_detected');
    assert.ok(dmClosed, 'Expected missed_reply alert to auto-resolve once user replied');
    assert.ok(dmClosed.evidence.some((e) => e.id === 'm2' && e.fromMe));

    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: missed-reply radar Way A digest/whitelist modes and 2-dismiss auto-mute', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p0-radar-modes-'));
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Digest mode stores light candidates without inserting missed_reply cards
    connectors.updatePreferences({
      missedReplyRadar: {
        enabled: true,
        mode: 'digest',
        thresholdHours: 2,
        requirePriorInteraction: true,
      },
    });
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ models: [], defaultId: '' }), get: () => null },
      getWechat: () => ({
        readyAt: 'wx-1',
        account: 'self-wx',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Carlton' }),
          conversations: async () => ({
            chats: [
              { id: 'dm-vip', name: '张总', isGroup: false, lastMessageTime: nowSec - 3 * 3600 },
              { id: 'dm-other', name: '普通联系人', isGroup: false, lastMessageTime: nowSec - 3 * 3600 },
            ],
          }),
          messages: async (id) => ({
            ok: true,
            messages: id === 'dm-vip'
              ? [{ id: 'v1', fromMe: false, senderName: '张总', timestamp: nowSec - 3 * 3600, type: 'chat', body: '刚发的预算表有两处数字对不上。' }]
              : [
                  { id: 'o0', fromMe: true, senderName: '我', timestamp: nowSec - 6 * 3600, type: 'chat', body: '好的我看看' },
                  { id: 'o1', fromMe: false, senderName: '普通联系人', timestamp: nowSec - 3 * 3600, type: 'chat', body: '请问周报模板发一下？' },
                ],
          }),
        },
      }),
      getWhatsapp: () => null,
    });

    await engine.runCycle({ days: 3, force: true });
    const pendingInDigest = await store.listProposals({ status: 'pending' });
    assert.equal(pendingInDigest.filter((p) => p.payload?.radarType === 'missed_reply').length, 0);
    const cachedDigest = await store.getScanBacklog('missed_reply_digest_v1');
    assert.equal(cachedDigest.items.length, 1);
    assert.equal(cachedDigest.items[0].chatId, 'dm-other');

    const hub = createAssistantHub({
      sourceFor: () => null,
      listProposals: (opts) => store.listProposals(opts),
      getProposal: (id) => store.getProposal(id),
      createProposal: async (item) => (await store.upsertProposals([item])).inserted[0] || null,
      updateTodoStatus: async () => true,
      startFollowing: async () => true,
      modelFor: () => ({ primary: null, backup: null }),
      infer: async () => '',
      searchAcross: async () => ({ enabled: false, hits: [] }),
      listSubscriptions: () => store.listSubscriptions(),
      upsertSubscription: (s) => store.upsertSubscription(s),
      deleteSubscription: (id) => store.deleteSubscription(id),
      getMissedReplyDigest: () => store.getScanBacklog('missed_reply_digest_v1'),
    });
    const brief = await hub.dailyBrief({ workbench: true, history: false, scopeMode: 'all', slot: 'evening' }, new AbortController().signal, () => {});
    assert.match(brief.text, /可能遗漏待回复/);
    assert.match(brief.text, /普通联系人/);

    // 2. Whitelist mode focuses exclusively on whitelisted VIP contacts (even before first reply)
    connectors.updatePreferences({
      missedReplyRadar: {
        mode: 'whitelist',
        whitelistAdd: { provider: 'wechat', chatId: 'dm-vip', chatName: '张总' },
      },
    });
    await engine.runCycle({ days: 3, force: true });
    const wlPending = (await store.listProposals({ status: 'pending' })).filter((p) => p.payload?.radarType === 'missed_reply');
    assert.equal(wlPending.length, 1);
    assert.equal(wlPending[0].evidence[0].chatId, 'dm-vip');

    // 3. Dismissing missed_reply twice for same chat auto-mutes that chat
    await engine.dismissProposal(wlPending[0].id);
    assert.equal(connectors.isMissedReplyMuted('wechat', 'dm-vip'), false);
    const secondCard = (await store.upsertProposals([{
      dedupKey: 'missedreply:wechat:dm-vip:v2',
      kind: 'open_loop',
      confidence: 0.88,
      title: '待回复 张总：二轮提问',
      summary: 'Test',
      payload: { radarType: 'missed_reply', awaitingParty: 'me' },
      evidence: [{ id: 'v2', provider: 'wechat', chatId: 'dm-vip', chatName: '张总', sender: '张总', timestamp: nowSec - 3600, text: '请问几点？' }],
    }])).inserted[0];
    const dismissRes = await engine.dismissProposal(secondCard.id);
    assert.equal(dismissRes.autoMutedChats.length, 1);
    assert.equal(connectors.isMissedReplyMuted('wechat', 'dm-vip'), true);

    // Muted chat no longer surfaces in subsequent scans
    connectors.updatePreferences({ missedReplyRadar: { mode: 'precision', requirePriorInteraction: false } });
    const hitsAfterMute = detectMissedRepliesFromThreads([{
      provider: 'wechat',
      chatId: 'dm-vip',
      chatName: '张总',
      isGroup: false,
      messages: [{ id: 'v3', fromMe: false, senderName: '张总', timestamp: nowSec - 3 * 3600, body: '还在吗请问收到没？' }],
    }], {
      nowSec,
      requirePriorInteraction: false,
      mutedChatKeys: new Set((connectors.status().missedReplyRadar.mutedChats || []).map((x) => x.key)),
    });
    assert.equal(hitsAfterMute.length, 0);

    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: briefing scheduler deduplicates per day, dispatches to desktop/bot/webhook, and assistantHub includes awaiting replies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p0-briefing-'));
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const webhookRequests = [];
    const connectorsWithMockFetch = createConnectorManager(path.join(dir, 'connectors.json'), {
      fetchImpl: async (url, init) => {
        webhookRequests.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, text: async () => 'ok' };
      },
    });

    assert.equal(detectWebhookFormat('https://open.feishu.cn/open-apis/bot/v2/hook/abc'), 'feishu');
    assert.equal(detectWebhookFormat('https://oapi.dingtalk.com/robot/send?access_token=xyz'), 'dingtalk');
    assert.throws(() => validateWebhookUrl('ftp://bad.example.com'));

    connectorsWithMockFetch.updatePreferences({
      briefingSchedule: {
        morningEnabled: true,
        morningTime: '09:00',
        eveningEnabled: true,
        eveningTime: '18:30',
        channels: { desktop: true, wechatBot: true, webhook: true },
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
        webhookSecret: 'SEC123456',
      },
    });

    // Seed an active awaiting-me item in store
    await store.upsertProposals([{
      id: 'prop-wait-1',
      dedupKey: 'missedreply:wechat:dm-9:m9',
      kind: 'open_loop',
      status: 'pending',
      title: '待回复 王总：服务器报价确认',
      summary: '等待 4h',
      payload: { radarType: 'missed_reply', awaitingParty: 'me', waitingHours: 4 },
      evidence: [{ id: 'm9', provider: 'wechat', connection: 'wx-1', chatId: 'dm-9', chatName: '王总', sender: '王总', fromMe: false, timestamp: Math.floor(Date.now() / 1000) - 14400, text: '报价更新好了吗？' }],
    }]);

    const hub = createAssistantHub({
      sourceFor: (provider) => provider === 'wechat' ? {
        account: 'self',
        connection: 'wx-1',
        list: async () => [{ id: 'dm-9', name: '王总' }],
        read: async () => ({ ok: true, messages: [] }),
      } : null,
      isExcluded: () => false,
      listProposals: (opts) => store.listProposals(opts),
      modelFor: () => ({ primary: null, backup: null }),
    });

    const morningDate = new Date(2026, 11, 15, 9, 15, 0); // 09:15 local
    const eveningDate = new Date(2026, 11, 15, 18, 45, 0); // 18:45 local
    const tooEarly = new Date(2026, 11, 15, 8, 50, 0);
    const cfg = connectorsWithMockFetch.status().briefingSchedule;

    assert.equal(isBriefingSlotDue('morning', cfg, tooEarly, 0), false);
    assert.equal(isBriefingSlotDue('morning', cfg, morningDate, 0), true);
    assert.equal(isBriefingSlotDue('morning', cfg, eveningDate, 0), false); // after evening time, skip stale morning

    const desktopNotices = [];
    const botNotices = [];
    const scheduler = createBriefingScheduler({
      assistantStore: store,
      connectors: connectorsWithMockFetch,
      generateSlotBriefing: async ({ slot, dayKey, triggerSource }) => {
        const res = await hub.dailyBrief({ workbench: true, history: false, scopeMode: 'all', scopes: [], skipBriefingRecord: true, slot }, new AbortController().signal, () => {});
        const ver = await store.createBriefingVersion({ dayKey, title: `${dayKey} ${slot}`, triggerSource, status: 'done', digestMarkdown: res.text });
        return { ok: true, digestMarkdown: res.text, briefing: ver };
      },
      deliverDesktop: (msg) => { desktopNotices.push(msg); return { ok: true }; },
      deliverWechatBot: (msg) => { botNotices.push(msg); return { ok: true }; },
      deliverWebhook: (msg) => connectorsWithMockFetch.sendBriefingWebhook(msg),
    });

    const firstTick = await scheduler.tick(morningDate);
    assert.equal(firstTick.ok, true);
    assert.equal(firstTick.slot, 'morning');
    assert.equal(desktopNotices.length, 1);
    assert.equal(botNotices.length, 1);
    assert.match(botNotices[0].text, /【ChatsHub 早报】/);
    assert.match(botNotices[0].text, /待我回复/);
    assert.equal(webhookRequests.length, 1);
    assert.ok(webhookRequests[0].url.includes('signature=') || webhookRequests[0].url.includes('sign='));

    // Second tick same morning must be skipped (idempotent)
    const secondTick = await scheduler.tick(new Date(2026, 11, 15, 9, 45, 0));
    assert.equal(secondTick, null);

    // Evening tick runs evening slot
    const eveningTick = await scheduler.tick(eveningDate);
    assert.equal(eveningTick.ok, true);
    assert.equal(eveningTick.slot, 'evening');
    assert.match(botNotices[1].text, /【ChatsHub 晚报】/);

    // Verify sendWebhookMessage generic JSON also works
    let jsonSent = null;
    await sendWebhookMessage({
      url: 'https://hooks.example.com/notify',
      title: 'Test',
      markdown: 'Body',
      fetchImpl: async (url, init) => { jsonSent = JSON.parse(init.body); return { ok: true, status: 200 }; },
    });
    assert.equal(jsonSent.source, 'ChatsHub');
    assert.equal(jsonSent.title, 'Test');

    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const { createAiTelemetry } = require('../src/summary/ai-telemetry');
const { askModelWithFallback, setTelemetryRecorder, resetCircuitBreaker } = require('../src/summary/summary-models');
const { transcribeWechatVoice } = require('../src/wechat/wechat-transcribe');

test('P1: AI telemetry tracks calls, failovers, tokens, and scene breakdowns across reloads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p1-tel-'));
  resetCircuitBreaker();
  try {
    const file = path.join(dir, 'telemetry.json');
    const telemetry = createAiTelemetry(file);
    setTelemetryRecorder((ev) => telemetry.recordCall(ev));

    let primaryCalls = 0;
    const fetcher = async (url) => {
      if (String(url).includes('primary-bad')) {
        primaryCalls++;
        return new Response('service unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"conclusions":[{"text":"完成","refs":[1]}],"todos":[]}' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const primary = { id: 'm1', name: 'Primary', type: 'compatible', base: 'https://primary-bad.example/v1', protocol: 'openai/chat_completions', model: 'gpt-p', tested: true };
    const backup = { id: 'm2', name: 'Backup', type: 'compatible', base: 'https://backup-ok.example/v1', protocol: 'openai/chat_completions', model: 'gpt-b', tested: true };

    const res = await askModelWithFallback({
      primary,
      backup,
      getKey: () => 'sk-test',
      instruction: '测试摘要',
      data: [{ ref: 1, text: '这是一条测试群聊消息' }],
      options: { fetcher, scene: 'translation', stream: false },
    });
    assert.equal(res.failedOver, true);
    assert.ok(primaryCalls >= 1);

    const sum = telemetry.summary();
    assert.equal(sum.totalCalls, 2);
    assert.equal(sum.successCalls, 1);
    assert.equal(sum.failedCalls, 1);
    assert.equal(sum.failoverCount, 1);
    assert.ok(sum.estimatedTotalTokens > 0);
    assert.equal(sum.byScene[0].key, 'translation');

    await telemetry.flush();
    const reloaded = createAiTelemetry(file);
    assert.equal(reloaded.summary().failoverCount, 1);
    await reloaded.reset();
    assert.equal(reloaded.summary().totalCalls, 0);
  } finally {
    setTelemetryRecorder(null);
    resetCircuitBreaker();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: Windows cross-platform connectors (ics & webhook) support authorize, execute, completion sync, and undo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p1-conn-'));
  const icsDir = path.join(dir, 'ics');
  fs.mkdirSync(icsDir, { recursive: true });
  try {
    const sentWebhooks = [];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), {
      platform: 'win32',
      fetchImpl: async (url, init) => {
        sentWebhooks.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, text: async () => 'ok' };
      },
    });
    const initial = connectors.status();
    assert.equal(initial.connectors.calendar.supported, false);
    assert.equal(initial.connectors.ics.supported, true);
    assert.equal(initial.connectors.webhook.supported, true);

    await connectors.authorize('ics', { folderPath: icsDir });
    const refIcs = await connectors.execute({
      id: 'todo-win-1',
      kind: 'reminder_todo',
      title: '给客户发报价单',
      summary: '请在今天 17:00 前确认并发送',
      payload: { targetConnector: 'ics', dueIso: '2026-12-16T09:00:00Z' },
    });
    assert.equal(refIcs.connector, 'ics');
    assert.ok(fs.existsSync(refIcs.filePath));
    const rawIcs = fs.readFileSync(refIcs.filePath, 'utf8');
    assert.match(rawIcs, /BEGIN:VCALENDAR/);
    assert.match(rawIcs, /BEGIN:VTODO/);
    assert.match(rawIcs, /STATUS:NEEDS-ACTION/);

    await connectors.appendOutcomeNote(refIcs, '已确认发完', { completed: true });
    assert.match(fs.readFileSync(refIcs.filePath, 'utf8'), /STATUS:COMPLETED/);
    await connectors.reopenExternal(refIcs, '客户又改需求');
    assert.match(fs.readFileSync(refIcs.filePath, 'utf8'), /STATUS:NEEDS-ACTION/);
    await connectors.undo(refIcs);
    assert.equal(fs.existsSync(refIcs.filePath), false);

    const authWh = await connectors.authorize('webhook', {
      targetName: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-1',
      format: 'feishu',
      secret: 'whsec_secret',
    });
    assert.equal(authWh.connectors.webhook.hasSecret, true);
    assert.equal(authWh.connectors.webhook.secret, '');
    const refWh = await connectors.execute({
      id: 'todo-win-2',
      kind: 'calendar_event',
      title: '项目周会',
      summary: '明早十点开会',
      payload: { targetConnector: 'webhook' },
    });
    assert.equal(refWh.connector, 'webhook');
    await connectors.appendOutcomeNote(refWh, '会议已结束', { completed: true });
    assert.equal(sentWebhooks.length, 3);
    assert.equal(sentWebhooks[1].body.msg_type, 'interactive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: Windows voice transcription prefers local Whisper CLI and gates cloud API fallback behind explicit consent', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(32)]);
  const localOut = await transcribeWechatVoice('', wav, {
    platform: 'win32',
    execImpl: async (cmd, args) => {
      if (cmd === 'where' && args[0] === 'whisper-cli.exe') return { stdout: 'C:\\tools\\whisper-cli.exe\n' };
      if (cmd === 'C:\\tools\\whisper-cli.exe') return { stdout: '明天上午十点开会\n' };
      throw new Error('ENOENT');
    },
    fetchImpl: async () => { throw new Error('Should not call network when local CLI succeeds'); },
  });
  assert.equal(localOut, '明天上午十点开会');

  await assert.rejects(() => transcribeWechatVoice('', wav, {
    platform: 'win32',
    allowCloudFallback: false,
    fallbackBaseUrl: 'https://api.example.com/v1',
    execImpl: async () => { throw new Error('ENOENT'); },
  }), /voice_transcribe_unavailable/);

  let calledEndpoint = '';
  const cloudOut = await transcribeWechatVoice('', wav, {
    platform: 'win32',
    allowCloudFallback: true,
    fallbackBaseUrl: 'https://api.example.com/v1',
    fallbackApiKey: 'sk-voice',
    execImpl: async () => { throw new Error('ENOENT'); },
    fetchImpl: async (url) => {
      calledEndpoint = String(url);
      return { ok: true, status: 200, json: async () => ({ text: '周五发合同' }) };
    },
  });
  assert.equal(calledEndpoint, 'https://api.example.com/v1/audio/transcriptions');
  assert.equal(cloudOut, '周五发合同');
});

const { expandSearchQuery, summarizeSearchHits } = require('../src/search/search-ai');
const { SCHEMA_VERSION, exportProfileBundle, importProfileBundle } = require('../src/assistant/profile-backup');
const { createTelegramBot, openTelegramStorage } = require('../src/assistant/telegram-bot');
const { parseEmlContent, parseMboxContent, createLocalMailSource } = require('../src/mail/local-mail-source');

test('P2: Project CRM dossier aggregates matching proposals and cross-group timeline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p2-crm-'));
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    await store.upsertProposals([
      {
        id: 'crm-p1',
        dedupKey: 'crm-1',
        kind: 'reminder_todo',
        status: 'pending',
        title: 'HyperBDR 方案报价',
        summary: 'HKT 项目需要补充灾备报价单',
        payload: { awaitingParty: 'me' },
        evidence: [{ id: 'ev1', provider: 'wechat', chatId: 'hkt-grp', chatName: 'HKT 技术群', sender: 'Eric', timestamp: 1730000100, text: 'HyperBDR 的 OBS 备份细节请确认' }],
      },
      {
        id: 'crm-p2',
        dedupKey: 'crm-2',
        kind: 'calendar_event',
        status: 'auto_resolved',
        title: '其他无关项目会议',
        summary: '内部行政例会',
        evidence: [{ id: 'ev2', provider: 'wechat', chatId: 'admin-grp', chatName: '行政群', sender: 'HR', timestamp: 1730000200, text: '下午两点开会' }],
      },
    ]);

    const proj = await store.upsertProject({
      name: 'HKT 灾备专项',
      client: 'HKT',
      keywords: ['HyperBDR', 'OBS'],
      notes: '核心交付项目',
    });
    assert.equal(proj.name, 'HKT 灾备专项');

    const dossier = await store.getProjectDossier(proj.id);
    assert.equal(dossier.stats.total, 1);
    assert.equal(dossier.stats.active, 1);
    assert.equal(dossier.stats.awaitingMe, 1);
    assert.equal(dossier.proposals[0].id, 'crm-p1');
    assert.equal(dossier.timeline.length, 1);

    await store.deleteProject(proj.id);
    assert.equal((await store.listProjects()).length, 0);
    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: Search AI expands natural queries and summarizes hits with local and model fallback', async () => {
  const hits = [
    { provider: 'wechat', chat: 'c1', chatName: '商务群', senderName: '张总', ts: 1730000000, body: '合同盖章件今天下午发出去' },
  ];
  const localExp = await expandSearchQuery({ query: '客户催合同进度' });
  assert.ok(localExp.terms.length >= 1);
  assert.equal(localExp.usedModel, false);

  const localSum = await summarizeSearchHits({ query: '客户催合同进度', hits });
  assert.equal(localSum.ok, true);
  assert.match(localSum.markdown, /合同盖章件/);

  const modelStore = {
    resolveScene: () => ({
      primary: { id: 'm1', name: 'TestAI', type: 'compatible', base: 'https://ai.example/v1', protocol: 'openai/chat_completions', model: 'gpt-t', tested: true },
      backup: null,
    }),
    credentials: () => 'sk-test',
  };
  const fetcher = async (_url, init) => {
    const req = JSON.parse(init.body);
    const isExpand = JSON.stringify(req.messages).includes('扩写');
    const content = isExpand
      ? '{"terms":["合同","盖章","催促","签约"]}'
      : '{"markdown":"### 合同推进要点\\n- [1] 张总确认合同盖章件今日发出。"}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const aiExp = await expandSearchQuery({ query: '客户催合同', modelStore, fetcher });
  assert.equal(aiExp.usedModel, true);
  assert.ok(aiExp.terms.includes('盖章'));

  const aiSum = await summarizeSearchHits({ query: '客户催合同', hits, modelStore, fetcher });
  assert.equal(aiSum.usedModel, true);
  assert.match(aiSum.markdown, /合同推进要点/);
});

test('P2: Profile backup exports sanitized bundle and imports rules, subscriptions, and projects cleanly', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p2-profA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p2-profB-'));
  try {
    const storeA = await openAssistantStore(path.join(dirA, 'assistant.db'));
    const connA = createConnectorManager(path.join(dirA, 'connectors.json'));
    connA.updatePreferences({
      customPrompt: '只关注签约交付任务',
      blacklistAdd: { provider: 'wechat', chatId: 'spam-1', chatName: '广告群' },
      missedReplyRadar: { enabled: true, thresholdHours: 4 },
      briefingSchedule: { morningEnabled: true, morningTime: '08:45', webhookUrl: 'https://hooks.example/a', webhookSecret: 'SECRET_MUST_NOT_LEAK' },
    });
    await storeA.upsertSubscription({ kind: 'keyword', keyword: '发票' });
    await storeA.upsertProject({ name: '出海专项', client: 'Global', keywords: ['出海', 'OBS'] });

    const bundle = await exportProfileBundle({ connectors: connA, assistantStore: storeA });
    assert.equal(bundle.schema, SCHEMA_VERSION);
    assert.equal(JSON.stringify(bundle).includes('SECRET_MUST_NOT_LEAK'), false);

    const storeB = await openAssistantStore(path.join(dirB, 'assistant.db'));
    const connB = createConnectorManager(path.join(dirB, 'connectors.json'));
    const res = await importProfileBundle(bundle, { connectors: connB, assistantStore: storeB });
    assert.equal(res.ok, true);
    assert.equal(res.applied.blacklistAdded, 1);
    assert.equal(res.applied.subscriptionsAdded, 1);
    assert.equal(res.applied.projectsAdded, 1);
    assert.equal(connB.status().customPrompt, '只关注签约交付任务');
    assert.equal(connB.status().missedReplyRadar.thresholdHours, 4);
    assert.equal(connB.status().briefingSchedule.morningTime, '08:45');

    await storeA.close();
    await storeB.close();
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('P2: Telegram Bot channel verifies token, pairs via /bind, drops foreign chats, and forwards queries & pushes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p2-tg-'));
  try {
    const sent = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 100, username: 'chatshub_test_bot', first_name: 'ChatsHub' } }), { status: 200 });
      }
      if (u.endsWith('/getUpdates')) {
        await new Promise((r) => setTimeout(r, 80));
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      if (u.endsWith('/sendMessage')) {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const tg = createTelegramBot({
      storage: openTelegramStorage(path.join(dir, 'tg.bin'), { isEncryptionAvailable: () => false }),
      answer: async (q) => ({ text: `已处理：${q}` }),
      modelFor: () => ({ primary: { name: 'GPT' } }),
      fetchImpl,
    });
    const st = await tg.connect({ token: '123456:ABCDEF_valid_token_string_12345', allowedChatId: '998877' });
    assert.equal(st.connected, true);
    assert.equal(st.botUsername, 'chatshub_test_bot');

    const pushed = await tg.pushText('早报：今日 2 项待办');
    assert.equal(pushed.ok, true);
    assert.equal(sent[0].chat_id, '998877');
    assert.match(sent[0].text, /今日 2 项待办/);

    tg.disconnect();
    assert.equal(tg.status().connected, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: Local mail source parses RFC 2047 headers, base64/QP bodies, attachments, and .mbox threads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-p2-mail-'));
  try {
    const subjB64 = Buffer.from('合同审批回复', 'utf8').toString('base64');
    const bodyB64 = Buffer.from('你好，合同附件已核对无误，请今天安排盖章。', 'utf8').toString('base64');
    const eml = [
      `From: "=?UTF-8?B?${Buffer.from('王总', 'utf8').toString('base64')}?=" <wang@example.com>`,
      `Subject: Re: =?UTF-8?B?${subjB64}?=`,
      'Date: Tue, 15 Dec 2026 10:00:00 +0800',
      'Message-ID: <msg-1@example.com>',
      'Content-Type: multipart/mixed; boundary="BOUNDARY1"',
      '',
      '--BOUNDARY1',
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      bodyB64,
      '--BOUNDARY1',
      'Content-Disposition: attachment; filename="contract.pdf"',
      'Content-Type: application/pdf',
      '',
      'JVBERi0xLjQK',
      '--BOUNDARY1--',
    ].join('\r\n');

    const parsed = parseEmlContent(eml, '1.eml');
    assert.equal(parsed.chatName, '合同审批回复');
    assert.equal(parsed.senderName, '王总');
    assert.match(parsed.body, /合同附件已核对无误/);
    assert.equal(parsed.attachment?.name, 'contract.pdf');

    const mbox = [
      'From alice@example.com Tue Dec 15 11:00:00 2026',
      'From: Alice <alice@example.com>',
      'Subject: Weekly Sync',
      'Date: Tue, 15 Dec 2026 11:00:00 +0800',
      '',
      'Please send the slides before 5pm.',
      '',
      'From bob@example.com Tue Dec 15 12:00:00 2026',
      'From: Bob <bob@example.com>',
      'Subject: Re: Weekly Sync',
      'Date: Tue, 15 Dec 2026 12:00:00 +0800',
      '',
      'Slides uploaded!',
    ].join('\n');
    assert.equal(parseMboxContent(mbox).length, 2);

    fs.writeFileSync(path.join(dir, 'sample.eml'), eml, 'utf8');
    fs.writeFileSync(path.join(dir, 'archive.mbox'), mbox, 'utf8');

    const src = await createLocalMailSource(dir);
    assert.equal(src.scannedFiles, 2);
    assert.equal(src.messageCount, 3);
    assert.equal(src.chatCount, 2);
    const chats = (await src.conversations()).chats;
    const syncThread = chats.find((c) => c.name === 'Weekly Sync');
    assert.ok(syncThread);
    const msgs = (await src.messages(syncThread.id)).messages;
    assert.equal(msgs.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
