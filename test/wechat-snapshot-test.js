'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createWechatSource } = require('../src/wechat/wechat-source');
const { createSourceRegistry } = require('../src/api/source-registry');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-wx-test-'));
  const storage = path.join(root, 'account', 'db_storage'), staging = path.join(root, 'scratch');
  const session = path.join(storage, 'session', 'session.db');
  const conversation = 'fixture@chatroom', table = 'Msg_' + createHash('md5').update(conversation).digest('hex');
  let adapter;
  try {
    await fs.mkdir(path.dirname(session), { recursive: true });
    await fs.mkdir(path.join(storage, 'message'));
    const sql = (file, statement) => execFileSync('/usr/bin/sqlite3', [file, statement]);
    sql(session, "CREATE TABLE SessionTable(username TEXT,nickname TEXT,sort_timestamp INT,unread_count INT); INSERT INTO SessionTable VALUES ('fixture@chatroom','Fixture group',100,2);");
    for (const [index, row] of [[0,"(1,100,1,'fixture-member:\nhello',1,0),(2,90,1,'older',1,1)"],[1,"(3,95,3,'not an image payload',1,0)"]]) {
      sql(path.join(storage,'message',`message_${index}.db`), `CREATE TABLE Name2Id(user_name TEXT); INSERT INTO Name2Id VALUES ('fixture-member'); CREATE TABLE ${table}(local_id INT,create_time INT,local_type INT,message_content TEXT,real_sender_id INT,is_send INT); INSERT INTO ${table} VALUES ${row};`);
    }
    const original = await fs.readFile(session);
    adapter = await createWechatSource({ directory: storage, staging });
    const reg = createSourceRegistry();
    reg.register({ provider:'wechat',mode:'snapshot',adapter });
    const id = reg.list()[0].id;
    assert.equal((await reg.read(id,'conversations',1)).chats[0].name,'Fixture group');
    assert.equal((await adapter.conversations(1)).chats[0].unreadCount,2);
    const p1 = await reg.read(id,'messages',conversation,2,0);
    assert.deepEqual(p1.messages.map((m)=>m.timestamp),[95,100]);
    assert.equal(p1.messages[0].body,'');
    assert.equal(p1.messages[1].body,'hello');
    assert.equal(p1.messages[1].senderName,'fixture-member');
    assert.equal(p1.nextOffset,2);
    const p2 = await reg.read(id,'messages',conversation,2,2);
    assert.equal(p2.messages[0].fromMe,true);
    assert.equal(p2.nextOffset,null);
    await assert.rejects(reg.read(id,'messages','other',1), {message:'conversation_not_found'});
    const signal=new AbortController().signal;
    const found=(await adapter.workspaceSearch('older',{chatId:conversation,signal}).next()).value;
    assert.equal(found.coverage.scanned,3);
    assert.equal(found.hits[0].message.body,'older');
    const across=(await adapter.workspaceSearch('older',{signal}).next()).value;
    assert.equal(across.hasMore,false);
    assert.equal(across.hits[0].conversation.id,conversation);
    assert.equal(across.hits[0].message.body,'older');
    const prepared = await adapter.readSummaryHistory(conversation, { from: 91, until: 101 }, 3000, () => {});
    assert.deepEqual(prepared.messages.map((m) => m.body), ['hello']);
    await adapter.stop();
    assert.deepEqual(await fs.readFile(session),original);
    assert.deepEqual(await fs.readdir(staging),[]);
    await fs.writeFile(session,'not sqlite');
    await assert.rejects(createWechatSource({directory:storage,staging}),{message:'encrypted_snapshot'});
    assert.deepEqual(await fs.readdir(staging),[]);
    console.log('WeChat snapshot passed: real SQLite tables, cross-shard paging, source IDs, original unchanged, cleanup, encrypted error.');
  } finally { await adapter?.stop(); await fs.rm(root,{recursive:true,force:true}); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
