'use strict';

function whatsappId(value) {
  if (typeof value==='string') return value;
  if (!value||typeof value!=='object') return null;
  return typeof value._serialized==='string' ? value._serialized : typeof value.$1==='string' ? value.$1
    : typeof value.user==='string' && typeof value.server==='string' ? `${value.user}@${value.server}` : null;
}
const phoneOf=id=>/^(\d{4,20})@(?:c\.us|s\.whatsapp\.net)$/i.exec(id||'')?.[1]||null;
function usableName(value) {
  if(typeof value!=='string')return null;
  const name=value.trim().replace(/^~\s*/,'');
  return name&&!/^\S+@(?:lid|c\.us|s\.whatsapp\.net|g\.us|broadcast|newsletter)$/i.test(name)&&!['未知成员','未知联系人'].includes(name)?name.slice(0,160):null;
}
const contactName=contact=>[contact?.name,contact?.pushname,contact?.verifiedName,contact?.shortName].map(usableName).find(Boolean)||null;
function embeddedSender(message) {
  const raw=message.rawData||message._data||{};
  const from=whatsappId(message.from), group= /@g\.us$/i.test(from||'') || /@g\.us$/i.test(whatsappId(message.to)||'');
  const explicit=[message.author,raw.author,raw.id?.participant,raw.senderObj?.id].map(whatsappId).find(id=>id&&!/@g\.us$/i.test(id));
  const id=explicit||(!group?from:null);
  const name=[raw.notifyName,raw.senderObj?.name,raw.senderObj?.pushname,raw.senderObj?.verifiedName,raw.senderObj?.shortName].map(usableName).find(Boolean)||null;
  return {id,name,number:phoneOf(id)};
}

async function resolveWhatsAppSender(source,message,cache,enrich=true) {
  if(message.fromMe)return {id:null,name:'我',number:null,avatarUrl:null};
  const embedded=embeddedSender(message);
  if(!enrich||!embedded.id)return {...embedded,avatarUrl:null};
  if(!cache.has(embedded.id))cache.set(embedded.id,(async()=>{
    const bounded=(fn,ms=500)=>{
      let timer;
      return Promise.race([Promise.resolve().then(fn),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),ms);})])
        .catch(()=>null).finally(()=>clearTimeout(timer));
    };
    let contact=await bounded(()=>source.getContactById(embedded.id));
    let name=contactName(contact), number=phoneOf(whatsappId(contact?.id))||embedded.number;
    // A LID suffix is an opaque ID, not a phone number. Ask the library for
    // its known alias, but only if neither the contact nor the message provides a name.
    if(!name&&!embedded.name&&/@lid$/i.test(embedded.id)&&typeof source.getContactLidAndPhone==='function'){
      const mapping=await bounded(()=>source.getContactLidAndPhone([embedded.id]));
      const pn=whatsappId(mapping?.find?.(row=>row?.lid===embedded.id || mapping.length===1)?.pn);
      if(phoneOf(pn)){
        number=phoneOf(pn);contact=await bounded(()=>source.getContactById(pn));name=contactName(contact);
      }
    }
    return {contact,name,number};
  })());
  const found=await cache.get(embedded.id);
  return {id:embedded.id,name:found?.name||embedded.name,number:found?.number||embedded.number,contact:found?.contact,avatarUrl:null};
}
module.exports={ embeddedSender,resolveWhatsAppSender };
