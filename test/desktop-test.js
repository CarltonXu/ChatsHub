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
      ALTER TABLE ZWACHATSESSION ADD COLUMN ZUNREADCOUNT INTEGER;
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID TEXT, ZCONTACTNAME TEXT, ZAVATARPATH TEXT, ZCHATSESSION INTEGER, ZISACTIVE INTEGER);
      CREATE TABLE ZWACONTACT (ZJID TEXT, ZNAME TEXT, ZISME INTEGER, ZAVATARPATH TEXT);
      INSERT INTO ZWAGROUPMEMBER VALUES (1,'222@c.us','Lincoln','avatar.png',2,1),
        (2,'333@c.us','My profile',NULL,2,1),(3,'444@c.us','Former',NULL,2,0),(4,'555@c.us','Other',NULL,999,1);
      INSERT INTO ZWACONTACT VALUES ('333@c.us','My profile',1,'avatar.png'),('111@c.us','Alternate',0,NULL);
      UPDATE ZWAMESSAGE SET ZPUSHNAME='IAA=', ZGROUPMEMBER=1, ZFROMJID='2@g.us' WHERE Z_PK=1;
      UPDATE ZWACHATSESSION SET ZPROFILEPICTUREPATH='avatar.png' WHERE Z_PK=2;
      UPDATE ZWACHATSESSION SET ZUNREADCOUNT=4 WHERE Z_PK=1;
      UPDATE ZWACHATSESSION SET ZPROFILEPICTUREPATH='/etc/hosts' WHERE Z_PK=1;`);
    const resources=path.join(dir,'voice');fs.mkdirSync(resources);
    fs.writeFileSync(path.join(resources,'wechat-speech'),'#!/bin/sh\nprintf "fixture voice"\n',{mode:0o755});
    fs.writeFileSync(path.join(dir,'voice.wav'),Buffer.from('RIFF1234WAVE'));
    sql(`ALTER TABLE ZWAMESSAGE ADD COLUMN ZMESSAGETYPE INTEGER;
      CREATE TABLE ZWAMEDIAITEM (ZMESSAGE INTEGER,ZMEDIALOCALPATH TEXT,ZTHUMBNAILLOCALPATH TEXT);
      UPDATE ZWAMESSAGE SET ZMESSAGETYPE=1 WHERE Z_PK=1;
      UPDATE ZWAMESSAGE SET ZMESSAGETYPE=3 WHERE Z_PK=2;
      INSERT INTO ZWAMEDIAITEM VALUES(1,'avatar.png',NULL),(2,'voice.wav',NULL);`);
    await assert.rejects(createDesktopSource(path.join(dir, 'absent.sqlite')).probe(), /未找到/);
    const unsupported = path.join(dir, 'unsupported.sqlite');
    execFileSync('/usr/bin/sqlite3', [unsupported, 'CREATE TABLE unrelated (id INTEGER);']);
    await assert.rejects(createDesktopSource(unsupported).probe(), /不兼容/);
    const adapter=createDesktopSource(db);
    await adapter.probe();
    const metadata=await adapter.listChats('all',{metadataOnly:true});
    assert.deepEqual(metadata.chats.map(({name,isGroup})=>[name,isGroup]),[['Team',true],['Alice',false]]);
    assert.equal(metadata.chats[0].avatarUrl,undefined);
    const recentDesktop = await adapter.listChats('all', { recentOnly: true });
    assert.equal(recentDesktop.chats.find((chat) => chat.id === '111@c.us').unreadCount, 4);
    assert.equal(recentDesktop.chats.find((chat) => chat.id === '111@c.us').lastMessageId, '2');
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
    const dbChanges = [];
    svc = await startService({ port, token: 'fixture-token', source: 'desktop', desktopPath: db, voiceResources:resources, apiAccess:()=>shared, onChatsChanged:(e)=>dbChanges.push(e), log: () => {} });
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
    assert.equal(svc.getInfo().listenHost, '127.0.0.1');
    assert.equal((await get('/api/v2/sources', false)).status, 401);
    for(const route of ['/api/v1/status','/api/v1/qr','/api/v1/chats','/api/v1/chat_messages'])assert.equal((await get(route)).status,404);
    const chats = await svc.readChats('all');
    assert.deepEqual(chats.chats.map((c) => c.name), ['Team', 'Alice']);
    assert.equal(chats.chats[0].lastMessage.fromMe, true);
    assert.match(chats.chats[0].avatarUrl, /^data:image\/png/);
    assert.equal(chats.chats[1].avatarUrl, null);
    const thread = await svc.readMessages('2@g.us','all');
    assert.deepEqual(thread.messages.map((m) => m.body), ['Earlier', "It's ready"]);
    assert.equal(thread.messages[0].senderName, 'Lincoln');
    assert.equal(thread.messages[0].author, '222@c.us');
    assert.match(thread.messages[0].avatarUrl, /^data:image\/png/);
    assert.equal(thread.messages[0].time, '2001-01-01T00:01:40.000Z');
    assert.equal((await svc.readMessages('2@g.us',1)).complete, false);
    assert.equal((await adapter.getContacts('ali',100)).contacts[0].name, 'Alice');
    assert.equal((await adapter.search("it's",20,20)).hits[0].message.body, "It's ready");
    assert.deepEqual((await json('/api/v2/sources')).sources,[],'a source is private by default');
    shared=true;
    assert.equal(svc.setApiAccess(true),true);
    const {sources}=await json('/api/v2/sources');
    assert.equal(sources.length,1);
    assert.equal(sources[0].capabilities.messagePagination,true);
    assert.equal(sources[0].capabilities.groupMembers,true);
    const id=encodeURIComponent(sources[0].id);
    const recent=await json(`/api/v2/conversations/recent?sourceId=${id}`);
    assert.deepEqual(recent.conversations.map(c=>c.id),['2@g.us','111@c.us']);
    const groups=await json('/api/v2/groups?q=Team');assert.equal(groups.conversations[0].id,'2@g.us');
    const contacts=await json('/api/v2/contacts?type=user&q=Alternate');assert.equal(contacts.conversations[0].id,'111@c.us');
    const resolved=await json('/api/v2/conversations/resolve?q=2%40g.us');assert.equal(resolved.conversationId,'2@g.us');
    const roster=await json(`/api/v2/sources/${id}/conversations/2%40g.us/members?limit=1`);
    assert.equal(roster.scope,'desktop_active_group_roster');assert.equal(roster.total,2);assert.equal(roster.nextOffset,1);
    assert.deepEqual(roster.members,[{id:'222@c.us',name:'Lincoln'}]);
    assert.equal((await get(`/api/v2/sources/${id}/conversations/111%40c.us/members`)).status,422);
    const post=async(route,body)=>(await fetch(`${base}/api/v2${route}`,{method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'},body:JSON.stringify(body)})).json();
    assert.equal((await post('/query/search',{sourceId:sources[0].id,q:'Team'})).hits.length,0,'group names belong to the directory');
    assert.equal((await post('/query/search',{sourceId:sources[0].id,q:'Lincoln'})).hits[0].message.id,'1');
    const found=await post('/query/message-context',{sourceId:sources[0].id,conversationId:'2@g.us',messageId:'1',timestamp:978307300});
    assert.equal(found.messages.length,2);
    const images=await post('/query/messages',{sourceId:sources[0].id,conversationId:'2@g.us',messageTypes:['image']});
    assert.equal(images.messages.length,1);
    assert.equal((await get(images.messages[0].media.url)).headers.get('content-type'),'image/png');
    const voices=await post('/query/messages',{sourceId:sources[0].id,conversationId:'111@c.us',messageTypes:['audio']});
    assert.equal(voices.messages.length,1);
    if(process.platform==='darwin'){
      assert.equal(sources[0].capabilities.voiceTranscription,true);
      const result=await post('/query/voice-transcribe',{messageRefs:[voices.messages[0].messageRef]});
      assert.equal(result.items[0].state,'transcribed');assert.equal(result.items[0].transcript,'fixture voice');
    }
    assert.equal(await adapter.readerMediaFile('2@g.us','2','audio'),null);
    const apiGroup=await fetch(`${base}/api/v2/exports/group`,{method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'},
      body:JSON.stringify({sourceId:sources[0].id,conversationId:'2@g.us',limit:1,maxPages:2,format:'json'}),signal:AbortSignal.timeout(15000)});
    assert.equal(apiGroup.status,200);
    assert.equal(apiGroup.headers.get('X-ChatsHub-Pages'),'2');
    assert.deepEqual((await apiGroup.json()).messages.map(({text})=>text),['Earlier',"It's ready"]);
    const localSearch = await svc.workspaceSearch({
      q: 'Earlier', sender: 'Lincoln', kind: 'group', type: 'all', from: 978307299, until: 978307301,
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
    assert.ok(svc.getInfo().desktop.lastReadAt);
    sql(`INSERT INTO ZWAMESSAGE (Z_PK,ZCHATSESSION,ZMESSAGEDATE,ZPUSHNAME,ZTEXT,ZISFROMME,ZFROMJID) VALUES (5,1,105,'Alice','Newly committed',0,'111@c.us');`);
    assert.equal((await svc.readChats('all')).chats[0].name, 'Alice');
    sql(`WITH RECURSIVE ids(n) AS (SELECT 10 UNION ALL SELECT n+1 FROM ids WHERE n<259)
      INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID, ZPARTNERNAME)
      SELECT n, (10000+n) || '@c.us', 'Test chat ' || n FROM ids;`);
    const all = await svc.readChats('all');
    assert.equal(all.total, 252);
    assert.equal(all.count, all.total);
    assert.equal(new Set(all.chats.map((chat) => chat.id)).size, all.total);
    assert.equal(all.chats[0].name, 'Alice');
    const limited = await svc.readChats(200);
    assert.equal(limited.count, 200);
    assert.equal(limited.total, 252);
    await svc.restart();
    assert.equal((await (await get('/health',false)).json()).ready, true);
    dbChanges.length = 0;
    sql(`INSERT INTO ZWAMESSAGE (Z_PK,ZCHATSESSION,ZMESSAGEDATE,ZPUSHNAME,ZTEXT,ZISFROMME,ZFROMJID) VALUES (6,1,106,'Alice','After restart',0,'111@c.us');`);
    const deadline = Date.now() + 3000;
    while (!dbChanges.some((e) => e.reason === 'desktop-db-change') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(dbChanges.some((e) => e.reason === 'desktop-db-change'), 'Desktop DB watcher should emit onChatsChanged when SQLite file updates');
    await testLidAndExtendedNicknames();
    console.log('Desktop SQLite fixture and authenticated HTTP integration passed');
  } finally {
    if (svc) await svc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testLidAndExtendedNicknames() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desktop-lid-'));
  const db = path.join(dir, 'ChatStorage.sqlite');
  const sql = (statement) => execFileSync('/usr/bin/sqlite3', [db, statement]);
  try {
    sql(`CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID TEXT, ZCONTACTNAME TEXT, ZFIRSTNAME TEXT, ZPUSHNAME TEXT, ZCHATSESSION INTEGER, ZISACTIVE INTEGER);
      CREATE TABLE ZWACONTACT (ZJID TEXT, ZNAME TEXT, ZNICKNAME TEXT);
      CREATE TABLE ZWAJIDMAPPING (ZLID TEXT, ZPN TEXT);
      CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE REAL, ZPUSHNAME TEXT, ZTEXT TEXT, ZISFROMME INTEGER, ZFROMJID TEXT, ZGROUPMEMBER INTEGER);
      INSERT INTO ZWACHATSESSION VALUES (1, '99@g.us', '研发群');
      INSERT INTO ZWACONTACT VALUES ('8613800138000@s.whatsapp.net', '张伟 (工号88)', NULL);
      INSERT INTO ZWAJIDMAPPING VALUES ('900111222@lid', '8613800138000@s.whatsapp.net');
      INSERT INTO ZWAGROUPMEMBER VALUES
        (1, '800222@lid', NULL, 'Alex', NULL, 1, 1),
        (2, '800333@lid', NULL, NULL, 'Carlton1', 1, 1),
        (3, '800444@c.us', NULL, 'Boss_007', 'IAA=', 1, 1),
        (4, '800555@lid', '🌝都乐🌝 (PM)', NULL, NULL, 1, 1),
        (5, '900111222@lid', NULL, NULL, NULL, 1, 1);
      INSERT INTO ZWAMESSAGE VALUES
        (1, 1, 100, NULL, 'Hi @\u2068900111222\u2069 和 @800222', 0, '99@g.us', 1),
        (2, 1, 101, NULL, 'Check Carlton1', 0, '99@g.us', 2),
        (3, 1, 102, 'IAA=', 'From Boss', 0, '99@g.us', 3),
        (4, 1, 103, NULL, 'Emoji member', 0, '99@g.us', 4),
        (5, 1, 104, 'Sm9obiBEb2U=', 'Mapped LID sender', 0, '99@g.us', 5);`);
    const adapter = createDesktopSource(db);
    await adapter.probe();
    const res = await adapter.getMessages('99@g.us', 20);
    assert.deepEqual(
      res.messages.map((m) => m.senderName),
      ['Alex', 'Carlton1', 'Boss_007', '🌝都乐🌝 (PM)', '张伟 (工号88)']
    );
    assert.deepEqual(res.messages[0].mentions, [
      { id: '900111222', name: '张伟 (工号88)' },
      { id: '800222', name: 'Alex' },
    ]);
    const roster = await adapter.groupMembers('99@g.us');
    assert.equal(roster.ok, true);
    assert.equal(roster.members.length, 5);
    assert.deepEqual(roster.members.map((m) => m.name), ['Alex', 'Carlton1', 'Boss_007', '🌝都乐🌝 (PM)', '张伟 (工号88)']);

    sql(`CREATE TABLE ZWAPROFILEPUSHNAME (ZJID TEXT, ZPUSHNAME TEXT);
      INSERT INTO ZWACHATSESSION VALUES
        (2, '800666@c.us', '+IAE='),
        (3, '800777@c.us', '+CgAQguPA2AYY04C+2AY=');
      INSERT INTO ZWAPROFILEPUSHNAME VALUES ('800666@c.us', '林静');
      INSERT INTO ZWAMESSAGE VALUES
        (6, 2, 105, '+IAE=', 'Hello 6', 0, '800666@c.us', NULL),
        (7, 3, 106, '+CgAQguPA2AYY04C+2AY=', 'Hello 7', 0, '800777@c.us', NULL);`);
    const protoAdapter = createDesktopSource(db);
    await protoAdapter.probe();
    const protoChats = await protoAdapter.listChats('all', { metadataOnly: true });
    assert.equal(protoChats.chats.find((c) => c.id === '800666@c.us').name, '林静');
    assert.equal(protoChats.chats.find((c) => c.id === '800777@c.us').name, '800777@c.us');
    const protoMsgs6 = await protoAdapter.getMessages('800666@c.us', 10);
    assert.equal(protoMsgs6.messages[0].senderName, '林静');
    const protoMsgs7 = await protoAdapter.getMessages('800777@c.us', 10);
    assert.equal(protoMsgs7.messages[0].senderName, null);

    // Multi-column group member recovery + sibling ContactsV2.sqlite + linked LID phone fallback.
    const abDb = path.join(dir, 'ContactsV2.sqlite');
    execFileSync('/usr/bin/sqlite3', [abDb, `
      CREATE TABLE ZWAADDRESSBOOKCONTACT (ZFULLNAME TEXT, ZGIVENNAME TEXT, ZLASTNAME TEXT, ZBUSINESSNAME TEXT, ZHIGHLIGHTEDNAME TEXT, ZLID TEXT, ZWHATSAPPID TEXT, ZIDENTIFIER TEXT, ZPHONENUMBER TEXT, ZUSERNAME TEXT);
      INSERT INTO ZWAADDRESSBOOKCONTACT VALUES ('王芳 (通讯录)', NULL, NULL, NULL, NULL, '900888@lid', '8613900139000@s.whatsapp.net', NULL, '+8613900139000', NULL);
    `]);
    sql(`INSERT INTO ZWAGROUPMEMBER VALUES
        (6, '800888@lid', '+IAE=', '陈明', '+CgAQguPA2AYY04C+2AY=', 1, 1),
        (7, '900888@lid', NULL, NULL, '+IAE=', 1, 1),
        (8, '900999@lid', NULL, NULL, '+CgAQguPA2AYY04C+2AY=', 1, 1);
      INSERT INTO ZWAJIDMAPPING VALUES ('900999@lid', '8613700137000@s.whatsapp.net');
      INSERT INTO ZWAMESSAGE VALUES
        (8, 1, 107, '+IAE=', 'Msg from multi-col', 0, '99@g.us', 6),
        (9, 1, 108, '+CgAQguPA2AYY04C+2AY=', 'Msg from ContactsV2', 0, '99@g.us', 7),
        (10, 1, 109, '+IAE=', 'Msg from LID with PN', 0, '99@g.us', 8);`);
    const groupRecovery = createDesktopSource(db);
    await groupRecovery.probe();
    const gMsgs = await groupRecovery.getMessages('99@g.us', 10);
    const byId = Object.fromEntries(gMsgs.messages.map((m) => [m.id, m]));
    assert.equal(byId['8'].senderName, '陈明');
    assert.equal(byId['9'].senderName, '王芳 (通讯录)');
    assert.equal(byId['10'].senderName, null);
    assert.equal(byId['10'].senderNumber, '8613700137000');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
