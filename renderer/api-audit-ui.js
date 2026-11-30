'use strict';

function bindApiAudit() {
  if (!window.bridge.apiAudit) return;
  const el = id => document.getElementById(id);
  const form = el('apiAuditFilters'), panel = el('apiAuditPanel'), results = el('apiAuditResults');
  const status = el('apiAuditStatus'), next = el('btnApiAuditNext'), previous = el('btnApiAuditPrevious');
  const settings = name => form.elements.namedItem(name);
  const changes = { 'share-enabled':'开放 API 权限', 'share-disabled':'撤销 API 权限', 'token-rotated':'重新生成 Token', 'listener-changed':'更改监听设置' };
  const clients = { debugger:'内置调试器', agent:'Agent', cli:'CLI', app:'应用或脚本', unknown:'未知' };
  const labels = { codex:'Codex', 'claude-code':'Claude Code', openclaw:'OpenClaw', cli:'CLI', script:'脚本', curl:'curl', wget:'Wget', httpie:'HTTPie', postman:'Postman', insomnia:'Insomnia', browser:'浏览器', 'http-library':'HTTP 客户端库' };
  const confidence = { verified:'应用确认', declared:'客户端自报', inferred:'按客户端标识推测', unknown:'无法确认' };
  const outcomes = { ok:'成功', error:'失败', aborted:'提前关闭' };
  const requestLabels = { limit:'条数限制', offset:'分页偏移', hasKeyword:'使用关键词', format:'导出格式', from:'开始时间', until:'结束时间（不含）', maxPages:'页数上限', direction:'消息方向', messageTypes:'消息类型', before:'前文条数', after:'后文条数', chats:'会话范围上限' };
  const resultLabels = { returned:'返回条数', scanned:'扫描条数', hasMore:'还有下一页', pages:'处理页数', format:'导出格式', bytes:'响应大小', errorCode:'业务错误码' };
  const catalog = new Map((window.bridge.apiCatalog || []).map(x=>[x.id,x]));
  let routeMap = new Map(), request = 0, cursor = null, back = [], loadedNext = null, activeOptions = {};
  const make=(tag,text,cls)=>{const n=document.createElement(tag); if(text!==undefined)n.textContent=text; if(cls)n.className=cls;return n;};
  const localTime=(ms)=> new Date(ms).toLocaleString('zh-CN',{hour12:false});
  const format=(value,key) => key==='from'||key==='until' ? (value===0?'不限（0）':`${localTime(value*1000)} (${value})`) : key==='bytes' ? `${Number(value).toLocaleString()} B` : typeof value==='boolean' ? (value?'是':'否') : Array.isArray(value)?value.join('、'):String(value);
  const titleFor = (id) => changes[id] || catalog.get(id)?.title || routeMap.get(id)?.path || '未知接口';
  const rowSource = info => info?.provider==='wechat' ? '微信' : info?.provider==='whatsapp' ? `WhatsApp ${info.mode==='desktop'?'Desktop':'Web'}` : '—';
  function definitionList(section, entries) {
    const dl=make('dl');
    for (const [key,value] of entries) { if (value==null) continue; dl.append(make('dt',key),make('dd',String(value))); }
    section.append(dl);
  }
  function renderRow(row, expanded) {
    const detail=make('details',undefined,'audit-row'); detail.open=expanded;
    const displayClient=labels[row.client?.label] || labels[row.client?.family] || clients[row.client?.kind] || '未知';
    const outcome=outcomes[row.outcome] || '未知';
    const summary=make('summary',undefined,'audit-row-line');
    summary.append(make('time',localTime(row.at)),make('strong',titleFor(row.route)),make('span',rowSource(row.source)),make('span',displayClient));
    const badge=make('span',row.status ? `${row.status} · ${outcome}` : outcome,'audit-outcome'); badge.dataset.outcome=row.outcome;
    summary.append(badge,make('span',row.elapsedMs!=null ? `${row.elapsedMs.toLocaleString()} ms` : '—','audit-duration'));
    const body=make('div',undefined,'audit-detail');
    const origin=make('section');origin.append(make('h4',row.type==='event'?'变更详情':'调用详情'));
    definitionList(origin,[['时间',localTime(row.at)],['请求 ID',row.type==='request'?row.id:undefined],['接口',routeMap.has(row.route)?`${row.method} ${routeMap.get(row.route).path}`:row.method],['对端 IP',row.ip],['客户端',displayClient],['身份可信度',confidence[row.client?.confidence]],['会话引用（匿名）',row.conversationRef],['监听设置',row.listener]]);
    body.append(origin);
    for(const [heading,fields,names] of [['请求参数摘要',row.params,requestLabels],['返回摘要',row.result,resultLabels]]){
      const entries=Object.entries(fields||{}).filter(([k])=>Object.hasOwn(names,k));
      if (row.type!=='request') continue;
      const section=make('section');section.append(make('h4',heading));
      if(entries.length) definitionList(section,entries.map(([k,v])=>[names[k],format(v,k)])); else section.append(make('p','没有可记录的摘要。','hint'));
      body.append(section);
    }
    detail.append(summary,body);return detail;
  }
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
      results.replaceChildren();status.textContent='请输入完整的请求 ID。';el('apiAuditPage').textContent='';return;
    }
    status.textContent='正在读取审计记录…';
    try {
      const data=await window.bridge.apiAudit({...activeOptions,before:cursor});
      if(seq!==request) return;
      if (!routeMap.size) {
        routeMap=new Map((data.routes||[]).map(r=>[r.id,r]));
        settings('route').append(...[...routeMap.values()].map(r=>new Option(`${r.id.startsWith('v1-')?'V1 · ':''}${catalog.get(r.id)?.title || r.path}`,r.id)),...Object.entries(changes).map(([id,name])=>new Option(name,id)),new Option('未知接口','unknown'));
      }
      const records=data.records||[];
      const caption = activeOptions.requestId ? '按请求 ID 定位（忽略其他筛选）' : `匹配 ${data.total.toLocaleString()} 条`;
      status.textContent = `${caption}${!data.writable ? ' · 写盘失败，退出后可能丢失记录' : data.missed ? ` · 本次运行有 ${data.missed} 条可能遗漏` : ''}`;
      el('apiAuditRetention').textContent=`最多保留 ${data.retentionDays} 天 · ${data.maxRows.toLocaleString()} 条 · ${Math.round(data.maxBytes/1024**2)} MiB`;
      results.replaceChildren();
      if(records.length) {
        const head=make('div',undefined,'audit-row-line audit-column-head');
        for (const name of ['发生时间','操作','数据来源','调用方','结果','耗时']) head.append(make('span',name));
        results.append(head,...records.map(row=>renderRow(row,!!activeOptions.requestId)));
      } else results.append(make('p',activeOptions.requestId?'没有找到这条记录。可以稍后刷新，或确认它尚未超出保留范围。':'没有符合条件的审计记录。','audit-empty'));
      loadedNext=data.next;next.disabled=!loadedNext;previous.disabled=!back.length;
      el('apiAuditPage').textContent=records.length ? `第 ${back.length+1} 页` : '';
    } catch { if(seq===request) {status.textContent='暂时无法读取审计记录，请刷新重试。';previous.disabled=!back.length;} }
  }
  function resetPage() {cursor=null;back=[];loadedNext=null;activeOptions=copyFilters();void load();}
  function selectAudit(on) {
    panel.hidden=!on; el('runtimeLogPanel').hidden=on; el('logStatus').hidden=on;
    el('btnApiAuditTab').setAttribute('aria-pressed',String(on));el('btnRuntimeLogTab').setAttribute('aria-pressed',String(!on));
  }
  el('btnRuntimeLogTab').onclick=()=>selectAudit(false);
  el('btnApiAuditTab').onclick=()=>{selectAudit(true);resetPage();};
  el('btnRefreshApiAudit').onclick=resetPage;
  form.onsubmit=event=>{event.preventDefault();resetPage();};
  form.onreset=()=>queueMicrotask(resetPage);
  previous.onclick=()=>{if(back.length){cursor=back.pop();void load();}};
  next.onclick=()=>{if(loadedNext){back.push(cursor);cursor=loadedNext;void load();}};
  window.showApiAudit = (requestId) => {selectAudit(true);settings('requestId').value=requestId;switchPage('logs');el('btnApiAuditTab').focus({preventScroll:true});};
  window.refreshAuditIfVisible = () => {if(!panel.hidden)resetPage();};
}
