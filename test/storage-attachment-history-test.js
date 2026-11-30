'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const index=require('../src/storage/index');
const {crawlAttachmentHistory}=require('../src/storage/attachment-history');

test('the background attachment index checkpoints each page, resumes, and incrementally appends',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-attachment-index-'));
  t.after(()=>fs.rm(tmp,{force:true,recursive:true}));
  const file=path.join(tmp,'index.sqlite');await index.init(file);
  const requests=[];
  let updated=1050, phase=0, closes=0;
  const source={openStorageHistory:async signal=>({
    catalog:async()=>[{id:'chat',lastMessageTime:updated}],
    page:async(c,start,before,skip)=>{
      requests.push([start,before,skip]);
      if(phase===0&&skip===64){phase=1;controller.abort();signal.throwIfAborted();}
      const event={chat:c.id,id:`${before}:${skip}`,chatName:'项目群',title:'报告.pdf',senderId:'sender',sender:'小王',timestamp:before};
      return {scanned:64,next:phase===0?{before:1000,skip:64}:null,documents:[event]};
    },
    close:async()=>{closes++;},
  })};
  const controller=new AbortController();
  await assert.rejects(crawlAttachmentHistory({file,source,signal:controller.signal,now:1100}),{name:'AbortError'});
  assert.deepEqual(requests,[[0,1100,0],[0,1000,64]]);
  assert.equal((await index.attachmentCoverage(file)).messages,1);
  assert.deepEqual((await index.attachmentCursors(file)).map(r=>[r.before,r.skip,r.done]),[[1000,64,0]]);
  const run=now=>crawlAttachmentHistory({file,source,signal:new AbortController().signal,now});
  assert.equal((await run(1150)).finished,1);
  assert.deepEqual(requests.at(-1),[0,1000,64]);
  const requestCount=requests.length;
  await run(1180);assert.equal(requests.length,requestCount);
  updated=1199;
  await run(1200);
  assert.deepEqual(requests.at(-1),[800,1200,0]);
  assert.equal((await index.attachmentCoverage(file)).messages,3);
  assert.equal(closes,4);
});
