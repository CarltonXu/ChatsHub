'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {exportRecord,writeAsset,imageFromData,describeMediaReason}=require('../archive/conversation-archive');
const {assetFolder,assetPattern,assetRelativePath,assetSha256,fileHash,hash,marker,openRecoverableStore,regular,safeDirectory,snapshot,sql,verifySnapshot}=require('./store');
const {publish}=require('./viewer');
const allTypes=['text','image','video','audio','document','other'];
const seconds=()=>Math.floor(Date.now()/1000);
const day=(ts,zone)=>{if(!ts)return '未注明日期';if(!dayFormats.has(zone))dayFormats.set(zone,new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}));return dayFormats.get(zone).format(new Date(ts*1000));};
const stamp=()=>new Date().toISOString();
const ticks=48*3600;
const mediaLocks=new Map();
const dayFormats=new Map();
function errorText(e){
  if(['ENOSPC','EDQUOT'].includes(e?.code))return '目标磁盘空间不足。';
  if(['ENOENT','ENOTDIR','ESTALE','EACCES','EPERM','EIO'].includes(e?.code))return '档案目录、磁盘或权限不可用。';
  return /^[\p{Script=Han}\p{P}\p{N}\p{Zs}A-Za-z／]+$/u.test(e?.message||'')?e.message.slice(0,240):'归档操作未完成，请检查来源与目录。';
}
async function saveMedia(store,asset,signal,category){
  if(asset?.dataUrl)asset=imageFromData(asset.dataUrl);
  const folder=assetFolder(category);
  const id=randomUUID(), dir=path.join(store.root,folder);await safeDirectory(dir);await marker(store.root,store.id);
  const result=await writeAsset(store.root,`pending-${id}`,asset,128*1024**2,signal,folder);
  const temp=path.join(store.root,result.path), filename=`${result.sha256}${path.extname(temp)}`, file=`${folder}/${filename}`;
  const target=path.join(dir,filename), previous=mediaLocks.get(target);
  let release;const lock=new Promise(r=>{release=r;});mediaLocks.set(target,lock);
  try {
    await previous;signal.throwIfAborted();await marker(store.root,store.id);
    if(await regular(target,true)){
      const existing=await fileHash(target,signal);
      if(existing.sha256===result.sha256)return {file,bytes:0};
    }
    const handle=await fs.open(temp,'r');try{await handle.sync();}finally{await handle.close();}
    await fs.rename(temp,target);return {file,bytes:result.bytes};
  }finally{await fs.unlink(temp).catch(()=>{});release();if(mediaLocks.get(target)===lock)mediaLocks.delete(target);}
}
async function migrateTypedAssetFolders(store,signal){
  const [done]=await store.q("SELECT 1 FROM meta WHERE key='typed-asset-folders-v1';");
  if(done)return;
  const rows=await store.q("SELECT DISTINCT asset,json_extract(payload,'$.category') category FROM messages WHERE asset IS NOT NULL AND asset NOT LIKE '%/%' AND json_extract(payload,'$.category') IN ('document','audio');");
  if(!rows.length){await store.write("INSERT OR IGNORE INTO meta VALUES('typed-asset-folders-v1','1');");return;}
  const shared=new Set((await store.q("SELECT DISTINCT asset FROM messages WHERE asset IS NOT NULL AND asset NOT LIKE '%/%' AND coalesce(json_extract(payload,'$.category'),'') NOT IN ('document','audio');")).map(r=>r.asset));
  const statements=[];
  for(const {asset,category} of rows){
    signal.throwIfAborted();
    if(!assetPattern.test(asset)||asset.includes('/'))continue;
    const folder=assetFolder(category), srcDir=path.join(store.root,'media'), dstDir=path.join(store.root,folder);
    await safeDirectory(srcDir,true);await safeDirectory(dstDir,true);await marker(store.root,store.id);
    const src=path.join(srcDir,asset), dst=path.join(dstDir,asset), next=`${folder}/${asset}`;
    if(await regular(dst,true)){
      if(!shared.has(asset)&&await regular(src,true))await fs.unlink(src).catch(()=>{});
    }else if(await regular(src,true)){
      if(shared.has(asset)){const tmp=`${dst}.${randomUUID()}.tmp`;try{await fs.copyFile(src,tmp);await fs.rename(tmp,dst);}finally{await fs.unlink(tmp).catch(()=>{});}}
      else await fs.rename(src,dst);
    }else continue;
    statements.push(`INSERT OR IGNORE INTO dirty SELECT chat,day FROM messages WHERE asset=${sql(asset)} AND json_extract(payload,'$.category')=${sql(category)}; UPDATE messages SET asset=${sql(next)} WHERE asset=${sql(asset)} AND json_extract(payload,'$.category')=${sql(category)};`);
  }
  await store.write(`${statements.join('\n')}\n${statements.length?"INSERT OR REPLACE INTO meta VALUES('pending','1');\n":''}INSERT OR IGNORE INTO meta VALUES('typed-asset-folders-v1','1');`);
}
async function checkAssets(store,deep,signal,onPhase){
  let last='', removed=0;
  for(;;){
    const rows=await store.q(`SELECT DISTINCT asset FROM messages WHERE asset>${sql(last)} ORDER BY asset LIMIT 128;`);
    if(!rows.length)break;
    for(const {asset} of rows){
      signal.throwIfAborted();last=asset;
      const rel=assetRelativePath(asset), expected=assetSha256(asset), file=rel?path.join(store.root,...rel.split('/')):null;
      if(rel)await safeDirectory(path.join(store.root,rel.split('/')[0]),true);
      const exists=file&&await regular(file,true);
      if(exists&&(!deep||(await fileHash(file,signal)).sha256===expected))continue;
      await store.write(`INSERT OR IGNORE INTO dirty SELECT chat,day FROM messages WHERE asset=${sql(asset)}; UPDATE messages SET asset=NULL,reason='归档附件缺失或损坏，等待从来源补齐',retry=0 WHERE asset=${sql(asset)}; INSERT OR REPLACE INTO meta VALUES('pending','1');`);removed++;
    }
  }
  if(removed)onPhase('checking',`发现 ${removed} 个缺失或损坏的附件文件。`);
}
async function runArchive(plan,task,{source,valid,signal,notify=()=>{},waitForForeground=async()=>{}, publishInterval=15000, clock=Date.now}){
  const check=()=>{signal.throwIfAborted();if(source&&!valid()) throw new Error('连接已切换，已保存的批次可以续跑。');};
  const phase=(name,detail)=>{task.phase=name;task.detail=detail;task.updatedAt=stamp();notify(task);};
  task.children=[];
  const cutoff=seconds();
  let selected=plan.chats.filter(c=>!task.retryChats||task.retryChats.includes(c.id));
  task.totalChats=selected.length;
  task.completedChats=0;
  task.range={from:plan.from,until:cutoff,types:[...plan.types],media:plan.media,chats:plan.chats.map(({id,name})=>({id,name}))};
  phase('checking','检查档案和附件');
  const {store,recovery}=await openRecoverableStore(plan.root,plan.id,{signal,mayRebuild:()=>!!source&&valid()});
  if(plan.media&&source){
    check();
    const [upgraded]=await store.q("SELECT 1 FROM meta WHERE key='original-downloads-v3';");
    if(!upgraded)await store.write(`UPDATE messages SET retry=0 WHERE asset IS NULL AND (
      reason IN (${['media_format','image_wxgf','image_format'].map(code=>sql(describeMediaReason(code))).join(',')})
      ${plan.provider==='whatsapp'?`OR (reason=${sql(describeMediaReason('media_unsupported'))} AND json_extract(payload,'$.category')='other')`:''}
      ); INSERT OR IGNORE INTO meta VALUES('original-downloads-v3','1');`);
    const [upgradedAttachments]=await store.q("SELECT 1 FROM meta WHERE key='original-downloads-v4';");
    if(!upgradedAttachments){
      const retryCodes=['voice_unsupported','media_unsupported','document_changed',...(process.platform==='win32'?['image_missing','document_missing']:[])];
      await store.write(`UPDATE messages SET retry=0 WHERE asset IS NULL AND reason IN (${retryCodes.map(code=>sql(describeMediaReason(code))).join(',')}); INSERT OR IGNORE INTO meta VALUES('original-downloads-v4','1');`);
    }
    const [upgradedAudioRetries]=await store.q("SELECT 1 FROM meta WHERE key='original-downloads-v5';");
    if(!upgradedAudioRetries){
      const retryAudioReasons=['source_busy','voice_reference_missing'].map(code=>sql(describeMediaReason(code))).join(',');
      await store.write(`UPDATE messages SET retry=0 WHERE asset IS NULL AND json_extract(payload,'$.category')='audio' AND reason IN (${retryAudioReasons}); INSERT OR IGNORE INTO meta VALUES('original-downloads-v5','1');`);
    }
  }
  if(recovery){
    task.recovery=recovery;
    task.recoveryNote=recovery.kind==='snapshot'?'已自动恢复缺失主库，继续从快照位置补录。快照之后且来源已不存在的记录无法补回。':'主库和快照均不可用，正在根据原计划重建。只能补回来源仍可读取的记录。';
    phase('checking',task.recoveryNote);
  }
  if(recovery){selected=plan.chats;task.totalChats=selected.length;}
  if(recovery?.kind==='rebuild')task.warning='已从本机可读来源重建；无法确认旧档案全部补回。';
  let lastPublish=null;
  async function publishCheckpoint(force=false, verify=false) {
    if(!force && lastPublish!==null && clock()-lastPublish<publishInterval)return;
    const pending=await store.q("SELECT 1 pending FROM meta WHERE key='pending' LIMIT 1;");
    if(!force&&!pending.length)return;
    phase('publishing','更新可浏览的离线档案');
    try {
      await publish(store,plan.name,{signal,verify,timezone:plan.zone});
      await store.write("DELETE FROM meta WHERE key='pending';");
      lastPublish=clock();
      task.published=true;
      task.publishedAt=lastPublish;
      delete task.publishError;
      notify(task);
    } catch(e) {
      signal.throwIfAborted();
      lastPublish=clock();
      task.publishError=errorText(e);
      notify(task);
    }
  }
  function committed(){task.dataSaved=true;notify(task);}
  if(task.mode==='repair')await verifySnapshot(store.file,plan.id);
  await migrateTypedAssetFolders(store,signal);
  // An interrupted publication is replayed before any source access.
  const pending=await store.q("SELECT 1 pending FROM meta WHERE key='pending' LIMIT 1;");
  if(recovery?.kind!=='rebuild'&&(recovery||pending.length||task.mode==='repair'||!await regular(path.join(plan.root,'index.html'),true))){
    await publishCheckpoint(true,task.mode==='repair'?'deep':true);
    if(pending.length)task.dataSaved=true;
    // A placeholder entry is not the first publication of actual messages.
    if(!pending.length)lastPublish=null;
  }
  await checkAssets(store,task.mode==='repair',signal,phase);
  if(task.mode==='repair'||task.retryChats)await store.write("UPDATE messages SET retry=0 WHERE reason IS NOT NULL;");
  for(const chat of selected){
    signal.throwIfAborted(); const entry={id:chat.id,name:chat.name,status:'running',added:0,updated:0,attachments:0,attachmentChecked:0,attachmentFailed:0,attachmentQueued:0,bytes:0,read:0,skipped:0,issues:[]};task.children.push(entry);
    await store.write(`INSERT INTO chats(id,name) VALUES(${sql(chat.id)},${sql(chat.name)}) ON CONFLICT(id) DO UPDATE SET name=excluded.name;`);
    const [meta]=await store.q(`SELECT * FROM chats WHERE id=${sql(chat.id)};`);
    // Never remove an archived row based on upstream absence. Coverage is a read checkpoint, not a mirror.
    const from=meta.covered==null?plan.from:Math.max(plan.from,Math.min(cutoff,meta.covered)-ticks);
    entry.from=from;entry.until=cutoff;
    if(!source){entry.status='waiting';entry.note='原账号未连接，暂不能补录消息或原件。';task.completedChats++;notify(task);continue;}
    const avatarCache=new Map();
    async function archiveAvatar(url){
      if(typeof url!=='string'||url.length>512*1024)return null;
      const image=imageFromData(url);if(!image)return null;
      const id=`a${hash(image.bytes)}`, relative=`avatars/${id}.${image.ext}`;
      if(!await regular(path.join(store.root,relative),true)){
        try{await writeAsset(store.root,id,image,512*1024,signal,'avatars');}
        catch(error){check();if(!await regular(path.join(store.root,relative),true))return null;}
      }
      return relative;
    }
    async function consume(bounds,repairOnly=false){
      let scanned=0,unstable=0;const adapter=source.open(chat.id,{...bounds,signal,includeMedia:plan.media});
      try {
        if(!repairOnly){
          phase('reading',`核对 ${chat.name} 的消息范围`);
          entry.total=await adapter.countArchiveRows?.().catch(()=>null)??null;
          check();
          notify(task);
        }
        for await(const batch of adapter.pages()){
          await waitForForeground(signal);check();scanned+=batch.length;
          if(repairOnly)entry.repairRead=(entry.repairRead||0)+batch.length;else entry.read+=batch.length;
          const rows=[];
          const prior=new Map();
          const ids=new Set();
          const noteSkipped=(record,reason)=>{
            unstable++;
            entry.skipped++;
            if(entry.issues.length<12)entry.issues.push({sender:String(record.senderName||'未知发送人').slice(0,100),timestamp:record.timestamp||null,text:String(record.body||'').slice(0,160),reason});
          };
          for(const m of batch){
            const r=exportRecord(m,{...bounds,types:repairOnly?allTypes:plan.types});
            if(!r){if((m.timestamp==null||m.timestamp<=0)&&!bounds.from&&!repairOnly)noteSkipped(m,'缺少可用的消息时间');continue;}
            if(r.category==='document'){
              const filename=m.attachment?.name||m.filename||(typeof m.archiveFile==='string'?path.basename(m.archiveFile):'');
              if(typeof filename==='string'&&filename.trim())r.attachment={name:filename.trim().slice(0,300)};
            }
            if(!r.sourceMessageId||String(m.id).length>512){noteSkipped(m,'缺少可靠的消息标识');continue;}
            if(ids.has(r.sourceMessageId))continue;
            ids.add(r.sourceMessageId);
            const expectsMedia=['image','video','audio','document'].includes(r.category)||m.hasMedia||r.type==='sticker';
            if(!plan.media&&expectsMedia)r.mediaOmitted=true;
            rows.push({m,r,id:r.sourceMessageId,expectsMedia});
          }
          if(!rows.length){phase('reading',`读取 ${chat.name}`);continue;}
          const knownRows=idList=>store.q(`SELECT id,ts,asset,assetkey,reason,retry,digest,day,json_extract(payload,'$.avatarPath') avatarPath FROM messages WHERE chat=${sql(chat.id)} AND id IN (${idList.map(sql).join(',')});`);
          for(const row of await knownRows(rows.map(r=>r.id)))prior.set(row.id,row);
          if(plan.provider==='whatsapp'){
            const reused=[];
            for(const row of rows){
              const stored=prior.get(row.id);
              if(row.id.startsWith('local:')&&stored&&stored.ts!==row.r.timestamp){
                row.id=`${row.id}:at:${row.r.timestamp??'undated'}`;
                row.r.sourceMessageId=row.id;
                reused.push(row.id);
              }
            }
            if(reused.length)for(const row of await knownRows(reused))prior.set(row.id,row);
          }
          const early=[];
          if(!repairOnly){
            // Commit text before resolving media so a slow attachment cannot hide the first batch.
            for(const {r,id,expectsMedia} of rows){
              if(prior.has(id))continue;
              const payload=JSON.stringify(r), digest=hash(payload), label=day(r.timestamp,plan.zone);
              const reason=plan.media&&expectsMedia?'附件等待处理':null;
              const row={id,asset:null,assetkey:null,reason,retry:0,digest,day:label};
              early.push(row);
              row.payload=payload; row.ts=r.timestamp;
            }
            if(early.length){
              await store.write(`${early.map(r=>`INSERT INTO messages VALUES(${[chat.id,r.id,r.ts,r.day,r.digest,r.payload,null,null,r.reason,0].map(sql).join(',')}); INSERT OR IGNORE INTO dirty VALUES(${sql(chat.id)},${sql(r.day)});`).join('\n')} INSERT OR REPLACE INTO meta VALUES('pending','1');`);
              for(const r of early)prior.set(r.id,r);
              entry.added+=early.length;
              committed();
              await publishCheckpoint();
            }
          }
          if(!repairOnly&&(adapter.avatarsFor||adapter.avatarFor||rows.some(({m})=>m.avatarUrl))){
            const candidates=new Map();
            for(const {m,id} of rows){
              const key=m.senderId||m.author||m.archiveAvatarPath||(m.fromMe?'self':null);
              if(key&&!avatarCache.has(key)&&!prior.get(id)?.avatarPath)candidates.set(key,m);
            }
            const entries=[...candidates];
            if(adapter.avatarsFor){
              for(let i=0;i<entries.length;i+=40){
                const batch=entries.slice(i,i+40), photos=await adapter.avatarsFor(batch.map(([key])=>key)).catch(()=>null);
                check();
                for(const [key,m] of batch)avatarCache.set(key,await archiveAvatar(Object.hasOwn(photos||{},key)?photos[key]:m.avatarUrl));
              }
            }else{
              for(const [key,m] of entries){
                const photo=m.avatarUrl||(adapter.avatarFor?await adapter.avatarFor(m).catch(()=>null):null);
                check();avatarCache.set(key,await archiveAvatar(photo));
              }
            }
            for(const {m,r,id} of rows){
              const key=m.senderId||m.author||m.archiveAvatarPath||(m.fromMe?'self':null);
              const avatar=avatarCache.get(key)||prior.get(id)?.avatarPath;
              if(avatar)r.avatarPath=avatar;
            }
            while(avatarCache.size>4096)avatarCache.delete(avatarCache.keys().next().value);
          }
          for(const row of rows){
            const previous=prior.get(row.id);
            if(previous?.avatarPath&&!row.r.avatarPath)row.r.avatarPath=previous.avatarPath;
            const reference=row.m.archiveFile||row.m.exportAsset;
            row.assetkey=reference?hash(JSON.stringify(reference)):null;
            row.sameAsset=!previous?.assetkey||!row.assetkey||row.assetkey===previous.assetkey;
            row.attemptMedia=plan.media&&(repairOnly||row.expectsMedia)&&
              (!repairOnly||(previous?.reason&&previous.retry<=cutoff))&&
              (!row.sameAsset||(!previous?.asset&&(previous?.retry||0)<=cutoff));
            if(row.attemptMedia)entry.attachmentQueued++;
          }
          notify(task);
          for(let i=0;i<rows.length;i+=2){
            await waitForForeground(signal);check();
            const changes=await Promise.allSettled(rows.slice(i,i+2).map(async({m,r,id,assetkey,sameAsset,attemptMedia})=>{
              const before=prior.get(id);
              if(repairOnly&&(!before||!before.reason||before.retry>cutoff))return null;
              const payload=JSON.stringify(r), digest=hash(payload), label=day(r.timestamp,plan.zone);
              let asset=sameAsset?before?.asset||null:null, reason=sameAsset?before?.reason||null:null, retry=sameAsset?before?.retry||0:0;
              let bytes=0, checked=0, saved=0, failed=0;
              if(!sameAsset&&!plan.media)reason='原件发生变化，当前计划不保存附件';
              if(attemptMedia){
                phase('media',`保存 ${chat.name} 的附件`);
                checked=1;
                try{
                  const result=await saveMedia(store,await adapter.media({...m,...r}),signal,r.category);
                  asset=result.file;reason=null;retry=0;saved=1;bytes=result.bytes;
                }catch(e){
                  check();
                  if(['ENOSPC','EDQUOT','EIO','EROFS','EACCES','EPERM'].includes(e.code))throw e;
                  reason=describeMediaReason(e.code||e.message);retry=cutoff+86400;failed=1;
                }
              }
              const visibleChange=digest!==before.digest||asset!==before.asset||reason!==before.reason;
              const statements=[];
              if(visibleChange){
                statements.push(`INSERT OR IGNORE INTO dirty VALUES(${sql(chat.id)},${sql(label)});`);
                if(before.day!==label)statements.push(`INSERT OR IGNORE INTO dirty VALUES(${sql(chat.id)},${sql(before.day)});`);
              }
              if(visibleChange||retry!==before.retry||(assetkey||before.assetkey)!==before.assetkey){
                statements.push(`INSERT OR REPLACE INTO messages VALUES(${[chat.id,id,r.timestamp,label,digest,payload,asset,assetkey||before.assetkey||null,reason,retry].map(sql).join(',')});`);
              }
              return {statements,checked,saved,failed,bytes,updated:visibleChange&&!early.includes(before)?1:0};
            }));
            const rejected=changes.find(r=>r.status==='rejected');
            if(rejected)throw rejected.reason;
            check();
            const results=changes.map(r=>r.value).filter(Boolean), statements=results.flatMap(r=>r.statements);
            if(statements.length){
              await store.write(`${statements.join('\n')} INSERT OR REPLACE INTO meta VALUES('pending','1');`);
              for(const r of results){entry.updated+=r.updated;entry.attachments+=r.saved;entry.attachmentChecked+=r.checked;entry.attachmentFailed+=r.failed;entry.bytes+=r.bytes;}
              committed();
              await publishCheckpoint();
            }
          }
          phase('reading',`已读取 ${chat.name} · ${entry.read} 条`);
        }
        check();return {unstable,coverage:repairOnly?null:await adapter.coverage(scanned)};
      }finally{await adapter.close();}
    }
    try{
      check();
      // Retry old missing media in a bounded batch, independent of the new-message cursor.
      if(plan.media){
        const repairs=await store.q(`SELECT DISTINCT ts FROM messages WHERE chat=${sql(chat.id)} AND reason IS NOT NULL AND retry<=${cutoff} AND ts<${from} ORDER BY ts LIMIT 24;`);
        for(const {ts} of repairs){await consume({from:ts,until:ts+1},true);await store.write(`UPDATE messages SET retry=${cutoff+86400} WHERE chat=${sql(chat.id)} AND ts=${sql(ts)} AND reason IS NOT NULL AND retry<=${cutoff};`);}
      }
      const {unstable,coverage}=await consume({from,until:cutoff});check();
      entry.note=unstable?`${unstable} 条记录缺少可靠标识或时间，未推进覆盖位置。`:coverage.reason||'';
      entry.status=coverage.complete&&!unstable?'done':'partial';
      const lower=entry.status==='done'?cutoff:meta.covered;
      await store.write(`UPDATE chats SET covered=${sql(lower)},first=(SELECT min(ts) FROM messages WHERE chat=${sql(chat.id)}),last=(SELECT max(ts) FROM messages WHERE chat=${sql(chat.id)}),note=${sql(entry.note)} WHERE id=${sql(chat.id)}; INSERT OR REPLACE INTO meta VALUES('pending','1');`);
    }catch(e){signal.throwIfAborted();entry.status='failed';entry.note=errorText(e);
      if(valid())await store.write(`UPDATE chats SET note=${sql(entry.note)} WHERE id=${sql(chat.id)}; INSERT OR REPLACE INTO meta VALUES('pending','1');`);
    }
    Object.assign(entry,(await store.q(`SELECT min(ts) first,max(ts) last,count(*) stored,sum(CASE WHEN reason IS NOT NULL THEN 1 ELSE 0 END) missing FROM messages WHERE chat=${sql(chat.id)};`))[0]);
    task.completedChats++;
    notify(task);
  }
  await publishCheckpoint(true,task.mode==='repair'?'deep':true);
  if(task.publishError){task.status='partial';task.detail=`网页待更新：${task.publishError}`;return;}
  try{await snapshot(store,Date.now(),signal);}catch(e){signal.throwIfAborted();task.warning=`档案可浏览，数据库快照未生成：${errorText(e)}`;}
  task.status=task.children.every(c=>c.status==='done'&&!c.missing)&&!task.warning?'done':'partial';
  task.detail=task.status==='done'?'已发布离线档案':'已发布可用档案；请查看会话缺口、附件和快照状态。';
}
module.exports={runArchive,allTypes,errorText};
