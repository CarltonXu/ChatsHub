'use strict';
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const MAX_HISTORY=100, MAX_PER_CHAT=20, MAX_BYTES=4*1024*1024;

function summaryScopeKey(bound) {
  return bound?.service && typeof bound.account==='string' && bound.account.trim()
    ? createHash('sha256').update(JSON.stringify([bound.provider,bound.mode||'local',bound.account])).digest('hex') : null;
}

// Contents and chat labels stay encrypted at rest; no model credentials,
// evidence excerpts or raw prep batches enter this store.
function createSummaryHistory(file, secure) {
  let records, writing=Promise.resolve();
  const available=()=>!!secure?.isEncryptionAvailable?.();
  async function load() {
    if (!available()) throw new Error('系统安全存储不可用，无法读取或保存摘要历史。');
    if (records) return records;
    let handle;
    try {
      handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const stat=await handle.stat();
      if(!stat.isFile()||stat.size>MAX_BYTES) throw new Error();
      const data=JSON.parse(secure.decryptString(await handle.readFile()));
      if(!Array.isArray(data))throw new Error();
      records=data.filter(r=>r && typeof r.accountKey==='string' && typeof r.chat?.id==='string' && r.result).slice(0,MAX_HISTORY);
    } catch(error) {
      if (error.code!=='ENOENT') throw new Error('无法读取本机摘要历史，原文件未被覆盖。');
      records ||= [];
    } finally { await handle?.close().catch(()=>{}); }
    return records;
  }
  return {
    list: async (keys,chatId)=>{ await writing;return (await load()).filter(r=>keys.includes(r.accountKey)&&(!chatId||r.chat.id===chatId)); },
    add(record) {
      const result=writing.then(async()=>{
        const old=await load();
        const next=[record,...old.filter(r=>r.id!==record.id)];
        let matched=0;
        const trimmed=next.filter(r=>r.accountKey!==record.accountKey||r.chat.id!==record.chat.id||++matched<=MAX_PER_CHAT).slice(0,MAX_HISTORY);
        let payload=secure.encryptString(JSON.stringify(trimmed));
        while(payload.length>MAX_BYTES && trimmed.length>1){trimmed.pop();payload=secure.encryptString(JSON.stringify(trimmed));}
        if(payload.length>MAX_BYTES)throw new Error('这条摘要超过本地历史大小限制。');
        const tmp=path.join(path.dirname(file),`.summary-${randomUUID()}.tmp`);
        try {await fs.writeFile(tmp,payload,{mode:0o600,flag:'wx'});await fs.rename(tmp,file);records=trimmed;}
        finally {await fs.unlink(tmp).catch(()=>{});}
      });
      writing=result.catch(()=>{});return result;
    },
  };
}
module.exports={summaryScopeKey,createSummaryHistory};
