'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {once}=require('node:events');
const {createSourceRegistry,mountSourceRoutes}=require('../src/api/source-registry');
const {searchWechatWorkspace}=require('../src/wechat/wechat-history');
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
const common={id:'g@chatroom',name:'测试群',isGroup:true}, sourceAccount='local-account';
async function fixture(t,overrides={}){
  const registry=createSourceRegistry({identityKey:Buffer.alloc(32,1)});
  const records=[{id:'i1',type:'image',timestamp:400,hasMedia:true,body:'截图',mediaUrl:'file:///private/cache'},
    {id:'v1',type:'audio',hasMedia:true,timestamp:300},{id:'v2',type:'audio',hasMedia:true,timestamp:280},{id:'v3',type:'audio',hasMedia:true,timestamp:270},
    {id:'m0',type:'chat',body:'<script>old match</script>',timestamp:100}];
  const page=(input,limit,offset)=>({ok:true,chat:common,messages:input.slice(offset,offset+limit),nextOffset:offset+limit<input.length?offset+limit:null});
  const adapter={ready:()=>true,messagePagination:true,messages:async(id,limit,offset)=>page(records,limit,offset),
    rangeMessages:async(id,limit,offset,range)=>page(records.filter(row=>(!range.from||row.timestamp>=range.from)&&(!range.until||row.timestamp<range.until)),limit,offset),
    readerImage:async()=>({url:`data:image/png;base64,${image.toString('base64')}`,quality:'preview'}),readerVoice:async id=>({text:`文字 ${id}`,durationMs:300}),
    groupMembers:async()=>({ok:true,members:[{id:'m',name:'成员',avatar:'file:///private/avatar'}]}),
    readerSearch:(input,{signal,range,pageSize,...other})=>searchWechatWorkspace({input,signal,range,pageSize,account:false,chats:[common],readPages:async function*(){for(let i=0;i<3200;i+=100)yield Array.from({length:100},(_,j)=>({id:`z${i+j}`,type:'chat',timestamp:5000-i-j,body:'unrelated'}));yield records;},...other,checkpointMs:1}),...overrides};
  const register=(options={})=>registry.register({provider:'wechat',mode:'local',account:sourceAccount,adapter,...options});
  const revoke=register(),sourceId=registry.list()[0].id;
  const app=express();mountSourceRoutes(app,{registry,token:'fixture',jsonParser:express.json({limit:'16kb'})});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  const fetchApi=(path,body,auth=true)=>fetch(`http://127.0.0.1:${server.address().port}/api/v2${path}`,{method:body===undefined?'GET':'POST',
    headers:{...(auth?{Authorization:'Bearer fixture'}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return {registry,adapter,register,revoke,sourceId,fetchApi,target:{sourceId,conversationId:common.id}};
}
test('Reader emits opaque image/voice references; scope replacement revokes old references, not stable IDs',async t=>{
  const {registry,register,revoke,sourceId,fetchApi,target}=await fixture(t);
  const data=await (await fetchApi('/query/messages',target)).json();
  const row=data.messages.find(m=>m.id==='i1');
  assert.match(row.media.url,/^\/api\/v2\/media\/[a-f0-9-]+$/);assert.equal(row.mediaUrl,undefined);
  const endpoint=row.media.url.slice(7);
  assert.equal((await fetchApi(endpoint,undefined,false)).status,401);
  const payload=await fetchApi(endpoint);
  assert.equal(payload.headers.get('x-content-type-options'),'nosniff');assert.equal(payload.headers.get('x-chatshub-image-quality'),'preview');
  assert.deepEqual(Buffer.from(await payload.arrayBuffer()),image);
  const refs=data.messages.filter(m=>m.type==='audio');assert.ok(refs.every(m=>m.voiceTranscriptState==='pending'));
  const batch=await (await fetchApi('/query/voice-transcribe',{messageRefs:refs.map(m=>m.messageRef)})).json();
  assert.deepEqual(batch.summary,{transcribed:2,pending:1,failed:0});
  const later=await (await fetchApi('/query/messages',target)).json();assert.equal(later.messages.find(m=>m.id===refs[0].id).voiceTranscript,`文字 ${refs[0].id}`);
  const members=await (await fetchApi(`/sources/${sourceId}/conversations/${common.id}/members`)).json();assert.deepEqual(members.members,[{id:'m',name:'成员'}]);
  const next=register();assert.equal(registry.list()[0].id,sourceId);revoke();assert.equal(registry.list().length,1);
  assert.equal((await fetchApi(endpoint)).status,404);next();assert.equal(registry.list().length,0);
  register({account:'other-account'});assert.notEqual(registry.list()[0].id,sourceId);
  const sameInstallation=createSourceRegistry({identityKey:Buffer.alloc(32,1)});
  sameInstallation.register({provider:'wechat',mode:'local',account:sourceAccount,adapter:{ready:()=>true}});
  assert.equal(sameInstallation.list()[0].id,sourceId);
});
test('search can yield pending empty batches and reach old hits; range report carries coverage and escapes content',async t=>{
  const {fetchApi,target}=await fixture(t);
  let query={...target,q:'old match',limit:1};let hits=[],first=true,max=50;
  for(;max--;){
    const response=await fetchApi('/query/search',query),page=await response.json();assert.equal(response.status,200,JSON.stringify(page));
    if(first){first=false;assert.equal(page.coverage.state,'in_progress');assert.equal(page.hits.length,0);}
    hits.push(...page.hits);
    if(!page.nextCursor){assert.equal(page.coverage.state,'complete');assert.ok(page.coverage.scanned>3000);break;}
    query={cursor:page.nextCursor};
  }
  assert.deepEqual(hits.map(x=>x.message.id),['m0']);
  const range={...target,timeRange:{from:99,until:101}};
  const result=await (await fetchApi('/query/messages',range)).json();assert.equal(result.coverage.timeRange,'source');assert.equal(result.coverage.scanned,1);
  const report=await fetchApi('/query/report',{...range,format:'html'});
  assert.equal(report.headers.get('x-chatshub-coverage'),'complete');
  const body=await report.text();assert.match(body,/&lt;script&gt;old match/);assert.doesNotMatch(body,/<script>old match/);
});
test('reports busy backoff and rejects a media result when permission changes in flight',async t=>{
  let release,started;
  const announced=new Promise(r=>{started=r;});
  const {fetchApi,revoke,target}=await fixture(t,{readerImage:()=>new Promise(resolve=>{release=resolve;started();})});
  const info=await (await fetchApi('/query/messages',target)).json();const endpoint=info.messages.find(m=>m.id==='i1').media.url.slice(7);
  const pending=fetchApi(endpoint);await announced;revoke();release({url:`data:image/png;base64,${image.toString('base64')}`});
  assert.equal((await pending).status,409);
  const second=await fixture(t,{readerVoice:async()=>{throw new Error('source_busy');}});
  const voicePage=await (await second.fetchApi('/query/messages',second.target)).json();
  const res=await second.fetchApi('/query/voice-transcribe',{messageRefs:[voicePage.messages.find(m=>m.messageRef).messageRef]});
  assert.equal(res.status,429);assert.equal(res.headers.get('retry-after'),'5');assert.equal((await res.json()).retryAfterSeconds,5);
});

test('Directory matches before pagination, merges time order and isolates native/MD5 identity by source',async t=>{
  const {registry,sourceId,fetchApi,target}=await fixture(t,{
    readerConversations:async()=>({ok:true,chats:[
      ...Array.from({length:60},(_,i)=>({id:`wxid_${i}`,name:`普通 ${i}`,lastMessageTime:1000-i})),
      {...common,name:'部署 微信',lastMessageTime:10},
    ]}),
    resolveConversation:async id=>{
      const {md5}=require('../src/api/conversation-directory');
      if(id.toLowerCase()!==md5(common.id))throw new Error('chat_not_found');
      return common.id;
    },
  });
  registry.register({provider:'whatsapp',mode:'desktop',account:'whatsapp',adapter:{ready:()=>true,
    readerConversations:async()=>({ok:true,chats:[{...common,name:'部署 WhatsApp',lastMessageTime:50}]})}});
  let hiddenReads=0;
  registry.register({provider:'wechat',mode:'hidden',shared:false,adapter:{ready:()=>true,readerConversations:async()=>{hiddenReads++;return {ok:true,chats:[common]};}}});
  const offline=registry.register({provider:'whatsapp',mode:'web',adapter:{ready:()=>false,readerConversations:async()=>assert.fail('offline')}});
  assert.equal((await fetchApi('/contacts',undefined,false)).status,401);
  const first=await (await fetchApi('/groups?q='+encodeURIComponent('部署')+'&limit=1')).json();
  assert.equal(first.total,2);assert.equal(first.nextOffset,1);assert.equal(first.conversations[0].name,'部署 WhatsApp');
  assert.equal(first.conversations[0].identity.md5,undefined);assert.equal(first.coverage.state,'partial');
  assert.equal((await fetchApi('/conversations/recent?sourceId='+registry.list().find(x=>!x.ready).id)).status,503);
  offline();
  const now=await (await fetchApi('/conversations/recent')).json();
  assert.equal(now.conversations.length,50);assert.equal(now.conversations[0].id,'wxid_0');
  assert.equal((await fetchApi('/conversations/recent?q=x')).status,400);
  assert.equal((await fetchApi('/recent_chat')).status,404);
  const next=await (await fetchApi('/groups?q='+encodeURIComponent('部署')+'&limit=1&offset=1')).json();
  const hit=next.conversations[0];assert.equal(hit.sourceId,sourceId);assert.equal(hit.id,common.id);assert.equal(next.coverage.state,'complete');
  const scoped=await (await fetchApi(`/contacts?sourceId=${sourceId}&q=${hit.identity.md5.toUpperCase()}&limit=1`)).json();
  assert.equal(scoped.total,1);assert.equal(scoped.conversations[0].identity.nativeId,common.id);assert.equal(hiddenReads,0);
  const page=await (await fetchApi('/query/messages',{...target,conversationId:hit.identity.md5.toUpperCase()})).json();
  assert.equal(page.conversationId,common.id);assert.ok(page.messages.length>0);
  const members=await fetchApi(`/sources/${sourceId}/conversations/${hit.identity.md5}/members`);assert.equal(members.status,200);
  assert.equal((await fetchApi(`/contacts?sourceId=unknown`)).status,404);
  for(const tail of ['conversations','groups','resolve','search',`conversations/${common.id}/messages`,`conversations/${common.id}/search`]){
    assert.equal((await fetchApi(`/sources/${sourceId}/${tail}`)).status,404);
  }
});

test('Global directory drops an earlier source when permission changes during a second scan',async t=>{
  const {registry,fetchApi,revoke,sourceId}=await fixture(t,{readerConversations:async()=>({ok:true,chats:[common]})});
  registry.register({provider:'whatsapp',mode:'desktop',adapter:{ready:()=>true,
    readerConversations:async()=>{revoke();return {ok:true,chats:[]};}}});
  const page=await (await fetchApi('/contacts')).json();
  assert.equal(page.coverage.state,'partial');assert.equal(page.total,0);
  assert.doesNotMatch(JSON.stringify(page),new RegExp(sourceId));
});

test('resolve prefers exact identity, exposes ambiguity, and refuses certainty on partial coverage',async t=>{
  const {registry,sourceId,fetchApi}=await fixture(t,{readerConversations:async()=>({ok:true,chats:[
    {id:'wxid_x',name:'项目组',nickname:'交付小组',remark:'交付旧群',isGroup:true},
    {id:'wxid_y',name:'项目组二期',lastMessageTime:30},
  ]})});
  registry.register({provider:'whatsapp',mode:'desktop',adapter:{ready:()=>true,readerConversations:async()=>({ok:true,
    chats:[{id:'group@g.us',name:'项目组',isGroup:true,lastMessageTime:20}]})}});
  const path='/conversations/resolve';
  const query=(q,s='')=>fetchApi(`${path}?q=${encodeURIComponent(q)}${s?'&sourceId='+s:''}`);
  const ambiguous=await query('项目组');assert.equal(ambiguous.status,409);
  const failure=await ambiguous.json();assert.equal(failure.error,'conversation_ambiguous');assert.equal(failure.total,2);
  assert.deepEqual(new Set(failure.candidates.map(x=>x.conversationId)),new Set(['wxid_x','group@g.us']));
  const scoped=await (await query('交付小组',sourceId)).json();assert.equal(scoped.conversationId,'wxid_x');
  const contact=await (await fetchApi('/contacts?type=group&q='+encodeURIComponent('交付旧群'))).json();assert.equal(contact.total,1);
  const recent=await (await fetchApi('/conversations/recent')).json();assert.equal(recent.total,2);assert.ok(!recent.conversations.some(x=>x.id==='wxid_x'));
  assert.equal((await query('not-found')).status,404);
  const offline=registry.register({provider:'wechat',mode:'local',adapter:{ready:()=>false}});
  const partial=await query('wxid_x');assert.equal(partial.status,503);assert.equal((await partial.json()).error,'conversation_lookup_incomplete');
  assert.equal((await query('wxid_x',sourceId)).status,200);
  offline();
  const matched=await (await query('wxid_x')).json();assert.equal(matched.match,'identity');
});
