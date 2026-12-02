'use strict';
const fs=require('node:fs/promises');
const {rollingHtml}=require('../archive/chunked-archive-viewer');
const path=require('node:path');
const {atomic,hash,marker,regular,safeDirectory,sql,assetPattern}=require('./store');
const safeJSON = value => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);
const chunkPattern=/^[a-f0-9]{64}\.js$/;
const entry=catalog=>rollingHtml(safeJSON(catalog));
async function regenerate(store, chat,day,signal){
  const dir=path.join(store.root,'viewer');await safeDirectory(dir);
  const keys=[];let pos=null;
  while(true){
    signal?.throwIfAborted();
    const after=pos?` AND (coalesce(ts,0),id)>(${sql(pos.ts)},${sql(pos.id)})`:'';
    const rows=await store.q(`SELECT coalesce(ts,0) ts,id,payload,asset,reason FROM messages WHERE chat=${sql(chat)} AND day=${sql(day)}${after} ORDER BY coalesce(ts,0),id LIMIT 64;`);
    if(!rows.length)break;
    const js=safeJSON(rows.map(row=>({...JSON.parse(row.payload),asset:assetPattern.test(row.asset||'')?row.asset:null,reason:row.reason})));
    const filename=`${hash(js)}.js`, file=path.join(dir,filename);
    const expected=`window.chatshubArchiveChunk(${JSON.stringify(filename)},${js});\n`;
    await marker(store.root,store.id);
    if(!await regular(file,true)||!(await fs.readFile(file)).equals(Buffer.from(expected)))await atomic(file,expected);
    keys.push(filename);pos=rows.at(-1);
  }
  await store.write(`INSERT OR REPLACE INTO pieces VALUES(${sql(chat)},${sql(day)},${sql(JSON.stringify(keys))}); DELETE FROM dirty WHERE chat=${sql(chat)} AND day=${sql(day)};`);
}
async function publish(store,title,{verify=false,signal,timezone}={}){
  const dir=path.join(store.root,'viewer');await safeDirectory(dir);
  if(verify){
    const pieces=await store.q('SELECT chat,day,parts FROM pieces;');
    for(const piece of pieces){
      signal?.throwIfAborted();let bad=false;
      for(const key of JSON.parse(piece.parts)){
        if(!chunkPattern.test(key)){bad=true;break;}
        const file=path.join(dir,key);
        if(!await regular(file,true)){bad=true;break;}
        if(verify==='deep'){
          const prefix=`window.chatshubArchiveChunk(${JSON.stringify(key)},`, text=await fs.readFile(file,'utf8');
          if(!text.startsWith(prefix)||!text.endsWith(');\n')||`${hash(text.slice(prefix.length,-3))}.js`!==key){bad=true;break;}
        }
      }
      if(bad)await store.write(`INSERT OR IGNORE INTO dirty VALUES (${sql(piece.chat)},${sql(piece.day)});`);
    }
  }
  for(;;){const dirty=await store.q('SELECT chat,day FROM dirty LIMIT 64;');if(!dirty.length)break;
    for(const {chat,day} of dirty)await regenerate(store,chat,day,signal);
  }
  const catalog={version:1,title,timezone,chats:[]};
  for(const chat of await store.q('SELECT id,name,first,last,covered,note FROM chats ORDER BY name,id;')){
    const days=(await store.q(`SELECT day,parts FROM pieces WHERE chat=${sql(chat.id)} ORDER BY day;`)).map(r=>[r.day,JSON.parse(r.parts).filter(k=>chunkPattern.test(k))]).filter(([,parts])=>parts.length);
    catalog.chats.push({id:chat.id,name:chat.name,first:chat.first,last:chat.last,covered:chat.covered,note:chat.note,days});
  }
  signal?.throwIfAborted();await marker(store.root,store.id);
  const html=entry(catalog), index=path.join(store.root,'index.html'), state=path.join(dir,'publication.json');
  const same=await regular(index,true) && await fs.readFile(index,'utf8')===html;
  if(!same)await atomic(index,html); // single user-visible publication point
  // Record generations before collecting. If metadata is missing or interrupted, keep the unknown generation.
  const prior=await regular(state,true)?await fs.readFile(state,'utf8').then(JSON.parse).catch(()=>null):null;
  const current=[...new Set(catalog.chats.flatMap(c=>c.days.flatMap(d=>d[1])))];
  const generation=hash(html);
  if(prior?.generation!==generation){
    const previous=Array.isArray(prior?.current)?prior.current:[];
    const keep=new Set([...current,...previous]), now=Date.now();
    const retired=new Map((Array.isArray(prior?.retired)?prior.retired:[]).filter(pair=>Array.isArray(pair)&&chunkPattern.test(pair[0])&&Number.isSafeInteger(pair[1])));
    for(const key of Array.isArray(prior?.previous)?prior.previous:[])if(typeof key==='string'&&chunkPattern.test(key)&&!keep.has(key)&&!retired.has(key))retired.set(key,now);
    for(const key of keep)retired.delete(key);
    const expired=[...retired].filter(([,at])=>now-at>=3600000).map(([key])=>key);
    for(const key of expired){const file=path.join(dir,key);if(await regular(file,true))await fs.unlink(file);retired.delete(key);}
    await atomic(state,JSON.stringify({generation,current,previous,retired:[...retired]}));
  }
  return catalog;
}
module.exports={publish,entry,safeJSON};
