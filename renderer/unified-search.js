'use strict';
function bindUnifiedSearch(){
  const bridge=window.bridge;if(!bridge?.searchIndexState)return;
  const modal=$('unifiedSearchDialog'),form=$('unifiedSearchForm'),results=$('unifiedResults'),note=$('unifiedNote');
  const source=$('unifiedSource'),query=$('unifiedQuery'),kind=$('unifiedKind'),prev=$('unifiedPrev'),next=$('unifiedNext');
  const element=(tag,text,cls)=>{const node=document.createElement(tag);if(text)node.textContent=text;if(cls)node.className=cls;return node;};
  let token=0,last=null,direct=null;
  function coverage(data){
    const enabled=data?.enabled===true;
    $('unifiedSearchSetup').hidden=enabled;form.hidden=!enabled;$('unifiedSearchClear').hidden=!enabled;
    $('unifiedCoverage').replaceChildren(...(data?.scopes||[]).map(s=>{
      const status=s.available===false?'暂不可读':s.refreshing?'正在读取目录':s.failed?`${s.failed} 个会话待重试`:s.completed<s.chats||s.pending?'正在建立或同步':'已索引当前可读目录';
      return element('li',`${s.label}：${s.completed}/${s.chats} 个会话 · ${status} · 已扫描 ${s.scanned.toLocaleString('zh-CN')} 条${s.partial?' · 仅本机缓存':''}`);
    }));
    if(data?.error)note.textContent=data.error;
    else if(enabled&&!data.scopes?.length&&!last)note.textContent='正在等待已连接的来源或已发布的本机归档。';
  }
  async function refresh(){if(!modal.open)return;const state=await bridge.searchIndexState().catch(()=>null);if(modal.open)coverage(state);}
  window.openUnifiedSearch=(provider='all',fallback=null)=>{
    if(modal.open)return;
    direct=fallback;$('unifiedSearchDirect').hidden=!direct;
    token++;last=null;source.value=provider;prev.hidden=next.hidden=true;results.replaceChildren();note.textContent='正在读取索引状态…';modal.showModal();void refresh();
  };
  $('btnUnifiedSearch').onclick=()=>window.openUnifiedSearch();
  $('unifiedSearchClose').onclick=()=>modal.close();
  $('unifiedSearchDirect').onclick=()=>{const fallback=direct;modal.close();fallback?.();};
  modal.addEventListener('close',()=>{token++;last=null;results.replaceChildren();});
  bridge.onSearchIndexState?.(()=>void refresh());
  $('unifiedSearchEnable').onclick=async()=>{
    const button=$('unifiedSearchEnable');button.disabled=true;
    try{const state=await bridge.searchIndexEnable(true);if(!state?.ok)throw new Error(state?.error);coverage(state);note.textContent='正在建立索引。已有批次可开始搜索。';query.focus();}
    catch(error){note.textContent=error.message||'未能开启索引。';}finally{button.disabled=false;}
  };
  $('unifiedSearchClear').onclick=async()=>{
    if(!confirm('关闭并删除本机搜索索引？聊天记录和归档文件不会受影响。'))return;
    token++;last=null;results.replaceChildren();prev.hidden=next.hidden=true;const button=$('unifiedSearchClear');button.disabled=true;
    try{const state=await bridge.searchIndexReset();if(!state?.ok)throw new Error(state?.error);coverage(state);note.textContent='已清除搜索索引。';}
    catch(error){note.textContent=error.message||'清除索引失败。';}finally{button.disabled=false;}
  };
  async function search(request){
    const run=++token;prev.disabled=next.disabled=true;note.textContent='正在查找本机索引…';
    try{
      const data=await bridge.searchIndexQuery(request);
      if(!modal.open||token!==run)return;
      if(!data?.ok)throw new Error(data?.error);
      last=request;coverage(data);
      results.replaceChildren(...data.hits.map(hit=>{
        const details=[hit.sourceLabel,hit.file?hit.name:null,hit.sender,hit.ts?fmtTime(hit.ts*1000):''].filter(Boolean).join(' · ');
        const li=element('li'),button=element('button',null,'quiet unified-hit');button.type='button';
        button.append(element('strong',hit.file||hit.name),element('small',details),element('span',hit.kind==='conversation'?'会话':hit.body||'非文本消息'));
        button.onclick=async()=>{
          note.textContent='正在打开记录…';button.disabled=true;
          try{
            if(hit.planId){const result=await bridge.backupOpen({id:hit.planId,chat:hit.chat,messageId:hit.id});if(!result?.ok)throw new Error(result?.error);modal.close();return;}
            if(hit.provider==='wechat'){if(!await window.openIndexedWechat?.(hit))throw new Error('微信原消息已不可定位，或当前连接已切换。');modal.close();return;}
            if(latestStatus?.readyAt!==hit.connection)throw new Error('WhatsApp 连接已切换，请重新搜索。');
            modal.close();selectConversationSource('whatsapp');switchPage('chats');openChat({id:hit.chat,name:hit.name,isGroup:!!hit.isGroup},hit.kind==='conversation'?null:hit.id);
          }catch(error){if(modal.open)note.textContent=error.message||'未能打开记录。';}finally{button.disabled=false;}
        };
        li.append(button);return li;
      }));
      prev.hidden=request.offset===0;next.hidden=data.nextOffset==null;
      next.onclick=()=>void search({...request,offset:data.nextOffset});
      note.textContent=data.hits.length?`已找到 ${data.hits.length} 条本页结果。`:'当前索引范围未找到结果；尚未索引或不可用的来源不在范围内。';
    }catch(error){if(modal.open&&run===token)note.textContent=error.message||'搜索未完成。';}
    finally{if(run===token)prev.disabled=next.disabled=false;}
  }
  form.onsubmit=event=>{event.preventDefault();const q=query.value.trim();if(q)void search({q,kind:kind.value,source:source.value,offset:0});};
  prev.onclick=()=>{if(last)void search({...last,offset:Math.max(0,last.offset-40)});};
}
