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
const {openAssistantStore}=require('../src/assistant/assistant-store');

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
  assert.equal(skill.version,health.skill.version);
  assert.equal(skill.version,'2.8.0');
  assert.ok(!skill.markdown.includes(origin));
  token='second-token';
  assert.equal((await get('/api/v2/status','first-token')).status,401);
  assert.equal((await get('/api/v2/status',token)).status,200);
});

test('todo flow provides stable IDs, fractional-second updates and authorized context over HTTP and MCP', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-reader-todos-'));
  const store = await openAssistantStore(path.join(root, 'assistant.db'));
  const audit = createAuditStore(path.join(root, 'audit.jsonl'));
  const registry = createSourceRegistry({ todoFlow: (options) => store.readTodoFlow(options) });
  const timestamp = Math.floor(Date.now() / 1000) - 10;
  const message = { id: 'fixture-original', body: '核对部署说明', timestamp, type: 'chat' };
  const sharing = registry.register({ provider: 'wechat', mode: 'local', account: 'fixture', indexConnection: 'current', adapter: {
    ready: () => true,
    readerContext: async (chatId, id, time) => {
      assert.deepEqual([chatId, id, time], ['project', message.id, timestamp]);
      return [message];
    },
  } });
  registry.register({ provider: 'whatsapp', mode: 'web', indexConnection: 'offline', adapter: { ready: () => false } });
  registry.register({ provider: 'wechat', mode: 'local', account: 'private', indexConnection: 'private', shared: false, adapter: { ready: () => true } });
  const proof = { id: message.id, provider: 'wechat', sourceId: registry.sourceIdForConnection('wechat', 'current'), connection: 'old',
    chatId: 'project', chatName: '项目会话', timestamp, sender: '同事', text: message.body };
  const { inserted: [card] } = await store.upsertProposals([
    { dedupKey: 'visible', title: '部署说明待复核', summary: '等项目负责人核对', evidence: [proof, { ...proof, id: 'second' }] },
    { dedupKey: 'next', title: '后续事项', evidence: [proof] },
    { dedupKey: 'done', status: 'auto_resolved', evidence: [proof] },
    { dedupKey: 'mixed', title: '未授权内容', evidence: [proof, { ...proof, sourceId: undefined, connection: 'private' }] },
  ]);
  const token = randomUUID();
  const gateway = await startReaderGateway({ origin: 'https://mac.example.ts.net', port: 0, token, registry, audit, reader: loadReaderSkill(), version: 'test' });
  t.after(async () => { await gateway.close(); await audit.close(); await store.close(); await fs.rm(root, { recursive: true, force: true }); });
  const call = async (route, { body, auth = true, status = 200 } = {}) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/v2${route}`, { method: body ? 'POST' : 'GET',
      headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), 'X-ChatsHub-Client': 'codex', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, status);
    return { ...(await response.json()), requestId: response.headers.get('x-chatshub-request-id') };
  };
  assert.equal((await call('/todos', { auth: false, status: 401 })).error, 'unauthorized');
  const listing = await call('/todos?limit=1');
  assert.deepEqual(listing.counts, { open: 2, in_progress: 0, done: 1 });
  assert.deepEqual(listing.coverage.providers, { wechat: 'ready', whatsapp: 'not_ready' });
  assert.equal(listing.nextOffset, 1);
  const next = await call('/todos?limit=1&offset=1');
  const item = [...listing.items, ...next.items].find(({ title }) => title === card.title);
  assert.match(item.id, /^todo_/);
  assert.equal(item.assignee, null);
  assert.equal(item.dueAt, null);
  assert.equal(item.summary, card.summary);
  assert.deepEqual((await call(`/todos/${item.id}`)).item, item);
  const { sourceId, chatId, messageId } = item.sources[0];
  const context = await call('/query/message-context', { body: { sourceId, conversationId: chatId, messageId, timestamp } });
  assert.equal(context.messages[0].body, message.body);
  const auditRow = (await audit.query({ requestId: listing.requestId })).records[0];
  assert.equal(auditRow.route, 'todos');
  assert.equal(auditRow.client.label, 'codex');

  await store.updateProposal(card.id, { status: 'progressing' });
  const incremental = await call(`/todos?status=all&since=${item.updatedAt}`);
  const changed = incremental.items.find((entry) => entry.id === item.id);
  assert.equal(changed.status, 'in_progress');
  assert.ok(changed.updatedAt > item.updatedAt);
  const mcp = await call('/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_todos', arguments: { provider: 'wechat', status: 'in_progress', since: item.updatedAt } } } });
  assert.deepEqual(JSON.parse(mcp.result.content[0].text).items, [changed]);
  const capabilities = await call('/capabilities');
  assert.ok(capabilities.endpoints.some((entry) => entry.path === '/api/v2/todos/:id'));
  assert.ok(capabilities.endpoints.find((entry) => entry.path === '/api/v2/mcp').tools.includes('get_todos'));
  assert.equal((await call('/todos?limit=1&limit=2', { status: 400 })).error, 'invalid_query');
  assert.deepEqual((await call('/todos?provider=whatsapp')).counts, { open: 0, in_progress: 0, done: 0 });
  sharing.setShared(false);
  const revoked = await call('/todos?provider=wechat');
  assert.deepEqual(revoked.counts, { open: 0, in_progress: 0, done: 0 });
  assert.equal(revoked.coverage.providers.wechat, 'not_authorized');
  assert.equal((await call(`/todos/${item.id}`, { status: 404 })).error, 'todo_not_found');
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
