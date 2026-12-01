'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const os=require('node:os');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {vpnOrigin,startReaderGateway}=require('../src/api/reader-gateway');
const {createSourceRegistry}=require('../src/api/source-registry');
const {loadReaderSkill}=require('../src/api/reader-skill');
const {createAuditStore}=require('../src/api/api-audit');

test('VPN origin accepts explicit HTTPS names, not credentials, IPs, or request paths',()=>{
  assert.equal(vpnOrigin('https://Mac.example.ts.net:443/'),'https://mac.example.ts.net');
  for(const invalid of ['http://mac.example.ts.net','https://127.0.0.1','https://mac.example.ts.net@outside.test','https://mac.example.ts.net/app','https://mac.example.ts.net/?q=x','https://a.localhost','https://a..test'])
    assert.equal(vpnOrigin(invalid),null,invalid);
});

test('dedicated loopback entry exposes only health and authenticated Reader V2 with live token changes',async t=>{
  let token='first-token';
  const origin='https://mac.example.ts.net';
  const gateway=await startReaderGateway({origin,port:0,token:()=>token,registry:createSourceRegistry(),reader:loadReaderSkill(),version:'2.1.1'});
  t.after(()=>gateway.close());
  const get=(url,key)=>fetch(`http://127.0.0.1:${gateway.port}${url}`,{headers:key?{Authorization:`Bearer ${key}`}:{}});
  const health=await (await get('/health')).json();
  assert.equal(health.baseUrl,origin);
  assert.equal(health.apiVersion,2);
  for(const name of ['/api/v1/status','/api/v1/chats','/config','/api/v20/status'])assert.equal((await get(name,token)).status,404);
  assert.equal((await get('/api/v2/status')).status,401);
  const skill=await (await get('/api/v2/skill/chatshub-reader',token)).json();
  assert.equal(skill.baseUrl,origin);
  assert.equal(skill.contentHash,health.skill.contentHash);
  assert.ok(!skill.markdown.includes(origin));
  token='second-token';
  assert.equal((await get('/api/v2/status','first-token')).status,401);
  assert.equal((await get('/api/v2/status',token)).status,200);
});

test('all requests received by the HTTP service are audited, including unavailable API paths and rejects',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-reader-audit-'));
  const file=path.join(root,'audit.jsonl'), audit=createAuditStore(file);
  const token=randomUUID();
  const gateway=await startReaderGateway({origin:'https://mac.example.ts.net',port:0,token,
    registry:createSourceRegistry(),reader:loadReaderSkill(),version:'test',audit});
  t.after(async()=>{await gateway.close();await audit.close();await fs.unlink(file);await fs.rmdir(root);});
  const call=async(url,status,init={})=>{
    const response=await fetch(`http://127.0.0.1:${gateway.port}${url}`,init);
    assert.equal(response.status,status);
    const requestId=response.headers.get('x-chatshub-request-id');
    assert.ok(requestId);
    const row=(await audit.query({requestId})).records[0];
    assert.equal(row.status,status);
    return row;
  };
  const headers={Authorization:`Bearer ${token}`};
  for(const [url,hint] of [['/api/v1/status','/api/v1/…'],['/api/v9/fixture-private','/api/v9/…'],['/fixture-private?token=secret-query','/…'],['/api/v2/fixture-private','/api/v2/…']]){
    const row=await call(url,404,{headers});
    assert.equal(row.route,'unknown');assert.equal(row.pathHint,hint);assert.match(row.pathRef,/^[0-9a-f]{12}$/);
  }
  const wrongMethod=await call('/api/v2/status',404,{method:'DELETE',headers});
  assert.equal(wrongMethod.pathHint,'/api/v2/status');
  assert.equal(wrongMethod.route,'unknown');
  const denied=await call('/api/v2/status',401);assert.equal(denied.route,'status');
  const head=await call('/health',200,{method:'HEAD'});assert.equal(head.route,'health');
  assert.equal((await audit.query()).total,6);
  assert.equal((await audit.query({route:'unknown'})).total,5);
  await audit.flush();
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/fixture-private|secret-query/);
});

test('primary listener accepts V2 directly on a configured network IP, but still requires a token and source sharing',async t=>{
  const listenHost=Object.values(os.networkInterfaces()).flat().find(iface=>iface?.family==='IPv4'&&!iface.internal)?.address;
  if(!listenHost)return t.skip('No non-loopback IPv4 interface available');

  const probe=net.createServer();
  await new Promise((resolve,reject)=>probe.once('error',reject).listen(0,'127.0.0.1',resolve));
  const {port}=probe.address();
  await new Promise(resolve=>probe.close(resolve));

  const userDataPath=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-reader-direct-'));
  let service;
  t.after(async()=>{try{await service?.stop();}finally{await fs.rmdir(userDataPath);}});
  const token=randomUUID();
  const registry=createSourceRegistry();
  const source=registry.register({provider:'wechat',mode:'fixture',adapter:{ready:()=>true},shared:false});
  const {startService}=require('../src/whatsapp/wa-service');
  service=await startService({listenHost,port,token,userDataPath,sourceRegistry:registry,skipInit:true,log:()=>{}});
  const get=(host,route,key)=>fetch(`http://${host}:${port}/api/v2/${route}`,{
    headers:key?{Authorization:`Bearer ${key}`}:{},redirect:'error',signal:AbortSignal.timeout(3000),
  });
  assert.equal((await get(listenHost,'status')).status,401);
  assert.equal((await get(listenHost,'status','invalid')).status,401);
  assert.equal((await get('127.0.0.1','status',token)).status,200);
  const direct=await get(listenHost,'status',token);
  assert.equal(direct.status,200);
  assert.deepEqual((await direct.json()).sources,[]);
  source.setShared(true);
  assert.equal((await (await get(listenHost,'sources',token)).json()).sources[0].provider,'wechat');
  source.setShared(false);
  assert.deepEqual((await (await get(listenHost,'sources',token)).json()).sources,[]);
  assert.equal((await (await get(listenHost,'capabilities',token)).json()).access,'network_read_only');
});
