'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startService } = require('../src/whatsapp/wa-service');
const { createDesktopSource } = require('../src/whatsapp/desktop-source');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desktop-'));
  const db = path.join(dir, 'Test ChatStorage.sqlite');
  const sql = (statement) => execFileSync('/usr/bin/sqlite3', [db, statement]);
  let svc;
  try {
    fs.writeFileSync(path.join(dir, 'avatar.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=', 'base64'));
    sql(`CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
      CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE REAL, ZPUSHNAME TEXT, ZTEXT TEXT, ZISFROMME INTEGER, ZFROMJID TEXT);
      INSERT INTO ZWACHATSESSION VALUES (1,'111@c.us','Alice'), (2,'2@g.us','Team'), (3,'status@broadcast','Status');
      INSERT INTO ZWAMESSAGE VALUES (1,2,100,'Bob','Earlier',0,'222@c.us'), (2,1,101,'Alice','Late',0,'111@c.us'),
        (3,2,102,NULL,'It''s ready',1,NULL), (4,3,103,NULL,'Private status',0,NULL);`);
    sql(`ALTER TABLE ZWAMESSAGE ADD COLUMN ZGROUPMEMBER INTEGER;
      ALTER TABLE ZWACHATSESSION ADD COLUMN ZPROFILEPICTUREPATH TEXT;
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID TEXT, ZCONTACTNAME TEXT, ZAVATARPATH TEXT);
      CREATE TABLE ZWACONTACT (ZJID TEXT, ZNAME TEXT, ZISME INTEGER, ZAVATARPATH TEXT);
      INSERT INTO ZWAGROUPMEMBER VALUES (1,'222@c.us','Lincoln','avatar.png');
      INSERT INTO ZWACONTACT VALUES ('333@c.us','My profile',1,'avatar.png');
      UPDATE ZWAMESSAGE SET ZPUSHNAME='IAA=', ZGROUPMEMBER=1, ZFROMJID='2@g.us' WHERE Z_PK=1;
      UPDATE ZWACHATSESSION SET ZPROFILEPICTUREPATH='avatar.png' WHERE Z_PK=2;
      UPDATE ZWACHATSESSION SET ZPROFILEPICTUREPATH='/etc/hosts' WHERE Z_PK=1;`);
    await assert.rejects(createDesktopSource(path.join(dir, 'absent.sqlite')).probe(), /未找到/);
    const unsupported = path.join(dir, 'unsupported.sqlite');
    execFileSync('/usr/bin/sqlite3', [unsupported, 'CREATE TABLE unrelated (id INTEGER);']);
    await assert.rejects(createDesktopSource(unsupported).probe(), /不兼容/);
    const adapter=createDesktopSource(db);
    await adapter.probe();
    const metadata=await adapter.listChats('all',{metadataOnly:true});
    assert.deepEqual(metadata.chats.map(({name,isGroup})=>[name,isGroup]),[['Team',true],['Alice',false]]);
    assert.equal(metadata.chats[0].avatarUrl,undefined);
    const firstApiPage=await adapter.getMessages('2@g.us',1,{apiPage:true});
    const secondApiPage=await adapter.getMessages('2@g.us',1,{apiPage:true,offset:firstApiPage.nextOffset});
    assert.deepEqual(firstApiPage.messages.map(({id})=>id),['3']);
    assert.deepEqual(secondApiPage.messages.map(({id,senderName})=>[id,senderName]),[['1','Lincoln']]);
    assert.equal(secondApiPage.nextOffset,null);
    if (process.env.DESKTOP_TEST_LOCAL_ONLY === '1') {
      console.log('Desktop SQLite fixture: metadata-only list and real message offset pagination passed');
      return;
    }
    const port = Number(process.env.DESKTOP_TEST_PORT || 6149);
    let shared=false;
    svc = await startService({ port, token: 'fixture-token', source: 'desktop', desktopPath: db, apiAccess:()=>shared, log: () => {} });
    const base = `http://127.0.0.1:${port}`;
    const get = (route, auth = true) => fetch(base + route, { headers: auth ? { Authorization: 'Bearer fixture-token' } : {}, signal: AbortSignal.timeout(15000) });
    const json = async (route) => {
      const res = await get(route);
      assert.equal(res.status, 200, route);
      return res.json();
    };
    const health = await (await get('/health', false)).json();
    assert.equal(health.source, 'desktop');
    assert.equal(health.ready, true);
    assert.equal(health.me, null);
    assert.equal(svc.getInfo().me.pushname, 'My profile');
    assert.match(svc.getInfo().me.avatarUrl, /^data:image\/png/);
    assert.equal((await json('/api/v1/status')).listenHost, '127.0.0.1');
    assert.equal((await get('/api/v1/chats', false)).status, 401);
    assert.equal((await get('/api/v1/qr')).status, 409);
    const chats = await json('/api/v1/chats');
    assert.deepEqual(chats.chats.map((c) => c.name), ['Team', 'Alice']);
    assert.equal(chats.chats[0].lastMessage.fromMe, true);
    assert.match(chats.chats[0].avatarUrl, /^data:image\/png/);
    assert.equal(chats.chats[1].avatarUrl, null);
    const thread = await json('/api/v1/chat_messages?chatId=2%40g.us&limit=all');
    assert.deepEqual(thread.messages.map((m) => m.body), ['Earlier', "It's ready"]);
    assert.equal(thread.messages[0].senderName, 'Lincoln');
    assert.equal(thread.messages[0].author, '222@c.us');
    assert.match(thread.messages[0].avatarUrl, /^data:image\/png/);
    assert.equal(thread.messages[0].time, '2001-01-01T00:01:40.000Z');
    assert.equal((await json('/api/v1/chat_messages?chatId=2%40g.us&limit=1')).complete, false);
    assert.equal((await get('/api/v1/chat_messages?chatId=missing')).status, 404);
    assert.equal((await json('/api/v1/contacts?q=ali')).contacts[0].name, 'Alice');
    assert.equal((await json('/api/v1/search?q=' + encodeURIComponent("it's"))).hits[0].message.body, "It's ready");
    assert.deepEqual((await json('/api/v2/sources')).sources,[],'a source is private by default');
    shared=true;
    assert.equal(svc.setApiAccess(true),true);
    const {sources}=await json('/api/v2/sources');
    assert.equal(sources.length,1);
    assert.equal(sources[0].capabilities.messagePagination,true);
    const apiGroup=await fetch(`${base}/api/v2/exports/group`,{method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'},
      body:JSON.stringify({sourceId:sources[0].id,conversationId:'2@g.us',limit:1,maxPages:2,format:'json'}),signal:AbortSignal.timeout(15000)});
    assert.equal(apiGroup.status,200);
    assert.equal(apiGroup.headers.get('X-ChatsHub-Pages'),'2');
    assert.deepEqual((await apiGroup.json()).messages.map(({text})=>text),['Earlier',"It's ready"]);
    const localSearch = await svc.workspaceSearch({
      q: 'Earlier', sender: 'Lincoln', kind: 'group', type: 'chat', from: 978307299, until: 978307301,
    });
    assert.equal(localSearch.scope, 'desktop');
    assert.deepEqual(localSearch.hits.map(({ message }) => message.body), ['Earlier']);
    assert.equal(localSearch.hits[0].message.mediaPath, undefined);
    assert.deepEqual((await svc.messageContext('2@g.us', '1')).messages.map((m) => m.id), ['1', '3']);
    assert.equal((await svc.messageContext('111@c.us', '1')).ok, false);
    assert.equal((await svc.messageContext('status@broadcast', '4')).ok, false);
    assert.equal((await svc.messageContext('2@g.us', '1 OR 1')).ok, false);
    const summary = await svc.readSummaryHistory('2@g.us', { all: true }, 10, () => {}, new AbortController().signal);
    assert.deepEqual(summary.messages.map((m) => m.id), ['3', '1']);
    const capped = await svc.readSummaryHistory('2@g.us', { all: true }, 1, () => {}, new AbortController().signal);
    assert.equal(capped.messages.length, 1);
    assert.match(capped.reason, /上限/);
    const dated = await svc.readSummaryHistory('2@g.us', { from: 978307299, until: 978307301 }, 10, () => {}, new AbortController().signal);
    assert.deepEqual(dated.messages.map((m) => m.id), ['1']);
    assert.ok((await json('/api/v1/status')).desktop.lastReadAt);
    sql(`INSERT INTO ZWAMESSAGE (Z_PK,ZCHATSESSION,ZMESSAGEDATE,ZPUSHNAME,ZTEXT,ZISFROMME,ZFROMJID) VALUES (5,1,105,'Alice','Newly committed',0,'111@c.us');`);
    assert.equal((await json('/api/v1/chats')).chats[0].name, 'Alice');
    sql(`WITH RECURSIVE ids(n) AS (SELECT 10 UNION ALL SELECT n+1 FROM ids WHERE n<259)
      INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID, ZPARTNERNAME)
      SELECT n, (10000+n) || '@c.us', 'Test chat ' || n FROM ids;`);
    const all = await svc.readChats('all');
    assert.equal(all.total, 252);
    assert.equal(all.count, all.total);
    assert.equal(new Set(all.chats.map((chat) => chat.id)).size, all.total);
    assert.equal(all.chats[0].name, 'Alice');
    const limited = await json('/api/v1/chats?limit=200');
    assert.equal(limited.count, 200);
    assert.equal(limited.total, 252);
    await svc.restart();
    assert.equal((await json('/api/v1/status')).ready, true);
    console.log('Desktop SQLite fixture and authenticated HTTP integration passed');
  } finally {
    if (svc) await svc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
