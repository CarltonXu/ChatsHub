'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {selectTaskPage,bindTaskCount}=require('../renderer/task-center');
const source=fs.readFileSync(require.resolve('../renderer/task-center'),'utf8');
const done=(i)=>({id:`item-${i}`,title:`项目 ${i}`,status:'done',updatedAt:i,provider:'wechat',format:'html',destination:`/downloads/项目 ${i}.html`});

test('task filters count by category, keep running work first, and clamp pages after cleanup',()=>{
  const rows=Array.from({length:44},(_,i)=>done(i+1)).concat({id:'a',status:'running',updatedAt:1,chat:{name:'周会'}},{id:'b',status:'interrupted'});
  const first=selectTaskPage(rows,'export','all','',0);
  assert.equal(first.rows[0].id,'a');assert.equal(first.rows.length,20);assert.equal(first.pages,3);
  assert.deepEqual(first.counts,{all:46,active:1,done:44,problem:1,other:0});
  assert.equal(selectTaskPage(rows,'export','problem','',0).rows[0].id,'b');
  assert.equal(selectTaskPage(rows,'export','all',' 周会 ',2).rows[0].id,'a');
  assert.equal(selectTaskPage(rows,'export','all',' 周会 ',2).index,0);
  assert.equal(selectTaskPage([{status:'prepared'}],'summary','active','',0).total,1);
});

function element(tag){
  const classes=new Set();
  return {tag,children:[],attrs:{},dataset:{},style:{},scrollTop:0,textContent:'',setAttribute(k,v){this.attrs[k]=v;},append(...items){this.children.push(...items);},
    replaceChildren(...items){this.children=items;},contains(item){return this.children.includes(item);},focus(){},
    querySelector(){return this.children[0];},classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name)}};
}
function harness(bridge,clock=Date){
  const ids=new Map(), $=id=>{if(!ids.has(id))ids.set(id,element(id));return ids.get(id);};
  const make=(field,values)=>values.map(value=>{const el=element('button');el.dataset[field]=value;el.append(element('span'));return el;});
  const tabs=make('taskType',['summary','export','backup']), filters=make('taskFilter',['all','active','done','problem']);
  const window={bridge,matchMedia:()=>({matches:false})};
  const document={querySelectorAll:s=>s==='[data-task-type]'?tabs:filters,createElement:element,activeElement:null};
  vm.runInNewContext(source+'\nbindTaskCenter()', {window,document,$,Date:clock,fmtTime:String,formatArchiveDuration:String,formatArchiveBytes:String,exportMetricRows:()=>[['大小','18 MB'],['预计','暂不可估算'],['已用时','18 秒'],['剩余','暂不可估算']],currentPage:'tasks',summaryStatus:{done:'已完成'},notifyApp(){}});
  return {$,window,tabs,filters};
}
const texts=node=>[node.textContent,...node.children.flatMap(texts)].join(' ');
const settle=()=>new Promise(setImmediate);

test('task rows keep status separate from useful metadata and distinguish dates from same-day time',async()=>{
  const today=new Date(2026,11,1,10,42);
  const Clock=class extends Date{constructor(...args){super(...(args.length?args:[today.getTime()]));}};
  const rows=[
    {...done(1),status:'running',updatedAt:today.getTime(),phase:'media',phasePercent:68},
    {...done(2),status:'choosing',updatedAt:today.getTime()},
    {...done(3),status:'failed',provider:'whatsapp',updatedAt:new Date(2026,10,29,10,42).getTime()},
    {...done(4),zip:true,updatedAt:new Date(2025,10,29,10,42).getTime()},
  ];
  const {$,window}=harness({exportTasks:async()=>({ok:true,tasks:rows})},Clock);
  await window.refreshExportTasks();
  const read=id=>{
    const [top,meta]=$('taskList').children.find(row=>row.dataset.taskId===id).children;
    return {status:top.children[1].textContent,kind:meta.children[0].textContent,source:meta.children[1].textContent,time:meta.children[2]};
  };
  assert.equal(read('item-1').source,'微信 · 处理附件 68%');
  assert.equal(read('item-1').kind,'HTML');
  assert.equal(read('item-1').time.textContent,'10:42');
  assert.equal(read('item-1').time.dateTime,today.toISOString());
  assert.equal(read('item-2').source,'微信');
  assert.equal(read('item-3').source,'WhatsApp');
  assert.equal(read('item-3').status,'失败');
  assert.equal(read('item-3').time.textContent,'11/29');
  assert.equal(read('item-4').source,'微信 · HTML + ZIP');
  assert.equal(read('item-4').time.textContent,'2025/11/29');
});

test('archive detail distinguishes known and unknown progress and keeps range and actions',async()=>{
  const chat={id:'c',name:'项目群',status:'running',read:13,attachmentFailed:1};
  const row={id:'archive',provider:'wechat',title:'每晚归档',status:'running',phase:'reading',totalChats:4,completedChats:1,startedAt:'2026-11-30T01:00:00Z',
    children:[chat],range:{chats:[chat],types:['text'],media:true}};
  const {$,window}=harness({backupTasks:async()=>({ok:true,tasks:[row]})});
  window.selectBackupTasks();await settle();
  const detail=$('taskDetail');
  const bars=node=>[...(node.attrs.role==='progressbar'?[node]:[]),...node.children.flatMap(bars)];
  assert.deepEqual(bars(detail).map(n=>n.attrs['aria-valuenow']),['25',undefined]);
  assert.match(texts(detail),/已扫描 13 条 · 总量待确认/);
  assert.match(texts(detail),/归档范围/);
  assert.match(texts(detail),/查看缺失附件/);
  assert.match(texts($('taskDetailActions')),/停止本轮/);
  chat.total=20;
  await window.refreshBackupTasks();
  assert.deepEqual(bars(detail).map(n=>n.attrs['aria-valuenow']),['25','65']);
});

test('refresh keeps selected record and scrolled detail across pagination and exposes the full file path',async()=>{
  const rows=Array.from({length:35},(_,i)=>done(i+1));
  const {$,window}=harness({exportTasks:async()=>({ok:true,tasks:rows})});
  await window.refreshExportTasks();
  assert.equal($('taskList').children.length,20);
  assert.equal($('taskPage').textContent,'共 35 条');
  assert.equal($('taskPageRange').textContent,'第 1 / 2 页 · 1–20');
  $('taskNext').onclick();
  assert.equal($('taskList').children.length,15);
  assert.equal($('taskPageRange').textContent,'第 2 / 2 页 · 21–35');
  $('taskList').children[5].onclick();
  const record=$('taskList').children[5].dataset.taskId;
  $('taskDetail').scrollTop=80;
  rows.push(done(36));await window.refreshExportTasks();
  assert.equal($('taskList').children.length,16);
  assert.equal($('taskPage').textContent,'共 36 条');
  assert.equal($('taskList').children.find(b=>b.attrs['aria-pressed']==='true').dataset.taskId,record);
  assert.equal($('taskDetail').scrollTop,80);assert.match(texts($('taskDetail')),/\/downloads\/项目 10\.html/);
  assert.deepEqual($('taskDetailActions').children.map(el=>el.textContent),['打开文件','在文件夹中显示','移除记录']);
});

test('summary preview uses the scoped history API and discards stale results on source change',async()=>{
  const summary={id:'s1',chat:{id:'test',name:'项目摘要'},updatedAt:15,status:'done',provider:'wechat'};
  let rows=[summary], resolve, queried;
  const {$,window,tabs}=harness({summaryTasks:async()=>({ok:true,tasks:rows}),summaryTaskTarget:async()=>({ok:true,chat:summary.chat,provider:'wechat',readyAt:42}),
    summaryHistory:input=>{queried=input;return new Promise(r=>resolve=r);}});
  tabs[0].onclick();await settle();
  assert.match(texts($('taskDetail')),/正在读取摘要/);assert.equal(queried.readyAt,42);assert.equal(queried.chatId,'test');
  rows=[];window.invalidateTaskSummary('wechat');resolve({ok:true,records:[{id:'s1',result:{conclusions:[{text:'old-result'}]}}]});await settle();
  assert.doesNotMatch(texts($('taskDetail')),/old-result|项目摘要/);
  assert.match(texts($('taskList')),/还没有任务/);
});


test('navigation badge follows pushed task counts without opening the task page',async()=>{
  const badge=element('badge'), button=element('button');badge.closest=()=>button;
  let receive,initial;
  bindTaskCount({taskCount:()=>new Promise(resolve=>{initial=resolve;}),onTaskCountChanged:cb=>{receive=cb;}},badge);
  receive(2);
  assert.equal(badge.textContent,'2');assert.equal(badge.hidden,false);
  assert.match(button.attrs['aria-label'],/2 项正在运行/);
  initial(0);await settle();assert.equal(badge.textContent,'2','an older initial reply cannot hide the live badge');
  receive(0);assert.equal(badge.hidden,true);assert.equal(button.attrs['aria-label'],'任务');
});

test('task header places category tabs inline before search with responsive icon collapse and vertical flex cards',()=>{
  const path=require('node:path');
  const html=fs.readFileSync(path.join(__dirname,'../renderer/index.html'),'utf8');
  const css=fs.readFileSync(path.join(__dirname,'../renderer/styles.css'),'utf8');
  const topRow=html.match(/<div class="task-pane-top-row"[\s\S]*?<div class="task-filter-row">/)?.[0]||'';
  assert.ok(topRow,'task-pane-top-row exists');
  assert.ok(topRow.indexOf('class="task-types"')<topRow.indexOf('id="taskSearchBox"'));
  assert.equal([...topRow.matchAll(/data-task-type="(?:summary|export|backup)"[\s\S]*?<svg\b/g)].length,3);
  assert.match(css,/\.task-pane-top\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*task-top;/);
  assert.match(css,/@container task-top \(max-width:\s*296px\)/);
  assert.match(css,/\.task-list\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;/);
  assert.match(css,/\.task-row\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;[^}]*height:\s*auto;\s*min-height:\s*54px;[^}]*overflow:\s*hidden;/);
  assert.match(html,/<button[^>]*data-task-type="summary"[^>]*>[\s\S]*?<span>总结<\/span>/);
  assert.match(html,/查看总结与简报、导出和归档任务的进度与结果/);
});

test('task center displays daily briefing versions in summary tab and workbench ledger exports with rerun/copy in export tab', async () => {
  const exportedRows = [
    { id: 'w1', provider: 'workbench', taskKind: 'workbench_ledger', title: '工作台台账（Markdown）', format: 'md', destination: '/downloads/ChatsHub-工作台.md', status: 'done', count: 5, filterSummary: '待确认 · 仅微信', includeEvidence: true, startedAt: '2026-12-14T06:00:00Z', updatedAt: '2026-12-14T06:00:02Z', durationMs: 2000, outputBytes: 1024, canRerun: true, hasContentCopy: true },
    { id: 'w2', provider: 'workbench', taskKind: 'workbench_ledger', title: '工作台台账（CSV 剪贴板）', format: 'csv', clipboardOnly: true, status: 'done', count: 3, filterSummary: '全部事项', includeEvidence: false, startedAt: '2026-12-14T05:00:00Z', updatedAt: '2026-12-14T05:00:01Z', durationMs: 300, canRerun: true, hasContentCopy: true },
  ];
  const summaryRows = [
    { id: 'b1', provider: 'workbench', taskKind: 'daily_briefing', triggerSource: 'manual', dayKey: '2026-12-14', title: '2026-12-14 跨平台智能简报', status: 'done', model: 'deepseek', digestMarkdown: '【ChatsHub 今日简报】\n• 重点跟进 HyperBDR 方案', createdAt: 2000, updatedAt: 3000, stats: { durationMs: 1000 } },
  ];
  const calls = [];
  const { $, tabs, window } = harness({
    exportTasks: async () => ({ ok: true, tasks: exportedRows }),
    summaryTasks: async () => ({ ok: true, tasks: summaryRows }),
    copyExportTask: async (id) => { calls.push(['copyExport', id]); return { ok: true }; },
    rerunExportTask: async (id) => { calls.push(['rerunExport', id]); return { ok: true }; },
    copyBriefingVersion: async (id) => { calls.push(['copyBriefing', id]); return { ok: true }; },
    saveBriefingVersionFile: async (id) => { calls.push(['saveBriefing', id]); return { ok: true }; },
  });

  await window.refreshExportTasks();
  assert.match(texts($('taskDetail')), /待确认 · 仅微信/);
  assert.match(texts($('taskDetail')), /包含原始聊天溯源/);
  assert.deepEqual($('taskDetailActions').children.map((el) => el.textContent), ['打开文件', '在文件夹中显示', '复制内容', '按原条件重导', '移除记录']);
  await $('taskDetailActions').children[2].onclick();
  await $('taskDetailActions').children[3].onclick();

  $('taskList').children[1].onclick();
  assert.deepEqual($('taskDetailActions').children.map((el) => el.textContent), ['再次复制', '按原条件重导', '移除记录']);

  tabs[0].onclick();
  await settle();
  assert.match(texts($('taskDetail')), /HyperBDR 方案/);
  assert.match(texts($('taskDetail')), /手动生成/);
  assert.deepEqual($('taskDetailActions').children.map((el) => el.textContent), ['复制 Markdown', '导出为 .md 文件', '移除记录']);
  await $('taskDetailActions').children[0].onclick();
  await $('taskDetailActions').children[1].onclick();
  assert.deepEqual(calls, [['copyExport', 'w1'], ['rerunExport', 'w1'], ['copyBriefing', 'b1'], ['saveBriefing', 'b1']]);
});

test('summary tab displays persistent chat translation records, bilingual preview, and copy actions', async () => {
  const trRow = {
    id: 'tr-1',
    provider: 'wechat',
    taskKind: 'chat_translation',
    scopeType: 'visible',
    scopeLabel: '当前已加载 2 条',
    title: 'HKT 技术群 · 中英互译',
    chat: { id: 'c-1', name: 'HKT 技术群', isGroup: true },
    status: 'done',
    model: 'DeepSeek',
    createdAt: 4000,
    updatedAt: 5500,
    finishedAt: 5500,
    stats: { totalInput: 2, translatable: 2, translated: 2, zhToEn: 1, enToZh: 1, skipped: 0, durationMs: 1500 },
    items: [
      { id: 'm1', sender: 'Lawrence', timestamp: 1700000000, sourceText: '支持OBS吗？', translatedText: 'Does it support OBS?', direction: 'zh-to-en' },
      { id: 'm2', sender: 'Eric', timestamp: 1700000100, sourceText: 'Yes, HyperBDR supports OBS.', translatedText: '是的，HyperBDR 支持 OBS。', direction: 'en-to-zh' },
    ],
  };
  const calls = [];
  const { $, tabs } = harness({
    exportTasks: async () => ({ ok: true, tasks: [] }),
    summaryTasks: async () => ({ ok: true, tasks: [trRow] }),
    copyTranslationTask: async (input) => { calls.push(['copyTranslation', input]); return { ok: true }; },
    removeSummaryTask: async (id) => { calls.push(['removeSummary', id]); return { ok: true }; },
  });

  tabs[0].onclick();
  await settle();
  const listText = texts($('taskList'));
  assert.match(listText, /HKT 技术群 · 中英互译/);
  assert.match(listText, /当前已加载 2 条 · 已译 2 条/);
  const detailText = texts($('taskDetail'));
  assert.match(detailText, /译文对照预览/);
  assert.match(detailText, /Does it support OBS\?/);
  assert.match(detailText, /是的，HyperBDR 支持 OBS。/);
  assert.deepEqual($('taskDetailActions').children.map((el) => el.textContent), ['复制全部译文', '复制中英对照', '移除记录']);
  await $('taskDetailActions').children[0].onclick();
  await $('taskDetailActions').children[1].onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['copyTranslation', { id: 'tr-1', bilingual: false }],
    ['copyTranslation', { id: 'tr-1', bilingual: true }],
  ]);
});

test('task center supports multi-dimensional filters, dynamic subtype options, reset, and 20/50 page size switching', async () => {
  const now = new Date(2026, 11, 21, 14, 0).getTime();
  const Clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const exportRows = [
    ...Array.from({ length: 24 }, (_, i) => ({ ...done(i + 1), updatedAt: now - (i + 10) * 86400_000 })),
    { id: 'zip-wa', title: 'WA 包', status: 'done', provider: 'whatsapp', format: 'html', zip: true, updatedAt: now - 3600_000 },
    { id: 'wb-today', title: '今日台账', status: 'done', provider: 'workbench', taskKind: 'workbench_ledger', format: 'md', updatedAt: now - 1800_000 },
  ];
  const summaryRows = [
    { id: 'sum-1', title: '群总结', status: 'done', provider: 'wechat', updatedAt: now - 2 * 86400_000 },
    { id: 'tr-2', title: '群翻译', status: 'done', provider: 'wechat', taskKind: 'chat_translation', updatedAt: now - 600_000 },
  ];
  const { $, tabs, window } = harness({
    exportTasks: async () => ({ ok: true, tasks: exportRows }),
    summaryTasks: async () => ({ ok: true, tasks: summaryRows }),
  }, Clock);

  await window.refreshExportTasks();
  assert.equal($('taskList').children.length, 20);
  $('taskPageSize').onchange({ target: { value: '50' } });
  assert.equal($('taskList').children.length, 26);

  $('taskTimeFilter').onchange({ target: { value: 'today' } });
  assert.equal($('taskList').children.length, 2);

  $('taskProviderFilter').onchange({ target: { value: 'whatsapp' } });
  assert.equal($('taskList').children.length, 1);
  assert.equal($('taskList').children[0].dataset.taskId, 'zip-wa');

  $('btnResetTaskFilters').onclick();
  assert.equal($('taskTimeFilter').value, 'all');
  assert.equal($('taskProviderFilter').value, 'all');
  assert.equal($('taskSubtypeFilter').value, 'all');
  assert.equal($('taskList').children.length, 26);

  $('taskSubtypeFilter').onchange({ target: { value: 'zip' } });
  assert.equal($('taskList').children.length, 1);

  tabs[0].onclick();
  await settle();
  assert.ok($('taskSubtypeFilter').children.some((opt) => opt.value === 'chat_translation'));
  $('taskSubtypeFilter').onchange({ target: { value: 'chat_translation' } });
  assert.equal($('taskList').children.length, 1);
  assert.equal($('taskList').children[0].dataset.taskId, 'tr-2');
});
