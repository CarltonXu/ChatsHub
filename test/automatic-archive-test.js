'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {openStore,restore}=require('../src/backup/store');
const {runArchive,allTypes}=require('../src/backup/engine');
const {publish}=require('../src/backup/viewer');
const png=Buffer.from('89504e470d0a1a0a','hex');
const abort=()=>new AbortController().signal;
const message=(id,t,body,type='chat')=>({id,timestamp:t,senderName:'测试',body,type});

async function fixture(t){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chats-archive-test-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const id=randomUUID();await fs.writeFile(path.join(root,'.chatshub-archive'),id);const store=await openStore(root,id,{create:true});
 const ts=Math.floor(Date.now()/1000)-200;
 const plan={root,id,name:'档案 </script><script>alert(1)</script>',chats:[{id:'test',name:'示例会话'}],from:0,media:true,types:allTypes,zone:'Asia/Shanghai'};
 const run=(source,options={})=>{const task={mode:options.mode||'sync'};return runArchive(plan,task,{source,valid:options.valid||(()=>true),signal:options.signal||abort()}).then(()=>task);};
 return {store,plan,root,ts,run};
}
function source(read,media=async()=>({bytes:png,ext:'png',mime:'image/png'}),complete=true){return {open(_id,{from,until}){return {
 async *pages(){const rows=await read();yield rows.filter(r=>(!from||r.timestamp>=from)&&(!until||r.timestamp<until));},coverage:async()=>({complete,reason:complete?'':'来源分片无法核实'}),media,close:async()=>{},
};}};}

test('archive increments idempotently, distinguishes same-second messages and repairs files',async t=>{
 const {store,root,ts,run}=await fixture(t);const rows=[message('a',ts,'第一条'),message('b',ts,'第二条'),message('p1',ts,'图片','image'),message('p2',ts,'同一个文件','image')];
 const s=source(()=>rows);const first=await run(s);assert.equal(first.status,'done');assert.equal(first.children[0].added,4);
 assert.equal((await fs.readdir(path.join(root,'media'))).length,1);assert.equal((await fs.readdir(path.join(root,'snapshots'))).length,1);
 const index=path.join(root,'index.html'),old=await fs.readFile(index,'utf8');assert.ok(!old.includes('</script><script>alert(1)'));assert.match(old,/示例会话/);
 const second=await run(s);assert.equal(second.children[0].added,0);assert.equal(second.children[0].updated,0);const stableParts=text=>JSON.parse(text.match(/<script id="catalog" type="application\/json">(.*?)<\/script>/)[1]).chats.map(c=>c.days);assert.deepEqual(stableParts(await fs.readFile(index,'utf8')),stableParts(old));
 rows.push(message('late',ts-10,'迟到'));const third=await run(s);assert.equal(third.children[0].added,1);
 const asset=(await fs.readdir(path.join(root,'media')))[0];await fs.unlink(path.join(root,'media',asset));
 await fs.unlink(index);const pieces=await fs.readdir(path.join(root,'viewer'));for(const p of pieces.filter(p=>p.endsWith('.js')))await fs.unlink(path.join(root,'viewer',p));
 const repair=await run(s,{mode:'repair'});assert.equal(repair.status,'done');assert.equal((await store.q('SELECT count(*) n FROM messages;'))[0].n,5);
 assert.deepEqual(await fs.readdir(path.join(root,'media')),[asset]);assert.match(await fs.readFile(index,'utf8'),/<title>ChatsHub 会话档案<\/title>/);
});

test('an old format rejection is retried immediately and the original ZIP stays in the offline archive',async t=>{
 const {store,root,ts,run}=await fixture(t);
 const {createHash}=require('node:crypto'),{locateWechatDocument}=require('../src/wechat/wechat-document'),{assetPattern}=require('../src/backup/store');
 const timestamp=ts-10*86400, date=new Date(timestamp*1000), month=`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
 const wx=path.join(root,'fixture-wechat'), folder=path.join(wx,'msg','file',month);
 await fs.mkdir(folder,{recursive:true});
 const bytes=Buffer.from('PK fixture bytes'), title='附件.zip';
 await fs.writeFile(path.join(folder,title),bytes);
 const row={...message('file',timestamp,title,'document'),attachment:{name:title}};
 const initial=await run(source(()=>[row],async()=>{throw new Error('media_format');}));
 assert.equal(initial.children[0].attachmentFailed,1);
 await store.write("DELETE FROM meta WHERE key='original-downloads-v3'; INSERT OR REPLACE INTO meta VALUES('document-downloads-v2','1'); UPDATE messages SET retry=2147483600 WHERE reason='文件格式未支持';");
 const fixed=source(()=>[row],()=>locateWechatDocument(wx,{title,timestamp,size:bytes.length,digest:createHash('md5').update(bytes).digest('hex')}));
 const upgraded=await run(fixed);
 assert.equal(upgraded.children[0].attachmentFailed,0);
 const [stored]=await store.q("SELECT asset,reason,json_extract(payload,'$.attachment.name') name FROM messages;");
 assert.equal(stored.name,title);assert.equal(stored.reason,null);assert.match(stored.asset,assetPattern);assert.match(stored.asset,/^files\/[a-f0-9]{64}\.zip$/);
 assert.deepEqual(await fs.readFile(path.join(root,...stored.asset.split('/'))),bytes);
 const checked=await run(fixed,{mode:'repair'});
 assert.equal(checked.status,'done');assert.equal((await store.q('SELECT asset FROM messages;'))[0].asset,stored.asset);
});

test('partial source and interrupted pages never advance the covered boundary',async t=>{
 const {store,ts,run}=await fixture(t);const row=message('a',ts,'已保存');
 const part=await run(source(()=>[row],undefined,false));assert.equal(part.status,'partial');assert.equal((await store.q('SELECT covered FROM chats;'))[0].covered,null);
 const stop=new AbortController();const s={open(){return {async *pages(){yield [row,message('b',ts,'批次已保存')];stop.abort();},coverage:async()=>({complete:true}),close:async()=>{}};}};
 await assert.rejects(run(s,{signal:stop.signal}));assert.equal((await store.q('SELECT covered FROM chats;'))[0].covered,null);
 const resumed=await run(source(()=>[row,message('b',ts,'批次已保存')]));assert.equal(resumed.status,'done');assert.equal(resumed.children[0].added,0);
 assert.equal((await store.q('SELECT count(*) n FROM messages;'))[0].n,2);
});

test('retains the last published index on a failed publish and restores a damaged database from snapshot',async t=>{
 const {plan,store,root,ts,run}=await fixture(t);const rows=[message('a',ts,'首次')];await run(source(()=>rows));
 const index=path.join(root,'index.html'), previous=await fs.readFile(index,'utf8');
 await fs.symlink(root,path.join(root,'viewer','publication-irrelevant'));
 // A bad target cannot replace the valid index. The SQL data is still present for the next publish.
 await store.write("INSERT OR IGNORE INTO dirty SELECT chat,day FROM messages;");
 const piece=(await store.q('SELECT parts FROM pieces;'))[0];const [key]=JSON.parse(piece.parts);
 await fs.rename(path.join(root,'viewer',key),path.join(root,'viewer',`${key}.saved`));await fs.symlink(index,path.join(root,'viewer',key));
 await assert.rejects(publish(store,plan.name));assert.equal(await fs.readFile(index,'utf8'),previous);
 await fs.unlink(path.join(root,'viewer',key));await fs.rename(path.join(root,'viewer',`${key}.saved`),path.join(root,'viewer',key));
 await fs.writeFile(store.file,'not a database');await restore(root,plan.id);
 const restored=await openStore(root,plan.id);assert.equal((await restored.q('SELECT COUNT(*) n FROM messages;'))[0].n,1);
});

test('WhatsApp Desktop archives attachments and same-time messages beyond the interactive export cap',async t=>{
 const {execFileSync}=require('node:child_process');
 const {createDesktopSource}=require('../src/whatsapp/desktop-source');
 const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'archive-desktop-test-')));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const db=path.join(dir,'ChatStorage.sqlite');
 execFileSync('/usr/bin/sqlite3',[db,`CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY,ZCONTACTJID TEXT,ZPARTNERNAME TEXT);
 CREATE TABLE ZWAMESSAGE(Z_PK INTEGER PRIMARY KEY,ZCHATSESSION INTEGER,ZMESSAGEDATE REAL,ZTEXT TEXT,ZMESSAGETYPE INTEGER,ZSTANZAID TEXT);
 CREATE TABLE ZWAMEDIAITEM(Z_PK INTEGER PRIMARY KEY,ZMESSAGE INTEGER,ZMEDIALOCALPATH TEXT,ZTHUMBNAILLOCALPATH TEXT);
 INSERT INTO ZWACHATSESSION VALUES(1,'abc@g.us','模拟群聊');
 WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<5060) INSERT INTO ZWAMESSAGE SELECT n,1,5,NULL,1,'stable-'||n FROM rows;
 UPDATE ZWAMESSAGE SET ZMESSAGETYPE=49 WHERE Z_PK=5057;
 INSERT INTO ZWAMEDIAITEM VALUES(1,5060,'file.png','thumb.png'),(2,5059,'/etc/hosts','thumb.png'),(3,5058,NULL,'thumb.png'),(4,5057,'original.unknown','thumb.png'),(5,5056,'misnamed.jpg','thumb.png');`]);
 await fs.writeFile(path.join(dir,'file.png'),png);await fs.writeFile(path.join(dir,'thumb.png'),png);
 const original=Buffer.from('raw, not a browser preview');
 await fs.writeFile(path.join(dir,'original.unknown'),original);
 await fs.writeFile(path.join(dir,'misnamed.jpg'),original);
 const {writeAsset}=require('../src/archive/conversation-archive');
 await fs.mkdir(path.join(dir,'media'));
 const adapter=createDesktopSource(db);await adapter.probe();assert.equal(await adapter.conversationExists('abc@g.us'),true);
 let cursor=null,total=0;
 do{const r=await adapter.archivePage('abc@g.us',{from:978307204,until:978307206},cursor);
   if(!total){
     assert.equal(r.messages[0].id,'source:stable-5060');assert.equal(await adapter.archiveMedia(r.messages[1].archiveFile),null);assert.equal(r.messages[2].archiveFile,null);assert.equal((await adapter.archiveMedia(r.messages[0].archiveFile)).file,path.join(dir,'file.png'));
     assert.equal(r.messages[3].type,'document');
     for(const i of [3,4]){
       const asset=await adapter.archiveMedia(r.messages[i].archiveFile,{document:r.messages[i].type==='document'});
       const written=await writeAsset(dir,`fixture-${i}`,asset,1024,abort());
       assert.match(written.path,/\.bin$/);assert.deepEqual(await fs.readFile(path.join(dir,written.path)),original);
     }
   }
   total+=r.messages.length;cursor=r.cursor;
 }while(cursor);
 assert.equal(total,5060);
});

test('backup IPC requires the main frame, explicit consent and a picker grant',async t=>{
 const {registerBackup}=require('../src/backup/service');
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'archive-service-test-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const home=path.join(root,'app');await fs.mkdir(home);const choose=path.join(root,'choose');await fs.mkdir(choose);
 const handlers=new Map();const sender={mainFrame:{}};
 const stub=registerBackup({ipcMain:{handle:(c,fn)=>handlers.set(c,fn)},window:()=>({webContents:sender}),dialog:{showOpenDialog:async()=>({filePaths:[choose]})},home,sourceFor:()=>({account:'a',connection:1,list:async()=>[{id:'c',name:'代号'}]}),foregroundBusy:()=>false});t.after(()=>stub.stop());
 const invoke=(name,input,event={sender,senderFrame:sender.mainFrame})=>handlers.get(`bridge:backup-${name}`)(event,input);
 assert.equal((await invoke('plans',null,{sender,senderFrame:{}})).ok,false);
 const picked=await invoke('choose');assert.equal(picked.directory,choose);
 const input={provider:'wechat',name:'测试计划',from:0,types:['text'],minutes:10,chats:['c'],ack:true};
 assert.equal((await invoke('save',input)).ok,false);
 assert.equal((await invoke('save',{...input,grant:picked.grant,ack:false})).ok,false);
 const saved=await invoke('save',{...input,grant:picked.grant});assert.equal(saved.ok,true);assert.equal(saved.plan.account,undefined);
 assert.equal((await invoke('remove',saved.plan.id)).ok,true);assert.ok((await fs.stat(saved.plan.root)).isDirectory());
});

test('rolling archive uses the export layout and searches all shards of the selected conversation',async()=>{
 const {entry}=require('../src/backup/viewer'), vm=require('node:vm');
 const viewer=require('../src/archive/chunked-archive-viewer');
 const chunks=Array.from({length:27},(_,i)=>`${i.toString(16).padStart(64,'0')}.js`);
 const other=`${'a'.repeat(64)}.js`;
 const html=entry({title:'预览',chats:[{name:'模拟',days:[['2026-11-29',chunks]]},{name:'另一个群',days:[['2026-11-29',[other]]]}]});
 assert.ok(html.includes(`<style>${viewer.css}</style>`),'the two readers share exactly the same CSS');
 for(const id of ['timeline','reader','searchForm','kind','latest','archive-image-preview'])assert.ok(viewer.html.includes(`id="${id}"`)&&html.includes(`id="${id}"`));
 const [catalog,script]=[...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
 const nodes=new Map();function element(tag,text=''){
   const el={tag,tagName:tag.toUpperCase(),textContent:text,value:'',children:[],dataset:{},setAttribute(){},removeAttribute(){},addEventListener(){},remove(){},append(...items){this.children.push(...items);},prepend(...items){this.children.unshift(...items);},replaceChildren(...items){this.children=items;},add(item){this.append(item);},querySelector(){return null;},scrollIntoView(){},clientHeight:100,scrollHeight:500,scrollTop:0};
   Object.defineProperties(el,{lastElementChild:{get:()=>el.children.at(-1)},firstElementChild:{get:()=>el.children[0]}});return el;
 }
 const $=id=>{if(!nodes.has(id))nodes.set(id,element(id));return nodes.get(id);};$('catalog').textContent=catalog;
 const window={};const document={getElementById:$,createElement:element,head:{append(el){
   assert.match(el.src,/^viewer\/[0-9a-f]{64}\.js$/);
   const key=el.src.slice(7), i=chunks.indexOf(key);
   setImmediate(()=>{window.chatshubArchiveChunk(key,[{sender:'联系人',category:'text',text:key===other?'其他群的内容':i===0?'最早分片里的关键词':'普通消息'},
    ...(i===26?[{sender:'联系人',category:'document',text:'归档附件.zip',asset:`${'d'.repeat(64)}.zip`},{sender:'联系人',category:'image',asset:`${'e'.repeat(64)}.wxgf`}]:[])]);el.onload();});
 }}};
 vm.runInNewContext(script,{document,window,AbortController,URLSearchParams,location:{hash:''},Option:function(text,value){return {text,value};},setTimeout,clearTimeout});
 async function waitFor(check){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('viewer timeout');}
 const text=node=>[node.textContent,...node.children.map(text)].join(' ');
 const links=node=>[...(node.tag==='a'?[node]:[]),...node.children.flatMap(links)];
 await waitFor(()=>$('status').textContent.includes('按日期定位'));
 assert.ok(links($('messages')).some(link=>link.download===''&&link.href===`media/${'d'.repeat(64)}.zip`));
 assert.ok(links($('messages')).some(link=>link.href===`media/${'e'.repeat(64)}.wxgf`&&link.textContent.includes('无法预览')));
 $('query').value='关键词';$('kind').value='all';$('searchForm').onsubmit({preventDefault(){}});
 await waitFor(()=>$('status').textContent.includes('全档匹配 1 条'));
 assert.match(text($('messages')),/最早分片里的关键词/);
 $('archiveConversation').value='1';$('archiveConversation').onchange();
 await waitFor(()=>text($('messages')).includes('其他群的内容'));
 assert.doesNotMatch(text($('messages')),/最早分片里的关键词/);
 assert.equal($('conversationQuery').hidden,false);
 assert.equal($('conversationCount').textContent,'共 2 个');
 $('conversationQuery').value='一';
 $('conversationQuery').oninput();
 assert.equal($('conversationCount').textContent,'1 / 2');
 assert.deepEqual($('archiveConversation').children.map(o=>[o.text,o.value]),[['另一个群','1']]);
 $('conversationQuery').value='不存在的会话';
 $('conversationQuery').oninput();
 assert.equal($('conversationCount').textContent,'0 / 2');
 assert.equal($('archiveConversation').children[0].disabled,true);
 $('conversationQuery').value='模';
 $('conversationQuery').onkeydown({key:'Enter',preventDefault(){}});
 await waitFor(()=>text($('messages')).includes('普通消息'));
});

test('publishes the first message batch while its media is still blocked',async t=>{
 const {store,root,ts,run}=await fixture(t);
 let beginMedia, releaseMedia;
 const entered=new Promise(resolve=>{beginMedia=resolve;});
 const gate=new Promise(resolve=>{releaseMedia=resolve;});
 const working=run(source(()=>[message('media',ts,'首批已经可以查阅','image')],async()=>{
   beginMedia();await gate;throw new Error('image_missing');
 }));
 try{
   await Promise.race([entered,working.then(()=>{throw new Error('归档提前结束');})]);
   const html=await fs.readFile(path.join(root,'index.html'),'utf8');
   const catalog=JSON.parse(html.match(/<script id="catalog" type="application\/json">(.*?)<\/script>/)[1]);
   const key=catalog.chats[0].days[0][1][0];
   assert.match(await fs.readFile(path.join(root,'viewer',key),'utf8'),/首批已经可以查阅/);
   assert.equal((await store.q('SELECT reason FROM messages;'))[0].reason,'附件等待处理');
 }finally{releaseMedia();}
 const task=await working;
 assert.equal(task.status,'partial');assert.equal(task.completedChats,1);
 assert.equal(task.children[0].added,1);assert.equal(task.children[0].attachmentFailed,1);
 assert.match((await store.q('SELECT reason FROM messages;'))[0].reason,/未找到图片/);
 assert.deepEqual(task.range.chats,[{id:'test',name:'示例会话'}]);
});

test('archives local participant avatars once, preserving them on subsequent runs',async t=>{
 const {store,root,ts,run}=await fixture(t);
 const rows=['one','two'].map(id=>({...message(id,ts,id),senderId:'example-member'}));
 const original=source(()=>rows);let requests=0;
 const adapter={open(...args){return {...original.open(...args),async avatarsFor(ids){
   requests++;assert.deepEqual(ids,['example-member']);return {'example-member':`data:image/png;base64,${png.toString('base64')}`};
 }};}};
 await run(adapter);await run(adapter);
 assert.equal(requests,1);assert.equal((await fs.readdir(path.join(root,'avatars'))).length,1);
 const records=await store.q("SELECT json_extract(payload,'$.avatarPath') avatar FROM messages;");
 assert.equal(records[0].avatar,records[1].avatar);assert.match(records[0].avatar,/^avatars\/a[0-9a-f]{64}\.png$/);
 const {parts}= (await store.q('SELECT parts FROM pieces;'))[0];
 assert.ok((await fs.readFile(path.join(root,'viewer',JSON.parse(parts)[0]),'utf8')).includes(records[0].avatar));
});

test('a missing primary and JS are automatically recovered from snapshots without needing the old upstream rows',async t=>{
 const {store,root,ts,run}=await fixture(t);
 await run(source(()=>[message('old',ts,'应保留的历史')]));
 await fs.unlink(store.file);
 for(const file of await fs.readdir(path.join(root,'viewer')))if(file.endsWith('.js'))await fs.unlink(path.join(root,'viewer',file));
 const repaired=await run(source(()=>[message('new',ts+1,'最新消息')]));
 assert.equal(repaired.recovery.kind,'snapshot');
 assert.equal(repaired.status,'done');
 assert.deepEqual((await store.q('SELECT id FROM messages ORDER BY ts;')).map(row=>row.id),['old','new']);
 assert.ok((await fs.readdir(path.join(root,'viewer'))).some(file=>file.endsWith('.js')));
});

test('a missing primary without any snapshot rebuilds only when the original source is available',async t=>{
 const {store,root,ts,run}=await fixture(t);
 await fs.unlink(store.file);
 await assert.rejects(run(null,{mode:'repair'}),/连接原账号/);
 await assert.rejects(fs.stat(store.file),{code:'ENOENT'});
 const rebuilt=await run(source(()=>[message('new',ts,'可读取')]));
 assert.equal(rebuilt.recovery.kind,'rebuild');
 assert.match(rebuilt.warning,/无法确认旧档案全部补回/);
 assert.equal((await store.q('SELECT count(*) n FROM messages;'))[0].n,1);
 await fs.unlink(path.join(root,'.chatshub-archive'));
 await fs.unlink(store.file);
 await assert.rejects(run(source(()=>[])));
 await assert.rejects(fs.stat(store.file),{code:'ENOENT'});
});

for(const provider of ['wechat','whatsapp'])test(`${provider}: deletion at the source is not propagated, and new messages still append`,async t=>{
 const {store,plan,ts,run}=await fixture(t);plan.provider=provider;
 const key=provider==='whatsapp'?'local:1':'wx-original';
 let upstream=[message(key,ts,'旧消息')];const s=source(()=>upstream);
 await run(s);upstream=[];await run(s);
 assert.equal((await store.q('SELECT count(*) n FROM messages;'))[0].n,1);
 // Desktop row primary keys may be reused after an upstream database rebuild.
 upstream=[message(provider==='whatsapp'?key:'wx-new',ts+1,'新消息')];
 await run(s);await run(s);
 const archived=await store.q("SELECT json_extract(payload,'$.text') text FROM messages ORDER BY ts;");
 assert.deepEqual(archived.map(row=>row.text),['旧消息','新消息']);
});

test('read-only archive validation reports damaged assets and absent viewer chunks without repairing them',async t=>{
 const {root,plan,store,ts,run}=await fixture(t);
 await run(source(()=>[message('proof',ts-10,'附证图片','image')]));
 const [row]=await store.q('SELECT asset FROM messages;');
 const [piece]=await store.q('SELECT parts FROM pieces;');
 const asset=path.join(root,...row.asset.split('/')),chunk=path.join(root,'viewer',JSON.parse(piece.parts)[0]);
 await fs.writeFile(asset,'damaged content');await fs.unlink(chunk);
 const handlers=new Map(),sender={mainFrame:{}},event={sender,senderFrame:sender.mainFrame};
 const home=path.join(root,'test-settings');await fs.mkdir(home);
 await fs.writeFile(path.join(home,'automatic-archives.json'),JSON.stringify({version:1,tasks:[],plans:[{...plan,provider:'wechat',account:'fixture',publishedAt:Date.now(),enabled:false}]}));
 const {registerBackup}=require('../src/backup/service');
 let uri;
 const service=registerBackup({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},window:()=>({webContents:sender}),home,sourceFor:()=>null,foregroundBusy:()=>false,
   shell:{openExternal:async value=>{uri=value;}}});t.after(()=>service.stop());
 const call=(name,input)=>handlers.get(`bridge:backup-${name}`)(event,input);
 const result=await call('verify',plan.id);assert.equal(result.ok,true);assert.equal(result.invalid,1);assert.equal(result.chunksMissing,1);assert.equal(result.newest,ts-10);
 assert.equal(await fs.readFile(asset,'utf8'),'damaged content');await assert.rejects(fs.stat(chunk),{code:'ENOENT'});
 const sources=await service.searchIndexSources();assert.equal(sources.length,1);assert.equal((await sources[0].list())[0].id,'test');
 assert.equal((await sources[0].read('test',{})).rows[0].id,'proof');
 assert.equal((await call('open',{id:plan.id,chat:'test',messageId:'proof'})).ok,true);
 assert.equal(new URLSearchParams(new URL(uri).hash.slice(1)).get('message'),'proof');
});

test('viewer conversation picker supports multi-term and subsequence fuzzy search',async()=>{
 const {entry}=require('../src/backup/viewer'), vm=require('node:vm');
 const chats=['项目研发一组','财务报销群','Zhang San VIP','产品与研发沟通'].map((name,i)=>({
  id:`chat-${i}`,
  name,
  days:[['2026-12-01',[`${String(i).padStart(64,'0')}.js`]]],
 }));
 const html=entry({title:'模糊搜索测试',chats});
 const [catalog,script]=[...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
 const nodes=new Map();
 function element(tag,text=''){
  const el={tag,tagName:tag.toUpperCase(),textContent:text,value:'',children:[],dataset:{},setAttribute(){},removeAttribute(){},addEventListener(){},remove(){},append(...items){this.children.push(...items);},prepend(...items){this.children.unshift(...items);},replaceChildren(...items){this.children=items;},add(item){this.append(item);},querySelector(){return null;},scrollIntoView(){},clientHeight:100,scrollHeight:500,scrollTop:0};
  Object.defineProperties(el,{lastElementChild:{get:()=>el.children.at(-1)},firstElementChild:{get:()=>el.children[0]}});
  return el;
 }
 const $=id=>{if(!nodes.has(id))nodes.set(id,element(id));return nodes.get(id);};
 $('catalog').textContent=catalog;
 const window={};
 const document={getElementById:$,createElement:element,head:{append(el){
  const key=el.src.slice(7);
  const idx=Number(key.slice(0,64));
  setImmediate(()=>{window.chatshubArchiveChunk(key,[{sender:'成员',category:'text',text:`群消息-${idx}`}]);el.onload();});
 }}};
 vm.runInNewContext(script,{document,window,AbortController,URLSearchParams,location:{hash:''},Option:function(text,value){return {text,value};},setTimeout,clearTimeout});
 async function waitFor(check){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('viewer timeout');}
 const text=node=>[node.textContent,...node.children.map(text)].join(' ');
 await waitFor(()=>$('status').textContent.includes('按日期定位'));
 $('conversationQuery').value='研发';
 $('conversationQuery').oninput();
 assert.equal($('conversationCount').textContent,'2 / 4');
 assert.deepEqual($('archiveConversation').children.map(o=>o.text),['项目研发一组','产品与研发沟通']);
 $('conversationQuery').value='zsv';
 $('conversationQuery').oninput();
 assert.deepEqual($('archiveConversation').children.map(o=>o.text),['Zhang San VIP']);
 $('conversationQuery').value='项一';
 $('conversationQuery').onkeydown({key:'Enter',preventDefault(){}});
 await waitFor(()=>text($('messages')).includes('群消息-0'));
});

test('auto-archive backs up stickers, voice, and documents from WeChat source backup mode and retries prior unsupported failures',async t=>{
 const {store,root,ts,run}=await fixture(t);
 const {createHash}=require('node:crypto');
 const {locateWechatDocument}=require('../src/wechat/wechat-document');
 const {createWechatStickerService}=require('../src/wechat/wechat-sticker');
 const {assetPattern}=require('../src/backup/store');
 const date=new Date(ts*1000), month=`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
 const wx=path.join(root,'wx-account');
 const docDir=path.join(wx,'msg','file',month);
 await fs.mkdir(docDir,{recursive:true});
 const docBytes=Buffer.from('%PDF-1.4\nfixture');
 await fs.writeFile(path.join(docDir,'方案.pdf'),docBytes);
 const stickerMd5='f'.repeat(32);
 const stickerDir=path.join(wx,'cache',month,'Emoticon',stickerMd5.slice(0,2));
 await fs.mkdir(stickerDir,{recursive:true});
 await fs.writeFile(path.join(stickerDir,stickerMd5),png);
 const stickers=createWechatStickerService(path.join(root,'sticker-cache'));

 const stickerRow={id:'s1',timestamp:ts,senderName:'测试',type:'sticker',hasMedia:true,exportAsset:{md5:stickerMd5},body:'[表情]'};
 const docRow={id:'d1',timestamp:ts,senderName:'测试',type:'document',attachment:{name:'方案.pdf'},exportAsset:{title:'方案.pdf',size:docBytes.length,digest:createHash('md5').update(docBytes).digest('hex'),timestamp:ts,chatId:'test'},body:'方案.pdf'};

 const first=await run(source(()=>[stickerRow],async()=>{throw new Error('media_unsupported');}));
 assert.equal(first.children[0].attachmentFailed,1);
 await store.write("DELETE FROM meta WHERE key='original-downloads-v4'; UPDATE messages SET retry=2147483600 WHERE id='s1';");

 const resolved=await run(source(()=>[stickerRow,docRow],async row=>{
  if(row.type==='sticker')return {dataUrl:await stickers.resolve(wx,row.exportAsset)};
  if(row.category==='document')return locateWechatDocument(wx,row.exportAsset);
  throw new Error('media_unsupported');
 }));
 assert.equal(resolved.children[0].attachmentFailed,0);
 const saved=await store.q('SELECT id,asset,reason FROM messages ORDER BY id;');
 assert.equal(saved.length,2);
 for(const row of saved){assert.equal(row.reason,null);assert.match(row.asset,assetPattern);}
 assert.match(saved.find(r=>r.id==='d1').asset,/^files\/[a-f0-9]{64}\.pdf$/);
 assert.match(saved.find(r=>r.id==='s1').asset,/^media\/[a-f0-9]{64}\.png$/);
});

test('auto-archive backs up audio and documents alongside image and video, retries source_busy audio, and viewer preserves document names and opus audio',async t=>{
 const {store,root,ts,run}=await fixture(t);
 const {encode}=require('../vendor/silk-wasm');
 const {decodeVoiceInWorker}=require('../src/wechat/wechat-voice');
 const {assetPattern}=require('../src/backup/store');
 const {describeMediaReason}=require('../src/archive/conversation-archive');
 const {entry}=require('../src/backup/viewer'), vm=require('node:vm');
 const pcm=Buffer.alloc(24000*2/5);
 for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.round(3000*Math.sin(2*Math.PI*i*440/24000)),i*2);
 const {data:silkBytes}=await encode(pcm,24000);
 const mp4=Buffer.from('00000018667479706d70343200000000','hex');
 const pdf=Buffer.from('%PDF-1.4\narchive-doc');

 const rows=[
  {id:'img1',timestamp:ts,senderName:'测试',type:'image',hasMedia:true,exportAsset:{id:'i1'},body:''},
  {id:'vid1',timestamp:ts,senderName:'测试',type:'video',hasMedia:true,exportAsset:{id:'v1'},body:''},
  {id:'aud1',timestamp:ts,senderName:'测试',type:'audio',hasMedia:true,exportAsset:{chatId:'test',timestamp:ts,server:'1001',local:1},body:''},
  {id:'aud2',timestamp:ts,senderName:'测试',type:'audio',hasMedia:true,exportAsset:{chatId:'test',timestamp:ts,server:'1002',local:2},body:''},
  {id:'doc1',timestamp:ts,senderName:'测试',type:'document',hasMedia:true,attachment:{name:'方案报价.pdf'},exportAsset:{title:'方案报价.pdf',size:pdf.length},body:'方案报价.pdf'},
 ];

 let busy=false;
 const initial=await run(source(()=>rows,async row=>{
  if(row.category==='image')return {bytes:png,ext:'png',mime:'image/png'};
  if(row.category==='video')return {bytes:mp4,ext:'mp4',mime:'video/mp4'};
  if(row.category==='document')return {bytes:pdf,ext:'pdf',mime:'application/pdf',downloadOnly:true};
  if(row.category==='audio'){
   if(busy)throw new Error('source_busy');
   busy=true;
   try{const decoded=await decodeVoiceInWorker(Buffer.from(silkBytes));return {bytes:decoded.wav,ext:'wav',mime:'audio/wav'};}
   finally{busy=false;}
  }
  throw new Error('media_unsupported');
 }));
 assert.equal(initial.children[0].attachmentFailed,1);
 await store.write(`DELETE FROM meta WHERE key='original-downloads-v5'; UPDATE messages SET retry=2147483600 WHERE id='aud2' AND reason=${JSON.stringify(describeMediaReason('source_busy')).replace(/'/g,"''")};`);

 let workerBusy=false;
 const retryRun=await run(source(()=>rows,async row=>{
  if(row.category==='audio'){
   if(workerBusy)throw new Error('source_busy');
   workerBusy=true;
   try{await new Promise(r=>setTimeout(r,15));const decoded=await decodeVoiceInWorker(Buffer.from(silkBytes));return {bytes:decoded.wav,ext:'wav',mime:'audio/wav'};}
   finally{workerBusy=false;}
  }
  throw new Error('unexpected_retry');
 }));
 assert.equal(retryRun.children[0].attachmentFailed,0);
 const saved=await store.q('SELECT id,asset,reason FROM messages ORDER BY id;');
 assert.equal(saved.length,5);
 for(const row of saved){assert.equal(row.reason,null);assert.match(row.asset,assetPattern);}
 assert.match(saved.find(r=>r.id==='img1').asset,/^media\/[a-f0-9]{64}\.png$/);
 assert.match(saved.find(r=>r.id==='vid1').asset,/^media\/[a-f0-9]{64}\.mp4$/);
 assert.match(saved.find(r=>r.id==='doc1').asset,/^files\/[a-f0-9]{64}\.pdf$/);
 assert.match(saved.find(r=>r.id==='aud1').asset,/^voices\/[a-f0-9]{64}\.wav$/);
 assert.match(saved.find(r=>r.id==='aud2').asset,/^voices\/[a-f0-9]{64}\.wav$/);

 const html=entry({title:'多类型校验',chats:[{name:'示例',days:[['2026-12-16',[`${'b'.repeat(64)}.js`]]]}]});
 const [catalog,script]=[...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
 const nodes=new Map();
 function element(tag,text=''){
  const el={tag,tagName:tag.toUpperCase(),textContent:text,value:'',children:[],dataset:{},setAttribute(){},removeAttribute(){},addEventListener(){},remove(){},append(...items){this.children.push(...items);},prepend(...items){this.children.unshift(...items);},replaceChildren(...items){this.children=items;},add(item){this.append(item);},querySelector(){return null;},scrollIntoView(){},clientHeight:100,scrollHeight:500,scrollTop:0};
  Object.defineProperties(el,{lastElementChild:{get:()=>el.children.at(-1)},firstElementChild:{get:()=>el.children[0]}});
  return el;
 }
 const $=id=>{if(!nodes.has(id))nodes.set(id,element(id));return nodes.get(id);};
 $('catalog').textContent=catalog;
 const window={};
 const document={getElementById:$,createElement:element,head:{append(el){
  const key=el.src.slice(7);
  setImmediate(()=>{window.chatshubArchiveChunk(key,[
   {sender:'联系人',category:'document',text:'方案报价.pdf',attachment:{name:'方案报价.pdf'},asset:`files/${'c'.repeat(64)}.pdf`},
   {sender:'联系人',category:'audio',text:'',asset:`voices/${'d'.repeat(64)}.opus`},
   {sender:'联系人',category:'document',text:'旧格式文档.pdf',attachment:{name:'旧格式文档.pdf'},asset:`${'e'.repeat(64)}.pdf`},
  ]);el.onload();});
 }}};
 vm.runInNewContext(script,{document,window,AbortController,URLSearchParams,location:{hash:''},Option:function(text,value){return {text,value};},setTimeout,clearTimeout});
 async function waitFor(check){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('viewer timeout');}
 const findAll=(node,pred)=>[...(pred(node)?[node]:[]),...node.children.flatMap(c=>findAll(c,pred))];
 await waitFor(()=>$('status').textContent.includes('按日期定位'));
 const docLinks=findAll($('messages'),n=>n.tag==='a');
 assert.equal(docLinks[0].download,'方案报价.pdf');
 assert.equal(docLinks[0].href,`files/${'c'.repeat(64)}.pdf`);
 assert.equal(docLinks[1].download,'旧格式文档.pdf');
 assert.equal(docLinks[1].href,`media/${'e'.repeat(64)}.pdf`);
 const audioEl=findAll($('messages'),n=>n.tag==='audio')[0];
 assert.equal(audioEl.src,`voices/${'d'.repeat(64)}.opus`);
});

test('legacy flat media archives verify before migration, migrate documents/audio to files/voices, and keep incremental sync intact',async t=>{
 const {store,plan,root,ts,run}=await fixture(t);
 const {createHash}=require('node:crypto');
 const {registerBackup}=require('../src/backup/service');
 const {assetRelativePath}=require('../src/backup/store');
 const sha=buf=>createHash('sha256').update(buf).digest('hex');
 const docBytes=Buffer.from('%PDF-1.4\nlegacy-doc');
 const wavHeader=Buffer.alloc(44);wavHeader.write('RIFF',0);wavHeader.writeUInt32LE(36,4);wavHeader.write('WAVEfmt ',8);wavHeader.writeUInt32LE(16,16);wavHeader.writeUInt16LE(1,20);wavHeader.writeUInt16LE(1,22);wavHeader.writeUInt32LE(24000,24);wavHeader.writeUInt32LE(48000,28);wavHeader.writeUInt16LE(2,32);wavHeader.writeUInt16LE(16,34);wavHeader.write('data',36);
 const imgHash=sha(png), docHash=sha(docBytes), wavHash=sha(wavHeader);
 const imgAsset=`${imgHash}.png`, docAsset=`${docHash}.pdf`, wavAsset=`${wavHash}.wav`;
 await Promise.all([
  fs.writeFile(path.join(root,'media',imgAsset),png),
  fs.writeFile(path.join(root,'media',docAsset),docBytes),
  fs.writeFile(path.join(root,'media',wavAsset),wavHeader),
 ]);
 const rows=[
  {id:'legacy-img',ts:ts-30,day:'2026-12-01',category:'image',type:'image',asset:imgAsset,text:''},
  {id:'legacy-doc',ts:ts-20,day:'2026-12-01',category:'document',type:'document',asset:docAsset,text:'旧文档.pdf',attachment:{name:'旧文档.pdf'}},
  {id:'legacy-aud',ts:ts-10,day:'2026-12-01',category:'audio',type:'audio',asset:wavAsset,text:''},
 ];
 const sqlInsert=rows.map(r=>{
  const payload=JSON.stringify({sourceMessageId:r.id,timestamp:r.ts,time:new Date(r.ts*1000).toISOString(),sender:'测试',fromMe:false,type:r.type,category:r.category,text:r.text,...(r.attachment?{attachment:r.attachment}:{})});
  const q=v=>`'${String(v).replace(/'/g,"''")}'`;
  return `INSERT INTO messages VALUES('test',${q(r.id)},${r.ts},${q(r.day)},${q(sha(payload))},${q(payload)},${q(r.asset)},NULL,NULL,0); INSERT OR IGNORE INTO dirty VALUES('test',${q(r.day)});`;
 }).join('\n');
 await store.write(`INSERT INTO chats(id,name,covered,first,last,note) VALUES('test','示例会话',${ts-5},${ts-30},${ts-10},'');\n${sqlInsert}\nINSERT OR REPLACE INTO meta VALUES('pending','1');`);
 await publish(store,plan.name,{timezone:plan.zone});

 const handlers=new Map(), sender={mainFrame:{}}, event={sender,senderFrame:sender.mainFrame};
 const home=path.join(root,'settings');await fs.mkdir(home);
 await fs.writeFile(path.join(home,'automatic-archives.json'),JSON.stringify({version:1,tasks:[],plans:[{...plan,provider:'wechat',account:'fixture',publishedAt:Date.now(),enabled:false}]}));
 const svc=registerBackup({ipcMain:{handle:(n,fn)=>handlers.set(n,fn)},window:()=>({webContents:sender}),home,sourceFor:()=>null,foregroundBusy:()=>false});
 t.after(()=>svc.stop());
 const verifyRes=await handlers.get('bridge:backup-verify')(event,plan.id);
 assert.equal(verifyRes.ok,true);assert.equal(verifyRes.assets,3);assert.equal(verifyRes.missing,0);assert.equal(verifyRes.invalid,0);

 const newDoc=Buffer.from('%PDF-1.4\nnew-doc'), newDocHash=sha(newDoc);
 const upstream=[
  {id:'legacy-img',timestamp:ts-30,senderName:'测试',type:'image',hasMedia:true,body:''},
  {id:'legacy-doc',timestamp:ts-20,senderName:'测试',type:'document',hasMedia:true,attachment:{name:'旧文档.pdf'},body:'旧文档.pdf'},
  {id:'legacy-aud',timestamp:ts-10,senderName:'测试',type:'audio',hasMedia:true,body:''},
  {id:'new-doc',timestamp:ts,senderName:'测试',type:'document',hasMedia:true,attachment:{name:'新文档.pdf'},body:'新文档.pdf'},
 ];
 let mediaReads=0;
 const syncRes=await run(source(()=>upstream,async row=>{
  mediaReads++;
  assert.equal(row.id,'new-doc');
  return {bytes:newDoc,ext:'pdf',mime:'application/pdf',downloadOnly:true};
 }));
 assert.equal(syncRes.status,'done');assert.equal(mediaReads,1);
 const migrated=await store.q('SELECT id,asset FROM messages ORDER BY ts;');
 assert.deepEqual(migrated.map(r=>[r.id,r.asset]),[
  ['legacy-img',imgAsset],
  ['legacy-doc',`files/${docAsset}`],
  ['legacy-aud',`voices/${wavAsset}`],
  ['new-doc',`files/${newDocHash}.pdf`],
 ]);
 assert.equal(assetRelativePath(imgAsset),`media/${imgAsset}`);
 assert.deepEqual(await fs.readdir(path.join(root,'media')),[imgAsset]);
 assert.deepEqual((await fs.readdir(path.join(root,'files'))).sort(),[docAsset,`${newDocHash}.pdf`].sort());
 assert.deepEqual(await fs.readdir(path.join(root,'voices')),[wavAsset]);
 const verifyAfter=await handlers.get('bridge:backup-verify')(event,plan.id);
 assert.equal(verifyAfter.ok,true);assert.equal(verifyAfter.assets,4);assert.equal(verifyAfter.missing,0);assert.equal(verifyAfter.invalid,0);
});
