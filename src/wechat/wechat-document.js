'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const {documentTypes,sourceIdentity}=require('../archive/attachment-formats');
async function locateWechatDocument(root, record, options={}) {
  const {file,identity}=await locateWechatDocumentForView(root,record,{...options,archive:true});
  const suffix=path.extname(record.title).slice(1).toLowerCase(), ext=documentTypes.has(suffix)?suffix:'bin';
  return {file,ext,mime:documentTypes.get(ext),downloadOnly:true,identity,
    expectedSize:Number.isSafeInteger(record.size)&&record.size>0?record.size:undefined,
    expectedMd5:/^[a-f0-9]{32}$/.test(record.digest||'')?record.digest:undefined};
}
// Opening is opt-in and restricted to document types. Other attachments can
// be revealed without launching them. Archive format rules remain independent.
const openable = /\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|tsv|rtf|odt|ods|odp|pages|numbers|key|md)$/i;
const canOpenWechatDocument = (name) => typeof name === 'string' && openable.test(name);
const maxVerify = 1024 ** 3;
const samePath = (a, b) => Boolean(a && b) && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : a === b);
const matchesStat = (a,b) => a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
async function locateWechatDocumentForView(root, { title, size, digest, timestamp }, { current = () => true, archive=false, readDirectory } = {}) {
  const knownSize = Number.isSafeInteger(size) && size > 0;
  const knownDigest = typeof digest === 'string' && /^[a-f0-9]{32}$/.test(digest);
  if (!path.isAbsolute(root || '') || typeof title !== 'string' || !title || title === '.' || title === '..' ||
      /[\/\\\x00-\x1f]/.test(title) || !timestamp || (!knownSize && !knownDigest)) throw new Error('document_reference_missing');
  const date = new Date(timestamp*1000);
  if (!Number.isFinite(date.valueOf())) throw new Error('document_reference_missing');
  const months = new Set([`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`, date.toISOString().slice(0,7)]);
  const ext = path.extname(title);
  const escape = (s) => s.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const name = new RegExp(`^${escape(title.slice(0,title.length-ext.length))}(?: ?\\(\\d+\\))?${escape(ext)}$`,'i');
  const base=path.join(root,'msg','file');
  const checkCurrent = () => { if (!current()) throw new Error('source_changed'); };
  const scan=async(list)=>{
    const candidates=[];
    for(const month of list){
      checkCurrent();
      const dir=path.join(base,month);
      try{
        if(!samePath(await fs.realpath(dir),dir))continue;
        let entries=0;
        for await(const item of readDirectory?await readDirectory(dir):await fs.opendir(dir)){
          checkCurrent();
          if(++entries>20000)throw new Error('document_ambiguous');
          const nm=typeof item==='string'?item:item.isFile()?item.name:'';
          if(!nm||!name.test(nm.normalize('NFC')))continue;
          const file=path.join(dir,nm);
          const stat=await fs.lstat(file,{bigint:true}).catch(()=>null);
          if(!stat?.isFile()||knownSize&&stat.size!==BigInt(size))continue;
          candidates.push({file,stat});
          if(candidates.length>(knownDigest?12:1))throw new Error('document_ambiguous');
        }
      }catch(e){if(!['ENOENT','ENOTDIR'].includes(e.code))throw e;}
    }
    return candidates;
  };
  let remaining=BigInt(maxVerify);
  let seen=false;
  async function pick(candidates){
    seen||=candidates.length>0;
    for(const {file,stat} of candidates){
      checkCurrent();
      if(!samePath(await fs.realpath(file).catch(()=>null),file))continue;
      if(knownDigest&&stat.size>remaining)throw new Error('document_verify_limit');
      let fd;
      try{
        fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const opened=await fd.stat({bigint:true});
        if(!opened.isFile()||!matchesStat(opened,stat))continue;
        if(knownDigest){
          remaining-=opened.size;
          const hash=createHash('md5');
          for await(const chunk of fd.createReadStream({start:0,autoClose:false})){checkCurrent();hash.update(chunk);}
          if(hash.digest('hex')!==digest)continue;
        }
        checkCurrent();
        if(samePath(await fs.realpath(file).catch(()=>null),file)&&matchesStat(opened,await fs.lstat(file,{bigint:true})))return archive?{file,identity:sourceIdentity(opened)}:file;
      }catch(e){if(!['ENOENT','ENOTDIR','ELOOP'].includes(e.code))throw e;}
      finally{await fd?.close();}
    }
    return null;
  }
  const preferred=await scan(months);
  // The archive writer verifies the source checksum while copying. When the
  // digest is absent, limit the lookup to an unambiguous size/name match.
  const primary=await pick(preferred);
  if(primary)return primary;
  if(archive&&knownDigest&&samePath(await fs.realpath(base).catch(()=>null),base)){
    const dirs=(readDirectory?Array.from(await readDirectory(base)):await fs.readdir(base))
      .filter(m=>/^\d{4}-(?:0[1-9]|1[0-2])$/.test(m)&&!months.has(m)).sort().reverse().slice(0,120);
    const fallback=await pick(await scan(dirs));
    if(fallback)return fallback;
  }
  throw new Error(seen?'document_mismatch':'document_missing');
}
module.exports = { locateWechatDocument, locateWechatDocumentForView, canOpenWechatDocument };
