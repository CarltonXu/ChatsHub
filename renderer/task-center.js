'use strict';

const taskPageSize = 20;
const exportActiveStates = new Set(['choosing','running','canceling']);
const summaryActiveStates = new Set(['reading','prepared','confirming','running']);
const exportStates = {choosing:'等待保存位置',running:'进行中',canceling:'正在取消',interrupted:'已中断',done:'已完成',failed:'失败',canceled:'已取消'};
const exportPhases = {prepare:'准备导出',reading:'读取消息',parsing:'解析消息',media:'处理附件',writing:'写入档案',compressing:'压缩 ZIP',completed:'已完成'};
const backupStates={waiting:'等待条件',running:'进行中',done:'已发布',partial:'部分完成',failed:'失败',interrupted:'已中断',canceled:'已停止'};
const backupStages={checking:'检查档案',reading:'读取增量',media:'补齐附件',publishing:'发布离线网页'};
const taskIsActive = (type, row) => type==='backup'?['running','waiting'].includes(row.status):(type === 'export' ? exportActiveStates : summaryActiveStates).has(row.status);
const taskTime = row => new Date(row.updatedAt || row.finishedAt || row.startedAt || row.createdAt || 0).getTime() || 0;
const taskTitle = row => row.title || row.chat?.name || '会话';
const taskGroup = (type, row) => taskIsActive(type,row) ? 'active' : row.status === 'done' ? 'done' : ['failed','interrupted','partial'].includes(row.status) ? 'problem' : 'other';
function taskListTime(time,now) {
  if(!time)return '—';
  const date=new Date(time), pad=value=>String(value).padStart(2,'0');
  const year=date.getFullYear(), sameYear=year===now.getFullYear();
  if(sameYear&&date.getMonth()===now.getMonth()&&date.getDate()===now.getDate())return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const monthDay=`${pad(date.getMonth()+1)}/${pad(date.getDate())}`;
  return sameYear?monthDay:`${year}/${monthDay}`;
}
function archiveProgress(done,total){
  if(!Number.isFinite(total)||total<=0||!Number.isFinite(done)||done<0||done>total)return null;
  return {done,total,percent:Math.floor(done/total*100)};
}

function taskCutoffMs(timeRange, nowMs = new Date().getTime()) {
  if (!timeRange || timeRange === 'all') return 0;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  if (timeRange === 'today') return d.getTime();
  if (timeRange === '7d') { d.setDate(d.getDate() - 6); return d.getTime(); }
  if (timeRange === '30d') { d.setDate(d.getDate() - 29); return d.getTime(); }
  return 0;
}

function taskMatchesSubtype(type, row, subtype) {
  if (!subtype || subtype === 'all') return true;
  if (type === 'summary') {
    const kind = row.taskKind || 'chat_summary';
    return kind === subtype;
  }
  if (type === 'export') {
    if (subtype === 'workbench') return row.provider === 'workbench';
    if (subtype === 'chat_export') return row.provider !== 'workbench';
    if (subtype === 'zip') return !!row.zip;
    return String(row.format || '').toLowerCase() === subtype;
  }
  if (type === 'backup') {
    if (subtype === 'missing_media') return (row.children || []).some((c) => c.missing || c.attachmentFailed);
    if (subtype === 'published') return !!(row.published || row.status === 'done');
  }
  return true;
}

function filterAndSortTasks(rows, type, filter, query, extra = {}) {
  const needle = String(query || '').trim().toLocaleLowerCase();
  const cutoff = taskCutoffMs(extra.timeRange, extra.nowMs);
  const providerFilter = extra.provider && extra.provider !== 'all' ? extra.provider : '';
  const subtype = extra.subtype && extra.subtype !== 'all' ? extra.subtype : '';
  const preFiltered = rows.filter((row) => {
    if (cutoff && taskTime(row) < cutoff) return false;
    if (providerFilter) {
      const p = row.provider === 'workbench' ? 'workbench' : row.provider === 'wechat' ? 'wechat' : 'whatsapp';
      if (p !== providerFilter) return false;
    }
    if (subtype && !taskMatchesSubtype(type, row, subtype)) return false;
    if (needle) {
      const hay = [taskTitle(row), row.chat?.name, row.model, row.format, row.filterSummary].filter(Boolean).join(' ').toLocaleLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
  const counts = { all: preFiltered.length, active: 0, done: 0, problem: 0, other: 0 };
  for (const row of preFiltered) counts[taskGroup(type, row)]++;
  const filtered = preFiltered
    .filter((row) => filter === 'all' || taskGroup(type, row) === filter)
    .sort((a, b) => Number(taskIsActive(type, b)) - Number(taskIsActive(type, a)) || taskTime(b) - taskTime(a));
  return { counts, total: filtered.length, filtered };
}

function selectTaskPage(rows, type, filter, query, page, extra = {}) {
  const pageSize = Number.isInteger(extra.pageSize) && extra.pageSize > 0 ? extra.pageSize : taskPageSize;
  const { counts, total, filtered } = filterAndSortTasks(rows, type, filter, query, extra);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const index = Math.max(0, Math.min(page, pages - 1));
  return { counts, total, pages, index, pageSize, rows: filtered.slice(index * pageSize, (index + 1) * pageSize), filtered };
}

function bindTaskCount(bridge,badge){
  if(!bridge.taskCount||!bridge.onTaskCountChanged)return;
  let receivedEvent=false;
  const paint=count=>{
    if(!Number.isSafeInteger(count)||count<0)return;
    badge.hidden=count===0;badge.textContent=String(count);
    badge.closest?.('button')?.setAttribute('aria-label',count?`任务，${count} 项正在运行`:'任务');
  };
  bridge.onTaskCountChanged(count=>{receivedEvent=true;paint(count);});
  bridge.taskCount().then(count=>{if(!receivedEvent)paint(count);}).catch(()=>{});
}

function bindTaskCenter() {
  const center=$('taskCenter'), list=$('taskList'), detail=$('taskDetail'), actions=$('taskDetailActions');
  const navigation=document.querySelectorAll('[data-task-type]'), filters=document.querySelectorAll('[data-task-filter]');
  const fresh=()=>({rows:[],page:0,pageSize:20,filter:'all',query:'',timeRange:'all',provider:'all',subtype:'all',selected:null,seq:0,loaded:false,error:false});
  const views={export:fresh(),summary:fresh(),backup:fresh()};
  const subtypeOptions = {
    summary: [['all', '全部总结'], ['chat_summary', '会话摘要'], ['chat_translation', '中英互译'], ['daily_briefing', '每日简报']],
    export: [['all', '全部导出'], ['chat_export', '会话导出'], ['workbench', '工作台台账'], ['zip', 'ZIP 归档包'], ['html', 'HTML'], ['md', 'Markdown']],
    backup: [['all', '全部归档'], ['published', '已发布档案'], ['missing_media', '含缺失附件']],
  };
  const syncSubtypeSelect = () => {
    const sel = $('taskSubtypeFilter');
    if (!sel) return;
    const opts = subtypeOptions[type] || [['all', '全部类型']];
    if (typeof Option === 'function') sel.replaceChildren(...opts.map(([val, label]) => new Option(label, val)));
    else sel.replaceChildren(...opts.map(([val, label]) => { const o = node('option', null, label); o.value = val; return o; }));
    sel.value = views[type].subtype;
  };
  const syncExtraFilters = () => {
    const view = views[type];
    if ($('taskTimeFilter')) $('taskTimeFilter').value = view.timeRange;
    if ($('taskProviderFilter')) $('taskProviderFilter').value = view.provider;
    if ($('taskPageSize')) $('taskPageSize').value = String(view.pageSize);
    syncSubtypeSelect();
    if ($('btnResetTaskFilters')) {
      $('btnResetTaskFilters').hidden = view.timeRange === 'all' && view.provider === 'all' && view.subtype === 'all' && !view.query && view.filter === 'all';
    }
  };
  const narrow=window.matchMedia('(max-width: 760px)');
  let type='export', preview=null, detailKey='', queuedExportRefresh=false;
  const pending=new Set();
  bindTaskCount(window.bridge,$('exportTaskBadge'));
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;};
  const source=row=>row.provider==='workbench'?'智能工作台':row.provider==='wechat'?'微信':type==='backup'?'WhatsApp Desktop':'WhatsApp';
  const briefingSourceLabel=(src)=>({manual:'手动生成',bot:'微信机器人',schedule:'定时生成'})[src]||'每日简报';
  const safeDuration=(ms)=>typeof formatArchiveDuration==='function'?formatArchiveDuration(ms):`${Math.max(0,Math.round(Number(ms||0)/1000))} 秒`;
  const safeBytes=(bytes)=>typeof formatArchiveBytes==='function'?formatArchiveBytes(bytes):`${bytes} B`;
  const state=(kind,row)=>(kind==='export'?exportStates:kind==='backup'?backupStates:summaryStatus)[row.status]||'状态未知';
  const count=n=>Number(n).toLocaleString('zh-CN');
  const stage=(kind,row)=>kind==='backup' ? backupStages[row.phase]||state(kind,row) : kind==='export' ? exportPhases[row.phase]||exportPhases[row.stage]||state(kind,row)
    : row.progress?.stage==='translate' ? `已译 ${count(row.progress.count||0)} / ${count(row.progress.total||0)} 条`
    : row.progress?.stage==='summarize' ? `第 ${row.progress.count+1} / ${row.progress.total} 批` : row.progress?.stage==='read' ? `已读取 ${count(row.progress.count)} 条` : state(kind,row);
  const pct=row=>Number.isFinite(row.phasePercent)?Math.max(0,Math.min(100,row.phasePercent)):null;
  const range=(r)=>!r?'未记录':r.all||(!r.from&&!r.until)?'全部可读记录':`${r.from?fmtTime(r.from*1000):'不限起点'} – ${r.until?fmtTime((r.until-1)*1000):'不限终点'}`;
  function button(text,fn,cls='quiet') { const b=node('button',text,cls);b.type='button';b.onclick=fn;return b; }
  const chip=(kind,row)=>{const badge=node('span',state(kind,row),'task-status');badge.dataset.state=taskGroup(kind,row);return badge;};
  function fieldList(rows) {
    const fields=node('dl',null,'task-detail-fields');
    for(const [label,text,clock] of rows){const value=node('dd',text??'—');if(clock!=null)value.dataset.exportClock=String(clock);fields.append(node('dt',label),value);}
    return fields;
  }
  function archiveMeter(label,data){
    const track=node('div',null,'archive-meter');
    track.setAttribute('role','progressbar');track.setAttribute('aria-label',label);
    if(data){
      track.setAttribute('aria-valuenow',String(data.percent));
      track.setAttribute('aria-valuetext',`${count(data.done)} / ${count(data.total)}，${data.percent}%`);
      const fill=node('span');fill.style.inlineSize=`${data.percent}%`;track.append(fill);
    }else{
      track.classList.add('is-indeterminate');
      track.setAttribute('aria-valuetext','总量未知');
      track.append(node('span'));
    }
    return track;
  }
  async function original(row) {
    const target=await window.bridge.summaryTaskTarget(row.id);
    if(!target?.ok)throw new Error(target?.error||'请连接原账号后再查看摘要。');
    const scope=target.provider==='wechat'?wechatSummaryScope?.(target.chat,target.readyAt):whatsAppSummaryScope(target.chat,target.readyAt);
    if(!scope?.valid())throw new Error('请连接原账号后再查看摘要。');
    scope.returnToChat();openSummaryPage(scope,row.id);
  }
  function action(kind,row,label,fn,{primary=false,refresh=false,disabled=false}={}) {
    const key=`${kind}:${row.id}`;
    const b=button(label,async()=>{
      if(pending.has(key))return;pending.add(key);renderDetail(row);
      try{const result=await fn();if(result?.ok===false&&!result.canceled)throw new Error(result.error||'操作未完成，请重试。');}
      catch(e){notifyApp(e.message||'操作未完成，请重试。','error');}
      finally{pending.delete(key);if(refresh)await load(kind,true);else if(type===kind&&views[kind].selected===row.id)render();}
    },primary?'primary':'quiet');
    b.disabled=disabled||pending.has(key);return b;
  }
  function dropPreview(){preview=null;}
  function getPreview(row) {
    if(preview?.id===row.id && preview.updated===row.updatedAt) return preview;
    const request=preview={id:row.id,updated:row.updatedAt,provider:row.provider};
    void (async()=>{
      try {
        const target=await window.bridge.summaryTaskTarget(row.id);
        if(preview!==request)return;
        if(!target?.ok)throw new Error(target?.error||'请连接原账号后再预览。');
        const reply=await window.bridge.summaryHistory({provider:target.provider,chatId:target.chat.id,readyAt:target.readyAt});
        if(preview!==request)return;
        if(!reply?.ok)throw new Error(reply?.error||'暂时无法读取摘要。');
        request.result=reply.records?.find(item=>item.id===row.id)?.result;
        if(!request.result)request.error='没有可预览的摘要结果。';
      } catch(e){request.error=e.message||'暂时无法读取摘要。';}
      if(preview===request)render();
    })();
    return request;
  }
  const headingIcons = {
    stats: 'M4 19h16M7 15v-4m5 4V7m5 8v-6',
    info: 'M6 3h9l4 4v14H6zM15 3v4h4M9 12h6M9 16h4',
    schedule: 'M8 3v3m8-3v3M4 9h16M5 6h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z',
    chats: 'M4 7h16M4 12h16M4 17h10',
    preview: 'M12 3l1.6 3.9L17.5 8.5l-3.9 1.6L12 14l-1.6-3.9L6.5 8.5l3.9-1.6zM5 18h14',
  };
  function headingIcon(key) {
    const d = headingIcons[key];
    if (!d || typeof document.createElementNS !== 'function') return null;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'task-heading-icon');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  }
  function taskCard(heading, cls = '', iconKey = '') {
    const card = node('section', null, cls ? `task-card ${cls}` : 'task-card');
    if (heading) {
      const svg = headingIcon(iconKey);
      const h4 = node('h4', svg ? null : heading);
      if (svg) h4.append(svg, node('span', heading));
      card.append(h4);
    }
    return card;
  }
  function emptyDetailCard() {
    const card = node('div', null, 'task-empty-card');
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', '5'); r.setAttribute('y', '4'); r.setAttribute('width', '14'); r.setAttribute('height', '16'); r.setAttribute('rx', '2');
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M9 9h6M9 13h6M9 17h4');
      svg.append(r, p);
      card.append(svg);
    }
    const labelMap = {
      export: ['选择一条导出任务查看详情', '在会话顶栏导出或智能工作台导出台账后，进度、条件与输出位置会显示在这里。'],
      backup: ['选择一条归档任务查看详情', '可在「设置 → 自动归档」创建定时计划并查看离线档案进度。'],
      summary: ['选择一条总结、互译或简报查看详情', '在会话阅读页执行「中英互译」「AI 摘要」，或在工作台生成「每日简报」后，记录与结果会保留在这里。'],
    };
    const [headline, desc] = labelMap[type] || labelMap.export;
    card.append(node('strong', headline), node('p', desc, 'hint'));
    if (type === 'backup' && typeof switchPage === 'function') {
      card.append(button('前往设置自动归档', () => {
        switchPage('settings');
        document.querySelector?.('[data-setting="backup"]')?.click?.();
      }, 'quiet'));
    }
    return card;
  }
  function metricGrid(entries) {
    const grid = node('div', null, 'archive-metrics');
    for (const [title, value, meta, clock] of entries) {
      const metric = node('div', null, 'archive-metric'), number = node('strong', value ?? '—');
      if (clock != null) number.dataset.exportClock = String(clock);
      metric.append(node('span', title, 'hint'), number);
      if (meta) metric.append(node('small', meta, 'hint'));
      grid.append(metric);
    }
    return grid;
  }
  function renderDetail(row) {
    const key=row?`${type}:${row.id}`:'';
    const priorKey=detailKey, y=priorKey===key?detail.scrollTop:0;
    const focusedAction=priorKey===key&&actions.contains(document.activeElement)?document.activeElement.textContent:null;
    const scopeWasOpen=priorKey===key?detail.querySelector('.backup-task-scope')?.open:undefined;
    detailKey=key;detail.replaceChildren();actions.replaceChildren();actions.hidden=true;
    if(!row){ detail.append(emptyDetailCard());return; }
    const hero=taskCard(null,'task-hero-card');
    const head=node('header',null,'task-detail-header');head.append(node('h3',taskTitle(row)),chip(type,row));hero.append(head);
    const plainFormat=row.format?.toUpperCase()||'档案';
    const format=type==='backup'?'本地自动归档':type==='export'?(row.provider==='workbench'?(row.clipboardOnly?`${plainFormat} · 剪贴板`:`${plainFormat} 台账`):`${plainFormat}${row.zip?' + ZIP':''}`):(row.taskKind==='daily_briefing'?`每日简报 · ${briefingSourceLabel(row.triggerSource)}`:row.taskKind==='chat_translation'?`中英互译 · ${row.scopeLabel||'会话消息'} · ${row.model||'AI 模型'}`:row.model||'会话摘要');
    hero.append(node('p',`${source(row)} · ${format}`,'task-detail-meta hint'));
    if(type!=='backup'&&taskIsActive(type,row)&&row.status!=='waiting'){
      const block=node('section',null,'task-detail-progress');
      const percent=type==='export'&&!row.indeterminate?pct(row):null;
      const pHead=node('div',null,'task-progress-head');
      pHead.append(node('strong',`当前阶段：${stage(type,row)}`));
      if(percent!=null)pHead.append(node('span',`${percent}%`,'task-progress-percent'));
      block.append(pHead);
      if(type==='export'&&row.status!=='choosing'){
        block.append(archiveMeter('当前阶段进度',percent!=null?{done:percent,total:100,percent}:null));
        const progress=[row.total?`已处理 ${count(row.done||0)} / ${count(row.total)}${row.phase==='media'?' 个附件':''}`:''].filter(Boolean).join(' · ');
        if(progress)block.append(node('p',progress,'hint'));
      }
      hero.append(block);
    }
    if(row.error||(type!=='backup'&&row.warning))hero.append(node('p',row.error||row.warning,row.error?'task-detail-error err-text':'hint'));
    if(type==='export'){
      if(row.detail&&row.detail!==row.error)hero.append(node('p',row.detail,'hint task-detail-note'));
      detail.append(hero);
      const live=taskIsActive(type,row);
      if(row.provider==='workbench'){
        const kpis=[
          [row.taskKind==='briefing_markdown'?'简报内容':'导出条数',row.taskKind==='briefing_markdown'?'1 份完整简报':`${count(row.count||0)} 条`],
          ['输出方式',row.clipboardOnly?'系统剪贴板':'本地文件'],
        ];
        if(row.outputBytes!=null)kpis.push(['文件大小',safeBytes(row.outputBytes)]);
        if(row.durationMs!=null)kpis.push(['任务耗时',safeDuration(row.durationMs)]);
        const metricCard=taskCard('导出统计','','stats');metricCard.append(metricGrid(kpis));detail.append(metricCard);
        const infoCard=taskCard('导出信息','','info');
        infoCard.append(fieldList([
          ['筛选范围',row.filterSummary||'默认筛选'],
          ...(row.taskKind==='workbench_ledger'?[['聊天溯源',row.includeEvidence!==false?'包含原始聊天溯源':'仅导出事项摘要']]:[]),
          ['导出时间',row.startedAt?fmtTime(row.startedAt):null],
          ['保存位置',row.clipboardOnly?'已复制到系统剪贴板':row.destination],
        ]));
        detail.append(infoCard);
        if(row.status==='done'&&row.destination){
          actions.append(
            action(type,row,'打开文件',()=>window.bridge.openExportTask(row.id),{primary:true}),
            action(type,row,'在文件夹中显示',()=>window.bridge.showExportTask(row.id)),
          );
        }
        if(row.hasContentCopy){
          actions.append(action(type,row,row.clipboardOnly?'再次复制':'复制内容',async()=>{
            const res=await window.bridge.copyExportTask(row.id);
            if(res?.ok)notifyApp('已复制到剪贴板。');
            return res;
          },{primary:row.clipboardOnly&&row.status==='done'}));
        }
        if(row.canRerun){
          actions.append(action(type,row,'按原条件重导',()=>window.bridge.rerunExportTask(row.id),{primary:row.status==='failed',refresh:true}));
        }
        actions.append(action(type,row,'移除记录',()=>window.bridge.removeExportTask(row.id),{refresh:true}));
      }else{
        const m=exportMetricRows(row);
        const kpis=[];
        if(row.count||row.status==='done')kpis.push(['消息数量',`${count(row.count||0)} 条`]);
        if(row.status==='done')kpis.push(['附件情况',`${count(row.included||0)} 已包含`,`${count(row.missing||0)} 未包含`]);
        for(const [i,entry] of m.entries()){
          const [label,val,clock]=entry;
          if(i===0&&val!=='—')kpis.push([label,val,null,clock]);
          else if(i===2&&val!=='—')kpis.push([label,val,null,clock]);
          else if((i===1||i===3)&&live&&val!=='暂不可估算')kpis.push([label,val,null,clock]);
        }
        if(kpis.length){const metricCard=taskCard('运行统计','','stats');metricCard.append(metricGrid(kpis));detail.append(metricCard);}
        const infoCard=taskCard('导出信息','','info');
        infoCard.append(fieldList([
          ['导出范围',range(row.range)],['开始时间',row.startedAt?fmtTime(row.startedAt):null],
          ['保存位置',row.destination],
        ]));
        detail.append(infoCard);
        if(live)actions.append(action(type,row,row.status==='canceling'?'正在取消':'取消任务',()=>window.bridge.cancelExport(row.id),{refresh:true,disabled:row.status==='canceling'}));
        else {
          if(row.status==='done'&&row.destination)actions.append(action(type,row,'打开文件',()=>window.bridge.openExportTask(row.id),{primary:true}),action(type,row,'在文件夹中显示',()=>window.bridge.showExportTask(row.id)));
          if(row.canRetry&&['failed','interrupted'].includes(row.status))actions.append(action(type,row,'按原设置重试',()=>window.bridge.retryExportTask(row.id),{primary:true,refresh:true}));
          actions.append(action(type,row,'移除记录',()=>window.bridge.removeExportTask(row.id),{refresh:true}));
        }
      }
    } else if(type==='backup'){
      const children=row.children||[];
      const total=key=>children.reduce((n,c)=>n+(c[key]||0),0);
      const current=children.find(c=>c.status==='running');
      const overall=archiveProgress(Math.min(row.completedChats||0,row.totalChats),row.totalChats);
      if(overall||row.status==='running'){
        const progress=node('section',null,'archive-progress');
        const heading=node('div',null,'archive-progress-heading');
        const copy=node('div');
        copy.append(node('h4',row.status==='running'?stage(type,row):'会话处理进度'),
          node('span',overall?`已处理 ${count(overall.done)} / ${count(overall.total)} 个会话`:'会话总量尚未确认','hint'));
        heading.append(copy);
        if(overall)heading.append(node('strong',`${overall.percent}%`,'archive-progress-percent'));
        progress.append(heading,archiveMeter('会话处理进度',overall));
        if(current){
          const scan=archiveProgress(current.read,current.total);
          const scanned=scan?`${count(scan.done)} / ${count(scan.total)} 条 · ${scan.percent}%`:current.total===0&&!current.read?'暂无消息可扫描':`已扫描 ${count(current.read||0)} 条 · 总量待确认`;
          const secondary=node('div',null,'archive-progress-current');
          secondary.append(node('strong',current.name),node('span',scanned,'hint'));
          if(scan||row.phase==='reading'&&current.total!==0)secondary.append(archiveMeter('当前会话消息扫描',scan));
          progress.append(secondary);
        }
        hero.append(progress);
      }
      if(row.detail)hero.append(node('p',row.detail,'hint task-detail-note'));
      if(row.recoveryNote&&row.recoveryNote!==row.detail)hero.append(node('p',row.recoveryNote,'hint task-detail-note'));
      if(row.warning||row.publishError)hero.append(node('p',row.publishError||row.warning,'task-detail-error err-text'));
      detail.append(hero);
      if(row.startedAt){
        const started=Date.parse(row.startedAt), ended=row.finishedAt?Date.parse(row.finishedAt):Date.now();
        const metricCard=taskCard('归档统计','','stats');
        metricCard.append(metricGrid([
          ['已用时间',formatArchiveDuration(ended-started),null,row.status==='running'?started:null],
          ['已扫描消息',`${count(total('read'))} 条`,`新增 ${count(total('added'))} · 更新 ${count(total('updated'))}`],
          ['已保存附件',`${count(total('attachments'))} 项`,`待处理 ${count(total('attachmentQueued'))} · 已核对 ${count(total('attachmentChecked'))} · 未保存 ${count(total('attachmentFailed'))}`],
          ['附件写入量',formatArchiveBytes(total('bytes'))],
        ]));
        detail.append(metricCard);
      }
      if(row.startedAt||row.range){
        const infoCard=taskCard('计划与时间','','schedule');
        if(row.startedAt){
          infoCard.append(fieldList([
            ['开始时间',fmtTime(row.startedAt)],
            ...(row.publishedAt?[['最近可浏览版本',fmtTime(row.publishedAt)]]:[]),
          ]));
        }
        if(row.range){
          const typeNames={text:'文字',image:'图片',video:'视频',audio:'语音',document:'文档',other:'其他（含表情）'};
          const scope=node('details',null,'backup-task-scope');scope.open=scopeWasOpen??row.status!=='running';scope.append(node('summary',`归档范围 · ${row.range.chats.length} 个会话`),fieldList([
            ['计划起点',row.range.from?fmtTime(row.range.from*1000):'全部本机可读历史'],
            ['本轮截止',row.range.until?fmtTime((row.range.until-1)*1000):'—'],
            ['消息类型',row.range.types.map(type=>typeNames[type]||type).join('、')],
            ['附件原件',row.range.media?'保存可读取的原件':'关闭'],
          ]));
          const names=node('ul');for(const chat of row.range.chats)names.append(node('li',chat.name));scope.append(names);infoCard.append(scope);
        }
        detail.append(infoCard);
      }
      const group=taskCard('会话运行明细','backup-children','chats');
      for(const c of children){
        const item=node('section',null,'backup-child');
        const label=({done:'已核对',partial:'覆盖待确认',failed:'失败',waiting:'等待来源',running:'处理中'})[c.status]||c.status;
        item.append(node('strong',c.name),node('p',`${label} · 新增 ${count(c.added||0)} · 更新 ${count(c.updated||0)} · 本轮保存附件 ${count(c.attachments||0)}${c.missing!=null?` · 尚缺 ${count(c.missing)}`:''}`,'hint'));
        if(c.from!=null&&c.until)item.append(node('p',`本轮读取：${c.from?fmtTime(c.from*1000):'最早可读记录'} – ${fmtTime((c.until-1)*1000)}`,'hint'));
        if(c.first||c.last)item.append(node('p',`档案覆盖：${c.first?fmtTime(c.first*1000):'—'} – ${c.last?fmtTime(c.last*1000):'—'} · 共 ${count(c.stored||0)} 条`,'hint'));
        if(c.note)item.append(node('p',c.note,c.status==='failed'?'err-text':'hint'));
        if(c.skipped){
          const skipped=node('details');skipped.append(node('summary',`跳过 ${count(c.skipped)} 条消息 · 查看示例`));
          const samples=node('ul');for(const issue of c.issues||[])samples.append(node('li',`${issue.timestamp?fmtTime(issue.timestamp*1000):'时间未知'} · ${issue.sender} · ${issue.reason}${issue.text?` · ${issue.text}`:''}`));
          skipped.append(samples);item.append(skipped);
        }
        if((c.missing||c.attachmentFailed)&&row.planAvailable!==false)item.append(button('查看缺失附件',()=>window.openBackupIssues?.(row.id,c)));
        group.append(item);
      }
      detail.append(group);
      if(row.planAvailable!==false){if(row.status==='running')actions.append(action(type,row,'停止本轮',()=>window.bridge.backupStop(row.id),{refresh:true}));
        else if(row.canRetry)actions.append(action(type,row,'重试未完成项',()=>window.bridge.backupRetry(row.id),{refresh:true}));
        if(row.canOpen||row.published)actions.append(action(type,row,'打开离线档案',()=>window.bridge.backupOpen({id:row.planId}),{primary:true}));
        actions.append(action(type,row,'在文件夹中打开',()=>window.bridge.backupOpen({id:row.planId,folder:true})));}
    } else if(row.taskKind==='daily_briefing'){
      detail.append(hero);
      const durationMs=row.stats?.durationMs??(row.finishedAt&&row.createdAt?Math.max(0,row.finishedAt-row.createdAt):null);
      const infoCard=taskCard('简报信息','','info');
      infoCard.append(fieldList([
        ['触发来源',briefingSourceLabel(row.triggerSource)],
        ['使用模型',row.model||'本地规则汇总'],
        ['生成时间',row.createdAt?fmtTime(row.createdAt):null],
        ...(durationMs!=null&&row.status!=='running'?[['任务耗时',safeDuration(durationMs)]]:[]),
      ]));
      detail.append(infoCard);
      if(row.status==='done'){
        const block=taskCard('简报正文','task-summary-preview','preview');
        const pre=node('pre',row.digestMarkdown||'暂无简报正文','task-briefing-preview');
        block.append(pre);
        detail.append(block);
        if(row.digestMarkdown){
          actions.append(
            action(type,row,'复制 Markdown',async()=>{
              const res=await window.bridge.copyBriefingVersion(row.id);
              if(res?.ok)notifyApp('已复制简报全文到剪贴板。');
              return res;
            },{primary:true}),
            action(type,row,'导出为 .md 文件',async()=>{
              const res=await window.bridge.saveBriefingVersionFile(row.id);
              if(res?.ok){notifyApp('已保存并记入导出记录。');void load('export',true);}
              return res;
            }),
          );
        }
      }
      if(row.status!=='running'){
        actions.append(action(type,row,'移除记录',()=>window.bridge.removeSummaryTask(row.id),{refresh:true}));
      }
    } else if(row.taskKind==='chat_translation'){
      detail.append(hero);
      const durationMs=row.stats?.durationMs??(row.finishedAt&&row.createdAt?Math.max(0,row.finishedAt-row.createdAt):null);
      const items=Array.isArray(row.items)?row.items:[];
      const metricCard=taskCard('互译统计','','stats');
      const kpis=[
        ['已译条数',`${count(row.stats?.translated??items.length)} 条`,`中→英 ${count(row.stats?.zhToEn||0)} · En→中 ${count(row.stats?.enToZh||0)}`],
        ['纳入范围',`${count(row.stats?.translatable??items.length)} 条文本`,row.stats?.skipped?`跳过 ${count(row.stats.skipped)} 条非文本`:'全部含可译文本'],
      ];
      if(durationMs!=null&&row.status!=='running')kpis.push(['任务耗时',safeDuration(durationMs)]);
      metricCard.append(metricGrid(kpis));
      detail.append(metricCard);

      const infoCard=taskCard('互译信息','','info');
      infoCard.append(fieldList([
        ['所在会话',row.chat?.name||'会话'],
        ['触发范围',row.scopeLabel||'会话消息'],
        ['使用模型',row.model||'AI 模型'],
        ['开始时间',row.createdAt?fmtTime(row.createdAt):null],
      ]));
      detail.append(infoCard);

      const block=taskCard('译文对照预览','task-summary-preview','preview');
      if(!items.length){
        block.append(node('p',row.status==='running'?'正在调用模型进行分批中英互译，请稍候…':(row.error||'暂无可展示的译文内容。'),'hint'));
      }else{
        const listEl=node('div',null,'task-translation-list');
        for(const item of items){
          const pair=node('article',null,'task-translation-item');
          const topLine=node('div',null,'task-translation-item-head');
          const tag=node('span',item.direction==='zh-to-en'?'中→英':'En→中','task-translation-dir');
          const who=node('strong',item.sender||'成员');
          const timeText=item.timestamp?fmtTime(item.timestamp*1000):'';
          topLine.append(tag,who);
          if(timeText)topLine.append(node('span',timeText,'hint'));
          pair.append(
            topLine,
            node('p',item.sourceText||'','task-translation-source'),
            node('p',item.translatedText||'','task-translation-target'),
          );
          listEl.append(pair);
        }
        block.append(listEl);
      }
      detail.append(block);

      if(row.status==='running'){
        actions.append(action(type,row,'停止互译',()=>window.bridge.cancelTranslation?.(row.id),{refresh:true}));
      }else{
        if(items.length){
          actions.append(
            action(type,row,'复制全部译文',async()=>{
              const res=await window.bridge.copyTranslationTask?.({id:row.id,bilingual:false});
              if(res?.ok)notifyApp('已复制全部译文到剪贴板。');
              return res;
            },{primary:true}),
            action(type,row,'复制中英对照',async()=>{
              const res=await window.bridge.copyTranslationTask?.({id:row.id,bilingual:true});
              if(res?.ok)notifyApp('已复制中英对照记录到剪贴板。');
              return res;
            }),
          );
        }
        actions.append(action(type,row,'移除记录',()=>window.bridge.removeSummaryTask(row.id),{refresh:true}));
      }
    } else {
      detail.append(hero);
      const duration=taskIsActive(type,row)||!row.createdAt||!row.updatedAt?null:safeDuration(taskTime(row)-new Date(row.createdAt).getTime());
      const infoCard=taskCard('摘要信息','','info');
      infoCard.append(fieldList([['摘要范围',range(row.range)],['使用模型',row.model],['更新时间',row.updatedAt?fmtTime(row.updatedAt):null],...(duration?[['任务耗时',duration]]:[])]));
      detail.append(infoCard);
      if(row.status==='done'){
        const data=getPreview(row), block=taskCard('摘要预览','task-summary-preview','preview');
        if(!data.result){block.append(node('p',data.error||'正在读取摘要…','hint'));if(data.error)block.append(button('重试预览',()=>{dropPreview();render();}));}
        else for(const [label,items] of [['结论',data.result.conclusions],['待办',data.result.todos]]){
          block.append(node('strong',label));if(!items?.length){block.append(node('p','无','hint'));continue;}
          const ul=node('ul');for(const item of items)ul.append(node('li',item.text));block.append(ul);
        }
        detail.append(block);
      }
      actions.append(action(type,row,row.status==='done'?'在原会话查看完整摘要':'打开会话摘要',()=>original(row),{primary:true}));
    }
    actions.hidden=!actions.children.length;detail.scrollTop=y;
    if(focusedAction)[...actions.children].find(b=>b.textContent===focusedAction&&!b.disabled)?.focus({preventScroll:true});
  }
  function render() {
    const view=views[type];
    const result=selectTaskPage(view.rows,type,view.filter,view.query,view.page,{
      timeRange:view.timeRange,provider:view.provider,subtype:view.subtype,pageSize:view.pageSize,
    });
    view.page=result.index;
    const rows=result.rows;
    const row=rows.find(r=>r.id===view.selected)||result.filtered.find(r=>r.id===view.selected)||rows[0];
    if((row?.id??null)!==view.selected){view.selected=row?.id??null;if(type==='summary')dropPreview();}
    center.dataset.taskType=type;
    if(!row)center.classList.remove('is-showing-detail');
    syncExtraFilters();
    for(const b of navigation)b.setAttribute('aria-pressed',String(b.dataset.taskType===type));
    for(const b of filters){b.setAttribute('aria-pressed',String(b.dataset.taskFilter===view.filter));b.querySelector('span').textContent=count(result.counts[b.dataset.taskFilter]);}
    const clear=$('btnClearExportTasks');
    clear.hidden=!['export','summary'].includes(type);
    clear.disabled=!views[type].rows.some(r=>!taskIsActive(type,r))||pending.has('clear');
    $('taskPage').textContent=`共 ${count(result.total)} 条`;
    const pager=$('taskPager');
    if(pager){
      pager.hidden=result.total===0;
      const startNum=result.total?result.index*result.pageSize+1:0;
      const endNum=Math.min(result.total,(result.index+1)*result.pageSize);
      if($('taskPageRange'))$('taskPageRange').textContent=`第 ${result.index+1} / ${result.pages} 页 · ${startNum}–${endNum}`;
      if($('taskPrev'))$('taskPrev').disabled=result.index<=0;
      if($('taskNext'))$('taskNext').disabled=result.index>=result.pages-1;
    }
    $('taskListNotice').textContent=view.error?'读取失败，可刷新重试。':type==='summary'?'会话摘要随连接账号显示；中英互译与每日简报跨会话持久保留。':'';
    const y=list.scrollTop, focus=list.contains(document.activeElement)?document.activeElement.dataset.taskId:null;
    const now=new Date();
    const rowKindBadge=(r)=>{
      if(type==='summary')return r.taskKind==='daily_briefing'?'简报':r.taskKind==='chat_translation'?'互译':'摘要';
      if(type==='export')return r.provider==='workbench'?'台账':r.zip?'ZIP':(r.format?.toUpperCase()||'导出');
      return '归档';
    };
    const elements=rows.map(r=>{
      const b=button(null,()=>{
        if(view.selected!==r.id)dropPreview();view.selected=r.id;center.classList.add('is-showing-detail');render();
        if(narrow.matches)detail.focus({preventScroll:true});
      },'task-row');b.dataset.taskId=r.id;b.setAttribute('aria-pressed',String(r.id===view.selected));
      const top=node('span',null,'task-row-line'), sub=node('span',null,'task-row-line task-row-meta');
      const titleWrap=node('span',null,'task-row-title-wrap'), dot=node('span',null,'task-provider-dot');
      dot.dataset.provider=r.provider==='workbench'?'workbench':r.provider==='wechat'?'wechat':'whatsapp';dot.setAttribute('aria-hidden','true');
      const title=node('strong',taskTitle(r));title.title=taskTitle(r);
      titleWrap.append(dot,title);top.append(titleWrap,chip(type,r));
      let desc='';
      const activePercent=type==='export'&&!r.indeterminate?pct(r):type==='backup'&&r.totalChats?archiveProgress(Math.min(r.completedChats||0,r.totalChats),r.totalChats)?.percent??null:null;
      if(taskIsActive(type,r)){
        const phase=stage(type,r);
        desc=[phase===state(type,r)?'':phase,activePercent!=null?`${activePercent}%`:''].filter(Boolean).join(' ');
      }else if(r.status==='done'&&type==='export')desc=r.clipboardOnly?[r.format?.toUpperCase(),'剪贴板'].filter(Boolean).join(' · '):[r.format?.toUpperCase(),r.zip?'ZIP':''].filter(Boolean).join(' + ');
      else if(type==='summary'&&r.taskKind==='daily_briefing')desc=[briefingSourceLabel(r.triggerSource),r.model].filter(Boolean).join(' · ');
      else if(type==='summary'&&r.taskKind==='chat_translation')desc=[r.scopeLabel,r.stats?.translated?`已译 ${count(r.stats.translated)} 条`:'',r.model].filter(Boolean).join(' · ');
      const updated=taskTime(r), stamp=node('time',taskListTime(updated,now));
      if(updated){stamp.dateTime=new Date(updated).toISOString();stamp.title=fmtTime(updated);}
      const kindPill=node('span',rowKindBadge(r),'task-row-kind');
      const metaSummary=node('span',[source(r),desc].filter(Boolean).join(' · '),'task-row-summary');
      sub.append(kindPill,metaSummary,stamp);b.append(top,sub);
      if(taskIsActive(type,r)&&activePercent!=null){
        const bar=node('span',null,'task-row-progress'), fill=node('span');
        fill.style.inlineSize=`${activePercent}%`;bar.append(fill);b.append(bar);
      }
      return b;
    });
    const hasFilter=view.filter!=='all'||view.query||view.timeRange!=='all'||view.provider!=='all'||view.subtype!=='all';
    list.replaceChildren(...(elements.length?elements:[node('p',!view.loaded&&!view.error?'正在读取任务…':view.error&&!view.loaded?'暂时无法读取任务。':hasFilter?'没有符合筛选条件的任务。':'还没有任务记录。','empty-note hint')]));
    list.scrollTop=y;if(focus)elements.find(b=>b.dataset.taskId===focus)?.focus({preventScroll:true});
    renderDetail(row);
  }
  async function load(kind,quiet=false) {
    const view=views[kind], seq=++view.seq;
    const fetch=kind==='export'?'exportTasks':kind==='backup'?'backupTasks':'summaryTasks';
    const reply=await Promise.resolve().then(()=>window.bridge[fetch](quiet)).catch(()=>null);
    if(seq!==view.seq)return;
    view.error=!reply?.ok;
    if(reply?.ok){view.rows=reply.tasks||[];view.loaded=true;}
    else if(kind==='summary'){view.rows=[];view.loaded=false;dropPreview();}

    if(type===kind)render();
  }
  function setSearchExpanded(expanded){
    const cl=$('taskPaneTopRow')?.classList;
    if(!cl)return;
    if(expanded)cl.add('is-search-expanded');else cl.remove('is-search-expanded');
  }
  function resetList(clearSelection=false){list.scrollTop=0;center.classList.remove('is-showing-detail');if(clearSelection){views[type].selected=null;dropPreview();}}
  function select(kind){if(type===kind)return;type=kind;dropPreview();const q=views[type].query;$('taskSearch').value=q;setSearchExpanded(Boolean(q)||document.activeElement===$('taskSearch'));resetList();render();void load(type);}
  for(const b of navigation)b.onclick=()=>select(b.dataset.taskType);
  for(const b of filters)b.onclick=()=>{const view=views[type];view.filter=b.dataset.taskFilter;view.page=0;resetList(true);render();};
  const searchInput=$('taskSearch'), searchBox=$('taskSearchBox');
  if(searchBox)searchBox.onclick=()=>{setSearchExpanded(true);searchInput.focus();};
  searchInput.onfocus=()=>setSearchExpanded(true);
  searchInput.onblur=()=>{if(!searchInput.value)setSearchExpanded(false);};
  searchInput.onkeydown=e=>{if(e.key==='Escape'&&!searchInput.value){searchInput.blur();setSearchExpanded(false);}};
  searchInput.oninput=()=>{const view=views[type];view.query=searchInput.value;setSearchExpanded(Boolean(view.query)||document.activeElement===searchInput);view.page=0;resetList(true);render();};
  if ($('taskTimeFilter')) $('taskTimeFilter').onchange = (e) => { views[type].timeRange = e.target.value || 'all'; views[type].page = 0; resetList(true); render(); };
  if ($('taskProviderFilter')) $('taskProviderFilter').onchange = (e) => { views[type].provider = e.target.value || 'all'; views[type].page = 0; resetList(true); render(); };
  if ($('taskSubtypeFilter')) $('taskSubtypeFilter').onchange = (e) => { views[type].subtype = e.target.value || 'all'; views[type].page = 0; resetList(true); render(); };
  if ($('taskPageSize')) $('taskPageSize').onchange = (e) => { views[type].pageSize = Number(e.target.value) === 50 ? 50 : 20; views[type].page = 0; resetList(false); render(); };
  if ($('btnResetTaskFilters')) $('btnResetTaskFilters').onclick = () => {
    const view = views[type];
    view.filter = 'all'; view.query = ''; view.timeRange = 'all'; view.provider = 'all'; view.subtype = 'all'; view.page = 0;
    searchInput.value = ''; setSearchExpanded(false); resetList(true); render();
  };
  if ($('taskPrev')) $('taskPrev').onclick=()=>{views[type].page--;resetList(true);render();};
  if ($('taskNext')) $('taskNext').onclick=()=>{views[type].page++;resetList(true);render();};
  $('taskDetailBack').onclick=()=>{center.classList.remove('is-showing-detail');list.querySelector('[aria-pressed="true"]')?.focus();};
  $('btnRefreshExportTasks').onclick=()=>{dropPreview();void load('export');void load('summary');void load('backup');};
  $('btnClearExportTasks').onclick=async()=>{
    const kind=type==='summary'?'summary':'export';
    const msg=kind==='summary'?'移除所有已结束的总结、互译与简报任务记录？':'移除所有已结束的导出任务记录？';
    const detailText=kind==='summary'?'仅从任务列表移除记录，不会删除原会话摘要或每日简报历史版本。':'不会删除已导出的文件。';
    if(!await confirmAction({title:'清理已结束任务',message:msg,detail:detailText,confirmText:'清理记录',danger:true}))return;
    pending.add('clear');render();let failures=0;
    try{
      if(kind==='summary'){
        const res=await window.bridge.clearSummaryTasks().catch(()=>null);
        if(!res?.ok)throw new Error(res?.error||'无法清理总结记录。');
      }else{
        const reply=await window.bridge.exportTasks(true);
        if(!reply?.ok)throw new Error(reply?.error||'无法读取导出记录。');
        for(const row of reply.tasks||[])if(!taskIsActive('export',row)){
          const removed=await window.bridge.removeExportTask(row.id).catch(()=>null);if(!removed?.ok)failures++;
        }
        if(failures)notifyApp(`${failures} 条记录未能移除。`,'error');
      }
    } catch(e){notifyApp(e.message,'error');}
    finally{pending.delete('clear');await load(kind,true);}
  };
  window.refreshExportTasks=(quiet=false)=>{
    if(!quiet)return load('export');
    if(!queuedExportRefresh){queuedExportRefresh=true;setTimeout(()=>{queuedExportRefresh=false;void load('export',true);},150);}
  };
  window.refreshBackupTasks=()=>load('backup',true);
  window.selectBackupTasks=()=>select('backup');
  window.refreshSummaryTasks=(quiet=false)=>{if(!quiet)dropPreview();return load('summary',quiet);};
  window.invalidateTaskSummary=provider=>{
    const view=views.summary;
    view.seq++;
    view.rows=view.rows.filter(row=>row.provider!==provider);
    if(preview?.provider===provider)dropPreview();
    if(currentPage==='tasks') {if(type==='summary')render();void load('summary',true);}
  };
  render();
}

if(typeof module!=='undefined')module.exports={selectTaskPage,taskIsActive,bindTaskCount};
