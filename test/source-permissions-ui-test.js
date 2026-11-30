'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const renderer = fs.readFileSync(require.resolve('../renderer/renderer.js'), 'utf8');
const section = (start, end) => renderer.slice(renderer.indexOf(start), renderer.indexOf(end));
const node = () => ({ dataset: {}, children: [], textContent: '', append(...children) { this.children.push(...children); }, replaceChildren() { this.children.length = 0; } });

async function main() {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  const access = [
    { provider: 'whatsapp', mode: 'desktop', connected: true, shared: true },
    { provider: 'wechat', mode: 'local', connected: true, shared: false },
  ];
  const sources = [{ ...access[0], id: 'fixture-wa', ready: true, capabilities: { messages: true } }];
  let response = { ok: true, access, sources }, copied, dismiss;
  const context = vm.createContext({ $: get, document: { createElement: node }, clearTimeout() {},
    setTimeout(callback) { dismiss = callback; }, window: { bridge: { async apiSources() { return response; }, async copyText(value) { copied = value; } } },
  });
  vm.runInContext(section('let waApiAccessPending', 'function renderConnectionPanel') + section('let apiSourceRequest', 'function renderAgentGuide'), context);
  const execute = (source) => vm.runInContext(source, context);
  execute("renderWaApiAccess({ state: 'ready', apiAccess: { whatsapp: true } })");
  assert.equal(get('btnSettingsWaShare').dataset.action, 'revoke');
  assert.equal(get('settingsWaAccess').textContent, 'API 已开放');
  execute("renderWaApiAccess({ state: 'disconnected' })");
  assert.equal(get('btnSettingsWaShare').textContent, '开放 API');
  assert.equal(get('btnSettingsWaShare').disabled, true);
  assert.equal(get('waApiAccessStatus').dataset.access,'closed');
  await execute('refreshApiSources()');
  const [whatsapp, wechat] = get('apiSourceList').children;
  assert.deepEqual(whatsapp.children[0].children.map((child) => child.textContent), ['WhatsApp · Desktop', '已开放']);
  assert.equal(whatsapp.children[1].textContent, '可读取：消息');
  assert.equal(wechat.children[0].children[1].dataset.access, 'closed');
  assert.equal(wechat.children.length, 2, 'closed sources must not expose a copy action');
  const copy = whatsapp.children[2];
  await copy.onclick();
  assert.equal(copied, 'fixture-wa');
  assert.match(get('appToast').textContent, /已复制/);
  dismiss();
  assert.equal(get('appToast').textContent, '');
  response = { ok: true, access: [{ ...access[0], shared: false }, access[1]], sources };
  await execute('refreshApiSources()');
  assert.equal(get('apiSourceNote').textContent, '0 个来源可通过 API 读取');
  assert.equal(get('apiSourceList').children[0].children.length, 2, 'revoked access takes precedence over a stale source');
  copied = undefined;
  await copy.onclick();
  assert.equal(copied, undefined, 'obsolete copy action must not read a stale source ID');
  response = { ok: false, access, sources: [] };
  await execute('refreshApiSources()');
  assert.equal(get('apiSourceList').children[0].children[1].textContent, '暂不可读取');
  assert.equal(get('apiSourceList').children[0].children.length, 2);
  console.log('Source permissions UI: independent authorization and readiness, copy only verified IDs, shared notices.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
