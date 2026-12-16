'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {randomUUID}=require('node:crypto');
const {atomic,assetFolders,assetPattern,assetRelativePath,assetSha256,marker,openStore,openReadOnlyArchive,fileHash,regular,restore,safeDirectory,sql}=require('./store');
const {allTypes,errorText,runArchive}=require('./engine');
const frequencies=[10,30,60,180,480,720,1440];
const now=()=>Date.now();
const iso=()=>new Date().toISOString();
const validId=s=>typeof s==='string'&&s.length>0&&s.length<=512;
const inside=(base,target)=>{const rel=path.relative(base,target);return !rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};

function registerBackup({ipcMain,window,dialog,shell,home,sourceFor,foregroundBusy,notify=()=>{},isBlockedPath=()=>false}) {
  const file=path.join(home,'automatic-archives.json');
  const plans=new Map(), tasks=[], grants=new Map();
  let active=null, closed=false,ticking=false, maintenance=false, saveTail=Promise.resolve(), configurationError='';
  const emit=()=>{if(!closed)notify();};
  const ready=(async()=>{
    try{
      if(!await regular(file,true))return;
      const data=JSON.parse(await fs.readFile(file,'utf8'));
      if(data.version!==1||!Array.isArray(data.plans)||!Array.isArray(data.tasks))throw new Error();
      for(const p of data.plans)plans.set(p.id,p);
      for(const t of data.tasks.slice(0,80)){
        if(t.status==='running'){t.status='interrupted';t.detail='应用退出时未完成；已保存批次可续跑。';t.updatedAt=iso();const p=plans.get(t.planId);if(p)p.nextAt=now();}
        tasks.push(t);
      }
    }catch{configurationError='无法读取归档计划配置；原配置未覆盖。';}
  })();
  function save(){
    if(configurationError)return Promise.reject(new Error(configurationError));
    const data=JSON.stringify({version:1,plans:[...plans.values()],tasks:tasks.slice(0,80)});
    const op=saveTail.then(()=>atomic(file,data));saveTail=op.catch(()=>{});return op;
  }
  const expose=({account,...p})=>p;
  function known(id){const p=plans.get(id);if(!p)throw new Error('找不到归档计划。');return p;}
  function bound(plan){const source=sourceFor(plan.provider);return source?.account===plan.account?source:null;}
  function newTask(plan,mode,retryChats){
    const task={id:randomUUID(),planId:plan.id,title:plan.name,provider:plan.provider,status:'running',phase:'checking',mode,children:[],startedAt:iso(),updatedAt:iso(),detail:'检查归档目录',retryChats};
    tasks.unshift(task);tasks.splice(80);return task;
  }
  async function run(plan,mode='sync',retryChats){
    if(closed||active||maintenance)throw new Error('已有归档运行中，请稍后再试。');
    if(foregroundBusy())throw new Error('正在手动导出，请完成后再运行归档。');
    const source=bound(plan);
    if(!source&&mode==='sync')throw new Error('请连接此计划的原账号。');
    const task=newTask(plan,mode,retryChats), controller=new AbortController();
    plan.nextAt=now()+plan.minutes*60000;plan.waiting='';
    const signal=controller.signal;
    let lastEvent=0;
    const progress=()=>{if(task.publishedAt && task.publishedAt!==(plan.publishedAt||0))plan.publishedAt=task.publishedAt;if(now()-lastEvent>=350){lastEvent=now();emit();}};
    const waitForForeground=async()=>{while(foregroundBusy()){signal.throwIfAborted();await new Promise(r=>setTimeout(r,150));}signal.throwIfAborted();};
    active={task,controller,done:null};
    active.done=(async()=>{
      try{
        await save();emit();
        await runArchive(plan,task,{source,valid:()=>!source||bound(plan)?.connection===source.connection,signal,notify:progress,waitForForeground});
      }catch(e){task.status=signal.aborted?(closed?'interrupted':'canceled'):'failed';task.detail=signal.aborted?(closed?'应用退出；下次可续跑。':'已停止；保留已提交的数据。'):errorText(e);}
      finally{
        const ended=now();task.updatedAt=new Date(ended).toISOString();task.finishedAt=task.updatedAt;
        plan.lastAt=ended;plan.lastStatus=task.status;
        if(task.published&&(!plan.publishedAt||task.dataSaved))plan.publishedAt=ended;
        // Coalesce overdue work; do not immediately monopolize the source after a long run.
        plan.nextAt=closed&&signal.aborted?ended:Math.max(plan.nextAt,ended+60000);
        try{await save();}catch(e){task.warning=`运行结果未能保存到任务记录：${errorText(e)}`;}
        active=null;emit();
      }
    })();
    return task.id;
  }
  async function tick(){
    await ready;if(closed||ticking||active||maintenance||configurationError||foregroundBusy())return;
    ticking=true;
    try{
      for(const plan of [...plans.values()].sort((a,b)=>a.nextAt-b.nextAt)){
        if(!plan.enabled||plan.nextAt>now())continue;
        let wait='';
        try{await marker(plan.root,plan.id);if(!bound(plan))wait='原账号未连接';}catch{wait='档案目录未挂载、不可用或身份不匹配';}
        if(wait){if(plan.waiting!==wait){plan.waiting=wait;await save();emit();}continue;}
        // The plan may have been paused or edited while the directory check was pending.
        if(!plans.has(plan.id)||!plan.enabled||plan.nextAt>now())continue;
        await run(plan);break;
      }
    }catch(e){console.warn?.(`[backup] tick failed: ${e?.message||e}`);/* UI retries explicitly, and next tick rechecks eligibility. */}
    finally{ticking=false;}
  }
  const interval=setInterval(()=>void tick(),15000);interval.unref?.();
  function handle(name,fn){ipcMain.handle(`bridge:backup-${name}`,async(event,input)=>{
    const win=window();if(!win||event.sender!==win.webContents||!event.senderFrame||event.senderFrame!==event.sender.mainFrame)return {ok:false,error:'无权操作归档。'};
    await ready;
    try{if(configurationError)throw new Error(configurationError);return {ok:true,...await fn(input)};}catch(e){return {ok:false,error:errorText(e)};}
  });}
  handle('plans',()=>({plans:[...plans.values()].map(expose),activePlanId:active?.task.planId||null}));
  handle('tasks',()=>({tasks:[...plans.values()].filter(p=>p.enabled&&p.waiting).map(p=>({
    id:`waiting-${p.id}`,planId:p.id,title:p.name,provider:p.provider,status:'waiting',detail:p.waiting,updatedAt:new Date(p.nextAt).toISOString(),canOpen:!!p.publishedAt,
  })).concat(tasks.map(({retryChats,...t})=>({...t,planAvailable:plans.has(t.planId),canOpen:!!plans.get(t.planId)?.publishedAt,canRetry:plans.has(t.planId)&&['partial','failed','interrupted','canceled'].includes(t.status)})))}));
  handle('source',async provider=>{
    const s=sourceFor(provider);if(!s)throw new Error('请先连接微信或切换到 WhatsApp Desktop 并完成连接。');
    const chats=await s.list();if(sourceFor(provider)?.connection!==s.connection)throw new Error('连接已切换，请重新读取会话。');
    return {chats:chats.map(({id,name,isGroup,lastMessageTime})=>({id,name:name||id,isGroup:isGroup===true,lastMessageTime:Number(lastMessageTime)||0}))};
  });
  handle('issues',async ({taskId,chatId,offset=0}={})=>{
    const task=tasks.find(item=>item.id===taskId);
    if(!task || !task.children?.some(item=>item.id===chatId) || !Number.isSafeInteger(offset) || offset<0)
      throw new Error('无法读取该会话的缺失记录。');
    const plan=known(task.planId), store=await openStore(plan.root,plan.id);
    const records=await store.q(`SELECT ts timestamp,reason,substr(json_extract(payload,'$.text'),1,160) text,
      substr(json_extract(payload,'$.sender'),1,100) sender,json_extract(payload,'$.category') category
      FROM messages WHERE chat=${sql(chatId)} AND reason IS NOT NULL AND reason<>'附件等待处理'
      ORDER BY ts DESC,id LIMIT 26 OFFSET ${sql(offset)};`);
    return {records:records.slice(0,25),more:records.length>25};
  });
  handle('choose',async()=>{
    const selection=await dialog.showOpenDialog(window(),{title:'选择自动归档的存放目录',properties:['openDirectory','createDirectory']});
    if(selection.canceled||!selection.filePaths.length)return {canceled:true};
    const root=await fs.realpath(selection.filePaths[0]);await safeDirectory(root);
    if(inside(home,root)||isBlockedPath(root)||[...plans.values()].some(p=>inside(p.root,root)))throw new Error('请勿把归档放进应用数据、聊天数据或已有档案目录。');
    for(let parent=root;;){if(await fs.lstat(path.join(parent,'.chatshub-archive')).catch(()=>null))throw new Error('请勿在其他归档目录内建立计划。');const up=path.dirname(parent);if(up===parent)break;parent=up;}
    const tmp=path.join(root,`.chatshub-check-${randomUUID()}`);
    await (await fs.open(tmp,'wx',0o600)).close();await fs.unlink(tmp);
    const stat=typeof fs.statfs==='function'?await fs.statfs(root).catch(()=>null):null;
    if(stat&&Number(stat.bavail)*Number(stat.bsize)<16*1024**2)throw new Error('归档目录可用空间不足。');
    grants.clear();const grant=randomUUID();grants.set(grant,{root,expires:now()+30*60000});
    return {grant,directory:root,available:stat?Number(stat.bavail)*Number(stat.bsize):null};
  });
  handle('save',async input=>{
    const old=input?.id?known(input.id):null;
    if(old&&active?.task.planId===old.id)throw new Error('请先停止此计划正在运行的任务。');
    if(!input||input.ack!==true||!['wechat','whatsapp'].includes(input.provider)||!frequencies.includes(input.minutes)||!Array.isArray(input.chats)||input.chats.length<1||input.chats.length>500||!input.chats.every(validId)||!Array.isArray(input.types)||!input.types.length||!input.types.every(t=>allTypes.includes(t))||!Number.isSafeInteger(input.from)||input.from<0||input.from>=Math.floor(now()/1000))throw new Error('请检查会话、时间范围和归档频率。');
    const s=sourceFor(input.provider);if(!s||old&&(old.provider!==input.provider||old.account!==s.account))throw new Error('请连接计划绑定的原账号。');
    const chats=await s.list(), byId=new Map(chats.map(c=>[c.id,c]));
    const ids=[...new Set(input.chats)];if(ids.some(id=>!byId.has(id))||sourceFor(input.provider)?.connection!==s.connection)throw new Error('列表已变化，请重新选择会话。');
    const name=typeof input.name==='string'?input.name.trim().slice(0,100):''; if(!name)throw new Error('请输入计划名称。');
    const grant=grants.get(input.grant), id=old?.id||randomUUID();
    if(!old&&(!grant||grant.expires<now()))throw new Error('请重新选择归档目录。');
    if(!old&&isBlockedPath(grant.root))throw new Error('请选择聊天数据以外的位置。');
    const root=old?.root||path.join(grant.root,`ChatsHub-${id.slice(0,12)}`);
    const plan={id,root,name,provider:input.provider,account:s.account,chats:ids.map(id=>({id,name:byId.get(id).name||id})),from:input.from,types:[...new Set(input.types)],media:input.media===true,minutes:input.minutes,enabled:old?.enabled??true,nextAt:now()+input.minutes*60000,zone:old?.zone||Intl.DateTimeFormat().resolvedOptions().timeZone,publishedAt:old?.publishedAt,lastAt:old?.lastAt,lastStatus:old?.lastStatus};
    if(!old){
      grants.delete(input.grant);await safeDirectory(grant.root);await fs.mkdir(root,{mode:0o700});
      await fs.writeFile(path.join(root,'.chatshub-archive'),id,{mode:0o600,flag:'wx'});await openStore(root,id,{create:true});
    }else if(input.from<old.from||plan.types.some(t=>!old.types.includes(t))||plan.media&&!old.media){
      const db=await openStore(root,id);await db.write('UPDATE chats SET covered=NULL;');
    }
    plans.set(id,plan);
    try{await save();}catch(e){if(old)plans.set(id,old);else plans.delete(id);throw e;}
    emit();
    if(input.run===true&&!active&&!maintenance&&!foregroundBusy())return {plan:expose(plan),taskId:await run(plan)};
    if(input.run===true){plan.nextAt=now();await save();void tick();}
    return {plan:expose(plan),queued:input.run===true};
  });
  handle('enable',async ({id,enabled}={})=>{const p=known(id);p.enabled=enabled===true;if(p.enabled)p.nextAt=now();await save();emit();void tick();});
  handle('remove',async id=>{if(active?.task.planId===id)throw new Error('请先停止当前任务。');const p=known(id);plans.delete(id);try{await save();}catch(e){plans.set(id,p);throw e;}emit();});
  handle('run',async id=>({taskId:await run(known(id))}));
  handle('verify',async id=>{
    const p=known(id);
    if(active?.task.planId===id||maintenance)throw new Error('此归档正在变更，请稍后验证。');
    maintenance=true;
    try{
      const {q}=await openReadOnlyArchive(p.root,p.id);
      const dbCheck=await q('PRAGMA quick_check;');
      if(dbCheck.length!==1||dbCheck[0].quick_check!=='ok')throw new Error('主库完整性检查失败，请检查快照。');
      const [totals]=await q(`SELECT COUNT(*) messages,MAX(ts) newest,SUM(CASE WHEN reason IS NOT NULL THEN 1 ELSE 0 END) unresolved FROM messages;`);
      const assets=await q("SELECT asset,COUNT(*) refs FROM messages WHERE asset IS NOT NULL GROUP BY asset;");
      const issues=[], verifiedDirs=new Set();let missing=0,invalid=0;
      for(const {asset,refs} of assets){
        let code;
        const rel=assetRelativePath(asset), expected=assetSha256(asset);
        if(!rel||!expected)code='invalid';
        else{
          const folder=rel.split('/')[0];
          if(assetFolders.includes(folder)&&!verifiedDirs.has(folder)){await safeDirectory(path.join(p.root,folder));verifiedDirs.add(folder);}
          const target=path.join(p.root,...rel.split('/'));
          try{const got=await fileHash(target);if(got.sha256!==expected)code='invalid';}
          catch(e){code=e.code==='ENOENT'?'missing':'invalid';}
        }
        if(code){if(code==='missing')missing++;else invalid++;if(issues.length<20)issues.push({code,refs});}
      }
      const viewerReady=!!(await regular(path.join(p.root,'index.html'),true).catch(()=>null));
      const viewer=path.join(p.root,'viewer');
      const chunks=await q('SELECT DISTINCT j.value file FROM pieces, json_each(pieces.parts) j;');
      let chunksMissing=0;
      const viewerSafe=!chunks.length||await safeDirectory(viewer).then(()=>true,()=>false);
      for(const {file} of chunks){
        if(typeof file!=='string'||!(/^[a-f0-9]{64}\.js$/.test(file))||!viewerSafe||!await regular(path.join(viewer,file),true).catch(()=>null))chunksMissing++;
      }
      return {chunksMissing,messages:totals.messages,newest:totals.newest,unresolved:totals.unresolved||0,assets:assets.length,missing,invalid,viewerReady,issues};
    }finally{maintenance=false;}
  });
  handle('repair',async id=>({taskId:await run(known(id),'repair')}));
  handle('retry',async id=>{
    const old=tasks.find(t=>t.id===id);if(!old||!['partial','failed','interrupted','canceled'].includes(old.status))throw new Error('此任务不可重试。');
    const ids=old.children?.filter(c=>c.status!=='done'||c.missing).map(c=>c.id);
    return {taskId:await run(known(old.planId),old.mode,ids?.length?ids:undefined)};
  });
  handle('stop',id=>{if(active?.task.id!==id)throw new Error('任务已结束。');active.controller.abort();});
  handle('open',async ({id,folder,chat,messageId}={})=>{
    const root=known(id).root;await marker(root,id);
    const target=folder?root:path.join(root,'index.html');if(!folder)await regular(target);
    if(!folder&&validId(chat)){
      const url=pathToFileURL(target),fragment=new URLSearchParams({chat});
      if(validId(messageId)){
        const {q}=await openReadOnlyArchive(root,id);
        const [row]=await q(`SELECT id,day,coalesce(ts,0) ts FROM messages WHERE chat=${sql(chat)} AND id=${sql(messageId)} LIMIT 1;`);
        if(!row)throw new Error('归档中的这条消息已不可定位。');
        const [piece]=await q(`SELECT parts,(SELECT COUNT(*) FROM messages WHERE chat=${sql(chat)} AND day=${sql(row.day)} AND (coalesce(ts,0),id)<(${sql(row.ts)},${sql(row.id)})) before FROM pieces WHERE chat=${sql(chat)} AND day=${sql(row.day)};`);
        const chunk=piece?JSON.parse(piece.parts)[Math.floor(piece.before/64)]:null;
        if(typeof chunk==='string'&&/^[a-f0-9]{64}\.js$/.test(chunk)){fragment.set('chunk',chunk);fragment.set('message',row.id);}
      }
      url.hash=fragment.toString();await shell.openExternal(url.href);return;
    }
    const error=await shell.openPath(target);if(error)throw new Error('无法打开档案，请在文件夹中检查目录。');
  });
  handle('recover',async ({id,mode}={})=>{
    if(active||maintenance)throw new Error('请先停止运行中的归档。');const p=known(id);
    if(!['restore','rebuild'].includes(mode))throw new Error('无效的恢复操作。');maintenance=true;
    try{
      const response=await dialog.showMessageBox(window(),{type:'warning',message:mode==='restore'?'从数据库快照恢复？':'重建缺失的归档目录？',detail:mode==='restore'?'保留原库文件，再用快照的同步位置补录。':'主库缺失时优先恢复快照；无快照则从本机可读记录重建。不会覆盖现存主库。',buttons:['取消','确认'],cancelId:0,defaultId:0,noLink:true});
      if(response.response!==1)return {canceled:true};
      if(mode==='restore')await restore(p.root,p.id);
      else{
        await safeDirectory(path.dirname(p.root));
        if(await fs.lstat(p.root).catch(e=>{if(e.code!=='ENOENT')throw e;return null;})){
          await marker(p.root,p.id);
          if(await regular(path.join(p.root,'data','archive.sqlite'),true))throw new Error('主库仍存在，不会覆盖；可以运行校验并修复。');
          maintenance=false;
          return {taskId:await run(p,'repair')};
        }
        // Prevent a missing external volume being recreated under /Volumes.
        if(p.root.startsWith('/Volumes/')){
          const volume=path.join('/Volumes',p.root.split('/')[2]);
          if(path.dirname(p.root)==='/Volumes'||(await fs.stat(volume)).dev===(await fs.stat('/Volumes')).dev)throw new Error('请先挂载原目标磁盘。');
        }
        await fs.mkdir(p.root,{mode:0o700});await fs.writeFile(path.join(p.root,'.chatshub-archive'),p.id,{mode:0o600,flag:'wx'});
        await openStore(p.root,p.id,{create:true});p.publishedAt=null;
      }
      p.nextAt=now();p.waiting='';await save();emit();
    }finally{maintenance=false;}
  });
  async function searchIndexSources(){
    await ready;
    return [...plans.values()].filter(p=>p.publishedAt).map(p=>{
      let store;
      return {provider:p.provider,account:p.id,kind:'archive',connection:p.id,label:`归档 · ${p.name}`,planId:p.id,current:()=>!closed&&plans.get(p.id)?.root===p.root,
        list:async()=>{
          store=await openReadOnlyArchive(p.root,p.id);
          const chats=await store.q('SELECT c.id,c.name,c.last,COALESCE(MAX(m.rowid),0) revision FROM chats c LEFT JOIN messages m ON m.chat=c.id GROUP BY c.id;');
          const result=chats.map(c=>({id:c.id,name:c.name,lastMessageTime:c.last||0,revision:c.revision,isGroup:/@(chatroom|g\.us)$/.test(c.id)}));
          result.generation=store.generation;return result;
        },read:async(chat,{cursor,old,incremental})=>{
          store ||= await openReadOnlyArchive(p.root,p.id);
          const replaced=old?.archiveGeneration&&old.archiveGeneration!==store.generation;
          const from=replaced?0:(cursor?.row|| (incremental?old?.archiveRow:0)||0);
          const raw=await store.q(`SELECT rowid row,ts, id, json_extract(payload,'$.sourceMessageId') messageId,json_extract(payload,'$.text') body,
            json_extract(payload,'$.sender') senderName,json_extract(payload,'$.attachment.name') filename,json_extract(payload,'$.category') category
            FROM messages WHERE chat=${sql(chat)} AND rowid>${sql(from)} ORDER BY rowid LIMIT 65;`);
          const rows=raw.slice(0,64), end=rows.at(-1)?.row||from;
          return {rows:rows.map(r=>({id:r.id,timestamp:r.ts,body:r.body,senderName:r.senderName,filename:r.filename||(r.category==='document'?r.body:'')})),
            cursor:raw.length>64?{row:end}:null,highWater:end,archiveGeneration:store.generation};
        }};
    });
  }
  return {searchIndexSources,wake:()=>void tick(),isRunning:()=>!!active,stop:async()=>{closed=true;clearInterval(interval);active?.controller.abort();await active?.done;await saveTail;}};
}
module.exports={registerBackup,frequencies};
