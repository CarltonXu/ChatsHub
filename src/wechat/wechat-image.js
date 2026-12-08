'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { binary, messageContent } = require('./wechat-message');
const { spawn } = require('node:child_process');
const { createDecipheriv, createHash } = require('node:crypto');
const { readExact } = require('../shared/read-exact');
const MAX = 8 * 1024 * 1024;
const DAT_V4 = '070856320807';
const error = (code) => Object.assign(new Error(code), { code });

function mime(data) {
  if (data.length < 12) return null;
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
function dataUrl(data) {
  const type = mime(data);
  if (!type) { const err = error(data.toString('ascii',0,4) === 'wxgf' ? 'image_wxgf' : 'image_format'); if (err.code === 'image_wxgf') err.bytes = data; throw err; }
  return `data:${type};base64,${data.toString('base64')}`;
}
function decodeImage(data, keys = {}) {
  if (!Buffer.isBuffer(data) || data.length > MAX) throw error('image_too_large');
  if (mime(data)) return dataUrl(data);
  if (!data.subarray(0,6).equals(Buffer.from(DAT_V4,'hex'))) return dataUrl(data);
  if (data.length < 31) throw error('image_format');
  const aesSize = data.readUInt32LE(6), xorSize = data.readUInt32LE(10);
  const boundary = 15 + aesSize + 16 - (aesSize % 16);
  if (boundary > data.length || xorSize > data.length - boundary) throw error('image_format');
  if (!keys.aes || (xorSize && !Number.isInteger(keys.xor))) throw error('image_key_required');
  let prefix;
  try {
    const cipher = createDecipheriv('aes-128-ecb', keys.aes, null);
    prefix = Buffer.concat([cipher.update(data.subarray(15, boundary)), cipher.final()]);
    if (prefix.length !== aesSize) throw new Error();
  } catch { throw error('image_key_invalid'); }
  const end = data.length - xorSize;
  const tail = Buffer.from(data.subarray(end));
  for (let i = 0; i < tail.length; i++) tail[i] ^= keys.xor;
  const plain = Buffer.concat([prefix, data.subarray(boundary, end), tail]);
  try { return dataUrl(plain); } catch (e) { if (e.code === 'image_wxgf') throw e; throw error('image_key_invalid'); }
}
function parseImageKeys(aesInput, xorInput) {
  const aes = typeof aesInput === 'string' ? aesInput.trim() : '';
  const xor = typeof xorInput === 'string' ? xorInput.trim() : '';
  if (!/^[\x21-\x7e]{16}$/.test(aes) || (xor && !/^(?:0x[0-9a-f]{1,2}|\d{1,3})$/i.test(xor))) throw error('image_key_format');
  const byte = xor ? Number(xor) : undefined;
  if (byte > 255) throw error('image_key_format');
  return { aes: Buffer.from(aes, 'ascii'), xor: byte };
}
const PICK = ['ImgBuf','imgBuf','img_buf','imageBuffer','image_buffer','thumbBuffer','thumb_buffer','WCDB_CT_img_buf','WCDB_CT_ImgBuf'];
function imageLocator(row, timestamp, chatId, decoded = messageContent(row)) {
  const snippet = decoded.slice(0, 65536);
  const ids = new Set();
  const resourceIds = new Set();
  const add = (value, file = false) => {
    if (typeof value === 'string' && (file ? /^[a-f0-9]{8,64}$/i : /^[a-f0-9]{16,64}$/i).test(value)) {
      ids.add(value.toLowerCase());resourceIds.add(value.toLowerCase());
    }
  };
  const tag = /<img\b[^>]*>/i.exec(snippet)?.[0] || '';
  for (const attr of ['md5','cdnthumbmd5','thumbmd5','origmd5']) {
    add(new RegExp(`\\s${attr}\\s*=\\s*["']([a-f0-9]{32})["']`,'i').exec(tag)?.[1]);
    add(new RegExp(`<${attr}>\\s*([a-f0-9]{32})\\s*</${attr}>`,'i').exec(snippet)?.[1]);
  }
  const addDatName = (value) => {
    if (typeof value !== 'string') return;
    const base = /^(?:.*[\\/])?([a-f0-9]{8,64})(?:(?:_[a-z]+(?:_M)?|\.(?:t|thumb|h|hd))?\.dat)?$/i.exec(value.trim())?.[1];
    add(base,true);
  };
  for (const field of ['datName','dat_name','imageDatName','image_dat_name']) addDatName(row[field]);
  try { const r = JSON.parse(snippet); add(r?.md5); add(r?.content); addDatName(r?.datName); addDatName(r?.imageDatName); } catch { /* XML is common. */ }
  for (const key of ['packed_info_data','packed_info','packedInfoData','packedInfo','PackedInfoData','PackedInfo','WCDB_CT_packed_info_data','WCDB_CT_packed_info','WCDB_CT_PackedInfoData','WCDB_CT_PackedInfo']) {
    const bytes = binary(row[key]);
    const text = bytes?.length <= 65536 ? bytes.toString('latin1') : typeof row[key] === 'string' && row[key].length <= 65536 ? row[key] : '';
    for (const match of text.matchAll(/(?:^|[^a-f0-9])([a-f0-9]{8,64})(?:_[a-z]+(?:_M)?|\.(?:t|thumb|h|hd))?\.dat/gi)) add(match[1],true);
    if (ids.size < 2) for (const match of text.matchAll(/(?:^|[^a-f0-9])([a-f0-9]{32})(?![a-f0-9])/gi)) ids.add(match[1].toLowerCase());
  }
  const inline = PICK.map((key) => {
    const value = row[key];
    if (typeof value === 'string' && /^data:image\//i.test(value) && value.length <= 256 * 1024) return value;
    const bytes = binary(value);
    return bytes?.length <= 128 * 1024 && mime(bytes) ? bytes.toString('base64') : null;
  }).find(Boolean);
  return { digest: [...ids][0], identities: [...ids].slice(0, 6), resourceIds:[...resourceIds].slice(0,6), timestamp, chatId, inline };
}

async function imageMonths(root) {
  return (await fs.readdir(root,{withFileTypes:true}).catch(() => [])).filter((e) => e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name)).map((e) => e.name).sort().reverse().slice(0,60);
}

async function convertWxgf(data, signal) {
  signal?.throwIfAborted();
  for (let i = 4; i < Math.min(data.length - 12, 4096); i++) {
    if ((data[i] === 0xff || data[i] === 0x89) && mime(data.subarray(i))) return dataUrl(data.subarray(i));
  }
  const marker = Buffer.from([0,0,0,1]);
  let selected;
  for (let i = data[4] >= 5 && data[4] < data.length ? data[4] : 5; i < data.length;) {
    const at = data.indexOf(marker, i);
    if (at < 4) break;
    const size = data.readUInt32BE(at - 4);
    if (size >= 8 && at + size <= data.length) { if (!selected || size > selected.length) selected = data.subarray(at,at+size); i = at+size; }
    else i = at+4;
  }
  if (!selected) {
    const at = data.subarray(0,4096).indexOf(marker,4);
    if (at >= 0) selected = data.subarray(at);
  }
  if (!selected) throw error('image_format');
  const ffmpeg = await require('../shared/ffmpeg-bin').resolveFfmpegBin();
  if (!ffmpeg) throw error('image_wxgf');
  return new Promise((resolve,reject) => {
    const child = spawn(ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-threads','1','-max_pixels','16000000','-f','hevc','-i','pipe:0','-frames:v','1','-vf','scale=min(1920\\,iw):-2','-c:v','png','-threads','1','-f','image2pipe','pipe:1'], { stdio:['pipe','pipe','ignore'] });
    const chunks = []; let size = 0;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) abort();
    const timeout = setTimeout(abort,7000);
    const finish = () => {clearTimeout(timeout);signal?.removeEventListener('abort',abort);};
    child.stdout.on('data',(chunk) => { if ((size += chunk.length) > MAX) child.kill('SIGKILL'); else chunks.push(chunk); });
    child.stdin.on('error',()=>{});
    child.once('error',()=>{ finish(); reject(error('image_wxgf')); });
    child.once('close',(code)=>{ finish(); try { if (code || size > MAX || !size) throw error('image_wxgf'); resolve(dataUrl(Buffer.concat(chunks))); } catch { reject(error('image_wxgf')); } });
    child.stdin.end(selected);
  });
}
async function readSafe(root, candidate) {
  const baseRoot = await fs.realpath(root);
  const file = await fs.realpath(candidate);
  const relative = path.relative(baseRoot, file).replaceAll('\\', '/');
  if (!relative || path.isAbsolute(relative) || relative.startsWith('../') || !/^(?:msg|cache)\//i.test(relative) || !/\.(dat|png|jpe?g|webp|gif)$/i.test(file)) throw error('image_path');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX) throw error('image_too_large');
    return await readExact(handle, stat.size, { allowShort: true });
  } finally { await handle.close(); }
}
const HIGH_VARIANTS = ['_hd.dat','.hd.dat','_h_M.dat','_h.dat','.h.dat'];
const STANDARD_VARIANTS = ['.dat','.jpg','.jpeg','.png','.webp','.gif'];
const PREVIEW_VARIANTS = ['_t_M.dat','_t.dat','.t.dat','.thumb.dat','_thumb.dat','_b.dat','_w.dat','_c.dat'];
function imageQuality(file, via) {
  if (!file || via === 'cache' || path.dirname(file).split(path.sep).some((part) => /^bubble$/i.test(part))) return 'preview';
  const name = path.basename(file).toLowerCase();
  if (PREVIEW_VARIANTS.some((suffix) => name.endsWith(suffix.toLowerCase()))) return 'preview';
  return !name.endsWith('.dat') || HIGH_VARIANTS.some((suffix) => name.endsWith(suffix.toLowerCase())) ? 'high' : 'standard';
}
async function decodeStoredImage(bytes,keys,signal){
  try{return decodeImage(bytes,keys);}
  catch(e){if(e.code!=='image_wxgf'||!e.bytes)throw e;return convertWxgf(e.bytes,signal);}
}
async function loadWechatImage(root, loc, lookup, keys, { details = false, original = false, preserveWxgf = false, preferPreview = false, requireEncrypted = false, validate, readDirectory = (dir) => fs.readdir(dir).catch(()=>[]), readMonths = imageMonths, heavy = (fn)=>fn(), timing = ()=>{}, signal } = {}) {
  signal?.throwIfAborted();
  let plainFound = false;
  const emit = (url, encrypted, via, candidate) => {
    if (validate && !validate(url)) throw error(encrypted ? 'image_key_invalid' : 'image_format');
    return details ? { url, encrypted, via, quality:imageQuality(candidate, via) } : url;
  };
  if (!loc) throw error('image_not_loaded');
  if (loc.inline && !original) {
    const value = loc.inline.replace(/^data:image\/[a-z0-9.+-]+;base64,/i,'');
    const bytes = Buffer.from(value,'base64');
    if (mime(bytes)) {
      if (!requireEncrypted) { try { return emit(dataUrl(bytes),false,'inline'); } catch { /* Try a matching attachment. */ } }
      else plainFound = true;
    }
  }
  const candidates = new Set();
  const identities = [...new Set([loc.datName, loc.digest, ...(loc.identities || [])].filter((x) => typeof x === 'string' && /^[a-f0-9]{8,64}$/i.test(x)))].slice(0,6);
  if (!identities.length) throw error(plainFound ? 'image_plain_sample' : 'image_reference_missing');
  const date = new Date(loc.timestamp * 1000);
  const preferred = loc.timestamp && Number.isFinite(date.valueOf()) ? [`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`, date.toISOString().slice(0,7)] : [];
  const session = /^[a-f0-9]{32}$/i.test(loc.chatId) ? loc.chatId.toLowerCase() : createHash('md5').update(loc.chatId).digest('hex');
  const attach = path.join(root,'msg','attach',session), cache = path.join(root,'cache');
  const [attachMonths, cacheMonths] = await Promise.all([readMonths(attach), original ? [] : readMonths(cache)]);
  const variants = ['.dat','_hd.dat','_h_M.dat','_h.dat','_M.dat','_b.dat','_w.dat','_c.dat','_t_M.dat','_t.dat','.t.dat','.thumb.dat','_thumb.dat','.jpg','.png','.webp'];
  const collect = async (dir, extensions = variants) => {
    signal?.throwIfAborted();
    const read = await readDirectory(dir);
    const entries = read instanceof Set ? read : new Set(read);
    let lower;
    const add = (id, ext) => {
      const target = id + ext;
      if (entries.has(target)) { candidates.add(path.join(dir, target)); return; }
      if (!lower) {
        lower = new Map();
        for (const name of entries) if (typeof name === 'string') { const key = name.toLowerCase(); if (!lower.has(key)) lower.set(key, name); }
      }
      const actual = lower.get(target.toLowerCase());
      if (actual) candidates.add(path.join(dir, actual));
    };
    if (original || preferPreview) for (const ext of extensions) for (const id of identities) add(id,ext);
    else for (const id of identities) for (const ext of extensions) add(id,ext);
  };
  let failure, wxgfOriginal, conversions = 0;
  const attempt = async (candidate, via) => {
    let encrypted = false;
    try {
      const beforeRead=performance.now();
      const data = await readSafe(root,candidate);
      timing('imageDiskMs',performance.now()-beforeRead);
      encrypted = data.subarray(0,6).toString('hex') === DAT_V4;
      if (requireEncrypted && !encrypted) { plainFound = true; return null; }
      if (requireEncrypted && Number.isInteger(keys?.xor) && data.length >= 14 && !data.readUInt32LE(10)) {
        plainFound = true; return null; // Does not verify the supplied XOR value.
      }
      const beforeDecode=performance.now();
      try {return emit(decodeImage(data,keys),encrypted,via,candidate);}
      finally {timing('imageDecodeMs',performance.now()-beforeDecode);}
    } catch (e) {
      if (original && preserveWxgf && e.code === 'image_wxgf' && e.bytes && !wxgfOriginal) wxgfOriginal=e.bytes;
      if (e.code === 'image_wxgf' && e.bytes && ++conversions <= (original ? 2 : 1)) {
        try { return emit(await heavy(async()=>{
          signal?.throwIfAborted();const before=performance.now();
          try {return await convertWxgf(e.bytes,signal);} finally {timing('imageDecodeMs',performance.now()-before);}
        }),encrypted,via,candidate); } catch (error) { signal?.throwIfAborted(); e = error; }
      }
      if (!['ENOENT','ENOTDIR','image_path'].includes(e.code)) {
        if (!failure || e.code === 'image_key_required') failure = e;
      }
      return null;
    }
  };
  if (original) {
    const standard = new Map();
    const seen = new Set();
    const findHigh = async (files, via) => {
      for (const file of files) {
        signal?.throwIfAborted();
        if (seen.has(file)) continue;
        seen.add(file);
        const quality = imageQuality(file,via);
        if (quality === 'preview') continue;
        if (quality === 'standard') { standard.set(file,via); continue; }
        const result = await attempt(file,via);
        if (result) return result;
      }
      return null;
    };
    for (const month of new Set([...preferred,...attachMonths])) {
      for (const sub of ['Img','Image','image']) await collect(path.join(attach,month,sub),[...HIGH_VARIANTS,...STANDARD_VARIANTS,'_M.dat']);
      const result = await findHigh(candidates,'attachment');
      if (result) return result;
      candidates.clear();
    }
    for (const digest of identities.filter((x) => x.length === 32).slice(0,3)) {
      signal?.throwIfAborted();
      let linked;
      try { linked = (await lookup(digest))?.full_path; }
      catch (e) { failure ||= e; if (e.message === 'source_busy' || e.message === 'source_changed') break; continue; }
      if (typeof linked !== 'string' || !linked.trim()) continue;
      const linkedPath = path.isAbsolute(linked) ? linked : path.join(root, linked);
      const base = /^([a-f0-9]{8,64})(?:(?:_[a-z]+(?:_M)?|\.(?:t|thumb|h|hd)))?\.dat$/i.exec(path.basename(linkedPath))?.[1];
      const siblings = base ? HIGH_VARIANTS.map((suffix) => path.join(path.dirname(linkedPath),base+suffix)) : [];
      const result = await findHigh([...siblings,linkedPath,...(base ? ['.dat','_M.dat'].map((suffix) => path.join(path.dirname(linkedPath),base+suffix)) : [])],'hardlink');
      if (result) return result;
    }
    for (const [file,via] of standard) {
      signal?.throwIfAborted();
      const result = await attempt(file,via);
      if (result) return result;
    }
    signal?.throwIfAborted();
    if (wxgfOriginal) return { bytes:wxgfOriginal, ext:'wxgf', downloadOnly:true };
    throw failure || error('image_missing');
  }
  const findBubble = async (months) => {
    const extList = preferPreview ? [...new Set([...PREVIEW_VARIANTS,...variants])] : variants;
    for (const month of new Set(months)) {
      for (const sub of ['Bubble','Img','Image']) {
        await collect(path.join(cache,month,'Message',session,sub),extList);
        for (const candidate of candidates) { signal?.throwIfAborted(); const result = await attempt(candidate,'cache'); if (result) return result; }
        candidates.clear();
      }
    }
    return null;
  };
  if (preferPreview) {
    const preview = await findBubble(preferred);
    if (preview) return preview;
  }
  const attachVariants = preferPreview ? [...new Set([...PREVIEW_VARIANTS,...variants,...HIGH_VARIANTS])] : variants;
  for (const month of new Set([...preferred,...attachMonths])) {
    for (const sub of ['Img','Image','image']) await collect(path.join(attach,month,sub),attachVariants);
    for (const candidate of candidates) { signal?.throwIfAborted(); const result = await attempt(candidate,'attachment'); if (result) return result; }
    candidates.clear();
  }
  const preview = await findBubble(preferPreview ? cacheMonths.filter((month) => !preferred.includes(month)) : [...preferred,...cacheMonths]);
  if (preview) return preview;
  for (const digest of identities.filter((x) => x.length === 32).slice(0,3)) {
    signal?.throwIfAborted();
    try {
      const entry = await lookup(digest);
      const linked = entry?.full_path;
      if (typeof linked === 'string' && linked.trim()) {
        const linkedPath = path.isAbsolute(linked) ? linked : path.join(root, linked);
        const result = await attempt(linkedPath,'hardlink'); if (result) return result;
        const base = /^([a-f0-9]{16,64})(?:_[a-z]+(?:_M)?|\.t)?\.dat$/i.exec(path.basename(linkedPath))?.[1];
        if (base) for (const ext of variants) { const image = await attempt(path.join(path.dirname(linkedPath),base+ext),'hardlink'); if (image) return image; }
      }
    } catch { /* A cache miss must not break the message list. */ }
  }
  throw failure || error(plainFound ? 'image_plain_sample' : 'image_missing');
}
module.exports = { imageMonths, decodeImage, decodeStoredImage, imageQuality, parseImageKeys, imageLocator, loadWechatImage, readSafe };
