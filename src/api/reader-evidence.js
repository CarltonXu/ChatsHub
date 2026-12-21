'use strict';
const {randomUUID}=require('node:crypto');
const {canonicalConversation,conversationIdentity}=require('./conversation-directory');
const {auditResult}=require('./api-audit');
const fail=(message,status)=>Object.assign(new Error(message),{status});
const id=v=>typeof v==='string'&&v.length>0&&v.length<=512&&!/[\x00-\x1f]/.test(v);
const MAX_IMAGE=8*1024*1024;
const hints={source_read_timeout:'来源未及时返回，请稍后重试。',voice_decoder_unavailable:'本机缺少 WhatsApp Ogg/Opus 解码器（FFmpeg）。',voice_too_large:'语音超出本次离线识别的安全大小上限。',conversation_ambiguous:'有多个会话匹配，请确认来源，再使用原始 ID 或微信 MD5 重试。',conversation_lookup_incomplete:'部分来源未就绪或读取不完整，无法确认唯一结果。请检查来源或指定 sourceId 后重试。',source_busy:'本机读取繁忙，请按 Retry-After 重试。',query_busy:'查询队列已满，请减少并发。',voice_busy:'转写繁忙，请减少并发或等待后重试。',voice_model_not_ready:'请在这台 Mac 上确认离线中文语音识别可用，再重试。',voice_transcribe_permission:'请在 macOS 中授权 ChatsHub 使用语音识别。',source_not_ready:'先在 ChatsHub 连接此来源。',source_changed:'请刷新来源和消息，重新取得资源引用。',reference_expired:'请重新读取原消息以获取新的资源引用。',image_key_required:'请在 ChatsHub 配置该账号的图片解码凭据。',image_missing:'本机没有缓存该图片，可以先在原聊天应用中打开。',image_format:'该缓存不是当前支持的可预览图片。',group_snapshot_unavailable:'本机目前无法读取群成员名单。'};
function sendReaderError(res,error){
  const status=error.status||502, code=error.status?error.message:'source_read_failed';
  if(status===429)res.set('Retry-After','5');
  return res.status(status).json(auditResult(res,{ok:false,error:code,...(['conversation_ambiguous','conversation_lookup_incomplete','conversation_not_found'].includes(code)&&error.resolution?error.resolution:{}),...(hints[code]?{hint:hints[code]}:{}),...(status===429?{retryAfterSeconds:5}:{})}));
}
function timeRange(value={}){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['from','until'].includes(k)))throw fail('invalid_time_range',400);
  const {from=0,until=0}=value;
  if(![from,until].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=253402300799)||until&&until<=from)throw fail('invalid_time_range',400);
  return {from,until};
}
function imageMime(b){
  if(b.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'image/png';
  if(b.subarray(0,3).toString('hex')==='ffd8ff')return 'image/jpeg';
  if(['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)))return 'image/gif';
  if(b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'image/webp';
  if(b.toString('ascii',4,8)==='ftyp'&&['avif','avis'].includes(b.toString('ascii',8,12)))return 'image/avif';
  return null;
}
function imageBytes(asset){
  const match=typeof asset?.url==='string'&&/^data:(image\/(?:jpeg|png|gif|webp|avif));base64,([A-Za-z0-9+/=]+)$/.exec(asset.url);
  if(!match)throw fail('image_format',422);
  if(match[2].length>Math.ceil(MAX_IMAGE/3)*4)throw fail('image_too_large',413);
  const bytes=Buffer.from(match[2],'base64');
  if(!bytes.length||bytes.length>MAX_IMAGE)throw fail('image_too_large',413);
  if(imageMime(bytes)!==match[1])throw fail('image_format',422);
  return {mime:match[1],bytes};
}
function createEvidenceRoutes(app,{registry,publicMessage}){
  const references=new Map(),byMessage=new Map(),voice=new WeakMap(),searches=new Map();
  const ttl=15*60*1000;
  let voicesBusy=false,voiceWork=null,imagesBusy=0;
  function remove(ref){const row=references.get(ref);if(row)byMessage.delete(row.key);references.delete(ref);}
  function sweepExpired(now = Date.now()){
    for(const [ref,row] of references)if(row.expires<=now||!row.lease.current())remove(ref);
  }
  function grant(method,sourceId,conversationId,row){
    let lease;
    try{lease=registry.lease(sourceId,method);}catch{return null;}
    const now=Date.now();
    const key=JSON.stringify([method,sourceId,conversationId,row.id]);
    const previous=byMessage.get(key),old=references.get(previous);
    if(old&&old.expires>now&&old.lease.current())return previous;
    if(previous)remove(previous);
    if(references.size>=4096)sweepExpired(now);
    while(references.size>=4096)remove(references.keys().next().value);
    const ref=randomUUID();
    references.set(ref,{lease,key,method,sourceId,conversationId,id:row.id,timestamp:row.timestamp,voiceRef:row.voiceRef,expires:now+ttl});byMessage.set(key,ref);
    return ref;
  }
  function resolve(ref,method){
    const row=references.get(ref);
    if(!row||row.method!==method||row.expires<=Date.now()||!row.lease.current()){if(row)remove(ref);throw fail('reference_expired',404);}
    return row;
  }
  function voiceItem(ref){const row=references.get(ref);return row?.expires>Date.now()&&row.lease.current()?voice.get(row.lease.entry)?.get(row.key):null;}
  function message(row,sourceId,conversationId){
    const out=publicMessage(row);
    if(!id(row.id)||!id(conversationId))return out;
    if(row.type==='image'){
      const ref=grant('readerImage',sourceId,conversationId,row);
      if(ref)out.media={kind:'image',url:`/api/v2/media/${ref}`,expiresInSeconds:ttl/1000};
    }
    if(['ptt','audio','voice'].includes(row.type)){
      const ref=grant('readerVoice',sourceId,conversationId,row);
      if(ref){const saved=voiceItem(ref);out.messageRef=ref;out.voiceTranscriptState=saved?.state||'pending';if(saved?.state==='transcribed')out.voiceTranscript=saved.transcript;}
    }
    return out;
  }
  const json=(res,data)=>res.json(auditResult(res,{ok:true,...data}));
  const route=(method,path,fn)=>app[method]?.(`/api/v2${path}`,async(req,res)=>{try{await fn(req,res);}catch(e){sendReaderError(res,e);}});
  route('get','/media/:mediaRef',async(req,res)=>{
    const target=resolve(req.params.mediaRef,'readerImage');
    if(imagesBusy>=2)throw fail('source_busy',429);
    imagesBusy++;
    try{
      let asset;
      try{asset=await target.lease.run(target.id,target.conversationId,target.timestamp);}
      catch(error){
        const code=error.message;
        if(error.status)throw error;
        if(['image_missing','image_not_loaded','image_reference_missing'].includes(code))throw fail('image_missing',404);
        if(['image_key_required','image_key_invalid'].includes(code))throw fail('image_key_required',503);
        if(code==='image_too_large')throw fail(code,413);
        throw fail('image_format',422);
      }
      if(!asset)throw fail('image_missing',404);
      const {mime,bytes}=imageBytes(asset);
      auditResult(res,{kind:'image',bytes:bytes.length,quality:asset.quality||null});
      res.set('X-Content-Type-Options','nosniff').set('Content-Security-Policy',"sandbox; default-src 'none'");
      if(['original','thumbnail','preview'].includes(asset.quality))res.set('X-ChatsHub-Image-Quality',asset.quality);
      res.type(mime).send(bytes);
    }finally{imagesBusy--;}
  });
  route('post','/query/voice-transcribe',async(req,res)=>{
    const {messageRefs,force=false}=req.body||{};
    if(!Array.isArray(messageRefs)||messageRefs.length<1||messageRefs.length>20||messageRefs.some(r=>typeof r!=='string'||!(/^[a-f0-9-]{36}$/.test(r)))||typeof force!=='boolean'||Object.keys(req.body).some(k=>!['messageRefs','force'].includes(k)))throw fail('invalid_voice_references',400);
    if(voicesBusy||voiceWork)throw fail('voice_busy',429);
    // One request uses a small synchronous slice. Return pending items for the next call.
    const items=[], leases=[], started=Date.now();let processed=0;
    voicesBusy=true;
    try{
      for(const messageRef of new Set(messageRefs)){
        let row;
        try{row=resolve(messageRef,'readerVoice');}catch{items.push({messageRef,state:'failed',error:'reference_expired'});continue;}
        leases.push(row.lease);
        let store=voice.get(row.lease.entry);
        if(!store){store=new Map();voice.set(row.lease.entry,store);}
        const saved=store.get(row.key);
        if(saved&&(!force||saved.state==='transcribed')){
          if(saved.state==='failed'&&['voice_model_not_ready','voice_transcribe_permission','voice_decoder_unavailable'].includes(saved.error))throw fail(saved.error,503);
          items.push({messageRef,...saved,cached:true});continue;
        }
        if(processed>=2||Date.now()-started>=6000){items.push({messageRef,state:'pending'});continue;}
        processed++;
        let timeout;
        const job=(async()=>{
          let item;
          try{
            const result=await row.lease.run(row.id,row.conversationId,row.timestamp,row.voiceRef);
            item={state:'transcribed',transcript:String(result.text).slice(0,16000),durationMs:result.durationMs};
          }catch(error){
            if(error.status)return {error};
            const allowed=['voice_missing','voice_reference_missing','voice_format','voice_transcribe_timeout','voice_transcribe_failed','voice_decode_failed','voice_decode_timeout','voice_too_large','voice_decoder_unavailable','voice_transcribe_permission'];
            const code=error.message==='voice_transcribe_unavailable'?'voice_model_not_ready':allowed.includes(error.message)?error.message:'voice_transcribe_failed';
            item={state:'failed',error:code};
          }
          if(!row.lease.current())return {error:fail('source_changed',409)};
          if(store.size>=512)store.delete(store.keys().next().value);
          store.set(row.key,item);
          return {item};
        })();
        voiceWork=job;
        const release=()=>{if(voiceWork===job)voiceWork=null;};
        void job.then(release,release);
        const out=await Promise.race([job,new Promise(resolve=>{timeout=setTimeout(()=>resolve(null),Math.max(1,8000-(Date.now()-started)));timeout.unref?.();})]).finally(()=>clearTimeout(timeout));
        if(!out){items.push({messageRef,state:'pending'});processed=2;continue;}
        if(out.error)throw out.error;
        if(['voice_model_not_ready','voice_transcribe_permission','voice_decoder_unavailable'].includes(out.item.error))throw fail(out.item.error,503);
        items.push({messageRef,...out.item,cached:false});
      }
      if(leases.some(lease=>!lease.current()))throw fail('source_changed',409);
      json(res,{items,summary:Object.fromEntries(['transcribed','pending','failed'].map(s=>[s,items.filter(i=>i.state===s).length]))});
    }finally{voicesBusy=false;}
  });
  route('get','/sources/:sourceId/conversations/:conversationId/members',async(req,res)=>{
    const {sourceId}=req.params;
    const conversationId=await canonicalConversation(registry,sourceId,req.params.conversationId);
    if(!id(conversationId))throw fail('invalid_conversation_id',400);
    const offset=req.query.offset===undefined?0:Number(req.query.offset),limit=req.query.limit===undefined?100:Number(req.query.limit);
    if(!Number.isInteger(offset)||offset<0||offset>10000||!Number.isInteger(limit)||limit<1||limit>200)throw fail('invalid_page',400);
    const result=await registry.read(sourceId,'groupMembers',conversationId);
    json(res,{sourceId,conversationId,observedAt:new Date().toISOString(),scope:['web_group_metadata','desktop_active_group_roster','desktop_group_roster'].includes(result.scope)?result.scope:'local_group_snapshot',total:result.members.length,nextOffset:offset+limit<result.members.length?offset+limit:null,
      members:result.members.slice(offset,offset+limit).map(({id,name})=>({id,name}))});
  });
  function closeSearch(key){
    const job=searches.get(key);if(!job)return;
    searches.delete(key);clearTimeout(job.timer);job.controller.abort();void job.iterator.return().catch(()=>{});
  }
  let pendingSearches=0;
  route('post','/query/search',async(req,res)=>{
    const body=req.body||{};
    if(body.cursor!==undefined){
      if(!id(body.cursor)||Object.keys(body).length!==1)throw fail('invalid_cursor',400);
      const job=searches.get(body.cursor);
      if(!job?.lease.current()){closeSearch(body.cursor);throw fail('reference_expired',404);}
      return advance(body.cursor,job,res);
    }
    const {sourceId,conversationId,q,limit=40,mode='auto'}=body;
    if(Object.keys(body).some(k=>!['sourceId','conversationId','q','limit','timeRange','mode'].includes(k))||!id(sourceId)||conversationId!==undefined&&!id(conversationId)||!['auto','deep'].includes(mode)||typeof q!=='string'||!q.trim()||q.length>200||q.includes('\0')||!Number.isInteger(limit)||limit<1||limit>100)throw fail('invalid_query',400);
    const range=timeRange(body.timeRange);
    const lease=registry.lease(sourceId,'readerSearch');
    for(const [key,job] of searches)if(!job.lease.current())closeSearch(key);
    if(searches.size+pendingSearches>=2)throw fail('query_busy',429);
    pendingSearches++;
    let controller, iterator;
    try{
      const chatId=conversationId===undefined?undefined:await canonicalConversation(registry,sourceId,conversationId);
      controller=new AbortController();
      const key=randomUUID();
      const options={q:q.trim(),chatId,signal:controller.signal,range,pageSize:limit,checkpointMs:4000};
      const indexed=mode==='auto'?await registry.indexedSearch?.(lease,options):null;
      iterator=indexed||await lease.run(q.trim(),options);
      if(searches.size>=2){controller.abort();await iterator.return();throw fail('query_busy',429);}
      const job={lease,controller,iterator,sourceId};searches.set(key,job);
      pendingSearches--;
      return advance(key,job,res);
    }catch(error){
      pendingSearches--;
      if(iterator){controller?.abort();await iterator.return().catch(()=>{});}
      throw error;
    }
  });
  async function advance(key,job,res){
    if(job.busy)throw fail('query_busy',429);
    job.busy=true;
    clearTimeout(job.timer);
    job.timer=setTimeout(()=>closeSearch(key),15000);job.timer.unref?.();
    try{
      const {value,done}=await job.iterator.next();
      if(!job.lease.current())throw fail('source_changed',409);
      if(!searches.has(key))throw fail('search_timeout',503);
      const nextCursor=!done&&value?.hasMore?key:null;
      const coverage=value?.coverage||{};
      if(!nextCursor)closeSearch(key);
      else{clearTimeout(job.timer);job.timer=setTimeout(()=>closeSearch(key),300000);job.timer.unref?.();}
      const hits=(value?.hits||[]).map(({kind,conversation,message:row})=>({kind,conversation:{id:conversation.id,name:conversation.name,isGroup:!!conversation.isGroup,identity:conversationIdentity(job.lease.entry.provider,conversation.id)},...(row?{message:message(row,job.sourceId,conversation.id)}:{})}));
      json(res,{sourceId:job.sourceId,hits,nextCursor,coverage:{engine:'source',...coverage,mode:'literal',state:coverage.failedConversations||(!nextCursor&&coverage.sourcePartial)?'partial':nextCursor?'in_progress':'complete'}});
    }catch(error){const timedOut=job.controller.signal.aborted;closeSearch(key);if(error?.message==='source_changed'||!job.lease.current())throw fail('source_changed',409);if(timedOut&&!error.status)throw fail('search_timeout',503);throw error;}
    finally{job.busy=false;}
  }
  return {message};
}
module.exports={createEvidenceRoutes,sendReaderError,timeRange,imageMime,MAX_IMAGE};
