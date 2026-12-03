'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const {classify,identity}=require('../storage/files');
const {readExact}=require('../shared/read-exact');
const SCHEME = 'chatshub-media';
const hash = (x) => typeof x === 'string' && /^[a-f\d]{32}$/i.test(x);
const videoName = /^([a-f0-9]{32})(_raw)?\.mp4$/i;
const posterName = /^([a-f0-9]{32})(_raw)?(_thumb)?\.jpg$/i;

function videoLocator(content, timestamp, chatId) {
  const xml = content.slice(0, 65536).replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"');
  const tag = /<videomsg\b[^>]*>/i.exec(xml)?.[0] || '';
  const values = new Map([...tag.matchAll(/\s(rawmd5|newmd5|md5)\s*=\s*["']([a-f\d]{32})["']/gi)].map((m) => [m[1].toLowerCase(),m[2].toLowerCase()]));
  const ids = ['rawmd5','newmd5','md5'].map(key=>values.get(key)).filter(Boolean);
  const number = (key) => Number(new RegExp(`\\s${key}\\s*=\\s*["'](\\d{1,12})["']`, 'i').exec(tag)?.[1]) || 0;
  return { ids: [...new Set(ids)], timestamp, chatId, byteLength: number('length'), duration: number('playlength'), width: number('cdnthumbwidth'), height: number('cdnthumbheight') };
}

async function confinedAsset(root, candidate, kind = 'video') {
  const file = await fs.realpath(candidate);
  const relative = path.relative(root,file).split(path.sep);
  if (file!==candidate || relative.length!==4 || relative[0]!=='msg' || relative[1]!=='video' ||
      !/^\d{4}-\d{2}$/.test(relative[2]) || !(kind==='poster'?posterName:videoName).test(relative[3])) throw new Error('video_missing');
  return file;
}
const confinedVideo=(root,file)=>confinedAsset(root,file);
async function inspectStoredVideo(handle, file, size) {
  if (size<12) return null;
  const header=Buffer.alloc(12), {bytesRead}=await handle.read(header,0,12,0);
  if(bytesRead<12)return null;
  const atom=header.toString('ascii',4,8), mov=/\.mov$/i.test(file);
  if(atom!=='ftyp' && !(mov&&['moov','mdat','wide','free'].includes(atom)))return null;
  return mov?'video/quicktime':'video/mp4';
}

async function mp4Boxes(handle,start,end,names) {
  const found = new Map(), header = Buffer.alloc(16);
  for (let i = 0; i < 512 && start + 8 <= end; i++) {
    const { bytesRead } = await handle.read(header, 0, Math.min(16,end-start), start);
    if (bytesRead < 8) return null;
    let bytes = header.readUInt32BE(0), prefix = 8;
    if (bytes === 1) {
      if (bytesRead < 16) return null;
      bytes = Number(header.readBigUInt64BE(8)); prefix = 16;
    } else if (!bytes) bytes = end - start;
    if (!Number.isSafeInteger(bytes) || bytes < prefix || start + bytes > end) return null;
    const name=header.toString('ascii',4,8);
    if(names.has(name)&&!found.has(name))found.set(name,[start+prefix,start+bytes]);
    if(found.size===names.size)return found;
    start += bytes;
  }
  return found;
}

async function mp4Duration(file, size) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const moov = (await mp4Boxes(handle,0,size,new Set(['moov'])))?.get('moov');
    const mvhd = moov && (await mp4Boxes(handle,...moov,new Set(['mvhd'])))?.get('mvhd');
    if (!mvhd) return undefined;
    const header = Buffer.alloc(32);
    const { bytesRead } = await handle.read(header, 0, Math.min(32, mvhd[1] - mvhd[0]), mvhd[0]);
    if (header[0] === 0 && bytesRead >= 20 && header.readUInt32BE(12)) return header.readUInt32BE(16) / header.readUInt32BE(12);
    if (header[0] === 1 && bytesRead >= 32 && header.readUInt32BE(20)) return Number(header.readBigUInt64BE(24)) / header.readUInt32BE(20);
  } finally { await handle.close(); }
}

// A connection-scoped index, shared by chat playback and exports. Never
// follow symlinked account subdirectories or file aliases.
function createWechatVideoIndex(root, {ttlMs=20000}={}) {
  let snapshot, pending;
  const hashes=new Map();
  async function build(){
    const directory=path.join(root,'msg','video');
    const byMonth=new Map(), byKey=new Map();
    if(await fs.realpath(directory).catch(()=>null)!==directory)return {byMonth,byKey};
    const months=(await fs.readdir(directory,{withFileTypes:true}).catch(()=>[]))
      .filter(entry=>entry.isDirectory()&&/^\d{4}-\d{2}$/.test(entry.name)).map(entry=>entry.name).sort().reverse().slice(0,120);
    for(const month of months){
      const parent=path.join(directory,month);
      if(await fs.realpath(parent).catch(()=>null)!==parent)continue;
      const rows=await fs.readdir(parent,{withFileTypes:true}).catch(()=>[]);
      const posters=new Map(), assets=[];
      for(const row of rows)if(row.isFile()){
        const match=posterName.exec(row.name);
        if(!match)continue;
        const key=`${match[1].toLowerCase()}${match[2]?'_raw':''}`;
        if(!posters.has(key)||match[3])posters.set(key,path.join(parent,row.name));
      }
      for(const row of rows)if(row.isFile()){
        const match=videoName.exec(row.name);
        if(!match)continue;
        const id=match[1].toLowerCase(), raw=!!match[2], key=raw?`${id}_raw`:id;
        const asset={month,raw,file:path.join(parent,row.name),poster:posters.get(key)||(raw?posters.get(id):undefined)};
        assets.push(asset);
        if(!byKey.has(id))byKey.set(id,[]);
        byKey.get(id).push(asset);
      }
      byMonth.set(month,assets);
    }
    return {byMonth,byKey};
  }
  return {
    async list(refresh=false){
      if(pending)return pending;
      if(!refresh&&snapshot&&Date.now()-snapshot.at<ttlMs)return snapshot.index;
      pending=build().then(index=>{index.scannedAt=Date.now();snapshot={index,at:index.scannedAt};return index;}).finally(()=>{pending=null;});
      return pending;
    },
    async memoHash(key,read){
      if(hashes.has(key))return hashes.get(key);
      const digest=await read();
      if(digest){
        hashes.set(key,digest);
        if(hashes.size>1024)hashes.delete(hashes.keys().next().value);
      }
      return digest;
    },
  };
}

const POSTER_LIMIT=2*1024**2;
async function inspectPoster(handle,size){
  if(size<4||size>POSTER_LIMIT)return false;
  const header=await readExact(handle,3);
  return !!header&&header[0]===255&&header[1]===216&&header[2]===255;
}
async function readPoster(root,poster,bytes=false){
  let handle;
  try{
    await confinedAsset(root,poster,'poster');
    handle=await fs.open(poster,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const st=await handle.stat({bigint:true});
    if(!st.isFile()||!await inspectPoster(handle,Number(st.size)))return null;
    if(!bytes)return {root,file:poster,fingerprint:identity(st),kind:'poster'};
    return await readExact(handle,Number(st.size));
  }catch{return null;}
  finally{await handle?.close().catch(()=>{});}
}

// Metadata fallback is restricted to the message's month and requires a
// unique, corroborated result (or a matching content MD5).
async function matchMonthlyVideo(root, items, loc, signal, memoHash) {
  if (items.length > 1000) return null;
  let candidates = [];
  for (const item of items) {
    signal?.throwIfAborted();
    const file = await confinedVideo(root,item.file).catch(() => null);
    if (!file) continue;
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile() && stat.size >= 12) candidates.push({...item,file,size:stat.size,mtime:stat.mtimeMs});
  }
  let applied = 0;
  if (loc.byteLength) {
    const matches = candidates.filter(({size}) => size === loc.byteLength);
    if (matches.length) { candidates = matches; applied++; }
  }
  if (loc.width && loc.height) {
    const verified = [];
    for (const item of candidates) {
      signal?.throwIfAborted();
      if (item.poster) {
        const b=await readPoster(root,item.poster,true);
        if (!b) continue;
        let at = 2;
        while (at + 9 <= b.length && b[at] === 255) {
          const marker = b[at + 1], length = b.readUInt16BE(at + 2);
          if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && length >= 7) {
            if (b.readUInt16BE(at + 7) === loc.width && b.readUInt16BE(at + 5) === loc.height) verified.push(item);
            break;
          }
          if (length < 2 || marker === 0xda) break;
          at += 2 + length;
        }
      }
    }
    if (verified.length) { candidates = verified; applied++; }
  }
  if (loc.duration) {
    const verified = [];
    for (const item of candidates) {
      signal?.throwIfAborted();
      if (Math.abs((await mp4Duration(item.file, item.size).catch(() => undefined)) - loc.duration) <= 1.5) verified.push(item);
    }
    if (verified.length) { candidates = verified; applied++; }
  }
  if (applied >= 2 && candidates.length === 1) return candidates[0];
  if (!loc.ids.length) return null;
  const matches = [];
  let budget = 256 * 1024 ** 2;
  for (const item of candidates) {
    const {file,size,mtime}=item;
    signal?.throwIfAborted();
    async function readHash() {
      if ((budget -= size) < 0) return null;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!handle) return null;
      try {
        const actual=await handle.stat();
        if (!actual.isFile()||actual.size!==size || actual.mtimeMs!==mtime) return null;
        const hash = createHash('md5');
        for await (const chunk of handle.createReadStream({end:size-1,autoClose:false,signal})) hash.update(chunk);
        return hash.digest('hex');
      } catch { return null; }
      finally { await handle.close(); }
    }
    const md5=memoHash ? await memoHash(JSON.stringify([file,size,mtime]),readHash) : await readHash();
    if (budget<0) return null;
    if (md5 && loc.ids.includes(md5)) matches.push(item);
  }
  signal?.throwIfAborted();
  return matches.length === 1 ? matches[0] : null;
}

async function playableVideo(root, candidate) {
  let handle;
  try {
    const file=await confinedVideo(root,candidate.file);
    handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const st=await handle.stat({bigint:true}), size=Number(st.size);
    if(!st.isFile()||!Number.isSafeInteger(size)||!await inspectStoredVideo(handle,file,size))return null;
    const boxes=await mp4Boxes(handle,0,size,new Set(['ftyp','moov','mdat']));
    // Check the MP4 container, not codec support. The renderer still tries
    // alternate copies if its decoder cannot open this verified container.
    if(!['ftyp','moov','mdat'].every(key=>{const range=boxes?.get(key);return range&&range[1]>range[0];}))return null;
    const fingerprint=identity(st);
    if(identity(await handle.stat({bigint:true}))!==fingerprint)return null;
    const poster=candidate.poster?await readPoster(root,candidate.poster):null;
    return {root,file,fingerprint,...(poster&&{poster})};
  }catch{return null;}
  finally{await handle?.close().catch(()=>{});}
}

// TraceMemo parity: message hash priority, hardlink aliases first, indexed
// same-name/alternate lookups, and a corroborated month-local fallback.
async function locateWechatVideo(root, loc, resolveHash, signal, {
  index=createWechatVideoIndex(root), refresh=false, maxCandidates=1, memoHash=index.memoHash, heavy=(fn)=>fn(),
}={}) {
  const ids=[...new Set((loc?.ids||[]).filter(hash).map(id=>id.toLowerCase()))].slice(0,3);
  if(!ids.length&&!(loc&&(loc.byteLength||loc.duration||(loc.width&&loc.height))))throw new Error('video_reference_missing');
  signal?.throwIfAborted();
  const timestamp=new Date(loc.timestamp*1000);
  const month=loc.timestamp&&Number.isFinite(timestamp.valueOf())?`${timestamp.getFullYear()}-${String(timestamp.getMonth()+1).padStart(2,'0')}`:'';
  const mapped=[];
  for(const id of ids){
    signal?.throwIfAborted();
    const result=await Promise.resolve().then(()=>resolveHash(id)).catch(()=>null);
    if(hash(result?.resolved_md5))mapped.push(result.resolved_md5.toLowerCase());
  }
  const keys=[...new Set([...mapped,...ids])], limit=Math.max(1,Math.min(3,maxCandidates));
  let incomplete=false;
  async function find(snapshot){
    const seen=new Set(), found=[];
    for(const key of keys){
      const files=(snapshot.byKey.get(key)||[]).slice().sort((a,b)=>
        Number(b.month===month)-Number(a.month===month)||b.month.localeCompare(a.month)||Number(a.raw)-Number(b.raw)||a.file.localeCompare(b.file));
      for(const candidate of files){
        signal?.throwIfAborted();
        if(seen.has(candidate.file))continue;
        seen.add(candidate.file);
        const asset=await playableVideo(root,candidate);
        if(asset)found.push(asset);else incomplete=true;
        if(found.length>=limit)return found;
      }
    }
    return found;
  }
  let snapshot=await index.list(refresh), found=await find(snapshot);
  if(!found.length&&!refresh&&Date.now()-snapshot.scannedAt>=1000){
    // A download started in WeChat need not wait for the index TTL.
    snapshot=await index.list(true);
    found=await find(snapshot);
  }
  if(!found.length&&month){
    const candidate=await heavy(()=>matchMonthlyVideo(root,snapshot.byMonth.get(month)||[],{...loc,ids:keys},signal,memoHash));
    if(candidate){
      const asset=await playableVideo(root,candidate);
      if(asset)found.push(asset);else incomplete=true;
    }
  }
  signal?.throwIfAborted();
  if(!found.length)throw new Error(incomplete?'video_incomplete':'video_missing');
  return {...found[0],alternates:found.slice(1)};
}

function rangeFor(value, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  if (!value) return { start:0, end:size-1 };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const first = m[1] ? Number(m[1]) : null, last = m[2] ? Number(m[2]) : null;
  if ((first != null && !Number.isSafeInteger(first)) || (last != null && !Number.isSafeInteger(last))) return null;
  const start = first ?? Math.max(0, size - last), end = first == null || last == null ? size-1 : Math.min(last,size-1);
  return start <= end && start < size ? { start, end } : null;
}

function createVideoTokens() {
  const entries = new Map();
  function touch(id,entry){entries.delete(id);entries.set(id,entry);}
  function drop(id) {
    const p = entries.get(id);
    if (!p) return;
    entries.delete(id);
    for (const stream of p.streams) stream.destroy();
  }
  return {
    grant(connectionId, { root, file, storageFingerprint, fingerprint, kind='video' }) {
      for (const [id, entry] of entries) if (entry.connectionId === connectionId && entry.file === file && entry.kind===kind && entry.storageFingerprint===storageFingerprint && entry.fingerprint===fingerprint) {
        touch(id,entry);
        return `${SCHEME}://local/${id}`;
      }
      while (entries.size >= 256) drop([...entries].find(([,entry])=>!entry.streams.size)?.[0]||entries.keys().next().value);
      const id = randomBytes(24).toString('hex');
      entries.set(id,{ connectionId, root, file, storageFingerprint, fingerprint, kind, streams:new Set() });
      return `${SCHEME}://local/${id}`;
    },
    revoke(connectionId) { for (const [id, entry] of entries) if (entry.connectionId === connectionId) drop(id); },
    async serve(request) {
      const id = new RegExp(`^${SCHEME}://local/([a-f0-9]{48})$`).exec(request.url)?.[1];
      const entry = entries.get(id);
      if (!entry) return new Response(null,{status:404});
      if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
      let handle;
      try {
        const fromStorage=!!entry.storageFingerprint;
        if(fromStorage){
          if(classify(path.relative(entry.root,entry.file))?.kind!=='video'||await fs.realpath(entry.file)!==entry.file)return new Response(null,{status:404});
        }else await confinedAsset(entry.root,entry.file,entry.kind);
        handle = await fs.open(entry.file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await handle.stat();
        if (!stat.isFile() || entries.get(id) !== entry) return new Response(null,{status:404});
        const fingerprint=entry.storageFingerprint||entry.fingerprint;
        if(fingerprint&&identity(await handle.stat({bigint:true}))!==fingerprint)return new Response(null,{status:404});
        const mime=entry.kind==='poster'?(await inspectPoster(handle,stat.size)?'image/jpeg':null):await inspectStoredVideo(handle,entry.file,stat.size);
        if (!mime || entries.get(id) !== entry) return new Response(null,{status:404});
        touch(id,entry);
        const header = request.headers.get('range'), range = rangeFor(header,stat.size);
        if (!range) return new Response(null,{status:416,headers:{'Content-Range':`bytes */${stat.size}`}});
        const { start,end } = range, headers = { 'Content-Type':mime,'Accept-Ranges':'bytes','Content-Length':String(end-start+1),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff' };
        if (header) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        if (request.method === 'HEAD') return new Response(null,{status:header?206:200,headers});
        if (entry.streams.size >= 4) return new Response(null,{status:429});
        const stream = handle.createReadStream({start,end}); handle = null;
        try {
          entry.streams.add(stream); stream.once('close',()=>entry.streams.delete(stream));
          return new Response(Readable.toWeb(stream),{status:header?206:200,headers});
        } catch {
          entry.streams.delete(stream);
          stream.destroy();
          throw new Error('stream_failed');
        }
      } catch { return new Response(null,{status:404}); }
      finally { await handle?.close().catch(()=>{}); }
    },
  };
}
module.exports = { SCHEME, videoLocator, createWechatVideoIndex, locateWechatVideo, rangeFor, createVideoTokens, inspectStoredVideo };
