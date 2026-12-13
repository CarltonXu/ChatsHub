'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, createDecipheriv } = require('node:crypto');
const { decodeImage, decodeStoredImage } = require('./wechat-image');
const { readExact } = require('../shared/read-exact');
const V4 = Buffer.from('070856320807', 'hex');
const CAP = 8 * 1024 * 1024;
const failure = (code) => Object.assign(new Error(code), { code });
const IGNORED_ACCOUNT_DIRS = new Set(['all_users', 'backup', 'wmpf', 'app_data', 'xwechat_files', 'net', 'temp', 'tmp']);

function confined(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}
function isSafeAccountId(value) {
  return typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) && !IGNORED_ACCOUNT_DIRS.has(value.toLowerCase());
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
  const normalizedRoot = String(root || '').replaceAll('\\', '/').replace(/\/+$/, '');
  const verMatch = normalizedRoot.match(/^(.*\/com\.tencent\.xinWeChat\/(?:\d+\.\d+b\d+\.\d+|\d+\.\d+\.\d+))(\/|$)/i);
  if (verMatch) {
    const verBase = verMatch[1];
    add(verBase, ['net', 'kvcomm']);
    add(verBase, ['xwechat', 'net', 'kvcomm']);
  }
  const marker = '/xwechat_files';
  const markerAt = normalizedRoot.toLowerCase().lastIndexOf(marker);
  if (markerAt > 0) {
    const parent = normalizedRoot.slice(0, markerAt) || path.sep;
    add(parent, ['app_data', 'net', 'kvcomm']);
    add(parent, ['xwechat', 'net', 'kvcomm']);
    add(parent, ['net', 'kvcomm']);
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
  }
  let cursor = root;
  for (let depth = 0; cursor && depth < 5; depth++) {
    add(cursor, ['net', 'kvcomm']);
    add(cursor, ['app_data', 'net', 'kvcomm']);
    add(cursor, ['xwechat', 'net', 'kvcomm']);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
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
  try {
    const baseRoot = await fs.realpath(root).catch(() => root);
    const dir = await fs.realpath(path.join(baseRoot, ...segments));
    return confined(baseRoot, dir) && (await fs.stat(dir)).isDirectory() ? dir : null;
  } catch { return null; }
}
async function hasV4Header(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size < 31 || st.size > CAP) return false;
    const header = await readExact(handle, 15);
    if (!header || !header.subarray(0, 6).equals(V4)) return false;
    const aes = header.readUInt32LE(6), xor = header.readUInt32LE(10);
    return aes >= 8 && 15 + aes + 16 - (aes % 16) + xor <= st.size;
  } catch { return false; }
  finally { await handle?.close().catch(() => {}); }
}
function dirPriority(name) {
  if (/^\d{4}-\d{2}$/.test(name)) return 2;
  if (/^(?:Bubble|Img|Image|Thumb|Message)$/i.test(name)) return 1;
  return 0;
}
async function samplesAt(root, dirs, maxSamples = 8, signal) {
  const baseRoot = await fs.realpath(root).catch(() => root);
  const thumbnails = [], others = [];
  const queue = dirs.filter(Boolean).map((dir) => ({ dir, depth: 0 }));
  const visited = new Set();
  for (let scanned = 0; queue.length && scanned < 4800 && thumbnails.length < 48; scanned++) {
    signal?.throwIfAborted();
    const { dir, depth } = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const subdirs = [];
    const datCandidates = [];
    await readEntries(dir, baseRoot, 2400, (entry, file) => {
      if (signal?.aborted) return false;
      if (entry.isDirectory() && depth < 5) subdirs.push({ name: entry.name, dir: file, depth: depth + 1 });
      else if (entry.isFile() && /\.dat$/i.test(entry.name)) {
        datCandidates.push({ file, isThumb: /(?:_t|_t_m|_b|_thumb|\.thumb)\.dat$/i.test(entry.name) });
      }
    });
    if (subdirs.length) {
      subdirs.sort((a, b) => {
        const pa = dirPriority(a.name), pb = dirPriority(b.name);
        if (pa !== pb) return pb - pa;
        if (pa === 2) return b.name.localeCompare(a.name);
        return a.name.localeCompare(b.name);
      });
      for (let i = subdirs.length - 1; i >= 0 && queue.length < 4000; i--) {
        if (dirPriority(subdirs[i].name) >= 1) queue.unshift({ dir: subdirs[i].dir, depth: subdirs[i].depth });
        else queue.push({ dir: subdirs[i].dir, depth: subdirs[i].depth });
      }
    }
    if (datCandidates.length) {
      datCandidates.sort((a, b) => Number(b.isThumb) - Number(a.isThumb));
      for (const candidate of datCandidates) {
        signal?.throwIfAborted();
        if (thumbnails.length >= 48 && candidate.isThumb) continue;
        if (!candidate.isThumb && others.length >= 48) continue;
        if (await hasV4Header(candidate.file)) {
          (candidate.isThumb ? thumbnails : others).push(candidate.file);
          if (thumbnails.length >= 48) break;
        }
      }
    }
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
      const rel = path.relative(baseRoot, canonical).replaceAll('\\', '/');
      if (!confined(baseRoot, canonical) || !/^(?:msg\/attach|cache|filestorage\/image2?)\//i.test(rel)) continue;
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

async function siblingAccounts(root) {
  const parent = path.dirname(root);
  if (!parent || parent === root) return [];
  const names = [];
  try {
    const entries = await fs.readdir(parent, { withFileTypes: true });
    for (const entry of entries.slice(0, 32)) {
      if (!entry.isDirectory() || entry.isSymbolicLink?.() || !isSafeAccountId(entry.name)) continue;
      const candidate = path.join(parent, entry.name);
      const isAccount = await Promise.all(['db_storage', 'msg', path.join('FileStorage', 'Image')]
        .map((sub) => fs.stat(path.join(candidate, sub)).then((s) => s.isDirectory(), () => false)));
      if (isAccount.some(Boolean)) names.push(entry.name);
    }
  } catch {}
  return names;
}

function* candidateKeys(root, account, hints, siblings = []) {
  const clean = (v) => /^wxid_/i.test(v) ? (/^wxid_[^_]+/i.exec(v)?.[0] || v) : v.replace(/_[a-z0-9]{4}$/i,'');
  const base = path.basename(root);
  const raw = [account, base, clean(account || ''), clean(base), ...siblings, ...siblings.map(clean)];
  const ids = [...new Set(raw)].filter(isSafeAccountId);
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
  const jpgVotes = new Map();
  const pngVotes = new Map();
  let hasXorTail = false;
  for (const data of samples) {
    if (!Buffer.isBuffer(data) || data.length < 31) continue;
    const xorSize = data.readUInt32LE(10);
    if (xorSize < 2) continue;
    hasXorTail = true;
    const x = data[data.length - 2];
    const y = data[data.length - 1];
    // JPEG EOI: FF D9
    const kJpg = x ^ 0xff;
    if (kJpg === (y ^ 0xd9)) {
      jpgVotes.set(kJpg, (jpgVotes.get(kJpg) || 0) + 1);
    }
    // PNG IEND CRC tail: AE 42 60 82
    if (xorSize >= 4) {
      const kPng = data[data.length - 4] ^ 0xae;
      if (kPng === (data[data.length - 3] ^ 0x42) && kPng === (x ^ 0x60) && kPng === (y ^ 0x82)) {
        pngVotes.set(kPng, (pngVotes.get(kPng) || 0) + 1);
      }
    }
  }
  const pickBest = (votes) => {
    let best = null;
    let bestCount = 0;
    for (const [k, count] of votes) {
      if (count > bestCount) { best = k; bestCount = count; }
    }
    return best;
  };
  const jpgBest = pickBest(jpgVotes);
  if (jpgBest !== null) return jpgBest;
  const pngBest = pickBest(pngVotes);
  if (pngBest !== null) return pngBest;
  return hasXorTail ? null : 0;
}

function recoverXorForAes(samples, aesInput) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const aes = Buffer.isBuffer(aesInput) ? aesInput : Buffer.from(String(aesInput || ''), 'ascii');
  if (aes.length !== 16) return null;
  const hinted = inferXorFromSamples(samples);
  if (Number.isInteger(hinted)) return hinted;
  const candidates = [];
  for (const sample of samples) {
    if (!Buffer.isBuffer(sample) || sample.length < 31 || !matchesHeader(sample, aes)) continue;
    candidates.push(sample);
  }
  for (const sample of candidates) {
    for (let x = 0; x < 256; x++) {
      try {
        const url = decodeImage(sample, { aes, xor: x });
        if (checkDecoded(url)) return x;
      } catch {}
    }
  }
  return null;
}

async function findImageScanTemplate(root, signal) {
  const [attachments, cache, legacyImg, legacyImg2] = await Promise.all([
    accountDirs(root, ['msg', 'attach']),
    accountDirs(root, ['cache']),
    accountDirs(root, ['FileStorage', 'Image']),
    accountDirs(root, ['FileStorage', 'Image2']),
  ]);
  const samples = await samplesAt(root, [cache, attachments, legacyImg, legacyImg2], 32, signal);
  signal?.throwIfAborted();
  const first = samples.find((data) => Buffer.isBuffer(data) && data.length >= 31 && data.subarray(0, 6).equals(V4));
  return {
    ciphertextHex: first ? first.subarray(15, 31).toString('hex') : null,
    xorHint: inferXorFromSamples(samples),
    samples,
    sampleCount: samples.length,
    attachments: !!(attachments || legacyImg || legacyImg2),
    cache: !!cache,
  };
}

async function auditWechatImages(root, { account, home, action, keys, platform = process.platform, env = process.env, isPreviewable = checkDecoded, signal }) {
  const [attachments, cache, legacyImg, legacyImg2] = await Promise.all([
    accountDirs(root, ['msg', 'attach']),
    accountDirs(root, ['cache']),
    accountDirs(root, ['FileStorage', 'Image']),
    accountDirs(root, ['FileStorage', 'Image2']),
  ]);
  const [hints, samples, siblings] = await Promise.all([
    readHints(root, home, { platform, env }, signal),
    samplesAt(root, [cache, attachments, legacyImg, legacyImg2], 16, signal),
    siblingAccounts(root),
  ]);
  signal?.throwIfAborted();
  const resources = { attachments: !!(attachments || legacyImg || legacyImg2), cache: !!cache, hintCount: hints.size, sampleCount: samples.length };
  if (action === 'inspect') return { resources };
  if (action === 'detect' && !hints.size) return { resources, problem: 'media_no_hints' };
  if (!samples.length) return { resources, problem: 'media_no_sample' };
  if (action === 'test' && !keys) throw failure('image_key_required');
  const validateRaster = (sample, k) => {
    if (!matchesHeader(sample, k.aes)) return null;
    try { const url = decodeImage(sample, k); return checkDecoded(url) && isPreviewable(url) ? url : null; } catch { return null; }
  };
  const validateWxgfFallback = async (sample, k) => {
    if (!matchesHeader(sample, k.aes, { allowWxgf: true })) return null;
    try { const url = await decodeStoredImage(sample, k, signal); return checkDecoded(url) && isPreviewable(url) ? url : null; } catch { return null; }
  };
  const validate = async (sampleList, k) => {
    for (const sample of sampleList) { const url = validateRaster(sample, k); if (url) return url; }
    for (const sample of sampleList) { const url = await validateWxgfFallback(sample, k); if (url) return url; }
    return null;
  };
  if (action === 'test') {
    const url = await validate(samples, keys);
    if (url) return { resources, url };
    return { resources, problem: 'media_unverified' };
  }
  let checked = 0;
  for (const keys of candidateKeys(root, account, hints, siblings)) {
    if (signal && checked++ % 32 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
    }
    const aes = Buffer.from(keys.aes, 'ascii');
    try {
      const k = { aes, xor: Number(keys.xor) };
      if (await validate(samples, k)) return { resources, keys };
    } finally { aes.fill(0); }
  }
  return { resources, problem: 'media_unverified' };
}
module.exports = { auditWechatImages, findImageScanTemplate, cacheLocations, readHints, inferXorFromSamples, recoverXorForAes };
