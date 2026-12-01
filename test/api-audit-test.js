'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createAuditStore, createAuditMiddleware, auditAuthorized, auditResult, auditEvent, auditRoutes } = require('../src/api/api-audit');
const { createSourceRegistry, mountSourceRoutes } = require('../src/api/source-registry');

function response() {
  const res = new EventEmitter();
  return Object.assign(res,{ headers:{}, statusCode:200,
    setHeader(k,v){this.headers[k.toLowerCase()]=v;}, getHeader(k){return this.headers[k.toLowerCase()];},
    set(k,v){this.setHeader(k,v);return this;},status(n){this.statusCode=n;return this;},
    type(v){return this.set('Content-Type',v);}, send(){this.writableFinished=true;this.emit('finish');this.emit('close');},json(){this.send();} });
}
const idFrom = res => res.getHeader('x-chatshub-request-id');
const req = (path, options={}) => ({path,method:'GET',query:{},headers:{},socket:{remoteAddress:'127.0.0.1'},...options});
async function create(t, options={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ch-audit-'));
  const file=path.join(root,'audit.jsonl');
  const store=createAuditStore(file,{flushMs:10_000,...options});
  t.after(async()=>{await store.close();await fs.rm(root,{recursive:true,force:true});});
  return {file,store};
}

test('captures safe request/response summaries, socket peer, failed and aborted requests, and single-use debugger proof',async t=>{
  const {store,file}=await create(t);
  const describe=id=>id==='known'?{provider:'wechat',mode:'local'}:undefined;
  const audit=createAuditMiddleware(store,{describe},'desktop');
  const ticket=store.ticket();
  const a=req('/api/v2/sources/known/conversations/chat%2Fprivate/messages',{headers:{'x-chatshub-audit-ticket':ticket,'x-forwarded-for':'198.51.100.10', authorization:'Bearer PRIVATE_TOKEN'},query:{q:'私人搜索词',limit:'50',offset:'2',from:'1795500000',raw:'PRIVATE_QUERY'}});
  const ar=response();
  audit(a,ar,()=>{
    auditAuthorized(ar);
    auditResult(ar,{messages:[{body:'私密正文',phone:'PRIVATE_PHONE'}],coverage:{scanned:123,returned:1},nextOffset:52,error:'RAW ERROR'});
    ar.setHeader('Content-Length','80');ar.send();
  });
  const first=(await store.query({requestId:idFrom(ar)})).records[0];
  assert.equal(first.route,'messages');assert.equal(first.apiVersion,2);
  assert.deepEqual(first.client,{kind:'debugger',confidence:'verified'});assert.equal(first.ip,'127.0.0.1');
  assert.deepEqual(first.source,{provider:'wechat',mode:'local'});assert.equal(first.conversationRef.length,12);
  assert.deepEqual(first.params,{limit:50,offset:2,from:1795500000,hasKeyword:true});
  assert.deepEqual(first.result,{returned:1,scanned:123,hasMore:true,bytes:80});
  assert.equal(first.status,200);assert.ok(first.elapsedMs>=0);
  const br=response();audit(req('/api/v2/sources/known/conversations/secret/messages',{headers:{'x-chatshub-audit-ticket':ticket,'user-agent':'curl/9.0 (private machine)'},query:{q:'秘密'}}),br,()=>br.status(401).send());
  const denied=(await store.query({requestId:idFrom(br)})).records[0];
  assert.deepEqual(denied.client,{kind:'cli',family:'curl',confidence:'inferred'});
  assert.equal(denied.result.errorCode,'unauthorized');assert.equal(denied.params,undefined);assert.equal(denied.source,undefined);
  const cr=response();audit(req('/api/v2/unknown-private-file',{socket:{remoteAddress:'::ffff:192.0.2.55'},headers:{'x-chatshub-client':'codex'}}),cr,()=>{cr.emit('close');cr.emit('finish');});
  const aborted=(await store.query({requestId:idFrom(cr)})).records[0];
  assert.equal(aborted.outcome,'aborted');assert.equal(aborted.route,'unknown');assert.equal(aborted.ip,'192.0.2.55');
  assert.deepEqual(aborted.client,{kind:'agent',label:'codex',confidence:'declared'});
  const health=response();audit(req('/health'),health,()=>health.send());
  assert.equal((await store.query()).total,3);assert.equal((await store.query({hideHealth:false})).total,4);
  auditEvent(store,'listener-changed',{host:'::1',port:7443});
  assert.equal((await store.query({kind:'event'})).records[0].listener,'[::1]:7443');
  await store.flush();
  const disk=await fs.readFile(file,'utf8');
  assert.doesNotMatch(disk,/PRIVATE|私人|私密|秘密|unknown-private|chat%2Fprivate|198\.51\.100|private machine|RAW ERROR|audit-ticket/);
  assert.equal((await fs.stat(file)).mode&0o777,0o600);
});

test('V2 hooks capture validated scopes and export statistics without writing or copying export text',async t=>{
  const {store}=await create(t);
  const registry=createSourceRegistry(), registered=[];let auth, parse;
  registry.register({provider:'whatsapp',mode:'desktop',adapter:{ready:()=>true,messagePagination:true,messages:async()=>({ok:true,messages:[{id:'msg1',body:'Do not retain this export text',type:'chat',timestamp:1}],nextOffset:null})}});
  const sourceId=registry.list()[0].id;
  const app={ use:(_route,fn)=>{if(!auth)auth=fn;else parse=fn;},get(){},post:(path,fn)=>registered.push([path,fn]) };
  mountSourceRoutes(app,{token:'valid',registry,jsonParser:(_req,_res,next)=>next()});
  const route='/api/v2/exports/conversation';
  const request=req(route,{method:'POST',body:{sourceId,conversationId:'secret',format:'html',limit:10},headers:{authorization:'Bearer valid'},is:()=>true});
  const res=response();let pending;
  createAuditMiddleware(store,registry,'desktop')(request,res,()=>auth(request,res,()=>parse(request,res,()=>{pending=registered.find(([p])=>p===route)[1](request,res);})));await pending;
  const {records}=await store.query({requestId:idFrom(res)});assert.equal(records.length,1);
  const [record]=records;assert.deepEqual(record.source,{provider:'whatsapp',mode:'desktop'});
  assert.equal(record.result.format,'html');assert.equal(record.result.returned,1);assert.equal(record.result.scanned,1);assert.equal(record.result.pages,1);assert.ok(record.result.bytes>0);
  assert.doesNotMatch(JSON.stringify(record),/Do not retain|secret|Bearer valid/);
});

test('audit distinguishes verified ChatsHub application calls from a self-identified Agent and stable V2 metadata',async t=>{
  const {store,file}=await create(t);
  const audit=createAuditMiddleware(store,{},'desktop');
  const ticket=store.ticket('app');
  const call=(path,headers,peer='127.0.0.1')=>{
    const res=response();
    audit(req(path,{headers,socket:{remoteAddress:peer}}),res,()=>{
      auditAuthorized(res);res.setHeader('Content-Type','application/json; charset=utf-8');res.send();
    });
    return store.query({requestId:idFrom(res)}).then(data=>data.records[0]);
  };
  const spoof=await call('/api/v2/status',{'x-chatshub-audit-ticket':ticket,'x-chatshub-client':'codex'},'192.0.2.10');
  assert.deepEqual(spoof.client,{kind:'agent',label:'codex',confidence:'declared'});
  const own=await call('/api/v2/status',{'x-chatshub-audit-ticket':ticket,'content-type':'application/json; ignored=PRIVATE','content-length':'80'});
  assert.deepEqual(own.client,{kind:'app',confidence:'verified'});
  assert.equal(own.source,undefined);
  assert.deepEqual(own.requestMeta,{auth:'verified',contentType:'application/json',bytes:80});
  assert.deepEqual(own.responseMeta,{contentType:'application/json'});
  const other=await call('/api/v2/status',{'x-chatshub-audit-ticket':ticket,'user-agent':'undici'});
  assert.equal(other.client.confidence,'inferred');
  assert.equal((await store.query({client:'internal'})).total,1);
  assert.equal((await store.query({client:'external-app'})).total,1);
  assert.equal(auditRoutes.some(r=>r.id.startsWith('v1-')),false);
  store.append({id:randomUUID(),at:Date.now(),type:'request',apiVersion:1,route:'v1-status',outcome:'ok'});
  assert.equal((await store.query()).total,3);
  await store.flush();
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/PRIVATE|ignored|charset/);
});

test('bounded retention and cursor pagination survive an application restart',async t=>{
  const day=86400000;let now=Date.UTC(2026,10,27);
  const {store,file}=await create(t,{now:()=>now,maxRows:60});
  const write=(i,type='request',at=now)=>store.append({id:randomUUID(),type,at,route:'messages',outcome:'ok',elapsedMs:i});
  write(1,'request',now-31*day);
  for(let i=0;i<62;i++)write(i,'request',now+i);now+=100;
  await store.flush();
  const a=await store.query({days:30});assert.equal(a.total,60);assert.equal(a.records[0].elapsedMs,61);assert.equal(a.records.length,50);
  const b=await store.query({days:30,before:a.next});assert.equal(b.records.length,10);assert.equal(b.records[0].elapsedMs,11);
  await store.close();
  const read=createAuditStore(file,{now:()=>now,maxRows:60});t.after(()=>read.close());
  assert.equal((await read.query({minMs:55})).total,7);
  now+=31*day;await read.flush();assert.equal((await read.query({days:30})).total,0);assert.equal(await fs.readFile(file,'utf8'),'');
});

test('opt-in audit bodies are per-request, bounded, redacted and available only in detail',async t=>{
  const {store,file}=await create(t);
  const secret='Fixture_Real_Token_12345';
  let enabled=false;
  const audit=createAuditMiddleware(store,{}, {capture:()=>enabled,secret:()=>secret,proxy:true});
  const call=async({authorized=true,large=false,text=false}={})=>{
    const request=req('/api/v2/query/messages',{method:'POST',query:{q:'原关键词'},body:{limit:12,api_key:'FIXTURE_API_KEY',nested:{cookie:'FIXTURE_COOKIE'}}});
    const res=response();
    audit(request,res,()=>{
      if(authorized)auditAuthorized(res);
      if(text){res.setHeader('content-type','application/json');res.send(JSON.stringify({messages:['export'],password:'FIXTURE_PASSWORD'}));}
      else res.json({messages:[large?'x'.repeat(256*1024):`原始正文 ${secret}`]});
    });
    const id=idFrom(res);
    const plain=(await store.query({requestId:id})).records[0];
    const row=(await store.query({requestId:id,includePayload:true})).records[0];
    assert.equal(plain.payload,undefined);assert.equal(row.proxy,true);
    return row.payload;
  };
  assert.equal(await call(),undefined);
  enabled=true;
  assert.equal(await call({authorized:false}),undefined);
  const payload=await call();
  assert.deepEqual(JSON.parse(payload.request.text),{limit:12,api_key:'[已隐藏]',nested:{cookie:'[已隐藏]'}});
  assert.deepEqual(JSON.parse(payload.query.text),{q:'原关键词'});
  assert.deepEqual(JSON.parse(payload.response.text),{messages:['原始正文 [已隐藏]']});
  assert.deepEqual((await call({large:true})).response,{omitted:'too-large'});
  assert.deepEqual(JSON.parse((await call({text:true})).response.text),{messages:['export'],password:'[已隐藏]'});
  assert.ok((await store.query({includePayload:true})).records.every(row=>!row.payload));
  enabled=false;assert.equal(await call(),undefined);
  await store.flush();
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/Fixture_Real|FIXTURE_API_KEY|FIXTURE_COOKIE|FIXTURE_PASSWORD/);
});
