'use strict';
const fs = require('node:fs/promises');
const {constants:C} = require('node:fs');
const path = require('node:path');
const {randomBytes,createHash} = require('node:crypto');
const {Worker} = require('node:worker_threads');
const {fileURLToPath} = require('node:url');
const {identity,inside,classify,openChecked,hashHandle,stableId} = require('./files');
const index = require('./index');
const {sensitiveFile,visualDistance}=require('./intelligence');
const {imageQuality}=require('../wechat/wechat-image');
const {inspectStoredVideo}=require('../wechat/wechat-video');
const {readExact}=require('../shared/read-exact');
const {canOpenWechatDocument}=require('../wechat/wechat-document');
const {query,text,current} = index;
const {nativeCall}=require('./native-cleanup');
const {mediaSources}=require('./media-sources');
const {crawlAttachmentHistory}=require('./attachment-history');
const token = () => randomBytes(16).toString('hex');
const fail = (code) => {throw new Error(code);};
const validID = (id) => typeof id==='string' && /^[0-9a-f]{64}$/.test(id);
const statStamp = (value) => value.split(':').filter((_,i)=>i!==4).join(':');
const short = (name) => Array.from(name).slice(0,60).join('');
const previewable = (data) => typeof data==='string' && /^data:image\/(?:jpeg|png|gif|webp);base64,/.test(data);
const sensitiveRow=(row)=>!!row.inspectedProtected||sensitiveFile(row.name);
const sourceKind=(row)=>row.referenceCount>1?'multiple':row.message?'message':row.referenceCount===1?'database':row.sourceChat?'legacy':classify(row.rel)?.chatHash?'unmatched':'shared';
const scanCode=(code)=>/^(?:index_[a-z_]+|scan_worker_(?:dependency|exit|start))$/.test(code||'')||['scan_permission','scan_failed','scan_worker','source_changed'].includes(code)
  ?code:['EACCES','EPERM'].includes(code)?'scan_permission':code==='ENOSPC'?'index_disk_full':'scan_failed';
const cleanupCodes=new Set(['file_changed','file_missing','file_type_changed','kept','hardlink','unknown_format','path_changed','needs_backup','backup_verify',
  'source_changed','different_volume','stage_access','stage_readonly','stage_busy','destination_exists','move_failed','recovery_needed',
  'source_dir_missing','source_dir_access','source_dir_changed','temp_dir_missing','temp_dir_access','temp_dir_changed','temp_dir_unsafe','cleanup_helper_failed','cleanup_helper_timeout']);
function cleanupFailure(error,step){
  const code=error.code||error.message;
  if(step==='trash'){
    if(['EACCES','EPERM','EROFS'].includes(code)||/permission denied|not permitted|read.only|not authorized/i.test(error.message||''))return 'trash_access';
    return 'trash_rejected';
  }
  if(cleanupCodes.has(code)||/^index_[a-z_]+$/.test(code||''))return code;
  if(['EACCES','EPERM','EROFS'].includes(code))return ['journal','stage'].includes(step)?'stage_access':'file_access';
  if(['ENOENT','ENOTDIR'].includes(code)&&step==='file')return 'file_missing';
  if(code==='ENOSPC'&&step==='journal')return 'stage_disk_full';
  return {file:'file_unreadable',journal:'journal_failed',stage:'move_failed',verify:'recovery_needed'}[step]||'cleanup_failed';
}
const rowUI = (r) => ({id:r.id,name:r.name,kind:r.kind,folder:r.folder,chat:r.sourceChat,nameOfChat:r.sourceName,message:!!r.message,
  sourceKind:sourceKind(r), referenceCount:r.referenceCount||0, ...(r.kind==='image'&&/\.dat$/i.test(r.name)&&{imageVariant:r.preview?'preview':imageQuality(r.name,'attachment')}),
  historyEligible:r.rel.startsWith('msg/file/'),
  ...(r.historySent&&{history:{chat:r.historyChat,sender:r.historySender,sent:r.historySent,multiple:!!r.historyMultiple}}),
  ...(r.verifiedSent&&{verifiedSender:r.verifiedSender,verifiedSent:r.verifiedSent}),
  ...(r.kind==='document'&&{openable:!r.inventory&&canOpenWechatDocument(r.name)}),
  bulkSelected:!!r.bulkSelected,
  preview:!!r.preview,inventory:!!r.inventory,size:r.size,allocated:r.allocated,time:r.time,links:r.links,kept:!!r.kept,copies:r.copies,
  sensitive:sensitiveRow(r), inspected:!!r.inspected,
  duplicate:r.copies>1?r.digest.slice(0,10):null});
const same = async (fd,row) => {if(identity(await fd.stat({bigint:true}))!==row.fingerprint) fail('file_changed');};
async function durableJson(file,obj){
  const fd=await fs.open(file,'wx',0o600);
  try{await fd.writeFile(JSON.stringify(obj));await fd.sync();}finally{await fd.close();}
  const dir=await fs.open(path.dirname(file),'r');try{await dir.sync();}finally{await dir.close();}
}
async function privateDir(dir){
  await fs.mkdir(dir,{mode:0o700,recursive:true});
  const s=await fs.lstat(dir);
  if(!s.isDirectory() || (process.platform!=='win32' && (s.uid!==process.getuid() || s.mode&0o077)) || await fs.realpath(dir)!==dir) fail('unsafe_directory');
}
async function hashPath(file){
  if(await fs.realpath(file)!==file) fail('path_changed');
  const fd=await fs.open(file,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
  try{if(!(await fd.stat()).isFile()) fail('path_changed');return await hashHandle(fd);}finally{await fd.close();}
}
function createStorageService({home,helper,connection,dialog,shell,window,videos,validateImage,thumbnailImage,nativeThumbnail,imageFingerprint,intelligence,notify=()=>{},onImageOcr=()=>{},native=nativeCall(helper)}){
  let active,opening,job,operation,plan,analysis;
  const isLive=(s)=>connection().readyAt===s?.id && connection().service===s?.source;
  const check=(s)=>{if(!isLive(s)) fail('source_changed');};
  const emit=(s,data)=>{if(isLive(s)) notify({connectionId:s.id,...data});};
  const ensureIdle=()=>{if(operation || job || analysis) fail('busy');};
  const lock=async(fn)=>{ensureIdle();operation={};try{return await fn();}finally{operation=null;}};
  async function session(expected){
    const {service,readyAt}=connection();
    if(!service || !expected || expected!==readyAt) fail('source_changed');
    if(active?.id===expected) return active;
    if(opening?.id===expected) return opening.promise;
    const task={id:expected}; opening=task;
    task.promise=(async()=>{
      const root=await fs.realpath(service.mediaAccount());
      const base=await fs.realpath(home);
      const parent=path.join(base,'wechat-storage'); await privateDir(parent);
      const cache=path.join(parent,stableId(root)); await privateDir(cache);
      const hold=path.join(cache,'pending');await privateDir(hold);
      const db=path.join(cache,'index.sqlite'); await index.init(db);
      const s={id:expected,source:service,root,hold,db,holdDevice:String((await fs.stat(hold,{bigint:true})).dev), backups:new Map(), previewFailures:new Set()}; check(s);active=s;return s;
    })().finally(()=>{if(opening===task)opening=null;});
    return task.promise;
  }
  function revoke(){
    if(job && !isLive(job.s)){Atomics.store(new Int32Array(job.cancel),0,1);job.attribution?.abort();}
    if(active && !isLive(active)){active.historyJob?.controller.abort();plan=null;active=null;}
  }
  async function historyState(s){
    if(!s.source.supportsStorageHistory)return {state:'unavailable'};
    const stored=await index.attachmentCoverage(s.db);
    return {state:s.history?.state||(stored.complete?'complete':stored.tracked?'paused':'idle'),...stored,...s.history};
  }
  async function startHistory(s,auto){
    if(!s.source.supportsStorageHistory)fail('history_unavailable');
    if(s.historyJob||auto&&(s.history?.state==='paused'||Date.now()-(s.lastHistoryStart||0)<120000))return historyState(s);
    const task={controller:new AbortController()};
    s.historyJob=task;s.lastHistoryStart=Date.now();
    const paint=data=>{s.history={...s.history,...data};emit(s,{phase:'attachment-history',...s.history});};
    s.history={state:'running',total:0,finished:0,scanned:0,failed:0};paint({});
    void (async()=>{
      try{
        await index.setAttachmentPass(s.db,false);
        const result=await crawlAttachmentHistory({file:s.db,source:s.source,signal:task.controller.signal,onProgress:paint});
        task.controller.signal.throwIfAborted();check(s);
        const [scan]=await query(s.db,`SELECT gen FROM storage_meta WHERE gen=${current};`);
        if(scan)await index.updateVerifiedAttachments(s.db,scan.gen);
        await index.setAttachmentPass(s.db,!result.failed);
        const counts=await index.attachmentCoverage(s.db);
        paint({...counts,...result,state:result.failed?'partial':'complete'});
      }catch(e){
        console.warn?.(`[storage] attachment history failed: ${e?.message||e}`);
        paint({state:task.controller.signal.aborted?'paused':'error'});
      }finally{if(s.historyJob===task)s.historyJob=null;}
    })();
    return historyState(s);
  }
  async function fileHistory(s,row,offset=0,verify=false){
    if(!row.rel.startsWith('msg/file/'))fail('invalid_file');
    let hits=await index.attachmentRecords(s.db,row,offset);
    if(verify&&hits.some(h=>/^[a-f0-9]{32}$/.test(h.md5))&&row.size<=128*1024**2&&
      !await index.attachmentHash(s.db,row.id)&&!s.verifyingHistory){
      let fd;s.verifyingHistory=true;
      try{
        fd=await openChecked(s.root,row);
        const hash=createHash('md5');
        for await(const chunk of fd.createReadStream({autoClose:false,start:0})){check(s);hash.update(chunk);}
        await same(fd,row);check(s);
        await index.storeAttachmentHash(s.db,row,hash.digest('hex'));
        await index.updateVerifiedAttachments(s.db,row.gen,[row.id]);
        hits=await index.attachmentRecords(s.db,row,offset);
      }catch{check(s);}finally{s.verifyingHistory=false;await fd?.close().catch(()=>{});}
    }
    return {history:await historyState(s),more:hits.length>50,
      rows:hits.slice(0,50).map(({md5,size,...r})=>({...r,hasDigest:!!md5,sizeMatches:size?size===row.size:null}))};
  }
  async function start(s){
    ensureIdle();
    const cancel=new SharedArrayBuffer(4), gen=token(), startedAt=Date.now();
    const task={s,cancel,gen,progress:{phase:'prepare',count:0,skipped:0,hashed:0,bytes:0,startedAt}};
    job=task;plan=null;s.lastScan=null;emit(s,task.progress);
    const purge=()=>query(s.db,`BEGIN;DELETE FROM assets WHERE gen=${text(gen)} AND gen NOT IN(SELECT gen FROM storage_meta);
      DELETE FROM storage_refs WHERE gen=${text(gen)} AND gen NOT IN(SELECT gen FROM storage_meta);
      DELETE FROM storage_attachment_names WHERE gen=${text(gen)} AND gen NOT IN(SELECT gen FROM storage_meta);DELETE FROM duplicate_work WHERE gen=${text(gen)};COMMIT;`);
    let finalizing=false, doneResolve;
    const done=new Promise(resolve=>{doneResolve=resolve;});
    const update=(report)=>{
      task.progress={...task.progress,...report,startedAt,metadataUnavailable:!!task.metadataUnavailable};
      emit(s,task.progress);
    };
    async function finish(report){
      if(finalizing)return done; finalizing=true;
      let terminal;
      try{
        const canceled=()=>report.phase==='canceled'||Atomics.load(new Int32Array(cancel),0)||!isLive(s);
        let coverage=false;
        if(report.phase==='ready'&&!canceled()&&typeof s.source.storageMediaReferences==='function'&&!task.metadataUnavailable){
          try{
            const selected=await index.attributionCandidates(s.db,gen), counts=new Map();
            const candidates=selected.filter(row=>{const n=(counts.get(row.kind)||0)+1;counts.set(row.kind,n);return n<=12000;});
            if(candidates.length&&!canceled()){
              update({...report,phase:'attribute'});
              const controller=task.attribution=new AbortController(), timer=setTimeout(()=>controller.abort(),25000);
              try{
                const {links,complete}=await mediaSources(s.root,candidates,options=>s.source.storageMediaReferences(options),controller.signal);
                coverage=complete&&selected.length===candidates.length;
                if(links.length&&!canceled()){
                  await index.assignReferences(s.db,gen,links);
                  report={...report,assetsLinked:new Set(links.map(link=>link.id)).size};
                }
              }finally{clearTimeout(timer);task.attribution=null;}
            }else coverage=!candidates.length;
          }catch(e){
            console.warn?.(`[storage] attribution failed: ${e?.message||e}`);
            coverage=false;
            await query(s.db,`DELETE FROM storage_refs WHERE gen=${text(gen)};`);
          }
        }
        if(report.phase==='ready' && !canceled()){
          update({...report,phase:'publish'});
          await index.updateVerifiedAttachments(s.db,gen);
          await query(s.db,`BEGIN;DELETE FROM storage_meta;INSERT INTO storage_meta VALUES(${text(gen)},${Date.now()},${report.skipped});
            DELETE FROM storage_ref_scan;INSERT INTO storage_ref_scan VALUES(${text(gen)},${Number(coverage)});
            DELETE FROM storage_attachment_names WHERE gen<>${text(gen)};DELETE FROM storage_attachment_names_done;
            INSERT INTO storage_attachment_names_done VALUES(${text(gen)});
            DELETE FROM assets WHERE gen<>${text(gen)};DELETE FROM storage_refs WHERE gen<>${text(gen)};DELETE FROM duplicate_work;DELETE FROM storage_selection;COMMIT;`);
          s.bulk=null;
          terminal={...report,phase:'done',referencesPartial:!coverage};
        }else{await purge();terminal={...report,phase:canceled()?'canceled':'error',step:report.step||task.progress.phase,code:canceled()?undefined:scanCode(report.code)};}
      }catch(e){await purge().catch(()=>{});terminal={phase:'error',step:task.progress.phase,code:scanCode(e.code||e.message)};}
      finally{
        if(job===task)job=null;
        s.lastScan={...task.progress,...terminal,endedAt:Date.now()};
        emit(s,s.lastScan);
        doneResolve();
      }
    }
    task.done=done;
    void (async()=>{
      let workerPathReady=false;
      try{
        await query(s.db,'BEGIN;DELETE FROM assets WHERE gen NOT IN(SELECT gen FROM storage_meta);DELETE FROM storage_refs WHERE gen NOT IN(SELECT gen FROM storage_meta);DELETE FROM duplicate_work;COMMIT;');
        check(s);
        // Unavailable names must not prevent the filesystem inventory.
        const r=await s.source.conversations('all',0,{refresh:true}).catch(()=>s.source.conversations('all').catch(()=>null));check(s);
        task.metadataUnavailable=!r?.chats;
        if(Atomics.load(new Int32Array(cancel),0))return finish({phase:'canceled'});
        const workerFile=path.join(__dirname,'scan-worker.js').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
        workerPathReady=true;
        const worker=new Worker(workerFile,{workerData:{root:s.root,db:s.db,gen,cancel}});
        worker.on('message',(report)=>{if(['ready','canceled','error'].includes(report.phase))void finish(report);else update(report);});
        worker.once('error',e=>void finish({phase:'error',code:e.code==='MODULE_NOT_FOUND'?'scan_worker_dependency':'scan_worker_start'}));
        worker.once('exit',()=>void finish({phase:'error',code:'scan_worker_exit'}));
      }catch(e){await finish({phase:'error',code:workerPathReady?'scan_worker_start':e.code||e.message});}
    })();
    return {phase:'prepare'};
  }
  async function find(s,id){ if(!validID(id)) fail('invalid_file');const row=await index.get(s.db,id);check(s);if(!row)fail('file_changed');return row; }
  async function picture(s,fd,row){
    if(row.size>8*1024**2) fail('preview_too_large');
    const data=await fd.readFile();await same(fd,row);check(s);
    const url=await s.source.decodeStorageImage(data);
    if(!previewable(url)||!validateImage(url))fail('invalid_preview');
    return url;
  }
  async function previewPicture(s,row,fd){
    let cause;
    try{return {url:await picture(s,fd,row)};}
    catch(e){cause=e;if(!['image_format','image_key_required','image_key_invalid','image_wxgf','preview_too_large','invalid_preview'].includes(e.code||e.message))throw e;}
    const classification=classify(row.rel);
    const hash=/^([a-f0-9]{8,64})(?=[_.])/i.exec(row.name)?.[1];
    const month=/(?:^|\/)(\d{4}-\d{2})\//.exec(row.rel)?.[1];
    if(!classification?.chatHash||!hash||!month)throw cause;
    const base=path.posix.dirname(row.rel),cache=`cache/${month}/Message/${classification.chatHash}/Bubble`;
    const paths=[...new Set([base,cache])].flatMap(dir=>['_t_M.dat','_t.dat','.t.dat','_thumb.dat','_b.dat','.dat','.jpg','.png'].map(ext=>`${dir}/${hash}${ext}`));
    const matches=await index.alternates(s.db,row,paths);
    const ordered=matches.sort((a,b)=>Number(b.preview)-Number(a.preview)||a.size-b.size);
    for(const candidate of ordered.slice(0,4)){
      check(s);let source;
      try{
        source=await openChecked(s.root,candidate);
        const url=await picture(s,source,candidate);
        return {url,fallback:candidate.preview?'preview':'standard',originalCode:cause.code||cause.message};
      }catch{check(s);}finally{await source?.close();}
    }
    throw cause;
  }
  const previewErrors=['invalid_preview','image_key_required','image_key_invalid','image_format','image_wxgf','preview_too_large'];
  const needsBackup=state=>state==='needs_backup'||state==='backup_failed';
  const readyToTrash=state=>['preview','backed','no_backup'].includes(state);
  async function rationale(s,row,quick=false){
    if(row.kept)return 'kept';
    if(row.links!==1)return 'hardlink';
    if(row.inventory)return 'unknown_format';
    if(row.fingerprint.split(':',1)[0]!==s.holdDevice)return 'different_volume';
    if(quick)return row.preview&&!s.previewFailures.has(row.id)?'preview':'needs_backup';
    let fd;
    try{
      fd=await openChecked(s.root,row);
      if(row.preview&&!s.previewFailures.has(row.id)){await picture(s,fd,row);return 'preview';}
      return 'needs_backup';
    }catch(e){return row.preview && previewErrors.includes(e.code||e.message)?'needs_backup':'changed';}
    finally{await fd?.close().catch(()=>{});}
  }
  function visiblePlan(p){
    const summary={total:p.items.length,ready:0,needs:0,blocked:0,readyBytes:0,noBackup:0};
    for(const {row,state} of p.items){
      if(readyToTrash(state)){summary.ready++;summary.readyBytes+=row.allocated;if(state==='no_backup')summary.noBackup++;}
      else if(needsBackup(state))summary.needs++;
      else summary.blocked++;
    }
    return {token:p.id,items:p.items.slice(0,60).map((i)=>({...rowUI(i.row),bulkSelected:!!p.bulk,state:i.state,reason:i.error})),
      summary,quick:!!p.bulk,sameDisk:p.sameDisk||false,backupStopped:!!p.backupStopped};
  }
  function setBackupChoice(s,{token,id,skip}){
    if(typeof skip!=='boolean'||id!==undefined&&!validID(id))fail('invalid_selection');
    return lock(()=>{
      const p=take(s,token);
      const eligible=p.items.filter(item=>(id===undefined||item.row.id===id)&&(skip?needsBackup(item.state):item.state==='no_backup'));
      if(!eligible.length)fail('nothing_ready');
      for(const item of eligible){
        if(skip){item.previousBackupState=item.state;item.state='no_backup';}
        else{item.state=item.previousBackupState;delete item.previousBackupState;}
      }
      return visiblePlan(p);
    });
  }
  function take(s,id){ if(!plan||plan.s!==s||plan.id!==id||plan.expires<Date.now())fail('review_expired');check(s);return plan; }
  const validIds=(ids,n=200)=>Array.isArray(ids)&&ids.length<=n&&ids.every(validID);
  const takeBulk=(s,id)=>{if(!id||s.bulk!==id)fail('selection_changed');return id;};
  async function prepare(s,action){
    const ids=action.ids||[], excluded=action.exclude||[], bulk=action.bulkToken?takeBulk(s,action.bulkToken):null;
    if(!validIds(ids)||!validIds(excluded,1000)||(!bulk&&!ids.length))fail('invalid_selection');
    return lock(async()=>{
      plan=null;const items=[], exclusions=new Set(excluded);
      const add=async(row)=>{
        check(s);let state=exclusions.has(row.id)?'kept':await rationale(s,row,!!bulk);
        const backup=state==='needs_backup'&&s.backups.get(row.id);
        if(backup)state='backed';
        items.push({row,state,...(backup&&{backup})});
      };
      if(bulk){
        for(let cursor='';;){
          const page=await index.selectedRows(s.db,bulk,cursor);if(!page.length)break;
          for(const row of page)await add(row);
          cursor=page.at(-1).id;
        }
      }else{
        const indexed=new Map((await index.reviewRows(s.db,ids)).map(row=>[row.id,row]));
        for(const id of new Set(ids))if(indexed.has(id))await add(indexed.get(id));
      }
      check(s);if(!items.length)fail('file_changed');
      plan={id:token(),s,items,bulk,expires:Date.now()+30*60000,sameDisk:items.some(item=>item.backup?.sameDisk)};return visiblePlan(plan);
    });
  }
  async function backupOne(s,item,destination){
    const row=item.row, fd=await openChecked(s.root,row);
    const dir=path.join(destination,`${String(item.order).padStart(3,'0')}-${row.id.slice(0,10)}`);
    const raw=path.join(dir,row.name), created=[];
    try{
      await fs.mkdir(dir,{mode:0o700});
      const digest=await hashHandle(fd,()=>!isLive(s));await same(fd,row);check(s);
      const out=await fs.open(raw,'wx',0o600);created.push(raw);
      try{
        for await(const chunk of fd.createReadStream({start:0,autoClose:false,highWaterMark:512*1024})){
          check(s);for(let offset=0;offset<chunk.length;){const {bytesWritten}=await out.write(chunk,offset,chunk.length-offset,null);if(!bytesWritten)fail('backup_verify');offset+=bytesWritten;}
        }
        await out.sync();
      }finally{await out.close();}
      await same(fd,row);if(await hashPath(raw)!==digest)fail('backup_verify');
      let portable, portableHash;
      if(row.kind==='image' && /\.dat$/i.test(row.name)){
        // Read by position: earlier streaming operations must not affect decode.
        const buffer=row.size<=8*1024**2&&row.size>0?await readExact(fd,row.size):null;
        if(!buffer)fail(row.size>8*1024**2||!row.size?'backup_format':'file_changed');
        const url=await s.source.decodeStorageImage(buffer);await same(fd,row);
        if(!previewable(url)||!validateImage(url))fail('backup_format');
        const ext=url.slice(11,url.indexOf(';'));
        portable=path.join(dir,`可独立打开.${ext}`);
        portableHash=createHash('sha256').update(Buffer.from(url.split(',')[1],'base64')).digest('hex');
        const target=await fs.open(portable,'wx',0o600);created.push(portable);
        try{await target.writeFile(Buffer.from(url.split(',')[1],'base64'));await target.sync();}finally{await target.close();}
        if(await hashPath(portable)!==portableHash)fail('backup_verify');
      }
      await durableJson(path.join(dir,'chatshub-backup.json'),{name:row.name,bytes:row.size,sha256:digest,...(portable&&{preview:path.basename(portable),previewSha256:portableHash})});
      return {raw,digest,portable,portableHash};
    }catch(e){for(const p of created)await fs.unlink(p).catch(()=>{});throw e;}
    finally{await fd.close();}
  }
  async function backup(s,action){
    return lock(async()=>{
      const p=take(s,action.token), targets=p.items.filter(item=>needsBackup(item.state));
      if(!targets.length)fail('nothing_ready');
      const pick=await dialog.showOpenDialog(window(),{title:'选择微信以外的备份文件夹',properties:['openDirectory','createDirectory']});
      check(s);if(pick.canceled||!pick.filePaths[0])return visiblePlan(p);
      const base=await fs.realpath(pick.filePaths[0]);
      if(base===s.root||inside(s.root,base)||base.split(path.sep).some((name)=>name==='xwechat_files'||/^com\.tencent\.(?:xinwechat|wechat)$/i.test(name)))fail('backup_location');
      const destination=path.join(base,`ChatsHub-微信备份-${token().slice(0,12)}`);
      await fs.mkdir(destination,{mode:0o700});
      const sameDisk=(await fs.stat(destination)).dev===(await fs.stat(s.root)).dev;
      p.sameDisk=!!p.sameDisk||sameDisk;p.backupStopped=false;
      operation.kind='backup';operation.source=s;
      for(const [i,item] of targets.entries()){
        if(operation.stop){p.backupStopped=true;break;}
        check(s);
        if(i%10===0||i+1===targets.length)emit(s,{phase:'backup',count:i+1,total:targets.length});
        item.order=i+1;
        try{item.backup={...await backupOne(s,item,destination),sameDisk};s.backups.set(item.row.id,item.backup);item.state='backed';item.error=null;}
        catch(e){item.state='backup_failed';item.error=e.code==='ENOSPC'?'backup_no_space':['backup_format','image_key_required','image_key_invalid','image_wxgf','image_format'].includes(e.code||e.message)?'backup_format':'backup_verify';}
      }
      p.expires=Date.now()+30*60000;return visiblePlan(p);
    });
  }
  const nativeStatus=(reply)=>{if(reply!=='ok')fail(/^[a-z_]+$/.test(reply)?reply:'move_failed');};
  async function trash(s,action){
    return lock(async()=>{
      const p=take(s,action.token), targets=p.items.filter(i=>readyToTrash(i.state));
      if(!targets.length)fail('nothing_ready');
      check(s);
      const size=targets.reduce((sum,{row})=>sum+row.size,0);
      const notReady=p.items.length-targets.length;
      const noBackup=targets.filter(item=>item.state==='no_backup').length;
      const detail=[`约 ${(size/1024**2).toFixed(1)} MB。${notReady?`另有 ${notReady} 项不会处理。`:''}`,
        ...(noBackup?[`其中 ${noBackup} 项已选择不备份。清空系统废纸篓后，ChatsHub 无法恢复这些文件。`]:[]),
        '附件移走后可能无法在微信内再次打开。'].join('\n');
      const reply=await dialog.showMessageBox(window(),{type:'warning',title:'确认移入废纸篓',message:`将 ${targets.length} 个微信本机文件移入废纸篓？`,detail,buttons:['取消',noBackup?'确认并移入废纸篓':'移入废纸篓'],cancelId:0,defaultId:0,noLink:true});
      if(reply.response!==1)return {canceled:true};
      take(s,action.token);plan=null;
      operation.kind='trash';operation.source=s;
      const results=[], removed=[], failures=new Map(), diagnosticId=token().slice(0,8);
      const totals={moved:0,bytes:0,failed:0,unprocessed:0};
      let stopped=null,indexNeedsScan=false;
      let lastUpdate=0,lastCount=-1;
      const publishProgress=(force=false)=>{
        const now=Date.now(), count=totals.moved+totals.failed;
        if(count===lastCount||!force&&now-lastUpdate<150)return;
        lastUpdate=now;lastCount=count;
        emit(s,{phase:'trash',count,total:targets.length,moved:totals.moved,
          failed:totals.failed,remaining:targets.length-count,bytes:totals.bytes});
      };
      publishProgress(true);
      const flush=async(gen)=>{
        if(!removed.length)return;
        const batch=removed.splice(0);
        try{await index.removeFromIndex(s.db,gen,batch,p.bulk);}
        catch{indexNeedsScan=true;}
      };
      let rechecked=new Map();
      for(const [i,item] of targets.entries()){
        if(operation.stop){stopped='user';break;}
        if(!isLive(s)){stopped='source_changed';break;}
        const row=item.row;let journal,stage,stageDir,cap,atStage=false,fd,step='check';
        try{
          check(s);
          if(i%48===0){
            await flush(row.gen);
            rechecked=new Map((await index.reviewRows(s.db,targets.slice(i,i+48).map(x=>x.row.id))).map(r=>[r.id,r]));
          }
          const now=rechecked.get(row.id);
          if(!now||now.gen!==row.gen)fail('file_changed');
          if(now.kept)fail('kept');
          if(now.links!==1)fail('hardlink');
          if(now.inventory)fail('unknown_format');
          step='file';fd=await openChecked(s.root,row);
          if(item.backup){
            step='backup';const {raw,digest,portable,portableHash}=item.backup;
            try{
              if(await hashPath(raw)!==digest||portable&&await hashPath(portable)!==portableHash||await hashHandle(fd,()=>!isLive(s))!==digest)fail('backup_verify');
            }catch(e){check(s);s.backups.delete(row.id);fail('backup_verify');}
          }else if(item.state!=='no_backup'){
            step='preview';if(!classify(row.rel)?.preview)fail('needs_backup');
            try{await picture(s,fd,row);}
            catch(e){if(!previewErrors.includes(e.code||e.message))throw e;s.previewFailures.add(row.id);fail('needs_backup');}
          }
          step='file';await same(fd,row);check(s);
          step='journal';cap=token();stageDir=path.join(s.hold,cap);await fs.mkdir(stageDir,{mode:0o700});stage=path.join(stageDir,row.name);journal=path.join(s.hold,cap+'.json');
          await durableJson(journal,{rel:row.rel,id:row.id,name:row.name,fingerprint:row.fingerprint});
          step='stage';check(s);nativeStatus(await native('stage',s.root,row.rel,stageDir,cap,row.fingerprint,statStamp(row.fingerprint)));atStage=true;
          step='verify';check(s);
          const node=await fs.lstat(stage,{bigint:true}), held=await fd.stat({bigint:true}), expected=statStamp(row.fingerprint);
          if(!node.isFile()||statStamp(identity(node))!==expected||statStamp(identity(held))!==expected)fail('file_changed');
          await fd.close();fd=null;check(s);
          step='trash';await shell.trashItem(stage);
          atStage=false; await fs.unlink(journal).catch(()=>{});
          removed.push(row.id);s.backups.delete(row.id);totals.moved++;totals.bytes+=row.size;
          if(!p.bulk||results.length<60)results.push({id:row.id,name:row.name,status:'trashed',bytes:row.size});
        }catch(e){
          const cause=cleanupFailure(e,step);
          let pending=false,restored=false;
          if(stage) pending=await fs.lstat(stage).then(()=>true,error=>!['ENOENT','ENOTDIR'].includes(error.code));
          if(pending && isLive(s)){
            try{nativeStatus(await native('restore',s.root,row.rel,stageDir,cap,row.fingerprint,statStamp(row.fingerprint)));pending=false;restored=true;}catch{}
          }
          if(journal && !pending)await fs.unlink(journal).catch(()=>{});
          totals.failed++;
          const reason=pending?'recovery_needed':step==='trash'&&atStage&&!restored?'trash_state_unknown':cause;
          const key=`${step}:${reason}:${cause}`;
          if(!failures.has(key))failures.set(key,{step,reason,cause,count:0});
          failures.get(key).count++;
          if(!p.bulk||results.length<100)results.push({id:row.id,name:row.name,
            status:!pending&&['file_changed','file_missing','source_changed','different_volume','path_changed','stage_busy','needs_backup','backup_verify','kept','hardlink','unknown_format'].includes(reason)?'skipped':'failed',reason,step,restored});
          if(pending||reason==='trash_state_unknown'||cause==='source_changed'||/^index_[a-z_]+$/.test(cause)){stopped=reason;break;}
        }finally{
          await fd?.close().catch(()=>{});if(stageDir)await fs.rmdir(stageDir).catch(()=>{});
          publishProgress(totals.moved+totals.failed===targets.length);
        }
      }
      publishProgress(true);
      await flush(targets[0].row.gen);
      totals.unprocessed=targets.length-totals.moved-totals.failed;
      const failureSummary=[...failures.values()].sort((a,b)=>b.count-a.count);
      emit(s,{phase:'trash-result',diagnosticId,totals,failures:failureSummary});
      return {results,totals,stopped,indexNeedsScan,diagnosticId,failureSummary,bulk:p.bulk?await index.selectionInfo(s.db,p.bulk):null};
    });
  }
  async function pending(s){
    const result=[];
    for(const file of await fs.readdir(s.hold)){
      const id=/^([a-f0-9]{32})\.json$/.exec(file)?.[1];if(!id)continue;
      try{
        const data=JSON.parse(await fs.readFile(path.join(s.hold,file),'utf8'));
        if(!classify(data.rel)||path.basename(data.rel)!==data.name)continue;
        const staged=await fs.lstat(path.join(s.hold,id,data.name));
        if(staged.isFile()||staged.isSymbolicLink()) result.push({id,name:data.name});
      }catch{}
    }
    return result;
  }
  async function restore(s,id){
    return lock(async()=>{
      if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))fail('invalid_file');
      const journal=path.join(s.hold,id+'.json'), entry=JSON.parse(await fs.readFile(journal,'utf8'));
      if(!classify(entry.rel)||path.basename(entry.rel)!==entry.name||!/^(?:-?\d+:){5}\d+$/.test(entry.fingerprint))fail('path_changed');
      const reply=await dialog.showMessageBox(window(),{type:'warning',message:`恢复 ${short(entry.name)} 到微信原目录？`,detail:'如果原位置已有新文件，不会覆盖。',buttons:['取消','恢复'],cancelId:0,defaultId:0});
      if(reply.response!==1)return {canceled:true};
      check(s);nativeStatus(await native('restore',s.root,entry.rel,path.join(s.hold,id),id,entry.fingerprint,statStamp(entry.fingerprint)));
      await fs.unlink(journal);await fs.rmdir(path.join(s.hold,id)).catch(()=>{});return {restored:true};
    });
  }
  async function analysisRun(s,fn){
    ensureIdle();analysis={};
    try{return await fn();}finally{analysis=null;}
  }
  async function imageFile(s,row,dir,name){
    const fd=await openChecked(s.root,row);
    try{
      const url=await picture(s,fd,row);
      const bytes=thumbnailImage(url);
      if(!bytes?.length)fail('invalid_preview');
      const file=path.join(dir,name);await fs.writeFile(file,bytes,{mode:0o600});return file;
    }finally{await fd.close();}
  }
  async function reference(s,input){
    if(input.id){const row=await find(s,input.id);if(row.kind!=='image')fail('invalid_file');s.reference={id:row.id,name:row.name};}
    else{
      const pick=await dialog.showOpenDialog(window(),{title:'选择一张本机参考图',properties:['openFile'],filters:[{name:'图片',extensions:['jpg','jpeg','png','webp']}]});
      check(s);if(pick.canceled||!pick.filePaths[0])return {canceled:true};
      const fp=pick.filePaths[0], fd=await fs.open(fp,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
      try{
        const stat=await fd.stat();if(!stat.isFile()||stat.size>8*1024**2)fail('invalid_preview');
        const source=await fd.readFile();
        const url=await s.source.decodeStorageImage(source);
        const bytes=thumbnailImage(url);if(!bytes?.length)fail('invalid_preview');
        s.reference={name:path.basename(fp),bytes};
      }finally{await fd.close();}
    }
    return {name:s.reference.name,id:s.reference.id,url:s.reference.bytes?`data:image/png;base64,${s.reference.bytes.toString('base64')}`:null};
  }
  async function thumbnails(s, ids, mode){
    const detail=mode==='detail', limit=detail?480:144;
    if(!Array.isArray(ids)||!ids.length||ids.length>(detail?1:12)||ids.some(id=>!validID(id)))fail('invalid_request');
    if(operation?.kind==='trash'||(s.thumbnailJobs||0)>=4)fail('busy');
    s.thumbnailJobs=(s.thumbnailJobs||0)+1;
    try{
      const results=[];
      for(const id of new Set(ids)){
        check(s);let fd;
        try{
          const row=await find(s,id);
          if(!['image','video','document'].includes(row.kind)||row.inventory)continue;
          fd=await openChecked(s.root,row);
          let bytes, fallback;
          if(row.kind==='image'){
            const image=await previewPicture(s,row,fd);fallback=image.fallback;
            bytes=thumbnailImage(image.url,limit);
          }else{
            const file=path.join(s.root,row.rel);
            if(!nativeThumbnail)continue;
            if(row.kind==='video'){
              if(row.size>2*1024**3||!await inspectStoredVideo(fd,file,row.size))continue;
            }else if(row.size>80*1024**2||!canOpenWechatDocument(row.name))continue;
            bytes=await nativeThumbnail(file,limit);
            if(await fs.realpath(file)!==file)continue;
            await same(fd,row);check(s);
          }
          if(bytes?.length&&bytes.length<=(detail?900000:160000))results.push({id,url:`data:image/png;base64,${bytes.toString('base64')}`,...(fallback&&{fallback})});
        }catch{check(s);}finally{await fd?.close();}
      }
      return {results};
    }finally{s.thumbnailJobs--;}
  }
  async function compare(s,input){
    if(!s.reference)fail('reference_required');
    const ref=s.reference, filters={...(input.filters||{}),kind:'image'};
    return analysisRun(s,()=>intelligence.makeTemp(async(dir)=>{
      const left=ref.id?await imageFile(s,await find(s,ref.id),dir,'reference.png'):path.join(dir,'reference.png');
      if(!ref.id)await fs.writeFile(left,ref.bytes,{mode:0o600});
      const page=await index.list(s.db,filters,s.bulk), results=[];
      let engine=intelligence.config().images;
      if(engine==='off')fail('vision_disabled');
      let compared=false;
      for(let i=0;i<page.rows.length;i+=12){
        check(s);
        const group=[];
        for(const row of page.rows.slice(i,i+12)){
          if(row.id===ref.id)continue;
          try{group.push({row,file:await imageFile(s,row,dir,`${row.id}.png`)});}
          catch{check(s);results.push({...rowUI(row),status:'unknown'});}
        }
        if(!group.length)continue;
        let distances;
        if(engine!=='hash'){
          try{distances=(await intelligence.invoke('compare',[left,...group.map(f=>f.file)])).trim().split(/\r?\n/);}
          catch(error){if(compared||!imageFingerprint||!['vision_failed','vision_unavailable'].includes(error.message))throw error;engine='hash';}
        }
        if(engine==='hash'){
          const ref=imageFingerprint(await fs.readFile(left));
          distances=await Promise.all(group.map(async(f)=>visualDistance(ref,imageFingerprint(await fs.readFile(f.file)))));
        }
        for(const [j,item] of group.entries()){
          const val=distances[j], distance=val!=null&&/^\d+(?:\.\d+)?$/.test(val)?Number(val):NaN;
          const close=engine==='hash'?5:0.45, far=engine==='hash'?18:0.75;
          results.push({...rowUI(item.row),status:Number.isFinite(distance)?distance<=close?'similar':distance>=far?'different':'unknown':'unknown',distance:Number.isFinite(distance)?distance:null});
        }
        compared=true;
        await Promise.all(group.map(f=>fs.unlink(f.file).catch(()=>{})));
      }
      check(s);return {name:ref.name,total:page.total,results,engine};
    }));
  }
  async function publishImageOcr(s, id, recognized) {
    if (!recognized) return;
    try {
      const refs = await query(s.db, `SELECT DISTINCT chat, message FROM storage_refs WHERE gen=(SELECT gen FROM storage_meta LIMIT 1) AND id=${text(id)} AND message IS NOT NULL AND message<>'' LIMIT 4;`);
      for (const ref of refs) onImageOcr({ chatId: ref.chat, id: ref.message, text: recognized });
    } catch { /* search index enrichment is best-effort */ }
  }
  async function inspectImage(s,row,dir){
      if(row.kind!=='image')fail('invalid_file');
      const recognized=(await intelligence.invoke('ocr',[await imageFile(s,row,dir,`${row.id}.png`)])).replace(/\u0000/g,'').trim();
      const sensitiveResult=sensitiveFile(recognized);
      check(s);
      await query(s.db,`INSERT INTO inspections VALUES(${text(row.id)},${+sensitiveResult}) ON CONFLICT(id) DO UPDATE SET protected=excluded.protected;`);
      void publishImageOcr(s, row.id, recognized);
      return {sensitive:sensitiveResult||sensitiveFile(row.name),text:recognized.slice(0,4000)};
  }
  async function inspect(s,id){
    return analysisRun(s,()=>intelligence.makeTemp(async(dir)=>inspectImage(s,await find(s,id),dir)));
  }
  async function inspectBatch(s,input){
    return analysisRun(s,()=>intelligence.makeTemp(async(dir)=>{
      const page=await index.list(s.db,{...input.filters,kind:'image'});
      let checked=0,skipped=0;
      const sensitiveIds=[];
      for(const row of page.rows.filter(r=>!r.inspected).slice(0,12)){
        check(s);
        try{const r=await inspectImage(s,row,dir);checked++;if(r.sensitive)sensitiveIds.push(row.id);}
        catch(err){if(['vision_disabled','vision_unavailable','source_changed'].includes(err.message))throw err;skipped++;}
      }
      return {checked,skipped,sensitiveIds,total:page.total};
    }));
  }
  async function advice(s,input){
    return analysisRun(s,async()=>{
      if(!intelligence)fail('advice_model_unavailable');
      const kind=['image','document','video','other'].includes(input.kind)?input.kind:undefined;
      const offset=Number.isSafeInteger(input.offset)&&input.offset>=0&&input.offset<=1000000?input.offset:0;
      const page=await index.list(s.db,{kind,sort:input.order==='newest'?'newest':undefined,offset});
      const batch=page.rows.slice(0,12),items=batch.filter(r=>!r.inventory),nextOffset=offset+batch.length<page.total?offset+batch.length:null;
      if(!items.length)return {available:page.total,sent:0,analyzed:0,rows:[],skipped:batch.length,nextOffset};
      const target=await intelligence.authorizeAdvice(items.length,()=>isLive(s));
      if(!target)return {canceled:true};
      const payload=await intelligence.makeTemp(async(dir)=>{
        const data=[];let ocrs=0;
        for(const [idx,row] of items.entries()){
          check(s);
          const when=new Date(row.time);
          const meta={ref:idx+1,name:row.name.slice(0,200),kind:row.kind,bytes:row.size,modified:row.time&&Number.isFinite(when.valueOf())?when.toISOString().slice(0,10):null,
            duplicate:row.copies>1,protected:sensitiveRow(row)||!!row.kept};
          // External models receive metadata only. Paths, OCR and original
          // document excerpts are never included in their request.
          if(target.local){
            try{
              if(row.kind==='image'&&ocrs<3&&intelligence.config().ocr!=='off'){
                ocrs++;
                const file=await imageFile(s,row,dir,`advice-${idx}.png`);
                const value=(await intelligence.invoke('ocr',[file],7000)).replace(/\u0000/g,'').trim();
                if(value){meta.excerpt=value.slice(0,450);meta.excerptKind='图片 OCR';void publishImageOcr(s,row.id,value);}
              }else if(row.kind==='document'&&/\.(?:txt|md|csv|tsv)$/i.test(row.name)){
                const fd=await openChecked(s.root,row);
                try{
                  const bytes=Buffer.alloc(Math.min(4096,row.size)),{bytesRead}=await fd.read(bytes,0,bytes.length,0);
                  await same(fd,row);
                  const value=bytes.subarray(0,bytesRead).toString('utf8');
                  if(!/[\x00-\x08\x0e-\x1f\uFFFD]/.test(value)&&value.trim()){meta.excerpt=value.trim().slice(0,450);meta.excerptKind='本机文本摘录';}
                }finally{await fd.close();}
              }
            }catch{check(s);}
          }
          data.push(meta);
        }
        return data;
      });
      check(s);
      const model=await intelligence.analyzeAdvice(target,payload,()=>isLive(s));
      check(s);
      const rows=items.map((r,i)=>({...rowUI(r),basis:payload[i].excerptKind||'文件元数据',
        analysis:model.get(i+1)||null}));
      return { model:target.model.name, local:target.local, available:page.total, sent:items.length, analyzed:model.size, rows,skipped:batch.length-items.length,nextOffset };
    });
  }
  async function dispatch(action,input={}){
    if(!input || typeof input!=='object') fail('invalid_request');
    if(process.platform==='win32'&&['trash','restore'].includes(action))fail('cleanup_unsupported');
    const s=await session(input.connectionId);check(s);
    switch(action){
      case 'start':return start(s);
      case 'cancel':if(job?.s===s){const running=job;Atomics.store(new Int32Array(running.cancel),0,1);running.attribution?.abort();await running.done;}return {};
      case 'stats':{
        const [stats,disk,recovery]=await Promise.all([index.stats(s.db),
          fs.statfs(s.root).then(x=>({total:x.blocks*x.bsize,available:x.bavail*x.bsize})).catch(()=>null),pending(s)]);
        return {...stats,disk,progress:job?.s===s?job.progress:null,lastScan:s.lastScan,pending:recovery,historySupported:!!s.source.supportsStorageHistory};
      }
      case 'attachment-history-start':return startHistory(s,input.auto===true);
      case 'attachment-history-state':return historyState(s);
      case 'attachment-history-pause':s.historyJob?.controller.abort();return {state:'pausing'};
      case 'attachment-history-chats':return {rows:await index.attachmentChats(s.db)};
      case 'attachment-history-file':return fileHistory(s,await find(s,input.id),input.offset,input.verify===true);
      case 'attachment-history-context':{
        const row=await find(s,input.id);
        if(!row.rel.startsWith('msg/file/')||typeof input.chat!=='string'||input.chat.length>512||!/^[a-f0-9]{32}$/.test(input.message||''))fail('invalid_request');
        const [match]=await index.attachmentRecords(s.db,row,0,{chat:input.chat,id:input.message});
        if(!match)fail('message_not_found');
        const result=await s.source.storageHistoryContext?.(match.chat,match.sent,match.id);check(s);
        if(!result)fail('message_not_found');
        return result;
      }
      case 'list':{const {rows,total,bytes}=await index.list(s.db,input.filters||{},s.bulk,validIds(input.selected)?input.selected:[]);return {total,bytes,rows:rows.map(rowUI)};}
      case 'bulk-select':return lock(async()=>{
        if(!validIds(input.exclude||[],1000))fail('invalid_selection');
        const id=token(), selection=await index.createSelection(s.db,id,input.filters||{},input.exclude||[],{token:s.bulk,ids:validIds(input.selected)?input.selected:[]});
        check(s);s.bulk=id;plan=null;return {selection};
      });
      case 'keep-scope':return lock(async()=>{
        if(!input.filters||typeof input.filters!=='object')fail('invalid_request');
        const answer=await dialog.showMessageBox(window(),{type:'question',title:'批量标记保留',message:'保留当前筛选结果中的所有文件？',
          detail:'此操作跨页。已加入清理篮的匹配文件会移出清理篮，不会移动或删除任何文件。',buttons:['取消','标记保留'],defaultId:0,cancelId:0,noLink:true});
        if(answer.response!==1)return {canceled:true};
        check(s);plan=null;
        return index.keepScope(s.db,input.filters,{token:s.bulk,ids:validIds(input.selected)?input.selected:[]});
      });
      case 'bulk-patch':return lock(async()=>{
        if(!validIds(input.include||[])||!validIds(input.exclude||[]))fail('invalid_selection');
        const id=takeBulk(s,input.token),selection=await index.patchSelection(s.db,id,input.include||[],input.exclude||[]);
        check(s);plan=null;return {selection};
      });
      case 'bulk-clear':return lock(async()=>{
        takeBulk(s,input.token);await query(s.db,`DELETE FROM storage_selection WHERE token=${text(s.bulk)};`);s.bulk=null;plan=null;return {};
      });
      case 'thumbnails':return thumbnails(s,input.ids,input.mode);
      case 'lens':if(input.chat!==null&&(typeof input.chat!=='string'||input.chat.length>512))fail('invalid_request');return {rows:await index.lens(s.db,input.chat)};
      case 'lens-dimension':return {rows:await index.lensDimensions(s.db,input.dimension)};
      case 'references':{const row=await find(s,input.id);return {rows:await index.references(s.db,row.id)};}
      case 'intelligence-rules':return analysisRun(s,()=>intelligence.rules(input.prompt,()=>isLive(s)));
      case 'intelligence-advice':return advice(s,input);
      case 'reference':return analysisRun(s,()=>reference(s,input));
      case 'similar':return compare(s,input);
      case 'inspect':return inspect(s,input.id);
      case 'inspect-batch':return inspectBatch(s,input);
      case 'keep':return lock(async()=>{const row=await find(s,input.id);plan=null;
        await query(s.db,input.keep===true?`BEGIN;INSERT OR IGNORE INTO kept VALUES(${text(row.rel)});
          ${s.bulk?`DELETE FROM storage_selection WHERE token=${text(s.bulk)} AND id=${text(row.id)};`:''}COMMIT;`:`DELETE FROM kept WHERE rel=${text(row.rel)};`);
        return { ...(s.bulk&&{selection:await index.selectionInfo(s.db,s.bulk)}) };});
      case 'review':return prepare(s,input);
      case 'backup-choice':return setBackupChoice(s,input);
      case 'backup':return backup(s,input);
      case 'trash':return trash(s,input);
      case 'cleanup-stop':if(operation?.source===s&&['backup','trash'].includes(operation.kind))operation.stop=true;return {};
      case 'restore':return restore(s,input.id);
      case 'match':{
        const row=await find(s,input.id);
        const chat=row.sourceChat||input.chat;
        if(typeof chat!=='string'||!chat||chat.length>512)fail('choose_chat');
        const fd=await openChecked(s.root,row);await fd.close();
        const match=await s.source.matchStorageAsset(chat,row);check(s);
        if(!match)fail('message_not_found');
        await query(s.db,`INSERT OR REPLACE INTO evidence VALUES(${[row.rel,row.fingerprint,chat,match.chatName,match.id].map(text).join(',')});`);
        return {chat:{id:chat,name:match.chatName},messageId:match.id,messages:match.messages};
      }
      case 'chat-options':{const r=await s.source.conversations('all');return {chats:(r.chats||[]).filter(c=>!input.q||String(c.name).toLowerCase().includes(String(input.q).slice(0,100).toLowerCase())).slice(0,100).map(c=>({id:c.id,name:c.name}))};}
      case 'preview':case 'reveal':case 'open-pdf':case 'open-document':case 'open-video':{
        const row=await find(s,input.id);const fd=await openChecked(s.root,row);
        const file=path.join(s.root,row.rel);
        try{
          check(s);
          if(action==='reveal'){shell.showItemInFolder(file);return {};}
          if(action==='open-pdf'||action==='open-document'){
            if(row.inventory||row.kind!=='document'||!canOpenWechatDocument(row.name)||action==='open-pdf'&&!/\.pdf$/i.test(row.name))fail('unsupported_preview');
            if(/\.pdf$/i.test(row.name)){
              const signature=Buffer.alloc(5);await fd.read(signature,0,5,0);if(signature.toString()!=='%PDF-')fail('unsupported_preview');
            }
            await same(fd,row);check(s);if(await shell.openPath(file))fail('system_open_failed');return {};
          }
          if(action==='open-video'&&row.kind!=='video')fail('unsupported_preview');
          if(row.kind==='image')return {...await previewPicture(s,row,fd),kind:'image'};
          if(row.kind==='video'){
            const mime=await inspectStoredVideo(fd,file,row.size);if(!mime)fail('video_incomplete');
            await same(fd,row);check(s);
            if(action==='open-video'){if(await shell.openPath(file))fail('system_open_failed');return {};}
            return {url:videos.grant(s.id,{root:s.root,file,storageFingerprint:row.fingerprint}),kind:'video',mime};
          }
          fail('unsupported_preview');
        }finally{await fd.close();}
      }
      default:fail('invalid_request');
    }
  }
  return {revoke,isBusy:()=>!!operation||!!job,async call(action,input){try{revoke();const data=await dispatch(action,input);
      if(connection().readyAt!==input?.connectionId)fail('source_changed');return {ok:true,...data};
    }catch(e){console.warn?.(`[storage] ${action} failed: ${e?.message||e}`);return {ok:false,code:/^[a-z_]+$/.test(e.code||e.message)?e.code||e.message:'operation_failed'};}}};
}
function registerStorage(options){
  const service=createStorageService(options);
  options.ipcMain.handle('bridge:wx-storage',(event,action,input)=>{
    const frame=event.senderFrame;
    try{if(event.sender!==options.window()?.webContents||frame!==event.sender.mainFrame||fileURLToPath(frame.url)!==options.page)fail('invalid_request');}
    catch{return {ok:false,code:'invalid_request'};}
    return service.call(action,input);
  });
  return service;
}
module.exports={registerStorage,createStorageService};
