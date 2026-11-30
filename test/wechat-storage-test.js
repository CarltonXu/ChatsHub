'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {createStorageService}=require('../src/storage/service');
const {identity,classify}=require('../src/storage/files');
const {decodeImage}=require('../src/wechat/wechat-image');
const storeIndex=require('../src/storage/index');
const {Worker}=require('node:worker_threads');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=','base64');
const chat='fixture@chatroom';
const digest=createHash('md5').update(chat).digest('hex');
const image=`cache/2024-01/Message/${digest}/Bubble/thumb.png`;
const original=`msg/attach/${digest}/2024-01/Img/original.dat`;
const one='msg/file/2024-01/合同.txt', two='msg/file/2024-01/报价.txt';
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function fixture(t){
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-storage-')));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'account'), home=path.join(tmp,'app'), save=path.join(tmp,'backup');
  await fs.mkdir(home);await fs.mkdir(save);
  const put=async(rel,data)=>{const f=path.join(root,rel);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,data);return f;};
  await put(image,png);await put(original,png);
  await put(one,'same bytes');await put(two,'same bytes');
  await put('msg/file/2024-01/database.sqlite','private');await put('msg/other/2024-01/unlisted.txt','private');
  await put('db_storage/session/session.db','private');
  const hard=path.join(root,'msg/file/2024-01/shared.txt');await fs.link(path.join(root,one),hard);
  await fs.symlink(save,path.join(root,'msg/file/2024-02'));
  let signed='first',answer=1,failTrash=false,rejectRestore=false,whenStage,whenConfirm;
  const events=[],trashed=[],prompts=[],nativeActions=[];
  const opened=[],adviceCalls=[];
  const service={mediaAccount:()=>root,conversations:async()=>({chats:[{id:chat,name:'项目群'}]}),decodeStorageImage:decodeImage,
    matchStorageAsset:async()=>({id:'proof-1',chatName:'项目群',messages:[{id:'proof-1',body:'fixture'}]})};
  service.storageMediaReferences=async({visit,kinds})=>{
    if(kinds.has('image'))for(const [i,rel] of [image,original].entries()){
      await visit({kind:'image',chat,name:'项目群',ids:[String(i).repeat(32)],timestamp:1705450000,message:`image-${i}`},async()=>path.join(root,rel));
    }
    return true;
  };
  const api=createStorageService({home,connection:()=>({service,readyAt:signed}),dialog:{showOpenDialog:async()=>({filePaths:[save]}),showMessageBox:async(_window,options)=>{prompts.push(options);whenConfirm?.();return {response:answer};}},
    window:()=>null,validateImage:()=>true,notify:e=>events.push(e),videos:{grant:()=> 'safe-media-token'},
    thumbnailImage:()=>png,nativeThumbnail:async()=>png,imageFingerprint:()=>3n,intelligence:{config:()=>({images:'hash'}),makeTemp:async fn=>{
      const scratch=await fs.mkdtemp(path.join(tmp,'vision-'));try{return await fn(scratch);}finally{await fs.rm(scratch,{recursive:true,force:true});}
    },invoke:async(kind)=>kind==='ocr'?'测试合同 OCR':'0\n',
    authorizeAdvice:async()=>({model:{name:'测试模型'},local:true}),
    analyzeAdvice:async(_target,items)=>{adviceCalls.push(items);return new Map(items.map(r=>[r.ref,{decision:'keep',category:'工作资料',reason:'建议人工确认。'}]));}},
    shell:{openPath:async(f)=>{opened.push(f);return '';},trashItem:async(f)=>{
      const refusal=typeof failTrash==='function'?failTrash(f):failTrash;
      if(refusal)throw refusal instanceof Error?refusal:new Error('trash_failed');
      await fs.rename(f,path.join(tmp,`trashed-${trashed.length}`));trashed.push(path.basename(f));
    }},
    native:async(action,root,rel,temp,cap,mark)=>{
      nativeActions.push(action);
      assert.ok(['stage','restore'].includes(action),'live cleanup must not ask for process state');
      if(action==='restore'&&rejectRestore)return 'destination_exists';
      const f=path.join(root,rel),out=path.join(temp,path.basename(rel));
      if(action==='stage'){
        if(identity(await fs.lstat(f,{bigint:true}))!==mark)return 'file_changed';
        await fs.rename(f,out);await whenStage?.(out,f);
      }else{
        const nodes=await fs.lstat(out,{bigint:true});
        if(identity(nodes).split(':').slice(0,2).join(':')!==mark.split(':').slice(0,2).join(':'))return 'file_changed';
        if(await fs.lstat(f).catch(()=>null))return 'destination_exists';
        await fs.rename(out,f);
      }
      return 'ok';
    }});
  const call=(action,args={})=>api.call(action,{...args,connectionId:signed});
  const wait=async(cb)=>{for(let i=0;i<250;i++){const r=cb();if(r)return r;await sleep(20);}assert.fail(JSON.stringify(events));};
  const scan=async()=>{events.length=0;assert.equal((await call('start')).ok,true);const final=await wait(()=>events.find(e=>['done','error','canceled'].includes(e.phase)));assert.equal(final.phase,'done',JSON.stringify(final));};
  return {tmp,root,home,save,put,call,wait,scan,events,trashed,opened,adviceCalls,prompts,nativeActions,api,service,
    answer:(v)=>answer=v,failTrash:(v)=>failTrash=v,rejectRestore:(v)=>rejectRestore=v,flip:()=>{signed='second';api.revoke();},onStage:(fn)=>whenStage=fn,onConfirm:(fn)=>whenConfirm=fn};
}
test('scan joins files to database resources without trusting same name, folder, or a single chat for shared media',async(t)=>{
  const f=await fixture(t), timestamp=new Date(2024,0,16).getTime()/1000;
  const md5=value=>createHash('md5').update(value).digest('hex');
  await f.put('msg/file/2024-01/说明 (1).pdf','verified');
  await f.put('msg/file/2024-01/同名.pdf','shared bytes');
  await f.put('msg/file/2024-01/错误.pdf','actual');
  await f.put('msg/file/2024-01/清单.txt','notes');
  await f.put('msg/file/2024-01/无证据.txt','sample');
  const photo='c'.repeat(32), onlyFolder='d'.repeat(32), video='e'.repeat(32);
  await f.put(`msg/attach/${digest}/2024-01/Img/${photo}_h.dat`,png);
  await f.put(`msg/attach/${digest}/2024-01/Img/${onlyFolder}_h.dat`,png);
  await f.put(`msg/video/2024-01/${video}_raw.mp4`,Buffer.from('1234ftypisom01234567'));
  f.service.storageMediaReferences=async({from,until,visit,kinds})=>{
    assert.ok(timestamp>=from&&timestamp<until);
    assert.deepEqual([...kinds].sort(),['document','image','video']);
    for(const ref of [
      {title:'说明.pdf',size:8,digest:md5('verified')},
      {title:'同名.pdf',size:12,digest:md5('shared bytes')},
      {title:'同名.pdf',size:12,digest:md5('shared bytes'),chat:'other@chatroom',name:'另一个群'},
      {title:'错误.pdf',size:6,digest:md5('wrong!')},
      {title:'清单.txt',size:5},
      {title:'无证据.txt'},
    ])await visit({kind:'document',chat,name:'项目群',timestamp,message:`proof-${ref.title}`,...ref});
    await visit({kind:'image',chat,name:'项目群',timestamp,message:'image-proof',ids:[photo]});
    await visit({kind:'video',chat,name:'项目群',timestamp,message:'video-proof',ids:['f'.repeat(32)]},async()=>video);
    return true;
  };
  await f.scan();
  assert.equal(f.events.some(p=>p.phase==='attribute'),true);
  assert.equal(f.events.find(p=>p.phase==='done').assetsLinked,4);
  const {rows}=await f.call('list',{filters:{kind:'document'}});
  for(const name of ['说明 (1).pdf']){
    const found=rows.find(r=>r.name===name);
    assert.equal(found.chat,chat);assert.equal(found.nameOfChat,'项目群');assert.equal(found.sourceKind,'database');
  }
  for(const name of ['同名.pdf','错误.pdf','无证据.txt','清单.txt'])assert.equal(rows.find(r=>r.name===name).chat,'');
  const shared=rows.find(r=>r.name==='同名.pdf');assert.equal(shared.sourceKind,'multiple');
  const {rows:refs}=await f.call('references',{id:shared.id});assert.equal(refs.length,2);
  assert.equal(refs.every(ref=>ref.method==='message-content-hash'),true);
  assert.deepEqual(refs.map(ref=>ref.chat).sort(),[chat,'other@chatroom']);
  // A manual lookup is useful as evidence but must not override the two known references.
  assert.equal((await f.call('match',{id:shared.id,chat})).ok,true);
  assert.equal((await f.call('list',{filters:{chat,verifiedChat:true}})).rows.some(r=>r.id===shared.id),false);
  const all=(await f.call('list')).rows;
  assert.equal(all.find(r=>r.name===`${onlyFolder}_h.dat`).sourceKind,'unmatched');
  assert.equal(all.find(r=>r.name===`${photo}_h.dat`).chat,chat);
  const movie=all.find(r=>r.name===`${video}_raw.mp4`);
  assert.equal(movie.chat,chat);
  assert.equal((await f.call('references',{id:movie.id})).rows[0].method,'wechat-resource-db');
  const group=await f.call('list',{filters:{chat,kind:'document',verifiedChat:true}});
  assert.deepEqual(group.rows.map(r=>r.name),['说明 (1).pdf']);
  const stats=await f.call('stats');
  assert.equal(stats.scan.refCoverage,1);
  assert.equal(stats.chats.find(r=>r.id===chat).count,3);
});

test('history candidates are searchable without hashes and verified independently of the disk scan',async(t)=>{
  const f=await fixture(t);
  const sent=1705400000, pdf='AGIOne部署问题汇总-整合版.pdf', other='培训.pdf', group='project@chatroom';
  const digest=createHash('md5').update('pdf-data').digest('hex');
  await f.put(`msg/file/2024-07/${pdf}`,'pdf-data');
  await f.put(`msg/file/2024-07/${other}`,'second-pdf');
  f.service.supportsStorageHistory=true;
  f.service.openStorageHistory=async()=>({
    catalog:async()=>[{id:group},{id:chat}],
    page:async c=>({scanned:80,next:null,documents:c.id===group?[
      {chat:group,id:'1'.repeat(32),title:pdf,chatName:'项目交付群',senderId:'alice',sender:'小陈',timestamp:sent,size:8,digest},
      {chat:group,id:'2'.repeat(32),title:other,chatName:'项目交付群',senderId:'alice',sender:'小陈',timestamp:sent,size:10,digest:''},
    ]:[{chat,id:'3'.repeat(32),title:pdf,chatName:'项目群',senderId:'bob',sender:'小李',timestamp:sent+1,size:21,digest:''}]}),
    close:async()=>{},
  });
  f.service.storageHistoryContext=async(c,ts,id)=>({chat:{id:c},messages:[{id,timestamp:ts,body:pdf}],messageId:id});
  await f.scan();
  await f.call('attachment-history-start');
  await f.wait(()=>f.events.find(e=>e.phase==='attachment-history'&&e.state==='complete'));
  assert.equal((await f.call('attachment-history-state')).messages,3);
  const found=(await f.call('list',{filters:{q:pdf}})).rows[0];
  assert.equal(found.chat,'');assert.equal(found.history.multiple,true);
  assert.equal((await f.call('list',{filters:{chat:group,sender:'小陈',sentFrom:sent,sentUntil:sent+1,extension:'PDF'}})).total,2);
  assert.equal((await f.call('list',{filters:{chat:group,sender:'小李'}})).total,0,'the sender and conversation must match the same message');
  assert.equal((await f.call('list',{filters:{chat:group,verifiedChat:true}})).total,0);
  const before=await f.call('attachment-history-file',{id:found.id});
  assert.equal(before.rows.length,2);
  assert.deepEqual(before.rows.map(r=>[r.sender,r.verified,r.sizeMatches]),[['小李',0,false],['小陈',0,true]]);
  assert.equal(before.rows.some(r=>Object.hasOwn(r,'md5')),false);
  const after=await f.call('attachment-history-file',{id:found.id,verify:true});
  assert.equal(after.rows[0].verified,1);
  assert.equal(after.rows[0].id,'1'.repeat(32));
  assert.equal((await f.call('list',{filters:{chat:group,verifiedChat:true}})).rows[0].name,pdf);
  assert.equal((await f.call('attachment-history-context',{id:found.id,chat:group,message:'1'.repeat(32)})).messages[0].body,pdf);
  assert.equal((await f.call('attachment-history-context',{id:found.id,chat:group,message:'3'.repeat(32)})).ok,false);
  const candidate=(await f.call('list',{filters:{source:'history',extension:'pdf'}})).rows[0];
  assert.equal(candidate.name,other);assert.equal(candidate.history.sender,'小陈');
  assert.equal((await f.call('attachment-history-file',{id:candidate.id,verify:true})).rows[0].verified,0);
  assert.equal((await f.call('list',{filters:{state:'basket'},selected:[candidate.id]})).total,1);
  const selection=(await f.call('bulk-select',{filters:{extension:'pdf'}})).selection;
  assert.equal(selection.total,2);
  assert.equal((await f.call('list',{filters:{state:'basket'}})).total,2);
  assert.equal((await f.call('keep-scope',{filters:{state:'basket',source:'history'}})).kept,1);
  assert.equal((await f.call('list',{filters:{state:'basket'}})).total,1);
  assert.equal((await f.call('list',{filters:{state:'kept',extension:'pdf'}})).rows[0].id,candidate.id);
  assert.equal(f.trashed.length,0);
});

test('model suggestions analyze one selected type without altering protections or the cleanup basket',async(t)=>{
  const f=await fixture(t);await f.scan();
  const before=await f.call('list',{filters:{kind:'document'}});
  const advice=await f.call('intelligence-advice',{kind:'document'});
  assert.equal(advice.model,'测试模型');assert.equal(advice.sent,before.rows.length);
  assert.ok(advice.rows.every(r=>r.analysis.decision==='keep'&&r.basis==='本机文本摘录'));
  assert.ok(f.adviceCalls[0].every(r=>r.excerpt==='same bytes'&&!r.chat&&!r.rel));
  assert.ok(advice.rows.every(r=>!Object.hasOwn(r,'excerpt')&&!r.bulkSelected));
  assert.deepEqual((await f.call('list',{filters:{kind:'document'}})).rows,before.rows);
  assert.deepEqual(f.trashed,[]);
});

test('storage index scans known layouts only, groups exact duplicates and protects kept paths',async(t)=>{
  const f=await fixture(t);await f.scan();
  const stats=await f.call('stats');assert.equal(stats.ok,true,JSON.stringify(stats));assert.equal(stats.breakdown.reduce((n,r)=>n+r.count,0),4);
  const list=await f.call('list');assert.equal(list.total,5,JSON.stringify(list));assert.ok(list.rows.every(r=>!r.rel&&!r.fingerprint));
  const dupes=await f.call('list',{filters:{duplicates:true}});assert.equal(dupes.total,5);
  assert.equal((await f.call('list',{filters:{chat}})).total,2);
  assert.equal((await f.call('list',{filters:{chat:null}})).total,3);
  const row=list.rows.find(r=>r.name==='thumb.png');assert.equal(row.nameOfChat,'项目群');
  assert.match((await f.call('preview',{id:row.id})).url,/^data:image\/png/);
  assert.equal((await f.call('match',{id:row.id})).messageId,'proof-1');
  assert.equal((await f.call('keep',{id:row.id,keep:true})).ok,true);
  await f.scan();assert.equal((await f.call('list',{filters:{keep:'yes'}})).total,1);
  const protectedPlan=await f.call('review',{ids:[row.id]});assert.equal(protectedPlan.items[0].state,'kept');
  assert.equal(classify(`msg/attach/${digest}/2024-01/Img/../database.db`),null);
  assert.equal(classify('msg/file/2024-01/unknown.exe').inventory,true);
});
test('encrypted high files get an explicitly labeled sibling preview, never a backup substitute',async(t)=>{
  const f=await fixture(t), stem='c'.repeat(32), base=`msg/attach/${digest}/2024-01/Img`;
  // A valid encrypted header with no configured keys, plus a real small image cache.
  const encrypted=Buffer.alloc(47);Buffer.from('070856320807','hex').copy(encrypted);encrypted.writeUInt32LE(18,6);
  await f.put(`${base}/${stem}_h.dat`,encrypted);await f.put(`${base}/${stem}_t.dat`,png);
  const miss='d'.repeat(32);await f.put(`${base}/${miss}_h.dat`,encrypted);
  await f.scan();
  const list=await f.call('list'), row=list.rows.find(x=>x.name===`${stem}_h.dat`);
  assert.equal(row.imageVariant,'high');assert.equal(row.sourceKind,'unmatched');
  assert.equal(list.rows.find(x=>x.name==='报价.txt').sourceKind,'shared');
  const view=await f.call('preview',{id:row.id});assert.equal(view.ok,true);assert.equal(view.fallback,'preview');assert.equal(view.originalCode,'image_key_required');
  assert.equal((await f.call('preview',{id:list.rows.find(x=>x.name===`${miss}_h.dat`).id})).code,'image_key_required');
  const review=await f.call('review',{ids:[row.id]});assert.equal(review.items[0].state,'needs_backup');
  const backup=await f.call('backup',{token:review.token});assert.equal(backup.items[0].state,'backup_failed');
});
test('all shared documents are accessible without size filters; playable attachments have a system fallback',async(t)=>{
  const f=await fixture(t);
  const movie=await f.put('msg/file/2024-01/录屏.mov',Buffer.from('1234ftypisom01234567'));
  const xlsx=await f.put('msg/file/2024-01/小文件.xlsx',Buffer.from('fixture'));
  await f.put('msg/file/2024-01/脚本.sh',Buffer.from('fixture'));
  await f.put('msg/video/2024-01/cover.jpg',png);
  await f.put('msg/video/2024-01/partial.mp4',png);
  await f.scan();
  const all=(await f.call('list',{filters:{folder:'文档附件'}})).rows;
  const row=(name)=>all.find(x=>x.name===name);
  assert.ok(row('小文件.xlsx').openable);
  const thumbs=await f.call('thumbnails',{ids:[row('小文件.xlsx').id,row('录屏.mov').id,row('脚本.sh').id]});
  assert.deepEqual(thumbs.results.map(x=>x.id),[row('小文件.xlsx').id,row('录屏.mov').id]);
  assert.ok(thumbs.results.every(x=>x.url.startsWith('data:image/png;base64,')));
  assert.equal((await f.call('thumbnails',{mode:'detail',ids:[row('小文件.xlsx').id,row('录屏.mov').id]})).code,'invalid_request');
  assert.equal((await f.call('open-document',{id:row('小文件.xlsx').id})).ok,true);
  assert.equal((await f.call('open-document',{id:row('脚本.sh').id})).code,'unsupported_preview');
  assert.equal((await f.call('preview',{id:row('录屏.mov').id})).mime,'video/quicktime');
  assert.equal((await f.call('open-video',{id:row('录屏.mov').id})).ok,true);
  const video=(await f.call('list',{filters:{kind:'video'}})).rows;
  assert.equal(video.some(r=>r.name==='cover.jpg'),false);
  assert.equal((await f.call('open-video',{id:video.find(r=>r.name==='partial.mp4').id})).code,'video_incomplete');
  assert.deepEqual(f.opened,[xlsx,movie]);
  for(const dimension of ['size','age']){
    const r=await f.call('lens-dimension',{dimension});
    const all=(await f.call('stats')).breakdown;
    assert.equal(r.rows.reduce((n,x)=>n+x.count,0),all.reduce((n,x)=>n+x.count,0));
    assert.equal(r.rows.reduce((n,x)=>n+x.bytes,0),all.reduce((n,x)=>n+x.bytes,0));
  }
});
test('unpacked scan worker boots with only the files actually adjacent to it in the package',async(t)=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-unpacked-scan-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const dir=path.join(tmp,'app.asar.unpacked','src','storage');await fs.mkdir(dir,{recursive:true});
  for(const f of ['scan-worker.js','files.js','index.js','policy.js','intelligence.js'])await fs.copyFile(path.resolve(__dirname,'../src/storage',f),path.join(dir,f));
  const db=path.join(tmp,'work.sqlite');await storeIndex.init(db);
  const worker=new Worker(path.join(dir,'scan-worker.js'),{workerData:{db,root:tmp,gen:'fixture',chats:{},cancel:new SharedArrayBuffer(4)}});
  t.after(()=>worker.terminate());
  const result=await new Promise((resolve,reject)=>{
    worker.on('message',value=>{if(['ready','error','canceled'].includes(value.phase))resolve(value);});
    worker.on('error',reject);worker.on('exit',code=>reject(new Error(`unexpected exit ${code}`)));
  });
  assert.equal(result.phase,'ready');assert.equal(result.count,0);
});

test('cleanup requires native confirmation, verified backup, a current identity and a single-use review',async(t)=>{
  const f=await fixture(t);await f.scan();const list=await f.call('list');
  const byName=(n)=>list.rows.find(r=>r.name===n).id;
  const plan=await f.call('review',{ids:['original.dat','thumb.png','shared.txt','报价.txt'].map(byName)});
  assert.deepEqual(plan.items.map(r=>r.state),['needs_backup','preview','hardlink','needs_backup']);
  const backed=await f.call('backup',{token:plan.token});assert.equal(backed.ok,true,JSON.stringify(backed));
  assert.deepEqual(backed.items.map(r=>r.state),['backed','preview','hardlink','backed']);
  const dirs=await fs.readdir(f.save);const backup=await fs.readdir(path.join(f.save,dirs[0]));
  assert.ok((await fs.readdir(path.join(f.save,dirs[0],backup[0]))).includes('可独立打开.png'));
  f.answer(0);assert.equal((await f.call('trash',{token:plan.token})).canceled,true);assert.equal(f.trashed.length,0);f.answer(1);
  assert.deepEqual(f.nativeActions,[]);
  await f.put(two,'changed');
  const result=await f.call('trash',{token:plan.token});assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.results.map(r=>r.status),['trashed','trashed','skipped']);assert.deepEqual(f.trashed,['original.dat','thumb.png']);
  const updates=f.events.filter(e=>e.phase==='trash');
  const counters=({total,count,moved,failed,remaining})=>[total,count,moved,failed,remaining];
  assert.deepEqual(counters(updates[0]),[3,0,0,0,3]);
  assert.deepEqual(counters(updates.at(-1)),[3,3,2,1,0]);
  assert.ok(updates.every(e=>e.moved+e.failed===e.count&&e.remaining+e.count===e.total));
  assert.equal(await fs.readFile(path.join(f.root,'db_storage/session/session.db'),'utf8'),'private');
  assert.equal((await f.call('trash',{token:plan.token})).code,'review_expired');
});
test('no-backup choices are reversible, plan-scoped, and never move files before final confirmation',async(t)=>{
  const f=await fixture(t);
  const changed=await f.put('msg/file/2024-01/sample.txt','original');
  await f.scan();
  const rows=(await f.call('list')).rows;
  const [first,second,hard]=['original.dat','sample.txt','shared.txt'].map(name=>rows.find(r=>r.name===name).id);
  const {token}=await f.call('review',{ids:[first,second,hard]});
  assert.equal((await f.call('trash',{token})).code,'nothing_ready');
  assert.equal((await f.call('backup-choice',{token,id:hard,skip:true})).code,'nothing_ready');
  assert.equal((await f.call('backup-choice',{token,id:first,skip:true})).summary.noBackup,1);
  assert.equal((await f.call('backup-choice',{token,id:first,skip:false})).summary.noBackup,0);
  const choice=await f.call('backup-choice',{token,skip:true});
  assert.deepEqual(choice.items.map(r=>r.state),['no_backup','no_backup','hardlink']);
  assert.equal(choice.summary.noBackup,2);
  assert.equal((await f.call('backup-choice',{token:'stale',skip:true})).code,'review_expired');
  assert.equal(f.trashed.length,0);
  f.answer(0);assert.equal((await f.call('trash',{token})).canceled,true);
  assert.match(f.prompts.at(-1).detail,/其中 2 项已选择不备份/);
  assert.equal(f.prompts.at(-1).defaultId,0);
  assert.equal(f.trashed.length,0);
  await fs.appendFile(changed,' edited');f.answer(1);
  const result=await f.call('trash',{token});
  assert.equal(result.totals.moved,1);
  assert.equal(result.failureSummary[0].reason,'file_changed');
  assert.deepEqual(f.trashed,['original.dat']);
  assert.deepEqual(await fs.readdir(f.save),[]);
  assert.equal((await f.call('backup-choice',{token,skip:true})).code,'review_expired');
});

test('no-backup bulk choice applies beyond the 60 displayed review rows',async(t)=>{
  const f=await fixture(t);
  for(let i=0;i<72;i++)await f.put(`msg/file/2024-01/meeting-${i}.txt`,'meeting');
  await f.scan();
  const {selection}=await f.call('bulk-select',{filters:{kind:'document',q:'meeting'}});
  const p=await f.call('review',{bulkToken:selection.token});
  assert.equal(p.summary.needs,72);assert.equal(p.items.length,60);
  const choice=await f.call('backup-choice',{token:p.token,skip:true});
  assert.equal(choice.summary.noBackup,72);
  assert.equal((await f.call('backup-choice',{token:p.token,skip:false})).summary.needs,72);
  await f.call('backup-choice',{token:p.token,skip:true});
  const result=await f.call('trash',{token:p.token});
  assert.equal(result.totals.moved,72);
  assert.equal(result.bulk.total,0);
  assert.match(f.prompts.at(-1).detail,/其中 72 项已选择不备份/);
});

test('files written during staging and per-file system refusals are restored; remaining files still move',async(t)=>{
  const f=await fixture(t),ending=await f.put('msg/file/2024-01/downloading.txt','first part');
  await f.put('msg/file/2024-01/refused.txt','keep here');
  await f.put('msg/file/2024-01/ready.txt','move me');
  await f.scan();
  const rows=(await f.call('list')).rows;
  const {token}=await f.call('review',{ids:['downloading.txt','refused.txt','ready.txt'].map(n=>rows.find(r=>r.name===n).id)});
  await f.call('backup-choice',{token,skip:true});
  const writer=await fs.open(ending,'a');t.after(()=>writer.close());
  f.onStage(async(_staged,source)=>{if(source===ending)await writer.writeFile(' finished');});
  f.failTrash(file=>path.basename(file)==='refused.txt'?Object.assign(new Error('Operation not permitted'),{code:'EPERM'}):null);
  const result=await f.call('trash',{token});
  assert.deepEqual(result.totals,{moved:1,bytes:7,failed:2,unprocessed:0});
  assert.deepEqual(result.results.map(r=>[r.reason,r.restored]),[['file_changed',true],['trash_access',true],[undefined,undefined]]);
  assert.deepEqual(f.nativeActions,['stage','restore','stage','restore','stage']);
  assert.equal(await fs.readFile(ending,'utf8'),'first part finished');
  assert.deepEqual(f.trashed,['ready.txt']);
});
test('switching accounts in the confirmation dialog never stages a file from the previous account',async(t)=>{
  const f=await fixture(t);await f.scan();
  const row=(await f.call('list')).rows.find(r=>r.name==='thumb.png');
  const {token}=await f.call('review',{ids:[row.id]});
  f.onConfirm(()=>f.flip());
  assert.equal((await f.call('trash',{token})).code,'review_expired');
  assert.deepEqual(f.nativeActions,[]);
  assert.deepEqual(f.trashed,[]);
});
test('failed trash reports precise safe reasons and distinguishes restoration from a missing source',async(t)=>{
  const f=await fixture(t);await f.scan();
  const row=(await f.call('list')).rows.find(r=>r.name==='thumb.png');
  const review=()=>f.call('review',{ids:[row.id]});
  f.failTrash(Object.assign(new Error('Operation not permitted: /private/sensitive-path'),{code:'EPERM'}));
  const rejected=await f.call('trash',{token:(await review()).token});
  assert.equal(rejected.totals.moved,0);
  assert.match(rejected.diagnosticId,/^[0-9a-f]{8}$/);
  assert.deepEqual(rejected.failureSummary,[{step:'trash',reason:'trash_access',cause:'trash_access',count:1}]);
  assert.equal(rejected.results[0].restored,true);
  assert.equal(await fs.readFile(path.join(f.root,image),'base64'),png.toString('base64'));
  const event=f.events.find(r=>r.phase==='trash-result');
  assert.equal(event.diagnosticId,rejected.diagnosticId);
  assert.doesNotMatch(JSON.stringify([rejected,event]),/sensitive-path/);
  await f.scan();
  const rescanned=(await f.call('list')).rows.find(r=>r.name==='thumb.png');
  const plan=await f.call('review',{ids:[rescanned.id]});
  await fs.unlink(path.join(f.root,image));
  const missing=await f.call('trash',{token:plan.token});
  assert.equal(missing.results[0].reason,'file_missing');
  assert.equal(missing.results[0].restored,false);
  assert.equal(missing.failureSummary[0].step,'file');
});
test('bulk selects across pages, includes advisory matches, and excludes only user-kept or unsafe items',async(t)=>{
  const f=await fixture(t);
  const prefix=`cache/2024-01/Message/${digest}/Bubble/`;
  for(let i=0;i<202;i++)await f.put(`${prefix}批量-${i}.png`,png);
  await f.put(`${prefix}合同-关键词.png`,png);
  await f.put(`${prefix}手动保留.png`,png);await f.scan();
  const manual=(await f.call('list',{filters:{q:'手动保留'}})).rows[0];
  await f.call('keep',{id:manual.id,keep:true});
  const filters={kind:'image',folder:'气泡预览',offset:100};
  const bulk=(await f.call('bulk-select',{filters})).selection;
  assert.equal(bulk.matches,205);assert.equal(bulk.total,204);
  const far=await f.call('list',{filters:{...filters,offset:200}});
  const removed=far.rows.find(r=>r.bulkSelected&&r.name!=='合同-关键词.png');assert.ok(removed);
  const patch=await f.call('bulk-patch',{token:bulk.token,exclude:[removed.id]});
  assert.equal(patch.selection.total,203);
  const review=await f.call('review',{bulkToken:bulk.token});
  assert.equal(review.summary.total,203);assert.equal(review.summary.ready,203);
  assert.ok(review.items.length<review.summary.total);
  assert.equal((await f.call('list',{filters:{kind:'document'}})).rows.some(r=>r.bulkSelected),false);
  const result=await f.call('trash',{token:review.token});
  assert.equal(result.totals.moved,203);assert.equal(result.bulk.total,0);
  assert.equal(f.trashed.includes(removed.name),false);
  assert.equal(f.trashed.includes('合同-关键词.png'),true);
  assert.equal(f.trashed.includes('手动保留.png'),false);
  assert.equal(f.trashed.includes('original.dat'),false);
  assert.equal((await f.call('trash',{token:review.token})).code,'review_expired');
});
test('filename and OCR sensitive hints never lock files or change an existing cleanup review',async(t)=>{
  const f=await fixture(t);await f.scan();
  const list=await f.call('list'),preview=list.rows.find(r=>r.name==='thumb.png'),doc=list.rows.find(r=>r.name==='合同.txt');
  assert.equal(doc.sensitive,true);assert.equal(doc.kept,false);
  assert.ok((await f.call('lens',{chat})).rows.some(r=>r.kind==='image'));
  assert.equal((await f.call('reference',{id:preview.id})).name,preview.name);
  const compared=await f.call('similar');
  assert.equal(compared.engine,'hash');assert.equal(compared.results.length,1);assert.equal(compared.results[0].status,'similar');
  const review=await f.call('review',{ids:[preview.id]});
  assert.equal((await f.call('inspect',{id:preview.id})).sensitive,true);
  assert.equal((await f.call('list',{filters:{sensitive:true}})).total,2);
  f.answer(0);assert.equal((await f.call('trash',{token:review.token})).canceled,true);
  f.answer(1);await f.call('keep',{id:preview.id,keep:true});
  assert.equal((await f.call('review',{ids:[preview.id]})).items[0].state,'kept');
  await f.call('keep',{id:preview.id,keep:false});
  assert.equal((await f.call('review',{ids:[preview.id]})).items[0].state,'preview');
});

test('interrupted trash restores without auto-continuing, stale accounts cannot execute',async(t)=>{
  const f=await fixture(t);await f.scan();const row=(await f.call('list')).rows.find(r=>r.name==='thumb.png');
  const p=await f.call('review',{ids:[row.id]});f.failTrash(true);f.rejectRestore(true);
  const outcome=await f.call('trash',{token:p.token});assert.equal(outcome.results[0].reason,'recovery_needed');
  const pending=(await f.call('stats')).pending;assert.equal(pending.length,1);assert.equal(pending[0].name,row.name);
  f.failTrash(false);f.rejectRestore(false);
  assert.equal((await f.call('restore',{id:pending[0].id})).restored,true);assert.deepEqual(await fs.readFile(path.join(f.root,image)),png);
  await f.scan();const next=(await f.call('list')).rows.find(r=>r.name==='thumb.png');const p2=await f.call('review',{ids:[next.id]});
  f.flip();assert.equal((await f.call('trash',{token:p2.token})).code,'review_expired');assert.equal(f.trashed.length,0);
});

test('index paginates and filters 100,000 rows without transferring the catalog',async(t)=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-storage-index-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const db=path.join(tmp,'i.sqlite');await storeIndex.init(db);
  await storeIndex.query(db,`INSERT INTO storage_meta VALUES('g',1,0);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO assets SELECT 'g',printf('id%06d',i),printf('file%06d.txt',i),printf('file%06d.txt',i),'document','文档附件','','',0,0,i*1000,4096,i,1,'stamp',printf('physical%06d',i),'' FROM n;`);
  const page=await storeIndex.list(db,{kind:'document',offset:900,min:1000});assert.equal(page.total,100000);assert.equal(page.rows.length,100);assert.equal(page.rows[0].size,99100000);
});

test('duplicate preparation scales on first scan and looks up prior fingerprints by generation',async(t)=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-storage-dupes-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const db=path.join(tmp,'i.sqlite');await storeIndex.init(db);
  await storeIndex.query(db,`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO assets SELECT 'fresh',printf('id%06d',i),'file','file','document','文档附件','','',0,0,4096,4096,i,1,'stamp',printf('physical%06d',i),'' FROM n;`);
  assert.deepEqual(await storeIndex.prepareDuplicateWork(db,'fresh'),{candidates:50000,reused:0});
  await storeIndex.query(db,`INSERT INTO storage_meta VALUES('fresh',1,0);
    UPDATE assets SET digest='known' WHERE gen='fresh' AND id<='id001000';
    INSERT INTO assets SELECT 'next',id,rel,name,kind,folder,chat,chatName,preview,inventory,size,allocated,time,links,fingerprint,physical,'' FROM assets WHERE gen='fresh';`);
  assert.deepEqual(await storeIndex.prepareDuplicateWork(db,'next'),{candidates:50000,reused:1000});
});

test('included and excluded facets compose across the index and bulk selection',async(t)=>{
  const f=await fixture(t);await f.scan();
  const set=(values,exclude=false)=>({values,exclude});
  const scope={kindSet:set(['image','document']),chatSet:set([null],true),verdictSet:set(['keep'],true)};
  const combined=await f.call('list',{filters:scope});
  const known=(await f.call('list',{filters:{chat}})).rows;
  assert.deepEqual(combined.rows.map(r=>r.id).sort(),known.map(r=>r.id).sort());
  assert.equal(combined.total,2);
  const mixed=await f.call('list',{filters:{kindSet:set(['image','document']),chatSet:set([chat,null]),verdictSet:set(['candidate','check'])}});
  assert.deepEqual(new Set(mixed.rows.map(r=>r.kind)),new Set(['image','document']));
  assert.equal(mixed.rows.some(r=>r.links>1),false);
  const selected=await f.call('bulk-select',{filters:scope});
  assert.equal(selected.selection.total,2);
  const all=await f.call('list');
  assert.deepEqual(all.rows.filter(r=>r.bulkSelected).map(r=>r.id).sort(),combined.rows.map(r=>r.id).sort());
  assert.equal((await f.call('list',{filters:{verdictSet:set(['__proto__'],true)}})).total,0);
});
