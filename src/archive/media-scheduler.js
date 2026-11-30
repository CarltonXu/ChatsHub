'use strict';

// Each archive owns its own limits. Waiting jobs are bounded by the iterator's
// look-ahead, and fatal errors wait for all in-flight writers before cleanup.
function limiter(max) {
  let active=0;
  const waiting=[];
  return (work) => new Promise((resolve,reject)=>{
    const run=()=>{
      active++;
      Promise.resolve().then(work).then(resolve,reject).finally(()=>{
        active--;
        waiting.shift()?.();
      });
    };
    if (active < max) run(); else waiting.push(run);
  });
}
async function* scheduleMedia(rows, processRow, choose, check, {lookAhead=12,local=3,network=2}={}) {
  let closing=false;
  const pending=new Set(), limits={local:limiter(local),network:limiter(network)};
  async function settle() {
    const done=await Promise.race(pending);
    pending.delete(done.job);
    if (!done.ok) throw done.error;
    return done.value;
  }
  try {
    for await (const row of rows) {
      check();
      const job=limits[choose(row)](()=>{if(closing) throw new Error('media_scheduler_closed');check();return processRow(row);}).then(
        (value)=>({job,value,ok:true}), (error)=>({job,error,ok:false}),
      );
      pending.add(job);
      if (pending.size>=lookAhead) yield await settle();
    }
    while (pending.size) yield await settle();
  } finally { closing=true; await Promise.all(pending); }
}

module.exports = {limiter,scheduleMedia};
