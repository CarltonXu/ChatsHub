'use strict';

// Match only explicit scoped IDs. A resend is a new message, even with identical text.
function resolveWechatRecalls(current, incoming) {
  const notices=new Map();
  for(const row of [...current,...incoming])if(row.type==='revoked'&&row.recallTarget){
    const old=notices.get(row.recallTarget);
    if(!old||(row.timestamp||0)>(old.timestamp||0))notices.set(row.recallTarget,row);
  }
  const hidden=row=>{
    if(row.type==='revoked')return row.recallTarget&&notices.get(row.recallTarget)?.id!==row.id;
    const keys=row.recallIdentity;
    return keys&&(notices.has(keys.server)||notices.has(keys.local));
  };
  return {remove:current.filter(hidden).map(row=>row.id),rows:incoming.filter(row=>!hidden(row))};
}
if(typeof module!=='undefined')module.exports={resolveWechatRecalls};
