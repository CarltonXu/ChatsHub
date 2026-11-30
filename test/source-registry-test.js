'use strict';

const assert = require('node:assert/strict');
const { createSourceRegistry, mountSourceRoutes } = require('../src/api/source-registry');
const { loadReaderSkill, renderReaderSkill } = require('../src/api/reader-skill');

function adapter(label) {
  return {
    ready: () => true,
    conversations: async (limit) => ({ ok: true, total: 500, chats: [{ id: 'same-id', name: label, ignored: limit }] }),
    messages: async (id) => id !== 'same-id' ? { ok: false, error: 'chat_not_found' } : { ok: true, messages: [{ id: 'same-message', timestamp: 100, body: label, mediaUrl: 'file:///private/never-return', avatarUrl: 'file:///private/avatar' }] },
  };
}

async function main() {
  const routes = new Map();
  let auth;
  const r = createSourceRegistry();
  const removeWA = r.register({ provider: 'whatsapp', mode: 'web', adapter: adapter('fixture-wa') });
  const wxAdapter = adapter('fixture-wx');
  wxAdapter.search = async (id, q) => ({ ...await wxAdapter.messages(id), coverage: { scanned: 1, matches: q.length ? 1 : 0 } });
  wxAdapter.searchAccount = async () => ({ ok: true, hits: [{ conversation: { id: 'same-id', name: 'fixture-wx', disk: 'hidden' }, message: (await wxAdapter.messages('same-id')).messages[0] }], coverage: { scanned: 1, checkedConversations: 1 } });
  let cacheAvailable = true;
  wxAdapter.supports = (method) => method !== 'searchAccount' || cacheAvailable;
  wxAdapter.messagePagination = true;
  r.register({ provider: 'wechat', mode: 'fixture', adapter: wxAdapter });
  const [wa, wx] = r.list();
  assert.notEqual(wa.id, wx.id);
  const reader = renderReaderSkill(loadReaderSkill(), '::1', 7443);
  mountSourceRoutes({ use: (_, handler) => { auth = handler; }, get: (name, handler) => routes.set(name, handler) }, { token: 'fixture', registry: r, reader, version: 'test-build' });
  const send = async (route, params = {}, { address = '127.0.0.1', authorization = 'Bearer fixture', query = {} } = {}) => {
    let allowed = false;
    const reply = { code: 200, set() { return this; }, status(n) { this.code = n; return this; }, json(obj) { this.data = obj; return this; } };
    const req = { params, query, socket: { remoteAddress: address }, headers: { authorization } };
    auth(req, reply, () => { allowed = true; });
    if (allowed) await routes.get('/api/v2' + route)(req, reply);
    return reply;
  };
  assert.equal((await send('/sources', {}, { authorization: '' })).code, 401);
  assert.equal((await send('/sources', {}, { address: '192.0.2.5' })).code, 403);
  assert.equal((await send('/sources')).data.sources.length, 2);
  removeWA.setShared(false);
  assert.deepEqual((await send('/sources')).data.sources.map((source) => source.id), [wx.id]);
  await assert.rejects(r.read(wa.id,'messages','same-id'),{status:404});
  removeWA.setShared(true);
  const pendingPermission = r.read(wa.id,'messages','same-id');
  removeWA.setShared(false);
  removeWA.setShared(true);
  await assert.rejects(pendingPermission,{status:409});
  const status = await send('/status');
  assert.equal(status.data.apiVersion, 2);
  assert.equal(status.data.readySources, 2);
  assert.equal(status.data.sources[1].capabilities.messagePagination, true);
  assert.equal(status.data.sources[0].capabilities.messagePagination, false);
  assert.equal((await send('/status', {}, { authorization: '' })).code, 401);
  assert.equal((await send('/status', {}, { address: '192.0.2.5' })).code, 403);
  assert.equal(typeof (await send('/time')).data.timezone, 'string');
  const skill = await send('/skill/:name', { name: 'chatshub-reader' });
  assert.equal(skill.data.version, reader.manifest.version);
  assert.equal(status.data.baseUrl, 'http://[::1]:7443');
  assert.equal(skill.data.baseUrl, status.data.baseUrl);
  assert.equal(skill.data.markdown, reader.markdown);
  assert.equal(skill.data.contentHash, status.data.skill.contentHash);
  assert.equal((await send('/skill/:name', { name: 'chatshub-reader' }, { authorization: '' })).code, 401);
  assert.equal((await send('/skill/:name', { name: 'chatshub-reader' }, { address: '192.0.2.5' })).code, 403);
  assert.match(skill.data.markdown, /\/api\/v2\/status/);
  assert.equal((await send('/skill/:name', { name: 'wrong' })).code, 404);
  const route = '/sources/:sourceId/conversations/:conversationId/messages';
  const at = (sourceId) => send(route, { sourceId, conversationId: 'same-id' });
  assert.equal((await at(wa.id)).data.messages[0].body, 'fixture-wa');
  const fromWeChat = (await at(wx.id)).data.messages[0];
  assert.equal(fromWeChat.body, 'fixture-wx');
  assert.equal(fromWeChat.mediaUrl, undefined);
  assert.equal(fromWeChat.avatarUrl, undefined);
  const filtered = await send(route, { sourceId: wx.id, conversationId: 'same-id' }, { query: { q: 'NOT PRESENT' } });
  assert.deepEqual(filtered.data.messages, []);
  assert.equal(filtered.data.coverage.scanned, 1);
  assert.equal(filtered.data.coverage.filtered, 'current_page');
  assert.equal((await send(route, { sourceId: wx.id, conversationId: 'same-id' }, { query: { q: ['x','y'] } })).code, 400);
  const dated = (query) => send(route, { sourceId: wx.id, conversationId: 'same-id' }, { query });
  assert.equal((await dated({ from: '100', until: '101' })).data.messages.length, 1);
  assert.equal((await dated({ until: '100' })).data.messages.length, 0);
  assert.equal((await dated({ from: '101', until: '100' })).code, 400);
  assert.equal((await dated({ from: ['100'] })).code, 400);
  const search = '/sources/:sourceId/conversations/:conversationId/search';
  const searchArgs = { conversationId: 'same-id', sourceId: wx.id };
  const history = await send(search, searchArgs, { query: { q: 'fixture' } });
  assert.equal(history.code, 200);
  assert.equal(history.data.messages[0].body, 'fixture-wx');
  assert.equal(history.data.messages[0].mediaUrl, undefined);
  assert.equal((await send(search, { ...searchArgs, sourceId: wa.id }, { query: { q: 'fixture' } })).code, 501);
  assert.equal((await send(search, searchArgs, { query: {} })).code, 400);
  const account = '/sources/:sourceId/search';
  const accountHit = await send(account, { sourceId: wx.id }, { query: { q: 'fixture' } });
  assert.equal(accountHit.code, 200);
  assert.equal(accountHit.data.hits[0].conversation.disk, undefined);
  assert.equal(accountHit.data.hits[0].message.mediaUrl, undefined);
  assert.equal(accountHit.data.coverage.checkedConversations, 1);
  assert.equal((await send(account, { sourceId: wa.id }, { query: { q: 'fixture' } })).code, 501);
  assert.equal((await send(account, { sourceId: wx.id }, { query: { q: 'fixture' }, authorization: '' })).code, 401);
  cacheAvailable = false;
  assert.equal((await send('/sources')).data.sources[1].capabilities.accountSearch, false);
  assert.equal((await send(account, { sourceId: wx.id }, { query: { q: 'fixture' } })).code, 501);
  const pending = r.read(wa.id, 'messages', 'same-id');
  removeWA();
  await assert.rejects(pending, { message: 'source_changed' });
  assert.equal((await at(wa.id)).code, 404);
  assert.equal((await at(wx.id)).code, 200);
  assert.equal(loadReaderSkill().manifest.name, 'chatshub-reader');
  console.log('Source registry passed: loopback and token enforcement, isolated IDs, stale reads, normalized payload, branded Reader.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
