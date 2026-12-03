'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {openSearchIndex,run}=require('../src/search/index-store');
const {registerSearchIndex}=require('../src/search/index-service');
const sandbox=async t=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-index-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;};

test('FTS matches Chinese substrings, filenames and short terms; checkpoints and account boundaries persist',async t=>{
  const dir=await sandbox(t),file=path.join(dir,'index.sqlite');
  let store=await openSearchIndex(file);
  await store.catalog('wx-a',[{id:'same',name:'远程交付二组',isGroup:true,lastMessageTime:50}]);
  await store.catalog('wa-b',[{id:'same',name:'其他群'}]);
  await store.enable(true);
  await store.commit('wx-a','same',[{id:'old',timestamp:10,body:'部署后数据库连接超时 E-9387',filename:'交付部署记录.pdf',senderName:'张三'}],{older:{offset:64},newest:50});
  await store.commit('wa-b','same',[{id:'old',timestamp:20,body:'另一个账号的数据库连接超时'}],{done:true});
  await store.close();store=await openSearchIndex(file);
  assert.equal(await store.enabled(),true);
  assert.deepEqual((await store.checkpointRows('wx-a')).get('same').older,{offset:64});
  const hits=await store.search({q:'库连接超时',scopes:['wx-a']});assert.deepEqual(hits.hits.map(({scope,id})=>[scope,id]),[['wx-a','old']]);
  assert.equal((await store.search({q:'超时',scopes:['wx-a'],kind:'attachment'})).hits.length,1);
  const long=await store.search({q:'E-9387',scopes:['wx-a']});
  assert.equal(long.hits.length,1);assert.equal(long.queryBackend,store.queryBackend);
  assert.equal((await store.search({q:'交付二组',scopes:['wx-a'],kind:'conversation'})).hits.length,1);
  await store.commit('wx-a','same',[{id:'old',timestamp:10,body:'排障已完成'}],{done:true});
  assert.equal((await store.search({q:'库连接超时',scopes:['wx-a']})).hits.length,0);
  assert.equal((await store.search({q:'排障已完成',scopes:['wx-a']})).hits.length,1);
  assert.equal((await fs.stat(file)).mode&0o777,0o600);
  await store.reset();await store.compact();assert.equal((await store.search({q:'连接',scopes:['wx-a','wa-b']})).hits.length,0);
});

test('Index runs only with consent, finds old hits after multiple pages, and excludes disconnected accounts',async t=>{
  const home=await sandbox(t),handlers=new Map(),sender={mainFrame:{}},event={sender,senderFrame:sender.mainFrame};
  const chat={id:'fixture',name:'测试群',isGroup:true,lastMessageTime:5000};let connected=true,reads=0;
  const rows=Array.from({length:1700},(_,i)=>({id:`m${i}`,timestamp:5000-i,body:i===1699?'极早期部署反馈':'普通记录'}));
  const adapter={provider:'wechat',kind:'local',account:'fixture-a',connection:'live-1',label:'微信',current:()=>connected,
    list:async()=>[chat],read:async(_id,{cursor,from})=>{reads++;const selected=rows.filter(m=>m.timestamp>=from),start=cursor?.offset||0;return {rows:selected.slice(start,start+64),cursor:start+64<selected.length?{offset:start+64}:null};}};
  const service=registerSearchIndex({ipcMain:{handle:(k,f)=>handlers.set(k,f)},window:()=>({webContents:sender}),home,discover:async()=>connected?[adapter]:[]});
  t.after(()=>service.stop());
  const call=(name,input)=>handlers.get(`bridge:search-index-${name}`)(event,input);
  assert.equal((await call('state')).enabled,false);assert.equal(reads,0);
  assert.equal((await call('enable',true)).ok,true);
  let page;
  for(let i=0;i<100;i++){
    page=await call('query',{q:'部署反馈'});assert.equal(page.ok,true,page.error);if(page.hits?.length)break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(page.hits[0].id,'m1699');assert.ok(reads>20);
  connected=false;assert.equal((await call('query',{q:'部署反馈'})).hits.length,0);
});

test('Reader HTTP uses the same persistent index, preserves filters and cursor authorization, and allows explicit deep search',async t=>{
  const express=require('express'),{once}=require('node:events');
  const {createSourceRegistry,mountSourceRoutes}=require('../src/api/source-registry');
  const home=await sandbox(t),handlers=new Map(),sender={mainFrame:{}},event={sender,senderFrame:sender.mainFrame};
  const make=(provider,kind,account,connection,isolated)=>({provider,kind,account,connection,partial:false,current:()=>true,
    list:async()=>[{id:'group',name:isolated?'私有目录':'公开目录',lastMessageTime:900},{id:'other',name:'另一个群',lastMessageTime:700}],
    read:async(chat)=>({cursor:null,rows:isolated?[{id:'secret',timestamp:500,body:'部署反馈 私有文本'}]:chat==='other'?[{id:'other',timestamp:500,body:'部署反馈 其他群'}]:[
      {id:'n',timestamp:900,body:'部署反馈 新',type:'chat'},
      {id:'m',timestamp:600,body:'部署反馈 旧',type:'image',hasMedia:true},
      {id:'x',timestamp:300,body:'部署反馈 很旧',type:'chat'},
    ]})});
  const adapters=[make('wechat','local','public','active',false),make('wechat','local','private','hidden',true),make('wechat','archive','archive','archive',true)];
  const service=registerSearchIndex({ipcMain:{handle:(k,f)=>handlers.set(k,f)},window:()=>({webContents:sender}),home,discover:()=>adapters});
  t.after(()=>service.stop());
  const call=(key,input)=>handlers.get(`bridge:search-index-${key}`)(event,input);
  let deepCalls=0;
  const registry=createSourceRegistry({indexedSearch:(scope,opts)=>service.readerSearch(scope,opts)});
  const adapter={ready:()=>true,readerImage:async()=>null,async *readerSearch(){deepCalls++;yield {hits:[],hasMore:false};}};
  const revoke=registry.register({provider:'wechat',mode:'local',account:'public',indexConnection:'active',adapter});
  registry.register({provider:'wechat',mode:'local',account:'private',indexConnection:'hidden',adapter,shared:false});
  const sourceId=registry.list()[0].id;
  const app=express();mountSourceRoutes(app,{registry,token:'fixture',jsonParser:express.json()});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  const query=(body,auth=true)=>fetch(`http://127.0.0.1:${server.address().port}/api/v2/query/search`,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer fixture'}:{})},body:JSON.stringify(body)});
  assert.equal((await (await query({sourceId,q:'部署反馈'})).json()).coverage.engine,'source');
  assert.equal((await call('enable',true)).ok,true);
  for(let i=0;i<120;i++){
    const status=await call('state');
    assert.equal(status.ok,true);assert.ok(!status.error,status.error);
    if(status.scopes?.length===3&&status.scopes.every(s=>s.completed===2))break;
    await new Promise(r=>setTimeout(r,75));
  }
  const request={sourceId,q:'部署反馈',conversationId:'group',limit:1,timeRange:{from:400,until:901}};
  assert.equal((await query(request,false)).status,401);
  const first=await (await query(request)).json();
  assert.equal(first.coverage.engine,'index');assert.equal(first.hits[0].message.id,'n');assert.ok(first.nextCursor);
  const second=await (await query({cursor:first.nextCursor})).json();
  assert.equal(second.hits[0].message.id,'m');assert.ok(second.hits[0].message.media.url);
  assert.equal(second.nextCursor,null);assert.equal(second.coverage.state,'partial');
  assert.equal(second.coverage.deepSearchAvailable,true);assert.equal(deepCalls,1);
  const all=await (await query({sourceId,q:'部署反馈',limit:40})).json();
  assert.deepEqual(all.hits.map(h=>h.message.id),['n','m','other','x']);
  assert.doesNotMatch(JSON.stringify(all),/私有文本|archive:|indexConnection/);
  assert.equal((await (await query({...request,mode:'deep'})).json()).coverage.engine,'source');assert.equal(deepCalls,2);
  const again=await (await query(request)).json();assert.ok(again.nextCursor);
  revoke.setShared(false);
  assert.equal((await query({cursor:again.nextCursor})).status,404);
});

test('an SQLite build without FTS keeps persistent substring search and can later reopen with FTS',async t=>{
  const home=await sandbox(t),file=path.join(home,'fallback.sqlite');
  const noFTS=(file,statement,read)=>{
    if(file===':memory:')return Promise.reject(new Error('no such module: fts5'));
    assert.doesNotMatch(statement,/CREATE VIRTUAL TABLE|INSERT INTO words|words MATCH/);
    return run(file,statement,read);
  };
  let store=await openSearchIndex(file,{execute:noFTS});
  assert.equal(store.queryBackend,'sqlite_scan');
  await store.enable(true);
  await store.catalog('wechat:current',[{id:'one',name:'交付小组'}]);
  await store.commit('wechat:current','one',[{id:'a',timestamp:10,body:'部署失败 错误 42'},{id:'b',timestamp:20,body:'部门部署失败'}],{done:true});
  const opts={q:'部署失败',scopes:['wechat:current'],kind:'messages',chatId:'one',limit:1,reader:true};
  const first=await store.search(opts);assert.equal(first.queryBackend,'sqlite_scan');assert.equal(first.hits[0].id,'b');assert.ok(first.nextKey);
  assert.equal((await store.search({...opts,before:first.nextKey})).hits[0].id,'a');
  assert.equal((await store.search({...opts,range:{from:20,until:21}})).nextKey,null);
  await store.close();
  store=await openSearchIndex(file); // If this machine has FTS, activation must rebuild previously written rows.
  assert.equal(await store.enabled(),true);assert.equal((await store.checkpointRows('wechat:current')).get('one').done,true);
  assert.equal((await store.search(opts)).hits[0].id,'b');
  await store.close();
  store=await openSearchIndex(file,{execute:noFTS});
  await store.commit('wechat:current','one',[{id:'b',timestamp:20,body:'部署恢复成功'}],{done:true});
  await store.close();store=await openSearchIndex(file);
  assert.equal((await store.search(opts)).hits[0].id,'a');
  assert.equal((await store.search({...opts,q:'恢复成功'})).hits[0].id,'b');
  await store.reset();await store.compact();assert.equal((await store.search(opts)).hits.length,0);
});

test('search returns total count across pages and defaultEnabled respects explicit opt-out across restarts',async t=>{
  const home=await sandbox(t),sender={mainFrame:{}},event={sender,senderFrame:sender.mainFrame};
  const makeHandlers=()=>{const h=new Map();return {ipcMain:{handle:(k,f)=>h.set(k,f)},call:(name,input)=>h.get(`bridge:search-index-${name}`)(event,input)};};
  const rows=Array.from({length:5},(_,i)=>({id:`id-${i}`,timestamp:1000-i,body:`测试条目第 ${i} 条`}));
  const adapter={provider:'wechat',kind:'local',account:'acc-default',connection:'conn-1',label:'微信',current:()=>true,
    list:async()=>[{id:'chat-1',name:'测试群',lastMessageTime:1000}],
    read:async()=>({rows,cursor:null})};

  let first=makeHandlers();
  let service=registerSearchIndex({ipcMain:first.ipcMain,window:()=>({webContents:sender}),home,discover:async()=>[adapter],defaultEnabled:true,initialDelayMs:0});
  let state;
  for(let i=0;i<60;i++){
    state=await first.call('state');
    if(state.enabled&&state.scopes?.[0]?.completed===1)break;
    await new Promise(r=>setTimeout(r,50));
  }
  assert.equal(state.enabled,true);
  assert.ok(state.dbBytes>0);

  const page1=await first.call('query',{q:'测试条目'});
  assert.equal(page1.total,5);
  assert.equal(page1.pageSize,40);
  const store=await openSearchIndex(path.join(home,'history-search.sqlite'));
  const paged=await store.search({q:'测试条目',scopes:[state.scopes[0].scope],limit:2,offset:0});
  assert.equal(paged.hits.length,2);
  assert.equal(paged.total,5);
  assert.equal(paged.nextOffset,2);
  const tail=await store.search({q:'测试条目',scopes:[state.scopes[0].scope],limit:2,offset:10});
  assert.equal(tail.hits.length,0);
  assert.equal(tail.total,5);
  await store.close();

  assert.equal((await first.call('enable',false)).enabled,false);
  await service.stop();

  const second=makeHandlers();
  service=registerSearchIndex({ipcMain:second.ipcMain,window:()=>({webContents:sender}),home,discover:async()=>[adapter],defaultEnabled:true,initialDelayMs:0});
  t.after(()=>service.stop());
  const reopened=await second.call('state');
  assert.equal(reopened.enabled,false);
});
