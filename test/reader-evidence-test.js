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
