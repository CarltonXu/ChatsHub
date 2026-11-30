'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const readline = require('node:readline');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { exportRecord, writeAsset, imageFromData, markdownHeader, markdownRow, csvHeader, csvRow, describeMediaReason, mediaReasons } = require('./conversation-archive');
const viewer = require('./chunked-archive-viewer');
const {scheduleMedia,limiter} = require('./media-scheduler');
const { phaseProgress, estimateArchiveBytes } = require('./export-progress');
const execute = promisify(execFile);
const fail = (code) => Object.assign(new Error(code), { code });

async function withSink(filename, fn, onWrite = ()=>{}) {
  const file = await fs.open(filename, 'wx', 0o600);
  let buffered = [], bytes = 0;
  async function flush() {
    if (!bytes) return;
    await file.writeFile(buffered.join(''));
    onWrite(bytes); buffered = []; bytes = 0;
  }
  try {
    const result = await fn(async (text) => {
      const size = Buffer.byteLength(text);
      if (bytes + size >= 128 * 1024) await flush();
      if (size >= 128 * 1024) { await file.writeFile(text); onWrite(size); }
      else { buffered.push(text); bytes += size; }
    });
    await flush();
    return result;
  } finally { await file.close(); }
}

async function* readSpool(filename, fields = 0) {
  const source = createReadStream(filename, { encoding:'utf8', highWaterMark:64 * 1024 });
  const lines = readline.createInterface({input:source,crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      let offset = 0;
      for (let i=0;i<fields;i++) {const at=line.indexOf('\t',offset);if(at<0) throw fail('archive_media_index');offset=at+1;}
      yield JSON.parse(line.slice(offset));
    }
  }
  finally { lines.close(); source.destroy(); }
}

function htmlScript(value) { return JSON.stringify(value).replace(/[<\u2028\u2029]/g, (c)=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`); }
const ns = (n) => n.toLocaleString('zh-CN');

async function saveStreamConversationArchive(plan, destination, {
  pages, avatarsFor, resolveAsset, checkCoverage = async () => ({ complete:false, reason:'已读完本机游标返回的记录；无法独立核对所有微信历史分片。' }),
  isCurrent = () => true, signal, progress = () => {}, chunkRows = 400, chunkBytes = 1024 * 1024, mediaConcurrency,
} = {}) {
  const check = () => { if (signal?.aborted) throw fail('export_canceled'); if (!isCurrent()) throw fail('source_changed'); };
  check();
  const staging = await fs.mkdtemp(path.join(path.dirname(destination),'.chatshub-export-'));
  const root = path.join(staging,'archive'), spool = path.join(staging,'rows.ndjson'), mediaSpool = path.join(staging,'media-results.ndjson');
  const mediaQueue = path.join(staging,'media-queue.ndjson'), mediaPriority = path.join(staging,'media-priority.ndjson'), mediaUnsorted = path.join(staging,'media-unsorted.ndjson');
  const name = `conversation.${plan.format}`, output = plan.zip ? path.join(staging,'output.zip') : path.join(root,name);
  const html = plan.format === 'html';
  const members = new Set(), avatarRefs = new Map(), mediaFailures = Object.create(null);
  let scanned = 0, staged = 0, count = 0, first = null, last = null;
  let previousTime = null, sameSecond = 0, needsSort = false, orderedSpool = spool;
  let mediaCount = 0, included = 0, missing = 0, mediaBytes = 0, readBytes = 0;
  let nextProgress = 0, peakRss = 0;
  let stagedBytes = 0, documentBytes = 0, avatarBytes = 0, packedBytes = null, textEstimate = null, mediaProcessed = 0;
  function report(event, activeSince = null) {
    const generated = avatarBytes + mediaBytes + documentBytes;
    const approximate = estimateArchiveBytes({text:textEstimate == null ? null : Math.max(0,textEstimate-documentBytes),
      generated,hasMedia:plan.includeMedia,processed:mediaProcessed,total:mediaCount,included,mediaBytes});
    progress({...event,...(activeSince == null ? {phasePercent:null,remainingMs:null} : phaseProgress(event.processed,event.total,activeSince)),
      ...approximate,stagedBytes,archiveBytes:generated,outputBytes:packedBytes});
  }
  const writtenDocument = (size)=>{documentBytes += size;};
  async function textFile(file, data) {
    await fs.writeFile(file,data,{mode:0o600}); writtenDocument(Buffer.byteLength(data));
  }
  const metrics = {assetResolveMs:0,assetWriteMs:0,reusedReferences:0,uniqueMediaFiles:0};
  let stageStarted = performance.now();
  function measure(stage) { metrics[stage] = Math.round(performance.now()-stageStarted); stageStarted = performance.now(); }
  function reading(force = false) {
    peakRss = Math.max(peakRss,process.memoryUsage.rss());
    if (!force && Date.now() < nextProgress) return;
    nextProgress = Date.now()+250;
    report({stage:'messages',phase:'reading',processed:scanned,total:0,written:staged,indeterminate:true,
      detail:`已读 ${ns(scanned)} 条 · 已暂存 ${ns(staged)} 条`});
  }
  try {
    await fs.mkdir(root,{mode:0o700});
    if (html) await fs.mkdir(path.join(root,'data'),{mode:0o700});
    if (html && avatarsFor) await fs.mkdir(path.join(root,'avatars'),{mode:0o700});
    if (plan.includeMedia) await Promise.all(['media','files','voices'].map((dir)=>fs.mkdir(path.join(root,dir),{mode:0o700})));
    const eligibleMedia = (row) => plan.includeMedia && (['image','video','audio','document'].includes(row.category) || row.type === 'sticker');
    await withSink(spool, async (write) => {
      reading(true);
      let firstBatch = true;
      for await (const batch of pages()) {
        check();
        if (!Array.isArray(batch)) throw fail('db_read_failed');
        for (const message of batch) {
          check(); scanned++;
          const row = exportRecord(message,plan);
          if (!row) continue;
          const time = row.timestamp || 0;
          if (previousTime !== null && time < previousTime) needsSort = true;
          sameSecond = time === previousTime ? sameSecond + 1 : 1;
          // If a single timestamp bucket is abnormally large, use disk sort
          // to keep duplicate detection bounded as well.
          if (sameSecond > 32768) needsSort = true;
          previousTime = time;
          const key = row.sourceMessageId ? Buffer.from(row.sourceMessageId).toString('base64url') : '';
          if (html && avatarsFor && typeof message.senderId === 'string' && message.senderId.length <= 512 && (members.size < 8192 || members.has(message.senderId))) {
            row.avatarMember = message.senderId;
            members.add(message.senderId);
          }
          if (eligibleMedia(row)) row.exportAsset = message.exportAsset;
          // JSON escapes tabs and line breaks, so delimiter bytes only belong
          // to the sortable timestamp and encoded source ID prefixes.
          const line = `${time}\t${key}\t${JSON.stringify(row)}\n`;
          readBytes += Buffer.byteLength(line);
          await write(line); staged++;
        }
        reading(firstBatch); firstBatch = false;
        await yieldLoop();
      }
      reading(true);
    }, (bytes)=>{stagedBytes += bytes;});
    check();
    if (!staged) throw fail('empty_export');
    measure('readAndSpoolMs');
    if (needsSort) {
      report({stage:'messages',phase:'reading',processed:scanned,total:0,written:staged,indeterminate:true,detail:`正在按时间整理本机记录 · ${ns(staged)} 条`});
      orderedSpool = path.join(staging,'ordered.ndjson');
      try {
        await execute('/usr/bin/sort',['-s','-S','32M','--parallel','1','-T',staging,'-t','\t','-k1,1n','-k2,2','-o',orderedSpool,spool],
          {env:{...process.env,LC_ALL:'C'},signal,timeout:1800000});
      } catch (error) {
        check();
        if (error.code === 'ENOSPC' || /no space left on device/i.test(error.stderr || '')) throw fail('ENOSPC');
        throw fail('export_sort_failed');
      }
      check();
      await fs.unlink(spool);
    }
    measure('sortMs');
    async function* uniqueRows() {
      const seen = needsSort ? null : new Set();
      let lastTime, lastId, index=0;
      for await (const row of readSpool(orderedSpool,2)) {
        check();
        const time = row.timestamp || 0;
        if (time !== lastTime) { seen?.clear(); lastId = null; lastTime = time; }
        if (row.sourceMessageId && (seen ? seen.has(row.sourceMessageId) : row.sourceMessageId === lastId)) continue;
        if (row.sourceMessageId) seen?.add(row.sourceMessageId);
        lastId = row.sourceMessageId;
        row.id = `m${String(++index).padStart(5,'0')}`;
        yield row;
      }
    }
    let sampleBytes=0, samples=0;
    const summarize = async (writeMedia) => {
      for await (const row of uniqueRows()) {
        count++;
        if (count <= 16 || count % 32 === 0) {
          const { avatarMember, exportAsset, ...record } = row;
          const text = plan.format === 'csv' ? csvRow(record) : plan.format === 'md' ? markdownRow(record) : JSON.stringify(record);
          sampleBytes+=Buffer.byteLength(text)+2; samples++;
        }
        if (row.timestamp) { first ??= row.timestamp; last = row.timestamp; }
        if (eligibleMedia(row)) {
          mediaCount++;
          const {id,sourceMessageId,type,category,exportAsset,timestamp} = row;
          const rank = !exportAsset || category === 'audio' ? 0 : exportAsset.inline ? 2 : 1;
          await writeMedia(`${rank}\t${timestamp || 0}\t${JSON.stringify({id,sourceMessageId,type,category,exportAsset,timestamp})}\n`);
        }
      }
    };
    if (plan.includeMedia) await withSink(mediaQueue,summarize);
    else await summarize();
    textEstimate = Math.round(sampleBytes / Math.max(1,samples) * count);
    report({stage:'messages',phase:'reading',processed:scanned,total:0,written:count,indeterminate:true,detail:`正在核对消息分片 · 已暂存 ${ns(count)} 条`});
    const boundary = await checkCoverage({scanned,count,first,last});
    measure('indexAndCoverageMs');
    const coverage = {complete:boundary?.complete === true,reason:boundary?.reason || '',first,last};
    const info = {schemaVersion:1,title:plan.title,source:plan.provider,scope:plan.from || plan.until ? 'selected_time_range' : 'all_available_messages',
      timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,exportedAt:new Date().toISOString(),filters:{from:plan.from || null,until:plan.until || null,types:plan.types},count,coverage};
    if (members.size) {
      const byHash = new Map(), ids = [...members], avatarStarted = performance.now();
      for (let i=0; i<ids.length; i+=40) {
        check();
        const group = ids.slice(i,i+40), photos = await avatarsFor(group);
        for (const id of group) {
          const image = imageFromData(Object.hasOwn(photos || {},id) ? photos[id] : null);
          if (!image) continue;
          const hash = createHash('sha256').update(image.bytes).digest('hex');
          if (!byHash.has(hash)) {
            try { const saved = await writeAsset(root,`a${hash}`,image,2*1024*1024,signal,'avatars'); byHash.set(hash,saved.path); avatarBytes += saved.bytes; }
            catch (error) {
              check();
              if (!['media_format','media_too_large'].includes(error.code)) throw error;
              byHash.set(hash,null);
            }
          }
          if (byHash.get(hash)) avatarRefs.set(id,byHash.get(hash));
        }
        report({stage:'media',phase:'media',processed:Math.min(i+40,ids.length),total:ids.length,indeterminate:false,detail:`正在处理发言人头像 · ${ns(Math.min(i+40,ids.length))} / ${ns(ids.length)}`},avatarStarted);
      }
    }
    async function sortMedia(input,output,keys) {
      try { await execute('/usr/bin/sort',['-s','-S','32M','--parallel','1','-T',staging,'-t','\t',...keys,'-o',output,input],
        {env:{...process.env,LC_ALL:'C'},signal,timeout:1800000}); }
      catch (error) {
        check();
        if (error.code==='ENOSPC' || /no space left on device/i.test(error.stderr || '')) throw fail('ENOSPC');
        throw fail('export_sort_failed');
      }
      check(); await fs.unlink(input);
    }
    if (plan.includeMedia) {
      if (!mediaCount) await withSink(mediaSpool,async()=>{});
      else {
        await sortMedia(mediaQueue,mediaPriority,['-k1,1nr','-k2,2nr']);
        await withSink(mediaUnsorted, async (write) => {
          let attempted = 0;
          const mediaStarted = performance.now(), referenceCache = new Map(), commit = limiter(1);
          function lookupKey(row) {
            const loc=row.exportAsset;
            if (!loc) return null;
            const strong = row.type==='sticker' ? loc.md5 || loc.url : row.category==='image' ? loc.inline || loc.digest || loc.identities?.length :
              row.category==='video' ? loc.ids?.length : row.category==='document' ? loc.digest : false;
            if (!strong) return null;
            // Keep original and inline/thumbnail references distinct. Search
            // results may also differ by message month for identical hashes.
            const {timestamp, ...fields}=loc;
            const date=timestamp ? new Date(timestamp*1000) : null;
            const month=date && Number.isFinite(date.valueOf()) ? `${date.getFullYear()}-${date.getMonth()}` : '';
            return createHash('sha256').update(JSON.stringify([row.type,row.category,month,fields])).digest('hex');
          }
          async function saveUnique(row) {
            const beforeResolve=performance.now();
            let raw;
            try { raw=await resolveAsset?.(row); }
            finally { metrics.assetResolveMs+=performance.now()-beforeResolve; }
            check();
            const payload=raw?.dataUrl ? imageFromData(raw.dataUrl) : raw;
            if (raw?.dataUrl && !payload) throw fail('media_format');
            const folder=row.category==='document'?'files':row.category==='audio'?'voices':'media';
            const beforeWrite=performance.now();
            try {
              const asset=await writeAsset(root,row.id,payload,Infinity,signal,folder);
              const ext=path.extname(asset.path), canonical=`${folder}/a${asset.sha256}${ext}`;
              await commit(async()=>{
                check();
                const target=path.join(root,canonical), temp=path.join(root,asset.path);
                const exists=await fs.stat(target).then(()=>true,(error)=>{if(error.code==='ENOENT')return false;throw error;});
                if (exists) await fs.unlink(temp);
                else {await fs.rename(temp,target);mediaBytes+=asset.bytes;metrics.uniqueMediaFiles++;}
              });
              return {...asset,path:canonical};
            } finally { metrics.assetWriteMs+=performance.now()-beforeWrite; }
          }
          async function processRow(row) {
            let asset;
            try {
              const key=lookupKey(row);
              let job=key && referenceCache.get(key);
              if (job) {
                metrics.reusedReferences++;
                referenceCache.delete(key); referenceCache.set(key,job);
              } else {
                job=saveUnique(row);
                if (key) {
                  referenceCache.set(key,job);
                  if (referenceCache.size>2048) referenceCache.delete(referenceCache.keys().next().value);
                  void job.catch(()=>{if(referenceCache.get(key)===job) referenceCache.delete(key);});
                }
              }
              asset=await job;
            } catch (error) {
              check();
              if (['ENOSPC','EDQUOT','EIO','EROFS','EACCES','EPERM'].includes(error.code)) throw error;
              const reason=mediaReasons.has(error.code || error.message)?error.code || error.message:'media_unavailable';
              asset={status:'unavailable',reason};
            }
            return {messageId:row.id,...asset};
          }
          for await (const asset of scheduleMedia(readSpool(mediaPriority,2),processRow,(row)=>row.type==='sticker'?'network':'local',check,mediaConcurrency)) {
            check();
            if (asset.status==='included') included++;
            else mediaFailures[asset.reason]=(mediaFailures[asset.reason]||0)+1;
            await write(`${Number(asset.messageId.slice(1))}\t${JSON.stringify(asset)}\n`);
            attempted++; mediaProcessed=attempted;
            if (attempted===1 || attempted===mediaCount || Date.now()>=nextProgress) {
              nextProgress=Date.now()+250;
              report({stage:'media',phase:'media',processed:attempted,total:mediaCount,indeterminate:false,
                detail:`附件 ${ns(attempted)} / ${ns(mediaCount)} · 已包含 ${ns(included)} · 未包含 ${ns(attempted-included)}`},mediaStarted);
              await yieldLoop();
            }
          }
        });
        await fs.unlink(mediaPriority);
        await sortMedia(mediaUnsorted,mediaSpool,['-k1,1n']);
      }
    }
    missing = mediaCount-included;
    measure('mediaMs');
    let written = 0;
    const documentStarted = performance.now();
    async function* finalRows() {
      const assets = plan.includeMedia ? readSpool(mediaSpool,1) : null;
      try {
        for await (const row of uniqueRows()) {
          const { avatarMember, exportAsset: _asset, ...record } = row;
          if (avatarRefs.has(avatarMember)) record.avatarPath = avatarRefs.get(avatarMember);
          if (eligibleMedia(row)) {
            const next = await assets.next();
            if (next.done || next.value.messageId !== row.id) throw fail('archive_media_index');
            const {messageId, ...asset} = next.value;
            record.asset = asset;
          }
          yield record;
          written++;
          if (written === 1 || written === count || Date.now() >= nextProgress) {
            nextProgress = Date.now()+250;
            peakRss = Math.max(peakRss,process.memoryUsage.rss());
            report({stage:'document',phase:'writing',processed:written,total:count,written,indeterminate:false,detail:`正在写入档案 · ${ns(written)} / ${ns(count)} 条`},documentStarted);
            await yieldLoop();
          }
        }
        if (assets && !(await assets.next()).done) throw fail('archive_media_index');
      } finally { await assets?.return(); }
    }
    let data = null;
    if (html) {
      data = 'data/archive-index.js';
      await Promise.all([
        textFile(path.join(root,name),viewer.html),
        textFile(path.join(root,'data/archive.css'),viewer.css),
        textFile(path.join(root,'data/archive-viewer.js'),viewer.script),
      ]);
      const index = {...info,version:4,media:{requested:plan.includeMedia,included,missing}};
      await withSink(path.join(root,data), async (indexWrite) => {
        await indexWrite(`window.__CHATSHUB_ARCHIVE__=${htmlScript(index).slice(0,-1)},"chunks":[`);
        let rows = [], bytes = 0, chunks = 0, chunkFirst = null, chunkLast = null, day = '';
        let kinds = new Set();
        const date = new Intl.DateTimeFormat('sv-SE',{timeZone:info.timezone,year:'numeric',month:'2-digit',day:'2-digit'});
        async function flushChunk() {
          if (!rows.length) return;
          check();
          const n = chunks++;
          await textFile(path.join(root,`data/chunk-${n+1}.js`),`window.__CHATSHUB_PAGE__={"index":${n},"rows":[${rows.join(',')} ]};\n`);
          await indexWrite(`${n ? ',' : ''}${JSON.stringify({count:rows.length,first:chunkFirst,last:chunkLast,day,kinds:[...kinds]})}`);
          rows=[]; bytes=0; chunkFirst=null; chunkLast=null; kinds.clear();
        }
        for await (const row of finalRows()) {
          if (row.asset?.status === 'unavailable') row.asset = {...row.asset,message:describeMediaReason(row.asset.reason)};
          const text = htmlScript(row), size = Buffer.byteLength(text);
          const nextDay = row.timestamp ? date.format(row.timestamp * 1000) : '';
          if (rows.length >= chunkRows || bytes + size > chunkBytes || (rows.length && day !== nextDay)) await flushChunk();
          day = nextDay; kinds.add(row.type === 'sticker' ? 'sticker' : row.category);
          rows.push(text); bytes += size;
          if (row.timestamp) { chunkFirst ??= row.timestamp; chunkLast = row.timestamp; }
        }
        await flushChunk(); await indexWrite(']};\n');
      },writtenDocument);
    } else {
      const document = path.join(root,name);
      await withSink(document, async (write) => {
        if (plan.format === 'json') await write(`${JSON.stringify(info).slice(0,-1)},"messages":[\n`);
        else if (plan.format === 'md') await write(markdownHeader(info,count)+'\n');
        else await write(csvHeader);
        let firstRow = true;
        for await (const row of finalRows()) {
          if (plan.format === 'json') await write(`${firstRow ? '' : ',\n'}${JSON.stringify(row)}`);
          else if (plan.format === 'md') await write(markdownRow(row)+'\n');
          else await write(csvRow(row)+'\r\n');
          firstRow = false;
        }
        if (plan.format === 'json') await write('\n]}\n');
      },writtenDocument);
    }
    measure('writeMs');
    if (plan.zip) {
      await withSink(path.join(root,'manifest.json'), async (write) => {
        const meta = {...info,documents:[name],data,...(html ? {layout:'timeline-v4',avatars:{members:avatarRefs.size,files:new Set(avatarRefs.values()).size}} : {})};
        await write(`${JSON.stringify(meta).slice(0,-1)},"media":${JSON.stringify({requested:plan.includeMedia,included,missing,bytes:mediaBytes,failures:mediaFailures}).slice(0,-1)},"items":[\n`);
        let first = true;
        if (plan.includeMedia) for await (const asset of readSpool(mediaSpool,1)) {
          check();
          await write(`${first ? '' : ',\n'}${JSON.stringify(asset)}`);
          first = false;
        }
        await write('\n]}}\n');
      },writtenDocument);
      check();
      textEstimate = documentBytes;
      const packing = {stage:'compress',phase:'compressing',processed:count,total:0,indeterminate:true,detail:'正在压缩 ZIP…'};
      report(packing);
      let packingActive = true, checking = false;
      const sampler = setInterval(async ()=>{
        if (checking) return;
        checking = true;
        try {
          const size = (await fs.stat(output).catch(()=>null))?.size;
          if (packingActive && Number.isFinite(size)) {packedBytes=size;report(packing);}
        } finally { checking=false; }
      },1000);
      try { await execute('/usr/bin/ditto',['-c','-k','--norsrc',root,output],{timeout:1800000,signal}); }
      finally { packingActive=false;clearInterval(sampler); }
      packedBytes = (await fs.stat(output)).size;
      await fs.chmod(output,0o600);
      check();
      report({stage:'compress',phase:'compressing',processed:count,total:0,indeterminate:true,detail:'正在校验 ZIP…'});
      await execute('/usr/bin/unzip',['-tq',output],{timeout:1800000,signal});
    }
    measure('packAndVerifyMs');
    check();
    const stat = await fs.stat(output);
    if (!stat.isFile() || !stat.size) throw fail('archive_empty_output');
    check();
    await fs.rename(output,destination);
    return {ok:true,count,included,missing,mediaRequested:plan.includeMedia,outputPath:destination,outputBytes:stat.size,archiveBytes:documentBytes+avatarBytes+mediaBytes,coverage,requested:info.filters,mediaFailures,
      metrics:{...metrics,assetResolveMs:Math.round(metrics.assetResolveMs),assetWriteMs:Math.round(metrics.assetWriteMs),scanned,reorderedOnDisk:needsSort,spoolBytes:readBytes,peakMainRssBytes:peakRss}};
  } finally { await fs.rm(staging,{recursive:true,force:true}).catch(()=>{}); }
}

module.exports = { saveStreamConversationArchive };
