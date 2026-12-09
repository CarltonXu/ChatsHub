'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { validatedRange } = require('../src/summary/summary-workflow');
const { scanRadar } = require('../src/summary/radar');
const { createConnectorManager } = require('../src/assistant/connectors');
const { openAssistantStore } = require('../src/assistant/assistant-store');
const {
  parseRelativeSchedule,
  isBanterNoise,
  consolidateSimilarMatters,
  appendEvidenceChronologically,
  shareChatIdentity,
  wantsStrictSelfRelevance,
  decodeGatekeeperResponse,
  chunkBucketForModel,
  detectOpenLoopsFromThreads,
  createProactiveEngine,
} = require('../src/assistant/proactive-engine');
const { TOOLS, executeMcpTool } = require('../src/api/mcp-server');

test('Summary workflow supports selected message transcripts', () => {
  assert.deepEqual(
    validatedRange({ selected: true, messages: [{ id: '1', body: 'hi' }, { id: '2', body: 'ok' }] }),
    { selected: true, count: 2, from: 0, until: 0 },
  );
  assert.throws(() => validatedRange({ selected: true, messages: [] }), /请先选择/);
});

test('Connector manager persists custom prompt, blacklist, Markdown appendOutcomeNote, and undo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-conn-v2-'));
  try {
    const cfg = path.join(dir, 'connectors.json');
    const mdDir = path.join(dir, 'obsidian');
    fs.mkdirSync(mdDir);

    const manager = createConnectorManager(cfg, {
      platform: 'darwin',
      runScript: async (_script, payload) => {
        if (!payload) return { targets: ['工作', '个人'] };
        return { externalId: 'evt-123', targetName: payload.targetName || '工作', removed: true, updated: true };
      },
    });

    manager.updatePreferences({
      customPrompt: '只关注客户交付与财务发票，其余闲聊全部跳过。',
      blacklistAdd: { provider: 'wechat', chatId: 'spam-group', chatName: '吃喝玩乐水群' },
    });
    assert.equal(manager.isBlacklisted('wechat', 'spam-group'), true);
    assert.equal(manager.isBlacklisted('wechat', 'work-group'), false);
    manager.updatePreferences({ blacklistAdd: [
      { provider: 'wechat', chatId: 'spam-group' },
      { provider: 'whatsapp', chatId: 'spam-group' },
      { provider: 'invalid', chatId: 'ignore' },
    ] });
    assert.equal(manager.status().blacklist.length, 2);
    assert.equal(manager.isBlacklisted('whatsapp', 'spam-group'), true);

    await manager.authorize('markdown', { folderPath: mdDir });
    const refMd = await manager.execute({
      id: 'prop-md-1',
      kind: 'note_digest',
      title: '12月报销发票汇总',
      summary: '共 2 张发票',
      payload: { title: '12月报销发票汇总', body: '- 发票A\n- 发票B', targetConnector: 'markdown' },
      evidence: [{ chatName: '财务群', sender: '王会计', timestamp: 1700000000, text: '请核对发票' }],
    });
    assert.equal(fs.existsSync(refMd.filePath), true);

    await manager.appendOutcomeNote(refMd, '[已完成] 报销已入账');
    assert.match(fs.readFileSync(refMd.filePath, 'utf8'), /报销已入账/);

    const undoRes = await manager.undo(refMd);
    assert.equal(undoRes.removed, true);
    assert.equal(fs.existsSync(refMd.filePath), false);

    const reloaded = createConnectorManager(cfg, { platform: 'darwin' });
    assert.equal(reloaded.status().customPrompt, '只关注客户交付与财务发票，其余闲聊全部跳过。');
    assert.equal(reloaded.isBlacklisted('wechat', 'spam-group'), true);

    reloaded.updatePreferences({ blacklistRemoveKey: 'wechat:spam-group' });
    assert.equal(reloaded.isBlacklisted('wechat', 'spam-group'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Proactive engine filters banter & blacklist, evolves timelines, appends external notes, and supports delete & blacklist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-proactive-v2-'));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    assert.equal(isBanterNoise('@Carlton 哈哈哈'), true);
    assert.equal(isBanterNoise('666'), true);
    assert.equal(isBanterNoise('请确认明天下午3点客户合同最终版本'), false);

    const sched = parseRelativeSchedule('明天下午3点产品评审，记得带上报价单', nowSec * 1000);
    assert.ok(sched && sched.startIso && sched.endIso);

    const openLoops = detectOpenLoopsFromThreads([{
      provider: 'wechat',
      connection: 'wx-1',
      chatId: 'chat-a',
      chatName: '核心客户群',
      messages: [
        { id: 'm-me', fromMe: true, senderName: '我', timestamp: nowSec - 24 * 3600, body: '我明天把新版安装包发你测试一下' },
        { id: 'm-them', fromMe: false, senderName: '张总', timestamp: nowSec - 26 * 3600, body: '我明天下班前给你确认最终合同条款' },
      ],
    }], nowSec);
    assert.equal(openLoops.length, 2);

    const dbFile = path.join(dir, 'assistant.db');
    const store = await openAssistantStore(dbFile);

    const appendedNotes = [];
    const deletedExternal = [];
    let failCompletion = false;
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), {
      platform: 'darwin',
      runScript: async (script, payload) => {
        if (!payload) return { targets: ['工作'] };
        if (payload.noteLine) {
          appendedNotes.push(payload);
          if (payload.completed && failCompletion) return { updated: false };
          return { updated: true };
        }
        if (payload.externalId) {
          deletedExternal.push(payload.externalId);
          return { removed: true };
        }
        if (script.includes('startDate') && payload.fromMs) {
          return { events: [] };
        }
        return { externalId: 'ext-100', targetName: '工作' };
      },
    });
    await connectors.authorize('reminders');
    connectors.updatePreferences({
      connector: 'reminders',
      mode: 'auto_high_confidence',
      blacklistAdd: { provider: 'wechat', chatId: 'water-grp', chatName: '午饭拼单群' },
    });

    let round = 1;
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ models: [], defaultId: '' }), get: () => null },
      getWechat: () => ({
        readyAt: 'wx-conn-1',
        account: 'self-wx',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Carlton' }),
          conversations: async () => ({
            chats: [
              { id: 'water-grp', name: '午饭拼单群', isGroup: true, lastMessageTime: nowSec - 100 },
              { id: 'g1', name: '核心客户合同群', isGroup: true, lastMessageTime: nowSec - 100 },
            ],
          }),
          messages: async (id) => {
            if (id === 'water-grp') {
              return { ok: true, messages: [{ id: 's1', fromMe: false, senderName: '小张', timestamp: nowSec - 120, type: 'chat', body: '@Carlton 明天中午点哪家外卖？' }] };
            }
            const base = [
              { id: 'x1', fromMe: true, senderName: '我', timestamp: nowSec - 24 * 3600, type: 'chat', body: '我明天把报价表发你' },
              { id: 'x-banter', fromMe: false, senderName: '小王', timestamp: nowSec - 1800, type: 'chat', body: '@Carlton 哈哈哈' },
            ];
            if (round >= 2) {
              base.push({ id: 'x-done', fromMe: true, senderName: '我', timestamp: nowSec - 60, type: 'chat', body: '报价表已发，请查收！' });
            }
            return { ok: true, messages: base };
          },
        },
      }),
      getWhatsapp: () => null,
    });

    // Round 1: blacklisted group & banter message are skipped; genuine open loop is tracked and auto-executed
    const r1 = await engine.runCycle({ days: 3, force: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.snapshot.proposals.some((p) => p.evidence?.some((e) => e.chatId === 'water-grp')), false);
    assert.equal(r1.snapshot.proposals.length, 1);
    assert.equal(r1.snapshot.proposals[0].status, 'auto_executed');
    assert.equal(r1.snapshot.proposals[0].isNew, true);
    await store.markProposalSeen(r1.snapshot.proposals[0].id, 0);
    assert.equal(r1.snapshot.counts.progressing, 1);
    assert.equal(r1.snapshot.counts.done, 0);

    // Round 2: new confirmation message arrives -> evolves timeline + appends note to external synced item!
    round = 2;
    const r2 = await engine.runCycle({ days: 3, force: false });
    assert.ok(r2.evolvedCount >= 1);
    assert.ok(appendedNotes.length >= 1);
    const evolvedProp = r2.snapshot.proposals[0];
    assert.ok(evolvedProp.evidence.some((e) => e.id === 'x-done'));
    assert.match(evolvedProp.payload.resolutionNote, /已发/);
    assert.equal(evolvedProp.status, 'auto_resolved');
    assert.equal(evolvedProp.isNew, false);
    assert.equal(evolvedProp.messageUpdateCount, 1);
    await store.markProposalSeen(evolvedProp.id, 0);
    assert.equal((await store.getProposal(evolvedProp.id)).seenUpdateCount, 0);
    await store.markProposalSeen(evolvedProp.id, 1);
    assert.equal((await store.getProposal(evolvedProp.id)).seenUpdateCount, 1);
    assert.equal(r2.snapshot.counts.progressing, 0);
    assert.equal(r2.snapshot.counts.done, 1);
    assert.equal(evolvedProp.payload.completionSyncPending, false);
    assert.equal(appendedNotes.some((entry) => entry.completed && entry.noteLine.startsWith('[已完成]')), true);

    for (const connector of ['calendar', 'notes', 'reminders']) {
      const { inserted: [manual] } = await store.upsertProposals([{
        dedupKey: `manual-completion-${connector}`, kind: 'reminder_todo', title: '手动完成测试',
      }]);
      await store.updateProposal(manual.id, { status: 'approved', externalRef: { connector, externalId: connector } });
      failCompletion = true;
      const failed = await engine.resolveProposal(manual.id);
      assert.equal(failed.proposal.status, 'auto_resolved');
      assert.equal(failed.proposal.payload.completionSyncPending, true);
      assert.ok((await store.listProposals({ completionSyncPending: true })).some((item) => item.id === manual.id));
      failCompletion = false;
      const retried = await engine.resolveProposal(manual.id);
      assert.equal(retried.proposal.payload.completionSyncPending, false);
      assert.match(appendedNotes.at(-1).noteLine, /已由你手动标记完成/);
      assert.equal(appendedNotes.at(-1).externalId, connector);
      const before = appendedNotes.length;
      await engine.resolveProposal(manual.id);
      assert.equal(appendedNotes.length, before);
      await store.deleteProposal(manual.id);
    }

    // Dismiss with blacklistChat learns ignored pattern & blacklists chat
    const prop2 = await store.upsertProposals([{
      dedupKey: 'noise-to-block',
      kind: 'reminder_todo',
      confidence: 0.75,
      title: '测试噪声群消息',
      summary: '噪声',
      payload: { analysisReason: '测试' },
      evidence: [{ id: 'nb1', provider: 'wechat', chatId: 'noisy-grp', chatName: '推广水群', sender: 'A', timestamp: nowSec, text: '看看这个' }],
    }]);
    await engine.dismissProposal(prop2.inserted[0].id, { blacklistChat: true });
    assert.equal(connectors.isBlacklisted('wechat', 'noisy-grp'), true);
    const ignored = await store.listIgnoredPatterns(5);
    assert.ok(ignored.some((i) => i.title === '测试噪声群消息'));

    // Delete permanently removes event and cleans external ref
    await engine.deleteProposal(evolvedProp.id);
    assert.equal(deletedExternal.includes('ext-100'), true);
    assert.equal(await store.getProposal(evolvedProp.id), null);

    // Strict single-chat boundary: DIFFERENT chats NEVER merge even if sharing keywords
    const crossChatSeparated = consolidateSimilarMatters([
      {
        dedupKey: 'k-wx',
        kind: 'reminder_todo',
        confidence: 0.78,
        title: 'v2.6 版本上线测试跟进',
        summary: '研发微信群确认本周完成灰度测试。',
        evidence: [{ id: 'w1', provider: 'wechat', chatId: 'wx-dev', chatName: '研发群', sender: '张三', timestamp: nowSec - 400, text: '周四灰度上线' }],
      },
      {
        dedupKey: 'k-wa',
        kind: 'calendar_event',
        confidence: 0.88,
        title: 'v2.6 版本上线发布部署会议',
        summary: 'WhatsApp 客户群确认 v2.6 版本上线排期。',
        evidence: [{ id: 'wa1', provider: 'whatsapp', chatId: 'wa-client', chatName: 'Client Ops', sender: 'Alex', timestamp: nowSec - 200, text: 'Deploy v2.6 release on Thursday' }],
      },
    ]);
    assert.equal(crossChatSeparated.length, 2);
    assert.equal(shareChatIdentity(crossChatSeparated[0], crossChatSeparated[1]), false);

    // Same chat + identical strong topic DOES consolidate while freezing original title & summary
    const sameChatConsolidated = consolidateSimilarMatters([
      {
        dedupKey: 'k-s1',
        kind: 'reminder_todo',
        confidence: 0.78,
        title: 'v2.6 版本上线测试跟进',
        summary: '原始核心描述不应被修改',
        evidence: [{ id: 's1', provider: 'wechat', chatId: 'wx-dev', chatName: '研发群', sender: '张三', timestamp: nowSec - 400, text: '周四灰度上线' }],
      },
      {
        dedupKey: 'k-s2',
        kind: 'calendar_event',
        confidence: 0.88,
        title: 'v2.6 版本上线最终排期确认',
        summary: '被覆盖掉的新长描述不应替换原标题与原描述',
        evidence: [{ id: 's2', provider: 'wechat', chatId: 'wx-dev', chatName: '研发群', sender: '李四', timestamp: nowSec - 200, text: 'v2.6 排期周四晚 8 点' }],
      },
    ]);
    assert.equal(sameChatConsolidated.length, 1);
    assert.equal(sameChatConsolidated[0].title, 'v2.6 版本上线测试跟进');
    assert.equal(sameChatConsolidated[0].summary, '原始核心描述不应被修改');
    assert.equal(sameChatConsolidated[0].evidence.length, 2);

    // Append-Only timeline: NEVER splice older historical timestamps into middle of existing timeline
    const appended = appendEvidenceChronologically(
      [
        { id: 't1', provider: 'wechat', chatId: 'c', chatName: 'G', sender: 'A', timestamp: 1000, text: 'first' },
        { id: 't2', provider: 'wechat', chatId: 'c', chatName: 'G', sender: 'B', timestamp: 2000, text: 'second' },
      ],
      [
        { id: 't-old', provider: 'wechat', chatId: 'c', chatName: 'G', sender: 'C', timestamp: 1500, text: 'older mid insert rejected' },
        { id: 't3', provider: 'wechat', chatId: 'c', chatName: 'G', sender: 'D', timestamp: 2500, text: 'new bottom append' },
      ],
    );
    assert.deepEqual(appended.map((e) => e.id), ['t1', 't2', 't3']);

    // Unrelated Chinese matters sharing date/filler words must NOT falsely merge
    const separated = consolidateSimilarMatters([
      {
        dedupKey: 'u1',
        kind: 'reminder_todo',
        confidence: 0.85,
        title: '今天下午和张总确认报价',
        summary: '今天下午在销售群和张总确认软件授权报价方案。',
        evidence: [{ id: 's-u1', provider: 'wechat', chatId: 'same-grp', chatName: '业务群', sender: '张总', timestamp: nowSec - 500, text: '今天下午确认报价' }],
      },
      {
        dedupKey: 'u2',
        kind: 'calendar_event',
        confidence: 0.86,
        title: '今天下午安排研发架构评审',
        summary: '今天下午同步微前端架构升级与数据库迁移计划。',
        evidence: [{ id: 's-u2', provider: 'wechat', chatId: 'same-grp', chatName: '业务群', sender: '李工', timestamp: nowSec - 300, text: '今天下午安排架构评审' }],
      },
    ]);
    assert.equal(separated.length, 2);

    // AI mergeIntoId decoding & detachEvidenceItem workflow
    const existingSeed = await store.upsertProposals([{
      dedupKey: 'seed-cross',
      kind: 'reminder_todo',
      confidence: 0.88,
      title: '核对客户合同附件并安排盖章',
      summary: '微信合同群已收到初稿，待进一步确认。',
      payload: { analysisReason: '合同签署跟进' },
      evidence: [
        { id: 'ev-a', provider: 'wechat', chatId: 'c1', chatName: '合同群', sender: '法务', timestamp: nowSec - 600, text: '合同初稿已发出' },
        { id: 'ev-b', provider: 'whatsapp', chatId: 'c2', chatName: 'Client Legal', sender: 'Sam', timestamp: nowSec - 120, text: 'Please confirm appendix B' },
      ],
    }]);
    const seededProp = existingSeed.inserted[0];
    const decodedAi = decodeGatekeeperResponse(JSON.stringify({
      ignoredNoiseCount: 1,
      dropped: [{ ref: 2, reason: '群内开玩笑 @我，非实际任务' }],
      events: [{
        mergeIntoId: seededProp.id,
        kind: 'reminder_todo',
        status: 'progressing',
        title: '完成客户合同附件 B 复核与用印',
        analysisReason: 'WhatsApp 客户侧确认需要补充附件 B，与微信合同群推进同一签约流程。',
        summary: '合同初稿已在微信发出，WhatsApp 客户侧要求确认附件 B 后用印。',
        refs: [1],
      }],
    }), [
      { id: 'ev-c', provider: 'whatsapp', chatId: 'c2', chatName: 'Client Legal', sender: 'Sam', timestamp: nowSec - 60, text: 'Signed PDF ready soon' },
      { id: 'ev-d', provider: 'wechat', chatId: 'c1', chatName: '合同群', sender: '小赵', timestamp: nowSec - 30, text: '@Carlton 请客喝奶茶哈哈' },
    ], new Set([seededProp.id]));
    assert.equal(decodedAi.events.length, 1);
    assert.equal(decodedAi.events[0].mergeIntoId, seededProp.id);
    assert.equal(decodedAi.dropped.length, 1);
    assert.match(decodedAi.dropped[0].reason, /玩笑/);

    // scanRadar filters blacklisted chats BEFORE applying maxChats cap
    const radarRes = await scanRadar({
      maxChats: 1,
      isBlacklisted: (_p, cid) => cid === 'bl-chat',
      getWechat: () => ({
        readyAt: 'wx1',
        account: 'self-wx',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Carlton' }),
          conversations: async () => ({
            chats: [
              { id: 'bl-chat', name: '广告群', isGroup: true, lastMessageTime: nowSec - 10 },
              { id: 'real-chat', name: '项目交付群', isGroup: true, lastMessageTime: nowSec - 20 },
            ],
          }),
          messages: async (id) => ({
            ok: true,
            messages: [{ id: `m-${id}`, fromMe: false, senderName: 'PM', timestamp: nowSec - 15, type: 'chat', body: '@Carlton 请确认今天发布时间' }],
          }),
        },
      }),
    });
    assert.equal(radarRes.skippedBlacklist, 1);
    assert.equal(radarRes.items.length, 1);
    assert.equal(radarRes.items[0].chatId, 'real-chat');
    assert.equal(radarRes.items[0].category, 'mentions');

    // Legacy schema mismatch detection + string refs extraction
    const mismatchOut = decodeGatekeeperResponse('{"conclusions":[{"text":"c","refs":[1]}],"todos":[{"text":"t","refs":[1]}]}', [{ id: 'ev-1', provider: 'wechat', chatId: 'c1', chatName: '群', sender: 'A', timestamp: nowSec, text: 'hi' }]);
    assert.equal(mismatchOut.schemaMismatch, true);
    const wrappedOut = decodeGatekeeperResponse('分析完成如下：\n```json\n{"events":[{"kind":"reminder_todo","title":"处理报价单","summary":"需要核对并回复","refs":["1"]}]}\n```', [{ id: 'ev-1', provider: 'wechat', chatId: 'c1', chatName: '群', sender: 'A', timestamp: nowSec, text: 'hi' }]);
    assert.equal(wrappedOut.events.length, 1);

    // Trace state captures source heartbeats, 6 pipeline stages, progressPct, and does NOT bloat with idle skips
    engine.recordSourceSignal({ provider: 'wechat', reason: 'db-change', chatId: 'g1', chatName: '核心客户合同群' });
    const traceAfter = await engine.getTraceState();
    assert.equal(traceAfter.heartbeats.wechat.lastChatName, '核心客户合同群');
    assert.ok(traceAfter.traces.length >= 1);
    assert.equal(traceAfter.traces[0].stages.length, 6);
    assert.equal(traceAfter.traces[0].progressPct, 100);
    const beforeIdleCount = traceAfter.traces.length;
    const idleRun = await engine.runCycle({ days: 3, force: false });
    assert.equal(idleRun.skipped, true);
    const traceAfterIdle = await engine.getTraceState();
    assert.equal(traceAfterIdle.traces.length, beforeIdleCount);
    assert.ok(Array.isArray(traceAfterIdle.recentSkipped) && traceAfterIdle.recentSkipped.length >= 1);
    assert.equal(traceAfterIdle.recentSkipped[0].status, 'skipped');
    assert.equal(traceAfterIdle.recentSkipped[0].progressPct, 100);
    assert.match(traceAfterIdle.lastSkipNote, /无有效新增消息/);
    const persistedTraces = await store.listTraces(10);
    assert.ok(persistedTraces.length >= 1);

    const detached = await engine.detachEvidenceItem(seededProp.id, { itemId: 'ev-b', provider: 'whatsapp', chatId: 'c2', splitToNew: true });
    assert.equal(detached.ok, true);
    assert.equal(detached.proposal.evidence.length, 1);
    assert.ok(detached.created?.id);
    assert.equal(detached.created.evidence.length, 1);

    // MCP tools still work seamlessly
    assert.ok(TOOLS.some((t) => t.name === 'list_assistant_proposals'));
    const mcpProps = await executeMcpTool('list_assistant_proposals', { status: 'all' }, {
      registry: { list: () => [], assistantProposals: (opts) => store.listProposals(opts), assistantBriefing: () => null },
      publicMessage: (m) => m,
    });
    assert.ok(Array.isArray(mcpProps.proposals));

    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Strict self-relevance customPrompt blocks unmentioned third-party group todos and promo spam', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-selfrel-'));
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), {
      runScript: async () => ({}),
    });
    const prompt = '重点关注真实工作任务。一定是和我相关的，比如群消息@我的，我做了应答和回复的，我参与的，其余的一律不属于我的。';
    connectors.updatePreferences({ customPrompt: prompt });
    assert.equal(wantsStrictSelfRelevance(prompt), true);

    const nowSec = Math.floor(Date.now() / 1000);
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ models: [], defaultId: '' }), get: () => null },
      getWechat: () => ({
        readyAt: 'wx-rel',
        account: 'wxid_carlton',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'CarltonXu' }),
          conversations: async () => ({
            chats: [
              { id: 'grp-other', name: 'imss 备份', isGroup: true, lastMessageTime: nowSec - 10 },
              { id: 'dm-promo', name: '乐乐老师', isGroup: false, lastMessageTime: nowSec - 20 },
              { id: 'grp-mine', name: 'OnePro 项目群', isGroup: true, lastMessageTime: nowSec - 30 },
            ],
          }),
          messages: async (id) => {
            if (id === 'grp-other') {
              return {
                ok: true,
                messages: [{ id: 'm1', fromMe: false, senderName: 'David', timestamp: nowSec - 10, type: 'chat', body: '@郑凯少David 请确认今天KIO会议排期？' }],
              };
            }
            if (id === 'dm-promo') {
              return {
                ok: true,
                messages: [{ id: 'm2', fromMe: false, senderName: '乐乐老师', timestamp: nowSec - 20, type: 'chat', body: '双12活动大会员永久卡368元本周限时优惠，看看选哪个？' }],
              };
            }
            return {
              ok: true,
              messages: [{ id: 'm3', fromMe: false, senderName: 'Carrol', timestamp: nowSec - 30, type: 'chat', body: '@CarltonXu 请确认下周上线清单' }],
            };
          },
        },
      }),
      getWhatsapp: () => null,
    });

    const res = await engine.runCycle({ days: 3, force: false });
    assert.equal(res.ok, true);
    const all = res.snapshot.proposals;
    assert.equal(all.some((p) => p.evidence?.some((e) => e.chatId === 'grp-other')), false);
    assert.equal(all.some((p) => p.evidence?.some((e) => e.chatId === 'dm-promo')), false);
    assert.equal(all.some((p) => p.evidence?.some((e) => e.chatId === 'grp-mine')), true);
    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gatekeeper supports compact droppedRefs, overlap chunking, and per-chat watermark checkpoints after partial timeout', async () => {
  const msgs = Array.from({ length: 20 }, (_, i) => ({
    id: `msg-${i + 1}`,
    provider: 'wechat',
    chatId: 'big-chat',
    chatName: '大群',
    sender: 'Member',
    timestamp: 1000 + i,
    text: `第 ${i + 1} 条讨论：项目迁移计划确认内容 ${'详情'.repeat(40)}`,
  }));
  const chunks = chunkBucketForModel(msgs, [{ text: '前置消息' }], { maxChars: 1400, maxMessages: 8, overlap: 2 });
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].contextMessages[0].text, '前置消息');
  assert.equal(chunks[1].contextMessages.length, 2);
  assert.equal(chunks[1].contextMessages[0].id, chunks[0].newMessages.at(-2).id);
  assert.equal(chunks[1].contextMessages[1].id, chunks[0].newMessages.at(-1).id);

  const compact = decodeGatekeeperResponse(
    JSON.stringify({
      ignoredNoiseCount: 4,
      droppedRefs: [1, 2, 3, 4],
      droppedSamples: [{ ref: 2, reason: '纯闲聊' }],
      events: [{ kind: 'reminder_todo', title: '确认合同签署', summary: '需要今天完成确认', refs: [5] }],
    }),
    msgs.slice(0, 6),
  );
  assert.equal(compact.events.length, 1);
  assert.equal(compact.ignoredNoiseCount, 4);
  assert.equal(compact.dropped.length, 4);
  assert.equal(compact.dropped.find((d) => d.ref === 2).reason, '纯闲聊');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-perchat-wm-'));
  const origFetch = global.fetch;
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), { runScript: async () => ({}) });
    const seenChatsByCycle = [];
    let failChatB = true;

    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      const userData = JSON.parse(body.input[1].content);
      const chatName = userData.chatInfo?.chatName;
      seenChatsByCycle.push(chatName);
      if (failChatB && chatName === '超时大群B') {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }
      const reply = JSON.stringify({
        ignoredNoiseCount: 0,
        droppedRefs: [],
        events: [{
          kind: 'reminder_todo',
          title: `${chatName}跟进`,
          summary: `处理 ${chatName} 消息`,
          refs: [1],
        }],
      });
      return new Response(JSON.stringify({ output_text: reply }), { status: 200 });
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: {
        list: () => ({ models: [{ id: 'm1', tested: true }], defaultId: 'm1' }),
        get: () => ({ id: 'm1', type: 'openai', base: 'https://api.openai.com/v1', model: 'gpt-5', tested: true }),
        credentials: () => 'sk-test',
      },
      getWechat: () => ({
        readyAt: 'wx-wm',
        account: 'wx-me',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Me' }),
          conversations: async () => ({
            chats: [
              { id: 'chat-a', name: '稳定群A', isGroup: false, lastMessageTime: nowSec - 10 },
              { id: 'chat-b', name: '超时大群B', isGroup: false, lastMessageTime: nowSec - 20 },
            ],
          }),
          messages: async (id) => ({
            ok: true,
            messages: [{
              id: `msg-${id}`,
              fromMe: false,
              senderName: '张三',
              timestamp: id === 'chat-a' ? nowSec - 10 : nowSec - 20,
              type: 'chat',
              body: `请今日下午前确认 ${id} 的交付安排`,
            }],
          }),
        },
      }),
      getWhatsapp: () => null,
    });

    const cycle1 = await engine.runCycle({ days: 3, force: false });
    assert.equal(cycle1.ok, true);
    assert.equal(cycle1.trace.status, 'degraded');
    assert.ok(seenChatsByCycle.includes('稳定群A'));
    assert.ok(seenChatsByCycle.includes('超时大群B'));

    seenChatsByCycle.length = 0;
    failChatB = false;
    const cycle2 = await engine.runCycle({ days: 3, force: false });
    assert.equal(cycle2.ok, true);
    assert.equal(cycle2.trace.status, 'ok');
    assert.equal(seenChatsByCycle.includes('稳定群A'), false, 'chat-a checkpoint already saved so it must not be re-analyzed');
    assert.deepEqual(seenChatsByCycle, ['超时大群B']);

    seenChatsByCycle.length = 0;
    const cycle3 = await engine.runCycle({ days: 3, force: false });
    assert.equal(cycle3.skipped, true);
    assert.equal(seenChatsByCycle.length, 0);

    await store.close();
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Proactive engine automatically fails over to backup model when primary fails and logs failover in S4 stage', async () => {
  const { openModelStore, resetCircuitBreaker } = require('../src/summary/summary-models');
  resetCircuitBreaker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-proactive-fo-'));
  const origFetch = global.fetch;
  try {
    const store = await openAssistantStore(path.join(dir, 'assistant.db'));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), { runScript: async () => ({}) });
    const storage = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
    const modelStore = openModelStore(path.join(dir, 'models.json'), storage);
    const primary = modelStore.put({ ...modelStore.draft({ name: '主模型', type: 'compatible', base: 'https://primary.test/v1', model: 'gpt-main', key: 'k1' }), tested: true });
    const backup = modelStore.put({ ...modelStore.draft({ name: '备用模型', type: 'compatible', base: 'https://backup.test/v1', model: 'gpt-backup', key: 'k2' }), tested: true });
    modelStore.setFallback(backup.id);

    global.fetch = async (url) => {
      if (url.includes('primary.test')) {
        return new Response(JSON.stringify({ error: { message: 'server error' } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              ignoredNoiseCount: 0,
              droppedRefs: [],
              events: [{ kind: 'reminder_todo', title: '备用模型接管生成待办', summary: '由容灾模型成功研判', refs: [1] }],
            }),
          },
        }],
      }), { status: 200 });
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore,
      getWechat: () => ({
        readyAt: 'wx-fo',
        account: 'wx-me',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'Me' }),
          conversations: async () => ({ chats: [{ id: 'c1', name: '重要客户群', isGroup: false, lastMessageTime: nowSec - 10 }] }),
          messages: async () => ({ ok: true, messages: [{ id: 'm1', fromMe: false, senderName: '客户', timestamp: nowSec - 10, type: 'chat', body: '请今天内确认最终合同报价' }] }),
        },
      }),
      getWhatsapp: () => null,
    });

    const cycle = await engine.runCycle({ days: 3, force: false });
    assert.equal(cycle.ok, true);
    assert.equal(cycle.usedModel, true);
    assert.equal(cycle.insertedCount, 1);
    assert.equal(cycle.snapshot.proposals[0].title, '备用模型接管生成待办');
    assert.match(cycle.trace.stages[1].detail, /扫描 微信 1 群 \/ WhatsApp 0 群/);
    assert.match(cycle.trace.stages[3].detail, /容灾.*备用模型/);
    connectors.updatePreferences({ autopilot: true });
    engine.scheduleLiveCheck(8000, { provider: 'wechat', chatName: 'wx-room' });
    engine.scheduleLiveCheck(8000, { provider: 'whatsapp', chatName: 'wa-room' });
    const pendingState = await engine.getTraceState();
    assert.equal(pendingState.pendingTrigger?.trigger, 'live:both');
    engine.stopAutopilot();
    await store.close();
  } finally {
    resetCircuitBreaker();
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
