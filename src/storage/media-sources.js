'use strict';
const path=require('node:path');
const {createHash}=require('node:crypto');
const {openChecked,identity,classify,inside}=require('./files');

const nameKey=name=>name.normalize('NFC').toLowerCase();
const copyName=name=>name.replace(/ ?\(\d+\)(?=\.[^.]+$)/u,'');
const hash32=value=>typeof value==='string'&&/^[a-f0-9]{32}$/i.test(value);
const cacheId=name=>/^([a-f0-9]{8,64})(?:[_\.][a-z]+(?:_m)?)?\.(?:dat|jpe?g|png|webp|gif|heic)$/i.exec(name)?.[1].toLowerCase();
const videoId=name=>/^([a-f0-9]{32})(?:_raw)?\.mp4$/i.exec(name)?.[1].toLowerCase();
const push=(map,key,value)=>{if(key){if(!map.has(key))map.set(key,[]);map.get(key).push(value);}};
const fileMonth=rel=>/(?:^|\/)(\d{4}-(?:0[1-9]|1[0-2]))\//.exec(rel)?.[1];

async function mediaSources(root,rows,readReferences,signal){
  const byRel=new Map(), docs=new Map(), photos=new Map(), videos=new Map(), months=new Set();
  const resourceKinds=new Set();
  for(const row of rows){
    const classification=classify(row.rel), month=fileMonth(row.rel);
    if(!classification||!month)continue;
    byRel.set(row.rel,row);months.add(month);
    if(row.rel.startsWith('msg/file/')){
      resourceKinds.add('document');
      const name=nameKey(row.name);
      for(const alias of new Set([name,copyName(name)]))push(docs,alias,row);
    }else if(row.kind==='image'&&classification.chatHash){
      resourceKinds.add('image');
      const id=cacheId(row.name);
      if(id)push(photos,`${classification.chatHash}:${id}`,row);
    }else if(row.kind==='video'&&row.rel.startsWith('msg/video/')){resourceKinds.add('video');push(videos,videoId(row.name),row);}
  }
  if(!months.size)return {links:[],complete:true};
  if(!resourceKinds.size)return {links:[],complete:true};
  const [y,m]=[...months].sort()[0].split('-').map(Number),[ey,em]=[...months].sort().at(-1).split('-').map(Number);
  // Attachment download month can differ from message month; allow an earlier
  // reference, but never use proximity in time as proof of a match.
  const from=Math.floor(new Date(y,m-2,1).getTime()/1000),until=Math.floor(new Date(ey,em,1).getTime()/1000)+86400;
  let budget=512*1024**2, limited=false;
  const checksums=new Map(), links=new Map();
  async function checksum(row){
    if(checksums.has(row.id))return checksums.get(row.id);
    if(row.size>budget||row.size>128*1024**2){limited=true;return null;}
    budget-=row.size;
    let fd,digest=null;
    try{
      fd=await openChecked(root,row);
      const hash=createHash('md5');
      for await(const chunk of fd.createReadStream({start:0,autoClose:false})){
        if(signal.aborted)return null;
        hash.update(chunk);
      }
      if(identity(await fd.stat({bigint:true}))===row.fingerprint)digest=hash.digest('hex');
    }catch{}finally{await fd?.close().catch(()=>{});}
    checksums.set(row.id,digest);return digest;
  }
  function link(row,ref,method){
    if(!row||signal.aborted)return;
    const key=`${row.id}\0${ref.chat}`;
    const old=links.get(key);
    if(!old&&links.size>=80000){limited=true;return;}
    if(!old||ref.timestamp>old.timestamp)links.set(key,{id:row.id,chat:ref.chat,name:ref.name||ref.chat,message:ref.message,method,timestamp:ref.timestamp});
  }
  const complete=await readReferences({from,until,signal,kinds:resourceKinds,async visit(ref,resolve){
    if(signal.aborted||!ref.chat||!ref.message)return;
    if(ref.kind==='document'){
      const {title,size,digest}=ref;
      // Filename and size only narrow the candidate list. A digest from the
      // message must verify the on-disk content before claiming a relationship.
      if(typeof title!=='string'||!title||/[\/\\\x00-\x1f]/.test(title)||!hash32(digest))return;
      const candidates=(docs.get(nameKey(title))||[]).filter(row=>!size||row.size===size);
      if(candidates.length>16){limited=true;return;}
      for(const row of candidates)if(await checksum(row)===digest.toLowerCase())link(row,ref,'message-content-hash');
      return;
    }
    const chatHash=createHash('md5').update(ref.chat).digest('hex');
    const ids=Array.isArray(ref.ids)?ref.ids:[];
    let found=false;
    if(ref.kind==='image'){
      for(const id of ids)for(const row of photos.get(`${chatHash}:${id}`)||[]){link(row,ref,'message-resource-id');found=true;}
      if(!found&&resolve){
        const file=await resolve('image',ids);
        if(typeof file==='string'&&path.isAbsolute(file)&&inside(root,file)){
          const row=byRel.get(path.relative(root,file));
          if(row?.kind==='image')link(row,ref,'wechat-resource-db');
        }
      }
    }else if(ref.kind==='video'){
      for(const id of ids)for(const row of videos.get(id)||[]){link(row,ref,'message-resource-id');found=true;}
      if(!found&&resolve){
        const id=await resolve('video',ids);
        if(hash32(id))for(const row of videos.get(id.toLowerCase())||[])link(row,ref,'wechat-resource-db');
      }
    }
  }});
  return {links:[...links.values()],complete:!!complete&&!limited};
}

module.exports={mediaSources};
