'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { walk,openChecked,hashHandle,identity } = require('./files');
const { query,text,values,prepareDuplicateWork,attachmentNameValues } = require('./index');
const { root,db,gen,cancel } = workerData;
const canceled = () => Atomics.load(new Int32Array(cancel),0) !== 0;
const check = () => { if(canceled()) throw new Error('canceled'); };
const g = text(gen);
let count=0,skipped=0,denied=0,bytes=0,hashed=0,checked=0,candidates=null,reused=0,last=0,step='scan';
const metrics=()=>({count,skipped,bytes,hashed,checked,candidates,reused});
function progress(phase,force=false){step=phase;if(force || Date.now()-last>250){last=Date.now();parentPort.postMessage({phase,...metrics()});}}
async function run(){
  const batch=[], names=[];
  const flush=async()=>{if(batch.length) await query(db,`BEGIN;INSERT INTO assets(gen,id,rel,name,kind,folder,chat,chatName,preview,inventory,size,allocated,time,links,fingerprint,physical) VALUES ${batch.splice(0).join(',')};${names.length?`INSERT INTO storage_attachment_names VALUES ${names.splice(0).join(',')};`:''}COMMIT;`);};
  progress('scan',true);
  for await(const row of walk(root,{ canceled,skip:(code)=>{skipped++;if(code==='EACCES'||code==='EPERM')denied++;} })){
    batch.push(values(gen,row)); count++;bytes+=row.size;
    if(row.rel.startsWith('msg/file/'))names.push(attachmentNameValues(gen,row));
    if(batch.length>=500) await flush();
    progress('scan');
  }
  await flush(); check();
  if(!count && denied) throw new Error('scan_permission');
  progress('hash',true);
  ({candidates,reused}=await prepareDuplicateWork(db,gen));checked=reused;check();progress('hash',true);
  let cursor='';
  while(true){
    check();
    const rows=await query(db,`SELECT id,rel,fingerprint FROM assets WHERE gen=${g} AND id>${text(cursor)} AND digest='' AND size IN (SELECT size FROM duplicate_work WHERE gen=${g}) ORDER BY id LIMIT 100;`);
    if(!rows.length) break;
    cursor=rows.at(-1).id;
    const updates=[];
    for(let i=0;i<rows.length;i+=2) await Promise.all(rows.slice(i,i+2).map(async(row)=>{
      check(); let fd;
      try {fd=await openChecked(root,row);const digest=await hashHandle(fd,canceled);
        if(identity(await fd.stat({bigint:true}))!==row.fingerprint) throw new Error('file_changed');
        updates.push(`UPDATE assets SET digest=${text(digest)} WHERE gen=${g} AND id=${text(row.id)};`);hashed++;
      } catch(e){check();skipped++;} finally{await fd?.close().catch(()=>{});}
      checked++;progress('hash');
    }));
    if(updates.length) await query(db,`BEGIN;${updates.join('\n')}COMMIT;`);
  }
  check();
  // The main process publishes this generation after confirming its connection is still current.
  parentPort.postMessage({phase:'ready',...metrics()});
}
run().catch((e)=>parentPort.postMessage({phase:canceled()?'canceled':'error',step,code:e.code||e.message,...metrics()}));
