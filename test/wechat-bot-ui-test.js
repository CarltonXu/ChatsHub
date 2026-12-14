'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

test('bot scopes can filter and select across pages without resetting permission edits', async () => {
  const elements = new Map();
  const node = () => ({ value: '', dataset: {}, children: [], setAttribute() {}, removeAttribute() {}, getClientRects: () => [true],
    append(...children) { this.children.push(...children); }, replaceChildren() { this.children.length = 0; } });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  const today = Math.floor(Date.now() / 1000);
  const scope = (key, provider, kind, lastMessageTime) => ({ key, name: key, provider, kind, lastMessageTime });
  const saved = scope('older', 'whatsapp', 'contact', today - 14 * 86400);
  const recent = Array.from({ length: 31 }, (_, index) => scope(`chat-${index}`, 'wechat', 'group', today - index));
  let settings = { history: true, scopeMode: 'selected', scopes: [saved] }, submit;
  const status = () => ({ ok: true, bound: true, connected: true, phase: 'online', settings, logRevision: -1, transcriptRevision: -1 });
  const window = { bridge: { wechatBot(action, data) {
    if (action === 'status') return status();
    if (action === 'scopes') return { ok: true, scopes: [saved, ...recent.slice().reverse()] };
    if (action === 'configure') return new Promise((resolve) => {
      submit = () => { settings = { ...data, scopes: [saved, ...recent].filter((item) => data.scopes.includes(item.key)) }; resolve(status()); };
    });
    assert.fail(`unexpected action: ${action}`);
  } } };
  const document = { getElementById: (id) => get(id.replace(/^wechatBot/, '')), createElement: node, addEventListener(_event, fn) { fn(); } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../renderer/wechat-bot-ui.js'), 'utf8'), { document, window, setInterval() {} });
  await window.refreshWechatBot();
  assert.equal(get('History').checked, true);
  get('ScopeActivity').value = '7'; get('ScopeActivity').onchange();
  assert.match(get('ScopeCount').textContent, /匹配 31 项/);
  assert.equal(get('Scopes').children[0].children[0].textContent, 'chat-0');
  get('ScopeSelectPage').onclick();
  assert.match(get('ScopeCount').textContent, /已选 31\/500/);
  get('ScopeSelectAll').onclick();
  assert.match(get('ScopeCount').textContent, /已选 32\/500/);
  get('ScopeClearMatched').onclick();
  assert.match(get('ScopeCount').textContent, /已选 1\/500/);
  get('ScopeSelectAll').onclick();
  get('Workbench').checked = true;
  get('Policies').onsubmit({ preventDefault() {} });
  get('History').checked = false;
  submit();
  await new Promise(setImmediate);
  await window.refreshWechatBot();
  assert.equal(settings.workbench, true);
  assert.equal(settings.history, true);
  assert.equal(settings.scopes.length, 32);
  assert.equal(get('History').checked, false, 'save response and polling preserve the newer draft');
});
