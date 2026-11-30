'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { exportOptions, planExport } = require('../src/archive/conversation-archive');
const { saveStreamConversationArchive } = require('../src/archive/stream-conversation-archive');
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=';
const opts = (format, extra) => exportOptions({ title:'流式档案', name:'fixture', format, ...extra }, '微信本机');
const archiveRead = (zip, entry) => execFileSync('/usr/bin/unzip',['-p',zip,entry],{encoding:'utf8'});
const confirmed = async () => ({complete:true,reason:''});
const item = (i, more = {}) => ({id:`row-${i}`,timestamp:1700000000+i,senderId:'alice',senderName:'Alice',type:'chat',body:`第 ${i} 条`,...more});

test('stream export writes bounded HTML chunks and portable text formats', {skip:process.platform !== 'darwin'}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-stream-fixture-'));
  const pages = async function* () {
    yield [item(1,{body:'=公式'}),item(2,{timestamp:1700086402,senderId:'bob',type:'sticker',exportAsset:{fixture:true}})];
    yield [item(0),item(1),item(3,{timestamp:1700086403,type:'video'}),item(4,{timestamp:1700172804,body:'</script><img src=x>'})];
  };
  try {
    for (const format of ['json','csv','md','html']) {
      const destination = path.join(dir,format === 'html' ? 'html.zip' : `out.${format}`);
      const calls = [], stages = [];
      const result = await saveStreamConversationArchive(opts(format,{includeMedia:true}),destination,{
        pages, checkCoverage:confirmed, chunkRows:2, avatarsFor:async (ids)=>{calls.push(ids);return {alice:png,bob:png};}, resolveAsset:async (row) => {
          if (row.exportAsset?.fixture) return { dataUrl:png };
          throw new Error('video_missing');
        }, progress:(stage)=>stages.push(stage),
      });
      assert.equal(result.count,5);
      assert.equal(result.outputBytes,(await fs.stat(destination)).size);
      assert.ok(stages.some((event)=>event.stagedBytes > 0 && event.estimatedBytes > 0));
      assert.ok(stages.some((event)=>event.phase === 'writing' && event.phasePercent === 100 && !event.indeterminate));
      assert.equal(result.coverage.complete,true);
      assert.equal(result.metrics.scanned,6);
      assert.equal(result.metrics.reorderedOnDisk,true);
      assert.ok(stages.some(({detail})=>detail.includes('正在按时间整理')));
      assert.ok(stages.some(({written})=>written===5));
      if (format === 'html') {
        const manifest = JSON.parse(archiveRead(destination,'manifest.json'));
        assert.deepEqual(manifest.avatars,{members:2,files:1});
        assert.ok(stages.some((event)=>event.phase === 'media' && event.phasePercent === 100 && !event.indeterminate));
        assert.ok(stages.some((event)=>event.phase === 'compressing' && event.outputBytes === result.outputBytes));
        assert.equal(manifest.media.included,1); assert.equal(manifest.media.missing,1);
        assert.equal(manifest.media.items[1].reason,'video_missing');
        assert.deepEqual(calls,[['alice','bob']]);
        const sandbox = {window:{}};
        vm.runInNewContext(archiveRead(destination,'data/archive-index.js'),sandbox);
        assert.equal(sandbox.window.__CHATSHUB_ARCHIVE__.chunks.length,3);
        assert.equal(new Set(sandbox.window.__CHATSHUB_ARCHIVE__.chunks.map((part)=>part.day)).size,3);
        assert.equal(manifest.layout,'timeline-v4');
        assert.equal(archiveRead(destination,'conversation.html'),require('../src/archive/chunked-archive-viewer').html);
        assert.equal(manifest.media.failures.video_missing,1);
        vm.runInNewContext(archiveRead(destination,'data/chunk-2.js'),sandbox);
        const [sticker, video] = sandbox.window.__CHATSHUB_PAGE__.rows;
        assert.equal(sticker.asset.status,'included'); assert.equal(video.asset.status,'unavailable');
        assert.match(sticker.avatarPath,/^avatars\/a[0-9a-f]{64}\.png$/);
        assert.doesNotMatch(archiveRead(destination,'data/chunk-3.js'),/<\/script>/);
        const files = execFileSync('/usr/bin/unzip',['-Z1',destination],{encoding:'utf8'});
        assert.doesNotMatch(files,/rows\.ndjson|media\.ndjson|data\/messages\.js/);
        if (process.env.TEST_STREAM_HTML) {
          await fs.mkdir(process.env.TEST_STREAM_HTML,{recursive:true});
          execFileSync('/usr/bin/unzip',['-oq',destination,'-d',process.env.TEST_STREAM_HTML]);
        }
      } else {
        assert.equal(calls.length,0);
        const body = await fs.readFile(destination,'utf8');
        if (format === 'json') assert.deepEqual(JSON.parse(body).messages.map((row)=>row.sourceMessageId),['row-0','row-1','row-2','row-3','row-4']);
        else if (format === 'csv') assert.match(body,/"'=公式"/);
        else assert.match(body,/### m00005/);
      }
    }
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('sorts an export larger than the old 128 MiB budget without retaining all rows', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-stream-large-'));
  const destination = path.join(dir,'large.json');
  const total = 4600, body = '历史记录'.repeat(2500); // 30,000 UTF-8 bytes per row.
  async function* pages() {
    for (let offset = 0; offset < total; offset += 64) {
      const batch = Array.from({length:Math.min(64,total-offset)},(_,i)=>item(offset+i,{body}));
      if (!offset) [batch[0],batch[1]] = [batch[1],batch[0]];
      yield batch;
    }
  }
  try {
    const baseline = process.memoryUsage.rss();
    const output = await saveStreamConversationArchive(opts('json'),destination,{pages});
    assert.equal(output.count,total);
    assert.equal(output.metrics.reorderedOnDisk,true);
    assert.ok((await fs.stat(destination)).size > 128 * 1024 ** 2);
    const handle = await fs.open(destination,'r');
    try {
      const tail = Buffer.alloc(128);
      await handle.read(tail,0,tail.length,(await handle.stat()).size-tail.length);
      assert.match(tail.toString('utf8'),/"id":"m04600"\}\n\]\}\n$/);
    } finally { await handle.close(); }
    console.log('[fixture] >128 MiB export',JSON.stringify({...output.metrics,mainRssIncreaseBytes:Math.max(0,output.metrics.peakMainRssBytes-baseline)}));
    // A deliberately loose guard catches accidental full-archive accumulation.
    assert.ok(output.metrics.peakMainRssBytes - baseline < 128 * 1024 ** 2);
    assert.throws(()=>planExport({format:'json',messages:Array.from({length:total},(_,i)=>item(i,{body}))},'微信本机'),{code:'text_limit'});
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('cancel, uncertain coverage and write errors never replace existing output', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-stream-cancel-'));
  const destination = path.join(dir,'kept.json');
  const abort = new AbortController();
  await fs.writeFile(destination,'existing');
  async function* canceled() { yield [item(0)]; abort.abort(); yield [item(1)]; }
  async function* errors() { yield [item(0)]; throw Object.assign(new Error('disk full'),{code:'ENOSPC'}); }
  try {
    await assert.rejects(saveStreamConversationArchive(opts('json'),destination,{pages:canceled,signal:abort.signal}),{code:'export_canceled'});
    await assert.rejects(saveStreamConversationArchive(opts('json'),destination,{pages:errors}),{code:'ENOSPC'});
    assert.equal(await fs.readFile(destination,'utf8'),'existing');
    assert.deepEqual(await fs.readdir(dir),['kept.json']);
    await saveStreamConversationArchive(opts('json'),destination,{pages:async function*(){yield [item(0)];}});
    const result = JSON.parse(await fs.readFile(destination,'utf8'));
    assert.equal(result.coverage.complete,false); assert.match(result.coverage.reason,/无法独立核对/);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});


test('late undated records are retained and ordered histories skip disk sort', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-stream-order-'));
  const ordered = path.join(dir,'ordered.json'), recovered = path.join(dir,'recovered.json');
  try {
    const first = await saveStreamConversationArchive(opts('json'),ordered,{pages:async function*(){yield [item(1),item(1),item(2)];}});
    assert.equal(first.count,2);
    assert.equal(first.metrics.reorderedOnDisk,false);
    const second = await saveStreamConversationArchive(opts('json'),recovered,{pages:async function*(){
      yield [item(2),item(4)];
      yield [item(3,{timestamp:null}),item(1),item(3,{timestamp:null}),item(2)];
    }});
    const records = JSON.parse(await fs.readFile(recovered,'utf8')).messages;
    assert.deepEqual(records.map((m)=>[m.sourceMessageId,m.timestamp]),[['row-3',null],['row-1',1700000001],['row-2',1700000002],['row-4',1700000004]]);
    assert.equal(second.coverage.first,1700000001);
    assert.equal(second.coverage.last,1700000004);
    assert.equal(second.metrics.reorderedOnDisk,true);
    assert.deepEqual((await fs.readdir(dir)).sort(),['ordered.json','recovered.json']);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('same-second bucket crosses the old in-memory dedup limit without aborting', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-stream-same-second-'));
  const destination = path.join(dir,'same-second.csv');
  const timestamp = 1700000000, length = 32800;
  try {
    async function* pages() {
      for (let offset=0; offset<length; offset+=64) {
        yield Array.from({length:Math.min(64,length-offset)},(_,index)=>item(offset+index,{timestamp}));
      }
      yield [item(1,{timestamp})];
    }
    const result = await saveStreamConversationArchive(opts('csv'),destination,{pages});
    assert.equal(result.count,length);
    assert.equal(result.metrics.scanned,length+1);
    assert.equal(result.metrics.reorderedOnDisk,true);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});


test('tries attachments beyond the old 250-item limit and keeps a complete reason ledger', {skip:process.platform !== 'darwin'}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-many-assets-'));
  const file = path.join(dir,'archive.zip');
  let attempts=0;
  try {
    async function* pages() {
      for (let i=0;i<270;i++) yield [item(i,{type:'image',exportAsset:{n:i}})];
    }
    const result = await saveStreamConversationArchive(opts('html',{includeMedia:true}),file,{
      pages,resolveAsset:async (row)=>{attempts++;if(row.exportAsset.n<260) throw new Error('image_missing');return {dataUrl:png};},
    });
    assert.equal(attempts,270);
    assert.equal(result.included,10);
    assert.equal(result.missing,260);
    const manifest = JSON.parse(archiveRead(file,'manifest.json'));
    assert.deepEqual(manifest.media.failures,{image_missing:260});
    assert.equal(manifest.media.items.length,270);
    assert.equal(manifest.media.items.at(-1).status,'included');
    assert.equal(new Set(manifest.media.items.filter((entry)=>entry.path).map((entry)=>entry.path)).size,1);
    assert.equal(result.metrics.uniqueMediaFiles,1);
    assert.match(execFileSync('/usr/bin/unzip',['-Z1',file],{encoding:'utf8'}),/media\/a[0-9a-f]{64}\.png/);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('434-candidate comparison: bounded parallelism, intact order, priority and shared files', {skip:process.platform !== 'darwin'}, async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-434-media-'));
  const wait=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));
  async function* pages() {
    for (let offset=0;offset<434;offset+=32) yield Array.from({length:Math.min(32,434-offset)},(_,i)=>{
      const n=offset+i, sticker=n%3===0;
      const exportAsset=n===5 ? {inline:'fixture-inline',lookup:n} : {lookup:n};
      // Two identical locators should share the same successful resolution.
      if (n===8 || n===11) {exportAsset.digest='a'.repeat(32);exportAsset.lookup=8;}
      return item(n,{type:sticker?'sticker':'image',exportAsset});
    });
  }
  async function run(name,mediaConcurrency) {
    const active={local:0,network:0},max={local:0,network:0},order=[];
    const file=path.join(dir,`${name}.zip`);
    const result=await saveStreamConversationArchive(opts('json',{zip:true,includeMedia:true}),file,{pages,mediaConcurrency,resolveAsset:async(row)=>{
      const lane=row.type==='sticker'?'network':'local';
      order.push(row.exportAsset.lookup);max[lane]=Math.max(max[lane],++active[lane]);
      try {await wait(lane==='network'?5:3);if(row.exportAsset.lookup%10===0)throw new Error('image_missing');return {dataUrl:png};}
      finally {active[lane]--;}
    }});
    return {result,max,order,records:JSON.parse(archiveRead(file,'conversation.json')).messages};
  }
  try {
    const serial=await run('serial',{lookAhead:1,local:1,network:1});
    const parallel=await run('parallel');
    assert.deepEqual(parallel.records,serial.records);
    assert.equal(parallel.result.count,434);
    assert.equal(parallel.result.included,390);
    assert.equal(parallel.result.missing,44);
    assert.equal(parallel.result.metrics.uniqueMediaFiles,1);
    assert.equal(parallel.result.metrics.reusedReferences,1);
    assert.equal(parallel.order[0],5,'inline asset goes first regardless of age');
    assert.deepEqual(parallel.max,{local:3,network:2});
    assert.deepEqual(parallel.records.map((row)=>row.sourceMessageId),Array.from({length:434},(_,i)=>`row-${i}`));
    console.log('[fixture] 434-candidate media comparison',JSON.stringify({serialMs:serial.result.metrics.mediaMs,parallelMs:parallel.result.metrics.mediaMs,included:parallel.result.included,missing:parallel.result.missing}));
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});

test('cancel waits for bounded media workers before removing staging', async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-pool-cancel-'));
  const output=path.join(dir,'untouched.zip'), controller=new AbortController();
  await fs.writeFile(output,'previous');
  let inFlight=0;
  try {
    await assert.rejects(saveStreamConversationArchive(opts('html',{includeMedia:true}),output,{
      signal:controller.signal,pages:async function*(){yield Array.from({length:25},(_,i)=>item(i,{type:'image',exportAsset:{n:i}}));},
      resolveAsset:async()=>{
        inFlight++;try {if(inFlight===2)controller.abort();await new Promise((resolve)=>setTimeout(resolve,20));return {dataUrl:png};}
        finally {inFlight--;}
      },
    }),{code:'export_canceled'});
    assert.equal(inFlight,0);
    assert.equal(await fs.readFile(output,'utf8'),'previous');
    assert.deepEqual(await fs.readdir(dir),['untouched.zip']);
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});
