'use strict';

function bindApiAudit() {
  if (!window.bridge.apiAudit) return;
  const el = id => document.getElementById(id);
  const form = el('apiAuditFilters'), panel = el('apiAuditPanel'), results = el('apiAuditResults');
  const status = el('apiAuditStatus'), next = el('btnApiAuditNext'), previous = el('btnApiAuditPrevious');
  const pane=el('apiAuditDetailPane'), copyId=el('btnCopyAuditRequestId'), copySummary=el('btnCopyAuditSummary');
  const capture=el('apiAuditCapture'), captureNote=el('apiAuditCaptureStatus');
  const settings = name => form.elements.namedItem(name);
  const hostDevice = window.bridge?.platform === 'win32' ? '这台 Windows 电脑' : window.bridge?.platform === 'darwin' ? '这台 Mac' : '这台设备';
  const changes = { 'share-enabled':'开放 API 权限', 'share-disabled':'撤销 API 权限', 'token-rotated':'重新生成 Token', 'listener-changed':'更改监听设置' };
  const clients = { debugger:'ChatsHub 调试器', agent:'第三方 Agent', cli:'命令行客户端', app:'外部 HTTP 客户端', unknown:'未识别客户端' };
  const labels = { codex:'Codex', 'claude-code':'Claude Code', openclaw:'OpenClaw', gemini:'Gemini', muse:'Muse', deepseek:'DeepSeek', grok:'Grok Bot', cli:'CLI', script:'脚本', curl:'curl', wget:'Wget', httpie:'HTTPie', postman:'Postman', insomnia:'Insomnia', browser:'浏览器', 'http-library':'HTTP 客户端库' };
  const confidence = { verified:'应用确认', declared:'客户端自报', inferred:'按客户端标识推测', unknown:'无法确认' };
  const outcomes = { ok:'成功', error:'失败', aborted:'提前关闭' };
  const requestLabels = { limit:'条数限制', offset:'分页偏移', hasKeyword:'使用关键词', format:'导出格式', from:'开始时间', until:'结束时间（不含）', maxPages:'页数上限', direction:'消息方向', messageTypes:'消息类型', before:'前文条数', after:'后文条数', chats:'会话范围上限' };
  const resultLabels = { returned:'返回条数', scanned:'扫描条数', hasMore:'还有下一页', pages:'处理页数', format:'导出格式', bytes:'响应大小', errorCode:'业务错误码' };
  const catalog = new Map(((window.bridge?.apiCatalog || window.chatshubShared?.catalog) || []).map(x=>[x.id,x]));
  let routeMap = new Map(), request = 0, cursor = null, back = [], loadedNext = null, activeOptions = {};
  let selectedId=null, detailRun=0, captureBusy=false, captureAvailable=false, captureEnabled=false, payloadLimit=128*1024;
  const make=(tag,text,cls)=>{const n=document.createElement(tag); if(text!==undefined)n.textContent=text; if(cls)n.className=cls;return n;};
  const localTime=(ms)=> new Date(ms).toLocaleString('zh-CN',{hour12:false});
  const format=(value,key) => key==='from'||key==='until' ? (value===0?'不限（0）':`${localTime(value*1000)} (${value})`) : key==='bytes' ? `${Number(value).toLocaleString()} B` : typeof value==='boolean' ? (value?'是':'否') : Array.isArray(value)?value.join('、'):String(value);
  const titleFor = (id) => changes[id] || routeMap.get(id)?.title || catalog.get(id)?.title || '未匹配接口';
  const clientFor = row => row.client?.kind==='app'&&row.client.confidence==='verified'?'ChatsHub 应用'
    : row.client?.kind==='agent'&&labels[row.client.label] ? `${labels[row.client.label]}（自报）` : clients[row.client?.kind]||clients.unknown;
  const rowSource = row => {
    if (row.source?.provider==='wechat') return '微信';
    if (row.source?.provider==='whatsapp') return 'WhatsApp';
    if (row.route==='sources') return '授权来源列表';
    if (row.type==='event'||routeMap.get(row.route)?.group==='服务') return '未读取聊天';
    return '未定位数据源';
  };
  const sourceMethod = row => row.source?.provider==='wechat'?`${hostDevice}的微信本地数据`
    : row.source?.provider==='whatsapp' ? ({desktop:`${hostDevice}的 WhatsApp 本地数据库`,web:`${hostDevice}已登录的 WhatsApp 浏览器会话`})[row.source.mode] : undefined;
  function definitionList(section, entries) {
    const dl=make('dl');
    for (const [key,value] of entries) { if (value==null) continue; dl.append(make('dt',key),make('dd',String(value))); }
    section.append(dl);
  }
  function detailSection(heading, entries, empty) {
    const section=make('section',undefined,'audit-dialog-block');
    section.append(make('h3',heading));
    if(entries.some(([,value])=>value!=null))definitionList(section,entries);else section.append(make('p',empty,'hint'));
    return section;
  }
  const namedFields=(fields, names)=>Object.entries(fields||{}).filter(([key])=>Object.hasOwn(names,key)).map(([key,value])=>[names[key],format(value,key)]);
  function markSelected() {
    for(const line of results.querySelectorAll('[data-audit-id]')){
      if(!line.dataset?.auditId)continue;
      const active=line.dataset.auditId===selectedId;
      line.dataset.selected=String(active);
      line.querySelector('button')?.setAttribute('aria-expanded',String(active));
    }
  }
  function closeDetails(restore=true) {
    const id=selectedId;
    ++detailRun;selectedId=null;pane.hidden=true;
    if(copySummary)copySummary.hidden=true;
    el('apiAuditDetailBody').replaceChildren();markSelected();
    if(restore&&id){
      const row=[...results.querySelectorAll('[data-audit-id]')].find(line=>line.dataset.auditId===id);
      row?.querySelector('button')?.focus({preventScroll:true});
    }
  }
  function payloadBlock(title, value, empty) {
    const section=make('section',undefined,'audit-payload');
    const head=make('div',undefined,'audit-payload-head');
    head.append(make('h4',title));
    if(typeof value?.text!=='string'){
      section.append(head,make('p',value?.omitted==='too-large'?`正文超过 ${Math.round(payloadLimit/1024)} KiB，未保存。`:value?.omitted?'正文无法作为文本保存。':empty,'hint'));
      return section;
    }
    let text=value.text;
    if(value.format==='json'){try{text=JSON.stringify(JSON.parse(text),null,2);}catch{/* Older or invalid JSON stays plain text. */}}
    const copyBtn=make('button','复制','quiet audit-payload-copy');copyBtn.type='button';
    copyBtn.onclick=async()=>{
      const feedback=el('apiAuditDetailFeedback');
      try{await window.bridge.copyText(text);if(feedback)feedback.textContent=`已复制「${title}」。`;}
      catch{if(feedback)feedback.textContent=`复制「${title}」失败，请手动选择文本。`;}
    };
    head.append(copyBtn);
    const pre=make('pre',text);pre.tabIndex=0;pre.setAttribute('aria-label',title);
    section.append(head,pre);
    return section;
  }
  async function showDetails(row) {
    const seq=++detailRun, isRequest=row.type==='request';
    selectedId=row.id;markSelected();pane.hidden=false;
    const route=routeMap.get(row.route), outcome=outcomes[row.outcome]||'未知';
    const feedback=el('apiAuditDetailFeedback');feedback.textContent='';
    const heading=el('apiAuditDetailTitle');heading.textContent=titleFor(row.route);
    el('apiAuditDetailSubtitle').textContent=[localTime(row.at),outcome].join(' · ');
    const overview=detailSection(isRequest?'调用信息':'变更信息',[
      ['请求 ID',isRequest?row.id:undefined],['数据来源',rowSource(row)],['读取方式',sourceMethod(row)],['调用方',clientFor(row)],
      ['客户端名称',labels[row.client?.label]],['识别到的工具',labels[row.client?.family]],['身份识别',confidence[row.client?.confidence]],
      [row.proxy?'代理连接 IP':'来源 IP',row.ip],['原始来源 IP',row.proxy?'未记录：当前只知道代理对端':undefined],
      ['耗时',row.elapsedMs==null?undefined:`${row.elapsedMs.toLocaleString()} ms`],['监听设置',row.listener],
    ]);
    const body=el('apiAuditDetailBody');body.replaceChildren(overview);
    copyId.hidden=!isRequest;
    copyId.onclick=isRequest?async()=>{try{await window.bridge.copyText(row.id);feedback.textContent='请求 ID 已复制。';}catch{feedback.textContent='复制失败，可手动选择请求 ID。';}}:null;
    const summaryText = () => [
      `事件：${titleFor(row.route)} (${outcome})`,
      `时间：${localTime(row.at)}`,
      isRequest ? `请求 ID：${row.id}` : null,
      row.method ? `接口：${row.method} ${route?.path || row.pathHint || ''}`.trim() : null,
      `调用方：${clientFor(row)}${row.ip ? ` (${row.ip})` : ''}`,
      `数据源：${rowSource(row)}`,
      row.status != null ? `HTTP 状态：${row.status}` : null,
      row.elapsedMs != null ? `耗时：${row.elapsedMs} ms` : null,
    ].filter(Boolean).join('\n');
    if(copySummary){
      copySummary.hidden=false;
      copySummary.onclick=async()=>{try{await window.bridge.copyText(summaryText());feedback.textContent='完整审计摘要已复制。';}catch{feedback.textContent='复制摘要失败。';}};
    }
    body.scrollTop=0;heading.focus({preventScroll:true});
    if(!isRequest)return;
    const auth={verified:'Token 已验证',unverified:'未通过或未记录验证',public:'公开接口'};
    const request=detailSection('请求',[
      ['方法与路径',row.method?`${row.method} ${route?.path||row.pathHint||'· 路径未记录'}`:undefined],
      ['路径指纹（脱敏）',row.pathRef],
      ['鉴权',auth[row.requestMeta?.auth]],['内容类型',row.requestMeta?.contentType],
      ['请求体大小',row.requestMeta?.bytes==null?undefined:format(row.requestMeta.bytes,'bytes')],['会话引用（匿名）',row.conversationRef],
    ],'没有可用的请求元数据。');
    const params=namedFields(row.params,requestLabels);
    if(params.length){const block=make('section',undefined,'audit-payload');block.append(make('h4','参数摘要'));definitionList(block,params);request.append(block);}
    const response=detailSection('响应',[
      ['HTTP 状态',row.status==null?'未取得完整响应':row.status],['内容类型',row.responseMeta?.contentType],
      ...namedFields(row.result,resultLabels),
    ]);
    const loading=make('p','正在读取已留存的正文…','audit-dialog-note hint');loading.setAttribute('role','status');
    body.append(request,response,loading);
    let record;
    try{record=await window.bridge.apiAuditDetail(row.id);}catch{/* Keep the metadata visible. */}
    if(seq!==detailRun)return;
    const payload=record?.payload;
    if(payload?.query)request.append(payloadBlock('查询参数（JSON）',payload.query,'未记录查询参数。'));
    request.append(payloadBlock('请求正文',payload?.request,row.method==='GET'?'GET 请求没有记录请求正文。':'未记录请求正文。'));
    response.append(payloadBlock('响应正文',payload?.response,'未记录响应正文。'));
    loading.textContent=!record?'这条记录的正文不可读取，可能已超过保留期限。':!payload?'该请求没有留存正文。仅开启留存后、通过鉴权的新请求可记录正文。':'正文保存在本机，部分敏感字段已隐藏；请勿将其中的聊天内容转发给未授权人员。';
  }
  function renderRow(row) {
    const line=make('div',undefined,'audit-row-line audit-row');line.dataset.auditId=row.id;
    const operation=make('div',undefined,'audit-operation');operation.append(make('strong',titleFor(row.route)));
    if(row.pathHint)operation.append(make('small',`${row.method||''} ${row.pathHint}`.trim()));
    const clientCell=make('div',undefined,'audit-client-cell');
    clientCell.append(make('strong',clientFor(row)),make('small',row.proxy?'经代理 · 未知':row.ip||(row.type==='event'?'本机操作':'未记录'),'audit-peer'));
    const timeCell=make('div',undefined,'audit-time-cell');
    timeCell.append(make('time',localTime(row.at)),make('small',row.elapsedMs==null?'耗时 —':`${row.elapsedMs.toLocaleString()} ms`,'audit-duration'));
    line.append(operation,clientCell,make('span',rowSource(row)));
    const outcome=outcomes[row.outcome]||'未知';
    const badge=make('span',row.status?`${row.status} · ${outcome}`:outcome,'audit-outcome');badge.dataset.outcome=row.outcome;
    const detail=make('button','详情','quiet audit-detail-button');detail.type='button';detail.setAttribute('aria-label',`查看${titleFor(row.route)}详情`);
    detail.setAttribute('aria-controls','apiAuditDetailPane');
    line.onclick=()=>void showDetails(row);
    line.append(badge,timeCell,detail);
    return line;
  }
  function renderSummaryStrip(records) {
    const strip=el('apiAuditSummaryStrip');
    if(!strip||typeof strip.replaceChildren!=='function')return;
    strip.hidden=!records.length;
    if(!records.length){strip.replaceChildren();return;}
    const okCount=records.filter(r=>r.outcome==='ok').length;
    const errorCount=records.filter(r=>r.outcome==='error').length;
    const abortedCount=records.filter(r=>r.outcome==='aborted').length;
    const slowCount=records.filter(r=>Number(r.elapsedMs)>=500).length;
    const errChip=make('button',`失败 ${errorCount}`,`audit-summary-chip${errorCount?' is-error':''}`);
    errChip.type='button';
    errChip.title='点击筛选或恢复全部结果';
    errChip.onclick=()=>{settings('outcome').value=activeOptions.outcome==='error'?'':'error';resetPage();};
    strip.replaceChildren(
      make('span',`本页 ${records.length} 条`,'audit-summary-chip'),
      make('span',`成功 ${okCount}`,'audit-summary-chip'),
      errChip,
      make('span',`提前关闭 ${abortedCount}`,`audit-summary-chip${abortedCount?' is-warn':''}`),
      make('span',`慢请求(≥500ms) ${slowCount}`,`audit-summary-chip${slowCount?' is-warn':''}`)
    );
  }
  function updateCapture(updateNote=false) {
    capture.checked=captureEnabled;capture.disabled=captureBusy||!captureAvailable;
    if(updateNote)captureNote.textContent=captureEnabled?`已开启 · 每项最多 ${Math.round(payloadLimit/1024)} KiB`:'已关闭 · 只记录摘要';
  }
  capture.onchange=async()=>{
    const enabled=capture.checked;
    if(enabled&&!await confirmAction({title:'留存请求与响应正文',message:`开启后，新请求的正文和响应（可能含聊天内容）会保存在${hostDevice}的审计文件中。`,detail:'只应在你有权留存这些内容时开启。是否继续？',confirmText:'确认开启'})){updateCapture();return;}
    captureBusy=true;capture.disabled=true;
    try{
      const result=await window.bridge.setApiAuditCapture(enabled);
      if(!result?.ok)throw Error();
      captureEnabled=enabled;
      updateCapture(true);
    }catch{captureNote.textContent='无法保存正文留存设置，请重试。';}
    finally{captureBusy=false;updateCapture();}
  };
  el('btnCloseAuditDetail').onclick=()=>closeDetails();
  panel.addEventListener('keydown',event=>{if(event.key==='Escape'&&!pane.hidden){event.preventDefault();closeDetails();}});
  function copyFilters() {
    const [provider,mode]=settings('provider').value.split(':');
    return {days:Number(settings('days').value),kind:settings('kind').value,route:settings('route').value,
      provider,mode,client:settings('client').value,outcome:settings('outcome').value,minMs:Number(settings('minMs').value),
      hideHealth:!settings('showHealth').checked,requestId:settings('requestId').value.trim().toLowerCase()};
  }
  async function load() {
    const seq=++request;
    next.disabled=previous.disabled=true;
    if (activeOptions.requestId && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(activeOptions.requestId)) {
      closeDetails(false);results.replaceChildren();renderSummaryStrip([]);status.textContent='请输入完整的请求 ID。';el('apiAuditPage').textContent='';return;
    }
    status.textContent='正在读取审计记录…';
    try {
      const data=await window.bridge.apiAudit({...activeOptions,before:cursor});
      if(seq!==request) return;
      if (!routeMap.size) {
        routeMap=new Map((data.routes||[]).map(r=>[r.id,r]));
        settings('route').append(...[...routeMap.values()].map(r=>new Option(titleFor(r.id),r.id)),...Object.entries(changes).map(([id,name])=>new Option(name,id)),new Option('未匹配接口','unknown'));
      }
      captureAvailable=true;payloadLimit=data.payloadLimit||payloadLimit;
      if(!captureBusy){captureEnabled=data.capture===true;updateCapture(true);}
      const records=data.records||[];
      if(selectedId&&!records.some(row=>row.id===selectedId))closeDetails(false);
      const caption = activeOptions.requestId ? '按请求 ID 定位（忽略其他筛选）' : `匹配 ${data.total.toLocaleString()} 条`;
      status.textContent = `${caption}${!data.writable ? ' · 写盘失败，退出后可能丢失记录' : data.missed ? ` · 本次运行有 ${data.missed} 条可能遗漏` : ''}`;
      el('apiAuditRetention').textContent=`最多保留 ${data.retentionDays} 天 · ${data.maxRows.toLocaleString()} 条 · ${Math.round(data.maxBytes/1024**2)} MiB`;
      results.replaceChildren();
      renderSummaryStrip(records);
      if(records.length) {
        const head=make('div',undefined,'audit-row-line audit-column-head');
        for (const name of ['事件与接口','调用方 / IP','数据来源','结果','时间 / 耗时','详情']) head.append(make('span',name));
        results.append(head,...records.map(renderRow));
        if(activeOptions.requestId)void showDetails(records[0]);
        else markSelected();
      } else results.append(make('p',activeOptions.requestId?'没有找到这条记录。可以稍后刷新，或确认它尚未超出保留范围。':'没有符合条件的审计记录。','audit-empty'));
      loadedNext=data.next;next.disabled=!loadedNext;previous.disabled=!back.length;
      el('apiAuditPage').textContent=records.length ? `第 ${back.length+1} 页` : '';
    } catch { if(seq===request) {status.textContent='暂时无法读取审计记录，请刷新重试。';previous.disabled=!back.length;} }
  }
  function resetPage(options=copyFilters()) {
    cursor=null;back=[];loadedNext=null;activeOptions=options;
    const count=[options.kind,options.provider,options.minMs,options.requestId].filter(Boolean).length;
    const moreCount=el('apiAuditMoreCount');moreCount.hidden=!count;moreCount.textContent=count?`(${count})`:'';
    void load();
  }
  function selectAudit(on) {
    if(!on)closeDetails(false);
    panel.hidden=!on; el('runtimeLogPanel').hidden=on; el('logStatus').hidden=on;
    el('btnApiAuditTab').setAttribute('aria-pressed',String(on));el('btnRuntimeLogTab').setAttribute('aria-pressed',String(!on));
  }
  el('btnRuntimeLogTab').onclick=()=>selectAudit(false);
  el('btnApiAuditTab').onclick=()=>{selectAudit(true);resetPage();};
  el('btnRefreshApiAudit').onclick=()=>resetPage(activeOptions);
  form.onsubmit=event=>{event.preventDefault();resetPage();};
  form.onreset=()=>queueMicrotask(resetPage);
  settings('showHealth').onchange=()=>resetPage({...activeOptions,hideHealth:!settings('showHealth').checked});
  previous.onclick=()=>{if(back.length){cursor=back.pop();void load();}};
  next.onclick=()=>{if(loadedNext){back.push(cursor);cursor=loadedNext;void load();}};
  window.showApiAudit = (requestId) => {selectAudit(true);settings('requestId').value=requestId;form.querySelector('.audit-filter-more').open=true;activeOptions=copyFilters();switchPage('logs');el('btnApiAuditTab').focus({preventScroll:true});};
  window.refreshAuditIfVisible = () => {if(!panel.hidden)resetPage(activeOptions);};
}
