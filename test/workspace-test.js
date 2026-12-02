'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { openWebCache } = require('../src/whatsapp/web-cache');
const { filters, formatExport } = require('../src/shared/workspace-tools');

async function eventually(test) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return;
    await wait(25);
  }
  assert.fail('Timed out waiting for simulated sync');
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-workspace-'));
  let service;
  try {
    const chat = { id: 'test@g.us', name: 'Project', isGroup: true, lastMessageTime: 100 };
    const fixture = { id: 'msg-1', body: '=example', timestamp: 100, senderName: 'Alice', type: 'image', mediaDataUrl: 'data:image/png;base64,privatetest' };
    const a = await openWebCache(path.join(root, 'unit'), 'account-a');
    await a.replaceChats([chat]);
    await a.writeMessages(chat.id, [fixture, fixture]);
    assert.equal((await a.stats()).messages, 1);
    assert.equal((await a.thread(chat.id))[0].mediaDataUrl, undefined);
    assert.equal((await a.search({...filters({q:'Project'}),reader:true})).hits.length,0);
    assert.equal((await a.search({...filters({q:'Alice'}),reader:true})).hits.length,1);
    assert.equal((await a.search(filters({ q: 'example', sender: 'alice', kind: 'group', from: 99, until: 101, type: 'image' }))).hits.length, 1);
    assert.equal((await a.search(filters({ q: 'example', kind: 'personal' }))).hits.length, 0);
    assert.equal((await a.search(filters({ q: "x' ); --" }))).hits.length, 0);
    const b = await openWebCache(path.join(root, 'unit'), 'account-b');
    assert.deepEqual(await b.thread(chat.id), []);
    assert.equal((await b.stats()).chats, 0);
    const reopened = await openWebCache(path.join(root, 'unit'), 'account-a');
    assert.equal((await reopened.thread(chat.id)).length, 1);
    const moreMessages = Array.from({ length: 40 }, (_, index) => ({ ...fixture, id: `ex-${String(index).padStart(2, '0')}`, timestamp: 101, body: `Row ${index}` }));
    await reopened.writeMessages(chat.id, moreMessages);
    const context = await reopened.messageContext(chat.id, 'ex-20');
    assert.equal(context.length, 25);
    assert.equal(context[12].id, 'ex-20');
    assert.equal(context[0].id, 'ex-08');
    assert.equal(context.at(-1).id, 'ex-32');
    assert.deepEqual((await reopened.messageContext(chat.id,'ex-20',{before:0,after:1})).map(row=>row.id),['ex-20','ex-21']);
    assert.deepEqual(await b.messageContext(chat.id, 'ex-20'), []);
    assert.deepEqual((await reopened.search(filters({ q: 'nomatch' }))).coverage, { count: 41, first: 100, last: 101 });
    const output = formatExport({ title: 'Test', format: 'csv', from: 99, until: 101, messages: [fixture, { ...fixture, timestamp: 101 }] });
    assert.equal(output.count, 1);
    assert.match(output.content, /"'=example"/);
    assert.doesNotMatch(output.content, /privatetest/);
    assert.equal(JSON.parse(formatExport({ title: 'Test', format: 'json', messages: [fixture] }).content).scope, 'loaded_messages');
    assert.match(formatExport({ title: 'Test', format: 'md', messages: [fixture] }).content, /仅导出已加载记录/);

    // Use a fake WhatsApp client; exercise real cache persistence, service hooks, and account transitions.
    let fake, account = 'a@c.us', fullReads = 0;
    const userData = path.join(root, 'service');
    // Simulate a previously paired profile; a fresh profile waits for explicit login.
    await fs.mkdir(path.join(userData,'.wwebjs_auth','session-whatsapp-api','Default','IndexedDB'),{recursive:true});
    const message = { id: { _serialized: fixture.id }, from: chat.id, body: 'incremental test', timestamp: 101, type: 'chat', getMentions: async () => [] };
    let mediaCalls = 0;
    const image = { ...message, id: { _serialized: 'img-1' }, type: 'image', hasMedia: true, downloadMedia: async () => { mediaCalls++; return { data: 'cGl4ZWw=', mimetype: 'image/png' }; } };
    const webChat = { id: { _serialized: chat.id }, name: chat.name, isGroup: true, fetchMessages: async () => [] };
    class Client extends EventEmitter {
      constructor() { super(); fake = this; this.info = { wid: { _serialized: account }, pushname: 'Fixture' }; }
      async initialize() { this.emit('ready'); }
      async destroy() {}
      async getProfilePicUrl() { return null; }
      async getChats() { fullReads++; return [webChat]; }
      async getChatById() { return webChat; }
      async getMessageById() { return image; }
      async getContactById() { return { name: 'Fixture', getProfilePicUrl: async () => null }; }
    }
    const id = require.resolve('whatsapp-web.js');
    require.cache[id] = { exports: { Client, LocalAuth: class {} } };
    const browserOptions = require('../src/whatsapp/browser-options');
    require.cache[require.resolve('../src/whatsapp/browser-options')].exports = {
      ...browserOptions,
      findBrowsers: () => ({installed:[{mode:'system-chrome',label:'Fixture browser',executablePath:'/fixture/browser'}]}),
    };
    const { startService } = require('../src/whatsapp/wa-service');
    service = await startService({ port: Number(process.env.WORKSPACE_TEST_PORT || 6159), token: 'fixture-token', userDataPath: userData, webCache: true, log: () => {} });
    await eventually(() => service.getState() === 'ready');
    assert.equal((await service.readChats('all')).count, 1);
    webChat.lastMessage = message;
    fake.emit('message_create', message);
    fake.emit('message_create', message);
    await eventually(async () => (await service.cachedThread(chat.id)).length === 1);
    assert.equal((await service.readChats('all', undefined, { preferCache: true })).cached, true);
    assert.equal(fullReads, 1);
    assert.deepEqual((await service.messageContext(chat.id, fixture.id)).messages.map((m) => m.id), [fixture.id]);
    webChat.fetchMessages = async () => [image];
    const thread = await service.readMessages(chat.id,200);
    assert.ok(thread.ok);
    assert.equal(thread.messages[0].mediaDataUrl, null);
    assert.equal(mediaCalls, 0);
    assert.equal(await service.readImage('unrelated@c.us', image.id._serialized), null);
    assert.equal(await service.readImage(chat.id, image.id._serialized), 'data:image/png;base64,cGl4ZWw=');
    assert.equal(mediaCalls, 1);
    webChat.fetchMessages = async () => [];

    fake.emit('message_revoke_everyone', { ...message, id: { _serialized: 'revoked' } }, message);
    await eventually(async () => (await service.cachedThread(chat.id)).some((m) => m.type === 'revoked'));
    assert.equal((await service.workspaceSearch(filters({ q: 'incremental test', type: 'chat' }))).hits.length, 0);
    account = 'b@c.us';
    await service.restart();
    await eventually(() => service.getState() === 'ready');
    assert.deepEqual(await service.cachedThread(chat.id), []);
    account = 'a@c.us';
    await service.restart();
    await eventually(() => service.getState() === 'ready');
    assert.ok((await service.cachedThread(chat.id)).some((m) => m.type === 'revoked'));
    await service.setWebCache(false, true);
    assert.deepEqual(await service.cachedThread(chat.id), []);
    await assert.rejects(fs.stat(path.join(userData, 'web-cache')), { code: 'ENOENT' });
    console.log('Workspace tests passed: real SQLite persistence, incremental updates, revoke, account isolation, search, export, clear');
  } finally {
    if (service) await service.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
