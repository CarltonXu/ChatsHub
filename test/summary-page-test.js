'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=fs.readFileSync(require.resolve('../renderer/workspace.js'),'utf8');
const summary=src.slice(src.indexOf('const preparedSpan'),src.indexOf('function markChoice'));
function node(){return {textContent:'',value:'',hidden:false,disabled:false,children:[],dataset:{},attrs:{},listeners:{},classList:{add(){},remove(){}},focus(){this.focused=true;},addEventListener(name,fn){this.listeners[name]=fn;},replaceChildren(...nodes){this.children=nodes;},append(...nodes){this.children.push(...nodes);},setAttribute(k,v){this.attrs[k]=v;}};}
const tick=()=>new Promise(r=>setImmediate(r));

test('leaving summary while generation runs does not cancel, and reopening previews the saved result',async()=>{
  const nodes=new Map(), $=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
  const batch={count:1,first:1,last:1,batches:1,partial:false};
  const entry={id:'job-id',model:'fixture',updatedAt:123,persisted:true,result:{scope:batch,conclusions:[{text:'保存的结论',refs:[]}],todos:[]}};
  let complete, cancelCount=0, saved=false;
  const scope={chat:{id:'group',name:'群聊'},provider:'wechat',readyAt:'session',source:'微信',valid:()=>true,openEvidence(){}};
  const ctx=vm.createContext({$,scope,currentPage:'chats',crypto:{randomUUID:()=>entry.id},localDay:()=> '今天',fmtTime:()=> '09:25',markChoice(){},notifyApp(){},
    document:{querySelector(){},querySelectorAll:()=>[],createElement:node},Option:class{constructor(label,value){Object.assign(this,{label,value});}},
    window:{bridge:{summaryModels:async()=>({ok:true,models:[{id:'model',name:'fixture',tested:true}],defaultId:'model'}),
      summaryHistory:async()=>({ok:true,records:saved?[entry]:[]}),onSummaryProgress(){},cancelSummary:async()=>{cancelCount++;return {ok:true};},
      prepareSummary:async()=>({ok:true,scope:batch}),runSummary:()=>new Promise(resolve=>{complete=()=>{saved=true;resolve({ok:true,...entry.result,refId:entry.id});};})}}});
  vm.runInContext(`let summarySnapshot=null,summaryOperation=null,summaryMode='7',activeSummaryModels=[],openWechatSummary;function switchPage(p){currentPage=p;}function summarySelection(){return {all:true};}\n${summary}\nbindSummary();openWechatSummary(scope);`,ctx);
  await tick();
  const submit=()=>$('summaryForm').onsubmit({preventDefault(){}});
  await submit();assert.equal($('btnGenerateSummary').textContent,'生成摘要');
  const run=submit();assert.equal(typeof complete,'function');
  assert.equal(ctx.currentPage,'chats');
  assert.equal($('wxSummarize').attrs['aria-pressed'],'true');
  assert.equal($('wxThreadMessages').attrs['aria-pressed'],'false');
  $('wxThreadViewport').scrollTop=242;
  $('wxThreadMessages').onclick();
  assert.equal($('wxThreadViewport').scrollTop,242);
  assert.equal($('wxThreadMessages').focused,true);
  assert.equal($('wxThreadMessages').attrs['aria-pressed'],'true');
  assert.equal($('wxSummarize').attrs['aria-pressed'],'false');
  assert.equal($('wxThreadViewport').inert,false);
  ctx.currentPage='tasks';
  complete();await run;await tick();assert.equal(cancelCount,0);
  vm.runInContext('openWechatSummary(scope)',ctx);await tick();
  assert.equal(ctx.currentPage,'chats');assert.equal($('wxSummarize').attrs['aria-pressed'],'true');assert.equal($('summaryHistorySelect').value,entry.id);
  assert.equal($('summaryResults').hidden,false);
  assert.equal($('summaryResults').children[2].children[0].children[0].textContent,'保存的结论');
  vm.runInContext("showSummaryPane('whatsapp')",ctx);
  assert.equal($('btnThreadMessages').attrs['aria-pressed'],'false');
  $('summaryThreadPane').listeners.keydown({key:'Escape',preventDefault(){}});
  assert.equal($('summaryThreadPane').hidden,true);
  assert.equal($('btnThreadMessages').attrs['aria-pressed'],'true');
  assert.equal($('waThreadViewport').inert,false);
  assert.equal(ctx.currentPage,'chats');
  assert.equal(cancelCount,0);
});
