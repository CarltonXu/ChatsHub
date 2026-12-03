'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {locateWechatDocument,locateWechatDocumentForView,canOpenWechatDocument}=require('../src/wechat/wechat-document');
const {writeAsset}=require('../src/archive/conversation-archive');
const {registerWechat}=require('../src/wechat/wechat-ipc');
const {createWechatSource}=require('../src/wechat/wechat-source');
const timestamp=new Date(2026,10,15).getTime()/1000;
const title='附件 [简报].pdf';
const md5=b=>createHash('md5').update(b).digest('hex');
async function fixture(t){
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-document-')));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const account=path.join(tmp,'account');const dir=path.join(account,'msg','file','2026-11');await fs.mkdir(dir,{recursive:true});
  return {tmp,account,dir,put:async(name,bytes)=>{const file=path.join(dir,name);await fs.writeFile(file,bytes);return file;}};
}
test('file lookup verifies the message hash, detects ambiguity, and rejects linked paths',async(t)=>{
  const {tmp,account,dir,put}=await fixture(t);
  await put(title,'other');const actual=await put('附件 [简报] (2).pdf','right');
  const loc={title,size:5,timestamp};
  assert.equal(await locateWechatDocumentForView(account,{...loc,digest:md5('right')}),actual);
  await assert.rejects(locateWechatDocumentForView(account,loc),{message:'document_ambiguous'});
  await assert.rejects(locateWechatDocumentForView(account,{...loc,digest:md5('wrong')}),{message:'document_mismatch'});
  await assert.rejects(locateWechatDocumentForView(account,{...loc,title:'../report.pdf'}),{message:'document_reference_missing'});
  const outside=path.join(tmp,'outside.pdf');await fs.writeFile(outside,'private');await fs.symlink(outside,path.join(dir,'linked.pdf'));
  await assert.rejects(locateWechatDocumentForView(account,{...loc,title:'linked.pdf',size:7}),{message:'document_missing'});
  await assert.rejects(locateWechatDocumentForView(account,{...loc,title:'gone.pdf'}),{message:'document_missing'});
  await assert.rejects(locateWechatDocumentForView(account,loc,{current:()=>false}),{message:'source_changed'});
  assert.equal(canOpenWechatDocument('file.xlsx'),true);assert.equal(canOpenWechatDocument('file.pdf.command'),false);
});

test('download-only exports preserve unsupported originals, find verified copies outside the message month and reject replacements',async(t)=>{
  const {tmp,account,put}=await fixture(t);
  const oct=path.join(account,'msg','file','2026-10');await fs.mkdir(oct);
  const original=path.join(oct,'旧表 (2).xls');await fs.writeFile(original,'office-bytes');
  await put('旧表.xls','other--bytes');
  const media=path.join(tmp,'files');await fs.mkdir(media);
  const signal=new AbortController().signal;
  const old=await locateWechatDocument(account,{title:'旧表.xls',size:12,digest:md5('office-bytes'),timestamp});
  assert.equal(old.file,original);assert.equal(old.downloadOnly,true);
  assert.equal((await writeAsset(tmp,'m00001',old,1024,signal,'files')).path,'files/m00001.xls');
  assert.equal(await fs.readFile(path.join(media,'m00001.xls'),'utf8'),'office-bytes');
  const unsafe='<html><script>throw "not a page";</script></html>';
  await put('offline.html',unsafe);
  const raw=await locateWechatDocument(account,{title:'offline.html',size:Buffer.byteLength(unsafe),timestamp});
  assert.equal(raw.ext,'bin');
  await writeAsset(tmp,'m00002',raw,1024,signal,'files');
  assert.equal(await fs.readFile(path.join(media,'m00002.bin'),'utf8'),unsafe);
  await fs.writeFile(raw.file,`${unsafe}!`);
  await assert.rejects(writeAsset(tmp,'m00003',raw,1024,signal,'files'),{code:'document_changed'});
  assert.equal(await fs.stat(path.join(media,'m00003.bin')).catch(()=>null),null);
});

test('source reads structured local file references without reading unrelated messages as attachments',async(t)=>{
  const {tmp,account}=await fixture(t),db=path.join(account,'db_storage','session','session.db');
  await fs.mkdir(path.dirname(db),{recursive:true});await fs.writeFile(db,'fixture');
  const seen=[];
  const source=await createWechatSource({directory:account,key:'9'.repeat(64),resources:tmp,direct:true,
    reader:async(_r,_db,_key,action,id,limit,offset,_account,bounds)=>{
      if(action==='sessions')return [{username:'room@chatroom',nickname:'项目群'}];
      assert.equal(action,'messages-range');assert.equal(id,'room@chatroom');
      assert.equal(bounds,`${timestamp-1}:${timestamp+1}`);
      return [
        {create_time:timestamp,local_type:'25769803825',message_content:`wxid_member:\n<appmsg><title>${title}</title><type>6</type><appattach><totallen>5</totallen><filemd5>${md5('right')}</filemd5></appattach></appmsg>`},
        {create_time:timestamp,local_type:1,message_content:title},
      ];
    }});
  t.after(()=>source.stop());
  assert.equal(await source.storageMediaReferences({from:timestamp-1,until:timestamp+2,signal:new AbortController().signal,kinds:new Set(['document']),visit:r=>seen.push(r)}),true);
  assert.match(seen[0].message,/^[a-f0-9]{32}$/);
  assert.deepEqual(seen.map(({message,...ref})=>ref),[{kind:'document',title,size:5,digest:md5('right'),timestamp,chat:'room@chatroom',name:'项目群'}]);
});

test('attachment history uses a worker reader page and resolves the sender and message identity',async(t)=>{
  const {tmp,account}=await fixture(t),db=path.join(account,'db_storage','session','session.db');
  await fs.mkdir(path.dirname(db),{recursive:true});await fs.writeFile(db,'fixture');
  const chat='room@chatroom';
  const source=await createWechatSource({directory:account,key:'9'.repeat(64),resources:tmp,direct:true,
    reader:async(_r,_db,_key,action,id,limit,offset,_account,bounds)=>{
      if(action==='sessions')return [{username:chat,nickname:'项目群'}];
      if(action==='group-names')return {wxid_member:'群内昵称'};
      if(action==='names')return {};
      assert.equal(action,'messages-range');assert.equal(id,chat);
      assert.deepEqual([limit,offset,bounds],[65,0,`${timestamp-1}:${timestamp+1}`]);
      return [{local_id:4,create_time:timestamp,local_type:49,message_content:`wxid_member:\n<appmsg><title>${title}</title><type>6</type><appattach><totallen>5</totallen></appattach></appmsg>`}];
    }});
  t.after(()=>source.stop());
  const history=await source.openStorageHistory(new AbortController().signal);
  try{
    const [room]=await history.catalog(), reply=await history.page(room,timestamp-1,timestamp+1,0);
    assert.equal(reply.next,null);assert.equal(reply.scanned,1);
    const [hit]=reply.documents;
    assert.deepEqual([hit.title,hit.chat,hit.chatName,hit.senderId,hit.sender,hit.timestamp,hit.digest],[title,chat,'项目群','wxid_member','群内昵称',timestamp,'']);
    assert.match(hit.id,/^[a-f0-9]{32}$/);
  }finally{await history.close();}
});

test('renderer can open only the verified attachment or reveal it; stale frames and sources cannot dispatch',async(t)=>{
  const {tmp,account,put}=await fixture(t), db=path.join(account,'db_storage','session','session.db');
  await fs.mkdir(path.dirname(db),{recursive:true});await fs.writeFile(db,'test database');
  await fs.writeFile(path.join(tmp,'wechat-reader'),'fixture',{mode:0o700});
  const pdf=await put(title,'right'), archive=await put('bundle.zip','pack');
  const key='9'.repeat(64), handlers=new Map(), operations=[];
  const msg=(id,name,body)=>({local_id:id,create_time:timestamp+id,local_type:49,message_content:`<appmsg><title>${name}</title><type>6</type><appattach><totallen>${body.length}</totallen><filemd5>${md5(body)}</filemd5></appattach></appmsg>`});
  const frame={},webContents={mainFrame:frame}, event={sender:webContents,senderFrame:frame};
  const app=registerWechat({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},window:()=>({webContents}),dialog:{},resources:tmp,
    credentials:{saved:()=>true,available:()=>true,read:()=>({directory:account,key})},
    shell:{async openPath(file){operations.push(['open',file]);return '';},showItemInFolder(file){operations.push(['reveal',file]);},async openExternal(url){operations.push(['external',url]);}},
    openSource:opts=>createWechatSource({...opts,reader:async(_r,_db,_key,action)=>{
      if(action==='sessions')return [{username:'room',nickname:'Room'}];
      if(action==='messages')return [msg(1,title,'right'),msg(2,'bundle.zip','pack')];
      return {};
    }})});
  t.after(()=>app.stop());await app.restore();const connectionId=app.status().connectionId;
  const messages=await handlers.get('bridge:wx-messages')(event,'room',0,connectionId);
  const [first,second]=messages.messages;assert.deepEqual(first.attachment,{name:title,size:5,openable:true});
  assert.equal(second.attachment.openable,false);
  const view=(input,e=event)=>handlers.get('bridge:wx-document')(e,{id:first.id,chatId:'room',connectionId,...input});
  assert.equal((await view({action:'open',file:'/other/doc.pdf'})).ok,true);
  assert.equal((await view({action:'reveal',id:second.id})).ok,true);
  assert.equal((await view({action:'open',id:second.id})).code,'document_open_unsupported');
  assert.equal((await view({action:'open',chatId:'unrelated'})).code,'document_reference_missing');
  assert.equal((await view({action:'open',connectionId:'old'})).code,'source_changed');
  assert.equal((await view({action:'open'},{...event,senderFrame:{}})).ok,false);
  const open=(url,e=event,id=connectionId)=>handlers.get('bridge:wx-open-link')(e,{connectionId:id,url});
  assert.equal((await open('https://mp.weixin.qq.com/s/demo')).ok,true);
  for(const url of ['javascript:alert(1)','weixin://dl/business','file:///tmp/private','https://username@mp.weixin.qq.com/s'])assert.equal((await open(url)).ok,false);
  assert.equal((await open('https://mp.weixin.qq.com/s/demo',{...event,senderFrame:{}})).ok,false);
  assert.equal((await open('https://mp.weixin.qq.com/s/demo',event,'old')).code,'source_changed');
  assert.deepEqual(operations,[['open',pdf],['reveal',archive],['external','https://mp.weixin.qq.com/s/demo']]);
});
