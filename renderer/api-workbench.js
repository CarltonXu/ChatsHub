'use strict';
function buildApiWorkbench() {
  const el = (name) => document.getElementById(name);
  const make = (tag,text,cls) => { const node=document.createElement(tag); if (text) node.textContent=text; if (cls) node.className=cls; return node; };
  const endpoints=window.bridge?.apiCatalog || window.chatshubShared?.catalog;
  const dialog=el('apiConsole'), payload=el('apiConsolePayload'), source=el('apiConsoleSource'), chat=el('apiConsoleConversation');
  const result=el('apiConsoleResult'), status=el('apiConsoleStatus'), run=el('apiConsoleRun'), note=el('apiConsoleRunNote');
  const elapsed=el('apiConsoleElapsed'), copyNote=el('apiConsoleCopyNote');
  const contextHits=el('apiConsoleContextHits');
  const openAudit=el('apiConsoleOpenAudit'), mediaRef=el('apiConsoleMediaRef'), image=el('apiConsoleImage'), nextPage=el('apiConsoleNextCursor');
  const todoId=el('apiConsoleTodoId'), todoRow=el('apiConsoleTodoRow');
  const copyResult=el('apiConsoleCopyResult'), searchInput=el('apiCatalogSearch');
  const resetEvidence=()=>{contextHits.hidden=true;contextHits.replaceChildren();image.hidden=true;image.src='';nextPage.hidden=true;nextPage.onclick=null;if(copyResult){copyResult.hidden=true;copyResult.onclick=null;}};
  const requestView=el('apiConsoleRequestView'), responseView=el('apiConsoleResponseView');
  const narrow=window.matchMedia('(max-width: 920px)');
  function view(panel) {
    dialog.dataset.panel=panel;
    requestView.setAttribute('aria-pressed',String(panel==='request'));
    responseView.setAttribute('aria-pressed',String(panel==='response'));
  }
  requestView.onclick=()=>view('request');
  responseView.onclick=()=>view('response');
  const lookup=el('apiConsoleLookup'), choices=el('apiConsoleConversations'), load=el('apiConsoleLoad');
  let active='会话与联系人', ep, revision=0, lookupRevision=0, busy=false;
  const input = () => ({id:ep.id,params:{sourceId:source.value,conversationId:chat.value,mediaRef:mediaRef.value.replace(/^\/api\/v2\/media\//,''),id:todoId?.value},payload:payload.value});
  const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const draft = () => {
    const base = window.chatshubApiBaseUrl;
    if (!base) return '';
    try {
      const request = input();
      request.params.sourceId ||= 'SOURCE_ID';
      request.params.conversationId ||= 'CONVERSATION_ID';
      request.params.mediaRef ||= 'MEDIA_REF';
      request.params.id ||= 'todo_ID';
      const compileApiRequest = window.bridge?.compileApiRequest || window.chatshubShared?.buildCatalogRequest;
      const { method, path, body, public: open } = compileApiRequest(request);
      return [`curl --noproxy '*' --globoff -i ${method==='POST' ? '-X POST ' : ''}${quote(`${base}${path}`)}`,
        ...(open ? [] : ['-H "Authorization: Bearer $CHATSHUB_API_TOKEN"']),
        ...(body ? ["-H 'Content-Type: application/json'", `--data-binary ${quote(body)}`] : []),
      ].join(' \\\n  ');
    } catch { return ''; }
  };
  const example = () => {
    const command=draft();
    el('apiConsoleCurl').textContent=command || (window.chatshubApiBaseUrl ? '请检查请求参数后再生成示例。' : '正在检查本机访问地址…');
    el('apiConsoleCopy').disabled=!command;
  };
  window.addEventListener('chatshub-api-address', () => { if (dialog.open && ep) example(); });
  const setField = (key,value) => {
    if (ep.method!=='POST') return;
    let data;
    try { data=JSON.parse(payload.value); } catch { return; }
    if (!data || Array.isArray(data) || typeof data!=='object' || !Object.hasOwn(ep.example,key)) return;
    data[key]=value || ep.example[key]; payload.value=JSON.stringify(data,null,2);
  };
  const enable=(enabled)=>{ run.disabled=!enabled; source.disabled=!enabled; chat.disabled=!enabled; payload.disabled=!enabled; load.disabled=!enabled || !source.value; };
  async function show(endpoint) {
    ep=endpoint;
    const current=++revision;
    const optionalSource=ep.optionalSource===true;
    const needsSource=optionalSource||ep.path.includes(':sourceId') || Object.hasOwn(ep.example || {},'sourceId');
    const needsChat=ep.path.includes(':conversationId') || Object.hasOwn(ep.example || {},'conversationId');
    el('apiConsoleTitle').textContent=ep.title;
    el('apiConsoleMethod').textContent=ep.method;
    el('apiConsoleMethod').dataset.method=ep.method;
    el('apiConsolePath').textContent=ep.path;
    el('apiConsoleDescription').textContent=ep.description;
    el('apiConsoleTargets').hidden=!needsSource;
    el('apiConsoleMediaRow').hidden=ep.id!=='image-evidence';mediaRef.value='';resetEvidence();
    if (todoRow) todoRow.hidden=ep.id!=='todo-detail';
    if (todoId) todoId.value='';
    el('apiConsoleConversationRow').hidden=!needsChat;
    el('apiConsolePayloadLabel').hidden=!ep.example;
    el('apiConsolePayloadTitle').textContent=ep.method==='POST' ? 'JSON 请求体' : '查询参数（JSON）';
    payload.value=ep.example ? JSON.stringify(ep.example,null,2) : '';
    source.replaceChildren(new Option(optionalSource?'全部已授权来源':'选择已就绪的数据源','')); chat.value=''; choices.replaceChildren(); lookup.textContent='';
    result.textContent='点击「发送请求」后查看结果'; status.textContent='尚未发送'; status.dataset.state=''; elapsed.textContent='';
    openAudit.hidden=true;openAudit.onclick=null;
    note.textContent=''; copyNote.textContent=''; el('apiConsoleExample').open=false;
    view('request');
    busy=false; enable(true); example(); if(!dialog.open)dialog.showModal();
    el('apiConsoleForm').scrollTop=0; result.scrollTop=0;
    if (!needsSource) return;
    lookup.textContent='正在读取已授权来源…';
    try {
      const response=await window.bridge.apiSources();
      if (revision!==current) return;
      for (const item of response.sources.filter((s)=>s.ready)) source.add(new Option(`${item.provider==='wechat' ? '微信' : item.provider==='whatsapp' ? 'WhatsApp' : item.provider} · ${item.mode} · ${item.id.slice(0,8)}`,item.id));
      lookup.textContent=!response.ok ? (ep.method==='POST' ? '无法读取来源，可手动填写请求体中的 ID。' : '无法读取来源，请确认本机服务正在运行。') : source.options.length===1 ? '没有已授权且就绪的来源。' : optionalSource ? '默认跨来源查找，也可以限定单个来源。' : needsChat ? '可填入会话 ID，或选择数据源后查找。' : '选择一个来源，或从「数据源」接口获取 ID。';
    } catch { if (revision===current) lookup.textContent='本机服务不可用。'; }
  }
  source.onchange=()=>{ lookupRevision++; chat.value=''; choices.replaceChildren(); lookup.textContent=''; setField('sourceId',source.value); setField('conversationId',''); load.disabled=!source.value; example(); };
  chat.onchange=()=>{setField('conversationId',chat.value.trim()); example();};
  chat.oninput=()=>{setField('conversationId',chat.value.trim()); example();};
  payload.oninput=mediaRef.oninput=example;
  if (todoId) todoId.oninput=example;
  load.onclick=async()=>{
    const current=revision, operation=++lookupRevision, group=['group-export','group-members'].includes(ep.id);
    const id=source.value;
    if (!id) return;
    lookup.textContent='正在读取会话列表…'; load.disabled=true;
    try {
      const r=await window.bridge.testApi({id:group?'groups':'contacts',params:{sourceId:id},payload:JSON.stringify({limit:100,q:chat.value.trim()})},true);
      if (current!==revision || operation!==lookupRevision) return;
      const records=r.ok ? JSON.parse(r.body).conversations : null;
      if (!Array.isArray(records)) throw new Error('无法读取会话列表。');
      choices.replaceChildren(...records.map(({id,name})=>new Option(name,id)));
      lookup.textContent=records.length?`已列出 ${records.length} 项。可输入名称后重新查找，或粘贴会话 ID。`:'当前读取范围没有匹配会话。';
    } catch { if (current===revision && operation===lookupRevision) lookup.textContent='未能列出会话，可手动填写会话 ID。'; }
    finally { if (current===revision && operation===lookupRevision) load.disabled=busy || !source.value; }
  };
  el('apiConsoleCopy').onclick=async()=>{
    const command=draft(), current=revision;
    if (!command) return;
    try { await window.bridge.copyText(command); if (current===revision) copyNote.textContent='已复制，不含真实 Token'; }
    catch { if (current===revision) copyNote.textContent='复制失败，可打开示例手动复制'; }
  };
  const submit=async(event)=>{
    event?.preventDefault();
    if (busy) return;
    const current=revision, request=input();
    openAudit.hidden=true;openAudit.onclick=null;resetEvidence();
    busy=true; enable(false); status.textContent='请求中…'; status.dataset.state=''; note.textContent=''; elapsed.textContent='';
    if (narrow.matches) { view('response'); responseView.focus(); }
    result.textContent='正在等待本机服务响应…'; result.scrollTop=0;
    try {
      const r=await window.bridge.testApi(request);
      if (current!==revision) return;
      status.textContent=r.status ? `HTTP ${r.status}` : '未收到 HTTP 响应';
      elapsed.textContent=Number.isFinite(r.elapsed) ? `${r.elapsed} ms` : '';
      status.dataset.state=r.ok ? 'ok' : 'error';
      result.textContent=r.body || r.summary || '（空响应）';
      if(copyResult&&(r.body||r.summary)){
        copyResult.hidden=false;
        copyResult.onclick=async()=>{try{await window.bridge.copyText(result.textContent);if(current===revision)note.textContent='已复制响应正文。';}catch{if(current===revision)note.textContent='复制响应失败，可手动选择正文。';}};
      }
      if(r.image&&/^data:image\/(jpeg|png|gif|webp|avif);base64,/.test(r.image)){image.src=r.image;image.hidden=false;}
      let continuationNote='';
      if(r.ok&&ep.id==='evidence-search')try{
        const data=JSON.parse(r.body), next=data.nextCursor;
        if(typeof data.coverage?.scanned==='number')continuationNote=`已检查 ${data.coverage.scanned.toLocaleString('zh-CN')} 条。`;
        continuationNote+=next?(data.hits?.length?'可继续搜索更早记录。':'本批未命中，仍有记录可查。'):data.coverage?.state==='complete'?'已搜索完本机可读范围。':'覆盖不完整，不能断定没有记录。';
        for(const hit of (data.hits||[]).filter(hit=>hit.message?.id&&hit.conversation?.id).slice(0,10)){
          const btn=make('button',`${hit.conversation.name} · ${String(hit.message.body||hit.message.label||'消息').slice(0,56)}`,'quiet');
          btn.type='button';btn.title='查看这条消息的上下文';
          btn.onclick=()=>{
            void show(endpoints.find(item=>item.id==='context'));
            const {id,timestamp}=hit.message;
            payload.value=JSON.stringify({sourceId:data.sourceId,conversationId:hit.conversation.id,messageId:id,...(Number.isInteger(timestamp)&&timestamp>0?{timestamp}:{}),before:3,after:3},null,2);
            example();payload.focus();
          };
          contextHits.append(btn);contextHits.hidden=false;
        }
        if(typeof next==='string'&&next){nextPage.hidden=false;nextPage.onclick=()=>{payload.value=JSON.stringify({cursor:next},null,2);example();void submit();};}
      }catch{}
      note.textContent=[continuationNote,r.truncated ? (ep.id==='image-evidence'&&r.ok?'图片超出 8 MiB 预览上限。':'文本预览超过 80 KiB，已截断。') : '', r.imageQuality ? `图像质量：${r.imageQuality==='original'?'原图':'预览'}` : '', r.nextOffset != null ? `下一页 offset：${r.nextOffset}` : ''].filter(Boolean).join(' ');
      if (r.requestId && typeof window.showApiAudit === 'function') {
        openAudit.hidden=false;
        openAudit.onclick=()=>{dialog.close();window.showApiAudit(r.requestId);};
      }
    } catch { if (current===revision) { status.textContent='请求失败'; status.dataset.state='error'; result.textContent='无法访问本机 API，请检查运行状态。'; } }
    finally { if (current===revision) { busy=false; enable(true); } }
  };
  el('apiConsoleForm').onsubmit=submit;
  dialog.addEventListener('close',()=>{ revision++; lookupRevision++; resetEvidence(); result.textContent=''; choices.replaceChildren(); chat.value=''; payload.value=''; });
  const tabs=el('apiCategories'), list=el('apiEndpointList'), empty=el('apiCatalogEmpty');
  function draw() {
    const keyword=(searchInput?.value||'').trim().toLowerCase();
    list.replaceChildren();
    let count=0;
    for (const item of endpoints) {
      if (keyword) {
        const hay=`${item.title} ${item.path} ${item.description} ${item.group}`.toLowerCase();
        if (!hay.includes(keyword)) continue;
      } else if (active!=='全部'&&item.group!==active) {
        continue;
      }
      count+=1;
      const row=make('li',null,'api-endpoint'), method=make('span',item.method,'api-method'), text=make('div',null,'api-endpoint-text');
      method.dataset.method=item.method;
      text.append(make('strong',item.title),make('code',item.path),make('span',item.description));
      if(active==='全部'||keyword)text.append(make('small',`分类：${item.group}`,'api-endpoint-group'));
      const button=make('button','测试','api-open-test'); button.type='button'; button.setAttribute('aria-label',`测试${item.title}`); button.onclick=()=>void show(item);
      row.append(method,text,button); list.append(row);
    }
    if(empty)empty.hidden=count>0;
  }
  searchInput?.addEventListener?.('input', draw);
  for (const group of ['全部','会话与联系人','消息与检索','导出与报告','系统与能力']) {
    const btn=make('button',group); btn.type='button'; btn.setAttribute('aria-pressed',String(active===group));
    btn.onclick=()=>{active=group; for (const chip of tabs.children) chip.setAttribute('aria-pressed',String(chip===btn)); draw();};
    tabs.append(btn);
  }
  draw();
}
