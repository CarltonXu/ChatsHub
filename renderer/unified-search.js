'use strict';
function bindUnifiedSearch(){
  const bridge=window.bridge;if(!bridge?.searchIndexState)return;
  const PAGE_SIZE=40;
  const modal=$('unifiedSearchDialog'),form=$('unifiedSearchForm'),results=$('unifiedResults'),note=$('unifiedNote');
  const source=$('unifiedSource'),query=$('unifiedQuery'),kind=$('unifiedKind'),prev=$('unifiedPrev'),next=$('unifiedNext');
  const setupBox=$('unifiedSearchSetup'),syncPill=$('unifiedSyncPill');
  const aiExpandChk=$('chkUnifiedAiExpand'),btnSummarize=$('btnUnifiedSummarize'),btnCreateTodo=$('btnUnifiedCreateTodo'),aiSummaryBox=$('unifiedAiSummaryBox');
  const pageInfo=$('unifiedPageInfo'),pageJumpForm=$('unifiedPageJumpForm'),pageInput=$('unifiedPageInput'),pageTotal=$('unifiedPageTotal');
  const chkSetting=$('chkSearchIndex'),settingSummary=$('settingsSearchIndexSummary'),settingScopes=$('settingsSearchIndexScopes'),settingClear=$('settingsSearchIndexClear'),settingNote=$('settingsSearchIndexNote');
  const element=(tag,text,cls)=>{const node=document.createElement(tag);if(text)node.textContent=text;if(cls)node.className=cls;return node;};
  let token=0,last=null,direct=null,lastTotalPages=1,lastHits=[];

  const formatBytes=bytes=>{
    if(!Number.isFinite(bytes)||bytes<=0)return '0 KB';
    if(bytes<1024*1024)return `${Math.max(1,Math.round(bytes/1024))} KB`;
    if(bytes<1024*1024*1024)return `${(bytes/(1024*1024)).toFixed(1)} MB`;
    return `${(bytes/(1024*1024*1024)).toFixed(2)} GB`;
  };
  const scopeStatus=s=>s.available===false?'暂不可读':s.refreshing?'正在读取目录':s.failed?`${s.failed} 个会话待重试`:s.completed<s.chats||s.pending?'正在同步':'已就绪';
  const countLabel=n=>Number(n||0).toLocaleString('zh-CN');

  function renderSettings(data){
    const enabled=data?.enabled===true;
    const scopes=data?.scopes||[];
    if(chkSetting)chkSetting.checked=enabled;
    if(settingClear)settingClear.disabled=!enabled&&!(data?.dbBytes>0);
    if(settingSummary){
      if(!data){settingSummary.textContent='暂时无法读取索引状态。';}
      else if(data.error){settingSummary.textContent=data.error;}
      else if(!enabled){settingSummary.textContent=`后台索引已关闭${data.dbBytes>0?` · 本机残留文件约 ${formatBytes(data.dbBytes)}`:''}`;}
      else{
        const totalScanned=scopes.reduce((sum,s)=>sum+(s.scanned||0),0);
        const syncing=scopes.some(s=>s.refreshing||s.pending||s.completed<s.chats);
        const sizeText=data.dbBytes>0?` · 索引文件约 ${formatBytes(data.dbBytes)}`:'';
        settingSummary.textContent=`已开启 · 已扫描 ${countLabel(totalScanned)} 条${sizeText}${syncing?' · 后台同步中':' · 已同步'}`;
      }
    }
    if(settingScopes){
      settingScopes.replaceChildren(...scopes.map(s=>element('li',`${s.label}：${countLabel(s.completed)}/${countLabel(s.chats)} 个会话 · ${scopeStatus(s)} · 已扫描 ${countLabel(s.scanned)} 条${s.partial?' · 仅本机缓存':''}`)));
    }
  }

  function renderModalState(data){
    const enabled=data?.enabled===true;
    const scopes=data?.scopes||[];
    setupBox.hidden=enabled;form.hidden=!enabled;
    if(syncPill){
      const active=enabled?scopes.filter(s=>s.available===false||s.refreshing||s.pending||s.completed<s.chats):[];
      if(active.length){
        const done=active.reduce((sum,s)=>sum+(s.completed||0),0), total=active.reduce((sum,s)=>sum+(s.chats||0),0);
        const scanned=active.reduce((sum,s)=>sum+(s.scanned||0),0);
        syncPill.textContent=total?`后台索引中 ${countLabel(done)}/${countLabel(total)} 会话（${countLabel(scanned)} 条）`:'正在后台索引…';
        syncPill.hidden=false;
      }else{
        syncPill.hidden=true;syncPill.textContent='';
      }
    }
    if(!data){if(!last)note.textContent='暂时无法读取索引状态，请稍后重试。';return;}
    if(data.error){note.textContent=data.error;return;}
    if(!enabled){note.textContent='';return;}
    if(!last){
      note.textContent=scopes.length?'输入关键词并按回车搜索本地已索引记录。':'正在等待已连接的来源或已发布的本机归档。';
    }
  }

  function applyState(data){
    renderSettings(data);
    if(modal.open)renderModalState(data);
  }

  async function refresh(focusQuery=false){
    const state=await bridge.searchIndexState().catch(()=>null);
    applyState(state);
    if(modal.open&&focusQuery&&state?.enabled)query.focus();
  }

  function clearPager(){
    prev.hidden=next.hidden=true;
    if(pageInfo){pageInfo.hidden=true;pageInfo.textContent='';}
    if(pageJumpForm)pageJumpForm.hidden=true;
  }

  function appendHighlighted(container,text,term){
    const value=String(text||'');
    if(!term){container.append(element('span',value));return;}
    const lower=value.toLowerCase(), needle=term.toLowerCase();
    if(!needle){container.append(element('span',value));return;}
    let from=0;
    for(;;){
      const at=lower.indexOf(needle,from);
      if(at<0){if(from<value.length)container.append(element('span',value.slice(from)));break;}
      if(at>from)container.append(element('span',value.slice(from,at)));
      container.append(element('mark',value.slice(at,at+needle.length),'unified-hit-mark'));
      from=at+needle.length;
    }
  }

  function applyHitAvatar(avatarEl,hit,resolvedWx){
    const name=hit.name||hit.file||hit.chat||'会话';
    let url=null;
    if(hit.provider==='whatsapp'&&typeof window.lookupWaChatAvatar==='function'){
      url=window.lookupWaChatAvatar(hit.chat);
    }else if(hit.provider==='wechat'){
      url=(typeof window.lookupWxChatAvatar==='function'?window.lookupWxChatAvatar(hit.chat):null)||resolvedWx?.[hit.chat]||null;
    }
    if(typeof window.setAvatar==='function'){
      window.setAvatar(avatarEl,name,url,!!hit.isGroup,hit.chat||name);
    }else{
      avatarEl.textContent=name.trim().charAt(0).toUpperCase()||'·';
    }
  }

  function openIndexSettings(){
    if(modal.open)modal.close();
    if(typeof window.switchPage==='function')window.switchPage('settings');
    document.querySelector?.('[data-setting="general"]')?.click?.();
    const heading=$('searchIndexSettingsTitle');
    heading?.scrollIntoView?.({block:'start',behavior:'instant'});
  }

  window.openUnifiedSearch=(provider='all',fallback=null)=>{
    if(modal.open)return;
    direct=fallback;$('unifiedSearchDirect').hidden=!direct;
    token++;last=null;clearPager();results.replaceChildren();note.textContent='正在读取索引状态…';
    if(syncPill){syncPill.hidden=true;syncPill.textContent='';}
    source.value=provider;modal.showModal();void refresh(true);
  };
  $('btnUnifiedSearch').onclick=()=>window.openUnifiedSearch('whatsapp');
  if($('btnUnifiedSearchWx'))$('btnUnifiedSearchWx').onclick=()=>window.openUnifiedSearch('wechat');
  $('unifiedSearchClose').onclick=()=>modal.close();
  $('unifiedSearchDirect').onclick=()=>{const fallback=direct;modal.close();fallback?.();};
  $('unifiedSearchSettings').onclick=openIndexSettings;
  $('unifiedSearchSetupSettings').onclick=openIndexSettings;
  modal.addEventListener('close',()=>{token++;last=null;clearPager();results.replaceChildren();});
  bridge.onSearchIndexState?.(()=>void refresh());

  async function setIndexEnabled(value,sourceNote){
    const targetNote=sourceNote||note;
    if(chkSetting)chkSetting.disabled=true;
    const enableBtn=$('unifiedSearchEnable');if(enableBtn)enableBtn.disabled=true;
    try{
      const state=await bridge.searchIndexEnable(value);
      if(!state?.ok)throw new Error(state?.error);
      applyState(state);
      targetNote.textContent=value?'已开启后台索引，空闲时自动同步本机记录。':'已暂停后台搜索索引。';
      if(value&&modal.open)query.focus();
    }catch(error){
      if(chkSetting)chkSetting.checked=!value;
      targetNote.textContent=error.message||'未能更新索引设置。';
    }finally{
      if(chkSetting)chkSetting.disabled=false;
      if(enableBtn)enableBtn.disabled=false;
    }
  }

  $('unifiedSearchEnable').onclick=()=>void setIndexEnabled(true,note);
  if(chkSetting)chkSetting.onchange=()=>void setIndexEnabled(!!chkSetting.checked,settingNote);

  async function clearSearchIndex(){
    const confirmed=await (window.confirmAction ? confirmAction({
      title:'清除本机索引',
      message:'清除本机搜索索引并暂停后台同步？',
      detail:'会删除本机索引数据库以释放空间，聊天记录与归档文件不受影响；之后可随时开启开关重建。',
      confirmText:'清除本机索引',
      danger:true,
    }) : Promise.resolve(confirm('清除本机搜索索引并暂停后台同步？聊天记录和归档文件不会受影响。')));
    if(!confirmed)return;
    token++;last=null;clearPager();results.replaceChildren();
    if(settingClear)settingClear.disabled=true;
    if(chkSetting)chkSetting.disabled=true;
    if(settingNote)settingNote.textContent='正在清除本机索引…';
    try{
      const state=await bridge.searchIndexReset();
      if(!state?.ok)throw new Error(state?.error);
      applyState(state);
      if(settingNote)settingNote.textContent='已清除本机索引并暂停后台索引。';
    }catch(error){
      if(settingNote)settingNote.textContent=error.message||'清除本机索引失败。';
    }finally{
      if(chkSetting)chkSetting.disabled=false;
      if(settingClear)settingClear.disabled=false;
    }
  }
  if(settingClear)settingClear.onclick=clearSearchIndex;

  async function search(request){
    const run=++token;prev.disabled=next.disabled=true;
    if(pageInput)pageInput.disabled=true;
    if(aiSummaryBox){aiSummaryBox.hidden=true;aiSummaryBox.textContent='';}
    if(btnSummarize)btnSummarize.hidden=true;
    if(btnCreateTodo)btnCreateTodo.hidden=true;
    note.textContent='正在查找本机索引…';
    try{
      let data;
      let expandedLabel='';
      if(aiExpandChk?.checked&&request.offset===0&&bridge.searchAiExpand){
        note.textContent='正在用 AI 扩写语义检索词…';
        const exp=await bridge.searchAiExpand(request.q).catch(()=>null);
        const terms=(exp?.terms||[]).filter(Boolean);
        if(terms.length>1){
          expandedLabel=`（语义扩写：${terms.join(' / ')}）`;
          const pages=await Promise.all(terms.slice(0,4).map(t=>bridge.searchIndexQuery({...request,q:t,offset:0}).catch(()=>null)));
          const merged=[];const seenHit=new Set();
          for(const p of pages){
            if(!p?.ok)continue;
            for(const h of p.hits||[]){
              const hk=`${h.provider}:${h.chat}:${h.id}:${h.ts}`;
              if(!seenHit.has(hk)){seenHit.add(hk);merged.push(h);}
            }
          }
          merged.sort((a,b)=>(b.ts||0)-(a.ts||0));
          const firstOk=pages.find(p=>p?.ok)||{ok:true,hits:[]};
          data={...firstOk,hits:merged.slice(0,PAGE_SIZE),total:merged.length,nextOffset:null};
        }
      }
      if(!data)data=await bridge.searchIndexQuery(request);
      if(!modal.open||token!==run)return;
      if(!data?.ok)throw new Error(data?.error);
      last=request;lastHits=data.hits||[];applyState(data);
      if(btnSummarize)btnSummarize.hidden=!lastHits.length;
      if(btnCreateTodo)btnCreateTodo.hidden=!lastHits.length;
      const pendingWxAvatars=[];
      results.replaceChildren(...data.hits.map(hit=>{
        const li=element('li'),button=element('button',null,'quiet unified-hit');button.type='button';
        const avatarWrap=element('span',null,'unified-hit-avatar-wrap');
        const avatar=element('span',null,'unified-hit-avatar');avatar.setAttribute('aria-hidden','true');
        applyHitAvatar(avatar,hit);
        avatarWrap.append(avatar);
        if(hit.kind==='attachment')avatarWrap.append(element('span','附件','unified-hit-kind-dot'));

        const content=element('span',null,'unified-hit-content');
        const header=element('span',null,'unified-hit-head');
        const titleRow=element('span',null,'unified-hit-title-row');
        const primaryTitle=hit.kind==='attachment'&&hit.file?hit.file:(hit.name||hit.file||hit.chat);
        titleRow.append(element('strong',primaryTitle,'unified-hit-title'));
        const badge=element('span',hit.sourceLabel||(hit.provider==='wechat'?'微信':hit.provider==='archive'?'归档':'WhatsApp'),'unified-hit-badge');
        badge.dataset.provider=hit.sourceKind==='archive'?'archive':hit.provider;
        titleRow.append(badge);
        if(hit.kind==='conversation')titleRow.append(element('span','会话','unified-hit-type'));
        header.append(titleRow);
        if(hit.ts){
          const time=element('time',fmtTime(hit.ts*1000),'unified-hit-time');
          time.dateTime=new Date(hit.ts*1000).toISOString();
          header.append(time);
        }

        const preview=element('span',null,'unified-hit-preview');
        if(hit.kind==='conversation'){
          appendHighlighted(preview,'匹配的聊天会话',request.q);
        }else{
          const senderPrefix=hit.sender&&hit.kind!=='conversation'?`${hit.sender}：`:'';
          if(senderPrefix)preview.append(element('span',senderPrefix,'unified-hit-sender'));
          appendHighlighted(preview,hit.body||(hit.file?`文件：${hit.file}`:'非文本消息'),request.q);
        }
        content.append(header,preview);
        if(hit.extra){
          const extraLine=element('small',null,'unified-hit-origin');
          appendHighlighted(extraLine,hit.extra,request.q);
          content.append(extraLine);
        }
        if(hit.kind==='attachment'&&hit.name&&hit.file&&hit.name!==hit.file){
          content.append(element('small',`所在会话：${hit.name}`,'unified-hit-origin'));
        }
        const action=element('span',hit.kind==='conversation'?'打开':'定位','unified-hit-action');
        button.append(avatarWrap,content,action);
        button.onclick=async()=>{
          note.textContent='正在打开记录…';button.disabled=true;
          try{
            if(hit.planId){const result=await bridge.backupOpen({id:hit.planId,chat:hit.chat,messageId:hit.id});if(!result?.ok)throw new Error(result?.error);modal.close();return;}
            if(hit.provider==='wechat'){if(!await window.openIndexedWechat?.(hit))throw new Error('微信原消息已不可定位，或当前连接已切换。');modal.close();return;}
            if(latestStatus?.readyAt!==hit.connection)throw new Error('WhatsApp 连接已切换，请重新搜索。');
            modal.close();selectConversationSource('whatsapp');switchPage('chats');openChat({id:hit.chat,name:hit.name,isGroup:!!hit.isGroup},hit.kind==='conversation'?null:hit.id);
          }catch(error){if(modal.open)note.textContent=error.message||'未能打开记录。';}finally{button.disabled=false;}
        };
        li.append(button);
        if(hit.provider==='wechat'&&hit.connection&&typeof window.lookupWxChatAvatar==='function'&&!window.lookupWxChatAvatar(hit.chat)){
          pendingWxAvatars.push({avatar,hit});
        }
        return li;
      }));
      results.scrollTop=0;

      const pageSize=Number.isInteger(data.pageSize)&&data.pageSize>0?data.pageSize:PAGE_SIZE;
      const total=Number.isInteger(data.total)&&data.total>=0?data.total:(data.nextOffset!=null?request.offset+pageSize+1:request.offset+data.hits.length);
      const totalPages=Math.max(1,Math.ceil(total/pageSize));
      const currentPage=Math.min(totalPages,Math.floor(request.offset/pageSize)+1);
      lastTotalPages=totalPages;
      prev.hidden=request.offset===0;
      next.hidden=data.nextOffset==null;
      next.onclick=()=>void search({...request,offset:data.nextOffset});
      if(pageInfo){
        if(total>0&&data.hits.length){
          const start=request.offset+1, end=request.offset+data.hits.length;
          pageInfo.textContent=`共 ${countLabel(total)} 条 · 第 ${countLabel(currentPage)}/${countLabel(totalPages)} 页（${countLabel(start)}–${countLabel(end)}）`;
          pageInfo.hidden=false;
        }else{
          pageInfo.hidden=true;pageInfo.textContent='';
        }
      }
      if(pageJumpForm){
        pageJumpForm.hidden=totalPages<=1;
        if(pageInput){pageInput.max=String(totalPages);pageInput.value=String(currentPage);}
        if(pageTotal)pageTotal.textContent=`/ ${countLabel(totalPages)} 页`;
      }
      if(data.hits.length){
        note.textContent=`共找到 ${countLabel(total)} 条结果（当前第 ${countLabel(request.offset+1)}–${countLabel(request.offset+data.hits.length)} 条）${expandedLabel}。`;
      }else{
        note.textContent=`当前索引范围未找到结果${expandedLabel}；尚未索引或不可用的来源不在范围内。`;
      }

      if(pendingWxAvatars.length&&typeof window.hydrateWxSearchAvatars==='function'){
        const conn=pendingWxAvatars[0].hit.connection;
        const ids=pendingWxAvatars.map(p=>p.hit.chat);
        void window.hydrateWxSearchAvatars(ids,conn).then(resolved=>{
          if(!modal.open||token!==run||!resolved)return;
          for(const {avatar,hit} of pendingWxAvatars){
            if(resolved[hit.chat])applyHitAvatar(avatar,hit,resolved);
          }
        }).catch(()=>{});
      }
    }catch(error){if(modal.open&&run===token)note.textContent=error.message||'搜索未完成。';}
    finally{
      if(run===token){
        prev.disabled=next.disabled=false;
        if(pageInput)pageInput.disabled=false;
      }
    }
  }
  form.onsubmit=event=>{event.preventDefault();const q=query.value.trim();if(q)void search({q,kind:kind.value,source:source.value,offset:0});};
  if(btnSummarize){
    btnSummarize.onclick=async()=>{
      if(!lastHits.length||!bridge.searchAiSummarize)return;
      btnSummarize.disabled=true;
      if(aiSummaryBox){aiSummaryBox.hidden=false;aiSummaryBox.textContent='正在汇总检索命中内容…';}
      try{
        const res=await bridge.searchAiSummarize({query:last?.q||query.value,hits:lastHits}).catch(()=>null);
        if(aiSummaryBox)aiSummaryBox.textContent=res?.ok?res.markdown:(res?.error||'汇总失败。');
      }finally{btnSummarize.disabled=false;}
    };
  }
  if(btnCreateTodo){
    btnCreateTodo.onclick=async()=>{
      if(!lastHits.length||!bridge.assistantCreate)return;
      btnCreateTodo.disabled=true;
      try{
        const snippets=lastHits.slice(0,5).map(h=>`[${h.name||h.chat}] ${h.sender||''}：${(h.body||'').slice(0,90)}`).join('\n');
        const res=await bridge.assistantCreate({kind:'reminder_todo',title:`检索跟进：${(last?.q||query.value).slice(0,50)}`,summary:snippets});
        if(res?.ok)note.textContent='已将该检索专题转入「智能工作台」待办，可在工作台继续跟进。';
      }finally{btnCreateTodo.disabled=false;}
    };
  }
  prev.onclick=()=>{if(last)void search({...last,offset:Math.max(0,last.offset-PAGE_SIZE)});};
  if(pageJumpForm)pageJumpForm.onsubmit=event=>{
    event.preventDefault();
    if(!last)return;
    const raw=Number.parseInt(pageInput?.value||'',10);
    if(!Number.isFinite(raw))return;
    const targetPage=Math.max(1,Math.min(lastTotalPages,raw));
    const offset=(targetPage-1)*PAGE_SIZE;
    if(offset!==last.offset)void search({...last,offset});
  };
  void refresh();
}
