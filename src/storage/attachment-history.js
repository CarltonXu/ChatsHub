'use strict';
const db=require('./index');
const yieldTurn=()=>new Promise(resolve=>setImmediate(resolve));

// The watermark belongs to a single conversation and is committed alongside its
// attachment rows. Cancellation or restart resumes at the last committed page.
async function crawlAttachmentHistory({file,source,signal,onProgress=()=>{},now=Math.floor(Date.now()/1000)}){
  await db.backfillAttachmentNames(file,()=>signal.aborted);
  signal.throwIfAborted();
  const reader=await source.openStorageHistory(signal);
  try{
    const [catalog,cursors]=await Promise.all([reader.catalog(),db.attachmentCursors(file)]);
    const old=new Map(cursors.map(row=>[row.chat,row])), pending=[];
    let finished=0, failed=0, scanned=0;
    const count=catalog.length;
    for(const c of catalog){
      const last=old.get(c.id);
      if(last?.done&&((c.lastMessageTime&&c.lastMessageTime<last.through)||now<=last.through)){finished++;continue;}
      const through=last&&!last.done?last.through:now;
      const state=last&&!last.done?last:{chat:c.id,start:last?Math.max(1,last.through-300):0,through,before:through,skip:0,done:false};
      pending.push({c,state});
    }
    let lastReport=0;
    function report(force=false){
      if(force||Date.now()-lastReport>=800){
        lastReport=Date.now();onProgress({total:count,finished,failed,scanned});
      }
    }
    report(true);
    // Rotate between conversations so a very long chat cannot starve the others.
    for(let i=0;i<pending.length;){
      signal.throwIfAborted();
      const task=pending[i], {c,state}=task;
      let r;
      try{r=await reader.page(c,state.start,state.before,state.skip);}
      catch{signal.throwIfAborted();failed++;pending.splice(i,1);report();continue;}
      signal.throwIfAborted();
      state.done=!r.next;
      if(r.next){state.before=r.next.before;state.skip=r.next.skip;}
      await db.saveAttachmentPage(file,state,r.documents);
      scanned+=r.scanned||0;
      if(state.done){finished++;pending.splice(i,1);}else i++;
      if(i>=pending.length)i=0;
      report();await yieldTurn();
    }
    report(true);
    return {total:count,finished,failed,scanned};
  }finally{await reader.close();}
}
module.exports={crawlAttachmentHistory};
