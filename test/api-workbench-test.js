'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const { catalog,buildCatalogRequest }=require('../src/api/api-catalog');
const { createSourceRegistry,mountSourceRoutes }=require('../src/api/source-registry');
const registry=createSourceRegistry(), routes=new Map(), middleware=[];
const group={id:'team/one',name:'项目 & 交付',isGroup:true}, direct={id:'one',name:'私聊',isGroup:false};
const messages=[{id:'c',timestamp:30,senderName:'我',fromMe:true,body:'=1+1',type:'chat'},
  {id:'b',timestamp:20,senderName:'陈',fromMe:false,body:'项目图片',type:'image',mediaUrl:'file:///do-not-leak'},
  {id:'a',timestamp:10,senderName:'陈',fromMe:false,body:'<script>alert(1)</script>',type:'chat'}];
let reads=0;
const revoke=registry.register({provider:'wechat',mode:'local',adapter:{ready:()=>true,conversationPagination:true,messagePagination:true,
  conversations:async(limit,offset)=>({ok:true,chats:[group,direct].slice(offset,offset+limit),nextOffset:offset+limit<2?offset+limit:null,total:2}),
  conversationInfo:async(id)=>({ok:true,conversation:id===group.id?group:direct}),
  messages:async(id,limit,offset)=>{
    reads++;
    if (![group.id,direct.id].includes(id)) return {ok:false,error:'chat_not_found'};
    return {ok:true,messages:messages.slice(offset,offset+limit),nextOffset:offset+limit<3?offset+limit:null,coverage:'test_data'};
  },
}});
const sourceId=registry.list()[0].id, base={sourceId,conversationId:group.id};
mountSourceRoutes({use:(path,fn)=>middleware.push(fn),get:(path,fn)=>routes.set(`GET ${path}`,fn),post:(path,fn)=>routes.set(`POST ${path}`,fn)},
  {token:'test',registry,jsonParser:(req,res,callback)=>callback(req.badJson?{status:400}:null)});
async function request(method,path,{params={},query={},body=base,auth='Bearer test',host='127.0.0.1',contentType='application/json',badJson=false}={}) {
  const req={method,params,query,body,socket:{remoteAddress:host},headers:{authorization:auth},is:(type)=>type===contentType,badJson};
  const res={code:200,headers:{},status(code){this.code=code;return this;},set(name,value){this.headers[name]=value;return this;},
    type(type){this.headers['Content-Type']=type;return this;},json(value){this.data=value;return this;},send(value){this.data=value;return this;}};
  for(const fn of middleware) { let next=false; fn(req,res,()=>next=true); if (!next) return res; }
  await routes.get(`${method} /api/v2${path}`)(req,res);
  return res;
}
async function main(){
  const cap=await request('GET','/capabilities');
  assert.deepEqual(cap.data.endpoints,catalog);
  for (const ep of catalog.filter((e)=>e.id!=='health')) assert.ok(routes.has(`${ep.method} ${ep.id==='skill'?'/api/v2/skill/:name':ep.path}`),ep.id);
  const compiled=buildCatalogRequest({id:'messages',params:base,payload:'{"limit":5,"q":"a&b"}'});
  assert.ok(compiled.path.endsWith('/team%2Fone/messages?limit=5&q=a%26b'));
  assert.equal(buildCatalogRequest({id:'health'}).public,true);
  assert.throws(()=>buildCatalogRequest({id:'https://example.test'}),/未知/);
  assert.throws(()=>buildCatalogRequest({id:'groups',params:{sourceId:'..'}}),/有效/);
  assert.throws(()=>buildCatalogRequest({id:'health',payload:'{"token":"x"}'}),/不接受/);
  assert.equal((await request('POST','/query/messages',{auth:'',badJson:true})).code,401);
  assert.equal((await request('POST','/query/messages',{host:'192.0.2.4'})).code,403);
  assert.equal((await request('POST','/query/messages',{badJson:true})).data.error,'invalid_json');
  assert.equal((await request('POST','/query/messages',{contentType:'text/plain'})).code,415);
  assert.equal(reads,0);
  const groups=await request('GET','/sources/:sourceId/groups',{params:{sourceId},query:{limit:'1'}});
  assert.deepEqual(groups.data.conversations.map((item)=>item.id),[group.id]);
  assert.equal(groups.data.nextOffset,1);
  const resolve=await request('GET','/sources/:sourceId/resolve',{params:{sourceId},query:{q:'交付'}});
  assert.equal(resolve.data.conversations[0].name,group.name);
  const q=await request('POST','/query/messages',{body:{...base,timeRange:{from:10,until:30},messageTypes:['image'],direction:'incoming'}});
  assert.deepEqual(q.data.messages.map((m)=>m.id),['b']);
  assert.equal(q.data.messages[0].mediaUrl,undefined);
  assert.equal(q.data.coverage.scanned,3);
  assert.equal((await request('POST','/query/messages',{body:{...base,timeRange:{from:30,until:20}}})).code,400);
  assert.equal((await request('POST','/query/messages',{body:{...base,outputPath:'/tmp/chat'}})).data.error,'unknown_parameter');
  const context=await request('POST','/query/message-context',{body:{...base,messageId:'b',before:1,after:0}});
  assert.deepEqual(context.data.messages.map((m)=>m.id),['a','b']);
  assert.equal(context.data.coverage.returned,2);
  const overview=await request('POST','/query/conversation-overview');
  assert.deepEqual(overview.data.messageTypes,{text:2,image:1});
  const csv=await request('POST','/exports/group',{body:{...base,format:'csv',limit:1,maxPages:2}});
  assert.equal(csv.headers['Content-Type'],'text/csv');
  assert.equal(csv.headers['X-ChatsHub-Next-Offset'],'2');
  assert.equal(csv.headers['X-ChatsHub-Pages'],'2');
  assert.match(csv.data,/"'=1\+1"/);
  assert.doesNotMatch(csv.data,/do-not-leak/);
  const html=await request('POST','/exports/group',{body:{...base,format:'html',limit:1,offset:2}});
  assert.match(html.headers['Content-Disposition'],/^attachment;/);
  assert.match(html.data,/项目 &amp; 交付/);
  assert.doesNotMatch(html.data,/<script>alert/);
  assert.equal((await request('POST','/exports/group',{body:{...base,conversationId:direct.id}})).data.error,'not_a_group');
  const empty=await request('POST','/exports/conversation',{body:{...base,q:'not contained',limit:1}});
  assert.equal(empty.code,422); assert.equal(empty.data.nextOffset,1);
  assert.equal((await request('POST','/exports/conversation',{body:{...base,format:'__proto__'}})).code,400);
  revoke();
  assert.equal((await request('POST','/query/messages')).code,404);
  const ui=fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
  for(const id of ['apiConsole','apiEndpointList','apiConsolePayload','apiConsoleRun','apiConsoleResult']) assert.match(ui,new RegExp(`id="${id}"`));
  console.log('API workspace: catalog, scoped auth, validation, structured query, group exports, paging and safe response previews.');
}
main().catch((error)=>{console.error(error);process.exitCode=1;});
