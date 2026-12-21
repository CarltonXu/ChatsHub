'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const {
  sliceContextWindow,
  resolveEvidenceTarget,
  resolveEvidenceContext,
} = require('../src/assistant/evidence-context');

test('sliceContextWindow slices ±8 messages around target and flags load-more boundaries', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: `msg-${i + 1}`,
    senderName: i % 2 === 0 ? 'Eric' : '我',
    fromMe: i % 2 !== 0,
    timestamp: 1700000000 + i * 10,
    type: 'chat',
    body: `Message #${i + 1}`,
  }));
  const res = sliceContextWindow(rows, 'msg-13', 1700000120, { before: 8, after: 8 });
  assert.equal(res.targetId, 'msg-13');
  assert.equal(res.messages.length, 17);
  assert.equal(res.messages[0].id, 'msg-5');
  assert.equal(res.messages.at(-1).id, 'msg-21');
  assert.equal(res.messages.filter((m) => m.isTarget).map((m) => m.id).join(','), 'msg-13');
  assert.equal(res.hasMoreBefore, true);
  assert.equal(res.hasMoreAfter, true);

  const stanzaRes = sliceContextWindow(
    [{ id: 'true_123@g.us_STANZA99', senderName: 'Bob', timestamp: 100, body: 'hi' }],
    'stanza:STANZA99',
    100,
    { before: 8, after: 8 },
  );
  assert.equal(stanzaRes.messages[0].isTarget, true);
});

test('resolveEvidenceContext and resolveEvidenceTarget succeed after app restart/upgrade when connection ID changes', async () => {
  const allMsgs = Array.from({ length: 22 }, (_, i) => ({
    id: `wx-${i + 1}`,
    senderName: i === 10 ? 'Lawrence' : '我',
    fromMe: i !== 10,
    timestamp: 1700001000 + i * 30,
    type: 'chat',
    body: `Context line ${i + 1}`,
  }));

  const getBound = (provider) => provider === 'wechat'
    ? {
      readyAt: 'new-session-after-upgrade',
      service: {
        messageWindow: async (chatId, ts, id) => {
          assert.equal(chatId, 'room@chatroom');
          assert.equal(id, 'wx-11');
          return { ok: true, chat: { id: chatId, name: '华为云技术群', isGroup: true }, messages: allMsgs };
        },
      },
    }
    : null;

  const targetRes = await resolveEvidenceTarget({
    input: {
      provider: 'wechat',
      chatId: 'room@chatroom',
      messageId: 'wx-11',
      timestamp: 1700001300,
      connection: 'old-connection-before-upgrade',
      sourceId: 'src-wx-acct-1',
    },
    getBound,
    sourceIdForConnection: (_p, conn) => (conn === 'new-session-after-upgrade' ? 'src-wx-acct-1' : null),
  });
  assert.equal(targetRes.ok, true);
  assert.equal(targetRes.currentConnection, 'new-session-after-upgrade');

  const ctxRes = await resolveEvidenceContext({
    input: {
      proposalId: 'prop-1',
      provider: 'wechat',
      chatId: 'room@chatroom',
      messageId: 'wx-11',
      timestamp: 1700001300,
      connection: 'old-connection-before-upgrade',
      before: 8,
      after: 8,
    },
    getBound,
    sourceIdForConnection: (_p, conn) => (conn === 'new-session-after-upgrade' ? 'src-wx-acct-1' : null),
  });
  assert.equal(ctxRes.ok, true);
  assert.equal(ctxRes.live, true);
  assert.equal(ctxRes.canOpenChat, true);
  assert.equal(ctxRes.currentConnection, 'new-session-after-upgrade');
  assert.equal(ctxRes.messages.length, 17);
  assert.equal(ctxRes.messages[8].id, 'wx-11');
  assert.equal(ctxRes.messages[8].isTarget, true);
  assert.equal(ctxRes.hasMoreBefore, true);
  assert.equal(ctxRes.hasMoreAfter, true);
});

test('resolveEvidenceContext rejects cross-account jump and falls back to saved proposal evidence offline', async () => {
  const assistantStore = {
    getProposal: async (id) => id === 'prop-fallback' ? {
      id,
      evidence: [
        { id: 'e1', provider: 'whatsapp', chatId: '123@g.us', sender: 'Alice', timestamp: 1000, text: 'Initial prompt' },
        { id: 'e2', provider: 'whatsapp', chatId: '123@g.us', sender: '我', fromMe: true, timestamp: 1020, text: 'Will do' },
      ],
    } : null,
  };

  const mismatchTarget = await resolveEvidenceTarget({
    input: { provider: 'whatsapp', chatId: '123@g.us', messageId: 'e1', sourceId: 'wa-acct-A' },
    getBound: () => ({ readyAt: 'conn-B', service: {} }),
    sourceIdForConnection: () => 'wa-acct-B',
  });
  assert.equal(mismatchTarget.ok, false);
  assert.match(mismatchTarget.error, /其他账号/);

  const fallbackCtx = await resolveEvidenceContext({
    input: { proposalId: 'prop-fallback', provider: 'whatsapp', chatId: '123@g.us', messageId: 'e1', timestamp: 1000, sourceId: 'wa-acct-A' },
    getBound: () => ({ readyAt: 'conn-B', service: {} }),
    sourceIdForConnection: () => 'wa-acct-B',
    assistantStore,
  });
  assert.equal(fallbackCtx.ok, true);
  assert.equal(fallbackCtx.live, false);
  assert.equal(fallbackCtx.canOpenChat, false);
  assert.equal(fallbackCtx.messages.length, 2);
  assert.equal(fallbackCtx.messages[0].isTarget, true);
  assert.match(fallbackCtx.note, /避免串号/);
});

test('ai-assistant-ui opens right-to-left context drawer with native left/right chat bubbles and avatars', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/ai-assistant-ui'), 'utf8');

  function makeNode(tag = 'div', cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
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
      value: '',
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      children: [],
      setAttribute() {},
      removeAttribute() {},
      scrollIntoViewCalled: false,
      scrollIntoView() { this.scrollIntoViewCalled = true; },
      focus() {},
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          if (it.tagName === 'FRAGMENT') this.append(...it.children);
          else if (typeof it === 'string') this.children.push(makeNode('#text'));
          else this.children.push(it);
        }
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === '.timeline-node' || sel === '.timeline-node.is-context-active') {
          return this.children.filter((c) => c.classList?.contains('timeline-node'));
        }
        return [];
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
        contains: (n) => classes.has(n),
      },
    };
    return node;
  }

  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) {
      const n = makeNode('div');
      n.id = id;
      ids.set(id, n);
    }
    return ids.get(id);
  };
  for (const id of [
    'page-assistant', 'assistantProposalsList', 'assistantMatterInspector', 'assistantEmptyInspector',
    'inspectorEvidenceList', 'assistantContextBackdrop', 'assistantContextDrawer', 'assistantContextAvatar',
    'assistantContextProvider', 'assistantContextChatName', 'assistantContextSubtitle',
    'btnContextOpenChat', 'btnContextClose', 'assistantContextBanner', 'assistantContextBody',
    'inspectorFooterActions', 'assistantInspectorScroll',
  ]) byId(id);
  byId('assistantContextDrawer').hidden = true;
  byId('assistantContextBackdrop').hidden = true;

  let openedWechatHit = null;
  let notified = '';
  const proposal = {
    id: 'prop-ctx-1',
    kind: 'reminder_todo',
    status: 'pending',
    title: '跟进 HyperBDR 方案',
    summary: 'Lawrence 询问备份方案',
    confidence: 0.92,
    evidence: [
      { id: 'ev-target', provider: 'wechat', chatId: 'room@chatroom', chatName: '华为云群', sender: 'Lawrence', timestamp: 1700001000, text: '有线下服务器备份到 OBS 方案吗？', connection: 'stale-old-conn' },
    ],
    payload: {},
    createdAt: 1700001000000,
    updatedAt: 1700001000000,
  };

  const windowObj = {
    bridge: {
      assistantState: async () => ({ ok: true, proposals: [proposal], connectors: { connectors: {} }, traceState: {} }),
      assistantMarkSeen: async () => ({ ok: true }),
      assistantEvidenceContext: async (input) => ({
        ok: true,
        live: true,
        canOpenChat: true,
        provider: 'wechat',
        chatId: input.chatId,
        chatName: '华为云群',
        isGroup: true,
        currentConnection: 'fresh-new-conn',
        beforeCount: input.before,
        afterCount: input.after,
        hasMoreBefore: true,
        hasMoreAfter: false,
        messages: [
          { id: 'ev-prev', senderName: 'Eric', timestamp: 1700000950, body: '上一句背景', isTarget: false },
          { id: 'ev-target', senderName: 'Lawrence', timestamp: 1700001000, body: '有线下服务器备份到 OBS 方案吗？', isTarget: true },
          { id: 'ev-next', senderName: '我', fromMe: true, timestamp: 1700001050, body: '有的，支持 HyperBDR', isTarget: false },
        ],
      }),
      assistantEvidenceTarget: async () => ({
        ok: true,
        provider: 'wechat',
        chatId: 'room@chatroom',
        chatName: '华为云群',
        messageId: 'ev-target',
        timestamp: 1700001000,
        currentConnection: 'fresh-new-conn',
      }),
    },
    openIndexedWechat: async (hit) => {
      openedWechatHit = hit;
      return hit.connection === 'fresh-new-conn';
    },
    notifyApp: (msg) => { notified = msg; },
  };

  const docObj = {
    getElementById: (id) => byId(id),
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    addEventListener: () => {},
  };

  vm.runInNewContext(source, {
    window: windowObj,
    document: docObj,
    globalThis: { window: windowObj },
    setTimeout,
    clearTimeout,
  });

  await windowObj.refreshAssistantPage();
  await new Promise(setImmediate);

  const evidenceNodes = byId('inspectorEvidenceList').children.filter((n) => n.classList?.contains('timeline-node'));
  assert.equal(evidenceNodes.length, 1);
  const card = evidenceNodes[0].children[1];
  const bodyWrap = card.children[1];
  await bodyWrap.onclick();

  assert.equal(byId('assistantContextDrawer').hidden, false);
  assert.equal(byId('assistantContextBackdrop').hidden, false);
  assert.equal(byId('assistantContextChatName').textContent, '华为云群');
  assert.equal(byId('btnContextOpenChat').hidden, false);

  const msgEls = byId('assistantContextBody').children.filter((n) => n.classList?.contains('msg'));
  assert.equal(msgEls.length, 3);
  assert.equal(msgEls[0].classList.contains('me'), false);
  assert.equal(msgEls[1].classList.contains('is-date-jump-target'), true);
  assert.equal(msgEls[1].scrollIntoViewCalled, true);
  assert.equal(msgEls[2].classList.contains('me'), true);
  // Each msg has .message-avatar + .message-content
  assert.ok(msgEls[0].children.some((c) => c.classList?.contains('message-avatar')));
  assert.ok(msgEls[2].children.some((c) => c.classList?.contains('message-content')));

  // Backdrop click closes drawer cleanly
  byId('assistantContextBackdrop').onclick();
  assert.equal(byId('assistantContextDrawer').hidden, true);
  assert.equal(byId('assistantContextBackdrop').hidden, true);

  // Reopen and jump via refreshed connection
  await bodyWrap.onclick();
  await byId('btnContextOpenChat').onclick();
  assert.equal(notified, '');
  assert.equal(openedWechatHit.connection, 'fresh-new-conn');
  assert.equal(byId('assistantContextDrawer').hidden, true);

  const html = fs.readFileSync(require.resolve('../renderer/index.html'), 'utf8');
  assert.match(html, /id="btnContextTranslateAll"[^>]*data-tooltip="中英互译"[^>]*><svg\b/);
  assert.match(html, /id="btnContextOpenChat"[^>]*data-tooltip="在原会话中打开"[^>]*><svg\b/);
});

test('ai-assistant-ui hides analysisReason & blacklist button, and renders userSupplement timeline node as static user note', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/ai-assistant-ui'), 'utf8');

  function makeNode(tag = 'div', cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    return {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      title: '',
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      children: [],
      setAttribute() {},
      removeAttribute() {},
      focus() {},
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          if (it.tagName === 'FRAGMENT') this.append(...it.children);
          else if (typeof it === 'string') this.children.push(makeNode('#text'));
          else this.children.push(it);
        }
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
        contains: (n) => classes.has(n),
      },
    };
  }

  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) { const n = makeNode('div'); n.id = id; ids.set(id, n); }
    return ids.get(id);
  };
  for (const id of [
    'page-assistant', 'assistantProposalsList', 'assistantMatterInspector', 'assistantEmptyInspector',
    'inspectorEvidenceList', 'inspectorSummaryText', 'inspectorReasonText', 'inspectorFooterActions',
  ]) byId(id);

  const proposal = {
    id: 'prop-ui-clean',
    kind: 'reminder_todo',
    status: 'pending',
    title: '确认报销抬头',
    summary: '需要给财务确认客户报销抬头',
    payload: { analysisReason: '内部规则研判字段不应直接展示', resolutionNote: '用户补充：已线下发给财务' },
    evidence: [
      { id: 'm1', provider: 'wechat', chatId: 'c1', chatName: '财务群', sender: '财务', timestamp: 1700000100, text: '麻烦发下开票抬头' },
      { id: 'user-1', provider: 'platform', chatId: 'workbench', chatName: '用户补充说明', sender: '我 · 用户补充', fromMe: true, userSupplement: true, timestamp: 1700000200, text: '我已线下邮件发给财务确认了' },
    ],
    createdAt: 1700000100000,
    updatedAt: 1700000200000,
  };

  const windowObj = {
    bridge: {
      assistantState: async () => ({ ok: true, proposals: [proposal], connectors: { connectors: {} }, traceState: {} }),
      assistantMarkSeen: async () => ({ ok: true }),
    },
  };
  const docObj = {
    getElementById: (id) => byId(id),
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    addEventListener: () => {},
  };

  vm.runInNewContext(source, { window: windowObj, document: docObj, globalThis: { window: windowObj }, setTimeout, clearTimeout });
  await windowObj.refreshAssistantPage();
  await new Promise(setImmediate);

  const allText = (node) => [node.textContent, ...(node.children || []).map(allText)].join(' ');
  assert.equal(byId('inspectorSummaryText').textContent, '需要给财务确认客户报销抬头');
  assert.equal(byId('inspectorReasonText').textContent, '');
  assert.doesNotMatch(allText(byId('inspectorFooterActions')), /拉黑该群/);

  const timelineNodes = byId('inspectorEvidenceList').children.filter((n) => n.classList?.contains('timeline-node'));
  assert.equal(timelineNodes.length, 2);
  const supNode = timelineNodes[1];
  assert.equal(supNode.classList.contains('is-user-supplement'), true);
  assert.match(allText(supNode), /用户补充/);
  assert.match(allText(supNode), /我已线下邮件发给财务确认了/);
  const supBody = supNode.children[1].children[1];
  assert.equal(supBody.classList.contains('is-static'), true);
  assert.equal(supBody.onclick, undefined);
});

test('ai-assistant-ui unwraps WeChat array avatars, preserves monogram tones with setAvatar, and hydrates direct/self/group timeline avatars', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/ai-assistant-ui'), 'utf8');
  const pngA = 'data:image/png;base64,AAA';
  const pngB = 'data:image/png;base64,BBB';
  const pngSelf = 'data:image/png;base64,SELF';
  const pngGroup = 'data:image/png;base64,GRP';

  function makeNode(tag = 'div', cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      src: '',
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      children: [],
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      focus() {},
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          if (it.tagName === 'FRAGMENT') this.append(...it.children);
          else if (typeof it === 'string') this.children.push(makeNode('#text'));
          else this.children.push(it);
        }
      },
      appendChild(it) { this.append(it); return it; },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelector() { return null; },
      querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
          for (const ch of n.children || []) {
            if (sel === '[data-avatar-lookup]' && ch.dataset?.avatarLookup) res.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return res;
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
        contains: (n) => classes.has(n),
      },
    };
    return node;
  }

  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) { const n = makeNode('div'); n.id = id; ids.set(id, n); }
    return ids.get(id);
  };
  for (const id of ['page-assistant', 'assistantProposalsList', 'assistantMatterInspector', 'assistantEmptyInspector', 'inspectorEvidenceList', 'btnToggleTimelineAll']) byId(id);

  const proposal = {
    id: 'prop-avatars',
    kind: 'reminder_todo',
    status: 'pending',
    title: '跟进客户合同',
    summary: '跟踪各处会话头像渲染',
    evidence: [
      { id: 'e1', provider: 'wechat', chatId: 'wxid_cached', chatName: '老客户', sender: '老客户', timestamp: 1700000100, text: '已确认' },
      { id: 'e2', provider: 'wechat', chatId: 'wxid_lazy', chatName: '新客户', sender: '新客户', timestamp: 1700000200, text: '待补充' },
      { id: 'e3', provider: 'wechat', chatId: 'wxid_cached', chatName: '老客户', sender: '我', fromMe: true, timestamp: 1700000300, text: '收到' },
      { id: 'e4', provider: 'wechat', chatId: '100@chatroom', chatName: '项目群', sender: '李四', timestamp: 1700000400, text: '我来安排' },
      { id: 'e5', provider: 'whatsapp', chatId: '99@g.us', chatName: 'WA Group', sender: 'Alice', timestamp: 1700000500, text: 'Sure' },
    ],
    createdAt: 1700000100000,
    updatedAt: 1700000500000,
  };

  const docObj = {
    getElementById: (id) => byId(id),
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    addEventListener: () => {},
  };
  const windowObj = {
    setAvatar(el, name, url, group = false) {
      el.textContent = Array.from(String(name || '聊'))[0];
      if (!group) delete el.dataset.avatarTone;
      const urls = Array.isArray(url) ? url.filter(Boolean) : url ? [url] : [];
      for (const u of urls) {
        const img = makeNode('img');
        img.src = u;
        el.append(img);
      }
    },
    lookupWxChatAvatar: (chatId) => (chatId === 'wxid_cached' ? [pngA] : null),
    hydrateWxSearchAvatars: async (chatIds) => (chatIds.includes('wxid_lazy') ? { wxid_lazy: [pngB] } : {}),
    bridge: {
      assistantState: async () => ({ ok: true, proposals: [proposal], connectors: { connectors: {} }, traceState: {} }),
      assistantMarkSeen: async () => ({ ok: true }),
      wxStatus: async () => ({ connected: true, connectionId: 'conn-1' }),
      wxProfile: async () => ({ ok: true, avatarUrl: pngSelf }),
      wxGroupMembers: async () => ({ ok: true, members: [{ id: 'wxid_lisi', name: '李四' }] }),
      wxMessageAvatars: async (_chatId, userIds) => ({ ok: true, avatars: userIds.includes('wxid_lisi') ? { wxid_lisi: pngGroup } : {} }),
    },
  };

  vm.runInNewContext(source, { window: windowObj, document: docObj, globalThis: { window: windowObj }, setTimeout, clearTimeout });
  await windowObj.refreshAssistantPage();
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  const collectByClass = (cls) => {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (ch.classList?.contains(cls)) out.push(ch);
        walk(ch);
      }
    };
    walk(byId('inspectorEvidenceList'));
    return out;
  };
  await new Promise(setImmediate);
  const minis = collectByClass('timeline-stack-mini');
  assert.equal(minis.length, 2);
  assert.equal(minis[0].children.find((c) => c.tagName === 'IMG')?.src, pngB);
  assert.equal(minis[1].children.find((c) => c.tagName === 'IMG')?.src, pngSelf);

  byId('btnToggleTimelineAll').onclick();
  await new Promise(setImmediate);
  const faces = collectByClass('timeline-avatar-face');
  assert.equal(faces.length, 5);
  assert.equal(faces[0].children.find((c) => c.tagName === 'IMG')?.src, pngA);
  assert.equal(faces[1].children.find((c) => c.tagName === 'IMG')?.src, pngB);
  assert.equal(faces[2].children.find((c) => c.tagName === 'IMG')?.src, pngSelf);
  assert.equal(faces[3].children.find((c) => c.tagName === 'IMG')?.src, pngGroup);
  assert.ok(['0', '1', '2', '3', '4', '5'].includes(faces[4].dataset.avatarTone), 'fallback monogram retains data-avatar-tone even after window.setAvatar');
});
