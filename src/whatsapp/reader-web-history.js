'use strict';
const MAX_WEB_PAGE_WINDOW=5000;
const fail=(message,status)=>Object.assign(new Error(message),{status});
async function bounded(run,ms=11000){
  let timer;
  try{return await Promise.race([Promise.resolve().then(run),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('source_read_timeout',503)),ms);timer.unref?.();})]);}
  finally{clearTimeout(timer);}
}
const owner=row=>row.fromMe?row.to:row.from;
const messageId=row=>row.id?._serialized;
async function* searchWebHistory({client,current,q,chatId,signal,range={},pageSize,normalize}){
  const live=()=>{signal?.throwIfAborted();if(current()!==client)throw new Error('source_changed');};
  if(!client||typeof client.searchMessages!=='function')throw fail('capability_unavailable',501);
  let scanned=0,returned=0,previous='';
  for(let page=0;;page++){
    live();
    const rows=await bounded(()=>client.searchMessages(q,{page,limit:pageSize,...(chatId?{chatId}:{})}));
    live();
    if(!Array.isArray(rows))throw fail('source_read_failed',502);
    const signature=JSON.stringify(rows.map(messageId));
    const repeated=page>0&&signature===previous;
    previous=signature;
    const hits=[];
    if(!repeated)for(const row of rows){
      scanned++;const id=owner(row),ts=row.timestamp;
      if(!id||!messageId(row)||(chatId&&id!==chatId)||(range.from&&!(ts>=range.from))||(range.until&&!(ts>0&&ts<range.until)))continue;
      live();
      const hit=await normalize(row,id);
      live();if(hit)hits.push(hit);
    }
    returned+=hits.length;
    const hasMore=!repeated&&rows.length>=pageSize;
    yield {hits,hasMore,coverage:{scope:'web_search_available',sourcePartial:true,scanned,returnedSoFar:returned,...(repeated?{reason:'web_pagination_stalled'}:{})}};
    if(!hasMore)break;
  }
}
module.exports={MAX_WEB_PAGE_WINDOW,bounded,searchWebHistory};
