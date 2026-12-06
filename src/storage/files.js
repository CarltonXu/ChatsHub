'use strict';
const fs = require('node:fs/promises');
const {constants:C} = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const month = '^\\d{4}-(?:0[1-9]|1[0-2])$';
const monthOk = new RegExp(month);
const hash = /^[a-f0-9]{32}$/i;
const imageExt = /\.(?:dat|png|jpe?g|webp|gif|heic)$/i;
const thumb = /(?:_t(?:_m)?|\.t|[_.]thumb|_[bwc])\.dat$/i;
const videoExt = /\.(?:mp4|mov|m4v)$/i;
const docExt = /\.(?:pdf|docx?|xlsx?|pptx?|txt|md|csv|tsv|rtf|zip|rar|7z|gz|tar|pages|numbers|key|odt|ods|odp)$/i;
const stableId = (text) => createHash('sha256').update(text).digest('hex');
const attachmentKey=name=>String(name||'').normalize('NFC').trim().toLowerCase();
const attachmentAlias=key=>key.replace(/ ?\(\d+\)(?=\.[^.]+$)/u,'');
const inside = (base, target) => { const rel = path.relative(base,target); return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`); };
function classify(relative) {
  const p = relative.split('/'), name = p.at(-1);
  if (!name || p.some((part) => !part || part === '.' || part === '..' || /[\x00-\x1f]/.test(part))) return null;
  if (p.length === 6 && p[0] === 'cache' && monthOk.test(p[1]) && p[2] === 'Message' && hash.test(p[3]) && p[4] === 'Bubble' && imageExt.test(name))
    return { kind:'image', preview:true, chatHash:p[3].toLowerCase(), folder:'气泡预览' };
  if (p.length === 6 && p[0] === 'msg' && p[1] === 'attach' && hash.test(p[2]) && monthOk.test(p[3]) && /^(Img|Image|image)$/.test(p[4]) && imageExt.test(name))
    return { kind:'image', preview:thumb.test(name), chatHash:p[2].toLowerCase(), folder:'图片附件' };
  if (p.length === 4 && p[0] === 'msg' && monthOk.test(p[2])) {
    if (p[1] === 'video' && videoExt.test(name)) return {kind:'video',preview:false,folder:'视频附件'};
    if (p[1] === 'file' && docExt.test(name)) return {kind:'document',preview:false,folder:'文档附件'};
    if (p[1] === 'file' && videoExt.test(name)) return {kind:'video',preview:false,folder:'文档附件'};
    if (p[1] === 'file' && /\.(?:png|jpe?g|webp|gif|heic)$/i.test(name)) return {kind:'image',preview:false,folder:'文档附件'};
    if (p[1] === 'file' && !/\.(?:db\w*|sqlite\w*|wal|shm|journal|tmp|part|download|plist|json|ini|conf|dat)$/i.test(name) && !name.startsWith('.')) return {kind:'other',preview:false,inventory:true,folder:'文档附件'};
  }
  return null;
}
function mayDescend(p) {
  const [a,b,c,d,e] = p;
  if (a === 'msg') {
    if (p.length === 1) return true;
    if (b === 'attach') return p.length === 2 || p.length === 3 && hash.test(c) || p.length === 4 && monthOk.test(d) || p.length === 5 && /^(Img|Image|image)$/.test(e);
    return ['file','video'].includes(b) && (p.length === 2 || p.length === 3 && monthOk.test(c));
  }
  if (a === 'cache') return p.length === 1 || p.length === 2 && monthOk.test(b) || p.length === 3 && c === 'Message' || p.length === 4 && hash.test(d) || p.length === 5 && e === 'Bubble';
  return false;
}
function identity(stat) { return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,stat.nlink].map(String).join(':'); }
async function openChecked(root, row) {
  if (!classify(row.rel)) throw new Error('path_changed');
  const file = path.join(root,row.rel);
  if (!inside(root,file) || await fs.realpath(file) !== file) throw new Error('path_changed');
  const fd = await fs.open(file,C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const s = await fd.stat({bigint:true});
    if (!s.isFile() || identity(s) !== row.fingerprint) throw new Error('file_changed');
    return fd;
  } catch (e) { await fd.close(); throw e; }
}
async function hashHandle(fd, canceled = () => false) {
  const h = createHash('sha256');
  const stream = fd.createReadStream({start:0,autoClose:false,highWaterMark:512*1024});
  for await (const chunk of stream) { if (canceled()) throw new Error('canceled'); h.update(chunk); }
  return h.digest('hex');
}
async function *walk(root, callbacks = {}) {
  async function *dir(parts) {
    if (callbacks.canceled?.()) throw new Error('canceled');
    const full = path.join(root,...parts);
    let items;
    try {
      if (await fs.realpath(full) !== full) { callbacks.skip?.(); return; }
      items = await fs.opendir(full);
    } catch (e) { if (!(parts.length === 1 && e.code === 'ENOENT')) callbacks.skip?.(e.code); return; }
    for await (const item of items) {
      if (callbacks.canceled?.()) throw new Error('canceled');
      const next = [...parts,item.name];
      if (item.isDirectory() && mayDescend(next)) { yield *dir(next); continue; }
      if (item.isSymbolicLink()) { callbacks.skip?.(); continue; }
      if (!item.isFile()) continue;
      const rel = next.join('/'), type = classify(rel);
      if (!type) continue;
      try {
        const file = path.join(root,rel);
        if (await fs.realpath(file) !== file) { callbacks.skip?.(); continue; }
        const stat = await fs.lstat(file,{bigint:true});
        if (!stat.isFile()) { callbacks.skip?.(); continue; }
        const fingerprint = identity(stat);
        yield { ...type, id:stableId(rel+'\0'+fingerprint), rel, name:item.name, fingerprint, physical:`${stat.dev}:${stat.ino}`,
          size:Number(stat.size), allocated:stat.blocks>0n?Number(stat.blocks)*512:Number(stat.size), time:Number(stat.mtimeNs/1000000n), links:Number(stat.nlink) };
      } catch (e) { callbacks.skip?.(e.code); }
    }
  }
  for (const base of ['msg','cache']) yield *dir([base]);
}
module.exports = { inside, classify, identity, openChecked, hashHandle, walk, stableId, attachmentKey, attachmentAlias };
