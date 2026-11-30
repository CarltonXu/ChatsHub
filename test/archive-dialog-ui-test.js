'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { archiveFileStem } = require('../src/shared/workspace-tools');
const { planExport } = require('../src/archive/conversation-archive');
const html = fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
const js = fs.readFileSync(require.resolve('../renderer/workspace.js'),'utf8');
const area = html.slice(html.indexOf('<dialog id="exportDialog"'),html.indexOf('</dialog>',html.indexOf('<dialog id="exportDialog"')));
assert.ok(area.indexOf('archive-layout') < area.indexOf('archive-format-field'));
assert.match(area, /<div class="archive-options workspace-form">\s*<fieldset class="archive-format-field">/);
assert.match(area,/<button type="button" id="btnCancelExport">关闭/);
assert.match(area,/<button type="submit" class="primary" id="btnSaveExport">.*选择位置并导出/);
function node() { return { children:[], textContent:'', append(...items){this.children.push(...items);}, replaceChildren(){this.children=[];} }; }
const elements=new Map([...area.matchAll(/\sid="([^"]+)"/g)].map(([,id])=>[id,node()]));
const get=(id)=>elements.get(id);
let format='md', types=['text','image'];
get('exportForm').querySelector=()=>({value:format});
get('exportForm').querySelectorAll=()=>types.map((value)=>({value}));
get('exportZip').checked=false;
get('exportName').value=' ../工程?档案 ';
const snapshot={provider:'wechat',title:'施工反馈',source:'微信本机',messages:[
  {id:'m1',timestamp:10,body:'已复核',senderName:'小林',type:'chat'},
  {id:'m2',timestamp:20,type:'image',fromMe:true},
  {id:'m3',timestamp:null,type:'video'},
]};
const ctx=vm.createContext({$:get,window:{bridge:{archiveFileStem}},document:{createElement:node,querySelectorAll:(selector)=>selector.includes('archiveType')?types.map((value)=>({value})):[]},snapshot,Date,
  fmtTime:(date)=>date.toISOString(),recordSpan:()=> '日期范围',recentDays:()=>({from:0,until:0}),dates:()=>{throw Error('invalid date');},
});
const avatar=js.slice(js.indexOf('function isAvatarPreviewUrl('), js.indexOf('\n}',js.indexOf('function isAvatarPreviewUrl('))+2);
const start=js.indexOf('function exportCategory('),end=js.indexOf('function openArchiveExport',start);
vm.runInContext('let exportDays=0, exportPreviewKey=null, exportSaving=false; let exportSnapshot=snapshot;\n'+avatar+'\n'+js.slice(start,end)+'\nrefreshExportSummary()',ctx);
const expectName=(format,zip)=>`${planExport({...snapshot,format,zip,name:get('exportName').value},'微信').name}.${zip?'zip':format}`;
assert.equal(get('exportFilePreview').textContent,expectName('md',true));
assert.equal(get('exportZip').checked,true);
assert.equal(get('exportMedia').checked,true);
assert.equal(get('exportRecordCount').textContent,'入选 2 条');
assert.equal(get('exportMedia').disabled,false);
const preview=get('exportPreviewList');
const existing=preview.children[0];
assert.equal(existing.children[0].children[1].children[0].children[0].textContent,'小林');
assert.equal(existing.children[0].children[1].children[0].children[1].dateTime,'1970-01-01T00:00:10.000Z');
assert.equal(existing.children[0].children[1].children[1].textContent,'已复核');
assert.equal(get('btnSaveExport').disabled,false);
for (const kind of ['json','csv','html']) {
  format=kind;
  vm.runInContext('refreshExportSummary()',ctx);
  assert.equal(get('exportFilePreview').textContent,expectName(kind,true));
  assert.equal(preview.children[0],existing,'format changes do not recreate preview rows');
}
get('exportZip').checked=true;
vm.runInContext('refreshExportSummary()',ctx);
assert.equal(get('exportFilePreview').textContent,expectName('html',true));
assert.equal(get('exportMedia').disabled,false);
get('exportName').value='';
vm.runInContext('refreshExportSummary()',ctx);
assert.equal(get('exportFilePreview').textContent,'ChatsHub-会话档案.zip');
assert.equal(preview.children[0],existing,'filename changes do not reset preview scroll');
types=[];
vm.runInContext('refreshExportSummary()',ctx);
assert.equal(get('exportRecordCount').textContent,'入选 0 条');
assert.equal(get('btnSaveExport').disabled,true);
vm.runInContext('exportDays="custom"; refreshExportSummary()',ctx);
assert.equal(get('exportRecordCount').textContent,'—');
assert.equal(get('exportPreviewStats').textContent,'日期范围未完成');
assert.equal(get('btnSaveExport').disabled,true);
console.log('Export dialog: shared filename, four formats, ZIP receipt, preview stability, empty and invalid-date states.');

assert.ok(area.indexOf('</form>') < area.indexOf('id="exportInlineComplete"'), 'the completed receipt must not share the configuration form layout');
const complete = area.slice(area.indexOf('id="exportInlineComplete"'));
assert.match(complete, /id="exportCompleteScroll"[\s\S]+?<\/div>\s*<footer class="archive-complete-actions"/);
get('exportDialog').dataset = {};
ctx.receipt = {count:1682,mediaRequested:true,included:394,missing:42,mediaFailureSummary:'文件格式未支持 33 个',outputPath:'/tmp/长文件名.zip',outputBytes:90*1024**2,durationMs:52000};
vm.runInContext('showExportComplete(true, receipt)',ctx);
assert.equal(get('exportForm').hidden,true);
assert.equal(get('exportInlineComplete').hidden,false);
assert.equal(get('exportMediaIssues').textContent,'文件格式未支持 33 个');
assert.equal(get('exportCompleteMedia').textContent,'394 个已包含 · 42 个未包含');
assert.equal(get('exportCompleteLocation').textContent,'/tmp/长文件名.zip');
vm.runInContext('showExportRun(false)',ctx);
assert.equal(get('exportForm').hidden,false);
assert.equal(get('exportInlineComplete').hidden,true);
assert.equal(get('exportDialog').dataset.exportScreen,'setup');
