'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { validatedRange } = require('../src/summary/summary-workflow');
const { createConnectorManager } = require('../src/assistant/connectors');
const { openAssistantStore } = require('../src/assistant/assistant-store');
const {
  parseRelativeSchedule,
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

test('Connector manager persists preferences, supports Markdown execute/undo, and injects macOS scripts cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-conn-'));
  try {
    const cfg = path.join(dir, 'connectors.json');
    const mdDir = path.join(dir, 'obsidian');
    fs.mkdirSync(mdDir);

    const scriptCalls = [];
    const manager = createConnectorManager(cfg, {
      platform: 'darwin',
      runScript: async (_script, payload) => {
        scriptCalls.push(payload || null);
        if (!payload) return { targets: ['工作', '个人'] };
        return { externalId: 'evt-123', targetName: payload.targetName || '工作', removed: true };
      },
    });

    const authCal = await manager.authorize('calendar');
    assert.equal(authCal.connectors.calendar.authorized, true);
    assert.deepEqual(authCal.targets, ['工作', '个人']);

    manager.updatePreferences({ connector: 'calendar', mode: 'auto_high_confidence', targetName: '工作' });

    const authMd = await manager.authorize('markdown', { folderPath: mdDir });
    assert.equal(authMd.connectors.markdown.authorized, true);

    const refMd = await manager.execute({
      id: 'prop-md-1',
      kind: 'note_digest',
      title: '12月报销发票汇总',
      summary: '共 2 张发票',
      payload: { title: '12月报销发票汇总', body: '- 发票A\n- 发票B', targetConnector: 'markdown' },
      evidence: [{ chatName: '财务群', sender: '王会计', timestamp: 1700000000, text: '请核对发票' }],
    });
    assert.equal(refMd.connector, 'markdown');
    assert.equal(fs.existsSync(refMd.filePath), true);
    assert.match(fs.readFileSync(refMd.filePath, 'utf8'), /# 12月报销发票汇总/);

    const undoRes = await manager.undo(refMd);
    assert.equal(undoRes.removed, true);
    assert.equal(fs.existsSync(refMd.filePath), false);

    // Reload persisted config
    const reloaded = createConnectorManager(cfg, { platform: 'darwin' });
    assert.equal(reloaded.status().connectors.calendar.mode, 'auto_high_confidence');
    assert.equal(reloaded.status().connectors.calendar.targetName, '工作');

    // Non-darwin flags macOS apps unsupported cleanly while preserving markdown
    const winMgr = createConnectorManager(cfg, { platform: 'win32' });
    assert.equal(winMgr.status().connectors.calendar.supported, false);
    assert.equal(winMgr.status().connectors.markdown.supported, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Proactive engine detects open loops, meeting briefings, deduplicates proposals, auto-executes high confidence, and supports undo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-proactive-'));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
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
    assert.equal(openLoops.some((l) => l.loopOwner === 'me'), true);
    assert.equal(openLoops.some((l) => l.loopOwner === 'them'), true);

    const dbFile = path.join(dir, 'assistant.db');
    const store = await openAssistantStore(dbFile);
    const mdDir = path.join(dir, 'notes');
    fs.mkdirSync(mdDir);

    const executedCalls = [];
    const deletedCalls = [];
    const connectors = createConnectorManager(path.join(dir, 'connectors.json'), {
      platform: 'darwin',
      runScript: async (script, payload) => {
        if (!payload) return { targets: ['工作'] };
        if (payload.externalId) {
          deletedCalls.push(payload.externalId);
          return { removed: true };
        }
        if (script.includes('startDate') && payload.fromMs) {
          return {
            events: [{
              uid: 'cal-ev-1',
              title: '核心客户合同复盘会',
              calendar: '工作',
              startIso: new Date(Date.now() + 3600_000).toISOString(),
              endIso: new Date(Date.now() + 7200_000).toISOString(),
              notes: '核对最终条款',
            }],
          };
        }
        executedCalls.push(payload);
        return { externalId: `ext-${executedCalls.length}`, targetName: '工作' };
      },
    });
    await connectors.authorize('calendar');
    await connectors.authorize('reminders');
    await connectors.authorize('notes');
    connectors.updatePreferences({ connector: 'reminders', mode: 'auto_high_confidence' });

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
          conversations: async () => ({ chats: [{ id: 'g1', name: '核心客户合同群', isGroup: true, lastMessageTime: nowSec - 600 }] }),
          messages: async () => ({
            ok: true,
            messages: [
              { id: 'x1', fromMe: true, senderName: '我', timestamp: nowSec - 24 * 3600, type: 'chat', body: '我明天把报价表发你' },
              { id: 'x2', fromMe: false, senderName: '李总', timestamp: nowSec - 1200, type: 'chat', body: '@Carlton 请确认核心客户合同最终版明天下午3点开会评审' },
              { id: 'x3', fromMe: false, senderName: '财务', timestamp: nowSec - 900, type: 'document', attachment: { name: '合同.pdf' }, body: '合同.pdf' },
              { id: 'x4', fromMe: false, senderName: '行政', timestamp: nowSec - 800, type: 'document', attachment: { name: '发票.pdf' }, body: '发票.pdf' },
            ],
          }),
        },
      }),
      getWhatsapp: () => null,
    });

    const run1 = await engine.runCycle({ days: 3, force: true });
    assert.equal(run1.ok, true);
    assert.ok(run1.insertedCount >= 3);
    // High confidence reminders (open_loop from me = 0.86) must auto-execute!
    assert.ok(run1.autoExecutedCount >= 1);

    // Re-running must deduplicate idempotently!
    const run2 = await engine.runCycle({ days: 3, force: true });
    assert.equal(run2.insertedCount, 0);

    const state = await engine.getWorkspaceState();
    assert.ok(state.proposals.some((p) => p.kind === 'meeting_briefing'));
    assert.ok(state.proposals.some((p) => p.kind === 'note_digest'));
    assert.ok(state.proposals.some((p) => p.kind === 'calendar_event'));

    // Undo auto-executed proposal
    const autoProp = state.proposals.find((p) => p.status === 'auto_executed');
    assert.ok(autoProp);
    await engine.undoProposal(autoProp.id);
    assert.equal(deletedCalls.includes(autoProp.externalRef.externalId), true);

    // Event clustering: 3 mentions in same chat consolidate into 1 matter card
    const clustered = engine.buildRuleProposals({
      radarItems: [
        { id: 'c1', provider: 'wechat', chatId: 'grp-cluster', chatName: '研发群', senderName: '张三', category: 'mentions', tag: '@我', timestamp: nowSec - 100, body: '请确认发布范围' },
        { id: 'c2', provider: 'wechat', chatId: 'grp-cluster', chatName: '研发群', senderName: '李四', category: 'todos', tag: '待办', priority: 4, timestamp: nowSec - 80, body: '请帮忙看一下配置' },
        { id: 'c3', provider: 'wechat', chatId: 'grp-cluster', chatName: '研发群', senderName: '王五', category: 'mentions', tag: '@我', timestamp: nowSec - 50, body: '收到没？' },
      ],
    });
    const clusterCards = clustered.filter((p) => p.evidence?.[0]?.chatId === 'grp-cluster');
    assert.equal(clusterCards.length, 1);
    assert.equal(clusterCards[0].evidence.length, 3);

    // Auto-resolution: outbound confirmation/document resolves matching pending proposal
    await store.upsertProposals([{
      dedupKey: 'pending-resolve-test',
      kind: 'open_loop',
      confidence: 0.85,
      title: '发报价表给李总',
      summary: '待发送',
      payload: { title: '发报价表给李总', targetConnector: 'reminders' },
      evidence: [{ id: 'x1', provider: 'wechat', chatId: 'g1', chatName: '核心客户合同群', timestamp: nowSec - 24 * 3600, text: '我明天把报价表发你' }],
    }]);
    const autoRes = await engine.autoResolveCompletedProposals([{
      provider: 'wechat',
      chatId: 'g1',
      chatName: '核心客户合同群',
      messages: [
        { id: 'x-done', fromMe: true, timestamp: nowSec - 300, type: 'chat', body: '已发，请查收' },
      ],
    }]);
    assert.ok(autoRes.some((p) => p.dedupKey === 'pending-resolve-test' && p.status === 'auto_resolved'));

    // Inline proposal update
    const updatedProp = await engine.updateProposalDetails(autoRes[0].id, { title: '已确认发送报价表', draftReply: '已发请查收。' });
    assert.equal(updatedProp.proposal.title, '已确认发送报价表');
    assert.equal(updatedProp.proposal.payload.draftReply, '已发请查收。');

    // Verify Q&A persistence across DB reopen
    await store.appendQaRecord('2026-12-07', {
      question: '核心客户合同定了什么？',
      answer: '明天下午3点评审[1]。',
      citations: [],
      evidenceCount: 1,
      modelName: 'test-model',
    });
    await store.close();

    const reopened = await openAssistantStore(dbFile);
    const savedBriefing = await reopened.getBriefing('2026-12-07');
    assert.equal(savedBriefing.qaHistory.length, 1);
    assert.equal(savedBriefing.qaHistory[0].question, '核心客户合同定了什么？');

    // Verify MCP endpoints return persisted proposals & briefings
    assert.ok(TOOLS.some((t) => t.name === 'list_assistant_proposals'));
    assert.ok(TOOLS.some((t) => t.name === 'get_assistant_briefing'));
    const mcpProps = await executeMcpTool('list_assistant_proposals', { status: 'all' }, {
      registry: {
        list: () => [],
        assistantProposals: (opts) => reopened.listProposals(opts),
        assistantBriefing: ({ dayKey }) => reopened.getBriefing(dayKey || '2026-12-07'),
      },
      publicMessage: (m) => m,
    });
    assert.ok(mcpProps.proposals.length >= 3);
    const mcpBrief = await executeMcpTool('get_assistant_briefing', { dayKey: '2026-12-07' }, {
      registry: {
        list: () => [],
        assistantProposals: (opts) => reopened.listProposals(opts),
        assistantBriefing: ({ dayKey }) => reopened.getBriefing(dayKey || '2026-12-07'),
      },
      publicMessage: (m) => m,
    });
    assert.equal(mcpBrief.briefing.dayKey, '2026-12-07');

    await reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
