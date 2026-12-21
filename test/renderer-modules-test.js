'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', 'renderer');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function createFakeDom(extraIds = []) {
  const byId = new Map();
  const make = (tag = 'div', id = '') => {
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      className: '',
      textContent: '',
      value: '',
      type: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      required: false,
      placeholder: '',
      scrollTop: 0,
      children: [],
      dataset: {},
      style: { setProperty(name, value) { this[name] = value; } },
      parentElement: null,
      elements: [],
      classList: {
        _set: new Set(),
        toggle(c, force) {
          if (force === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); }
          else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); },
      },
      setAttribute() {},
      getAttribute() { return null; },
      focus() {},
      scrollIntoView() {},
      select() {},
      closest() { return null; },
      showModal() { el.open = true; },
      close() {
        if (!el.open) return;
        el.open = false;
        for (const fn of listeners.get('close') || []) fn();
      },
      reset() {},
      reportValidity() { return true; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, event = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
      append(...nodes) {
        for (const n of nodes) if (n && typeof n === 'object') { n.parentElement = el; el.children.push(n); }
      },
      appendChild(child) { el.append(child); return child; },
      replaceChildren(...nodes) {
        el.children = [];
        el.append(...nodes);
      },
      querySelector(sel) {
        if (sel === 'button') return el.children.find((c) => c.tagName === 'BUTTON') || null;
        if (sel === '.audit-filter-more') return make('details');
        return null;
      },
      querySelectorAll() { return el.children; },
    };
    return el;
  };
  for (const id of extraIds) byId.set(id, make('div', id));
  const docListeners = new Map();
  const document = {
    activeElement: { focused: true, focus() { this.restored = true; }, closest() { return null; } },
    createElement: (tag) => make(tag),
    createElementNS: (_ns, tag) => make(tag),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, make('div', id));
      return byId.get(id);
    },
    querySelector: () => null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatch: (type, e) => {
      for (const fn of [...(docListeners.get(type) || [])]) fn(e);
    },
  };
  return { $, document, byId, make };
  function $(id) { return document.getElementById(id); }
}

test('WeChat image credentials use one editor with concealed AES and visible XOR', async () => {
  const { $ } = createFakeDom();
  $('wxMediaSample').removeAttribute = () => {};
  const aes = 'FixtureKey123456';
  const calls = [];
  let busy = false;
  const window = { bridge: {
    wxMediaStatus: async () => ({ ok: true, connected: true, secureStorage: true, hasAes: true, xor: '64' }),
    wxMediaRevealAes: async () => ({ ok: true, aes }),
    wxImageTest: async (input) => { calls.push(input); return { ok: true, encrypted: true, token: 'proof' }; },
  } };
  const context = vm.createContext({ $, window, concealWechatImageAes: null });
  vm.runInContext(read('wechat-credentials-ui.js'), context);
  const editor = window.bindWechatCredentials({ getStatus: () => ({ connectionId: 'live' }), getMediaBusy: () => busy, setMediaBusy: (value) => { busy = value; } });
  await editor.refreshMediaSettings();
  assert.equal($('wxImageAES').type, 'password');
  assert.equal($('wxImageAES').value, '****');
  assert.equal($('wxImageXOR').value, '64');
  assert.equal($('wxImageXOR').readOnly, true);
  await $('wxMediaRevealAES').onclick();
  assert.equal($('wxImageAES').type, 'text');
  assert.equal($('wxImageAES').value, aes);
  context.concealWechatImageAes();
  assert.equal($('wxImageAES').value, '****');
  $('wxMediaEditKeys').onclick();
  assert.equal($('wxImageAES').value, '');
  assert.equal($('wxImageXOR').readOnly, false);
  $('wxImageXOR').value = '0x40';
  $('wxMediaChat').value = 'chat';
  await $('wxMediaForm').onsubmit({ preventDefault() {} });
  await flush();
  assert.equal(calls[0].keepSavedAes, true);
  assert.equal(calls[0].aes, '');
  assert.equal(calls[0].xor, '0x40');
  assert.equal($('wxMediaSave').disabled, false);
  $('wxMediaEditKeys').onclick();
  assert.equal($('wxImageXOR').value, '64');
  assert.equal($('wxMediaSave').disabled, true);
  const form = read('index.html').match(/<form id="wxMediaForm"[\s\S]*?<\/form>/)?.[0];
  assert.match(form, /type="text" id="wxImageXOR"/);
  assert.doesNotMatch(read('index.html'), /wxMediaSaved(?:AES|XOR)/);
});

test('robot workspace shows read-only records and paginates the full permission catalog', async () => {
  const { $, document } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  const calls = [];
  const page = [];
  const window = { bridge: { wechatBot: async (action) => {
    calls.push(action);
    if (action === 'conversation') return { ok: true, revision: 1, messages: [{ direction: 'in', text: '从手机发来的问题' }] };
    if (action === 'scopes') return { ok: true, scopes: Array.from({ length: 97 }, (_, index) => ({
      key: String(index), id: `chat-${index}`, provider: index === 96 ? 'whatsapp' : 'wechat', kind: 'group', name: `项目 ${index}`,
    })) };
    if (action === 'logs') return { ok: true, revision: 1, requests: [{ id: 'empty', at: 100, status: 'empty', question: '代办', reply: '没有可显示的待办',
      steps: [{ stage: 'inbound', status: 'ok', message: '已验证发送者' }, { stage: 'inbound', status: 'ok', message: '开始处理', facts: [['队列等待', '0 ms']] },
        { stage: 'workbench', status: 'empty', message: '工作台查询：检查 7 项，返回 0 项；来源连接已变化 7 项。', facts: [['来源连接已变化', '7 项']] },
        { stage: 'result', status: 'empty', message: '回复已准备' }, { stage: 'delivery', status: 'ok', message: '微信平台已接受' }] },
    { id: 'request', at: 200, status: 'error', question: '我的待办', reply: '超时提示',
      steps: [{ stage: 'route', status: 'error', message: '模型请求超时', duration: 35000, facts: [['模型 ID', 'fixture-model']] }, { stage: 'delivery', status: 'ok', message: '平台已接受提示' }] }], entries: [
      { source: 'connection', level: 'info', at: 100, message: '消息通道在线' },
      { source: 'message', level: 'warn', at: 200, message: '发送结果未知' },
    ] };
    return { ok: true, bound: true, connected: true, phase: 'online', settings: { workbench: true, history: true }, transcriptRevision: 1, logRevision: 1 };
  } } };
  const context = vm.createContext({ window, document, setInterval: () => {}, switchPage: (target, options) => page.push(`${target}:${options.accessTab}`) });
  vm.runInContext(read('wechat-bot-ui.js'), context);
  document.dispatch('DOMContentLoaded');
  await window.refreshWechatBot();
  assert.deepEqual(calls, ['status', 'conversation', 'logs', 'scopes']);
  assert.equal($('wechatBotPolicies').hidden, false);
  assert.equal($('wechatBotWorkbench').checked, true);
  assert.equal($('wechatBotTranscript').children[0].children[1].children[1].textContent, '从手机发来的问题');
  assert.equal($('wechatBotHistory').checked, true);
  const request = $('wechatBotRequests').children[0];
  assert.equal(request.dataset.status, 'error');
  assert.equal(request.children[0].children[0].dataset.tone, 'error');
  assert.equal(request.children[1].textContent, '模型请求超时；微信平台已接受，不代表手机已送达。');
  const details = request.children[2];
  assert.equal(details.open, false);
  assert.equal(details.children[0].textContent, '回复与诊断');
  const [reply, diagnostics] = details.children[1].children;
  assert.equal(reply.children[1].textContent, '超时提示');
  const [message, duration, facts] = diagnostics.children[0].children[1].children;
  assert.equal(message.textContent, '模型请求超时');
  assert.match(duration.textContent, /35000 ms/);
  assert.equal(facts.children[1].textContent, 'fixture-model');
  const empty = $('wechatBotRequests').children[1];
  assert.match(empty.children[1].textContent, /检查 7 项，返回 0 项；来源连接已变化 7 项/);
  const emptyDiagnostics = empty.children[2].children[1].children[1];
  assert.deepEqual(emptyDiagnostics.children.map((row) => row.children[0].textContent), ['工作台', '投递']);
  $('wechatBotEventsMode').onclick();
  assert.equal($('wechatBotRequests').hidden, true);
  assert.equal($('wechatBotEvents').hidden, false);
  assert.match($('wechatBotScopeCount').textContent, /97 项.*1\/4/);
  $('wechatBotScopes').children[0].onclick();
  for (let advance = 0; advance < 3; advance++) $('wechatBotScopeNext').onclick();
  assert.equal($('wechatBotScopes').children.length, 7);
  $('wechatBotScopes').children[6].onclick();
  $('wechatBotScopeOnly').onclick();
  assert.equal($('wechatBotScopes').children.length, 2);
  $('wechatBotScopeSource').value = 'whatsapp'; $('wechatBotScopeSource').onchange();
  $('wechatBotSearch').value = 'chat-96'; $('wechatBotSearch').oninput();
  assert.equal($('wechatBotScopes').children.length, 1);
  assert.match($('wechatBotScopeCount').textContent, /已选 2\/500 项/);
  assert.equal($('wechatBotLogs').children.length, 2);
  $('wechatBotLogFilter').value = 'message';
  $('wechatBotLogFilter').onchange();
  assert.equal($('wechatBotLogs').children.length, 1);
  assert.equal($('wechatBotLogs').children[0].children[2].textContent, '发送结果未知');
  await window.refreshWechatBot();
  assert.deepEqual(calls, ['status', 'conversation', 'logs', 'scopes', 'status']);
  $('wechatBotOpenPage').onclick();
  assert.deepEqual(page, ['api:bot']);
  const html = read('index.html');
  assert.match(html, /aria-controls="accessBot"/);
  assert.doesNotMatch(html, /wechatBot(?:Compose|Prompt|Demo)|模拟发送/);
  assert.ok(html.indexOf('id="wechatBotCard"') < html.indexOf('id="wechatBotTranscript"'));
  assert.ok(html.indexOf('id="wechatBotTranscript"') < html.indexOf('id="wechatBotLogs"'));
  assert.equal([...html.matchAll(/id="wechatBotPolicies"/g)].length, 1);
  assert.doesNotMatch(accessPageHtml(html), /class="access-reader-heading"|class="bot-page-heading"|id="apiPrivacyTitle"|class="guide-preview-stack"/);
  assert.match(accessPageHtml(html), /<\/header>\s*<div class="access-tabs" id="accessTabs"/);
  assert.match(accessPageHtml(html), /id="guidePreviewCard"[\s\S]*data-preview-tab="prompt"[\s\S]*data-preview-tab="mcp"[\s\S]*data-preview-tab="skill"/);
  assert.match(accessPageHtml(html), /class="reader-route-details"[\s\S]*id="btnPauseReaderFlow"/);
  assert.match(accessPageHtml(html), /id="btnApiHostSettings"/);
  assert.match(accessPageHtml(html), /id="wechatBotScopeDrawer"/);
});

function accessPageHtml(html) {
  return html.slice(html.indexOf('id="page-api"'), html.indexOf('id="page-logs"'));
}

test('robot transcript resolves real WeChat owner avatar via wxProfile and renders bot brand avatar', async () => {
  const { $, document } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  const avatarCalls = [];
  let currentHistory = false;
  const window = {
    setAvatar: (el, name, url, group, id) => { avatarCalls.push({ el, name, url, group, id }); },
    bridge: {
      wxStatus: async () => ({ connectionId: 'conn-wx-1' }),
      wxProfile: async (connectionId) => ({ ok: true, name: '张三', avatarUrl: `https://example.com/${connectionId}.jpg` }),
      wechatBot: async (action) => {
        if (action === 'conversation') {
          return {
            ok: true,
            revision: 1,
            messages: [
              { direction: 'in', text: '帮我看一下今天待办' },
              { direction: 'out', text: '今天共有 2 项待办。', delivery: 'accepted' },
            ],
          };
        }
        if (action === 'logs') return { ok: true, revision: 1, requests: [], entries: [] };
        if (action === 'scopes') return { ok: true, scopes: [] };
        return { ok: true, bound: true, connected: true, phase: 'online', ownerId: 'wxid_owner_1', settings: { history: currentHistory }, transcriptRevision: 1, logRevision: 1 };
      },
    },
  };
  const context = vm.createContext({ window, document, setInterval: () => {} });
  vm.runInContext(read('wechat-bot-ui.js'), context);
  document.dispatch('DOMContentLoaded');
  await window.refreshWechatBot();
  await flush();
  assert.equal($('wechatBotScopeDrawer').hidden, true);
  assert.equal($('wechatBotScopeDrawer').dataset.enabled, 'false');
  assert.equal($('wechatBotModelState').hidden, false);
  assert.match($('wechatBotModelState').textContent, /尚未配置可用 AI 模型/);
  $('wechatBotScopeModeSelected').onclick();
  assert.equal($('wechatBotScopeDrawer').hidden, false);
  assert.equal($('wechatBotScopeDrawer').open, true);
  assert.equal($('wechatBotScopeDrawer').dataset.enabled, 'true');
  assert.equal($('wechatBotOwner').hidden, false);
  assert.equal($('wechatBotOwnerName').textContent, '张三');
  assert.ok(avatarCalls.some((call) => call.name === '张三' && call.url === 'https://example.com/conn-wx-1.jpg' && call.id === 'wxid_owner_1'));
  const [ownerRow, botRow] = $('wechatBotTranscript').children;
  assert.equal(ownerRow.children[1].children[0].children[0].textContent, '张三');
  assert.equal(ownerRow.children[1].children[1].textContent, '帮我看一下今天待办');
  assert.equal(botRow.children[0].children[0].tagName, 'PICTURE');
  assert.equal(botRow.children[0].children[0].children[1].src, 'logo.png');
  assert.equal(botRow.children[1].children[0].children[0].textContent, '微信机器人');
  assert.equal(botRow.children[1].children[1].textContent, '今天共有 2 项待办。');
});

test('access center restores its last tab and refreshes only the selected panel on entry', () => {
  const { $ } = createFakeDom();
  const calls = [];
  const values = new Map();
  const window = { localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) },
    refreshWechatBot: () => calls.push('bot') };
  const source = read('renderer.js');
  const code = source.slice(source.indexOf('const accessTabKey ='), source.indexOf('function switchPage('));
  const makeContext = () => vm.createContext({ $, window, fmtUptime: () => '1m', refreshApiSources: () => calls.push('reader'),
    readerSkill: null, initReaderSkill: () => calls.push('skill') });
  const first = makeContext();
  vm.runInContext(`${code}\nselectAccessTab(activeAccessTab);`, first);
  assert.deepEqual(calls, ['reader', 'skill']);
  assert.equal($('accessBot').hidden, true);
  vm.runInContext("selectAccessTab('bot');", first);
  assert.equal($('accessReader').hidden, true);
  assert.equal($('accessTabBot').tabIndex, 0);
  vm.runInContext(`${code}\nselectAccessTab(activeAccessTab);`, makeContext());
  assert.deepEqual(calls, ['reader', 'skill', 'bot', 'bot']);
  assert.equal($('accessBot').hidden, false);
});

test('conversation exclusions load on demand, find inactive chats, and support direct and batch exclusion', async () => {
  const { $, document, make } = createFakeDom();
  document.createDocumentFragment = () => make('fragment');
  const panel = make('section');
  const groups = make('button');
  groups.dataset.blacklistKind = 'group';
  panel.querySelectorAll = (selector) => selector === '[data-blacklist-kind]' ? [groups] : [];
  document.querySelector = (selector) => selector === '[data-settings-panel="assistant-rules"]' ? panel : null;
  const now = Math.floor(Date.now() / 1000);
  const group = { provider: 'wechat', chatId: 'team@chatroom', chatName: '产品交付小组', isGroup: true, lastMessageTime: now };
  const contact = { provider: 'whatsapp', chatId: 'customer@c.us', chatName: '客户 A', lastMessageTime: now };
  const old = { ...group, chatId: 'old@chatroom', chatName: '旧广告推广群', lastMessageTime: null };
  const blacklist = [];
  let reads = 0;
  let patch;
  const window = { bridge: {
    connectorsStatus: async () => ({ ok: true, blacklist: [] }),
    connectorsBlacklistCandidates: async () => { reads++; return { ok: true, chats: [...Array.from({ length: 100 }, (_, index) => ({
      provider: 'wechat', chatId: `contact-${index}`, chatName: `联系人 ${index}`, lastMessageTime: now,
    })), group, contact, old] }; },
    connectorsUpdate: async (input) => {
      patch = input;
      blacklist.push(...input.blacklistAdd.map((item) => ({ ...item, key: `${item.provider}:${item.chatId}` })));
      return { ok: true, blacklist: [...blacklist] };
    },
  } };
  const ctx = vm.createContext({ document, window });
  vm.runInContext(read('conversation-list.js'), ctx);
  vm.runInContext(read('connectors-ui.js'), ctx);
  await window.refreshIntegrationsSettings();
  assert.equal(reads, 0);
  assert.equal($('blacklistPickerPanel').hidden, true);
  groups.onclick();
  await flush();
  assert.equal(reads, 1);
  assert.equal($('blacklistCandidates').children[0].children.length, 2);
  $('blacklistSearchInput').value = '广推群';
  $('blacklistSearchInput').oninput();
  await $('blacklistCandidates').children[0].children[0].children[2].onclick();
  assert.equal(blacklist[0].chatId, 'old@chatroom');
  assert.equal($('blacklistCandidates').children[0].tagName, 'DIV', 'already excluded chat is no longer a candidate');
  $('blacklistProvider').value = 'wechat';
  $('blacklistSearchInput').value = '产交组';
  $('blacklistSearchInput').oninput();
  const chooseFirst = () => {
    const rows = $('blacklistCandidates').children[0].children;
    assert.equal(rows.length, 1);
    const box = rows[0].children[0];
    box.checked = true;
    box.onchange();
  };
  chooseFirst();
  groups.onclick();
  $('blacklistProvider').value = 'whatsapp';
  $('blacklistSearchInput').value = '客户';
  $('blacklistSearchInput').oninput();
  chooseFirst();
  await $('blacklistAddSelected').onclick();
  assert.equal(Array.from(patch.blacklistAdd, (item) => item.chatId).join(','), 'team@chatroom,customer@c.us');
  assert.equal($('blacklistAddSelected').disabled, true);
  $('blacklistSearchInput').value = '';
  $('blacklistSearchInput').oninput();
  assert.equal($('blacklistPickerPanel').hidden, true);
  $('blacklistDropdownToggle').onclick();
  assert.equal($('blacklistCandidates').children[0].children.length, 30);
});

test('workbench tab badges match the displayed rows after filtering', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantSearchInput', 'assistantProposalsList', 'proposalsSummary']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  const tabs = ['pending', 'progressing', 'done'].map((tab) => {
    const button = make('button');
    button.dataset.proposalTab = tab;
    return button;
  });
  $('page-assistant').querySelectorAll = (selector) => selector === '[data-proposal-tab]' ? tabs : [];
  const proposals = ['pending', 'approved', 'auto_executed', 'progressing', 'auto_resolved', 'dismissed'].map((status, index) => ({
    id: status, status, title: index === 2 ? '客户已同步' : '其他事项', createdAt: Date.now(), evidence: [], payload: {},
  }));
  const window = { bridge: { assistantState: async () => ({ ok: true, proposals, counts: { pending: 1, progressing: 1, done: 4 } }) } };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.refreshAssistantPage();
  await flush();
  tabs[1].onclick();
  const displayed = () => $('assistantProposalsList').children[0].children
    .filter((item) => item.className === 'triage-day-group-body')
    .reduce((count, group) => count + group.children.length, 0);
  assert.match(tabs[1].textContent, /\(3\)/);
  assert.equal(displayed(), 3);
  assert.match(tabs[2].textContent, /\(2\)/);
  $('assistantSearchInput').value = '客户';
  $('assistantSearchInput').oninput();
  assert.match(tabs[1].textContent, /\(1\)/);
  assert.equal(displayed(), 1);
  assert.match($('proposalsSummary').textContent, /待确认 0 · 跟进\/同步 1 · 已完结\/忽略 0/);
});

test('shadow stage displays message and outcome inline without a separate trace viewer', () => {
  const { document } = createFakeDom();
  const js = read('ai-assistant-ui.js');
  const ctx = vm.createContext({ document, stage: { messages: [{ provider: 'wechat', chatName: '项目群', sender: '群友', text: '原文\n第二行',
    outcome: 'filtered', reason: '与事项无关' }], omittedMessages: 8 } });
  vm.runInContext(js.slice(js.indexOf('function renderStageMessages'), js.indexOf('function triggerLabel')), ctx);
  const panel = vm.runInContext('renderStageMessages(stage)', ctx);
  assert.match(panel.children[0].textContent, /过滤.*原文\n第二行.*与事项无关/);
  assert.match(panel.children[1].textContent, /另有 8 条/);
  assert.doesNotMatch(js, /查看逐条明细|traceState\.recentSkipped/);
});

test('manual diagnostic keeps completed results visible across repeat scans and background refreshes', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantShadowDrawer', 'assistantTraceList', 'btnShadowRunNow',
    'assistantProposalsList', 'assistantRunResultFilter', 'assistantExitRunResults']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  $('page-assistant').classList.toggle('active', true);
  const item = { id: 'saved-item', status: 'approved', title: '已同步的事项', createdAt: Date.now() };
  let traceState = { ok: true, traces: [] };
  let onUpdated, scanNumber = 0;
  const readState = ({ filters }) => ({ ok: true, traceState: structuredClone(traceState),
    filteredCounts: { pending: 0, progressing: 1, done: 0 },
    proposals: filters.tab === 'progressing' && (!filters.resultIds || filters.resultIds.includes(item.id)) ? [item] : [] });
  const window = { bridge: {
    assistantState: async (request) => readState(request),
    assistantTrace: async () => structuredClone(traceState),
    onAssistantUpdated: (callback) => { onUpdated = callback; },
    assistantRun: async () => {
      const id = ++scanNumber;
      const running = { id: `run-${id}`, trigger: 'manual', status: 'running', startedAt: Date.now() + id, stages: [] };
      traceState.runningTrace = running;
      onUpdated({ type: 'trace-updated', traceState: structuredClone(traceState) });
      const trace = { ...running, status: 'ok', summaryText: id === 1 ? '新建 1' : '水位线后无有效新增，未创建或更新事项',
        counts: { read: 8, submitted: id === 1 ? 3 : 0, inserted: id === 1 ? 1 : 0, updated: 0 },
        resultIds: id === 1 ? [item.id] : [], stages: [{ key: 'S5', name: '入库分流', state: 'ok' }] };
      traceState.runningTrace = null;
      traceState.traces.unshift(trace);
      onUpdated({ type: id === 1 ? 'updated' : 'trace-updated', traceState: structuredClone(traceState) });
      assert.match($('assistantTraceList').children[0].children[0].className, /is-open/);
      return { ok: true, trace };
    },
  } };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.refreshAssistantPage();
  await flush();
  await $('btnShadowRunNow').onclick();
  await $('btnShadowRunNow').onclick();
  const runs = $('assistantTraceList').children[0].children;
  assert.equal(runs.length, 2);
  assert.match(runs[0].children[0].children[2].textContent, /无有效新增/);
  assert.match(runs[1].children[1].textContent, /已读入 8 条 · 送 AI 3 条 · 新建 1 项 · 更新 0 项/);
  const resultButton = runs[1].children[0].children[1];
  assert.equal(resultButton.textContent, '查看本轮结果（1）');

  const opening = resultButton.onclick();
  onUpdated({ type: 'proposal-updated' });
  await opening;
  await flush();
  assert.equal($('assistantShadowDrawer').hidden, true);
  assert.equal($('assistantRunResultFilter').hidden, false);
  const group = $('assistantProposalsList').children[0].children.find((node) => node.className === 'triage-day-group-body');
  assert.equal(group.children[0].dataset.triageProposal, item.id);
});

test('workbench selects cards in place, acknowledges only displayed updates, and refreshes the off-page menu count', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantProposalsList', 'assistantNavCount']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  const page = $('page-assistant');
  page.querySelectorAll = () => [];
  const nav = make('button');
  nav.append($('assistantNavCount'));
  const state = {
    ok: true,
    counts: { progressing: 105 },
    proposals: [{ id: 'one', status: 'pending', title: '待办', isNew: true, messageUpdateCount: 2, seenUpdateCount: 0, createdAt: Date.now() }],
  };
  const acknowledged = [];
  let onUpdated;
  const window = { bridge: {
    assistantState: async () => structuredClone(state),
    onAssistantUpdated: (callback) => { onUpdated = callback; },
    assistantMarkSeen: async (id, throughCount) => { acknowledged.push([id, throughCount]); return { ok: true }; },
  } };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.initAssistantWorkspace();
  await flush();
  assert.equal($('assistantNavCount').textContent, '99+');
  const list = $('assistantProposalsList');
  assert.equal(list.children.length, 0);
  window.refreshAssistantPage();
  await flush();
  const [heading, group] = list.children[0].children;
  const card = group.children[0];
  const [newBadge, updateBadge] = card.children[0].children.at(-1).children;
  assert.equal(newBadge.hidden, false);
  assert.equal(updateBadge.textContent, '2');
  list.scrollTop = 480;
  card.onclick();
  assert.equal(list.children[0].children[1].children[0], card);
  assert.equal(list.scrollTop, 480);
  assert.equal(newBadge.hidden, true);
  assert.equal(updateBadge.hidden, true);
  assert.deepEqual(acknowledged, [['one', 2]]);
  heading.onclick();
  assert.equal(group.hidden, true);

  page.classList.toggle('active', true);
  state.proposals[0].messageUpdateCount = 3;
  onUpdated({ type: 'updated' });
  await flush();
  const [updatedHeading, updatedGroup] = list.children[0].children;
  assert.equal(updatedGroup.hidden, true);
  updatedHeading.onclick();
  assert.equal(updatedGroup.hidden, false);
  const [updatedNew, updatedCount] = updatedGroup.children[0].children[0].children.at(-1).children;
  assert.equal(updatedNew.hidden, true);
  assert.equal(updatedCount.textContent, '1');
  assert.equal(updatedCount.hidden, false);

  page.classList.toggle('active', false);
  state.counts.progressing = 0;
  onUpdated({ type: 'proposal-updated' });
  await flush();
  assert.equal($('assistantNavCount').hidden, true);
});

test('opening a workbench item preserves both scroll containers and resets only the detail pane', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantProposalsList', 'assistantWorkspaceScroll',
    'assistantInspectorScroll', 'inspectorTitleInput']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  const list = $('assistantProposalsList'), shell = $('assistantWorkspaceScroll'), inspector = $('assistantInspectorScroll');
  const now = Date.now();
  const proposals = ['first', 'second'].map((id) => ({ id, status: 'pending', title: id, createdAt: now }));
  const window = { bridge: { assistantState: async () => ({ ok: true, proposals }) } };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.refreshAssistantPage();
  await flush();

  let renderedTitle;
  Object.defineProperty($('inspectorTitleInput'), 'value', { set(value) {
    renderedTitle = value;
    shell.scrollTop = 0;
    list.scrollTop = 0;
  } });
  const [, group] = list.children[0].children;
  const nextCard = group.children[1];
  shell.scrollTop = 190;
  list.scrollTop = 520;
  inspector.scrollTop = 310;
  nextCard.onclick();
  assert.equal(renderedTitle, 'second');
  assert.equal(shell.scrollTop, 190);
  assert.equal(list.scrollTop, 520);
  assert.equal(inspector.scrollTop, 0);

  inspector.scrollTop = 75;
  window.refreshAssistantPage();
  await flush();
  assert.equal(renderedTitle, 'second');
  assert.equal(shell.scrollTop, 190);
  assert.equal(list.scrollTop, 520);
  assert.equal(inspector.scrollTop, 75);
});

test('workbench correlated timeline renders milestone markers, avatars, cross-chat tags, and folds early items when > 4', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantProposalsList',
    'inspectorEvidenceList', 'inspectorTimelineCount', 'btnToggleTimelineAll',
    'inspectorAwaitingTag', 'inspectorDynamicSummaryText', 'inspectorResolutionNotice', 'inspectorFooterActions']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  const doneTab = make('button');
  doneTab.dataset = { proposalTab: 'done' };
  $('page-assistant').querySelectorAll = (sel) => sel === '[data-proposal-tab]' ? [doneTab] : [];
  const avatarCalls = [];
  const reopenCalls = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const window = {
    setAvatar: (el, name, url) => avatarCalls.push({ name, url }),
    wechatSidebarAccount: () => ({ profile: { name: '我', avatarUrl: 'https://example.com/me.jpg' } }),
    bridge: {
      assistantReopen: async (id) => { reopenCalls.push(id); return { ok: true }; },
      assistantState: async () => ({
        ok: true,
        proposals: [{
          id: 'p-timeline',
          status: 'auto_resolved',
          title: '客户部署验证',
          summary: '客户请求部署验证',
          payload: {
            dynamicSummary: '我方已协助完成部署，客户已确认验收。',
            tracking: { awaitingParty: 'none', closureReason: '已部署并获确认', closureEvidenceId: 'm5' },
          },
          evidence: [
            { id: 'm1', provider: 'wechat', chatId: 'g1@chatroom', chatName: '项目群', sender: '产品', timestamp: nowSec - 500, text: '起点问题' },
            { id: 'm2', provider: 'wechat', chatId: 'g1@chatroom', chatName: '项目群', sender: '张三', timestamp: nowSec - 400, text: '中间跟进 1', localOnly: true },
            { id: 'm3', provider: 'wechat', chatId: 'g1@chatroom', chatName: '项目群', sender: '李四', timestamp: nowSec - 300, text: '中间跟进 2' },
            { id: 'm4', provider: 'whatsapp', chatId: 'c2@c.us', chatName: '外部支持', sender: 'Support', timestamp: nowSec - 200, text: '跨群确认补丁可用', localOnly: true },
            { id: 'm5', provider: 'wechat', chatId: 'g1@chatroom', chatName: '项目群', sender: '我', fromMe: true, timestamp: nowSec - 100, text: '已部署完成' },
          ],
        }],
      }),
    },
  };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.refreshAssistantPage();
  await flush();
  doneTab.onclick();
  await flush();
  assert.equal($('inspectorTimelineCount').textContent, '共 5 条 · 2 个会话');
  assert.equal($('inspectorAwaitingTag').textContent, '已闭环');
  assert.match($('inspectorDynamicSummaryText').textContent, /动态跟进汇总/);
  assert.match($('inspectorResolutionNotice').textContent, /完结依据：已部署并获确认/);
  assert.equal($('btnToggleTimelineAll').hidden, false);
  const items = $('inspectorEvidenceList').children[0].children;
  const readTexts = (el) => [el?.textContent || '', ...(el?.children || []).flatMap(readTexts)].join(' ');
  const foldRow = items.find((el) => el.className === 'timeline-fold-row');
  assert.ok(foldRow);
  assert.match(readTexts(foldRow), /展开中间 2 条/);
  const resolvedNode = items.find((el) => el.className.includes('is-resolved'));
  assert.ok(resolvedNode);
  assert.ok(resolvedNode.className.includes('is-me'));
  assert.ok(avatarCalls.some((c) => c.name === '我' && c.url === 'https://example.com/me.jpg'));
  foldRow.children[0].onclick();
  const expandedNodes = $('inspectorEvidenceList').children[0].children.filter((el) => el.className.includes('timeline-node'));
  assert.equal(expandedNodes.length, 5);
  const crossNodes = expandedNodes.filter((el) => el.className.includes('is-cross'));
  assert.equal(crossNodes.length, 1);
  assert.equal(readTexts(crossNodes[0]).includes('跨消息参考'), true);
  assert.equal(expandedNodes[1].className.includes('is-progress'), true);
  const reopenBtn = $('inspectorFooterActions').children[0].children.find((el) => el.textContent === '↺ 重新打开');
  assert.ok(reopenBtn);
  await reopenBtn.onclick();
  assert.deepEqual(reopenCalls, ['p-timeline']);
});

test('multi-day timeline groups by date, auto-collapses early days with stacked preview, deduplicates chat labels, and clamps long messages', async () => {
  const { $, document, make, byId } = createFakeDom(['page-assistant', 'assistantProposalsList',
    'inspectorEvidenceList', 'inspectorTimelineCount', 'btnToggleTimelineAll',
    'inspectorAwaitingTag', 'inspectorDynamicSummaryText', 'inspectorResolutionNotice', 'inspectorFooterActions']);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  const d1 = Math.floor(new Date('2026-12-16T10:15:00').getTime() / 1000);
  const d2 = Math.floor(new Date('2026-12-18T18:05:00').getTime() / 1000);
  const d3 = Math.floor(new Date('2026-12-21T09:35:00').getTime() / 1000);
  const longText = '这是一段超过一百二十个字的详细验证记录，'.repeat(8);
  const window = {
    setAvatar: (el, name) => { el.textContent = Array.from(name)[0]; },
    bridge: {
      assistantState: async () => ({
        ok: true,
        proposals: [{
          id: 'p-multiday',
          status: 'pending',
          title: '跨天语音排查',
          summary: '排查跨天语音问题',
          payload: {},
          evidence: [
            { id: 'e1', provider: 'wechat', chatId: 'g1@chatroom', chatName: '交付联调群', sender: '刘训', timestamp: d1, text: '起点问题' },
            { id: 'e2', provider: 'wechat', chatId: 'g1@chatroom', chatName: '交付联调群', sender: '我', fromMe: true, timestamp: d1 + 600, text: '收到排查' },
            { id: 'e3', provider: 'whatsapp', chatId: 'c2@c.us', chatName: '研发对齐', sender: '王敏', timestamp: d2, text: '测试环境复现', localOnly: true },
            { id: 'e4', provider: 'wechat', chatId: 'g1@chatroom', chatName: '交付联调群', sender: '刘训', timestamp: d3, text: longText },
            { id: 'e5', provider: 'wechat', chatId: 'g1@chatroom', chatName: '交付联调群', sender: '我', fromMe: true, timestamp: d3 + 300, text: '回归完成' },
          ],
        }],
      }),
    },
  };
  vm.runInContext(read('ai-assistant-ui.js'), vm.createContext({ document, window }));
  window.refreshAssistantPage();
  await flush();

  const readTexts = (el) => [el?.textContent || '', ...(el?.children || []).flatMap(readTexts)].join(' ');
  const children = $('inspectorEvidenceList').children[0].children;
  const toggles = children.filter((el) => el.className.includes('timeline-day-toggle'));
  assert.equal(toggles.length, 3);
  assert.equal(toggles[0].className.includes('is-collapsed'), true);
  assert.equal(toggles[1].className.includes('is-collapsed'), true);
  assert.equal(toggles[2].className.includes('is-open'), true);
  assert.match(readTexts(toggles[0]), /12\/16.*2 条 ▾/);
  assert.match(readTexts(toggles[1]), /12\/18.*1 条 ▾/);

  // Latest day is expanded by default, with chat label shown once on first item and omitted on consecutive same-chat item.
  const initialNodes = children.filter((el) => el.className.includes('timeline-node'));
  assert.equal(initialNodes.length, 2);
  assert.match(readTexts(initialNodes[0]), /交付联调群/);
  assert.doesNotMatch(readTexts(initialNodes[1]), /交付联调群/);

  // Long message starts clamped and expands when clicking expand button.
  const expandBtn = initialNodes[0].children[1].children[1].children[1];
  assert.equal(expandBtn.className.includes('timeline-expand-msg'), true);
  assert.equal(initialNodes[0].children[1].children[1].children[0].className, 'is-clamped');
  expandBtn.onclick({ stopPropagation() {} });
  const afterMsgExpand = $('inspectorEvidenceList').children[0].children.filter((el) => el.className.includes('timeline-node'));
  assert.equal(afterMsgExpand[0].children[1].children[1].children[0].className, '');

  // Clicking an earlier collapsed day expands only that day.
  toggles[0].onclick();
  const afterDayExpand = $('inspectorEvidenceList').children[0].children.filter((el) => el.className.includes('timeline-node'));
  assert.equal(afterDayExpand.length, 4);

  // Clicking toggle-all expands remaining day, then collapses back.
  assert.equal($('btnToggleTimelineAll').hidden, false);
  $('btnToggleTimelineAll').onclick();
  const allNodes = $('inspectorEvidenceList').children[0].children.filter((el) => el.className.includes('timeline-node'));
  assert.equal(allNodes.length, 5);
  assert.equal($('btnToggleTimelineAll').textContent, '收起早期记录');
});

test('confirmAction settles cleanly, cleans listeners, restores focus, and binds shortcuts', async () => {
  const { $, document } = createFakeDom(['confirmDialog', 'confirmTitle', 'confirmMessage', 'confirmDetail', 'confirmOk', 'confirmCancel', 'confirmClose', 'unifiedSearchDialog', 'wxWorkspace', 'messageSearch', 'chatSearch']);
  const opener = document.activeElement;
  const ctx = vm.createContext({
    $,
    document,
    window: {},
  });
  vm.runInContext(read('confirm-dialog.js'), ctx);

  const pending = ctx.window.confirmAction({ title: '删除', message: '确认吗', danger: true });
  assert.equal($('confirmDialog').open, true);
  $('confirmOk').dispatch('click');
  assert.equal(await pending, true);
  assert.equal($('confirmDialog').open, false);
  assert.equal(opener.restored, true);

  let switched = null, unifiedSource = null;
  ctx.window.openUnifiedSearch = (s) => { unifiedSource = s; };
  ctx.window.bindGlobalShortcuts({ getCurrentPage: () => 'chats', switchPage: (p) => { switched = p; } });
  $('wxWorkspace').hidden = false;
  document.dispatch('keydown', { metaKey: true, key: 'k', preventDefault() {} });
  assert.equal(unifiedSource, 'wechat');
  document.dispatch('keydown', { metaKey: true, key: '4', preventDefault() {} });
  assert.equal(switched, 'api');
});

test('unified-search handles enable, total pagination, avatars, settings link, and clears loading status', async () => {
  const { $, document } = createFakeDom([
    'unifiedSearchDialog', 'unifiedSearchForm', 'unifiedResults', 'unifiedNote', 'unifiedSource', 'unifiedQuery', 'unifiedKind',
    'unifiedPrev', 'unifiedNext', 'unifiedSearchSetup', 'unifiedSearchDirect', 'btnUnifiedSearch', 'unifiedSearchClose',
    'unifiedSearchEnable', 'unifiedSearchSettings', 'unifiedSearchSetupSettings', 'unifiedSyncPill', 'unifiedPageInfo',
    'unifiedPageJumpForm', 'unifiedPageInput', 'unifiedPageTotal', 'chkSearchIndex', 'settingsSearchIndexSummary',
    'settingsSearchIndexScopes', 'settingsSearchIndexClear', 'settingsSearchIndexNote', 'searchIndexSettingsTitle',
  ]);
  let enabled = false, queryCalls = 0, lastOffset = null, switchedPage = null, setAvatarCalls = 0;
  const windowObj = {
    bridge: {
      searchIndexState: async () => ({
        ok: true, enabled, dbBytes: 2048 * 1024,
        scopes: [{ label: '微信', chats: 2, completed: enabled ? 1 : 0, failed: 0, scanned: 10, pending: enabled }],
      }),
      searchIndexEnable: async (v) => { enabled = v; return { ok: true, enabled: v, dbBytes: 2048 * 1024, scopes: [{ label: '微信', chats: 2, completed: 2, failed: 0, scanned: 10 }] }; },
      searchIndexReset: async () => { enabled = false; return { ok: true, enabled: false, dbBytes: 4096, scopes: [] }; },
      searchIndexQuery: async ({ offset }) => {
        queryCalls++;
        lastOffset = offset;
        return {
          ok: true, enabled: true, total: 45, pageSize: 40, offset, scopes: [],
          hits: offset === 0
            ? [{ sourceLabel: 'WhatsApp', name: 'Room', chat: 'c1', id: 'm1', kind: 'message', sender: 'Alice', body: 'first match here', ts: 1700000000, provider: 'whatsapp', connection: 'conn-1' }]
            : [{ sourceLabel: '微信', name: 'WxRoom', chat: 'wx1', id: 'm2', kind: 'message', body: 'page 2 match', ts: 1700000001, provider: 'wechat', connection: 'wx-conn' }],
          nextOffset: offset === 0 ? 40 : null,
        };
      },
    },
    lookupWaChatAvatar: (id) => (id === 'c1' ? 'data:image/png;base64,AAA' : null),
    lookupWxChatAvatar: () => null,
    hydrateWxSearchAvatars: async (ids) => ({ [ids[0]]: ['data:image/png;base64,WX'] }),
    setAvatar: (el, name, url) => { setAvatarCalls++; el.dataset.avatar = `${name}:${Boolean(url)}`; },
    switchPage: (p) => { switchedPage = p; },
  };
  let openedChat = null;
  const ctx = vm.createContext({
    $, document, window: windowObj,
    fmtTime: () => '12:00',
    latestStatus: { readyAt: 'conn-1' },
    selectConversationSource() {},
    switchPage: windowObj.switchPage,
    openChat: (c, id) => { openedChat = [c.id, id]; },
    setTimeout, clearTimeout,
  });
  vm.runInContext(read('unified-search.js'), ctx);
  ctx.bindUnifiedSearch();
  await flush();
  assert.equal($('chkSearchIndex').checked, false);

  windowObj.openUnifiedSearch('whatsapp');
  await flush();
  assert.equal($('unifiedSearchSetup').hidden, false);
  assert.notEqual($('unifiedNote').textContent, '正在读取索引状态…');

  await $('unifiedSearchEnable').onclick();
  await flush();
  assert.equal(enabled, true);
  assert.equal($('chkSearchIndex').checked, true);

  $('unifiedQuery').value = 'match';
  $('unifiedSearchForm').onsubmit({ preventDefault() {} });
  await flush();
  assert.equal(queryCalls, 1);
  assert.equal($('unifiedNext').hidden, false);
  assert.equal($('unifiedPageJumpForm').hidden, false);
  assert.match($('unifiedPageInfo').textContent, /共 45 条 · 第 1\/2 页/);
  assert.ok(setAvatarCalls >= 1);

  $('unifiedPageInput').value = '2';
  $('unifiedPageJumpForm').onsubmit({ preventDefault() {} });
  await flush();
  assert.equal(queryCalls, 2);
  assert.equal(lastOffset, 40);
  assert.equal($('unifiedNext').hidden, true);
  assert.match($('unifiedPageInfo').textContent, /第 2\/2 页/);

  $('unifiedPrev').onclick();
  await flush();
  assert.equal(lastOffset, 0);
  await $('unifiedResults').children[0].children[0].onclick();
  assert.deepEqual(openedChat, ['c1', 'm1']);

  windowObj.openUnifiedSearch('whatsapp');
  await flush();
  assert.notEqual($('unifiedNote').textContent, '正在读取索引状态…');
  $('unifiedSearchSettings').onclick();
  assert.equal($('unifiedSearchDialog').open, false);
  assert.equal(switchedPage, 'settings');
});

test('backup-ui tracks wizard validation, deletes verification cache on remove, and guards busy actions', async () => {
  const { $, document } = createFakeDom(['backupPlans', 'backupWizard', 'backupWizardBody', 'backupWizardSteps', 'backupWizardNote', 'backupWizardBack', 'backupWizardNext', 'backupWizardSave', 'backupWizardClose', 'btnNewBackup', 'backupWizardTitle', 'backupPlanNote', 'backupIssueDialog', 'backupIssueBody', 'backupIssueNote', 'backupIssueTitle', 'backupIssuePrev', 'backupIssueNext', 'backupIssueClose']);
  let removedId = null;
  const plansList = [{ id: 'plan-1', provider: 'wechat', name: 'Plan 1', chats: [{ id: 'c1', name: 'C1' }], root: '/tmp/bk', types: ['text'], media: false, minutes: 60, enabled: true, publishedAt: 1, lastAt: 1, lastStatus: 'ok', nextAt: 2 }];
  const bridge = {
    backupPlans: async () => ({ ok: true, plans: plansList }),
    backupVerify: async () => ({ ok: true, messages: 5, newest: 1700000000, assets: 0, missing: 0, invalid: 0, unresolved: 0, viewerReady: true, chunksMissing: 0 }),
    backupRemove: async (id) => { removedId = id; plansList.length = 0; return { ok: true }; },
    backupSource: async () => ({ ok: true, chats: [{ id: 'c1', name: 'Chat 1', isGroup: false, lastMessageTime: 100 }] }),
    onBackupChange() {},
  };
  const ctx = vm.createContext({
    $, document, window: { bridge }, bridge,
    fmtTime: () => '12:00',
    Option: function (text, value) { this.text = text; this.value = value; },
    notifyApp() {},
    confirmAction: async () => true,
    switchPage() {},
    setTimeout, clearTimeout,
  });
  vm.runInContext(read('backup-ui.js'), ctx);
  ctx.bindBackupUI();
  await ctx.window.refreshBackupPlans();
  assert.equal($('backupPlans').children.length, 1);

  // Verify then remove plan
  const actions = $('backupPlans').children[0].children.find((c) => c.className === 'actions');
  const verifyBtn = actions.children.find((b) => b.textContent === '验证归档');
  verifyBtn.onclick();
  await flush();
  await flush();
  assert.match($('backupPlans').children[0].children.map((c) => c.textContent).join(' '), /已验证 5 条消息/);

  const details = $('backupPlans').children[0].children.find((c) => c.tagName === 'DETAILS');
  const extra = details.children.find((c) => c.className === 'actions');
  const removeBtn = extra.children.find((b) => b.textContent === '移除计划');
  assert.equal(removeBtn.className, 'danger');
  removeBtn.onclick();
  await flush();
  await flush();
  assert.equal(removedId, 'plan-1');
  assert.match($('backupPlans').children[0].className, /backup-empty-card/);
});

test('backup-ui wizard supports clickable steps, error retry, locked archived chats, and batch cap selection', async () => {
  const { $, document } = createFakeDom(['backupPlans', 'backupWizard', 'backupWizardBody', 'backupWizardStep', 'backupWizardTrack', 'backupWizardNote', 'backupBack', 'backupNext', 'backupSaveOnly', 'btnCloseBackupWizard', 'btnNewBackup', 'btnBackupTasks', 'backupWizardTitle', 'backupPlanNote', 'backupIssueDialog', 'backupIssueBody', 'backupIssueNote', 'backupIssueTitle', 'backupIssuePrev', 'backupIssueNext']);
  let calls = 0, savedPayload = null;
  const nowSec = Math.floor(Date.now() / 1000);
  const existingPlan = { id: 'p-existing', provider: 'wechat', name: '已建计划', chats: [{ id: 'c-locked', name: 'Locked Chat' }], root: '/tmp/other', types: ['text'], media: false, minutes: 60, enabled: true };
  const manyChats = [
    { id: 'c-locked', name: 'Locked Chat', isGroup: true, lastMessageTime: nowSec - 60 },
    ...Array.from({ length: 505 }, (_, i) => ({ id: `c-${i}`, name: `Active Chat ${i}`, isGroup: i % 2 === 0, lastMessageTime: nowSec - (i + 1) * 60 })),
  ];
  const bridge = {
    backupPlans: async () => ({ ok: true, plans: [existingPlan] }),
    backupSource: async () => {
      calls++;
      if (calls === 1) return { ok: false, error: '微信未连接' };
      return { ok: true, chats: manyChats };
    },
    backupChoose: async () => ({ ok: true, directory: '/tmp/bk-dir', grant: 'g1', available: 10 * 1024 ** 3 }),
    backupSave: async (payload) => { savedPayload = payload; return { ok: true }; },
    onBackupChange() {},
  };
  const ctx = vm.createContext({
    $, document, window: { bridge }, bridge,
    fmtTime: () => '12:00',
    Option: function (text, value) { this.text = text; this.value = value; },
    notifyApp() {},
    confirmAction: async () => true,
    switchPage() {},
    setTimeout, clearTimeout,
  });
  vm.runInContext(read('backup-ui.js'), ctx);
  ctx.bindBackupUI();

  $('btnNewBackup').onclick();
  await flush();
  assert.match($('backupWizardNote').textContent, /微信未连接/);

  // Click retry inside chat list empty error block
  const stepBtns = $('backupWizardTrack').children.map((li) => li.children[0]);
  assert.equal(stepBtns[4].disabled, true);

  const retryBtn = $('backupWizardBody').children[1].children[2].children[0].children[1];
  assert.equal(retryBtn.textContent, '重新读取');
  await retryBtn.onclick();
  await flush();
  assert.equal($('backupNext').disabled, true);

  // Re-read newly rendered chat list after retry
  const chatList = $('backupWizardBody').children[1].children[2];
  const lockedRow = chatList.children.find((el) => /is-archived/.test(el.className || ''));
  assert.ok(lockedRow, 'locked archived chat row should be rendered');
  assert.equal(lockedRow.children[0].disabled, true);
  const selectableRow = chatList.children.find((el) => el.className === 'backup-chat-row');
  assert.ok(selectableRow);
  const firstBox = selectableRow.children[0];
  firstBox.checked = true;
  firstBox.onchange();
  assert.ok(chatList.children.includes(selectableRow), 'individual selection should not redraw the list');
  assert.equal($('backupNext').disabled, false);
  firstBox.checked = false;
  firstBox.onchange();

  // Batch fill up to 500 skipping locked chats
  const bulkBar = $('backupWizardBody').children[1].children[1];
  const fillBtn = bulkBar.children[1].children[2];
  assert.match(fillBtn.textContent, /按排序选满 500/);
  fillBtn.onclick();
  assert.equal($('backupNext').disabled, false);

  assert.equal($('backupWizard').classList.contains('is-chat-step'), true);
  assert.doesNotMatch(read('styles.css'), /\.backup-chat-row\s*>\s*span\s*\{/);

  // Advance step by step and verify auto-fit height class toggles and content card icons exist
  $('backupNext').onclick(); // step 1
  assert.equal($('backupWizard').classList.contains('is-chat-step'), false);
  const contentCard = $('backupWizardBody').children[1].children[1].children[0];
  assert.equal(contentCard.children[0].className, 'backup-content-icon');
  assert.equal(contentCard.children[0].children[0].tagName, 'SVG');
  $('backupNext').onclick(); // step 2
  assert.equal($('backupNext').disabled, true);
  const dirPickBtn = $('backupWizardBody').children[0].children[1].children[1].children[0];
  await dirPickBtn.onclick();
  assert.equal($('backupNext').disabled, false);
  $('backupNext').onclick(); // step 3
  $('backupNext').onclick(); // step 4
  assert.equal($('backupNext').disabled, true); // requires ack on new plan
  const ackCheckbox = $('backupWizardBody').children[4].children[1];
  ackCheckbox.checked = true;
  ackCheckbox.onchange();
  assert.equal($('backupNext').disabled, false);

  // Jump directly back to step 0 using step track button
  $('backupWizardTrack').children[0].children[0].onclick();
  assert.match($('backupWizardStep').textContent, /第 1 \/ 5 步/);
  $('backupWizardTrack').children[4].children[0].onclick();
  assert.match($('backupWizardStep').textContent, /第 5 \/ 5 步/);
  await $('backupSaveOnly').onclick();
  assert.equal(savedPayload.ack, true);
  assert.equal(savedPayload.run, false);
  assert.equal(savedPayload.chats.length, 500);
  assert.ok(!savedPayload.chats.includes('c-locked'));
});

test('api-audit-ui validates UUID requestId, loads pages, and rolls back capture on failure', async () => {
  const { $, document } = createFakeDom(['apiAuditFilters', 'apiAuditPanel', 'apiAuditResults', 'apiAuditStatus', 'btnApiAuditNext', 'btnApiAuditPrevious', 'apiAuditDetailPane', 'btnCopyAuditRequestId', 'apiAuditCapture', 'apiAuditCaptureStatus', 'apiAuditDetailBody', 'apiAuditDetailTitle', 'apiAuditDetailSubtitle', 'apiAuditDetailFeedback', 'apiAuditPage', 'apiAuditRetention', 'apiAuditMoreCount', 'runtimeLogPanel', 'logStatus', 'btnApiAuditTab', 'btnRuntimeLogTab', 'btnRefreshApiAudit', 'btnCloseAuditDetail']);
  const filterFields = new Map([
    ['provider', { value: '' }], ['days', { value: '7' }], ['kind', { value: '' }], ['route', { value: '', append() {} }],
    ['client', { value: '' }], ['outcome', { value: '' }], ['minMs', { value: '0' }], ['showHealth', { checked: false }], ['requestId', { value: '' }],
  ]);
  $('apiAuditFilters').elements = { namedItem: (name) => filterFields.get(name) };
  let queries = 0;
  const windowObj = {
    bridge: {
      apiCatalog: [{ id: 'status', title: '服务状态' }],
      apiAudit: async () => {
        queries++;
        return { records: [{ id: '00000000-0000-0000-0000-000000000001', type: 'request', at: 1700000000000, route: 'status', outcome: 'ok', method: 'GET', status: 200 }], total: 1, next: null, writable: true, retentionDays: 30, maxRows: 1000, maxBytes: 1024 ** 2, routes: [{ id: 'status', title: '服务状态', path: '/api/v2/status' }], capture: false };
      },
      apiAuditDetail: async () => ({ payload: null }),
      setApiAuditCapture: async () => ({ ok: false }),
    },
  };
  const ctx = vm.createContext({
    $, document, window: windowObj,
    Option: function (text, value) { this.text = text; this.value = value; },
    confirmAction: async () => true,
    switchPage() {},
    queueMicrotask,
  });
  vm.runInContext(read('api-audit-ui.js'), ctx);
  ctx.bindApiAudit();
  $('btnApiAuditTab').onclick();
  await flush();
  assert.equal(queries, 1);

  filterFields.get('requestId').value = 'not-a-uuid';
  $('apiAuditFilters').onsubmit({ preventDefault() {} });
  assert.match($('apiAuditStatus').textContent, /完整的请求 ID/);

  $('apiAuditCapture').checked = true;
  await $('apiAuditCapture').onchange();
  assert.equal($('apiAuditCapture').checked, false, 'failed save must revert capture checkbox');
});

test('api-audit-ui renders summary strip, platform-aware source copy, and copies full audit summary', async () => {
  const { $, document } = createFakeDom([
    'apiAuditFilters', 'apiAuditPanel', 'apiAuditResults', 'apiAuditStatus', 'btnApiAuditNext', 'btnApiAuditPrevious',
    'apiAuditDetailPane', 'btnCopyAuditRequestId', 'btnCopyAuditSummary', 'apiAuditCapture', 'apiAuditCaptureStatus',
    'apiAuditDetailBody', 'apiAuditDetailTitle', 'apiAuditDetailSubtitle', 'apiAuditDetailFeedback', 'apiAuditPage',
    'apiAuditRetention', 'apiAuditMoreCount', 'apiAuditSummaryStrip', 'runtimeLogPanel', 'logStatus', 'btnApiAuditTab',
    'btnRuntimeLogTab', 'btnRefreshApiAudit', 'btnCloseAuditDetail',
  ]);
  const filterFields = new Map([
    ['provider', { value: '' }], ['days', { value: '7' }], ['kind', { value: '' }], ['route', { value: '', append() {} }],
    ['client', { value: '' }], ['outcome', { value: '' }], ['minMs', { value: '0' }], ['showHealth', { checked: false }], ['requestId', { value: '' }],
  ]);
  $('apiAuditFilters').elements = { namedItem: (name) => filterFields.get(name) };
  const copied = [];
  const windowObj = {
    bridge: {
      platform: 'win32',
      apiCatalog: [{ id: 'messages', title: '读取消息' }],
      copyText: async (text) => { copied.push(text); },
      apiAudit: async () => ({
        records: [
          { id: '00000000-0000-0000-0000-000000000001', type: 'request', at: 1700000000000, route: 'messages', outcome: 'error', method: 'GET', status: 500, elapsedMs: 650, source: { provider: 'wechat' } },
          { id: '00000000-0000-0000-0000-000000000002', type: 'request', at: 1700000001000, route: 'messages', outcome: 'ok', method: 'GET', status: 200, elapsedMs: 42, source: { provider: 'whatsapp', mode: 'web' } },
        ],
        total: 2, next: null, writable: true, retentionDays: 30, maxRows: 1000, maxBytes: 1024 ** 2,
        routes: [{ id: 'messages', title: '读取消息', path: '/api/v2/messages' }], capture: true,
      }),
      apiAuditDetail: async () => ({ payload: { response: { format: 'json', text: '{"ok":false}' } } }),
      setApiAuditCapture: async () => ({ ok: true }),
    },
  };
  const ctx = vm.createContext({
    $, document, window: windowObj,
    Option: function (text, value) { this.text = text; this.value = value; },
    confirmAction: async () => true,
    switchPage() {},
    queueMicrotask,
  });
  vm.runInContext(read('api-audit-ui.js'), ctx);
  ctx.bindApiAudit();
  $('btnApiAuditTab').onclick();
  await flush();

  assert.equal($('apiAuditSummaryStrip').hidden, false);
  const chipTexts = $('apiAuditSummaryStrip').children.map((c) => c.textContent);
  assert.ok(chipTexts.some((t) => t === '失败 1'));
  assert.ok(chipTexts.some((t) => t === '慢请求(≥500ms) 1'));

  await $('apiAuditResults').children[1].onclick();
  await flush();
  assert.equal($('btnCopyAuditSummary').hidden, false);
  await $('btnCopyAuditSummary').onclick();
  assert.match(copied[0], /读取消息/);
  const collectText = (n) => [n.textContent, ...(n.children || []).map(collectText)].join(' ');
  assert.match(collectText($('apiAuditDetailBody')), /这台 Windows 电脑/);
});

test('AI request dashboard renders linked charts, safe details and scoped filters without reading message bodies', async () => {
  const { $, document, make } = createFakeDom();
  const { createAiTelemetry } = require('../src/summary/ai-telemetry');
  const telemetry = createAiTelemetry();
  const at = Date.now() - 20000;
  const common = { requestId: 'request-safe', requestStartedAt: at, scene: 'assistant' };
  telemetry.recordCall({ ...common, at, attemptIndex: 1, role: 'primary', modelId: 'primary', modelName: '<img src=x onerror=alert(1)>',
    durationMs: 12000, inputTokens: 100, outputTokens: 0, ok: false, errorCode: 'TIMEOUT' });
  telemetry.recordCall({ ...common, at: at + 12100, attemptIndex: 2, role: 'backup', modelId: 'backup', modelName: 'Backup',
    durationMs: 2000, inputTokens: 100, outputTokens: 20, ok: true });
  telemetry.recordCall({ ...common, at: at + 14200, type: 'request_end', status: 'success', durationMs: 14200 });
  $('tmRange').value = '7d';
  $('modelsTelemetryPane').hidden = true;
  for (const id of ['tmScene', 'tmModel']) Object.defineProperty($(id), 'options', { get: () => $(id).children });
  for (const [id, attribute, values] of [['tmTrendControls', 'metric', ['requests', 'tokens', 'latency', 'failover']],
    ['tmPieControls', 'dimension', ['scene', 'model', 'modelType', 'outcome']], ['tmWeightControls', 'weight', ['calls', 'tokens']]]) {
    $(id).append(...values.map((value) => { const control = make('button'); control.dataset[attribute] = value; return control; }));
  }
  const Option = function (text, value) { const option = make('option'); option.textContent = text; option.value = value; return option; };
  let resetCount = 0, confirm = false;
  const windowObj = { bridge: {
    summaryTelemetry: async (query) => telemetry.summary(query),
    summaryTelemetryReset: async () => { resetCount++; return telemetry.reset(); },
  } };
  const context = vm.createContext({ document, window: windowObj, Option, clearTimeout() {}, confirmAction: async () => confirm });
  vm.runInContext(read('ai-telemetry-ui.js'), context);
  await windowObj.aiTelemetryDashboard.refresh();
  assert.equal($('tmKpis').children.length, 6);
  assert.match($('tmNotice').textContent, /1 个请求 \/ 2 次模型调用/);
  assert.ok($('tmTrend').children.some((element) => element.tagName === 'PATH'));
  assert.ok($('tmPie').children.some((element) => element.tagName === 'CIRCLE'));
  assert.equal($('tmModelBars').children.length, 2);
  assert.equal($('tmArchBars').children.length, 2);
  assert.ok($('tmHourly').children.some((element) => element.tagName === 'RECT'));
  assert.match($('tmHourlyNote').textContent, /调用高峰/);

  $('tmTrend').clientWidth = 680;
  $('tmTrend').getBoundingClientRect = () => ({ left: 0, width: 680 });
  $('tmTrendStage').clientWidth = 680;
  const hitRect = $('tmTrend').children.findLast((el) => el.tagName === 'RECT');
  assert.ok(hitRect);
  const text = (element) => element.textContent + element.children.map(text).join('');
  hitRect.dispatch('mousemove', { clientX: 600 });
  assert.equal($('tmTrendTip').hidden, false);
  assert.match(text($('tmTrendTip')), /业务请求|实际模型调用/);
  hitRect.dispatch('mouseleave');
  assert.equal($('tmTrendTip').hidden, true);

  $('tmTrendControls').children[2].onclick();
  assert.match($('tmTrendNote').textContent, /P50\/P95/);
  $('tmTrendControls').children[3].onclick();
  assert.match($('tmTrendNote').textContent, /切备挽回/);
  $('tmPieControls').children[2].onclick();
  assert.match($('tmPieNote').textContent, /对比本地 Ollama 与云端 API/);
  $('tmPieControls').children[1].onclick();
  assert.match($('tmPieNote').textContent, /模型尝试/);
  $('tmPieLegend').children[0].onclick();
  assert.match($('tmDetailScope').textContent, /图表联动/);
  $('tmRequestRows').children[0].children[0].children[0].onclick();
  assert.equal($('tmRequestDialog').open, true);
  assert.match($('tmRequestDialogTitle').textContent, /request-safe/);
  assert.equal($('tmRequestDialogBody').children.filter((element) => element.className === 'telemetry-attempt').length, 2);
  assert.match(text($('tmRequestDialogBody')), /TIMEOUT/);
  assert.match(text($('tmRequestDialogBody')), /<img src=x onerror=alert\(1\)>/);
  $('tmSearch').value = 'missing-request';
  $('tmSearch').oninput();
  assert.match($('tmPageInfo').textContent, /匹配 0/);
  $('tmClearDetail').onclick();
  assert.match($('tmPageInfo').textContent, /匹配 1/);
  await $('tmReset').onclick();
  assert.equal(resetCount, 0);
  confirm = true;
  await $('tmReset').onclick();
  assert.equal(resetCount, 1);
  assert.match($('tmNotice').textContent, /0 个请求/);
  telemetry.recordCall({ scene: 'summary', modelName: 'Legacy', inputTokens: 500, outputTokens: 100, ok: true });
  await windowObj.aiTelemetryDashboard.refresh();
  assert.equal($('tmHistorical').hidden, false);
  assert.equal($('tmHistorical').open, true);
  assert.equal($('tmHistoricalKpis').children.length, 4);
  assert.match($('tmNotice').textContent, /旧版调用汇总/);
  assert.equal($('tmKpis').children[0].children[1].textContent, '0');
});

test('AI request dashboard ignores stale replies and labels read failures instead of reporting zero usage', async () => {
  const { $, document, make } = createFakeDom();
  const { createAiTelemetry } = require('../src/summary/ai-telemetry');
  $('modelsTelemetryPane').hidden = true;
  for (const id of ['tmScene', 'tmModel']) Object.defineProperty($(id), 'options', { get: () => $(id).children });
  const Option = function (text, value) { const option = make('option'); option.value = value; option.textContent = text; return option; };
  const pending = [];
  const windowObj = { bridge: { summaryTelemetry: () => new Promise((resolve) => pending.push(resolve)) } };
  const context = vm.createContext({ document, window: windowObj, Option, clearTimeout() {} });
  vm.runInContext(read('ai-telemetry-ui.js'), context);
  const first = windowObj.aiTelemetryDashboard.refresh();
  const second = windowObj.aiTelemetryDashboard.refresh();
  pending[1](createAiTelemetry().summary({ range: '7d' }));
  await second;
  const message = $('tmNotice').textContent;
  pending[0]({ ok: false });
  await first;
  assert.equal($('tmNotice').textContent, message);
  const failed = windowObj.aiTelemetryDashboard.refresh();
  pending[2]({ ok: false });
  await failed;
  assert.match($('tmNotice').textContent, /无法读取 AI 统计/);
});

test('summary-settings infers OpenAI compatible protocol from URL, renders failover topology, and preserves tested models', async () => {
  const { $, document } = createFakeDom([
    'modelType', 'modelBase', 'modelProtocol', 'modelProtocolLabel', 'modelBaseLabel', 'modelKeyLabel', 'modelKey',
    'modelClearKeyLabel', 'modelClearKey', 'modelTypeHint', 'modelEditor', 'modelEditorTitle', 'modelName', 'modelId',
    'modelCatalog', 'modelEditorNote', 'summaryModelList', 'modelListNote', 'storageAiNote', 'storageAiRules',
    'storageAiAdvice', 'storageAiImages', 'storageAiOcr', 'storageAiForm', 'btnNewSummaryModel', 'btnCloseModelEditor',
    'btnModelCatalog', 'btnTestSummaryModel', 'aiPrimaryName', 'aiPrimaryMeta', 'aiPrimaryStatus', 'aiBackupName',
    'aiBackupMeta', 'aiBackupStatus', 'aiBackupSelect', 'chkAiAutoFailover', 'btnVerifyFailoverChain', 'aiChainNote',
    'aiRouteAssistant', 'aiRouteSummary', 'chkAiLowReasoning',
  ]);
  const tabBtn = { addEventListener() {} };
  document.querySelector = () => tabBtn;
  const Option = function (text, value) { this.text = text; this.value = value; };
  let policySaved = null;
  const windowObj = {
    bridge: {
      summaryModels: async () => ({ ok: true, models: [], defaultId: null, fallbackId: '' }),
      saveSummaryModel: async (input) => ({ ok: true, record: { id: 'm1', ...input }, models: [], defaultId: null }),
      fallbackSummaryModel: async (id) => ({ ok: true, models: [], defaultId: 'm1', fallbackId: id }),
      saveAiPolicy: async (input) => { policySaved = input; return { ok: true, models: [], defaultId: 'm1', fallbackId: 'm2', policy: input }; },
      storageAiSettings: async () => ({ ok: true, config: { rules: '', advice: '', images: 'auto', ocr: 'auto' }, models: [] }),
    },
  };
  const ctx = vm.createContext({ $, document, window: windowObj, Option, URL });
  vm.runInContext(read('summary-settings.js'), ctx);
  ctx.bindModelSettings();

  $('modelType').value = 'compatible';
  $('modelBase').value = 'https://example.test/v1/responses';
  ctx.syncModelEditor();
  assert.equal($('modelProtocol').value, 'openai/responses');
  assert.equal($('modelProtocol').disabled, true);

  ctx.renderModelSettings({
    ok: true,
    defaultId: 'm1',
    fallbackId: 'm2',
    routing: { assistantModelId: 'm2', summaryModelId: '' },
    policy: { autoFailover: true, lowReasoning: true },
    models: [
      { id: 'm1', name: 'Primary', model: 'gpt-5', remote: true, base: 'https://api.openai.com/v1', protocol: 'openai/responses', tested: true },
      { id: 'm2', name: 'Local', model: 'qwen', remote: false, tested: true },
    ],
  });
  assert.equal($('summaryModelList').children.length, 2);
  assert.equal($('summaryModelList').children[0].classList.contains('is-default-card'), true);
  assert.equal($('summaryModelList').children[1].classList.contains('is-fallback-card'), true);
  assert.equal($('aiPrimaryName').textContent, 'Primary');
  assert.equal($('aiBackupName').textContent, 'Local');
  assert.equal($('aiRouteAssistant').value, 'm2');
  assert.equal($('chkAiAutoFailover').checked, true);
  ctx.editSummaryModel({ id: 'm2', name: 'Local', model: 'qwen', type: 'ollama', remote: false, tested: false });
  assert.equal($('modelEditor').hidden, false);
  assert.equal($('summaryModelList').children[1].classList.contains('is-editing'), true);
  assert.equal($('summaryModelList').children[0].classList.contains('is-editing'), false);
  $('btnCloseModelEditor').onclick();
  assert.equal($('modelEditor').hidden, true);
  assert.equal($('summaryModelList').children[1].classList.contains('is-editing'), false);
  await $('storageAiForm').onsubmit({ preventDefault() {} });
  assert.equal(policySaved.assistantModelId, 'm2');
});

test('summary-settings supports HTTP relay hints/badges and local Agent CLI editor fields', async () => {
  const { $, document } = createFakeDom([
    'modelType', 'modelBase', 'modelProtocol', 'modelProtocolLabel', 'modelBaseLabel', 'modelKeyLabel', 'modelKey',
    'modelClearKeyLabel', 'modelClearKey', 'modelTypeHint', 'modelEditor', 'modelEditorTitle', 'modelName', 'modelId',
    'modelCatalog', 'modelEditorNote', 'summaryModelList', 'modelListNote', 'storageAiNote', 'storageAiRules',
    'storageAiAdvice', 'storageAiImages', 'storageAiOcr', 'storageAiForm', 'btnNewSummaryModel', 'btnCloseModelEditor',
    'btnModelCatalog', 'btnTestSummaryModel', 'aiPrimaryName', 'aiPrimaryMeta', 'aiPrimaryStatus', 'aiBackupName',
    'aiBackupMeta', 'aiBackupStatus', 'aiBackupSelect', 'chkAiAutoFailover', 'btnVerifyFailoverChain', 'aiChainNote',
    'aiRouteAssistant', 'aiRouteSummary', 'chkAiLowReasoning',
    'modelAgentFields', 'modelAgentKind', 'modelAgentCommand', 'modelAgentArgsLabel', 'modelAgentArgs', 'modelAgentDetectStatus', 'btnDetectAgents',
  ]);
  const tabBtn = { addEventListener() {} };
  document.querySelector = () => tabBtn;
  const Option = function (text, value) { this.text = text; this.value = value; };
  const windowObj = {
    bridge: {
      summaryModels: async () => ({ ok: true, models: [], defaultId: '', fallbackId: '' }),
      discoverSummaryAgents: async () => ({ ok: true, agents: [{ kind: 'codex', label: 'Codex CLI', available: true, path: '/opt/homebrew/bin/codex' }] }),
      storageAiSettings: async () => ({ ok: true, config: { rules: '', advice: '', images: 'off', ocr: 'off' }, models: [] }),
    },
  };
  const ctx = vm.createContext({ $, document, window: windowObj, Option, URL });
  vm.runInContext(read('summary-settings.js'), ctx);
  ctx.bindModelSettings();

  $('modelType').value = 'compatible';
  $('modelBase').value = 'http://relay.example.com:3000/v1';
  ctx.syncModelEditor();
  assert.equal($('modelTypeHint').dataset.tone, 'warn');
  assert.match($('modelTypeHint').textContent, /HTTP 明文/);

  $('modelBase').value = 'http://127.0.0.1:3000/v1';
  ctx.syncModelEditor();
  assert.equal($('modelTypeHint').dataset.tone, undefined);

  $('modelType').value = 'agent';
  $('modelType').onchange();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal($('modelAgentFields').hidden, false);
  assert.equal($('modelKeyLabel').hidden, true);
  assert.equal($('modelBaseLabel').hidden, true);
  assert.equal($('modelId').value, 'default');
  assert.match($('modelAgentDetectStatus').textContent, /\/opt\/homebrew\/bin\/codex/);

  $('modelAgentKind').value = 'custom';
  $('modelAgentKind').onchange();
  assert.equal($('modelAgentArgsLabel').hidden, false);
  assert.equal($('modelAgentCommand').required, true);

  ctx.renderModelSettings({
    ok: true,
    defaultId: 'a1',
    fallbackId: 'h1',
    models: [
      { id: 'a1', name: 'Codex', type: 'agent', agentKind: 'codex', model: 'default', base: 'agent://codex', protocol: 'agent/codex', remote: true, tested: true },
      { id: 'h1', name: 'OneAPI', type: 'compatible', model: 'gpt-4o', base: 'http://127.0.0.1:3000/v1', protocol: 'openai/chat_completions', remote: true, tested: true },
    ],
  });
  assert.equal($('summaryModelList').children.length, 2);
  const textOf = (el) => [el.textContent || '', ...(el.children || []).map(textOf)].join(' ');
  assert.match(textOf($('summaryModelList').children[0]), /本机 Agent/);
  assert.match(textOf($('summaryModelList').children[1]), /HTTP 明文/);
});

test('formatMessageText avoids double-replacing mentions containing another @id', () => {
  const js = read('renderer.js');
  const slice = js.slice(js.indexOf('function escapeHtml('), js.indexOf('const GROUP_AVATAR_TONES'))
    + '\n' + js.slice(js.indexOf('function escapeRegExp('), js.indexOf('// ---- 页面切换'));
  const ctx = vm.createContext({});
  vm.runInContext(slice, ctx);
  const formatted = ctx.formatMessageText('@u1 and @u2', [
    { id: 'u1@c.us', name: 'Alice @u2' },
    { id: 'u2@c.us', name: 'Bob' },
  ]);
  assert.equal(formatted, '@Alice @u2 and @Bob');
});

test('workspace.js supports single-chat Plan A search via chatId, index/loaded fallback, and jump highlight', async () => {
  const { filters } = require('../src/shared/workspace-tools');
  assert.equal(filters({ q: 'hi', chatId: '12345@g.us' }).chatId, '12345@g.us');
  assert.equal(filters({ q: 'hi', chatId: 'bad\0id' }).chatId, undefined);
  assert.equal(filters({ type: 'image_video' }).type, 'image_video');
  assert.equal(filters({ type: 'link' }).type, 'link');

  const ids = [
    'workspaceKind', 'workspaceType', 'workspaceSearchDialog', 'workspaceSearchTitle',
    'workspaceKindFilter', 'workspaceSearchNote', 'workspaceSearchScope', 'workspaceResults',
    'btnWorkspaceSearch', 'workspaceSearchForm', 'btnRunSearch', 'workspaceQuery', 'workspaceSender',
    'waMemberQuickBlock', 'waMemberList',
  ];
  const { $, document } = createFakeDom(ids);
  const searchCalls = [];
  const jumped = [];
  const opened = [];
  let mode = 'loaded';
  const windowObj = {
    bridge: {
      workspaceSearch: async (input) => {
        searchCalls.push(input);
        if (mode === 'fallback') return { ok: false, error: 'Web 缓存未开启' };
        return {
          ok: true,
          more: false,
          hits: [{ chat: { id: 'c1@g.us', name: 'Ops Room', isGroup: true }, message: { id: 'm-old', body: 'older hit', time: '2026-01-01T00:00:00Z' } }],
        };
      },
      searchIndexQuery: async (input) => {
        searchCalls.push({ index: input });
        return {
          ok: true,
          hits: [{ messageId: 'm-idx', body: 'indexed hit', sender: 'Bob', ts: 1700000100 }],
        };
      },
    },
  };
  const ctx = vm.createContext({
    $,
    document,
    window: windowObj,
    latestStatus: { source: 'web', readyAt: 1 },
    currentChatId: 'c1@g.us',
    currentMessages: [],
    allChats: [{ id: 'c1@g.us', name: 'Ops Room', isGroup: true }],
    workspaceRevision: 0,
    searchDays: 0,
    recentDays: () => ({}),
    chatLabel: (c) => c.name || c.id,
    senderLabel: (m) => m.senderName || 'User',
    fmtTime: (v) => String(v || ''),
    mediaPlaceholder: () => '[Media]',
    recordSpan: () => 'span',
    selectConversationSource: () => {},
    switchPage: () => {},
    openChat: (c, id) => opened.push({ id, chatId: c.id }),
    jumpToLoadedWaMessage: (id) => { jumped.push(id); return id === 'm-loaded'; },
    searchLoadedWaMessages: () => [{ chat: { id: 'c1@g.us', name: 'Ops Room', isGroup: true }, message: { id: 'm-loaded', body: 'loaded hit', time: '2026-01-02T00:00:00Z' } }],
  });
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace.js'), 'utf8');
  vm.runInContext(src.slice(src.indexOf('  let workspaceSearchChat = null;'), src.indexOf("  $('exportDialog').onclose")), ctx);

  windowObj.openWhatsAppChatSearch({ id: 'c1@g.us', name: 'Ops Room', isGroup: true }, '部署');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal($('workspaceSearchDialog').open, true);
  assert.equal($('workspaceKindFilter').hidden, true);
  assert.equal($('workspaceQuery').value, '部署');
  assert.equal(searchCalls[0].chatId, 'c1@g.us');
  assert.equal($('workspaceResults').children.length, 1);

  $('workspaceResults').children[0].children[0].onclick();
  assert.deepEqual(opened, [{ id: 'm-old', chatId: 'c1@g.us' }]);

  mode = 'fallback';
  windowObj.openWhatsAppChatSearch({ id: 'c1@g.us', name: 'Ops Room', isGroup: true }, 'loaded');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal($('workspaceResults').children.length, 2);
  $('workspaceResults').children[1].children[0].onclick();
  assert.deepEqual(jumped, ['m-old', 'm-loaded']);
});

test('initResizablePanes binds draggable handles with min/max clamping, storage persistence, keyboard & reset across 4 workspace rails', () => {
  const { initResizablePanes, DEFAULT_RESIZABLE_RAILS } = require('../renderer/shared-tools');
  assert.deepEqual(DEFAULT_RESIZABLE_RAILS.map((r) => r.key), ['chats', 'assistant', 'storage', 'tasks']);

  const storageMap = new Map([['chatshub.rail.chats', '340']]);
  const storage = {
    getItem: (k) => storageMap.get(k) || null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: (k) => storageMap.delete(k),
  };
  const winListeners = new Map();
  const win = {
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => winListeners.get(ev)?.delete(fn),
  };
  const makeNode = (initialWidth = 300) => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const styleProps = new Map();
    const children = [];
    return {
      clientWidth: 1200,
      children,
      className: '',
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      style: {
        setProperty: (k, v) => styleProps.set(k, v),
        getPropertyValue: (k) => styleProps.get(k) || '',
        removeProperty: (k) => styleProps.delete(k),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k),
      getBoundingClientRect: () => ({ width: Number.parseFloat(styleProps.get('--chats-rail-width')) || initialWidth }),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      dispatch(ev, payload = {}) {
        for (const fn of listeners.get(ev) || []) fn({ preventDefault() {}, ...payload });
      },
      appendChild: (c) => children.push(c),
      querySelector: (sel) => (sel === '.pane-resizer' ? children.find((x) => x.className === 'pane-resizer') || null : null),
    };
  };
  const chatsHost = makeNode(1200);
  const waPane = makeNode(300);
  const body = makeNode(1200);
  const selectors = new Map([
    ['#page-chats', chatsHost],
    ['#waWorkspace > .inbox-pane', waPane],
  ]);
  const doc = {
    body,
    querySelector: (sel) => selectors.get(sel) || null,
    createElement: () => makeNode(0),
  };

  const bound = initResizablePanes(undefined, { doc, win, storage });
  assert.equal(bound.length, 1);
  assert.equal(chatsHost.style.getPropertyValue('--chats-rail-width'), '340px');
  const handle = waPane.children[0];
  assert.equal(handle.getAttribute('aria-valuenow'), '340');

  // Dragging respects max bound
  handle.dispatch('pointerdown', { button: 0, clientX: 340, pointerId: 1 });
  assert.equal(handle.classList.contains('is-resizing'), true);
  for (const fn of winListeners.get('pointermove') || []) fn({ clientX: 900 });
  assert.equal(chatsHost.style.getPropertyValue('--chats-rail-width'), '480px');
  for (const fn of winListeners.get('pointerup') || []) fn({});
  assert.equal(storageMap.get('chatshub.rail.chats'), '480');
  assert.equal(handle.classList.contains('is-resizing'), false);

  // Dragging below min clamps to min (220)
  handle.dispatch('pointerdown', { button: 0, clientX: 480, pointerId: 2 });
  for (const fn of winListeners.get('pointermove') || []) fn({ clientX: 50 });
  for (const fn of winListeners.get('pointerup') || []) fn({});
  assert.equal(chatsHost.style.getPropertyValue('--chats-rail-width'), '220px');

  // Keyboard nudge & double-click reset
  handle.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(chatsHost.style.getPropertyValue('--chats-rail-width'), '236px');
  handle.dispatch('dblclick');
  assert.equal(chatsHost.style.getPropertyValue('--chats-rail-width'), '');
  assert.equal(storageMap.has('chatshub.rail.chats'), false);
});

test('wechat bot scan-to-online flow keeps progress visible through connecting and shows green check stage', async () => {
  const { $, document, make } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  for (let i = 0; i < 3; i++) {
    const step = make('div');
    step.append(make('span'));
    $('wechatBotStageSteps').append(step);
  }
  const timeouts = [];
  let state = { ok: true, bound: false, connected: false, loginPending: false, phase: 'disconnected', settings: {}, transcriptRevision: 0, logRevision: 0 };
  const window = { bridge: { wechatBot: async (action) => {
    if (action === 'connect') {
      state = { ok: true, bound: false, connected: false, loginPending: true, phase: 'scan', qr: 'data:image/png;base64,QR1', settings: {}, transcriptRevision: 0, logRevision: 0 };
      return state;
    }
    if (action === 'scopes') return { ok: true, scopes: [] };
    if (action === 'conversation') return { ok: true, revision: 0, messages: [] };
    if (action === 'logs') return { ok: true, revision: 0, requests: [], entries: [] };
    return state;
  } } };
  const ctx = vm.createContext({
    window, document, setInterval: () => {},
    setTimeout: (fn) => { timeouts.push(fn); return { unref() {} }; },
    clearTimeout: () => {},
  });
  vm.runInContext(read('wechat-bot-ui.js'), ctx);
  document.dispatch('DOMContentLoaded');

  await window.refreshWechatBot();
  assert.equal($('wechatBotScan').hidden, true);

  await $('wechatBotConnect').onclick();
  assert.equal($('wechatBotScan').hidden, false);
  assert.equal($('wechatBotScan').dataset.stage, 'scan');
  assert.equal($('wechatBotScanOverlay').hidden, true);
  assert.equal($('wechatBotQrView').hidden, false);
  assert.equal($('wechatBotStageProgress').hidden, true);

  state = { ...state, phase: 'confirm' };
  await window.refreshWechatBot();
  assert.equal($('wechatBotScan').dataset.stage, 'confirm');
  assert.equal($('wechatBotQrWrap').dataset.scanned, 'true');
  assert.equal($('wechatBotScanOverlay').hidden, false);

  state = { ...state, loginPending: false, connected: true, bound: true, qr: '', phase: 'connecting', ownerId: 'wxid_1' };
  await window.refreshWechatBot();
  assert.equal($('wechatBotScan').hidden, false, 'connecting stays visible after phone confirmation');
  assert.equal($('wechatBotScan').dataset.stage, 'connecting');
  assert.equal($('wechatBotQrView').hidden, true);
  assert.equal($('wechatBotStageProgress').hidden, false);
  assert.equal($('wechatBotStageSteps').children[0].dataset.state, 'done');
  assert.equal($('wechatBotStageSteps').children[1].dataset.state, 'active');

  state = { ...state, phase: 'online', recipientReady: true };
  await window.refreshWechatBot();
  assert.equal($('wechatBotScan').hidden, false, 'online celebrates with checkmark circle');
  assert.equal($('wechatBotScan').dataset.stage, 'online');
  assert.equal($('wechatBotStageProgress').hidden, true);
  assert.equal($('wechatBotStageSuccess').hidden, false);
  assert.equal($('wechatBotStageTest').hidden, false);
  assert.equal($('wechatBotStageSteps').children[2].dataset.state, 'done');
  assert.ok(timeouts.length >= 1);

  $('wechatBotStageDismiss').onclick();
  assert.equal($('wechatBotScan').hidden, true);
});

test('wechat bot capability card displays AI status, unsupported hint, examples, and Settings AI navigation', async () => {
  const { $, document, make } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  const badge1 = make('em');
  const badge2 = make('em');
  const group1 = make('div');
  const group2 = make('div');
  group1.querySelector = (sel) => sel === '[data-ai-badge]' ? badge1 : null;
  group2.querySelector = (sel) => sel === '[data-ai-badge]' ? badge2 : null;
  const modelTabClicks = [];
  const modelsTabBtn = { click: () => modelTabClicks.push('models') };
  document.querySelectorAll = (sel) => sel === '#wechatBotCapGroups .bot-cap-ai-group' ? [group1, group2] : [];
  document.querySelector = (sel) => sel === '[data-setting="models"]' ? modelsTabBtn : null;
  const pageSwitches = [];
  let state = { ok: true, bound: true, connected: true, phase: 'online', modelReady: false, modelStatus: 'unconfigured', settings: {}, transcriptRevision: 0, logRevision: 0 };
  const window = { bridge: { wechatBot: async (action) => {
    if (action === 'scopes') return { ok: true, scopes: [] };
    if (action === 'conversation') return { ok: true, revision: 0, messages: [] };
    if (action === 'logs') return { ok: true, revision: 0, requests: [], entries: [] };
    return state;
  } } };
  const ctx = vm.createContext({ window, document, setInterval: () => {}, switchPage: (page) => pageSwitches.push(page) });
  vm.runInContext(read('wechat-bot-ui.js'), ctx);
  document.dispatch('DOMContentLoaded');

  // Even before first poll completes, AI banner & navigation are wired
  assert.equal($('wechatBotModelState').hidden, false);
  assert.equal($('wechatBotAiBanner').dataset.state, 'warn');
  $('wechatBotGoAi').onclick();
  assert.deepEqual(pageSwitches, ['settings']);
  assert.deepEqual(modelTabClicks, ['models']);

  state = { ...state, modelStatus: 'unsupported', modelName: 'codex-cli' };
  await window.refreshWechatBot();
  assert.equal($('wechatBotAiBanner').dataset.state, 'warn');
  assert.match($('wechatBotAiTitle').textContent, /暂不支持/);
  assert.equal(group1.dataset.aiLocked, 'true');
  assert.equal(badge1.textContent, '需先配置 AI');

  state = { ...state, modelReady: true, modelStatus: 'ready', modelName: 'DeepSeek-V3' };
  await window.refreshWechatBot();
  assert.equal($('wechatBotAiBanner').dataset.state, 'ready');
  assert.equal(group1.dataset.aiLocked, 'false');
  assert.equal(badge1.textContent, 'AI 驱动 · 已就绪');

  const html = read('index.html');
  assert.match(html, /id="wechatBotStageSteps"[\s\S]*id="wechatBotStageProgress"[\s\S]*id="wechatBotStageSuccess"/);
  assert.match(html, /id="wechatBotAiBanner"[\s\S]*id="wechatBotGoAi"[\s\S]*id="wechatBotCapGroups"/);
  assert.doesNotMatch(html, /id="wechatBotCloud"|id="wechatBotWorkbenchWrite"|id="wechatBotChat"/);
});

test('wechat bot toggles auto-save immediately and test button explains protocol until first inbound message', async () => {
  const { $, document } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  const configs = [];
  const state = {
    ok: true, bound: true, connected: true, phase: 'online', recipientReady: false,
    settings: { push: true, workbench: true, history: true, scopeMode: 'all', scopes: [] },
    transcriptRevision: 0, logRevision: 0,
  };
  const window = { bridge: { wechatBot: async (action, data) => {
    if (action === 'configure') { configs.push(data); return { ...state, settings: { ...data, scopes: [] } }; }
    if (action === 'scopes') return { ok: true, scopes: [] };
    if (action === 'conversation') return { ok: true, revision: 0, messages: [] };
    if (action === 'logs') return { ok: true, revision: 0, requests: [], entries: [] };
    return state;
  } } };
  const ctx = vm.createContext({ window, document, setInterval: () => {} });
  vm.runInContext(read('wechat-bot-ui.js'), ctx);
  document.dispatch('DOMContentLoaded');

  await window.refreshWechatBot();
  assert.equal($('wechatBotTest').disabled, true);
  assert.match($('wechatBotTest').title, /微信协议/);
  assert.equal($('wechatBotPolicyActions').hidden, true);
  $('wechatBotPush').checked = false;
  $('wechatBotPush').onchange();
  await flush();
  assert.equal(configs.length, 1);
  assert.deepEqual(structuredClone(configs[0]), {
    push: false, chat: true, workbench: true, workbenchWrite: true,
    history: true, allowCloud: true, scopeMode: 'all', scopes: [],
  });
});

test('wechat bot renders platform subscriptions panel with CRUD and voice transcript tag', async () => {
  const { $, document } = createFakeDom();
  $('wechatBotCard').getClientRects = () => [{}];
  $('wechatBotQr').removeAttribute = () => {};
  let subs = [{ id: 's1', kind: 'keyword', keyword: '合同', enabled: true, hitCount: 3 }];
  const state = { ok: true, bound: true, connected: true, phase: 'online', settings: { push: true, workbench: true, history: true, scopeMode: 'all', scopes: [] }, transcriptRevision: 1, logRevision: 0 };
  const window = { bridge: {
    wechatBot: async (action) => {
      if (action === 'conversation') return { ok: true, revision: 1, messages: [{ direction: 'in', kind: 'voice', text: '帮我查今天日程', at: 1000 }] };
      if (action === 'logs') return { ok: true, revision: 0, requests: [], entries: [] };
      if (action === 'scopes') return { ok: true, scopes: [] };
      return state;
    },
    assistantSubscriptions: async () => ({ ok: true, subscriptions: subs }),
    assistantSubscriptionUpsert: async ({ keyword }) => {
      subs = [...subs, { id: 's2', kind: 'keyword', keyword, enabled: true, hitCount: 0 }];
      return { ok: true, subscriptions: subs };
    },
    assistantSubscriptionToggle: async (id, enabled) => {
      subs = subs.map((s) => s.id === id ? { ...s, enabled } : s);
      return { ok: true, subscriptions: subs };
    },
    assistantSubscriptionDelete: async (id) => {
      subs = subs.filter((s) => s.id !== id);
      return { ok: true, subscriptions: subs };
    },
  } };
  const ctx = vm.createContext({ window, document, setInterval: () => {} });
  vm.runInContext(read('wechat-bot-ui.js'), ctx);
  document.dispatch('DOMContentLoaded');
  await flush();

  assert.equal($('wechatBotSubList').children.length, 1);
  assert.match($('wechatBotSubList').children[0].children[0].children[0].textContent, /合同/);

  $('wechatBotSubInput').value = '报价';
  await $('wechatBotSubForm').onsubmit({ preventDefault() {} });
  assert.equal($('wechatBotSubList').children.length, 2);
  assert.equal($('wechatBotSubInput').value, '');

  // Toggle pause & delete
  await $('wechatBotSubList').children[0].children[1].children[0].onclick();
  assert.equal(subs[0].enabled, false);
  await $('wechatBotSubList').children[1].children[1].children[1].onclick();
  assert.equal(subs.length, 1);

  await window.refreshWechatBot();
  const msgMeta = $('wechatBotTranscript').children[1].children[1].children[0];
  assert.ok(msgMeta.children.some((node) => node.textContent === '语音指令'));

  const html = read('index.html');
  assert.match(html, /id="wechatBotSubsCard"[\s\S]*id="wechatBotSubForm"[\s\S]*id="wechatBotSubList"/);
});

test('smart workbench supports native progress CTA, create/briefing/export modals, scheduled sorting, and batch selection', async () => {
  const { $, document, make, byId } = createFakeDom([
    'page-assistant', 'assistantProposalsList', 'proposalsSummary', 'assistantSortSelect',
    'btnAssistantBatchMode', 'assistantBatchBar', 'assistantBatchCount', 'btnBatchSelectAll',
    'btnBatchProgress', 'btnBatchResolve', 'btnBatchDismiss', 'btnBatchExport', 'btnBatchExit',
    'btnAssistantCreate', 'assistantCreateDialog', 'assistantCreateForm', 'assistantCreateKind',
    'assistantCreateTitleInput', 'assistantCreateTimeInput', 'assistantCreateLocationWrap',
    'assistantCreateLocationInput', 'assistantCreateSummaryInput', 'assistantCreateNote',
    'btnAssistantBriefing', 'assistantBriefingDialog', 'assistantBriefingSelect',
    'assistantBriefingContent', 'assistantBriefingNote', 'btnAssistantGenBriefing',
    'btnAssistantExport', 'assistantExportDialog', 'assistantExportForm', 'assistantExportIdsLabel',
    'assistantExportIdsText', 'assistantExportEvidence', 'assistantExportNote', 'btnAssistantExportCopy',
    'assistantMatterInspector', 'assistantEmptyInspector', 'inspectorFooterActions', 'inspectorTitleInput',
    'inspectorTimeInput', 'inspectorTimeWrap', 'inspectorTargetSelect', 'inspectorKindBadge',
    'inspectorStatusTag', 'inspectorConfidenceTag', 'inspectorSummaryText', 'inspectorReasonText',
    'inspectorEvidenceList', 'inspectorTimelineCount', 'btnToggleTimelineAll',
  ]);
  document.getElementById = (id) => byId.get(id) || null;
  document.createDocumentFragment = () => make('fragment');
  for (const dlgId of ['assistantCreateDialog', 'assistantBriefingDialog', 'assistantExportDialog']) {
    $(dlgId).showModal = () => { $(dlgId).open = true; $(dlgId).hidden = false; };
    $(dlgId).close = () => { $(dlgId).open = false; $(dlgId).hidden = true; };
    $(dlgId).querySelector = (sel) => {
      if (sel.includes('value="ids"')) return { checked: false };
      if (sel.includes('assistantExportScope')) return { value: 'filtered' };
      if (sel.includes('assistantExportFormat')) return { value: 'md' };
      return null;
    };
  }
  const tabs = ['pending', 'progressing', 'done'].map((tab) => {
    const btn = make('button');
    btn.dataset.proposalTab = tab;
    btn.setAttribute('aria-pressed', String(tab === 'pending'));
    return btn;
  });
  $('page-assistant').querySelectorAll = (sel) => (sel === '[data-proposal-tab]' ? tabs : []);
  $('page-assistant').classList.toggle('active', true);

  const now = Date.now();
  const calls = [];
  let proposals = [
    { id: 'p-late', kind: 'reminder_todo', status: 'pending', title: '后天待办', summary: '晚点到期', payload: { dueIso: new Date(now + 48 * 3600_000).toISOString() }, evidence: [{ id: 'e1', provider: 'wechat', chatName: '群A', timestamp: Math.floor(now / 1000) }], updatedAt: now },
    { id: 'p-soon', kind: 'calendar_event', status: 'pending', title: '逾期会议', summary: '已过期', payload: { startIso: new Date(now - 3600_000).toISOString() }, evidence: [{ id: 'e2', provider: 'platform', chatName: '工作台', timestamp: Math.floor(now / 1000) - 10 }], updatedAt: now - 10 },
  ];
  const window = {
    bridge: {
      assistantState: async (input) => { calls.push(['state', input?.filters?.sort]); return { ok: true, proposals, briefings: [{ dayKey: '2026-12-14', title: '今日简报', digestMarkdown: '# 今日重点' }], connectors: { connectors: {} }, counts: { pending: proposals.length, progressing: 0, done: 0 }, proposalPage: { offset: 0, limit: 150, total: proposals.length } }; },
      assistantProgress: async (id) => { calls.push(['progress', id]); return { ok: true }; },
      assistantCreate: async (payload) => { calls.push(['create', payload.title]); const item = { id: 'p-new', kind: payload.kind, status: 'pending', title: payload.title, payload: {}, evidence: [], updatedAt: now + 1 }; proposals = [item, ...proposals]; return { ok: true, proposal: item }; },
      assistantBatch: async (payload) => { calls.push(['batch', payload.action, payload.ids.length]); return { ok: true, updated: payload.ids.length, failed: 0 }; },
      assistantExport: async (payload) => { calls.push(['export', payload.scope, payload.format, payload.clipboardOnly]); return { ok: true, count: proposals.length }; },
      assistantGenerateBriefing: async () => { calls.push(['gen-brief']); return { ok: true, briefings: [{ dayKey: '2026-12-14', title: '今日最新简报', digestMarkdown: '# 最新内容' }] }; },
    },
  };
  const ctx = vm.createContext({ window, document, notifyApp: () => {} });
  vm.runInContext(read('ai-assistant-ui.js'), ctx);
  window.initAssistantWorkspace();
  await flush();

  // 1) Native progress CTA & copy Markdown exist on inspector footer without external apps
  const leftBtns = $('inspectorFooterActions').children[0].children;
  assert.ok(leftBtns.some((b) => /移入跟进中/.test(b.textContent)));
  assert.ok(leftBtns.some((b) => /复制 Markdown/.test(b.textContent)));
  await leftBtns.find((b) => /移入跟进中/.test(b.textContent)).onclick();
  assert.ok(calls.some((c) => c[0] === 'progress'));

  // 2) Sort by scheduled orders overdue/earlier first & attaches due pill
  $('assistantSortSelect').value = 'scheduled';
  $('assistantSortSelect').onchange();
  await flush();
  const groupBodies = $('assistantProposalsList').children[0].children.filter((n) => n.className === 'triage-day-group-body');
  assert.equal(groupBodies[0].children[0].dataset.triageProposal, 'p-soon');
  assert.ok(groupBodies[0].children[0].children[0].children.some((n) => /已逾期/.test(n.textContent)));

  // 3) Batch selection & batch action
  $('btnAssistantBatchMode').onclick();
  assert.equal($('assistantBatchBar').hidden, false);
  $('btnBatchSelectAll').onclick();
  assert.equal($('assistantBatchCount').textContent, '已选 2 项');
  await $('btnBatchResolve').onclick();
  assert.ok(calls.some((c) => c[0] === 'batch' && c[1] === 'resolve' && c[2] === 2));

  // 4) Create modal submits & closes
  $('btnAssistantCreate').onclick();
  assert.equal($('assistantCreateDialog').open, true);
  $('assistantCreateTitleInput').value = '手动新增汇报';
  await $('assistantCreateForm').onsubmit({ preventDefault() {} });
  assert.ok(calls.some((c) => c[0] === 'create' && c[1] === '手动新增汇报'));

  // 5) Briefing & Export modals
  $('btnAssistantBriefing').onclick();
  assert.equal($('assistantBriefingContent').textContent, '# 今日重点');
  await $('btnAssistantGenBriefing').onclick();
  assert.equal($('assistantBriefingContent').textContent, '# 最新内容');
  $('btnAssistantExport').onclick();
  await $('btnAssistantExportCopy').onclick();
  assert.ok(calls.some((c) => c[0] === 'export' && c[3] === true));

  const html = read('index.html');
  assert.match(html, /id="assistantExportDialog"[\s\S]*id="assistantCreateDialog"[\s\S]*id="assistantBriefingDialog"/);
});
