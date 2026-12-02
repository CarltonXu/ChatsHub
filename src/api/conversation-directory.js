'use strict';
const {createHash}=require('node:crypto');
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const validId=value=>typeof value==='string'&&value.trim().length>0&&value.length<=512&&!/[\x00-\x1f]/.test(value);
const md5=id=>createHash('md5').update(id,'utf8').digest('hex');
const isMd5=id=>/^[a-f0-9]{32}$/i.test(id);

function conversationIdentity(provider,id){
  return provider==='wechat'?{nativeId:id,md5:md5(id)}:{nativeId:id};
}

async function canonicalConversation(registry,sourceId,id){
  if(!validId(id))throw fail('invalid_conversation_id');
  if(!isMd5(id)||registry.describe(sourceId)?.provider!=='wechat')return id;
  const lease=registry.lease(sourceId,'resolveConversation');
  try{return await lease.run(id);}
  catch(error){if(error?.message==='conversation_ambiguous')throw fail(error.message,409);throw error;}
}

const compare=(a,b)=>a<b?-1:a>b?1:0;
const order=(a,b)=>(b.lastMessageTime||0)-(a.lastMessageTime||0)||compare(a.sourceId,b.sourceId)||compare(a.id,b.id);
const fields={recent:['limit','offset'],contacts:['q','type','limit','offset'],groups:['q','limit','offset'],resolve:['q']};
function parameters(query,mode){
  if(Object.keys(query).some(key=>key!=='sourceId'&&!fields[mode].includes(key)))throw fail('unknown_parameter');
  const {sourceId,q='',type='all'}=query;
  if((sourceId!==undefined&&!validId(sourceId))||typeof q!=='string'||q.length>512||!['all','user','group'].includes(type)||(mode==='resolve'&&!validId(q)))throw fail('invalid_query');
  const integer=(key,fallback,min,max)=>{
    const value=query[key];if(value===undefined)return fallback;
    if(typeof value!=='string'||!/^\d{1,7}$/.test(value)||Number(value)<min||Number(value)>max)throw fail('invalid_page');
    return Number(value);
  };
  return {sourceId,needle:q.trim().toLowerCase(),kind:mode==='groups'||type==='group'?'group':type==='user'?'direct':'all',
    limit:integer('limit',50,1,200),offset:integer('offset',0,0,1000000)};
}
function matchRank(row,needle){
  const ids=[row.id,row.identity.md5].filter(Boolean).map(v=>v.toLowerCase());
  const names=[row.name,row.nickname,row.remark].filter(Boolean).map(v=>v.toLowerCase());
  if(ids.includes(needle))return 3;
  if(names.includes(needle))return 2;
  if([row.id.toLowerCase(),...names].some(v=>v.includes(needle)))return 1;
  return 0;
}
function createConversationDirectory(registry){
  let active=0;
  return mode=>async(req)=>{
    const {sourceId,needle,kind,limit,offset}=parameters(req.query,mode);
    const scoped=()=>registry.list().filter(s=>sourceId===undefined||s.id===sourceId);
    const sources=scoped();
    if(sourceId!==undefined&&!sources.length)throw fail('source_not_found',404);
    if(active>=2)throw fail('query_busy',429);
    active++;
    try{
      const coverage=[],batches=[];
      for(const source of sources){
        const state={sourceId:source.id,provider:source.provider,mode:source.mode};
        try{
          const lease=registry.lease(source.id,'readerConversations');
          const result=await lease.run({names:!!needle,kind,through:offset+limit});
          if(!result?.ok||!Array.isArray(result.chats))throw fail(result?.error==='source_busy'?'source_busy':'source_read_failed',result?.error==='source_busy'?429:502);
          const unique=new Map();
          for(const row of result.chats){
            if(!validId(row?.id)||unique.has(row.id))continue;
            const isGroup=Boolean(row.isGroup);
            if(kind!=='all'&&isGroup!==(kind==='group'))continue;
            const lastMessageTime=Number.isFinite(row.lastMessageTime)&&row.lastMessageTime>0?row.lastMessageTime:null;
            if(mode==='recent'&&!lastMessageTime)continue;
            const text=(value)=>typeof value==='string'?value.trim().slice(0,512):'';
            const item={...state,id:row.id,identity:conversationIdentity(source.provider,row.id),name:text(row.name)||row.id,isGroup,lastMessageTime};
            const rank=needle?matchRank({...item,nickname:text(row.nickname),remark:text(row.remark)},needle):0;
            if(needle&&!rank)continue;
            unique.set(row.id,{item,rank});
          }
          batches.push({lease,state,result,rows:[...unique.values()]});
        }catch(error){
          if(sourceId!==undefined)throw error;
          coverage.push({...state,state:'unavailable',error:error.status?error.message:'source_read_failed'});
        }
      }
      const all=[];
      for(const {lease,state,result,rows} of batches){
        if(!lease.current()){
          if(sourceId!==undefined)throw fail('source_changed',409);
          continue; // Never disclose results from a source unshared in flight.
        }
        all.push(...rows);
        coverage.push({...state,state:result.partial?'partial':'complete',...(result.cached?{scope:'local_cache'}:{}),scanned:result.chats.length,matched:rows.length});
      }
      const current=scoped(),visible=new Set(current.map(s=>s.id));
      const detail=coverage.filter(row=>visible.has(row.sourceId));
      const complete=detail.length===sources.length&&detail.length===current.length&&detail.every(row=>row.state==='complete');
      const scope={scope:sourceId?'source':'shared_sources',catalog:'local_visible_conversations',state:complete?'complete':'partial',sources:detail};
      all.sort((a,b)=>mode==='resolve'?(b.rank-a.rank||order(a.item,b.item)):order(a.item,b.item));
      if(mode==='resolve'){
        const best=all[0]?.rank;
        const matching=all.filter(row=>row.rank===best).map(({item})=>({...item,conversationId:item.id}));
        const candidates=matching.slice(0,20),summary={coverage:scope,candidates,total:matching.length};
        if(matching.length>1)throw Object.assign(fail('conversation_ambiguous',409),{resolution:summary});
        if(!complete)throw Object.assign(fail('conversation_lookup_incomplete',503),{resolution:summary});
        if(!matching.length)throw Object.assign(fail('conversation_not_found',404),{resolution:summary});
        const [conversation]=matching;
        return {sourceId:conversation.sourceId,conversationId:conversation.id,conversation,match:best===3?'identity':best===2?'name':'partial_name_or_id',coverage:scope};
      }
      return {sourceId:sourceId??null,conversations:all.slice(offset,offset+limit).map(row=>row.item),total:all.length,
        nextOffset:offset+limit<all.length?offset+limit:null,coverage:scope};
    }finally{active--;}
  };
}
module.exports={createConversationDirectory,canonicalConversation,conversationIdentity,md5};
