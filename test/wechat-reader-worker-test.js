'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWechatSource } = require('../src/wechat/wechat-source');
const { createWechatReader } = require('../src/wechat/wechat-reader');

test('WCDB worker reuses an account, frames pages and metadata, and reopens after a crash', { skip: process.platform !== 'darwin' }, async () => {
  const resources = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-reader-'));
  const reader = createWechatReader({ resources, db: '/synthetic/session.db', key: 'a'.repeat(64) });
  try {
    execFileSync('/usr/bin/clang', ['-Wall','-Wextra','-Werror',path.join(__dirname,'../native/wechat-reader.c'),'-o',path.join(resources,'wechat-reader')]);
    execFileSync('/usr/bin/clang', ['-dynamiclib','-Wall','-Wextra','-Werror',path.join(__dirname,'fixtures/wcdb-reader-fixture.c'),'-o',path.join(resources,'libwcdb_api.dylib')]);
    const first = await reader.query('sessions');
    assert.equal(first[0].handle,1);
    assert.deepEqual(await reader.query('monitor-start'),{socket:'/tmp/chats-hub-synthetic-monitor.sock'});
    assert.deepEqual(await reader.query('messages','line\nbreak',3,2), [{n:3},{n:4},{n:5}]);
    assert.deepEqual(await reader.query('messages-range','line\nbreak',3,1,'2:4'), [{n:3},{n:4}]);
    const names = await reader.query('names','["fixture"]');
    assert.equal(names.fixture.length,256 * 1024);
    await assert.rejects(reader.query('unknown'), {message:'db_read_failed'});
    const same = (await reader.query('sessions'))[0];
    assert.equal(same.pid,first[0].pid,'a normal read error must not recycle the worker');
    await reader.query('archive-open','line\nbreak',3,0,'0:0');
    assert.deepEqual(await reader.query('archive-next'),{more:true,rows:[{n:1},{n:2},{n:3}]});
    assert.deepEqual(await reader.query('archive-next'),{more:true,rows:[{n:4},{n:5},{n:6}]});
    assert.deepEqual(await reader.query('archive-next'),{more:false,rows:[{n:7},{n:8}]});
    await reader.query('archive-close');
    assert.equal((await reader.query('sessions'))[0].cursors,same.cursors + 1,'all batches reuse a single export cursor');
    const shard='0123456789abcdef0123456789abcdef:0:0';
    assert.deepEqual(await reader.query('archive-has-table',shard,0,0,'/synthetic/message_0.db'),[{found:1}]);
    assert.deepEqual(await reader.query('archive-count',shard,0,0,'/synthetic/message_0.db'),[{count:8}]);
    await assert.rejects(reader.query('archive-count',shard+';DROP',0,0,'/synthetic/message_0.db'),{message:'db_read_failed'});
    await assert.rejects(reader.query('messages','crash',3,0), {message:'db_read_failed'});
    const restarted = await reader.query('sessions');
    assert.notEqual(restarted[0].pid,first[0].pid);
    assert.equal(restarted[0].handle,1);
    const busy = reader.query('messages','slow',3,0);
    const rejected = assert.rejects(busy, {message:'source_changed'});
    await assert.rejects(reader.query('sessions'), {message:'source_busy'});
    await reader.stop();
    await rejected;
    await assert.rejects(reader.query('sessions'), {message:'source_changed'});
    const directory = path.join(await fs.realpath(resources),'fixture_profile');
    const database = path.join(directory,'db_storage','session','session.db');
    const shardPath = path.join(directory,'db_storage','message','message_0.db');
    for (const file of [database,shardPath]) {
      await fs.mkdir(path.dirname(file),{recursive:true});
      await fs.writeFile(file,'fixture');
    }
    const source = await createWechatSource({directory,resources:await fs.realpath(resources),direct:true,key:'a'.repeat(64)});
    const scan = source.openExport('fixture@chatroom');
    try {
      let scanned = 0;
      for await (const rows of scan.pages()) {
        assert.equal(rows[0].timestamp,scanned+1);
        scanned += rows.length;
        const recent = await source.messages('fixture@chatroom',2,0,{interactive:true});
        assert.equal(recent.messages.length,2,'the ordinary reader works while the export cursor stays open');
      }
      assert.equal(scanned,130);
      assert.deepEqual(await scan.checkCoverage({scanned}),{complete:true,reason:''});
      assert.equal((await scan.checkCoverage({scanned:129})).complete,false);
      const usage = await scan.metrics();
      assert.equal(usage.cursorBatches,3);
      assert.ok(usage.readerPeakRssBytes > 0);
    } finally { await scan.close(); await source.stop(); }
    const searchSource=await createWechatSource({directory,resources:await fs.realpath(resources),direct:true,key:'a'.repeat(64)});
    const controller=new AbortController();
    const results=searchSource.workspaceSearch('fixture row',{signal:controller.signal});
    try{
      const firstPage=(await results.next()).value;
      assert.equal(firstPage.hits.length,40);
      assert.equal(firstPage.hasMore,true);
      assert.ok((await searchSource.messages('fixture@chatroom',2,0,{interactive:true})).ok,'a paused search cursor does not occupy the thread reader');
      let total=firstPage.hits.length, last=firstPage;
      while(last.hasMore){last=(await results.next()).value;total+=last.hits.length;}
      assert.equal(total,130);assert.equal(last.coverage.finishedConversations,1);
    }finally{controller.abort();await results.return();await searchSource.stop();}
  } finally {
    await reader.stop();
    await fs.rm(resources,{recursive:true,force:true});
  }
});
