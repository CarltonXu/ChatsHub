'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const mimeByExtension = new Map([['gif','image/gif'],['png','image/png'],['jpg','image/jpeg'],['webp','image/webp']]);
function imageExtension(buffer) {
  if (buffer.length >= 6 && buffer.subarray(0,3).toString('ascii') === 'GIF') return 'gif';
  if (buffer.length >= 8 && buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'jpg';
  if (buffer.length >= 12 && buffer.subarray(0,4).toString('ascii') === 'RIFF' && buffer.subarray(8,12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}
function allowedUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:') url.protocol = 'https:';
    return url.protocol === 'https:' && ['qpic.cn','gtimg.cn','qq.com'].some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`)) ? url : null;
  } catch { return null; }
}

function createWechatStickerService(cacheRoot) {
  const pending = new Map();
  async function cached(root, md5) {
    const extensions = ['gif','png','webp','jpg'];
    const localDirs = [cacheRoot, ...(root ? [path.join(root,'cache')] : [])];
    for (const directory of localDirs) {
      const candidates = directory === cacheRoot
        ? extensions.map((ext) => path.join(directory,`${md5}.${ext}`))
        : (await fs.readdir(directory).catch(() => [])).filter((month) => /^\d{4}-\d{2}$/.test(month)).sort().reverse().map((month) => path.join(directory,month,'Emoticon',md5.slice(0,2),md5));
      for (const filename of candidates) {
        const info = await fs.lstat(filename).catch(() => null);
        if (!info?.isFile() || info.size > 8 * 1024 * 1024) continue;
        const buffer = await fs.readFile(filename).catch(() => null);
        const ext = buffer && imageExtension(buffer);
        if (ext) return `data:${mimeByExtension.get(ext)};base64,${buffer.toString('base64')}`;
      }
    }
    return null;
  }
  function download(input, redirects = 0, signal) {
    return new Promise((resolve, reject) => {
      const url = allowedUrl(input);
      if (!url || redirects > 5) return reject(new Error('sticker_url'));
      const request = https.get(url, { signal, headers: { 'User-Agent':'Mozilla/5.0 MicroMessenger ChatsHub', Referer:'https://weixin.qq.com/' } }, (response) => {
        if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location) {
          response.resume();
          let nextUrl;
          try { nextUrl = new URL(response.headers.location, url).toString(); }
          catch { return reject(new Error('sticker_url')); }
          return download(nextUrl, redirects + 1, signal).then(resolve, reject);
        }
        if (response.statusCode !== 200) { response.resume(); return reject(new Error('sticker_http')); }
        const chunks = [];
        let size = 0;
        response.on('error', reject);
        response.on('data',(chunk) => { size += chunk.length; if (size > 8 * 1024 * 1024) request.destroy(new Error('sticker_size')); else chunks.push(chunk); });
        response.on('end',() => {
          const buffer = Buffer.concat(chunks), ext = imageExtension(buffer);
          if (!ext) return reject(new Error('sticker_format'));
          resolve({ buffer, ext });
        });
      });
      request.setTimeout(15000,() => request.destroy(new Error('sticker_timeout')));
      request.on('error',reject);
    });
  }
  return {
    async resolve(root, { md5 = '', url = '', fallbackUrls = [], resolveUrl, signal, timing = ()=>{} } = {}) {
      md5 = /^[a-f\d]{32}$/i.test(md5) ? md5.toLowerCase() : '';
      const key = md5 || crypto.createHash('md5').update(url).digest('hex');
      if (!md5 && !allowedUrl(url)) throw new Error('sticker_url');
      signal?.throwIfAborted();
      const existing = await cached(root, md5 || key);
      if (existing) return existing;
      const run = async () => {
        const attempted = new Set();
        async function tryDownload(candidate) {
          signal?.throwIfAborted();
          if (!allowedUrl(candidate) || attempted.has(candidate)) return null;
          attempted.add(candidate);
          const before=performance.now();
          try { return await download(candidate,0,signal); } catch { signal?.throwIfAborted(); return null; }
          finally {timing('stickerDownloadMs',performance.now()-before);}
        }
        let image = await tryDownload(url);
        if (!image && resolveUrl) image = await tryDownload(await resolveUrl().catch(() => ''));
        for (const candidate of fallbackUrls) {
          if (image) break;
          image = await tryDownload(candidate);
        }
        if (!image) throw new Error(attempted.size ? 'sticker_http' : 'sticker_missing');
        const { buffer, ext } = image;
        await fs.mkdir(cacheRoot,{recursive:true,mode:0o700}).catch(() => {});
        await fs.writeFile(path.join(cacheRoot,`${key}.${ext}`),buffer,{mode:0o600}).catch(() => {});
        return `data:${mimeByExtension.get(ext)};base64,${buffer.toString('base64')}`;
      };
      // An export can be canceled without aborting an interactive preview.
      if (signal) return run();
      if (!pending.has(key)) pending.set(key,run().finally(() => pending.delete(key)));
      return pending.get(key);
    },
  };
}
module.exports = { createWechatStickerService, allowedUrl, imageExtension };
