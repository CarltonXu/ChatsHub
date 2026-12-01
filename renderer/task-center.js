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

function selectTaskPage(rows,type,filter,query,page) {
  const counts = {all:rows.length,active:0,done:0,problem:0,other:0};
  for (const row of rows) counts[taskGroup(type,row)]++;
  const needle=query.trim().toLocaleLowerCase();
  const filtered=rows.filter(row=>(filter==='all'||taskGroup(type,row)===filter)&&taskTitle(row).toLocaleLowerCase().includes(needle))
    .sort((a,b)=>Number(taskIsActive(type,b))-Number(taskIsActive(type,a))||taskTime(b)-taskTime(a));
  const pages=Math.max(1,Math.ceil(filtered.length/taskPageSize));
  const index=Math.max(0,Math.min(page,pages-1));
  return {counts,total:filtered.length,pages,index,rows:filtered.slice(index*taskPageSize,(index+1)*taskPageSize)};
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
  const fresh=()=>({rows:[],page:0,filter:'all',query:'',selected:null,seq:0,loaded:false,error:false});
  const views={export:fresh(),summary:fresh(),backup:fresh()};
  const narrow=window.matchMedia('(max-width: 760px)');
  let type='export', preview=null, detailKey='', queuedExportRefresh=false;
  const pending=new Set();
  bindTaskCount(window.bridge,$('exportTaskBadge'));
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;};
  const source=row=>row.provider==='wechat'?'微信':type==='backup'?'WhatsApp Desktop':'WhatsApp';
  const state=(kind,row)=>(kind==='export'?exportStates:kind==='backup'?backupStates:summaryStatus)[row.status]||'状态未知';
  const count=n=>Number(n).toLocaleString('zh-CN');
  const stage=(kind,row)=>kind==='backup' ? backupStages[row.phase]||state(kind,row) : kind==='export' ? exportPhases[row.phase]||exportPhases[row.stage]||state(kind,row)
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
  function renderDetail(row) {
    const key=row?`${type}:${row.id}`:'';
    const priorKey=detailKey, y=priorKey===key?detail.scrollTop:0;
    const focusedAction=priorKey===key&&actions.contains(document.activeElement)?document.activeElement.textContent:null;
    const scopeWasOpen=priorKey===key?detail.querySelector('.backup-task-scope')?.open:undefined;
    detailKey=key;detail.replaceChildren();actions.replaceChildren();actions.hidden=true;
    if(!row){ detail.append(node('p','选择一条任务查看详情','empty-note hint'));return; }
    const head=node('header',null,'task-detail-header');head.append(node('h3',taskTitle(row)),chip(type,row));detail.append(head);
    const plainFormat=row.format?.toUpperCase()||'档案';
    const format=type==='backup'?'本地自动归档':type==='export'?`${plainFormat}${row.zip?' + ZIP':''}`:row.model||'会话摘要';
    detail.append(node('p',`${source(row)} · ${format}`,'task-detail-meta hint'));
    if(type!=='backup'&&taskIsActive(type,row)&&row.status!=='waiting'){
      const block=node('section',null,'task-detail-progress');block.append(node('strong',`当前阶段：${stage(type,row)}`));
      if(type==='export'){
        const percent=pct(row), meter=node('progress');meter.max=100;meter.setAttribute('aria-label','当前阶段进度');
        if(percent!=null&&!row.indeterminate)meter.value=percent;
        if(row.status!=='choosing')block.append(meter);
        const progress=[percent!=null&&!row.indeterminate?`${percent}%（本阶段）`:'',row.total?`已处理 ${count(row.done||0)} / ${count(row.total)}${row.phase==='media'?' 个附件':''}`:''].filter(Boolean).join(' · ');
        if(progress)block.append(node('p',progress,'hint'));
      }
      detail.append(block);
    }
    if(row.error||(type!=='backup'&&row.warning))detail.append(node('p',row.error||row.warning,row.error?'task-detail-error err-text':'hint'));
    if(type==='export'){
      if(row.detail&&row.detail!==row.error)detail.append(node('p',row.detail,'hint task-detail-note'));
      const m=exportMetricRows(row), live=taskIsActive(type,row);
      detail.append(fieldList([
        ['导出范围',range(row.range)],['开始时间',row.startedAt?fmtTime(row.startedAt):null],
        ...(row.count||row.status==='done'?[['消息数量',`${count(row.count||0)} 条`]]:[]),
        ...(row.status==='done'?[['附件',`${count(row.included||0)} 已包含 · ${count(row.missing||0)} 未包含`]]:[]),
        ...m.filter(([label,value],i)=>i===0?value!=='—':i===2?value!=='—':live&&value!=='暂不可估算'),
        ['保存位置',row.destination],
      ]));
      if(live)actions.append(action(type,row,row.status==='canceling'?'正在取消':'取消任务',()=>window.bridge.cancelExport(row.id),{refresh:true,disabled:row.status==='canceling'}));
      else {
        if(row.status==='done'&&row.destination)actions.append(action(type,row,'打开文件',()=>window.bridge.openExportTask(row.id),{primary:true}),action(type,row,'在 Finder 中显示',()=>window.bridge.showExportTask(row.id)));
        if(row.canRetry&&['failed','interrupted'].includes(row.status))actions.append(action(type,row,'按原设置重试',()=>window.bridge.retryExportTask(row.id),{primary:true,refresh:true}));
        actions.append(action(type,row,'移除记录',()=>window.bridge.removeExportTask(row.id),{refresh:true}));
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
        detail.append(progress);
      }
      if(row.detail)detail.append(node('p',row.detail,'hint task-detail-note'));
      if(row.recoveryNote&&row.recoveryNote!==row.detail)detail.append(node('p',row.recoveryNote,'hint task-detail-note'));
      if(row.warning||row.publishError)detail.append(node('p',row.publishError||row.warning,'task-detail-error err-text'));
      if(row.startedAt){
        const started=Date.parse(row.startedAt), ended=row.finishedAt?Date.parse(row.finishedAt):Date.now();
        const metrics=node('div',null,'archive-metrics');
        for(const [title,value,meta,clock] of [
          ['已用时间',formatArchiveDuration(ended-started),null,row.status==='running'?started:null],
          ['已扫描消息',`${count(total('read'))} 条`,`新增 ${count(total('added'))} · 更新 ${count(total('updated'))}`],
          ['已保存附件',`${count(total('attachments'))} 项`,`待处理 ${count(total('attachmentQueued'))} · 已核对 ${count(total('attachmentChecked'))} · 未保存 ${count(total('attachmentFailed'))}`],
          ['附件写入量',formatArchiveBytes(total('bytes'))],
        ]){
          const metric=node('div',null,'archive-metric'), number=node('strong',value);
          if(clock!=null)number.dataset.exportClock=String(clock);
          metric.append(node('span',title,'hint'),number);
          if(meta)metric.append(node('small',meta,'hint'));
          metrics.append(metric);
        }
        detail.append(metrics);
        detail.append(fieldList([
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
        const names=node('ul');for(const chat of row.range.chats)names.append(node('li',chat.name));scope.append(names);detail.append(scope);
      }
      const group=node('section',null,'backup-children');group.append(node('h4','会话运行明细'));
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
        actions.append(action(type,row,'在 Finder 中打开',()=>window.bridge.backupOpen({id:row.planId,folder:true})));}
    } else {
      const duration=taskIsActive(type,row)||!row.createdAt||!row.updatedAt?null:formatArchiveDuration(taskTime(row)-new Date(row.createdAt).getTime());
      detail.append(fieldList([['摘要范围',range(row.range)],['使用模型',row.model],['更新时间',row.updatedAt?fmtTime(row.updatedAt):null],...(duration?[['任务耗时',duration]]:[])]));
      if(row.status==='done'){
        const data=getPreview(row), block=node('section',null,'task-summary-preview');block.append(node('h4','摘要预览'));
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
    const view=views[type], result=selectTaskPage(view.rows,type,view.filter,view.query,view.page);
    view.page=result.index;
    const row=view.rows.find(r=>r.id===view.selected)||result.rows[0];
    if((row?.id??null)!==view.selected){view.selected=row?.id??null;if(type==='summary')dropPreview();}
    center.dataset.taskType=type;
    if(!row)center.classList.remove('is-showing-detail');
    for(const b of navigation)b.setAttribute('aria-pressed',String(b.dataset.taskType===type));
    for(const b of filters){b.setAttribute('aria-pressed',String(b.dataset.taskFilter===view.filter));b.querySelector('span').textContent=count(result.counts[b.dataset.taskFilter]);}
    const clear=$('btnClearExportTasks');clear.hidden=type!=='export';clear.disabled=!views.export.rows.some(r=>!taskIsActive('export',r))||pending.has('clear');
    $('taskPrev').disabled=!result.index;$('taskNext').disabled=result.index+1>=result.pages;
    $('taskPage').textContent=`${result.index+1} / ${result.pages} 页 · ${count(result.total)} 条`;
    $('taskListNotice').textContent=view.error?'读取失败，可刷新重试。':type==='summary'?'只显示当前连接账号的摘要任务。':'';
    const y=list.scrollTop, focus=list.contains(document.activeElement)?document.activeElement.dataset.taskId:null;
    const now=new Date();
    const elements=result.rows.map(r=>{
      const b=button(null,()=>{
        if(view.selected!==r.id)dropPreview();view.selected=r.id;center.classList.add('is-showing-detail');render();
        if(narrow.matches)detail.focus({preventScroll:true});
      },'task-row');b.dataset.taskId=r.id;b.setAttribute('aria-pressed',String(r.id===view.selected));
      const top=node('span',null,'task-row-line'), sub=node('span',null,'task-row-line task-row-meta');
      const title=node('strong',taskTitle(r));title.title=taskTitle(r);top.append(title,chip(type,r));
      let desc='';
      if(taskIsActive(type,r)){
        const phase=stage(type,r), percent=type==='export'&&!r.indeterminate?pct(r):null;
        desc=[phase===state(type,r)?'':phase,percent!=null?`${percent}%`:''].filter(Boolean).join(' ');
      }else if(r.status==='done'&&type==='export')desc=[r.format?.toUpperCase(),r.zip?'ZIP':''].filter(Boolean).join(' + ');
      const updated=taskTime(r), stamp=node('time',taskListTime(updated,now));
      if(updated){stamp.dateTime=new Date(updated).toISOString();stamp.title=fmtTime(updated);}
      sub.append(node('span',[source(r),desc].filter(Boolean).join(' · ')),stamp);b.append(top,sub);return b;
    });
    list.replaceChildren(...(elements.length?elements:[node('p',!view.loaded&&!view.error?'正在读取任务…':view.error&&!view.loaded?'暂时无法读取任务。':view.filter!=='all'||view.query?'没有符合条件的任务。':'还没有任务记录。','empty-note hint')]));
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
  function resetList(clearSelection=false){list.scrollTop=0;center.classList.remove('is-showing-detail');if(clearSelection){views[type].selected=null;dropPreview();}}
  function select(kind){if(type===kind)return;type=kind;dropPreview();$('taskSearch').value=views[type].query;resetList();render();void load(type);}
  for(const b of navigation)b.onclick=()=>select(b.dataset.taskType);
  for(const b of filters)b.onclick=()=>{const view=views[type];view.filter=b.dataset.taskFilter;view.page=0;resetList(true);render();};
  $('taskSearch').oninput=()=>{const view=views[type];view.query=$('taskSearch').value;view.page=0;resetList(true);render();};
  $('taskPrev').onclick=()=>{views[type].page--;resetList(true);render();};
  $('taskNext').onclick=()=>{views[type].page++;resetList(true);render();};
  $('taskDetailBack').onclick=()=>{center.classList.remove('is-showing-detail');list.querySelector('[aria-pressed="true"]')?.focus();};
  $('btnRefreshExportTasks').onclick=()=>{dropPreview();void load('export');void load('summary');void load('backup');};
  $('btnClearExportTasks').onclick=async()=>{
    if(!confirm('移除所有已结束的导出任务记录？不会删除导出文件。'))return;
    pending.add('clear');render();let failures=0;
    try{
      const reply=await window.bridge.exportTasks(true);
      if(!reply?.ok)throw new Error(reply?.error||'无法读取导出记录。');
      for(const row of reply.tasks||[])if(!taskIsActive('export',row)){
        const removed=await window.bridge.removeExportTask(row.id).catch(()=>null);if(!removed?.ok)failures++;
      }
      if(failures)notifyApp(`${failures} 条记录未能移除。`,'error');
    } catch(e){notifyApp(e.message,'error');}
    finally{pending.delete('clear');await load('export',true);}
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
