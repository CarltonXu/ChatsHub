'use strict';
const groupId=id=>typeof id==='string'&&id.length<=512&&id.endsWith('@g.us');
const memberId=id=>typeof id==='string'&&/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(id);
const text=value=>typeof value==='string'?value.trim().slice(0,256):'';
const wid=value=>typeof value==='string'?value:value?._serialized;
const byId=(a,b)=>a.id<b.id?-1:a.id>b.id?1:0;
function normalizeMembers(rows){
  const unique=new Map();
  for(const {id,name} of rows){
    if(!memberId(id))continue;
    const label=text(name);
    if(!unique.has(id)||label)unique.set(id,{id,name:label||id});
  }
  return [...unique.values()].sort(byId);
}
function createWebGroupReader({currentClient,timeoutMs=12000}){
  const pending=new WeakMap();
  return async id=>{
    if(!groupId(id))return {ok:false,error:'not_a_group'};
    const client=currentClient();
    if(!client)return {ok:false,error:'source_not_ready'};
    if(pending.has(client))return {ok:false,error:'source_busy'};
    const ensureCurrent=()=>currentClient()===client;
    const task=(async()=>{
      const chat=await client.getChatById(id);
      if(!ensureCurrent())return {ok:false,error:'source_changed'};
      if(!chat||wid(chat.id)!==id)return {ok:false,error:'chat_not_found'};
      if(!chat.isGroup)return {ok:false,error:'not_a_group'};
      const participants=chat.participants;
      if(!Array.isArray(participants)||!participants.length||participants.length>10000)return {ok:false,error:'group_snapshot_unavailable'};
      const rows=participants.map(p=>({id:wid(p?.id),name:text(p?.name)||text(p?.pushname)||text(p?.shortName)}));
      if(rows.some(p=>!p.name)&&typeof client.getContacts==='function'){
        try{
          const wanted=new Set(rows.filter(p=>!p.name).map(p=>p.id));
          const names=new Map();
          let contactTimer;
          const contacts=await Promise.race([client.getContacts(),new Promise(resolve=>{contactTimer=setTimeout(()=>resolve([]),Math.min(1800,timeoutMs/2));contactTimer.unref?.();})]).finally(()=>clearTimeout(contactTimer));
          for(const contact of contacts){
            const contactId=wid(contact?.id);
            if(wanted.has(contactId))names.set(contactId,text(contact.name)||text(contact.pushname)||text(contact.shortName));
          }
          for(const row of rows)row.name ||= names.get(row.id);
        }catch{ /* Contact names are optional; never infer membership from contacts. */ }
      }
      if(!ensureCurrent())return {ok:false,error:'source_changed'};
      const members=normalizeMembers(rows);
      if(!members.length)return {ok:false,error:'group_snapshot_unavailable'};
      return {ok:true,scope:'web_group_metadata',members};
    })().catch(()=>({ok:false,error:ensureCurrent()?'group_snapshot_unavailable':'source_changed'}));
    pending.set(client,task);
    void task.then(()=>pending.delete(client));
    let timer;
    try{return await Promise.race([task,new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:false,error:'group_snapshot_unavailable'}),timeoutMs);timer.unref?.();})]);}
    finally{clearTimeout(timer);}
  };
}
module.exports={groupId,memberId,normalizeMembers,createWebGroupReader};
