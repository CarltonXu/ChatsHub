'use strict';
const fs=require('node:fs/promises');
const {constants:C}=require('node:fs');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {classify,inside}=require('./files');
const failure=(prefix,error)=>{
  if(['ENOENT','ENOTDIR'].includes(error?.code))return `${prefix}_missing`;
  if(['EPERM','EACCES'].includes(error?.code))return `${prefix}_access`;
  return `${prefix}_changed`;
};
async function pinDirectory(dir,prefix){
  let fd;
  try{
    if(await fs.realpath(dir)!==dir)throw new Error();
    const before=await fs.lstat(dir,{bigint:true});
    if(!before.isDirectory())throw new Error();
    fd=await fs.open(dir,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
    const after=await fd.stat({bigint:true});
    const visible=await fs.lstat(dir,{bigint:true});
    if(await fs.realpath(dir)!==dir||!visible.isDirectory()||!after.isDirectory()||before.dev!==after.dev||before.ino!==after.ino||visible.dev!==after.dev||visible.ino!==after.ino)throw new Error();
    return fd;
  }catch(e){await fd?.close().catch(()=>{});throw new Error(failure(prefix,e));}
}
function invokeWithDirectories(bin,args,source,pending){
  return new Promise((resolve,reject)=>{
    const child=spawn(bin,args,{stdio:['ignore','pipe','ignore',source.fd,pending.fd]});
    let output='', timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},12000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',x=>{if(output.length+x.length>1024)child.kill('SIGKILL');else output+=x;});
    child.on('error',()=>{clearTimeout(timer);reject(new Error('cleanup_helper_failed'));});
    child.on('close',code=>{
      clearTimeout(timer);
      if(timedOut){reject(new Error('cleanup_helper_timeout'));return;}
      if(code===0&&/^[a-z_]+$/.test(output.trim()))resolve(output.trim());else reject(new Error('cleanup_helper_failed'));
    });
  });
}
const nativeCall=(bin)=>async(action,root,rel,hold,cap,full,short)=>{
  if(!['stage','restore'].includes(action)||!classify(rel)||!/^[a-f0-9]{32}$/.test(cap)||path.basename(hold)!==cap||!path.isAbsolute(hold))throw new Error('path_changed');
  const parent=path.dirname(path.join(root,rel));
  if(!path.isAbsolute(root)||!inside(root,parent))throw new Error('path_changed');
  if (process.platform === 'win32') throw new Error('cleanup_unsupported');
  const source=await pinDirectory(parent,'source_dir');
  let stage;
  try{
    stage=await pinDirectory(hold,'temp_dir');
    return await invokeWithDirectories(bin,[action,path.basename(rel),full,short],source,stage);
  }finally{await source.close().catch(()=>{});await stage?.close().catch(()=>{});}
};
module.exports={nativeCall};
