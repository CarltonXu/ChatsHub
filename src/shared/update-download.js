'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash}=require('node:crypto');
const {maxDmgBytes}=require('./release-updates');

const githubHosts=new Set(['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com']);
const fail=code=>Object.assign(new Error(code),{code});

async function assetResponse(fetcher,location,signal){
  for(let i=0;i<5;i++){
    const url=new URL(location);
    if(url.protocol!=='https:'||url.username||url.password||url.port||!githubHosts.has(url.hostname))throw fail('network');
    const response=await fetcher(url.href,{redirect:'manual',signal,headers:{'Accept-Encoding':'identity','User-Agent':'ChatsHub'}});
    if([301,302,303,307,308].includes(response.status)){
      const next=response.headers.get('location');
      await response.body?.cancel();
      if(!next)throw fail('network');
      location=new URL(next,url).href;
    }else{
      if(response.status!==200||!response.body){await response.body?.cancel();throw fail('network');}
      return response;
    }
  }
  throw fail('network');
}

async function readChecksum(response,filename){
  const chunks=[];
  let bytes=0;
  for await(const chunk of response.body){
    bytes+=chunk.length;
    if(bytes>65536)throw fail('checksum');
    chunks.push(Buffer.from(chunk));
  }
  const entries=Buffer.concat(chunks).toString('utf8').split(/\r?\n/).map(line=>/^([a-f0-9]{64})[ \t]+(?:\*)?([^/\\]+)$/i.exec(line))
    .filter(entry=>entry?.[2]===filename);
  if(entries.length!==1)throw fail('checksum');
  return entries[0][1].toLowerCase();
}

function createUpdateDownloader({temp,openPath,emit=()=>{},fetcher=fetch}){
  let task, verified;
  let state={status:'idle'};
  const publish=change=>{state={...state,...change};emit(state);};
  async function perform(update){
    const {version,filename,size,downloadUrl,checksumUrl}=update;
    let dir, output;
    const controller=new AbortController();
    let timeout;
    const touch=()=>{clearTimeout(timeout);timeout=setTimeout(()=>controller.abort(),30000);timeout.unref?.();};
    state={status:'idle',version,received:0,total:size};
    publish({status:'downloading'});
    try{
      touch();
      const expected=await readChecksum(await assetResponse(fetcher,checksumUrl,controller.signal),filename);
      dir=await fs.mkdtemp(path.join(temp,'chatshub-update-'));
      const partial=path.join(dir,`${filename}.partial`), file=path.join(dir,filename);
      output=await fs.open(partial,'wx',0o600);
      const response=await assetResponse(fetcher,downloadUrl,controller.signal);
      let bytes=0,lastEvent=0;
      const hash=createHash('sha256');
      for await(const chunk of response.body){
        touch();
        if(bytes+chunk.length>size)throw fail('size');
        for(let offset=0;offset<chunk.length;){
          const {bytesWritten}=await output.write(chunk,offset,chunk.length-offset,null);
          if(!bytesWritten)throw fail('disk');
          offset+=bytesWritten;
        }
        hash.update(chunk);bytes+=chunk.length;
        if(Date.now()-lastEvent>=125){lastEvent=Date.now();publish({received:bytes});}
      }
      clearTimeout(timeout);
      publish({status:'verifying',received:bytes});
      if(bytes!==size)throw fail('size');
      if(hash.digest('hex')!==expected)throw fail('checksum');
      await output.close();output=null;
      await fs.rename(partial,file);
      const info=await fs.lstat(file,{bigint:true});
      verified={file,version,inode:info.ino,device:info.dev,mtime:info.mtimeNs,ctime:info.ctimeNs,size:info.size};dir=null;
      publish({status:'ready'});
    }catch(error){
      const code=controller.signal.aborted?'timeout':error.code;
      publish({status:'error',error:['checksum','size','timeout','disk'].includes(code)?code:['ENOSPC','EACCES','EPERM','EROFS'].includes(code)?'disk':'network'});
    }finally{
      clearTimeout(timeout);
      await output?.close().catch(()=>{});
      if(dir)await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
    }
    return state;
  }
  async function start(update){
    if(task)return task;
    if(!update?.checksumUrl||!Number.isSafeInteger(update.size)||update.size<=0||update.size>maxDmgBytes)return state;
    if(state.status==='ready'&&state.version===update.version)return state;
    task=perform(update);
    try{return await task;}finally{task=null;}
  }
  async function open(version){
    if(state.status!=='ready'||!verified||verified.version!==version)return false;
    try{
      const info=await fs.lstat(verified.file,{bigint:true});
      if(!info.isFile()||info.ino!==verified.inode||info.dev!==verified.device||info.mtimeNs!==verified.mtime||
          info.ctimeNs!==verified.ctime||info.size!==verified.size)throw fail('changed');
    }catch{publish({status:'error',error:'changed'});return false;}
    try{return await openPath(verified.file)==='';}catch{return false;}
  }
  return {start,open,state:()=>state};
}
module.exports={createUpdateDownloader};
