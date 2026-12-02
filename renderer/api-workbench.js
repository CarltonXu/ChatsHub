'use strict';
function buildApiWorkbench() {
  const el = (name) => document.getElementById(name);
  const make = (tag,text,cls) => { const node=document.createElement(tag); if (text) node.textContent=text; if (cls) node.className=cls; return node; };
  const endpoints=window.bridge.apiCatalog;
  const dialog=el('apiConsole'), payload=el('apiConsolePayload'), source=el('apiConsoleSource'), chat=el('apiConsoleConversation');
  const result=el('apiConsoleResult'), status=el('apiConsoleStatus'), run=el('apiConsoleRun'), note=el('apiConsoleRunNote');
  const elapsed=el('apiConsoleElapsed'), copyNote=el('apiConsoleCopyNote');
  const openAudit=el('apiConsoleOpenAudit'), mediaRef=el('apiConsoleMediaRef'), image=el('apiConsoleImage'), nextPage=el('apiConsoleNextCursor');
  const resetEvidence=()=>{image.hidden=true;image.src='';nextPage.hidden=true;nextPage.onclick=null;};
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
  let active='服务', ep, revision=0, lookupRevision=0, busy=false;
  const input = () => ({id:ep.id,params:{sourceId:source.value,conversationId:chat.value,mediaRef:mediaRef.value.replace(/^\/api\/v2\/media\//,'')},payload:payload.value});
  const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const draft = () => {
    const base = window.chatshubApiBaseUrl;
    if (!base) return '';
    try {
      const request = input();
      request.params.sourceId ||= 'SOURCE_ID';
      request.params.conversationId ||= 'CONVERSATION_ID';
      request.params.mediaRef ||= 'MEDIA_REF';
      const { method, path, body, public: open } = window.bridge.compileApiRequest(request);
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
    const needsSource=ep.path.includes(':sourceId') || Object.hasOwn(ep.example || {},'sourceId');
    const needsChat=ep.path.includes(':conversationId') || Object.hasOwn(ep.example || {},'conversationId');
    el('apiConsoleTitle').textContent=ep.title;
    el('apiConsoleMethod').textContent=ep.method;
    el('apiConsoleMethod').dataset.method=ep.method;
    el('apiConsolePath').textContent=ep.path;
    el('apiConsoleDescription').textContent=ep.description;
    el('apiConsoleTargets').hidden=!needsSource;
    el('apiConsoleMediaRow').hidden=ep.id!=='image-evidence';mediaRef.value='';resetEvidence();
    el('apiConsoleConversationRow').hidden=!needsChat;
    el('apiConsolePayloadLabel').hidden=!ep.example;
    el('apiConsolePayloadTitle').textContent=ep.method==='POST' ? 'JSON 请求体' : '查询参数（JSON）';
    payload.value=ep.example ? JSON.stringify(ep.example,null,2) : '';
    source.replaceChildren(new Option('选择已就绪的数据源','')); chat.value=''; choices.replaceChildren(); lookup.textContent='';
    result.textContent='点击「发送请求」后查看结果'; status.textContent='尚未发送'; status.dataset.state=''; elapsed.textContent='';
    openAudit.hidden=true;openAudit.onclick=null;
    note.textContent=''; copyNote.textContent=''; el('apiConsoleExample').open=false;
    view('request');
    busy=false; enable(true); example(); dialog.showModal();
    el('apiConsoleForm').scrollTop=0; result.scrollTop=0;
    if (!needsSource) return;
    lookup.textContent='正在读取已授权来源…';
    try {
      const response=await window.bridge.apiSources();
      if (revision!==current) return;
      for (const item of response.sources.filter((s)=>s.ready)) source.add(new Option(`${item.provider==='wechat' ? '微信' : item.provider==='whatsapp' ? 'WhatsApp' : item.provider} · ${item.mode} · ${item.id.slice(0,8)}`,item.id));
      lookup.textContent=!response.ok ? (ep.method==='POST' ? '无法读取来源，可手动填写请求体中的 ID。' : '无法读取来源，请确认本机服务正在运行。') : source.options.length===1 ? '没有已授权且就绪的来源。' : needsChat ? '可填入会话 ID，或选择数据源后查找。' : '选择一个来源，或从「数据源」接口获取 ID。';
    } catch { if (revision===current) lookup.textContent='本机服务不可用。'; }
  }
  source.onchange=()=>{ lookupRevision++; chat.value=''; choices.replaceChildren(); lookup.textContent=''; setField('sourceId',source.value); setField('conversationId',''); load.disabled=!source.value; example(); };
  chat.onchange=()=>{setField('conversationId',chat.value.trim()); example();};
  chat.oninput=()=>{setField('conversationId',chat.value.trim()); example();};
  payload.oninput=mediaRef.oninput=example;
  load.onclick=async()=>{
    const current=revision, operation=++lookupRevision, group=['group-export','group-members'].includes(ep.id);
    const id=source.value;
    if (!id) return;
    lookup.textContent='正在读取会话列表…'; load.disabled=true;
    try {
      const r=await window.bridge.testApi({id:group?'groups':'conversations',params:{sourceId:id},payload:'{"limit":100}'},true);
      if (current!==revision || operation!==lookupRevision) return;
      const records=r.ok ? JSON.parse(r.body).conversations : null;
      if (!Array.isArray(records)) throw new Error('无法读取会话列表。');
      choices.replaceChildren(...records.map(({id,name})=>new Option(name,id)));
      lookup.textContent=`已列出首批 ${records.length} 项。输入会话名查找，或手动粘贴其他会话 ID。`;
    } catch { if (current===revision && operation===lookupRevision) lookup.textContent='未能列出会话，可手动填写会话 ID。'; }
    finally { if (current===revision && operation===lookupRevision) load.disabled=busy || !source.value; }
  };
  el('apiConsoleCopy').onclick=async()=>{
    const command=draft(), current=revision;
    if (!command) return;
    try { await window.bridge.copyText(command); if (current===revision) copyNote.textContent='已复制，不含真实 Token'; }
    catch { if (current===revision) copyNote.textContent='复制失败，可打开示例手动复制'; }
  };
  el('apiConsoleForm').onsubmit=async(event)=>{
    event.preventDefault();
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
      if(r.image&&/^data:image\/(jpeg|png|gif|webp|avif);base64,/.test(r.image)){image.src=r.image;image.hidden=false;}
      if(r.ok&&ep.id==='evidence-search')try{
        const next=JSON.parse(r.body).nextCursor;
        if(typeof next==='string'&&next){nextPage.hidden=false;nextPage.onclick=()=>{payload.value=JSON.stringify({cursor:next},null,2);view('request');example();payload.focus();};}
      }catch{}
      note.textContent=[r.truncated ? (ep.id==='image-evidence'&&r.ok?'图片超出 8 MiB 预览上限。':'文本预览超过 80 KiB，已截断。') : '', r.imageQuality ? `图像质量：${r.imageQuality==='original'?'原图':'预览'}` : '', r.nextOffset != null ? `下一页 offset：${r.nextOffset}` : ''].filter(Boolean).join(' ');
      if (r.requestId && typeof window.showApiAudit === 'function') {
        openAudit.hidden=false;
        openAudit.onclick=()=>{dialog.close();window.showApiAudit(r.requestId);};
      }
    } catch { if (current===revision) { status.textContent='请求失败'; status.dataset.state='error'; result.textContent='无法访问本机 API，请检查运行状态。'; } }
    finally { if (current===revision) { busy=false; enable(true); } }
  };
  dialog.addEventListener('close',()=>{ revision++; lookupRevision++; resetEvidence(); result.textContent=''; choices.replaceChildren(); chat.value=''; payload.value=''; });
  const tabs=el('apiCategories'), list=el('apiEndpointList');
  function draw() {
    list.replaceChildren();
    for (const item of endpoints) {
      if (active && item.group!==active) continue;
      const row=make('li',null,'api-endpoint'), method=make('span',item.method,'api-method'), text=make('div',null,'api-endpoint-text');
      method.dataset.method=item.method;
      text.append(make('strong',item.title),make('code',item.path),make('span',item.description));
      const button=make('button','测试','api-open-test'); button.type='button'; button.setAttribute('aria-label',`测试${item.title}`); button.onclick=()=>void show(item);
      row.append(method,text,button); list.append(row);
    }
  }
  for (const group of ['',...new Set(endpoints.map((entry)=>entry.group))]) {
    const btn=make('button',group || '全部'); btn.type='button'; btn.setAttribute('aria-pressed',String(active===group));
    btn.onclick=()=>{active=group; for (const chip of tabs.children) chip.setAttribute('aria-pressed',String(chip===btn)); draw();};
    tabs.append(btn);
  }
  draw();
}
