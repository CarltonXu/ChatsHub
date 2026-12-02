'use strict';

const assert = require('node:assert/strict');
const { createSourceRegistry, mountSourceRoutes } = require('../src/api/source-registry');
const { loadReaderSkill, renderReaderSkill } = require('../src/api/reader-skill');

function adapter(label) {
  return {
    ready: () => true,
    readerConversations:async()=>({ok:true,chats:[{id:'same-id',name:label,ignored:'not public'}]}),
    messages: async (id) => id !== 'same-id' ? { ok: false, error: 'chat_not_found' } : { ok: true, messages: [{ id: 'same-message', timestamp: 100, body: label, mediaUrl: 'file:///private/never-return', avatarUrl: 'file:///private/avatar' }] },
  };
}

async function main() {
  const routes = new Map();
  let auth;
  const r = createSourceRegistry();
  const removeWA = r.register({ provider: 'whatsapp', mode: 'web', adapter: adapter('fixture-wa') });
  const wxAdapter = adapter('fixture-wx');
  let cacheAvailable=true;
  wxAdapter.readerSearch=()=>{};
  wxAdapter.supports=method=>method!=='readerSearch'||cacheAvailable;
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
  const at=sourceId=>send('/contacts',{}, {query:{sourceId}});
  assert.equal((await at(wa.id)).data.conversations[0].name,'fixture-wa');
  const fromWeChat=(await at(wx.id)).data.conversations[0];
  assert.equal(fromWeChat.name,'fixture-wx');assert.equal(fromWeChat.ignored,undefined);
  assert.match(fromWeChat.identity.md5,/^[a-f0-9]{32}$/);
  const both=await send('/contacts',{}, {query:{q:'fixture'}});
  assert.equal(both.data.conversations.length,2);
  for(const old of ['/recent_chat','/sources/:sourceId/conversations','/sources/:sourceId/groups','/sources/:sourceId/resolve','/sources/:sourceId/search','/sources/:sourceId/conversations/:conversationId/search','/sources/:sourceId/conversations/:conversationId/messages']){
    assert.equal(routes.has('/api/v2'+old),false);
  }
  cacheAvailable=false;
  assert.equal((await send('/sources')).data.sources[1].capabilities.pagedSearch,false);
  const pending = r.read(wa.id, 'messages', 'same-id');
  removeWA();
  await assert.rejects(pending, { message: 'source_changed' });
  assert.equal((await at(wa.id)).code, 404);
  assert.equal((await at(wx.id)).code, 200);
  assert.equal(loadReaderSkill().manifest.name, 'chatshub-reader');
  console.log('Source registry passed: loopback and token enforcement, isolated IDs, stale reads, normalized payload, branded Reader.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
