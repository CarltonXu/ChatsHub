'use strict';
const path=require('node:path');
const {createHash}=require('node:crypto');
const {openSearchIndex}=require('./index-store');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const scopeFor=s=>`${s.kind==='archive'?'archive':s.kind==='web'?'web':s.volatile?'volatile':s.provider}:${createHash('sha256').update(JSON.stringify([s.provider,s.kind,s.account,s.generation||''])).digest('hex').slice(0,32)}`;

function registerSearchIndex({ipcMain,window,home,discover,busy=()=>false,notify=()=>{},defaultEnabled=false,initialDelayMs=defaultEnabled?2500:0}){
  let enabled=false,closed=false,working=null,error='',queryBackend=null,searchGeneration=0,webGeneration=0,querying=0,maintenance=false,dbBytes=0,startTimer=null;
  let webCleared=false;
  const plans=new Map(), invalidations=new Map();let lastPublish=0;
  const db=openSearchIndex(path.join(home,'history-search.sqlite'));
  const refreshBytes=async store=>{if(!closed&&store)dbBytes=await store.fileSize().catch(()=>dbBytes);};
  const ready=db.then(async db=>{
    await db.clearNamespace('volatile');
    const saved=await db.enabledState?.();
    if(saved==null&&defaultEnabled){await db.enable(true);enabled=true;}
    else enabled=saved==null?await db.enabled():saved;
    queryBackend=db.queryBackend;
    await refreshBytes(db);
    notify();
  }).catch(()=>{error='本机全文索引无法打开。';});
  function progress(){if(Date.now()-lastPublish>=750){lastPublish=Date.now();notify();}}
  const candidates=async()=>{const rows=await discover();return rows.filter(Boolean).map(s=>({...s,scope:scopeFor(s)}));};
  const state=()=>({enabled,error,queryBackend,dbBytes,running:!!working,scopes:[...plans.values()].map(p=>({scope:p.source.scope,provider:p.source.provider,label:p.source.label,kind:p.source.kind,
    chats:p.chats.length,completed:p.chats.filter(c=>p.records.get(c.id)?.done).length,failed:p.failures.size,
    scanned:p.scanned,pending:p.chats.some(c=>{const x=p.records.get(c.id);return !x||x.delta||(p.source.kind==='archive'?(c.revision||0)>(x.archiveRow||0):(c.lastMessageTime||0)>(x.newest||0));}),refreshing:p.refreshing,partial:p.source.partial===true,available:!p.unavailable}))});
  async function sync(){
    const webEpoch=webGeneration;webCleared=false;
    const store=await db;
    const sources=await candidates(), visible=new Set(sources.map(s=>s.scope));
    for(const key of plans.keys())if(!visible.has(key))plans.delete(key);
    for(const source of sources){
      if(closed||!enabled||busy())return;
      let p=plans.get(source.scope);
      if(!p){
        const records=await store.checkpointRows(source.scope);
        p={source,chats:[],records,failures:new Map(),scanned:[...records.values()].reduce((n,x)=>n+(x.scanned||0),0),readAt:0,refreshing:false,due:0};
        plans.set(source.scope,p);
      }else p.source=source;
      if(Date.now()-p.readAt>=30000){
        p.refreshing=true;progress();
        try{
          const chats=await source.list();
          if(!source.current())continue;
          if(source.kind==='archive'&&chats.generation&&[...p.records.values()].some(record=>record.archiveGeneration&&record.archiveGeneration!==chats.generation)){
            await store.reset(source.scope);p.records.clear();p.failures.clear();p.scanned=0;p.catalogKey=null;
          }
          p.chats=chats.sort((a,b)=>(b.lastMessageTime||0)-(a.lastMessageTime||0));
          const catalogKey=createHash('sha256').update(JSON.stringify(p.chats.map(c=>[c.id,c.name,c.lastMessageTime,c.isGroup]))).digest('hex');
          if(catalogKey!==p.catalogKey){
            await store.catalog(source.scope,p.chats,{removeAbsent:source.kind!=='archive'&&source.catalogComplete!==false});
            p.catalogKey=catalogKey;
          }
          const ids=new Set(p.chats.map(c=>c.id));
          for(const id of p.records.keys())if(!ids.has(id))p.records.delete(id);
          for(const id of p.failures.keys())if(!ids.has(id))p.failures.delete(id);
          p.unavailable=false;
        }catch{p.unavailable=true;continue;}
        finally{p.readAt=Date.now();p.refreshing=false;}
      }
      if(p.unavailable)continue;
      const changes=invalidations.get(source.provider);
      for(let pages=0;pages<12;pages++){
        if(closed||!enabled||busy()||!source.current())return;
        const now=Date.now();
        const available=p.chats.filter(c=>(p.failures.get(c.id)||0)<now);
        const changed=c=>{
          const old=p.records.get(c.id);
          if(source.kind==='archive')return old&&(old.delta||old.done&&(c.revision||0)>(old.archiveRow||0));
          return old&&(old.delta||((c.lastMessageTime||0)>(old.newest||0))||(changes?.get(c.id)||0)>(old.changedAt||0));
        };
        const chat=available.find(changed)||available.find(c=>!p.records.has(c.id))||available.filter(c=>!p.records.get(c.id)?.done).sort((a,b)=>(p.records.get(a.id)?.touched||0)-(p.records.get(b.id)?.touched||0))[0];
        if(!chat)break;
        const old=p.records.get(chat.id), next={...old,touched:now,scanned:old?.scanned||0};
        const delta=!!changed(chat);
        const target=delta?(old.delta?.target||chat.lastMessageTime||0):(old?.target||chat.lastMessageTime||0);
        const changedAt=delta?(old.delta?.changedAt||changes?.get(chat.id)||now):now;
        const cursor=delta?old.delta?.cursor:old?.older;
        try{
          const from=delta&&source.kind!=='archive'?Math.max(0,(old.newest||0)-2):0;
          const until=source.kind!=='archive'&&target?target+1:0;
          const page=await source.read(chat.id,{cursor,from,until,incremental:delta,old});
          if(closed||!enabled||webCleared||!source.current())return;
          if(page.cursor&&JSON.stringify(page.cursor)===JSON.stringify(cursor))throw new Error('stalled cursor');
          // Persist rows and their continuation together. An interrupted page is replayed safely.
          next.scanned+=page.rows.length;
          if(delta){
            if(page.cursor)next.delta={target,changedAt,cursor:page.cursor};
            else{next.delta=null;next.newest=Math.max(old.newest||0,target);next.changedAt=changedAt;}
          }else{
            next.older=page.cursor;next.done=!page.cursor;next.target=target;
            next.newest=Math.max(old?.newest||0,target,...page.rows.map(r=>r.timestamp||0));next.changedAt??=changedAt;
          }
          if(source.kind==='archive'){next.archiveGeneration=page.archiveGeneration;next.archiveRow=old?.archiveGeneration===page.archiveGeneration?Math.max(old?.archiveRow||0,page.highWater||0):page.highWater||0;}
          if(source.kind==='web'&&webEpoch!==webGeneration)return;
          await store.commit(source.scope,chat.id,page.rows,next);
          p.records.set(chat.id,next);p.scanned+=page.rows.length;p.failures.delete(chat.id);
          progress();await wait(15);
        }catch(err){p.failures.set(chat.id,now+60000);console.warn?.(`[search-index] chat sync failed (${chat.id}): ${err?.message||err}`);progress();}
      }
    }
  }
  function tick(){
    if(closed||!enabled||maintenance||working||busy())return;
    working=sync().then(async()=>{error='';await refreshBytes(await db.catch(()=>null));},(err)=>{console.warn?.(`[search-index] sync failed: ${err?.message||err}`);error='索引同步暂未完成，将自动重试。';}).finally(()=>{working=null;progress();});
  }
  const interval=setInterval(tick,900);interval.unref?.();
  void ready.then(()=>{if(closed||!enabled)return;if(initialDelayMs>0){startTimer=setTimeout(()=>{startTimer=null;tick();},initialDelayMs);startTimer.unref?.();}else tick();});
  function handle(name,fn){ipcMain.handle(`bridge:search-index-${name}`,async(event,input)=>{
    const win=window();if(!win||event.sender!==win.webContents||event.senderFrame!==event.sender.mainFrame)return {ok:false,error:'无法操作索引。'};
    await ready;
    try{return {ok:true,...await fn(input)};}catch(e){return {ok:false,error:e.message};}
  });}
  handle('state',async()=>{await refreshBytes(await db.catch(()=>null));return state();});
  handle('enable',async value=>{if(maintenance||typeof value!=='boolean')throw new Error('无效设置');const store=await db;await store.enable(value);enabled=value;if(!value)error='';searchGeneration++;await refreshBytes(store);notify();if(value){clearTimeout(startTimer);startTimer=null;tick();}return state();});
  handle('reset',async()=>{
    if(maintenance)throw new Error('正在清除索引。');maintenance=true;enabled=false;error='';searchGeneration++;clearTimeout(startTimer);startTimer=null;
    try{await working;const store=await db;await store.enable(false);await store.reset();await store.compact();plans.clear();invalidations.clear();await refreshBytes(store);}
    finally{maintenance=false;notify();}
    return state();
  });
  handle('query',async input=>{
    if(!enabled)return {...state(),hits:[],total:0,pageSize:40,offset:0,nextOffset:null};
    const q=typeof input?.q==='string'?input.q.trim():'';
    const {kind='all',source='all',offset=0,chatId=null}=input||{};
    const validChatId=chatId===null||(typeof chatId==='string'&&chatId.length>0&&chatId.length<=512&&!chatId.includes('\0'));
    if(!q||q.length>200||q.includes('\0')||!['all','messages','conversation','attachment'].includes(kind)||!['all','wechat','whatsapp','archive'].includes(source)||!Number.isInteger(offset)||offset<0||offset>100000||!validChatId)throw new Error('请检查关键词和筛选条件。');
    if(querying>=2)throw new Error('查询正在执行，请稍候。');querying++;
    try{
      const generation=searchGeneration;
      const sources=(await candidates()).filter(s=>source==='all'||(s.kind==='archive'?source==='archive':s.provider===source));
      const scopeIds=sources.map(s=>s.scope), byScope=new Map(sources.map(s=>[s.scope,s]));
      const page=await (await db).search({q,scopes:scopeIds,kind,offset,...(chatId?{chatId}:{})});
      if(!enabled||generation!==searchGeneration)throw new Error('索引设置已变化，请重新搜索。');
      const hits=page.hits.flatMap(r=>{const s=byScope.get(r.scope);return s?.current()?[{...r,provider:s.provider,sourceKind:s.kind,sourceLabel:s.label,planId:s.planId,connection:s.connection}]:[];});
      return {...state(),...page,offset,hits};
    }finally{querying--;}
  });
  async function readerSearch({provider,kind,connection},{q,chatId,range,pageSize,signal}){
    await ready;
    if(!enabled||closed||maintenance||!connection)return null;
    const membership=(row)=>row.kind!=='archive'&&row.provider===provider&&row.kind===kind&&row.connection===connection&&row.current();
    const source=(await candidates()).find(membership);
    if(!source)return null;
    const plan=plans.get(source.scope);
    if(!plan?.catalogKey||plan.unavailable||!plan.records.size)return null;
    if(chatId&&(!plan.chats.some(c=>c.id===chatId)||!plan.records.has(chatId)))return null;
    const store=await db, generation=searchGeneration;
    return (async function*(){
      let before=null,returned=0;
      const current=()=>{
        signal?.throwIfAborted();
        if(!enabled||closed||generation!==searchGeneration||!source.current())throw new Error('source_changed');
      };
      do{
        current();
        const page=await store.search({q,scopes:[source.scope],kind:'messages',limit:pageSize,chatId,range,before,reader:true,signal});
        current();
        const chats=chatId?plan.chats.filter(c=>c.id===chatId):plan.chats;
        const changed=invalidations.get(provider);
        const completed=chats.filter(c=>{
          const r=plan.records.get(c.id);
          return r?.done&&!r.delta&&!plan.failures.has(c.id)&&(r.newest||0)>=(c.lastMessageTime||0)&&(r.changedAt||0)>=(changed?.get(c.id)||0);
        }).length;
        const hits=page.hits.map(row=>{
          let details;try{details=JSON.parse(row.details);}catch{}
          const type=details?.type||(row.kind==='attachment'?'document':null);
          return {kind:'message',conversation:{id:row.chat,name:row.name,isGroup:!!row.isGroup},
            message:{id:row.id,body:row.body,senderName:row.sender,timestamp:row.ts||null,type,fromMe:details?.fromMe===true,hasMedia:details?.hasMedia===true||row.kind==='attachment'}};
        });
        returned+=hits.length;before=page.nextKey;
        // Index coverage is a snapshot, not proof of complete live-source history.
        yield {hits,hasMore:!!before,coverage:{scope:'local_index',engine:'index',queryBackend:page.queryBackend,sourcePartial:true,deepSearchAvailable:true,
          indexedCatalogComplete:!source.partial&&!plan.refreshing&&!plan.unavailable&&completed===chats.length,completedConversations:completed,totalConversations:chats.length,returnedSoFar:returned}};
      }while(before);
    })();
  }
  return {wake:tick,readerSearch,
    async enrichMessage({provider,chatId,id,prefix,text:rawText}){
      await ready;
      if(!enabled||closed||maintenance||!provider||!chatId||!id||typeof rawText!=='string'||!rawText.trim())return false;
      const store=await db.catch(()=>null);
      if(!store)return false;
      const clean=rawText.replace(/\s+/g,' ').trim().slice(0,3800);
      const formatted=prefix?`[${prefix}] ${clean}`:clean;
      let updated=false;
      for(const p of plans.values()){
        if(p.source.provider!==provider||!p.source.current())continue;
        await store.setExtra(p.source.scope,chatId,id,formatted).catch(()=>{});
        updated=true;
      }
      if(updated)notify();
      return updated;
    },
    async searchAcross({q,provider='all',kind='messages',chatId=null,range={},limit=40,offset=0}={}){
      await ready;
      if(!enabled)return {enabled:false,hits:[],total:0,pageSize:limit,nextOffset:null};
      const query=typeof q==='string'?q.trim():'';
      if(!query)return {enabled:true,hits:[],total:0,pageSize:limit,nextOffset:null};
      const sources=(await candidates()).filter(s=>provider==='all'||(s.kind==='archive'?provider==='archive':s.provider===provider));
      const scopes=sources.map(s=>s.scope), byScope=new Map(sources.map(s=>[s.scope,s]));
      const store=await db;
      const page=await store.search({q:query,scopes,kind,chatId,range,limit,offset,includeTotal:true});
      const hits=page.hits.flatMap(r=>{const s=byScope.get(r.scope);return s?.current()?[{...r,provider:s.provider,sourceKind:s.kind,sourceLabel:s.label,connection:s.connection}]:[];});
      return {enabled:true,...page,offset,hits};
    },
    async listCatalog(){
      await ready;
      const sources=(await candidates()).filter(s=>s.current());
      const out=[];
      for(const s of sources){
        const p=plans.get(s.scope);
        if(!p?.chats?.length)continue;
        out.push({provider:s.provider,kind:s.kind,label:s.label,connection:s.connection,chats:p.chats});
      }
      return out;
    },
    async clearWeb(){
      await ready;
      const store=await db.catch(()=>null);if(!store)return;
      searchGeneration++;webGeneration++;webCleared=true;
      await working;
      for(const key of plans.keys())if(key.startsWith('web:'))plans.delete(key);
      await store.clearNamespace('web');notify();
    },invalidate(provider,id){if(!id)return;let map=invalidations.get(provider);if(!map)invalidations.set(provider,map=new Map());map.set(id,Date.now());if(map.size>5000)map.delete(map.keys().next().value);},
    async stop(){closed=true;clearTimeout(startTimer);startTimer=null;clearInterval(interval);await ready;await working;await db.then(db=>db.close()).catch(()=>{});}};
}
module.exports={registerSearchIndex};
