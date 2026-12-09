'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWechatSource, listWechatAccounts } = require('../src/wechat/wechat-source');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-direct-'));
  const accounts = path.join(root, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat_files');
  const account = path.join(accounts, 'fixture_account_ab12');
  const db = path.join(account, 'db_storage', 'session', 'session.db');
  const key = '1'.repeat(64);
  try {
    await fs.mkdir(path.dirname(db), { recursive: true });
    await fs.writeFile(db, 'fake encrypted database');
    await fs.mkdir(path.join(accounts, 'not-an-account'));
    assert.deepEqual(await listWechatAccounts(accounts), [{ directory: await fs.realpath(account), label: 'fixture_account_ab12' }]);
    const calls = [];
    const reader = async (_resources, actualDb, actualKey, action, id, limit, offset, wxid) => {
      assert.equal(actualDb, await fs.realpath(db));
      assert.equal(actualKey, key);
      assert.equal(wxid, 'fixture_account');
      calls.push([action,id,limit,offset]);
      if (action === 'sessions') return [{ username:'fixture@chatroom', unread_count:'3', last_msg_local_id:1 }];
      if (action === 'avatars') return { 'fixture@chatroom': '89504e470d0a1a0a', 'fixture-sender': 'ffd8ff0011223344' };
      if (action === 'names') return { 'fixture@chatroom': '示例群', 'fixture-sender': '示例发言人' };
      return [{ local_id: 1, create_time: 123, local_type: 1, sender_username: 'fixture-sender', message_content: 'fixture-sender:\nHello' }];
    };
    await assert.rejects(createWechatSource({ directory: account, direct: true, key: 'bad', reader }), { message: 'invalid_key' });
    const source = await createWechatSource({ directory: account, direct: true, key, reader });
    const {lastMessageIdentity,...conversation}=(await source.conversations(10)).chats[0];
    assert.match(lastMessageIdentity,/^[a-f0-9]{32}$/);
    assert.deepEqual(conversation, { id: 'fixture@chatroom', name: '示例群', lastMessageTime: null, isGroup: true, preview: '', unreadCount:3, lastMessageKey:'1' });
    const page = await source.messages('fixture@chatroom', 2, 10);
    assert.equal(page.coverage, 'local_account_page');
    assert.equal(page.messages[0].body, 'Hello');
    assert.equal(page.messages[0].senderName, '示例发言人');
    assert.equal(page.messages[0].avatarUrl, undefined);
    const hydrated = await source.messageAvatars('fixture@chatroom',['fixture-sender']);
    assert.match(hydrated['fixture-sender'], /^data:image\/jpeg;base64,/);
    assert.deepEqual(calls.map(([action]) => action), ['sessions','names','messages','group-names','names','avatars']);
    assert.deepEqual(calls[2], ['messages','fixture@chatroom',3,10]);
    const conversations = await source.conversations(10, 0, { includeAvatars: true });
    assert.match(conversations.chats[0].avatarUrl, /^data:image\/png;base64,/);
    const display = await source.messages('fixture@chatroom', 2, 0, { includeAvatars: true });
    assert.match(display.messages[0].avatarUrl, /^data:image\/jpeg;base64,/);
    assert.equal((await source.messages('fixture@chatroom', 1)).messages[0].avatarUrl, undefined);
    assert.deepEqual(conversations.categoryCounts, { group: 1, contact: 0, channel: 0, other: 0 });
    const alias=require('node:crypto').createHash('md5').update('fixture@chatroom').digest('hex');
    assert.equal(await source.resolveConversation(alias.toUpperCase()),'fixture@chatroom');
    await assert.rejects(source.resolveConversation('0'.repeat(32)),{message:'chat_not_found'});
    await assert.rejects(source.image('not-issued', 'fixture@chatroom'), { message: 'image_not_loaded' });
    const mentionSource = await createWechatSource({ directory: account, direct: true, key, reader: async (_resources, _db, _key, action) => {
      if (action === 'sessions') return [{ username: 'fixture@chatroom' }];
      if (action === 'group-names') return { fixture_account: '万博-徐兴壮' };
      if (action === 'messages') return [{ local_id: 4, create_time: 123, local_type: 1, sender_username: 'fixture-sender',
        message_content: 'fixture-sender:\n@万博-徐兴壮\u2005 上传验证通过', msg_source: '<msgsource><atuserlist><![CDATA[fixture_account,wxid_other]]></atuserlist></msgsource>' }];
      return {};
    } });
    try {
      const result = await mentionSource.messages('fixture@chatroom', 20);
      assert.equal(result.chat.selfName, '万博-徐兴壮');
      assert.equal(result.messages[0].mentionedMe, true);
    } finally { await mentionSource.stop(); }
    const fullReader = async (_r, _db, _key, action) => action === 'sessions'
      ? Array.from({ length: 235 }, (_, i) => ({ username: `fixture_${i}`, nickname: `示例 ${i}` })) : {};
    const fullSource = await createWechatSource({ directory: account, direct: true, key, reader: fullReader });
    try {
      assert.equal((await fullSource.conversations(100)).nextOffset, 100, 'desktop conversation paging remains available');
      for (let refresh = 0; refresh < 2; refresh++) {
        const full = await fullSource.conversations('all');
        assert.equal(full.chats.length, 235);
        assert.equal(full.nextOffset, null);
        assert.equal(full.categoryCounts.contact, 235);
      }
    } finally { await fullSource.stop(); }
    const lazySource=await createWechatSource({ directory:account,direct:true,key, reader:async (_r,_db,_key,action,id)=>{
      if(action==='sessions')return [{username:'contact'},{username:'group@chatroom'},{username:'real@chatroom'}];
      if(action==='group-names')return {alice:'Alice',bob:'Bob'};
      if(action==='avatars')return Object.fromEntries(JSON.parse(id).filter(user=>user!=='group@chatroom').map(user=>[user,'89504e470d0a1a0a']));
      return {};
    }});
    try{
      const photos=await lazySource.chatAvatars(['contact','group@chatroom','real@chatroom','unlisted']);
      assert.equal(photos.contact.length,1);assert.equal(photos['group@chatroom'].length,2);assert.equal(photos['real@chatroom'].length,1);
      assert.equal(photos.unlisted,undefined);
    }finally{await lazySource.stop();}
    const mediaSource = await createWechatSource({ directory:account, direct:true, key, reader:async (_r,_db,_key,action) => {
      if (action === 'sessions') return [{ username:'fixture@chatroom' }];
      if (action === 'group-names') return {};
      if (action === 'names') return { 'fixture-sender':'示例成员' };
      if (action === 'messages') return [
        { local_id:11, create_time:123, local_type:3, sender_username:'fixture-sender', message_content:'<img md5="0123456789abcdef0123456789abcdef"/>' },
        { local_id:12, create_time:124, local_type:43, sender_username:'fixture-sender', message_content:'<videomsg md5="1123456789abcdef0123456789abcdef"/>' },
        { local_id:13, create_time:125, local_type:47, sender_username:'fixture-sender', message_content:'<emoji md5="2123456789abcdef0123456789abcdef" cdnurl="https://emoji.qpic.cn/test.gif"/>' },
      ];
      return {};
    }});
    try {
      const rows = (await mediaSource.messages('fixture@chatroom',10,0,{includeAvatars:false})).messages;
      assert.deepEqual(rows.map((row) => row.type), ['image','video','sticker']);
      await assert.rejects(mediaSource.image(rows[0].id,'fixture@chatroom'), (error) => error.message !== 'image_not_loaded');
      await assert.rejects(mediaSource.video(rows[1].id,'fixture@chatroom'), (error) => error.message !== 'video_reference_missing');
      const sticker = mediaSource.sticker(rows[2].id,'fixture@chatroom');
      assert.equal(sticker.md5, '2123456789abcdef0123456789abcdef');
      assert.equal(sticker.url, 'https://emoji.qpic.cn/test.gif');
    } finally { await mediaSource.stop(); }
    const richXml='<appmsg><type>5</type><title>团队周报</title><url>https://mp.weixin.qq.com/s/demo</url></appmsg>';
    const richSource=await createWechatSource({directory:account,direct:true,key,reader:async(_r,_d,_k,action,id)=>{
      if(action==='sessions')return [{username:'rich@chatroom'},{username:'contact'}];
      if(action==='messages')return [{local_id:7,create_time:123,local_type:id==='contact'?1:49,sender_username:'writer',message_content:richXml}];
      return {};
    }});
    try{
      for(const chatId of ['rich@chatroom','contact']){
        const [row]=(await richSource.messages(chatId,10)).messages;
        assert.equal(row.rich.kind,'share');assert.equal(row.body,'团队周报');
        const oldType=chatId==='contact'?1:49;
        const legacy=oldType===1?richXml:'团队周报';
        const expected=require('node:crypto').createHash('sha256').update(JSON.stringify([chatId,'7',123,'writer',legacy,oldType])).digest('hex').slice(0,32);
        assert.equal(row.id,expected,'the old message ID remains stable after card parsing');
      }
    }finally{await richSource.stop();}
    const windowRows=[
      {local_id:1,create_time:100,local_type:1,message_content:'更早'},
      ...Array.from({length:70},(_,i)=>({local_id:i+2,create_time:123,local_type:1,message_content:`同秒 ${i+1}`})),
      {local_id:72,create_time:124,local_type:1,message_content:'紧接着'},
      {local_id:73,create_time:500,local_type:1,message_content:'之后'},
    ];
    const windows=await createWechatSource({directory:account,direct:true,key,reader:async(_r,_d,_k,action,id,limit,offset,_account,extra)=>{
      if(action==='sessions')return [{username:'window'}];
      if(!action.startsWith('messages'))return {};
      const [from,until]=extra?extra.split(':').map(Number):[0,0];
      const rows=windowRows.filter(row=>(!from||row.create_time>=from)&&(!until||row.create_time<=until));
      return (action==='messages-forward'?rows:rows.reverse()).slice(offset,offset+limit);
    }});
    try{
      const initial=await windows.messages('window',110);
      const target=initial.messages.find(m=>m.body==='同秒 1');
      const around=await windows.messageWindow('window',123,target.id);
      assert.equal(around.ok,true);assert.equal(around.targetId,target.id);
      assert.equal(around.messages.find(m=>m.id===target.id).body,'同秒 1');
      assert.equal(around.messages.find(m=>m.timestamp===124).body,'紧接着');
      assert.ok(around.messages.some(m=>m.body==='更早'));
    }finally{await windows.stop();}
    let inbox = [104,103,103,102,101,100].map((timestamp,index)=>({create_time:timestamp,local_id:index+1,local_type:1,message_content:`row${index}`}));
    const slices = [];
    const stable = await createWechatSource({ directory:account, direct:true, key, reader:async (_r,_db,_key,action,id,limit,offset,_account,extra) => {
      if (action === 'sessions') return [{username:'history'}];
      if (!action.startsWith('messages')) return {};
      slices.push([action,offset,extra]);
      const [begin,end] = extra ? extra.split(':').map(Number) : [0,0];
      return inbox.filter((row)=>row.create_time>=begin&&(!end||row.create_time<=end)).slice(offset,offset+limit);
    }});
    try {
      const first = await stable.messages('history',2);
      assert.deepEqual(first.nextAnchor,{before:103,skip:1});
      inbox.unshift({create_time:105,local_id:99,local_type:1,message_content:'new'});
      const second = await stable.messages('history',2,0,{anchor:first.nextAnchor});
      assert.deepEqual(second.messages.map((r)=>r.body),['row3','row2']);
      assert.deepEqual(second.nextAnchor,{before:102,skip:1});
      const third = await stable.messages('history',2,0,{anchor:second.nextAnchor});
      assert.deepEqual(third.messages.map((r)=>r.body),['row5','row4']);
      assert.equal(third.nextAnchor,null);
      assert.deepEqual(slices,[['messages',0,undefined],['messages-range',1,'0:103'],['messages-range',1,'0:102']]);
      const stream=stable.workspaceSearch('row',{chatId:'history',signal:new AbortController().signal,range:{from:101,until:103}});
      const found=(await stream.next()).value;
      assert.deepEqual(found.hits.map(({message})=>message.timestamp),[102,101]);
      assert.equal(found.hasMore,false);
      await stream.return();
    } finally { await stable.stop(); }
    let releaseRunning;
    const hold = new Promise((resolve) => { releaseRunning = resolve; });
    const sequence = [];
    const queued = await createWechatSource({ directory:account, direct:true, key, reader:async (_r,_db,_key,action,id,limit,offset) => {
      if (action === 'sessions') return [{username:'one'},{username:'two'}];
      if (action !== 'messages') return {};
      sequence.push([id,offset]);
      if (offset === 1) await hold;
      return [];
    }});
    try {
      const running = queued.messages('one',1,1);
      const background = [2,3,4].map((n)=>queued.messages('one',1,n));
      const oldSelection = queued.messages('one',20,0,{interactive:true});
      const superseded = assert.rejects(oldSelection,{message:'source_changed'});
      const latest = queued.messages('two',20,0,{interactive:true});
      releaseRunning();
      await Promise.all([running,latest,superseded,...background]);
      assert.deepEqual(sequence, [['one',1],['two',0],['one',2],['one',3],['one',4]], 'latest visible thread jumps ahead of queued background work');
    } finally { releaseRunning(); await queued.stop(); }
    await source.stop();
    assert.equal(source.ready(), false);
    assert.equal(await fs.readFile(db,'utf8'),'fake encrypted database');
    console.log('WeChat direct mode passed: account selection, original path (no copy), key validation, connection and paging contract.');
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
