'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, createDecipheriv } = require('node:crypto');
const { decodeImage } = require('./wechat-image');
const { readExact } = require('../shared/read-exact');
const V4 = Buffer.from('070856320807', 'hex');
const CAP = 8 * 1024 * 1024;
const failure = (code) => Object.assign(new Error(code), { code });

function confined(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}
async function readEntries(folder, within, limit, handle) {
  try {
    const canonical = await fs.realpath(folder);
    if (!confined(within, canonical) && canonical !== within) return;
    const dir = await fs.opendir(canonical);
    for await (const item of dir) {
      if (--limit < 0) break;
      if (handle(item, path.join(canonical,item.name)) === false) break;
    }
  } catch { /* A missing or unreadable cache is not an empty chat. */ }
}
function cacheLocations(root, home, { platform = process.platform, env = process.env } = {}) {
  const dirs = new Map();
  function add(scope, rel) {
    if (!scope) return;
    dirs.set(path.join(scope, ...rel), scope);
  }
  if (home) {
    const base = path.join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data');
    for (const rel of [
      ['Documents', 'app_data', 'net', 'kvcomm'],
      ['Documents', 'xwechat', 'net', 'kvcomm'],
      ['Library', 'Application Support', 'com.tencent.xinWeChat', 'net', 'kvcomm'],
      ['Library', 'Application Support', 'com.tencent.xinWeChat', 'xwechat', 'net', 'kvcomm'],
    ]) add(base, rel);
  }
  const normalizedRoot = String(root || '').replaceAll('\\', '/');
  const verMatch = normalizedRoot.match(/^(.*\/com\.tencent\.xinWeChat\/(?:\d+\.\d+b\d+\.\d+|\d+\.\d+\.\d+))(\/|$)/i);
  if (verMatch) {
    const verBase = verMatch[1];
    add(verBase, ['net', 'kvcomm']);
    add(verBase, ['xwechat', 'net', 'kvcomm']);
  }
  const parts = root.split(path.sep), at = parts.lastIndexOf('xwechat_files');
  if (at > 0 && at === parts.length - 2) {
    const parent = parts.slice(0, at).join(path.sep) || path.sep;
    add(parent, ['app_data', 'net', 'kvcomm']);
    add(parent, ['xwechat', 'net', 'kvcomm']);
  }
  if (platform === 'win32') {
    const roaming = env?.APPDATA;
    const local = env?.LOCALAPPDATA;
    if (roaming) {
      const tencentRoaming = path.join(roaming, 'Tencent');
      add(tencentRoaming, ['xwechat', 'net', 'kvcomm']);
      add(tencentRoaming, ['xwechat_files', 'app_data', 'net', 'kvcomm']);
    }
    if (local) {
      const tencentLocal = path.join(local, 'Tencent');
      add(tencentLocal, ['xwechat', 'net', 'kvcomm']);
      add(tencentLocal, ['xwechat_files', 'app_data', 'net', 'kvcomm']);
      add(tencentLocal, ['WeChat', 'xwechat', 'net', 'kvcomm']);
    }
    let cursor = root;
    for (let depth = 0; cursor && depth < 6; depth++) {
      add(cursor, ['net', 'kvcomm']);
      add(cursor, ['app_data', 'net', 'kvcomm']);
      add(cursor, ['xwechat', 'net', 'kvcomm']);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return dirs;
}

async function readHints(root, home, envOpts, signal) {
  const hints = new Set();
  for (const [dir, scope] of cacheLocations(root, home, envOpts)) {
    signal?.throwIfAborted();
    await readEntries(dir, scope, 6000, (item) => {
      if (signal?.aborted || hints.size >= 192) return false;
      if (!item.isFile()) return;
      const m = /^key_(\d{1,10})_.+\.statistic$/i.exec(item.name);
      const n = Number(m?.[1]);
      if (n > 0 && n <= 0xffffffff) hints.add(n);
    });
  }
  return hints;
}
async function accountDirs(root, segments) {
  try { const dir = await fs.realpath(path.join(root,...segments)); return confined(root,dir) && (await fs.stat(dir)).isDirectory() ? dir : null; }
  catch { return null; }
}
async function samplesAt(root, dirs, maxSamples = 8, signal) {
  const thumbnails = [], others = [];
  const queue = dirs.filter(Boolean).map((dir)=>({dir,depth:0}));
  const visited = new Set();
  for (let scanned = 0; queue.length && scanned < 1200 && thumbnails.length < 64; scanned++) {
    signal?.throwIfAborted();
    const {dir,depth} = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    await readEntries(dir,root,2400,(entry,file)=> {
      if (signal?.aborted) return false;
      if (entry.isDirectory() && depth < 5 && queue.length < 2000) queue.push({dir:file,depth:depth+1});
      if (entry.isFile() && /\.dat$/i.test(entry.name)) {
        const list = /(?:_t|_t_m|_b|_thumb|\.thumb)\.dat$/i.test(entry.name) ? thumbnails : others;
        if (list.length < 64) list.push(file);
      }
    });
  }
  signal?.throwIfAborted();
  const sortByMtimeDesc = async (files) => {
    const withTime = await Promise.all(files.map(async (file) => {
      try { return { file, mtime: (await fs.stat(file)).mtimeMs }; }
      catch { return { file, mtime: 0 }; }
    }));
    withTime.sort((a, b) => b.mtime - a.mtime);
    return withTime.map((item) => item.file);
  };
  const ordered = [...await sortByMtimeDesc(thumbnails), ...await sortByMtimeDesc(others)];
  const samples = [];
  let bytes = 0;
  for (const file of ordered) {
    signal?.throwIfAborted();
    if (samples.length >= maxSamples || bytes >= 12 * 1024 ** 2) break;
    let handle;
    try {
      const canonical = await fs.realpath(file);
      const rel = path.relative(root, canonical).replaceAll('\\', '/');
      if (!confined(root, canonical) || !/^(?:msg\/attach|cache)\//i.test(rel)) continue;
      handle = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = await handle.stat();
      if (!st.isFile() || st.size < 31 || st.size > CAP || bytes + st.size > 16 * 1024 ** 2) continue;
      const header = await readExact(handle, 15);
      if (!header || !header.subarray(0, 6).equals(V4)) continue;
      const aes = header.readUInt32LE(6), xor = header.readUInt32LE(10);
      if (aes < 8 || 15 + aes + 16 - (aes % 16) + xor > st.size) continue;
      const data = await readExact(handle, st.size);
      if (!data) continue;
      bytes += data.length; samples.push(data);
    } catch { /* Try the next sample. */ }
    finally { await handle?.close().catch(()=>{}); }
  }
  return samples;
}

function* candidateKeys(root, account, hints) {
  const clean = (v) => /^wxid_/i.test(v) ? (/^wxid_[^_]+/i.exec(v)?.[0] || v) : v.replace(/_[a-z0-9]{4}$/i,'');
  const base = path.basename(root);
  const ids = [...new Set([account, base, clean(account || ''), clean(base)])].filter((v)=>typeof v === 'string' && /^[\w.-]{1,128}$/.test(v));
  for (const id of ids) for (const code of hints) {
    yield { aes: createHash('md5').update(`${code}${id}`).digest('hex').slice(0,16), xor: String(code & 255) };
  }
}
function matchesHeader(sample, key, { allowWxgf = false } = {}) {
  try {
    const aes = createDecipheriv('aes-128-ecb',key,null); aes.setAutoPadding(false);
    const head = aes.update(sample.subarray(15,31));
    return head.subarray(0,3).toString('hex') === 'ffd8ff' || head.subarray(0,8).toString('hex') === '89504e470d0a1a0a'
      || /^GIF8[79]a$/.test(head.toString('ascii',0,6)) || (head.toString('ascii',0,4) === 'RIFF' && head.toString('ascii',8,12) === 'WEBP')
      || (allowWxgf && head.toString('ascii',0,4) === 'wxgf');
  } catch { return false; }
}
function safeDimensions(mime, bytes) {
  let width, height;
  if (mime === 'image/png' && bytes.length >= 24 && bytes.toString('ascii',12,16) === 'IHDR') {
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20);
  } else if (mime === 'image/gif' && bytes.length >= 10) {
    width = bytes.readUInt16LE(6); height = bytes.readUInt16LE(8);
  } else if (mime === 'image/webp' && bytes.length >= 30) {
    const chunk = bytes.toString('ascii',12,16);
    if (chunk === 'VP8X') { width = 1 + bytes.readUIntLE(24,3); height = 1 + bytes.readUIntLE(27,3); }
    else if (chunk === 'VP8 ' && bytes.readUIntLE(23,3) === 0x2a019d) { width = bytes.readUInt16LE(26) & 0x3fff; height = bytes.readUInt16LE(28) & 0x3fff; }
    else if (chunk === 'VP8L' && bytes[20] === 0x2f) { const value = bytes.readUInt32LE(21); width = 1 + (value & 0x3fff); height = 1 + ((value >> 14) & 0x3fff); }
  } else if (mime === 'image/jpeg') {
    for (let at = 2; at + 4 < bytes.length;) {
      if (bytes[at++] !== 0xff) break;
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++];
      if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(at);
      if (length < 2 || at + length > bytes.length) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && length >= 7) {
        height = bytes.readUInt16BE(at+3); width = bytes.readUInt16BE(at+5); break;
      }
      at += length;
    }
  }
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16_000_000;
}
function checkDecoded(url) {
  const [type,b64] = url.split(',',2);
  const bytes = Buffer.from(b64 || '', 'base64');
  if (!safeDimensions(type.slice(5,-7), bytes)) return false;
  const end = (n) => bytes.subarray(bytes.length-n).toString('hex');
  if (type === 'data:image/jpeg;base64') return end(2) === 'ffd9';
  if (type === 'data:image/png;base64') return end(12) === '0000000049454e44ae426082';
  if (type === 'data:image/gif;base64') return bytes.at(-1) === 0x3b;
  if (type === 'data:image/webp;base64') return bytes.length >= 12 && bytes.readUInt32LE(4) + 8 === bytes.length;
  return false;
}

function inferXorFromSamples(samples) {
  const votes = new Map();
  let hasXorTail = false;
  for (const data of samples) {
    if (!Buffer.isBuffer(data) || data.length < 31) continue;
    const xorSize = data.readUInt32LE(10);
    if (xorSize < 2) continue;
    hasXorTail = true;
    const x = data[data.length - 2];
    const y = data[data.length - 1];
    const k = x ^ 0xff;
    if (k === (y ^ 0xd9)) {
      votes.set(k, (votes.get(k) || 0) + 1);
    }
  }
  let best = null;
  let bestCount = 0;
  for (const [k, count] of votes) {
    if (count > bestCount) {
      best = k;
      bestCount = count;
    }
  }
  if (best !== null) return best;
  return hasXorTail ? null : 0;
}

async function findImageScanTemplate(root, signal) {
  const [attachments, cache] = await Promise.all([accountDirs(root, ['msg', 'attach']), accountDirs(root, ['cache'])]);
  const samples = await samplesAt(root, [cache, attachments], 32, signal);
  signal?.throwIfAborted();
  const first = samples.find((data) => Buffer.isBuffer(data) && data.length >= 31 && data.subarray(0, 6).equals(V4));
  return {
    ciphertextHex: first ? first.subarray(15, 31).toString('hex') : null,
    xorHint: inferXorFromSamples(samples),
    sampleCount: samples.length,
    attachments: !!attachments,
    cache: !!cache,
  };
}

async function auditWechatImages(root, { account, home, action, keys, platform = process.platform, env = process.env, isPreviewable = checkDecoded, signal }) {
  const [attachments,cache] = await Promise.all([accountDirs(root,['msg','attach']),accountDirs(root,['cache'])]);
  const [hints,samples] = await Promise.all([readHints(root, home, { platform, env }, signal), samplesAt(root, [cache, attachments], 8, signal)]);
  signal?.throwIfAborted();
  const resources = { attachments: !!attachments, cache: !!cache, hintCount: hints.size, sampleCount: samples.length };
  if (action === 'inspect') return { resources };
  if (action === 'detect' && !hints.size) return { resources, problem: 'media_no_hints' };
  if (!samples.length) return { resources, problem: 'media_no_sample' };
  if (action === 'test' && !keys) throw failure('image_key_required');
  const validate = (sample,k) => {
    if (!matchesHeader(sample,k.aes)) return null;
    try { const url = decodeImage(sample,k); return checkDecoded(url) && isPreviewable(url) ? url : null; } catch { return null; }
  };
  if (action === 'test') {
    for (const sample of samples) { const url = validate(sample, keys); if (url) return { resources, url }; }
    return { resources, problem: 'media_unverified' };
  }
  let checked = 0;
  for (const keys of candidateKeys(root,account,hints)) {
    if (signal && checked++ % 32 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
    }
    const aes = Buffer.from(keys.aes,'ascii');
    try {
      for (const sample of samples) if (validate(sample,{aes,xor:Number(keys.xor)})) return { resources, keys };
    } finally { aes.fill(0); }
  }
  return { resources, problem: 'media_unverified' };
}
module.exports = { auditWechatImages, findImageScanTemplate, cacheLocations, readHints, inferXorFromSamples };
