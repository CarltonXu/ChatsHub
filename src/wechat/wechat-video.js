'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const {classify,identity}=require('../storage/files');
const SCHEME = 'chatshub-media';
const hash = (x) => typeof x === 'string' && /^[a-f\d]{32}$/i.test(x);

function videoLocator(content, timestamp, chatId) {
  const xml = content.slice(0, 65536).replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"');
  const tag = /<videomsg\b[^>]*>/i.exec(xml)?.[0] || '';
  const ids = [...tag.matchAll(/\s(?:md5|newmd5|rawmd5)\s*=\s*["']([a-f\d]{32})["']/gi)].map((m) => m[1].toLowerCase());
  const number = (key) => Number(new RegExp(`\\s${key}\\s*=\\s*["'](\\d{1,12})["']`, 'i').exec(tag)?.[1]) || 0;
  return { ids: [...new Set(ids)], timestamp, chatId, byteLength: number('length'), duration: number('playlength'), width: number('cdnthumbwidth'), height: number('cdnthumbheight') };
}

async function confinedVideo(root, candidate) {
  const file = await fs.realpath(candidate);
  if (!/^msg\/video\/\d{4}-\d{2}\/[a-f0-9]{32}(?:_raw)?\.mp4$/i.test(path.relative(root,file))) throw new Error('video_missing');
  return file;
}
async function inspectStoredVideo(handle, file, size) {
  if (size<12) return null;
  const header=Buffer.alloc(12), {bytesRead}=await handle.read(header,0,12,0);
  if(bytesRead<12)return null;
  const atom=header.toString('ascii',4,8), mov=/\.mov$/i.test(file);
  if(atom!=='ftyp' && !(mov&&['moov','mdat','wide','free'].includes(atom)))return null;
  return mov?'video/quicktime':'video/mp4';
}

// Like TraceMemo, metadata fallback is restricted to the message's month and
// requires a unique, corroborated result (or a matching content MD5).
async function mp4Duration(file, size) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  async function box(start, end, name) {
    const header = Buffer.alloc(16);
    for (let i = 0; i < 256 && start + 8 <= end; i++) {
      const { bytesRead } = await handle.read(header, 0, 16, start);
      if (bytesRead < 8) return null;
      let bytes = header.readUInt32BE(0), prefix = 8;
      if (bytes === 1) {
        if (bytesRead < 16) return null;
        bytes = Number(header.readBigUInt64BE(8)); prefix = 16;
      } else if (!bytes) bytes = end - start;
      if (!Number.isSafeInteger(bytes) || bytes < prefix || start + bytes > end) return null;
      if (header.toString('ascii', 4, 8) === name) return [start + prefix, start + bytes];
      start += bytes;
    }
    return null;
  }
  try {
    const moov = await box(0, size, 'moov');
    const mvhd = moov && await box(...moov, 'mvhd');
    if (!mvhd) return undefined;
    const header = Buffer.alloc(32);
    const { bytesRead } = await handle.read(header, 0, Math.min(32, mvhd[1] - mvhd[0]), mvhd[0]);
    if (header[0] === 0 && bytesRead >= 20 && header.readUInt32BE(12)) return header.readUInt32BE(16) / header.readUInt32BE(12);
    if (header[0] === 1 && bytesRead >= 32 && header.readUInt32BE(20)) return Number(header.readBigUInt64BE(24)) / header.readUInt32BE(20);
  } finally { await handle.close(); }
}

async function matchMonthlyVideo(root, monthDir, loc, signal, memoHash) {
  const items = (await fs.readdir(monthDir, { withFileTypes: true }).catch(() => []))
    .filter((item) => item.isFile() && /^[a-f0-9]{32}(?:_raw)?\.mp4$/i.test(item.name));
  if (items.length > 1000) return null;
  let candidates = [];
  for (const item of items) {
    signal?.throwIfAborted();
    const file = await confinedVideo(root, path.join(monthDir, item.name)).catch(() => null);
    if (!file) continue;
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile() && stat.size >= 12) candidates.push({file, size:stat.size, mtime:stat.mtimeMs});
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
      const stem = item.file.slice(0, -4);
      for (const suffix of ['_thumb.jpg', '.jpg']) {
        const poster = await fs.realpath(stem + suffix).catch(() => null);
        if (poster !== stem + suffix) continue;
        const stat = await fs.stat(poster).catch(() => null);
        if (!stat?.isFile() || stat.size > 2 * 1024 * 1024) continue;
        const b = await fs.readFile(poster).catch(() => null);
        if (!b || b[0] !== 255 || b[1] !== 216) continue;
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
        if (verified.at(-1) === item) break;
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
  if (applied >= 2 && candidates.length === 1) return candidates[0].file;
  if (!loc.ids.length) return null;
  const matches = [];
  let budget = 256 * 1024 ** 2;
  for (const {file, size, mtime} of candidates) {
    signal?.throwIfAborted();
    async function readHash() {
      if ((budget -= size) < 0) return null;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
      if (!handle) return null;
      try {
        const actual=await handle.stat();
        if (actual.size!==size || actual.mtimeMs!==mtime) return null;
        const hash = createHash('md5');
        for await (const chunk of handle.createReadStream({end:size-1,autoClose:false,signal})) hash.update(chunk);
        return hash.digest('hex');
      } catch { return null; }
      finally { await handle.close(); }
    }
    const md5=memoHash ? await memoHash(JSON.stringify([file,size,mtime]),readHash) : await readHash();
    if (budget<0) return null;
    if (md5 && loc.ids.includes(md5)) matches.push(file);
  }
  signal?.throwIfAborted();
  return matches.length === 1 ? matches[0] : null;
}

async function locateWechatVideo(root, loc, resolveHash, signal, {readDirectory,readMonths,memoHash,heavy=(fn)=>fn()}={}) {
  if (!loc?.ids?.length && !(loc && (loc.byteLength || loc.duration || (loc.width && loc.height)))) throw new Error('video_reference_missing');
  const directory = path.join(root,'msg','video');
  const months = readMonths ? await readMonths(directory) : (await fs.readdir(directory,{withFileTypes:true}).catch(()=>[])).filter((entry)=>entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name)).map((entry)=>entry.name).sort().reverse();
  const timestamp = new Date(loc.timestamp * 1000);
  const month = loc.timestamp && Number.isFinite(timestamp.valueOf()) ? `${timestamp.getFullYear()}-${String(timestamp.getMonth()+1).padStart(2,'0')}` : '';
  const ordered = [...new Set([...(month ? [month] : []), ...months])].slice(0,120);
  const search = async (hashes) => {
    if (!hashes.length) return null;
    for (const month of ordered) {
      const parent=path.join(directory,month);
      const names=readDirectory ? await readDirectory(parent) : null;
      for (const id of hashes) for (const suffix of ['.mp4','_raw.mp4']) {
        signal?.throwIfAborted();
        const name=id+suffix;
        if (names && !names.has(name)) continue;
        const found = await confinedVideo(root,path.join(parent,name)).catch(()=>null);
        if (found) { const stat = await fs.stat(found).catch(()=>null); if (stat?.isFile() && stat.size >= 12) return found; }
      }
    }
    return null;
  };
  const direct = await search(loc.ids);
  if (direct) return { root, file: direct };
  const mapped = [];
  for (const id of loc.ids.slice(0,3)) {
    try { const record = await resolveHash(id); if (hash(record?.resolved_md5)) mapped.push(record.resolved_md5.toLowerCase()); } catch { /* Optional hardlink database. */ }
  }
  const file = await search([...new Set(mapped)]) || (month ? await heavy(()=>matchMonthlyVideo(root,path.join(directory,month),loc,signal,memoHash)) : null);
  if (!file) throw new Error('video_missing');
  return { root, file };
}

function rangeFor(value, size) {
  if (!value) return { start:0, end:size-1 };
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2])) return null;
  const first = m[1] ? Number(m[1]) : null, last = m[2] ? Number(m[2]) : null;
  if ((first != null && !Number.isSafeInteger(first)) || (last != null && !Number.isSafeInteger(last))) return null;
  const start = first ?? Math.max(0, size - last), end = first == null || last == null ? size-1 : Math.min(last,size-1);
  return start <= end && start < size ? { start, end } : null;
}

function createVideoTokens() {
  const entries = new Map();
  function drop(id) {
    const p = entries.get(id);
    if (!p) return;
    entries.delete(id);
    for (const stream of p.streams) stream.destroy();
  }
  return {
    grant(connectionId, { root, file, storageFingerprint }) {
      for (const [id, entry] of entries) if (entry.connectionId === connectionId && entry.file === file && entry.storageFingerprint===storageFingerprint) return `${SCHEME}://local/${id}`;
      while (entries.size >= 64) drop(entries.keys().next().value);
      const id = randomBytes(24).toString('hex');
      entries.set(id,{ connectionId, root, file, storageFingerprint, streams:new Set() });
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
        }else if (await confinedVideo(entry.root,entry.file) !== entry.file) return new Response(null,{status:404});
        handle = await fs.open(entry.file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < 12 || entries.get(id) !== entry) return new Response(null,{status:404});
        if(fromStorage&&identity(await handle.stat({bigint:true}))!==entry.storageFingerprint)return new Response(null,{status:404});
        const mime=await inspectStoredVideo(handle,entry.file,stat.size);
        if (!mime || entries.get(id) !== entry) return new Response(null,{status:404});
        const header = request.headers.get('range'), range = rangeFor(header,stat.size);
        if (!range) return new Response(null,{status:416,headers:{'Content-Range':`bytes */${stat.size}`}});
        const { start,end } = range, headers = { 'Content-Type':mime,'Accept-Ranges':'bytes','Content-Length':String(end-start+1),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff' };
        if (header) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        if (request.method === 'HEAD') return new Response(null,{status:header?206:200,headers});
        if (entry.streams.size >= 4) return new Response(null,{status:429});
        const stream = handle.createReadStream({start,end}); handle = null;
        entry.streams.add(stream); stream.once('close',()=>entry.streams.delete(stream));
        return new Response(Readable.toWeb(stream),{status:header?206:200,headers});
      } catch { return new Response(null,{status:404}); }
      finally { await handle?.close().catch(()=>{}); }
    },
  };
}
module.exports = { SCHEME, videoLocator, locateWechatVideo, rangeFor, createVideoTokens, inspectStoredVideo };
