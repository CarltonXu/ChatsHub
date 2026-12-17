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

function waitForSignal(signal) {
  let timer;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('未收到测试运行完成信号。')), 5000); });
  return Promise.race([signal, timeout]).finally(() => clearTimeout(timer));
}

test('semantic closure is not downgraded by question or deferral keywords in quoted context', () => {
  for (const text of ['之前还没确认，现在双方已经定案，不用明天再发了', '不是已经电话对齐了吗？']) {
    const decoded = decodeGatekeeperResponse(JSON.stringify({ events: [{
      kind: 'reminder_todo', title: '确认交付方案', refs: [1], status: 'resolved',
      closureReason: '双方已定案，无需继续跟进', awaitingParty: 'none',
    }] }), [{ id: 'closure', provider: 'wechat', chatId: 'project', timestamp: 1000, text }]);
    const event = decoded.events[0];
    assert.equal(event.status, 'auto_resolved');
    assert.equal(event.payload.tracking.awaitingParty, 'none');
    assert.equal(event.payload.tracking.closureEvidenceId, 'closure');
    assert.equal(event.payload.resolutionNote, '双方已定案，无需继续跟进');
  }
});

test('semantic decoding keeps unique ownership and rejects forged targets and invalid refs', () => {
  const evidence = ['方案已交付', '另外，邀请也发过去啦', '纯闲聊'].map((text, index) => ({
    id: `proof-${index}`, provider: 'wechat', chatId: 'project', timestamp: 1000 + index, text,
  }));
  const event = (refs, mergeIntoId = null) => ({ kind: 'reminder_todo', title: '交付方案', refs, mergeIntoId });
  const decoded = decodeGatekeeperResponse(JSON.stringify({
    events: [event([1, 2], 'active'), event([1]), event([3], 'forged'), event([0]), event([4])],
    droppedRefs: [3],
  }), evidence, new Set(['active']));
  assert.equal(decoded.events.length, 1);
  assert.equal(decoded.events[0].mergeIntoId, 'active');
  assert.deepEqual(decoded.events[0].evidence.map((entry) => entry.id), ['proof-0', 'proof-1']);
  assert.deepEqual(decoded.dropped.map((entry) => entry.ref), [3]);
});

test('verified delayed evidence appends once without changing original timeline positions', () => {
  const proof = (id, timestamp) => ({ id, timestamp, provider: 'wechat', chatId: 'project', text: id });
  const existing = [proof('start', 1000), proof('latest', 2000)];
  const incoming = [proof('latest', 2000), proof('delayed', 1500), proof('new', 2500), proof('delayed', 1500)];
  const merged = appendEvidenceChronologically(existing, incoming, 60, { allowDelayed: true });
  assert.deepEqual(merged.map((entry) => entry.id), ['start', 'latest', 'delayed', 'new']);
  assert.deepEqual(merged.map((entry) => entry.ref), [1, 2, 3, 4]);
  assert.deepEqual(appendEvidenceChronologically(merged, incoming, 60, { allowDelayed: true }), merged);
  assert.deepEqual(appendEvidenceChronologically(existing, incoming).map((entry) => entry.id), ['start', 'latest', 'new']);
});

test('consolidation keeps progressing status and tracking consistent without replacing original text', () => {
  const [merged] = consolidateSimilarMatters([
    { dedupKey: 'same', title: '原始标题', summary: '原始摘要', status: 'pending', evidence: [] },
    { dedupKey: 'same', title: '新标题', summary: '新摘要', status: 'progressing', evidence: [],
      payload: { tracking: { awaitingParty: 'other' } } },
  ]);
  assert.equal(merged.status, 'progressing');
  assert.equal(merged.payload.tracking.awaitingParty, 'other');
  assert.equal(merged.title, '原始标题');
  assert.equal(merged.summary, '原始摘要');
});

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
      evidence: [{ chatName: '财务群', sender: '王会计', timestamp: 1700000000, text: '请核对发票' },
        { chatName: '内部私聊', text: '内部审批备注', localOnly: true }],
    });
    assert.equal(fs.existsSync(refMd.filePath), true);
    assert.doesNotMatch(fs.readFileSync(refMd.filePath, 'utf8'), /内部审批备注/);

    await manager.appendOutcomeNote(refMd, '[已完成] 报销已入账');
    assert.match(fs.readFileSync(refMd.filePath, 'utf8'), /报销已入账/);

    const undoRes = await manager.undo(refMd);
    assert.equal(undoRes.removed, true);
    assert.equal(fs.existsSync(refMd.filePath), false);

    const reloaded = createConnectorManager(cfg, { platform: 'darwin' });
    assert.equal(reloaded.status().customPrompt, '只关注客户交付与财务发票，其余闲聊全部跳过。');
    assert.ok(reloaded.status().defaultCustomPrompt.includes('个人相关性'));
    assert.equal(reloaded.isBlacklisted('wechat', 'spam-group'), true);

    reloaded.updatePreferences({ blacklistRemoveKey: 'wechat:spam-group' });
    assert.equal(reloaded.isBlacklisted('wechat', 'spam-group'), false);

    // Legacy untouched default prompt automatically upgrades to the refined 3-point default
    const legacyCfg = path.join(dir, 'legacy-connectors.json');
    fs.writeFileSync(legacyCfg, JSON.stringify({
      customPrompt: '重点关注真实的工作任务、项目排期、合同报价变更、客户跟进、以及需要我本人回复或承诺交付的事项。群内日常闲聊、玩笑、抢红包、拼单、纯表情互动以及寒暄请全部忽略，不要作为待办。',
    }));
    const upgraded = createConnectorManager(legacyCfg, { platform: 'darwin' });
    assert.equal(upgraded.status().customPrompt, upgraded.status().defaultCustomPrompt);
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
              base.push({ id: 'x-unrelated', fromMe: true, senderName: '我', timestamp: nowSec - 70, type: 'chat', body: '培训用报价表模板已发，请查收！' });
              base.push({ id: 'x-done', fromMe: true, senderName: '我', timestamp: nowSec - 60, type: 'chat', body: '报价表已发，请查收！', quote: { targetId: 'x1' } });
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
    assert.equal(evolvedProp.evidence.some((entry) => entry.id === 'x-unrelated'), false);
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

test('workbench recognises the WeChat group alias and native @self flag before strict filtering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-mentions-'));
  const previousFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ customPrompt: '只关注与我相关、群消息@我的事项。' });
    const fixture = [
      { id: 'alias', body: '@万博-徐兴壮\u2005 对象存储已验证大文件上传', senderName: '测试同事', timestamp: now - 5 },
      { id: 'native', body: '@旧群昵称\u2005 @另一同事\u2005 请跟进卡数扩容', mentionedMe: true, senderName: '测试同事', timestamp: now - 4 },
      { id: 'other', body: '@万博-徐兴壮助理\u2005 请跟进另一个事项', senderName: '测试同事', timestamp: now - 3 },
    ];
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'mention-model' }), get: () => ({ id: 'mention-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'opaque-scope-hash', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: 'CarltonXu' }),
        conversations: async (_limit, _offset, options) => {
          assert.equal(options.refresh, true);
          return { chats: [{ id: 'fixture@chatroom', name: '项目群', isGroup: true }] };
        },
        messages: async () => ({ ok: true, chat: { selfName: '万博-徐兴壮' }, messages: fixture }),
      } }),
    });
    let input;
    global.fetch = async (_url, options) => {
      input = JSON.parse(JSON.parse(options.body).input[1].content);
      return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [], droppedRefs: [1, 2, 3],
        droppedSamples: [{ ref: 2, reason: '未@我且我未参与该话题' }] }) }));
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(result.trace.status, 'ok');
    assert.deepEqual(input.chatInfo.myNames, ['万博-徐兴壮', 'CarltonXu']);
    assert.deepEqual(input.newMessages.map(({ id, mentionsMe }) => [id, mentionsMe]), [['alias', true], ['native', true], ['other', false]]);
    assert.equal(result.insertedCount, 0, 'mention evidence does not force the creation of a task');
    assert.match(result.trace.stages[3].dropped.find((entry) => entry.ref === 2).reason, /已识别为 @你/);
  } finally {
    global.fetch = previousFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench rechecks an all-dropped reply batch against an earlier personal mention across the watermark', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-mention-followup-'));
  const previousFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const messages = [{ id: 'mention', body: '@群昵称\u2005 华为军团 8 卡申请了 5 卡的 License，需要扩 3 卡', senderName: '同事甲', timestamp: now - 120 }];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ customPrompt: '只关注与我相关的事项，群消息@我或我参与的才分析。' });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'personal-context-model' }), get: () => ({ id: 'personal-context-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '我' }),
        conversations: async () => ({ chats: [{ id: 'license@chatroom', name: '项目群', isGroup: true }] }),
        messages: async () => ({ ok: true, chat: { selfName: '群昵称' }, messages }),
      } }),
    });
    const reply = (body) => new Response(JSON.stringify({ output_text: JSON.stringify(body) }));
    let contextualPasses = 0;
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      if (data.reviewCandidates) return reply({ decisions: [{ candidate: 1, mergeIntoId: null, refs: [1, 2], status: 'pending' }] });
      if (data.contextualReview) {
        contextualPasses++;
        assert.deepEqual(data.personalContextAnchors.map(({ id, mentionsMe }) => [id, mentionsMe]), [['mention', true]]);
        assert.deepEqual(data.newMessages.map(({ id, mentionsMe }) => [id, mentionsMe]), [['check', false], ['clarify', false], ['ack', false]]);
        return reply({ events: [{ kind: 'reminder_todo', title: '核对华为军团 License 的申请卡数', summary: '核查实际申请卡数是否需要扩容',
          mergeIntoId: null, contextAnchorId: 'mention', refs: [1, 2], confidence: 0.97 }], droppedRefs: [3] });
      }
      return reply({ events: [], droppedRefs: data.newMessages.map((entry) => entry.ref) });
    };
    assert.equal((await engine.runCycle({ force: true })).insertedCount, 0, 'old mention alone is not replayed as a new task');
    messages.push({ id: 'check', body: '我申请的是 8 卡呢，我看一眼', senderName: '同事乙', timestamp: now - 60 },
      { id: 'clarify', body: '不是Antel，是华为云军团的', fromMe: true, timestamp: now - 50 },
      { id: 'ack', body: '哦哦', senderName: '同事乙', timestamp: now - 40 });
    const result = await engine.runCycle({ force: true });
    assert.equal(contextualPasses, 1);
    assert.equal(result.insertedCount, 1);
    assert.deepEqual(result.snapshot.proposals[0].evidence.map((entry) => entry.id), ['mention', 'check', 'clarify']);
    assert.equal(result.snapshot.proposals[0].status, 'pending');
    assert.deepEqual(result.trace.stages[3].dropped.map((entry) => entry.ref), [3]);
    assert.equal((await engine.runCycle({ force: true })).skipped, true);
  } finally {
    global.fetch = previousFetch;
    await store.close();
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
      if (userData.crossChatReview) return new Response(JSON.stringify({ output_text: '{"matches":[],"deferredRefs":[]}' }));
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

test('workbench uses one semantic decision, routes paraphrases, and freezes closed cards even during a scan', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-review-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const chatId = 'project@chatroom';
    const evidence = (id, text) => ({ id, text, timestamp: now - 600, provider: 'wechat', chatId, sender: '王工' });
    const { inserted: [contract, release, signing] } = await store.upsertProposals([
      { dedupKey: 'contract', title: '核对采购合同附件', summary: '法务等待附件 B 复核', evidence: [evidence('anchor-a', '请核对采购合同附件 B')] },
      { dedupKey: 'release', title: '确认移动端上线日期', summary: '确认审核进度', evidence: [evidence('anchor-b', '移动端等待审核')] },
      { dedupKey: 'signing', title: '采购合同盖章排期', summary: '等待办公室安排盖章时间', evidence: [evidence('anchor-d', '办公室会另行通知盖章时间')] },
    ]);
    const mailbox = [
      { id: 'anchor-a', body: '请核对采购合同附件 B', timestamp: now - 600 },
      { id: 'new-a', body: 'B 表已审核，等法务确认', timestamp: now - 90, quote: { targetId: 'anchor-a' } },
      { id: 'noise', body: '明天采购部团建地点改到北门', timestamp: now - 80 },
      { id: 'new-b', body: '移动端审核通过，安排上线', timestamp: now - 70 },
      { id: 'new-c', body: '给财务递交差旅报销单', timestamp: now - 60 },
      { id: 'new-a2', body: '采购合同附件已交法务复核', timestamp: now - 55 },
      { id: 'vague', body: '发了，请查收', timestamp: now - 53 },
      { id: 'shared', body: '采购合同今天有进展', timestamp: now - 50 },
      { id: 'shifted', body: '另外，工牌已发，请查收', timestamp: now - 48, quote: { targetId: 'anchor-a' } },
    ];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const engine = createProactiveEngine({
      assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'review-model' }), get: () => ({ id: 'review-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ readyAt: 'wx-fixture', account: 'fixture', service: {
        ready: () => true, profile: async () => ({ name: '测试者' }),
        conversations: async () => ({ chats: [{ id: chatId, name: '多主题项目群', isGroup: true, lastMessageTime: now }] }),
        messages: async () => ({ ok: true, messages: mailbox.map((message) => ({ ...message, type: 'chat', senderName: '王工' })) }),
      } }),
    });
    await store.setWatermark('proactive_last_ts_v3', now - 100);
    const reply = (body) => new Response(JSON.stringify({ output_text: JSON.stringify(body) }), { status: 200 });
    const event = (title, refs, extra = {}) => ({ title, refs, kind: 'reminder_todo', ...extra });
    let reviewCalls = 0;
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      if (!data.reviewCandidates) {
        reviewCalls++;
        assert.ok(data.existingChatEvents.some((entry) => entry.id === contract.id && entry.summary === contract.summary && entry.evidence[0].id === 'anchor-a'));
        assert.ok(data.contextMessages.some((entry) => entry.id === 'anchor-a' && entry.ref === undefined));
        await engine.resolveProposal(release.id, '扫描途中手动完结');
        return reply({ events: [event('移动端可上线', [3], { mergeIntoId: release.id }),
          event('跟进 B 表', [1, 5], { mergeIntoId: contract.id, status: 'progressing', outcomeNote: '附件 B 已交法务复核' }),
          event('递交差旅报销单', [4]), event('伪造目标不能变新卡', [2], { mergeIntoId: 'missing' })], droppedRefs: [2, 6, 7, 8] });
      }
      assert.fail('同会话不应额外请求关联复核');
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(reviewCalls, 1);
    assert.equal(result.insertedCount, 1);
    assert.equal(result.evolvedCount, 1);
    const updated = await store.getProposal(contract.id);
    assert.equal(updated.title, contract.title);
    assert.equal(updated.summary, contract.summary);
    assert.deepEqual(updated.evidence.map((entry) => entry.id), ['anchor-a', 'new-a', 'new-a2']);
    assert.equal(updated.messageUpdateCount, 2);
    assert.equal(updated.status, 'progressing');
    assert.deepEqual(await store.getProposal(signing.id), signing);
    const frozen = await store.getProposal(release.id);
    assert.equal(frozen.status, 'auto_resolved');
    assert.deepEqual(frozen.evidence.map((entry) => entry.id), ['anchor-b']);
    mailbox.push({ id: 'late', body: '补发移动端上线结果', timestamp: now - 20, quote: { targetId: 'anchor-b', text: '移动端等待审核' } });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      assert.ok(data.existingChatEvents.some((entry) => entry.id === release.id && entry.status === 'auto_resolved'));
      if (data.reviewCandidates) return reply({ decisions: [{ candidate: 1, mergeIntoId: null, refs: [1], status: 'pending' }] });
      return reply({ events: [event('再追踪移动端上线', [1], { mergeIntoId: release.id }), event('试图换标题另开一条', [1])] });
    };
    const later = await engine.runCycle({ force: true });
    assert.equal(later.trace.status, 'ok');
    assert.equal(later.insertedCount, 0);
    assert.deepEqual(await store.getProposal(release.id), frozen);
    await assert.rejects(engine.reanalyzeProposal(release.id, { instruction: '尝试重新研判' }), /已完结/);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench follows delayed troubleshooting and screenshots without accepting unrelated or stale photos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-screenshot-followup-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const chatId = 'openlab@chatroom';
    const report = '环境上有几个问题，帮忙看下\n1.发布模型服务时，点击开始测试提示测试失败\n2.已发布的模型到了下架时间还没有下架\n3.用模板部署时提示地域数据加载失败';
    const { inserted: [proposal] } = await store.upsertProposals([{
      dedupKey: 'openlab-report', title: '排查 OpenLab 环境三个问题并反馈', summary: '排查环境并反馈',
      evidence: [{ id: 'report', provider: 'wechat', chatId, chatName: 'OpenLab', sender: 'kimi', timestamp: now - 4400, text: report }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 4400);
    const messages = [
      { id: 'report', body: report, senderName: 'kimi', timestamp: now - 4400 },
      { id: 'suggest', body: '发布模型服务时提示测试失败，可以再次点击测试。', fromMe: true, timestamp: now - 3900 },
      { id: 'request', body: '第二个，和第三个，可以截图看下吗？', fromMe: true, timestamp: now - 2800 },
      { id: 'retry', body: '我点了几次重新测试，也是提示失败', senderName: 'kimi', timestamp: now - 1900 },
      { id: 'wait', body: '好的，稍等', senderName: 'kimi', timestamp: now - 1899 },
      ...['screenshot-a', 'screenshot-b', 'screenshot-c'].map((id) => ({ id, type: 'image', senderName: 'kimi', timestamp: now - 1100 })),
      { id: 'other-image', type: 'image', senderName: '其他成员', timestamp: now - 1099 },
      { id: 'late-image', type: 'image', senderName: 'kimi', timestamp: now - 999 },
    ];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'screenshots-model' }), get: () => ({ id: 'screenshots-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ readyAt: 'fixture', account: 'fixture', service: { ready: () => true, profile: async () => ({ name: '我' }),
        conversations: async () => ({ chats: [{ id: chatId, name: 'OpenLab', isGroup: true }] }),
        messages: async () => ({ ok: true, messages: messages.map((entry) => ({ type: 'chat', ...entry })) }),
      } }),
    });
    const reply = (data) => new Response(JSON.stringify({ output_text: JSON.stringify(data) }));
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      const proof = (id, props = {}) => ({ ref: byId.get(id).ref, excerpt: byId.get(id).text, ...props });
      const others = proof('other-image', { contextId: 'request' });
      const late = proof('late-image', { contextId: 'request' });
      const updates = [proof('suggest', { subject: '发布模型服务' }), proof('request', { contextId: 'report' }), proof('retry', { contextId: 'suggest' }),
        ...['screenshot-a', 'screenshot-b', 'screenshot-c'].map((id) => proof(id, { contextId: 'request' }))];
      assert.equal(byId.get('screenshot-a').type, 'image');
      assert.equal(byId.get('screenshot-a').text, '[图片]');
      const refs = updates.map((entry) => entry.ref);
      if (!data.reviewCandidates) return reply({ droppedRefs: [byId.get('wait').ref, others.ref, late.ref], events: [
        { kind: 'reminder_todo', title: '继续排查', mergeIntoId: proposal.id, refs, status: 'progressing', outcomeNote: '重试仍失败，已收到待检查截图' },
      ] });
      assert.fail('同会话不应额外请求关联复核');
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(result.trace.status, 'ok');
    assert.equal(result.insertedCount, 0);
    assert.equal(result.evolvedCount, 1);
    const updated = await store.getProposal(proposal.id);
    assert.deepEqual(updated.evidence.map((entry) => entry.id), ['report', 'suggest', 'request', 'retry', 'screenshot-a', 'screenshot-b', 'screenshot-c']);
    assert.equal(updated.messageUpdateCount, 6);
    assert.equal(updated.status, 'progressing');
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unquoted dialogue links clarification and answers to the original card without accepting topic changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-dialogue-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'handoff@chatroom';
    const question = { id: 'question', body: '徐哥，今晚要搞 AnyBackup 的交付不？', senderName: '都乐', timestamp: now - 120 };
    const clarification = { id: 'clarification', body: '什么意思乐哥', fromMe: true, timestamp: now - 110 };
    const bridgeQuestion = { id: 'bridge-question', body: '那 AnyBackup 是今晚正式交付，还是先检查环境？', fromMe: true, timestamp: now - 105 };
    const answer = { id: 'answer', body: '今晚只先看环境，明早再交', senderName: '都乐', timestamp: now - 100 };
    const continuation = { id: 'continuation', body: '备份数据也一起移到备用区', senderName: '都乐', timestamp: now - 95 };
    const shift = { id: 'shift', body: '另外，客户账号登录不进去', senderName: '其他同事', timestamp: now - 90 };
    const unrelated = { id: 'unrelated', body: '那我跟他们一起看看吧', fromMe: true, timestamp: now - 80 };
    const messages = [question, clarification, bridgeQuestion];
    const { inserted: [proposal] } = await store.upsertProposals([{
      dedupKey: 'delivery-dialogue', title: '确认今晚是否交付',
      evidence: [{ id: question.id, provider: 'wechat', chatId, sender: question.senderName, timestamp: question.timestamp, text: question.body }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', question.timestamp);
    const engine = createProactiveEngine({ assistantStore: store, connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: { list: () => ({ defaultId: 'dialogue-model' }), get: () => ({ id: 'dialogue-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true,
        conversations: async () => ({ chats: [{ id: chatId, isGroup: true }] }),
        messages: async () => ({ ok: true, messages }),
      } }),
    });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      const proof = (message, anchor, relation) => ({ ref: byId.get(message.id).ref, excerpt: message.body, contextId: anchor.id, contextExcerpt: anchor.body, relation });
      const links = byId.has(clarification.id) ? [proof(clarification, question, 'clarification')]
        : [{ ...proof(answer, bridgeQuestion, 'answer'), subject: 'AnyBackup' }, proof(continuation, answer, 'continuation'), proof(unrelated, answer, 'next_step')];
      const refs = links.filter((link) => link.ref !== byId.get(unrelated.id)?.ref).map((link) => link.ref);
      const droppedRefs = [bridgeQuestion.id, shift.id, unrelated.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
      const body = data.reviewCandidates ? { decisions: [{ candidate: 1, mergeIntoId: proposal.id, refs, links, status: 'resolved', outcomeNote: '假设模型误判已经结束' }] }
        : { events: [{ kind: 'reminder_todo', mergeIntoId: proposal.id, title: '交付跟进', refs,
          status: byId.has(answer.id) ? 'progressing' : 'pending' }], droppedRefs };
      return new Response(JSON.stringify({ output_text: JSON.stringify(body) }));
    };
    assert.equal((await engine.runCycle({ force: true })).evolvedCount, 1);
    const withQuestion = await store.getProposal(proposal.id);
    assert.equal(withQuestion.status, 'pending');
    assert.doesNotMatch(withQuestion.payload.resolutionNote, /已经结束/);
    assert.deepEqual(withQuestion.evidence.map((entry) => [entry.id, !!entry.localOnly]), [['question', false], ['clarification', false]]);

    messages.push(answer, continuation, shift, unrelated);
    const followup = await engine.runCycle({ force: true });
    assert.equal(followup.insertedCount, 0);
    assert.equal(followup.evolvedCount, 1);
    const updated = await store.getProposal(proposal.id);
    assert.equal(updated.status, 'progressing');
    assert.doesNotMatch(updated.payload.resolutionNote, /已经结束/);
    assert.deepEqual(updated.evidence.map((entry) => entry.id), ['question', 'clarification', 'answer', 'continuation']);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench display IDs survive source reconnects and API scope filtering precedes pagination', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-workbench-id-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const shared = { id: 'message', provider: 'wechat', connection: 'old-session', sourceId: 'account-source', chatId: 'project' };
    const { inserted: [card] } = await store.upsertProposals([{ dedupKey: 'visible', evidence: [shared] },
      { dedupKey: 'mixed', evidence: [shared, { ...shared, sourceId: 'other-account' }] },
      { dedupKey: 'unknown', evidence: [{ ...shared, sourceId: null }] }]);
    assert.match(card.displayId, /^CH[A-F0-9]{32}$/);
    assert.equal(await store.updateProposal(card.id, { status: 'progressing' }, { expected: card, canUpdate: () => false }), null);
    assert.equal((await store.getProposal(card.id)).status, card.status);
    const updated = await store.updateProposal(card.id, { status: 'progressing', title: '更新标题' });
    assert.equal(await store.updateProposal(card.id, { status: 'dismissed' }, { expected: card, canUpdate: () => true }), null);
    assert.equal(updated.displayId, card.displayId);
    const rows = await store.listProposals({ limit: 1, workspace: { sharedSources: [{ id: 'account-source', provider: 'wechat', connection: 'new-session' }] } });
    assert.deepEqual(rows.map(({ displayId }) => displayId), [card.displayId]);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a verified local action keeps its earlier context even when cross-chat review defers it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-local-priority-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'support@chatroom';
    const issue = '客户说高峰期使用时总是报错';
    const action = '那就一起跟他们看看吧，看看是不是人为使用问题还是啥问题';
    const { inserted: [other] } = await store.upsertProposals([{
      dedupKey: 'other-investigation', title: '其他环境故障',
      evidence: [{ id: 'other', provider: 'wechat', chatId: 'other-chat', sender: '同事', timestamp: now - 120, text: '另一个测试环境报告客户端错误' }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 70);
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ crossChatCloudAllowed: true });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'local-priority-model' }), get: () => ({ id: 'local-priority-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true,
        conversations: async () => ({ chats: [{ id: chatId, isGroup: true }] }),
        messages: async () => ({ ok: true, messages: [
          ...Array.from({ length: 28 }, (_, index) => ({ id: `history-${index}`, senderName: '都乐', timestamp: now - 115 + index, body: `历史排查记录 ${index}` })),
          { id: 'issue', senderName: '都乐', timestamp: now - 80, body: issue },
          { id: 'ack', senderName: '都乐', timestamp: now - 60, body: '嗯嗯' },
          { id: 'action', fromMe: true, timestamp: now - 50, body: action },
        ] }),
      } }),
    });
    let crossCalls = 0;
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      let body;
      if (data.crossChatReview) {
        crossCalls++;
        assert.equal(data.existingMatters[0].id, other.id);
        body = { matches: [], deferredRefs: [data.messages.find((entry) => entry.text === action).ref] };
      } else {
        assert.ok(data.contextMessages.length > 24);
        const ref = data.newMessages.find((entry) => entry.id === 'action').ref;
        body = data.reviewCandidates ? { decisions: [{ candidate: 1, mergeIntoId: null, refs: [ref], status: 'pending',
          links: [{ ref, excerpt: action, contextId: 'issue', contextExcerpt: issue, relation: 'next_step' }] }] }
          : { events: [{ kind: 'reminder_todo', title: '跟客户一起排查高峰期报错', refs: [ref],
            contextEvidence: [{ id: 'issue', excerpt: issue }] }], droppedRefs: [data.newMessages.find((entry) => entry.id === 'ack').ref] };
      }
      return new Response(JSON.stringify({ output_text: JSON.stringify(body) }));
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(crossCalls, 1);
    assert.equal(result.insertedCount, 1);
    const saved = result.snapshot.proposals.find((entry) => entry.id !== other.id);
    assert.deepEqual(saved.evidence.map((entry) => [entry.id, !!entry.localOnly]), [['issue', true], ['action', false]]);
    assert.deepEqual((await store.getProposal(other.id)).evidence.map((entry) => entry.id), ['other']);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-chat review waits for corroboration, then appends only proved originals without syncing private details', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-cross-chat-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const anchor = '把修改后的产品报价在周五之前交给客户';
    const internal = ['这个版本暂时不要发给对方', '费用已经按审批结果改好，可以周五把最新那份交给对方'];
    const messages = {
      customer: [{ id: 'public', body: anchor, timestamp: now - 90 }],
      internal: [{ id: 'hold', body: internal[0], timestamp: now - 110 }],
    };
    const { inserted: [proposal] } = await store.upsertProposals([{
      dedupKey: 'cross-chat-seed', title: '周五提交修订报价', status: 'approved', externalRef: { connector: 'reminders', externalId: 'rem' },
      evidence: [{ id: 'public', provider: 'wechat', chatId: 'customer', chatName: '客户群', timestamp: now - 90, text: anchor }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 120);
    const appended = [];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), { platform: 'darwin', runScript: async (_script, payload) => {
      if (payload?.noteLine) appended.push(payload.noteLine);
      return { updated: true };
    } });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'cross-model' }), get: () => ({ id: 'cross-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '我' }),
        conversations: async () => ({ chats: [{ id: 'internal', name: '内部私聊' }] }),
        messages: async (id) => ({ ok: true, messages: messages[id].map((entry) => ({ ...entry, type: 'chat', senderName: '测试同事' })) }),
      } }),
    });
    const reply = (data) => new Response(JSON.stringify({ output_text: JSON.stringify(data) }));
    let confirmed = false;
    connectors.updatePreferences({ crossChatCloudAllowed: true });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      if (!data.crossChatReview) return reply({ events: [] });
      if (data.chatInfo.chatName !== '内部私聊') return reply({ matches: [], deferredRefs: [] });
      const first = data.messages.find((entry) => entry.text === internal[0]);
      const followup = data.messages.find((entry) => entry.text === internal[1]);
      assert.equal(data.existingMatters[0].id, proposal.id);
      if (!followup) return reply({ matches: [], deferredRefs: [first.ref] });
      assert.equal(first.fresh, false);
      assert.equal(followup.fresh, true);
      confirmed = true;
      return reply({ deferredRefs: [], matches: [{ targetId: proposal.id, anchorRef: 1, anchorExcerpt: anchor,
        messages: [{ ref: first.ref, excerpt: internal[0] }, { ref: followup.ref, excerpt: internal[1] }] },
      { targetId: proposal.id, anchorRef: 1, anchorExcerpt: '这是并不存在的原文摘录', messages: [{ ref: data.messages.at(-1).ref, excerpt: data.messages.at(-1).text }] }] });
    };
    const initial = await engine.runCycle({ force: true });
    assert.equal(initial.evolvedCount, 0);
    assert.equal(initial.insertedCount, 0);
    assert.deepEqual((await store.getProposal(proposal.id)).evidence.map((entry) => entry.id), ['public']);
    messages.internal.push({ id: 'confirmed', body: internal[1], timestamp: now - 70 }, { id: 'irrelevant', body: '部门年会的座位安排已确认', timestamp: now - 60 });
    const followup = await engine.runCycle({ force: true });
    assert.equal(followup.evolvedCount, 1);
    assert.equal(followup.insertedCount, 0);
    assert.equal(confirmed, true);
    const updated = await store.getProposal(proposal.id);
    assert.deepEqual(updated.evidence.map((entry) => [entry.id, !!entry.localOnly]), [['public', false], ['hold', true], ['confirmed', true]]);
    assert.equal(updated.messageUpdateCount, 2);
    assert.equal(updated.status, 'approved');
    assert.deepEqual(appended, []);
    assert.equal((await engine.runCycle({ force: true })).skipped, true);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scan catches paginated and same-second messages and persists concise stage details', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-scan-audit-'));
  const db = path.join(dir, 'assistant.db');
  const store = await openAssistantStore(db);
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'fixture@chatroom';
    const body = '@测试者 请确认服务器交付清单。' + '这条原文不能只显示摘要。'.repeat(12);
    const messages = Array.from({ length: 91 }, (_, index) => ({ id: `msg-${index}`, timestamp: now - 10 - index,
      senderName: '群友', body: index === 90 ? body : `例行通知内容 ${index}` }));
    const offsets = [];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ blacklistAdd: { provider: 'wechat', chatId: 'excluded', chatName: '已排除群' } });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      getWechat: () => ({ readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试者' }),
        conversations: async () => ({ chats: [{ id: chatId, name: '活跃群' }, { id: 'excluded', name: '已排除群' }] }),
        messages: async (id, limit, offset) => {
          assert.equal(id, chatId);
          offsets.push(offset);
          return { ok: true, messages: messages.slice(offset, offset + limit), nextOffset: offset + limit < messages.length ? offset + limit : null };
        },
      } }),
    });
    const first = await engine.runCycle({ force: true });
    assert.deepEqual(offsets, [0, 80]);
    assert.equal(first.insertedCount, 1);
    assert.ok(first.trace.stages[1].messages.some((entry) => entry.chatName === '已排除群' && entry.outcome === 'blocked' && !entry.text));
    assert.ok(first.trace.stages[2].messages.some((entry) => entry.outcome === 'hit' && entry.text === body));
    assert.ok(first.trace.stages[4].messages.some((entry) => entry.outcome === 'created' && entry.text === body));
    assert.ok(first.trace.stages.every((stage) => (stage.messages?.length || 0) <= 12));
    assert.ok(first.trace.stages[4].omittedMessages > 0);
    messages.unshift({ id: 'same-second', timestamp: now - 10, senderName: '群友', body: '@测试者 请帮忙核对办公网络故障' });
    const second = await engine.runCycle({ force: true });
    assert.equal(second.insertedCount, 1);
    assert.ok(second.snapshot.proposals.some((proposal) => proposal.evidence[0].id === 'same-second'));
    const emptyDiagnostic = await engine.runCycle({ force: true, trigger: 'manual' });
    assert.equal(emptyDiagnostic.skipped, true);
    assert.equal(emptyDiagnostic.insertedCount, 0);
    assert.equal(emptyDiagnostic.trace.status, 'ok');
    assert.match(emptyDiagnostic.trace.summaryText, /无有效新增/);
    assert.equal(emptyDiagnostic.snapshot.counts.total, 2);
    assert.equal((await engine.runCycle({ trigger: 'interval' })).skipped, true);
    const traceState = await engine.getTraceState();
    assert.equal(traceState.runningTrace, null);
    assert.equal(traceState.traces[0].id, emptyDiagnostic.trace.id);
    assert.equal(traceState.recentSkipped[0].status, 'skipped');
    const reopened = await openAssistantStore(db);
    try {
      const history = await reopened.listTraces();
      assert.equal(history.some((run) => run.status === 'skipped'), false);
      assert.ok(history.some((run) => run.id === emptyDiagnostic.trace.id));
      assert.ok(history.find((run) => run.id === first.trace.id).stages[4].messages.some((entry) => entry.outcome === 'created'));
    }
    finally { await reopened.close(); }
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a deep scan resumes after reopening the database and still picks up newly arrived head messages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-resume-scan-'));
  const file = path.join(dir, 'assistant.db');
  let store = await openAssistantStore(file);
  try {
    const now = Math.floor(Date.now() / 1000);
    const messages = Array.from({ length: 481 }, (_, index) => ({ id: `row-${index}`, timestamp: now - index - 10, body: index === 480 ? '@测试 请确认最终版报价' : `普通项目通知 ${index}` }));
    const offsets = [];
    const makeEngine = () => createProactiveEngine({ assistantStore: store, connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试' }),
        conversations: async () => ({ chats: [{ id: 'deep', name: '忙群' }] }),
        messages: async (_id, limit, offset) => {
          offsets.push(offset);
          return { ok: true, messages: messages.slice(offset, offset + limit), nextOffset: offset + limit < messages.length ? offset + limit : null };
        },
      } }),
    });
    assert.equal((await makeEngine().runCycle({ force: true })).insertedCount, 0);
    assert.deepEqual(offsets.splice(0), [0, 80, 160, 240, 320, 400]);
    messages.unshift({ id: 'new-head', timestamp: now - 1, body: '@测试 请确认新的登录流程' });
    await store.close();
    store = await openAssistantStore(file);
    const result = await makeEngine().runCycle({ force: true });
    assert.deepEqual(offsets, [0, 481]);
    assert.equal(result.insertedCount, 2);
    assert.deepEqual(new Set(result.snapshot.proposals.map((entry) => entry.evidence[0].id)), new Set(['row-480', 'new-head']));
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-round cross-chat candidates reuse one card and the workspace can page beyond 150 cards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-cross-draft-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  const previousFetch = global.fetch;
  try {
    const now = Math.floor(Date.now() / 1000);
    const texts = { customer: '下周请提交客户环境的验收材料', internal: '验收材料的财务内审已经通过' };
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ crossChatCloudAllowed: true });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'draft-cross-model' }), get: () => ({ id: 'draft-cross-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true,
        conversations: async () => ({ chats: Object.keys(texts).map((id) => ({ id, name: id })) }),
        messages: async (id) => ({ ok: true, messages: [{ id, body: texts[id], timestamp: now - (id === 'customer' ? 20 : 10) }] }),
      } }),
    });
    let crossCalls = 0;
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const body = data.crossChatReview ? (() => {
        crossCalls++;
        assert.equal(data.chatInfo.chatName, 'internal');
        return { matches: [{ targetId: data.existingMatters[0].id, anchorRef: 1, anchorExcerpt: texts.customer,
          messages: [{ ref: 1, excerpt: texts.internal }] }], deferredRefs: [] };
      })() : { events: [{ kind: 'reminder_todo', title: '验收材料交付', refs: [1] }] };
      return new Response(JSON.stringify({ output_text: JSON.stringify(body) }));
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(crossCalls, 1);
    assert.equal(result.insertedCount, 1);
    assert.deepEqual(result.snapshot.proposals[0].evidence.map((entry) => [entry.id, !!entry.localOnly]), [['customer', false], ['internal', true]]);
    await store.upsertProposals(Array.from({ length: 150 }, (_, index) => ({ dedupKey: `history-${index}`, title: `历史事项 ${index}`, status: 'dismissed' })));
    const first = await engine.getWorkspaceState();
    const second = await engine.getWorkspaceState(150);
    assert.equal(first.counts.total, 151);
    assert.equal(second.proposalPage.offset, 150);
    assert.equal(second.proposals.length, 1);
    assert.ok(!first.proposals.some((entry) => entry.id === second.proposals[0].id));
  } finally {
    global.fetch = previousFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delivery shares concurrent calls and blocks uncertain retries across engine instances', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-delivery-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const { inserted: [good, uncertain] } = await store.upsertProposals([{ dedupKey: 'good' }, { dedupKey: 'uncertain' }]);
    let calls = 0;
    const connectors = { execute: async (proposal) => {
      calls++;
      if (proposal.id === uncertain.id) throw new Error('结果超时');
      return { externalId: 'fixture-id', connector: 'reminders' };
    } };
    const makeEngine = () => createProactiveEngine({ assistantStore: store, connectors });
    const engine = makeEngine();
    const results = await Promise.all([engine.approveProposal(good.id), engine.approveProposal(good.id)]);
    assert.equal(calls, 1);
    assert.equal(results[1].proposal.externalRef.externalId, 'fixture-id');
    await assert.rejects(engine.approveProposal(uncertain.id), { code: 'delivery_uncertain' });
    await assert.rejects(makeEngine().approveProposal(uncertain.id), { code: 'delivery_uncertain' });
    assert.equal(calls, 2);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a concurrent edit leaves the message eligible and a trigger during the run causes a follow-up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-retry-write-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  const previousFetch = global.fetch;
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'edit@chatroom';
    const [{ id: proposalId }] = (await store.upsertProposals([{ dedupKey: 'retry', title: '核对报价清单',
      evidence: [{ id: 'anchor', provider: 'wechat', chatId, timestamp: now - 20, text: '请核对报价清单' }] }])).inserted;
    await store.setWatermark('proactive_last_ts_v3', now - 20);
    const message = '报价清单已提交给财务复核';
    let reviews = 0, completed = 0;
    let signalReview, releaseReview, signalCompletion;
    const reached = new Promise((resolve) => { signalReview = resolve; });
    const held = new Promise((resolve) => { releaseReview = resolve; });
    const finished = new Promise((resolve) => { signalCompletion = resolve; });
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'retry-model' }), get: () => ({ id: 'retry-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true,
        conversations: async () => ({ chats: [{ id: chatId, name: '测试群' }] }), messages: async () => ({ ok: true, messages: [{ id: 'update', timestamp: now - 10, body: message }] }),
      } }), notify: (event) => { if (event.type === 'updated' && ++completed === 2) signalCompletion(event); },
    });
    const reply = (data) => new Response(JSON.stringify({ output_text: JSON.stringify(data) }));
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      assert.ok(!data.crossChatReview, 'no cloud cross-chat request without opt-in');
      if (++reviews === 1) { signalReview(); await held; }
      assert.equal(data.reviewCandidates, undefined);
      return reply({ events: [{ kind: 'reminder_todo', title: '核对报价清单', mergeIntoId: proposalId, refs: [1], status: 'progressing' }] });
    };
    const first = engine.runCycle({ force: true });
    await waitForSignal(reached);
    await store.updateProposal(proposalId, { title: '手动修改：核对报价清单' });
    const joined = engine.runCycle({ force: true });
    releaseReview();
    const [initial] = await Promise.all([first, joined]);
    assert.equal(initial.evolvedCount, 0);
    assert.equal(initial.trace.status, 'degraded');
    assert.ok(initial.trace.stages[4].messages.some((entry) => entry.outcome === 'deferred'));
    assert.equal((await waitForSignal(finished)).evolvedCount, 1);
    assert.deepEqual((await store.getProposal(proposalId)).evidence.map((entry) => entry.id), ['anchor', 'update']);
    assert.equal(reviews, 2);
  } finally {
    global.fetch = previousFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lookback recovers older arrivals once; targeted backfill leaves the normal cursor and other chats alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-lookback-'));
  const file = path.join(dir, 'assistant.db');
  let store = await openAssistantStore(file);
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'project@chatroom';
    const makeMessage = (id, age, body) => ({ id, timestamp: now - age, body, senderName: '测试同事', type: 'chat' });
    const messages = {
      [chatId]: [makeMessage('old', 4000, '@测试 请确认历史验收表'), makeMessage('head', 1200, '@测试 请确认服务器采购')],
      'other@chatroom': [],
    };
    await store.setWatermark('proactive_last_ts_v3', now - 1300);
    const reads = [];
    const makeEngine = () => createProactiveEngine({ assistantStore: store, connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试' }),
        conversations: async () => ({ chats: Object.keys(messages).map((id) => ({ id, name: id })) }),
        messages: async (id) => { reads.push(id); return { ok: true, messages: messages[id] }; },
      } }),
    });
    assert.equal((await makeEngine().runCycle({ force: true })).insertedCount, 1);
    await store.close();
    store = await openAssistantStore(file);
    messages[chatId].push(makeMessage('late', 1500, '@测试 请确认移动端部署'), makeMessage('noise', 1400, '项目群普通信息播报'));
    const engine = makeEngine();
    const late = await engine.runCycle({ force: true });
    assert.equal(late.insertedCount, 1);
    assert.ok(late.trace.stages[1].messages.some((entry) => entry.outcome === 'recovered' && entry.text.includes('移动端部署')));
    assert.match(late.trace.stages[4].detail, /过滤 1 条/);
    assert.equal((await engine.runCycle({ force: true })).skipped, true);

    reads.length = 0;
    const range = { provider: 'wechat', chatId, from: now - 5000, until: now - 3500 };
    const backfill = await engine.runCycle({ backfill: range });
    assert.equal(backfill.trace.trigger, 'conversation_backfill');
    assert.equal(backfill.insertedCount, 1);
    assert.equal(backfill.autoExecutedCount, 0);
    assert.deepEqual(reads, [chatId]);
    assert.ok(backfill.snapshot.proposals.some((proposal) => proposal.evidence[0].id === 'old'));
    assert.equal((await engine.runCycle({ backfill: range })).insertedCount, 0);
    assert.equal((await engine.runCycle({ force: true })).skipped, true);
    await assert.rejects(engine.runCycle({ backfill: { ...range, from: now - 8 * 86400 } }), /不超过 7 天/);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an omitted model decision is retried without resending messages already written or explicitly dropped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-receipts-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const batch = ['核对财务资料', '确认部署排期', '同事闲聊消息'].map((body, index) => ({ id: `msg-${index}`, body, timestamp: now - 15 + index }));
    const connector = createConnectorManager(path.join(dir, 'connectors.json'));
    const engine = createProactiveEngine({ assistantStore: store, connectors: connector,
      modelStore: { list: () => ({ defaultId: 'ledger-fixture' }), get: () => ({ id: 'ledger-fixture', type: 'openai', tested: true, model: 'fixture', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true,
        conversations: async () => ({ chats: [{ id: 'audit', name: '待重试会话' }] }), messages: async () => ({ ok: true, messages: batch }),
      } }),
    });
    const seen = [];
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      let out;
      if (data.reviewCandidates) out = { decisions: [{ candidate: 1, mergeIntoId: null, refs: [1], status: 'pending' }] };
      else {
        seen.push(data.newMessages.map((entry) => entry.id));
        out = { events: [{ kind: 'reminder_todo', title: data.newMessages[0].text, refs: [1] }], ...(seen.length === 1 ? { droppedRefs: [3] } : {}) };
      }
      return new Response(JSON.stringify({ output_text: JSON.stringify(out) }));
    };
    const first = await engine.runCycle({ force: true });
    assert.equal(first.insertedCount, 1);
    assert.match(first.trace.stages[4].detail, /待重试 1 条/);
    assert.equal((await engine.runCycle({ force: true })).insertedCount, 1);
    assert.deepEqual(seen, [['msg-0', 'msg-1', 'msg-2'], ['msg-1']]);
    assert.equal((await engine.runCycle({ force: true })).skipped, true);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('first scan uses the configured days and drains all batches without another arrival', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-bootstrap-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  let engine;
  try {
    const now = Math.floor(Date.now() / 1000);
    const chats = Array.from({ length: 19 }, (_, index) => ({ id: `chat-${index}`, lastMessageTime: now - 4 * 86400 - index })).reverse();
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ initialScanDays: 7 });
    const reads = [];
    let written = 0, finish;
    const finished = new Promise((resolve) => { finish = resolve; });
    engine = createProactiveEngine({ assistantStore: store, connectors,
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试' }),
        conversations: async () => ({ chats }), messages: async (id) => {
          reads.push(id);
          return { ok: true, messages: [{ id, timestamp: chats.find((chat) => chat.id === id).lastMessageTime, body: `@测试 请确认交付 ${id}` }] };
        },
      } }), notify: (event) => { if (event.type === 'updated') { written += event.insertedCount; if (written === chats.length) finish(event); } },
    });
    const first = await engine.runCycle({ trigger: 'startup' });
    assert.equal(first.trace.trigger, 'bootstrap');
    assert.match(first.trace.stages[0].detail, /最近 7 天/);
    assert.equal(reads[0], 'chat-0');
    const fourth = await waitForSignal(finished);
    assert.equal(fourth.snapshot.counts.total, 19);
    assert.ok(await store.getWatermark('proactive_bootstrap_finished_v1'));
  } finally {
    engine?.stopAutopilot();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live scanning caps the debounce window, cools hot chats, and keeps quiet chats moving', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-live-targets-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  let engine;
  try {
    const now = Date.now(), reads = [];
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    await store.setWatermark('proactive_bootstrap_finished_v1', Math.floor(now / 1000));
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    let done, reading, release;
    const completion = () => new Promise((resolve) => { done = resolve; });
    const firstRead = new Promise((resolve) => { reading = resolve; });
    const holdFirst = new Promise((resolve) => { release = resolve; });
    engine = createProactiveEngine({ assistantStore: store, connectors,
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试' }),
        conversations: async () => ({ chats: ['first', 'second', 'untouched'].map((id) => ({ id })) }),
        messages: async (id) => {
          reads.push(id);
          if (reads.length === 1) { reading(); await holdFirst; }
          return { ok: true, messages: [{ id: `${id}-${reads.length}`, timestamp: Math.floor(Date.now() / 1000) - 1, body: `@测试 请核对交付 ${id}` }] };
        },
      } }), notify: (event) => { if (event.type === 'updated') done(event); },
    });
    const signal = (chatId) => engine.scheduleLiveCheck({ provider: 'wechat', chatId });
    signal('first');
    const initial = (await engine.getTraceState()).pendingTrigger;
    assert.equal(initial.fireAt, now + 30_000);
    for (let repeat = 0; repeat < 4; repeat++) { t.mock.timers.tick(20_000); signal('first'); }
    assert.equal((await engine.getTraceState()).pendingTrigger.fireAt, now + 90_000);
    const firstDone = completion();
    t.mock.timers.tick(10_000);
    await firstRead;
    signal('first');
    signal('second');
    assert.equal((await engine.getTraceState()).pendingTrigger.queuedCount, 2);
    assert.equal((await engine.getTraceState()).pendingTrigger.waiting, true);
    t.mock.timers.tick(38_000);
    assert.deepEqual(reads, ['first']);
    release();
    const result = await firstDone;
    assert.deepEqual(result.traceState.traces[0].counts, { read: 1, submitted: 0, inserted: 1, updated: 0 });
    await new Promise(setImmediate);
    assert.equal((await engine.getTraceState()).pendingTrigger.fireAt, now + 138_000);
    const secondDone = completion();
    t.mock.timers.tick(10_000);
    await secondDone;
    await new Promise(setImmediate);
    assert.deepEqual(reads, ['first', 'second']);
    assert.equal((await engine.getTraceState()).pendingTrigger.fireAt, now + 210_000);
    const thirdDone = completion();
    t.mock.timers.tick(72_000);
    await thirdDone;
    await new Promise(setImmediate);
    assert.deepEqual(reads, ['first', 'second', 'first']);
  } finally {
    engine?.stopAutopilot();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a configured model sees user rules and unmentioned evidence without a keyword-based group cutoff', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-prompt-scope-'));
  const previousFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const prompt = '通常只看@我的消息，但数据库上线风险即使未@我也要保留。';
    connectors.updatePreferences({ customPrompt: prompt });
    const engine = createProactiveEngine({ assistantStore: store, connectors,
      modelStore: { list: () => ({ defaultId: 'scope-fixture' }), get: () => ({ id: 'scope-fixture', type: 'openai', tested: true, model: 'fixture', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ readyAt: 'fixture', service: { ready: () => true, profile: async () => ({ name: '测试' }),
        conversations: async () => ({ chats: [{ id: 'work@chatroom', isGroup: true }] }),
        messages: async () => ({ ok: true, messages: [{ id: 'risk', body: '数据库上线有阻塞，需要确认回滚安排', timestamp: Math.floor(Date.now() / 1000) - 3 }] }),
      } }),
    });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      assert.equal(data.userDirectives, prompt);
      assert.equal(data.newMessages[0].mentionsMe, false);
      return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [{ kind: 'reminder_todo', title: '确认数据库回滚安排', refs: [1] }] }) }));
    };
    const result = await engine.runCycle({ force: true });
    assert.equal(result.insertedCount, 1);
    const target = result.snapshot.proposals[0];
    await store.upsertProposals(Array.from({ length: 155 }, (_, index) => ({ dedupKey: `fresh-${index}`, title: `其他会话的新事项 ${index}` })));
    const page = await engine.getWorkspaceState({ filters: { tab: 'pending', query: '数据库回滚' } });
    assert.equal(page.proposalPage.total, 1);
    assert.equal(page.proposals[0].id, target.id);
    assert.deepEqual((await engine.getWorkspaceState({ filters: { tab: 'pending', resultIds: result.trace.resultIds } })).proposals.map((item) => item.id), [target.id]);
  } finally {
    global.fetch = previousFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a capped scan does not advance the watermarks of queued conversations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-queued-scan-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const chats = Array.from({ length: 11 }, (_, index) => ({ id: `queued-${index}`, lastMessageTime: now - index - 10 }));
    const engine = createProactiveEngine({
      assistantStore: store, connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: {
        ready: () => true, profile: async () => ({ name: '测试者' }), conversations: async () => ({ chats }),
        messages: async (id) => ({ ok: true, messages: [{ id: `${id}-first`, type: 'chat', fromMe: false,
          timestamp: chats.find((chat) => chat.id === id).lastMessageTime, body: '@测试者 请确认明天的交付安排' }] }),
      } }),
    });
    const first = await engine.runCycle({ force: true });
    assert.equal(first.insertedCount, 10);
    const second = await engine.runCycle({ force: true });
    assert.equal(second.insertedCount, 1);
    assert.ok(second.snapshot.proposals.some((proposal) => proposal.evidence[0].chatId === 'queued-10'));
    assert.equal((await engine.runCycle({ force: true })).skipped, true);
  } finally {
    await store.close();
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
    assert.deepEqual(cycle.trace.counts, { read: 1, submitted: 1, inserted: 1, updated: 0 });
    assert.equal(cycle.snapshot.proposals[0].title, '备用模型接管生成待办');
    assert.match(cycle.trace.stages[1].detail, /读取 微信 1 个会话 \/ WhatsApp 0 个会话/);
    assert.match(cycle.trace.stages[3].detail, /容灾.*备用模型/);
    connectors.updatePreferences({ autopilot: true });
    engine.scheduleLiveCheck({ provider: 'wechat', chatName: 'wx-room' });
    engine.scheduleLiveCheck({ provider: 'whatsapp', chatName: 'wa-room' });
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

test('follow-up messages correlate via later timeline evidence/unresolved quotes and auto-complete existing todos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-evolve-complete-'));
  const origFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const chatId = 'dev-ops@chatroom';
    const { inserted: [deployCard] } = await store.upsertProposals([{
      dedupKey: 'deploy-card',
      title: '排查导出异常',
      summary: '等待定位导出异常原因',
      evidence: [
        { id: 'e1', provider: 'wechat', chatId, sender: '产品', timestamp: now - 600, text: '用户反馈导出报表偶发空白' },
        { id: 'e2', provider: 'wechat', chatId, sender: '研发', timestamp: now - 400, text: '定位到 v2.6.25 客户端导出模块路径问题，正在修' },
      ],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 100);
    const mailbox = [
      { id: 'e1', body: '用户反馈导出报表偶发空白', timestamp: now - 600, senderName: '产品' },
      { id: 'e2', body: '定位到 v2.6.25 客户端导出模块路径问题，正在修', timestamp: now - 400, senderName: '研发' },
      {
        id: 'e3',
        body: 'v2.6.25 客户端已修复并上线验证通过，导出的文件正常了',
        fromMe: true,
        timestamp: now - 40,
        quote: { targetId: '', unresolved: true, text: '正在修' },
      },
    ];
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: { list: () => ({ defaultId: 'evolve-model' }), get: () => ({ id: 'evolve-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: {
        ready: () => true, profile: async () => ({ name: '研发' }),
        conversations: async () => ({ chats: [{ id: chatId, name: '研发交付群', isGroup: true, lastMessageTime: now - 40 }] }),
        messages: async () => ({ ok: true, messages: mailbox.map((m) => ({ ...m, type: 'chat' })) }),
      } }),
    });
    const reply = (body) => new Response(JSON.stringify({ output_text: JSON.stringify(body) }), { status: 200 });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const ref3 = data.newMessages.find((m) => m.id === 'e3').ref;
      if (!data.reviewCandidates) {
        return reply({ events: [{ kind: 'reminder_todo', mergeIntoId: deployCard.id, title: 'v2.6.25 客户端导出已修复', status: 'resolved', refs: [ref3] }] });
      }
      return reply({
        decisions: [{
          candidate: 1,
          mergeIntoId: deployCard.id,
          refs: [ref3],
          status: 'resolved',
          links: [{ ref: ref3, excerpt: 'v2.6.25 客户端已修复并上线验证通过', subject: 'v2.6.25 客户端' }],
        }],
      });
    };
    const res = await engine.runCycle({ force: true });
    assert.equal(res.evolvedCount, 1);
    const updated = await store.getProposal(deployCard.id);
    assert.equal(updated.status, 'auto_resolved');
    assert.match(updated.payload.resolutionNote, /v2\.6\.25|自动确认完成/);
    assert.deepEqual(updated.evidence.map((e) => e.id), ['e1', 'e2', 'e3']);
  } finally {
    global.fetch = origFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unquoted rule completion resolves unique matching active todo and per-chat failure backoff cools repeated errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-backoff-'));
  const origFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const chatA = 'crm@chatroom';
    const { inserted: [crmTodo] } = await store.upsertProposals([{
      dedupKey: 'crm-sync',
      title: '跟进 CRM 账单同步异常',
      summary: '修复 CRM 账单同步任务',
      evidence: [{ id: 'c1', provider: 'wechat', chatId: chatA, sender: '运营', timestamp: now - 500, text: 'CRM 账单同步异常需要尽快解决' }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 100);
    const msgs = [
      { id: 'c1', body: 'CRM 账单同步异常需要尽快解决', senderName: '运营', timestamp: now - 500 },
      { id: 'c2', body: 'CRM 账单同步问题已上线并验证通过', fromMe: true, timestamp: now - 30 },
    ];
    let useBrokenModel = false;
    let modelCalls = 0;
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: {
        list: () => ({ defaultId: useBrokenModel ? 'broken' : '' }),
        get: (id) => id ? { id, type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' } : null,
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({ account: 'fixture', readyAt: 'fixture', service: {
        ready: () => true, profile: async () => ({ name: '我' }),
        conversations: async () => ({ chats: [{ id: chatA, name: 'CRM 联调群', isGroup: true, lastMessageTime: now - 10 }] }),
        messages: async () => ({ ok: true, messages: msgs.map((m) => ({ ...m, type: 'chat' })) }),
      } }),
    });
    // 1) No-model unquoted explicit completion matches unique active proposal and marks auto_resolved
    const ruleCycle = await engine.runCycle({ force: true });
    assert.equal(ruleCycle.evolvedCount, 1);
    const closed = await store.getProposal(crmTodo.id);
    assert.equal(closed.status, 'auto_resolved');
    assert.deepEqual(closed.evidence.map((e) => e.id), ['c1', 'c2']);

    // 2) Two consecutive model failures put chat into backoff cooldown on non-forced scan, bypassed by force: true
    useBrokenModel = true;
    msgs.push({ id: 'c3', body: '请重新检查账单对账明细并确认是否需要补发', senderName: '运营', timestamp: now - 10 });
    global.fetch = async () => { modelCalls++; return new Response('invalid-json', { status: 200 }); };
    const fail1 = await engine.runCycle({ force: false });
    assert.equal(fail1.trace.status, 'degraded');
    assert.equal(modelCalls, 1);
    const fail2 = await engine.runCycle({ force: false });
    assert.equal(fail2.trace.status, 'degraded');
    assert.equal(modelCalls, 2);
    const cooled = await engine.runCycle({ force: false });
    assert.equal(cooled.skipped, true);
    assert.equal(modelCalls, 2, 'backed-off chat must not hammer broken model on auto scan');
    const forced = await engine.runCycle({ force: true });
    assert.equal(forced.trace.status, 'degraded');
    assert.equal(modelCalls, 3, 'manual diagnostic (force: true) bypasses backoff');
  } finally {
    global.fetch = origFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assistant store persists platform subscriptions and proactive engine matches new messages and fires onSubscriptionHits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-subs-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  const hitBatches = [];
  const now = Math.floor(Date.now() / 1000);
  try {
    const sub1 = await store.upsertSubscription({ kind: 'keyword', keyword: '报价', provider: 'all' });
    const sub2 = await store.upsertSubscription({ kind: 'chat', provider: 'wechat', chatId: 'vip@chatroom', chatName: 'VIP 客户群' });
    assert.equal((await store.listSubscriptions()).length, 2);

    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    const msgsByChat = {
      'work@chatroom': [{ id: 's1', body: '请核对一下最新报价表', senderName: '张工', timestamp: now - 15, type: 'chat' }],
      'vip@chatroom': [{ id: 's2', body: '下午两点开会', senderName: '李总', timestamp: now - 10, type: 'chat' }],
    };
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ defaultId: '' }), get: () => null },
      getWechat: () => ({
        account: 'acc-1',
        readyAt: 'conn-1',
        service: {
          ready: () => true,
          profile: async () => ({ name: '我' }),
          conversations: async () => ({
            chats: [
              { id: 'work@chatroom', name: '项目工作群', isGroup: true, lastMessageTime: now - 15 },
              { id: 'vip@chatroom', name: 'VIP 客户群', isGroup: true, lastMessageTime: now - 10 },
            ],
          }),
          messages: async (id) => ({ ok: true, messages: msgsByChat[id] || [] }),
        },
      }),
      onSubscriptionHits: (hits) => hitBatches.push(...hits),
    });

    await store.setWatermark('proactive_bootstrap_finished_v1', now - 100);
    await engine.runCycle({ force: false });
    assert.equal(hitBatches.length, 2);
    assert.ok(hitBatches.some((h) => h.subscriptionId === sub1.id && h.chatId === 'work@chatroom'));
    assert.ok(hitBatches.some((h) => h.subscriptionId === sub2.id && h.chatId === 'vip@chatroom'));

    const updatedSubs = await store.listSubscriptions();
    assert.equal(updatedSubs.find((s) => s.id === sub1.id).hitCount, 1);

    // Pausing & deleting subscriptions persists cleanly
    await store.toggleSubscription(sub1.id, false);
    assert.equal((await store.listSubscriptions()).find((s) => s.id === sub1.id).enabled, false);
    await store.deleteSubscription(sub2.id);
    assert.equal((await store.listSubscriptions()).length, 1);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench export formats MD/CSV/JSON with privacy toggle and engine supports createManualProposal, progressProposal, scheduled sort, and batchProposals', async () => {
  const { formatWorkbenchExport } = require('../src/assistant/workbench-export');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-wb-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: { list: () => ({ defaultId: '' }), get: () => null },
    });
    const earlyDue = new Date(Date.now() + 2 * 3600_000).toISOString();
    const lateDue = new Date(Date.now() + 48 * 3600_000).toISOString();
    const createdCal = await engine.createManualProposal({ kind: 'calendar_event', title: '产品对齐会', scheduledIso: lateDue, location: '302 室', summary: '对齐下季度目标' });
    const createdTodo = await engine.createManualProposal({ kind: 'reminder_todo', title: '核对对账单"含引号"', scheduledIso: earlyDue, summary: '急需核对' });
    assert.equal(createdCal.ok, true);
    assert.equal(createdTodo.ok, true);

    // Scheduled sort orders earlier due/start first
    const scheduled = await store.listProposals({ workspace: { tab: 'pending', sort: 'scheduled' } });
    assert.equal(scheduled[0].id, createdTodo.proposal.id);
    assert.equal(scheduled[1].id, createdCal.proposal.id);

    // Progress single item directly without external connectors
    const prog = await engine.progressProposal(createdTodo.proposal.id, '开始处理');
    assert.equal(prog.proposal.status, 'progressing');

    // Batch resolve remaining active item
    const batchRes = await engine.batchProposals({ ids: [createdCal.proposal.id, createdTodo.proposal.id], action: 'resolve' });
    assert.equal(batchRes.updated, 2);
    assert.equal(batchRes.failed, 0);

    const all = await store.listProposals({ status: 'all' });
    const mdWithEv = formatWorkbenchExport(all, { format: 'md', includeEvidence: true });
    assert.match(mdWithEv, /关联时间线/);
    assert.match(mdWithEv, /产品对齐会/);
    const mdNoEv = formatWorkbenchExport(all, { format: 'md', includeEvidence: false });
    assert.doesNotMatch(mdNoEv, /关联时间线/);
    const csv = formatWorkbenchExport(all, { format: 'csv', includeEvidence: false });
    assert.ok(csv.startsWith('\uFEFF'));
    assert.match(csv, /"核对对账单""含引号"""/);
    const parsedJson = JSON.parse(formatWorkbenchExport(all, { format: 'json', includeEvidence: true }));
    assert.equal(parsedJson.total, 2);
    assert.equal(parsedJson.items[0].evidence.length >= 1, true);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-turn Q&A follow-ups (short replies, consecutive questions without question marks, and technical answers) stay attached to existing cards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-multiturn-qa-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'huawei-onepro@chatroom';
    const ask1 = { id: 'qa-1', body: '@CarltonXu 想问下你们是否有线下服务器备份到云上的产品或方案？', senderName: 'Lawrence QIN', timestamp: now - 240 };
    const clarify1 = { id: 'qa-2', body: '您说的线下服务器备份到云上产品是指？', fromMe: true, timestamp: now - 230 };
    const detail = { id: 'qa-3', body: '华为自己的CBR只能备份ECS。假如客户在自己的数据中心有一些服务器，通过云专线接入到华为云HCSO，是否有方案可以将线下服务器的数据备份到OBS中？', senderName: 'Lawrence QIN', timestamp: now - 160 };
    const shortOk = { id: 'qa-4', body: '可以的', fromMe: true, timestamp: now - 120 };
    const qProduct = { id: 'qa-5', body: '是使用另外一个产品吗？', senderName: 'Lawrence QIN', timestamp: now - 100 };
    const qIntro = { id: 'qa-6', body: '有没有简单的介绍我可以看一下', senderName: 'Lawrence QIN', timestamp: now - 80 };
    const answerHyperBdr = { id: 'qa-7', body: '这个就是我们HyperBDR的能力，可以将源端的虚拟机、物理机、云主机 通过Agent或者Agentless方式，将数据备份到目标(私有云、公有云）的 块存储或者OBS对象存储中', fromMe: true, timestamp: now - 60 };
    const ack = { id: 'qa-8', body: '哦哦', senderName: 'Lawrence QIN', timestamp: now - 50 };
    const outsiderShift = { id: 'qa-9', body: '另外，下午三点群里对一下费用清单', senderName: '王五', timestamp: now - 30 };

    const { inserted: [card] } = await store.upsertProposals([{
      dedupKey: 'offline-backup-obs',
      title: '确认线下服务器备份到云上的产品或方案范围',
      summary: 'Lawrence QIN 询问线下服务器备份到云上的产品或方案',
      evidence: [
        { id: ask1.id, provider: 'wechat', chatId, sender: ask1.senderName, timestamp: ask1.timestamp, text: ask1.body },
        { id: clarify1.id, provider: 'wechat', chatId, sender: '我', timestamp: clarify1.timestamp, text: clarify1.body },
      ],
    }]);
    await store.setWatermark('proactive_last_ts_v3', clarify1.timestamp);

    const messages = [ask1, clarify1, detail, shortOk, qProduct, qIntro, answerHyperBdr, ack];
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: {
        list: () => ({ defaultId: 'qa-model' }),
        get: () => ({ id: 'qa-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }),
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({
        account: 'fixture',
        readyAt: 'fixture',
        service: {
          ready: () => true,
          conversations: async () => ({ chats: [{ id: chatId, name: '华为云香港onepro技术交流', isGroup: true }] }),
          messages: async () => ({ ok: true, messages }),
        },
      }),
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      if (!data.reviewCandidates) {
        const refs = [detail.id, shortOk.id, qProduct.id, qIntro.id, answerHyperBdr.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
        const droppedRefs = [ack.id, outsiderShift.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
        return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [{ kind: 'reminder_todo', mergeIntoId: card.id, title: '确认线下服务器备份到云上的产品或方案范围', refs,
          status: 'progressing', outcomeNote: '已答复可通过 HyperBDR 将源端机器备份到 OBS 对象存储' }], droppedRefs }) }));
      }
      const links = [
        { ref: byId.get(detail.id).ref, excerpt: '数据备份到OBS中', contextId: clarify1.id, contextExcerpt: clarify1.body, relation: 'answer' },
        { ref: byId.get(shortOk.id).ref, excerpt: shortOk.body, contextId: detail.id, contextExcerpt: '是否有方案可以将线下服务器的数据备份到OBS中？', relation: 'answer' },
        { ref: byId.get(qProduct.id).ref, excerpt: qProduct.body, contextId: shortOk.id, contextExcerpt: shortOk.body, relation: 'clarification' },
        { ref: byId.get(qIntro.id).ref, excerpt: qIntro.body, contextId: qProduct.id, contextExcerpt: qProduct.body, relation: 'continuation' },
        { ref: byId.get(answerHyperBdr.id).ref, excerpt: '这个就是我们HyperBDR的能力', contextId: qIntro.id, contextExcerpt: qIntro.body, relation: 'answer' },
      ];
      return new Response(JSON.stringify({ output_text: JSON.stringify({ decisions: [{ candidate: 1, mergeIntoId: card.id, refs: links.map((l) => l.ref), links, status: 'progressing', outcomeNote: '已答复可通过 HyperBDR 将源端机器备份到 OBS 对象存储' }] }) }));
    };

    const firstPass = await engine.runCycle({ force: true });
    assert.equal(firstPass.evolvedCount, 1);
    const afterFullLinks = await store.getProposal(card.id);
    assert.deepEqual(afterFullLinks.evidence.map((e) => e.id), ['qa-1', 'qa-2', 'qa-3', 'qa-4', 'qa-5', 'qa-6', 'qa-7']);
    assert.equal(afterFullLinks.status, 'progressing');
    assert.match(afterFullLinks.payload.resolutionNote, /HyperBDR/);

    const chatId2 = 'huawei-onepro-rescue@chatroom';
    const { inserted: [card2] } = await store.upsertProposals([{
      dedupKey: 'offline-backup-obs-rescue',
      title: '确认线下服务器备份到云上的产品或方案范围',
      summary: 'Lawrence QIN 询问线下服务器备份到云上的产品或方案',
      evidence: [
        { id: ask1.id, provider: 'wechat', chatId: chatId2, sender: ask1.senderName, timestamp: ask1.timestamp, text: ask1.body },
        { id: clarify1.id, provider: 'wechat', chatId: chatId2, sender: '我', timestamp: clarify1.timestamp, text: clarify1.body },
      ],
    }]);
    messages.push(outsiderShift);
    await store.setWatermark('proactive_last_ts_v3', clarify1.timestamp);
    const engine2 = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: {
        list: () => ({ defaultId: 'qa-model' }),
        get: () => ({ id: 'qa-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }),
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({
        account: 'fixture',
        readyAt: 'fixture',
        service: {
          ready: () => true,
          conversations: async () => ({ chats: [{ id: chatId2, name: '华为云香港onepro技术交流2', isGroup: true }] }),
          messages: async () => ({ ok: true, messages }),
        },
      }),
    });
    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      if (!data.reviewCandidates) {
        const refs = [detail.id, shortOk.id, qProduct.id, qIntro.id, answerHyperBdr.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
        const droppedRefs = [ack.id, outsiderShift.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
        return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [{ kind: 'reminder_todo', mergeIntoId: card2.id, title: '确认线下服务器备份到云上的产品或方案范围', refs,
          status: 'progressing', outcomeNote: '已答复可通过 HyperBDR 将源端机器备份到 OBS 对象存储' }], droppedRefs }) }));
      }
      const links = [{ ref: byId.get(detail.id).ref, excerpt: '数据备份到OBS中', contextId: clarify1.id, contextExcerpt: clarify1.body, relation: 'answer' }];
      return new Response(JSON.stringify({ output_text: JSON.stringify({ decisions: [{ candidate: 1, mergeIntoId: card2.id, refs: [links[0].ref], links, status: 'progressing', outcomeNote: '已答复可通过 HyperBDR 将源端机器备份到 OBS 对象存储' }] }) }));
    };

    const secondPass = await engine2.runCycle({ force: true });
    assert.equal(secondPass.evolvedCount, 1);
    const rescued = await store.getProposal(card2.id);
    assert.deepEqual(rescued.evidence.map((e) => e.id), ['qa-1', 'qa-2', 'qa-3', 'qa-4', 'qa-5', 'qa-6', 'qa-7']);
    assert.match(rescued.payload.resolutionNote, /HyperBDR/);
    assert.ok(!rescued.evidence.some((e) => e.id === 'qa-8' || e.id === 'qa-9'));
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assistant store preserves multiple same-day briefing versions even after hiding task list entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-briefing-versions-'));
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const v1 = await store.createBriefingVersion({ dayKey: '2026-12-14', title: '2026-12-14 跨平台智能简报', triggerSource: 'manual', status: 'running', modelName: 'deepseek' });
    assert.equal(v1.status, 'running');
    const v1Done = await store.updateBriefingVersion(v1.id, { status: 'done', digestMarkdown: '版本一：上午简报', stats: { durationMs: 1200 } });
    assert.equal(v1Done.status, 'done');

    const v2 = await store.createBriefingVersion({ dayKey: '2026-12-14', title: '2026-12-14 跨平台智能简报', triggerSource: 'bot', status: 'done', modelName: 'deepseek', digestMarkdown: '版本二：下午机器人简报' });
    const allVersions = await store.listBriefingVersions({ limit: 10, includeTaskHidden: true });
    assert.equal(allVersions.length, 2);
    assert.deepEqual(allVersions.map((v) => v.digestMarkdown), ['版本二：下午机器人简报', '版本一：上午简报']);

    assert.equal(await store.hideBriefingTask(v1.id), true);
    const taskVisible = await store.listBriefingVersions({ limit: 10, includeTaskHidden: false });
    assert.equal(taskVisible.length, 1);
    assert.equal(taskVisible[0].id, v2.id);

    await store.clearFinishedBriefingTasks();
    assert.equal((await store.listBriefingVersions({ limit: 10, includeTaskHidden: false })).length, 0);
    assert.equal((await store.listBriefingVersions({ limit: 10, includeTaskHidden: true })).length, 2);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new cards triggered by an @me message automatically retain the sender contiguous opening problem burst from context and merge later PPT/reply follow-ups', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-opening-burst-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'huawei-hkt@chatroom';
    const otherSpeaker = { id: 'burst-0', body: '上午的测试记录已经归档了', senderName: '其他同事', timestamp: now - 140 };
    const bg1 = { id: 'burst-1', body: 'OnePro 同事好, 我是HUAWEI HKT 這個項目的BD + SA，現在在攻堅HKT 這個客戶的重點在於: 1) 能否源用同一個EIP 2) 跟能否完成反向保護等', senderName: 'Eric Chan', timestamp: now - 110 };
    const bg2 = { id: 'burst-2', body: '我查看了一下, 想請教一下能否用ELB + EIP + 手工腳本做同步', senderName: 'Eric Chan', timestamp: now - 90 };
    const bg3 = { id: 'burst-3', body: '來解決HKT 現在的問題', senderName: 'Eric Chan', timestamp: now - 80 };
    const mentionMsg = { id: 'burst-4', body: '@CarltonXu , 我做了個PPT 想找時間跟你對一下', senderName: 'Eric Chan', mentionsMe: true, timestamp: now - 60 };
    const pptMsg = { id: 'burst-5', body: 'onepro-dr-tech-confirm_2026-12-14.pptx', senderName: 'Eric Chan', timestamp: now - 40 };
    const slideMsg = { id: 'burst-6', body: '主要在第2,第3 , 第4 頁', senderName: 'Eric Chan', timestamp: now - 30 };
    const askLook = { id: 'burst-7', body: '有時間請看一下 [Salute]', senderName: 'Eric Chan', timestamp: now - 20 };
    const myReply = { id: 'burst-8', body: '晚点我看下', fromMe: true, timestamp: now - 10 };

    // Watermark passed burst-3 (as if earlier messages without @me were scanned first)
    await store.setWatermark('proactive_last_ts_v3', bg3.timestamp);
    const messages = [otherSpeaker, bg1, bg2, bg3, mentionMsg];

    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: {
        list: () => ({ defaultId: 'burst-model' }),
        get: () => ({ id: 'burst-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }),
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({
        account: 'fixture',
        readyAt: 'fixture',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'CarltonXu' }),
          conversations: async () => ({ chats: [{ id: chatId, name: '华为云香港onepro技术交流', isGroup: true }] }),
          messages: async () => ({ ok: true, messages }),
        },
      }),
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      const existingCard = data.existingChatEvents?.[0];
      if (!existingCard) {
        const ref = byId.get(mentionMsg.id).ref;
        if (!data.reviewCandidates) {
          return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [{ kind: 'reminder_todo', mergeIntoId: null, title: '与 Eric Chan 对齐 HKT PPT 方案', summary: ' alignments', refs: [ref] }], droppedRefs: [] }) }));
        }
        return new Response(JSON.stringify({ output_text: JSON.stringify({ decisions: [{ candidate: 1, mergeIntoId: null, refs: [ref], links: [{ ref, excerpt: mentionMsg.body }], status: 'pending', title: '与 Eric Chan 对齐 HKT PPT 方案', summary: '对齐 Eric Chan 的 HKT EIP/ELB/反向保护方案 PPT' }] }) }));
      }
      if (!data.reviewCandidates) {
        const refs = [pptMsg.id, slideMsg.id, askLook.id, myReply.id].filter((id) => byId.has(id)).map((id) => byId.get(id).ref);
        return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [{ kind: 'reminder_todo', mergeIntoId: existingCard.id, title: existingCard.title, refs }], droppedRefs: [] }) }));
      }
      const pptRef = byId.get(pptMsg.id).ref;
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          decisions: [{
            candidate: 1,
            mergeIntoId: existingCard.id,
            refs: [pptRef],
            links: [{ ref: pptRef, excerpt: pptMsg.body, contextId: mentionMsg.id, contextExcerpt: '我做了個PPT', relation: 'continuation' }],
            status: 'progressing',
            outcomeNote: '已收到 PPT，我晚点查看第 2-4 页',
          }],
        }),
      }));
    };

    const firstRun = await engine.runCycle({ force: true });
    assert.equal(firstRun.insertedCount, 1);
    const created = (await store.listProposals({ status: 'all' }))[0];
    assert.deepEqual(created.evidence.map((e) => [e.id, !!e.localOnly]), [
      ['burst-1', true],
      ['burst-2', true],
      ['burst-3', true],
      ['burst-4', false],
    ]);

    messages.push(pptMsg, slideMsg, askLook, myReply);
    const secondRun = await engine.runCycle({ force: true });
    assert.equal(secondRun.evolvedCount, 1);
    const updated = await store.getProposal(created.id);
    assert.deepEqual(updated.evidence.map((e) => e.id), [
      'burst-1', 'burst-2', 'burst-3', 'burst-4', 'burst-5', 'burst-6', 'burst-7', 'burst-8',
    ]);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 1 & 3: tracks awaitingParty/dynamicSummary across days via short acronyms and auto-resolves Q&A delivery + confirmation even when candidate refs are reduced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-lifecycle-qa-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'hkt-eip@chatroom';
    const day0Ask = { id: 'lc-1', body: '请问 HKT 项目支持同一个 EIP 复用方案吗？', senderName: 'Eric Chan', timestamp: now - 2 * 86400 };
    const { inserted: [card] } = await store.upsertProposals([{
      dedupKey: 'hkt-eip-reuse',
      title: '确认 HKT 项目 EIP 复用方案',
      summary: 'Eric Chan 询问 HKT 项目是否支持同一个 EIP 复用',
      payload: { tracking: { awaitingParty: 'me', topicEntities: ['HKT', 'EIP'] } },
      evidence: [{ id: day0Ask.id, provider: 'wechat', chatId, sender: day0Ask.senderName, timestamp: day0Ask.timestamp, text: day0Ask.body }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', day0Ask.timestamp);

    const day2Reply = { id: 'lc-2', body: '可以复用，已测试通过 EIP 方案可以直接接入 OBS。', fromMe: true, timestamp: now - 120 };
    const chatter = { id: 'lc-3', body: '中午大家去哪吃饭呀', senderName: '路人甲', timestamp: now - 90 };
    const day2Ack = { id: 'lc-4', body: '收到，明白感谢！', senderName: 'Eric Chan', timestamp: now - 60 };
    const messages = [day0Ask, day2Reply, chatter, day2Ack];

    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: {
        list: () => ({ defaultId: 'lc-model' }),
        get: () => ({ id: 'lc-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }),
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({
        account: 'fixture',
        readyAt: 'fixture',
        service: {
          ready: () => true,
          conversations: async () => ({ chats: [{ id: chatId, name: 'HKT 技术群', isGroup: true }] }),
          messages: async () => ({ ok: true, messages }),
        },
      }),
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      const byId = new Map(data.newMessages.map((entry) => [entry.id, entry]));
      if (!data.reviewCandidates) {
        return new Response(JSON.stringify({
          output_text: JSON.stringify({
            events: [{ kind: 'reminder_todo', mergeIntoId: card.id, title: card.title,
              refs: [byId.get(day2Reply.id).ref, byId.get(day2Ack.id).ref], status: 'resolved', awaitingParty: 'none',
              rollingSummary: '已答复 HKT 项目支持 EIP 复用，对方确认已知悉。',
              closureReason: '我方给出 EIP 方案后对方回复收到致谢', outcomeNote: '已答复 EIP 复用方案并获确认收悉' }],
            droppedRefs: [byId.get(chatter.id).ref],
          }),
        }));
      }
      assert.deepEqual(data.existingChatEvents[0].tracking.topicEntities.slice(0, 2), ['HKT', 'EIP']);
      const rReply = byId.get(day2Reply.id).ref;
      const rAck = byId.get(day2Ack.id).ref;
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          decisions: [{
            candidate: 1,
            mergeIntoId: card.id,
            refs: [rReply, rAck],
            links: [
              { ref: rReply, excerpt: '可以复用，已测试通过 EIP 方案', subject: 'EIP', contextId: day0Ask.id, contextExcerpt: 'EIP 复用方案' },
              { ref: rAck, excerpt: '收到，明白感谢', contextId: day2Reply.id, contextExcerpt: '可以复用' },
            ],
            status: 'resolved',
            awaitingParty: 'none',
            rollingSummary: '已答复 HKT 项目支持 EIP 复用，对方确认已知悉。',
            closureReason: '我方给出 EIP 方案后对方回复收到致谢',
            outcomeNote: '已答复 EIP 复用方案并获确认收悉',
          }],
        }),
      }));
    };

    const res = await engine.runCycle({ force: true });
    assert.equal(res.evolvedCount, 1);
    const updated = await store.getProposal(card.id);
    assert.equal(updated.status, 'auto_resolved');
    assert.equal(updated.summary, card.summary);
    assert.match(updated.payload.dynamicSummary, /EIP 复用/);
    assert.equal(updated.payload.tracking.awaitingParty, 'none');
    assert.match(updated.payload.tracking.closureReason, /对方回复收到/);
    assert.equal(updated.payload.tracking.closureEvidenceId, day2Ack.id);
    assert.deepEqual(updated.evidence.map((e) => e.id), ['lc-1', 'lc-2', 'lc-4']);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 & 3: cross-chat closure completes master card & external reminder safely, reopen restores active tracking, and reminder checkoff syncs back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-cross-close-reopen-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const publicAnchor = '把最终报价单周五前发给客户确认';
    const { inserted: [card] } = await store.upsertProposals([{
      dedupKey: 'cross-close-card',
      title: '发送客户最终报价单',
      summary: '周五前发给客户确认',
      status: 'approved',
      externalRef: { connector: 'reminders', externalId: 'rem-42', targetName: '工作' },
      evidence: [{ id: 'pub-1', provider: 'wechat', chatId: 'cust@chatroom', chatName: '客户群', sender: '客户', timestamp: now - 200, text: publicAnchor }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', now - 150);

    const completedCalls = [];
    const reopenCalls = [];
    let externalCompletedState = false;
    const connectors = {
      status: () => ({ autopilot: true, crossChatCloudAllowed: true, connectors: { reminders: { enabled: true, authorized: true } } }),
      isBlacklisted: () => false,
      appendOutcomeNote: async (ref, line, opts) => {
        completedCalls.push({ ref, line, opts });
        if (opts?.completed) externalCompletedState = true;
        return { updated: true };
      },
      reopenExternal: async (ref, reason) => {
        reopenCalls.push({ ref, reason });
        externalCompletedState = false;
        return { reopened: true };
      },
      readExternalCompletionStates: async (refs) => Object.fromEntries(refs.map((r) => [r.externalId, externalCompletedState])),
    };

    const internalMsgs = [{ id: 'int-1', body: '最终报价单我已经核对并发给客户了', senderName: '张总', timestamp: now - 30 }];
    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: {
        list: () => ({ defaultId: 'cc-model' }),
        get: () => ({ id: 'cc-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }),
        credentials: () => 'fixture-key',
      },
      getWechat: () => ({
        account: 'fixture',
        readyAt: 'fixture',
        service: {
          ready: () => true,
          conversations: async () => ({ chats: [{ id: 'internal@chatroom', name: '内部群' }] }),
          messages: async () => ({ ok: true, messages: internalMsgs }),
        },
      }),
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      if (!data.crossChatReview) return new Response(JSON.stringify({ output_text: JSON.stringify({ events: [], droppedRefs: [1] }) }));
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          matches: [{
            targetId: card.id,
            anchorRef: 1,
            anchorExcerpt: publicAnchor,
            status: 'resolved',
            outcomeNote: '跨会话已确认报价单发出',
            messages: [{ ref: 1, excerpt: internalMsgs[0].body }],
          }],
          deferredRefs: [],
        }),
      }));
    };

    const crossRun = await engine.runCycle({ force: true });
    assert.equal(crossRun.evolvedCount, 1);
    const closedCard = await store.getProposal(card.id);
    assert.equal(closedCard.status, 'auto_resolved');
    assert.equal(closedCard.evidence.at(-1).localOnly, true);
    assert.equal(completedCalls.length, 1);
    assert.equal(completedCalls[0].opts.completed, true);
    assert.equal(externalCompletedState, true);

    const reopened = await engine.reopenProposal(card.id, '客户要求调整报价');
    assert.equal(reopened.proposal.status, 'approved');
    assert.equal(reopened.proposal.payload.tracking.awaitingParty, 'me');
    assert.equal(reopenCalls.length, 1);
    assert.equal(externalCompletedState, false);

    // Simulate user manually checking off the reminder in Apple Reminders app
    externalCompletedState = true;
    await engine.runCycle({ force: true });
    const syncedBack = await store.getProposal(card.id);
    assert.equal(syncedBack.status, 'auto_resolved');
    assert.match(syncedBack.payload.resolutionNote, /Apple 提醒事项/);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('active todo groups accept unquoted colloquial follow-ups without literal keywords and auto-resolve via AI semantic closure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-semantic-close-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000), chatId = 'hkt-colloquial@chatroom';
    const origin = { id: 'origin-1', body: '@CarltonXu 客户想看下容灾切换演练方案', senderName: 'Lawrence', timestamp: now - 3600 };
    const { inserted: [card] } = await store.upsertProposals([{
      dedupKey: 'hkt-dr-plan',
      kind: 'reminder_todo',
      status: 'progressing',
      title: '给 HKT 客户准备容灾切换演练方案',
      summary: 'Lawrence 反馈客户想评估容灾切换演练步骤',
      evidence: [{ id: origin.id, provider: 'wechat', chatId, sender: origin.senderName, timestamp: origin.timestamp, text: origin.body }],
    }]);
    await store.setWatermark('proactive_last_ts_v3', origin.timestamp);

    const connectors = createConnectorManager(path.join(dir, 'connectors.json'));
    connectors.updatePreferences({ customPrompt: '只关注直接与我相关和已有待办群聊进展' });
    const thirdPartyFollowup = { id: 'tp-1', body: '刚电话里跟张总和客户方全部拍板定下来了，就按今天邮件那版执行，这事可以收尾了', senderName: 'Eric', timestamp: now - 120 };

    const engine = createProactiveEngine({
      assistantStore: store,
      connectors,
      modelStore: { list: () => ({ defaultId: 'semantic-model' }), get: () => ({ id: 'semantic-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
      getWechat: () => ({
        account: 'wx-acct',
        readyAt: 'wx-conn',
        service: {
          ready: () => true,
          profile: async () => ({ name: 'CarltonXu' }),
          conversations: async () => ({ chats: [{ id: chatId, name: 'HKT 项目群', isGroup: true, lastMessageTime: now - 120 }] }),
          messages: async () => ({ ok: true, messages: [origin, thirdPartyFollowup] }),
        },
      }),
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      if (data.crossChatReview) return new Response(JSON.stringify({ output_text: '{"matches":[],"deferredRefs":[]}' }));
      const byId = new Map((data.newMessages || []).map((m) => [m.id, m]));
      const r = byId.get('tp-1').ref;
      if (!data.reviewCandidates) {
        return new Response(JSON.stringify({
          output_text: JSON.stringify({
            events: [{
              mergeIntoId: card.id,
              kind: 'reminder_todo',
              title: card.title,
              summary: card.summary,
              status: 'resolved',
              closureReason: 'Eric 同步双方电话已拍板定案，无需继续跟进',
              outcomeNote: '客户已拍板定案，按今日邮件版执行',
              refs: [r],
            }],
          }),
        }));
      }
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          decisions: [{
            candidate: 1,
            mergeIntoId: card.id,
            refs: [r],
            links: [{ ref: r, excerpt: thirdPartyFollowup.body }],
            status: 'resolved',
            closureReason: 'Eric 同步双方电话已拍板定案，无需继续跟进',
            outcomeNote: '客户已拍板定案，按今日邮件版执行',
          }],
        }),
      }));
    };

    const res = await engine.runCycle({ force: true });
    assert.equal(res.evolvedCount, 1);
    const updated = await store.getProposal(card.id);
    assert.equal(updated.status, 'auto_resolved');
    assert.ok(updated.evidence.some((e) => e.id === 'tp-1'));
    assert.equal(updated.payload.tracking.closureEvidenceId, 'tp-1');
    assert.match(updated.payload.tracking.closureReason, /拍板定案/);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reanalyzeProposal appends persistent userSupplement node into timeline and updates status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-user-supplement-'));
  const originalFetch = global.fetch;
  const store = await openAssistantStore(path.join(dir, 'assistant.db'));
  try {
    const now = Math.floor(Date.now() / 1000);
    const { inserted: [card] } = await store.upsertProposals([{
      dedupKey: 'manual-sup-1',
      kind: 'reminder_todo',
      status: 'pending',
      title: '确认报销发票抬头',
      summary: '等待确认客户开票抬头',
      evidence: [{ id: 'm1', provider: 'wechat', chatId: 'c1', sender: '财务', timestamp: now - 500, text: '请确认开票抬头' }],
    }]);

    const engine = createProactiveEngine({
      assistantStore: store,
      connectors: createConnectorManager(path.join(dir, 'connectors.json')),
      modelStore: { list: () => ({ defaultId: 'reanalyze-model' }), get: () => ({ id: 'reanalyze-model', type: 'openai', tested: true, model: 'test', base: 'https://fixture.example/v1' }), credentials: () => 'fixture-key' },
    });

    global.fetch = async (_url, options) => {
      const data = JSON.parse(JSON.parse(options.body).input[1].content);
      assert.ok(data.timeline.some((entry) => entry.platform === '用户补充' && entry.text === '我已线下把正确发票抬头发给财务并确认收票'));
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          title: card.title,
          status: 'resolved',
          summary: '已核对并发给财务正确抬头，完成闭环。',
          outcomeNote: '用户线下已发财务并确认收票，待办完结',
        }),
      }));
    };

    const out = await engine.reanalyzeProposal(card.id, { instruction: '我已线下把正确发票抬头发给财务并确认收票' });
    assert.equal(out.ok, true);
    assert.equal(out.proposal.status, 'auto_resolved');
    const supplement = out.proposal.evidence.find((e) => e.userSupplement);
    assert.ok(supplement);
    assert.equal(supplement.provider, 'platform');
    assert.equal(supplement.text, '我已线下把正确发票抬头发给财务并确认收票');
    assert.equal(out.proposal.payload.tracking.closureEvidenceId, supplement.id);
  } finally {
    global.fetch = originalFetch;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
