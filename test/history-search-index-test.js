'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {openSearchIndex}=require('../src/search/index-store');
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
  assert.equal((await store.search({q:'E-9387',scopes:['wx-a']})).hits.length,1);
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
    page=await call('query',{q:'部署反馈'});if(page.hits?.length)break;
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
