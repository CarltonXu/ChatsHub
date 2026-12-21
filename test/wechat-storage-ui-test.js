'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {join}=require('node:path');
const renderer=join(__dirname,'../renderer');
const html=fs.readFileSync(join(renderer,'index.html'),'utf8');
const js=fs.readFileSync(join(renderer,'storage-ui.js'),'utf8');
function node(tag){
  const tokens=new Set();
  return {tag,children:[],dataset:{},style:{},value:'',hidden:false,open:false,attrs:{},classList:{toggle:(n,v)=>v?tokens.add(n):tokens.delete(n),contains:(n)=>tokens.has(n)},
    get options(){return this.children;},
    append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},
    setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];},addEventListener(){},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();},reset(){}};
}
test('prototype sidebar, separate views, file rows and inline basket use the same scoped data',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map((v)=>v[1]);
  assert.equal(ids.length,new Set(ids).size);
  for(const [,name] of js.matchAll(/\bby\('([^']+)'\)/g))assert.ok(ids.includes(`storage${name}`),`storage${name}`);
  const elements=new Map(ids.map((id)=>[id,node(id)])), tabs=['overview','space','advice','similar'].map(v=>Object.assign(node('button'),{dataset:{storageView:v}}));
  const byId=(id)=>{assert.ok(elements.has(id),id);return elements.get(id);};
  const sizeMode=Object.assign(node('button'),{dataset:{lensMode:'size'}});byId('storageLensModes').append(sizeMode);
  assert.match(html,/<nav class="app-side"/);
  assert.match(html,/<div id="storageFaceWall" class="face-wall"/);
  assert.match(html,/<section id="storageReviewDialog" class="basket-panel"/);
  assert.doesNotMatch(html,/<dialog id="storageReviewDialog"/);
  const calls=[];
  const rows=[{id:'video',name:'会议录屏.mp4',kind:'video',size:2e9,time:100,links:1,chat:'room',nameOfChat:'项目群',sensitive:true},{id:'protected',name:'保留.pdf',kind:'document',size:50,time:99,links:1,kept:true}];
  let notify,progress,finishTrash,finishStats;
  const data={stats:{scan:{finished:100},breakdown:[{kind:'video',bytes:2e9,count:1}],chats:[{id:'room',name:'项目群',bytes:2e9,count:1}],pending:[]},list:{rows,total:2},lens:{rows:[{kind:'video',bytes:2e9,recent:2e9}]},'lens-dimension':{rows:[{idx:0,label:'大文件',count:1,bytes:2e9,filters:{min:100}}]},thumbnails:{results:[{id:'video',url:'data:image/png;base64,AAAA'}]},review:{token:'valid',items:[{...rows[0],state:'needs_backup'}]},
    backup:{token:'valid',items:[{...rows[0],state:'backed'}]},trash:{ok:true,canceled:true}};
  const snapshot=data.stats;
  const delayedStats=()=>data.stats=()=>new Promise(resolve=>{finishStats=resolve;});
  delayedStats();
  data['backup-choice']=()=>({ok:true,token:'valid',items:[{...rows[0],state:calls.at(-1).input.skip?'no_backup':'needs_backup'}]});
  const settle=()=>new Promise(setImmediate);
  const ctx=vm.createContext({$:byId,currentPage:'storage',document:{createElement:node,querySelectorAll:(s)=>s==='[data-storage-view]'?tabs:[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStorageProgress(fn){progress=fn;},onWxStatus(fn){notify=fn;},
      async wxStorage(action,input){calls.push({action,input});return typeof data[action]==='function'?data[action]():{ok:true,...data[action]};}}}});
  const first=vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);await settle();
  assert.equal(byId('storageIntro').hidden,true,'restoring the index does not flash the scan desk');
  assert.equal(byId('storageHistoryState').hidden,false);
  assert.equal(byId('storageHistorySpinner').hidden,false);
  assert.match(byId('storageHistoryTitle').textContent,/读取上次扫描记录/);
  notify({connected:true,connectionId:'sample'});
  assert.equal(calls.filter(c=>c.action==='stats').length,1,'duplicate status event shares the in-flight stats request');
  finishStats({ok:true,...snapshot});await first;
  assert.equal(byId('storageHistoryState').hidden,true);
  assert.equal(byId('storageWorkbench').hidden,false);
  assert.equal(byId('storageOverviewPanel').hidden,false);
  assert.equal(byId('storageCategories').children.length,6);
  const again=vm.runInContext('ensureWechatStorage()',ctx);await settle();
  assert.equal(byId('storageWorkbench').hidden,false,'reopening while refreshing keeps the cached overview visible');
  assert.equal(byId('storageHistoryState').hidden,true);
  finishStats({ok:true,...snapshot});await again;
  data.stats=snapshot;
  tabs[1].onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(byId('storageDistribution').hidden,false);
  assert.equal(byId('storageBars').children.length,1);
  assert.equal(byId('storageLensDetail').children[2].children[1].className,'comp-row drill');
  byId('storageLensDetail').children[2].children[1].onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.action==='list').at(-1).input.filters.chat,'room');
  assert.equal(calls.filter(c=>c.action==='list').at(-1).input.filters.kind,'video');
  byId('storageBackView').onclick();
  assert.equal(byId('storageDistribution').hidden,false);
  sizeMode.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.action==='lens-dimension').at(-1).input.dimension,'size');
  const files=byId('storageLensDetail').children[2];
  const [thumb,info]=files.children[1].children;
  assert.equal(thumb.className,'storage-thumb-hit');
  assert.equal(thumb.children[0].children[2].src,'data:image/png;base64,AAAA');
  assert.equal(info.children[0].textContent,'会议录屏.mp4');
  assert.ok(info.children[1].children.some(tag=>tag.textContent==='项目群'&&tag.className.includes('tone-source')));
  assert.ok(info.children[1].children.some(tag=>tag.className.includes('tone-movie')));
  assert.ok(calls.some(c=>c.action==='thumbnails'));
  tabs[0].onclick();
  byId('storageDocuments').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.action==='list').at(-1).input.filters.folder,'文档附件');
  byId('storageAllFiles').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(byId('storageRows').children.length,2);
  const action=i=>byId('storageRows').children[i].children[4].children[0];
  assert.equal(action(0).disabled,false,'sensitive hints must not disable selection');
  assert.equal(action(1).disabled,true);
  action(0).onclick();assert.match(byId('storageSelected').textContent,/已选 1 项/);
  byId('storageBasketBar').onclick();assert.equal(byId('storageReviewDialog').hidden,false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.doesNotMatch(html,/\bid="storageReview"/);
  assert.equal(byId('storageReviewDialog').hidden,false);
  assert.equal(byId('storageBackup').hidden,false);
  assert.equal(byId('storageTrash').hidden,false,'trash button is directly available without requiring backup choice first');
  assert.equal(JSON.stringify(calls.find(c=>c.action==='review').input.ids),'["video"]');
  await byId('storageReviewBody').children[0].children[1].children[0].onclick();
  assert.equal(calls.at(-1).input.id,'video');
  assert.equal(byId('storageTrash').hidden,false);
  assert.match(byId('storageReviewSummary').textContent,/直接移入废纸篓/);
  assert.equal(calls.some(c=>c.action==='trash'),false);
  await byId('storageUndoSkipBackupAll').onclick();
  assert.equal(byId('storageTrash').hidden,false);
  await byId('storageSkipBackupAll').onclick();
  assert.equal(calls.at(-1).input.id,undefined);
  assert.equal(byId('storageBackup').hidden,true);
  await byId('storageUndoSkipBackupAll').onclick();
  await byId('storageBackup').onclick();await byId('storageTrash').onclick();
  assert.equal(elements.has('storageTrashGate'),false);
  assert.equal(byId('storageTrash').textContent,'移入废纸篓');
  assert.equal(calls.filter(c=>c.action==='trash').every(c=>c.input.token==='valid'),true);
  const final={ok:true,totals:{moved:0,failed:1,bytes:0,unprocessed:0},diagnosticId:'abc123de',
    results:[{id:'video',name:'会议录屏.mp4',status:'failed',reason:'trash_access',restored:true}],failureSummary:[{reason:'trash_access',count:1}]};
  data.trash=()=>new Promise(resolve=>{finishTrash=resolve;});
  const cleanup=byId('storageTrash').onclick();
  assert.equal(byId('storageTrashProgressBar').hidden,true);
  assert.match(byId('storageTrashProgressTitle').textContent,/等待确认移入废纸篓/);
  progress({connectionId:'sample',phase:'trash',total:7209,count:3,moved:2,failed:1,remaining:7206});
  assert.match(byId('storageTrashProgressCounts').textContent,/共 7,209 项 · 已移入 2 项 · 未移动 1 项 · 剩余 7,206 项/);
  assert.equal(byId('storageTrashProgressBar').value,3);
  assert.equal(byId('storageTrash').textContent,'正在移入废纸篓…');
  byId('storageBasketBar').onclick();
  assert.equal(byId('storageTrashProgress').hidden,false);
  finishTrash(final);await cleanup;
  assert.equal(byId('storageTrashProgress').hidden,true);
  byId('storageBasketBar').onclick();
  assert.match(byId('storageReviewBody').children[0].children[1].textContent,/macOS 拒绝访问废纸篓/);
  assert.match(byId('storageReviewBody').children[1].children[1].textContent,/已放回原位置/);
  assert.match(byId('storageReviewNote').textContent,/abc123de/);
  notify({connected:false});assert.equal(byId('storageReviewDialog').hidden,true);assert.equal(byId('storageWorkbench').hidden,true);
  assert.equal(byId('storageConnect').hidden,false);
});

test('conversation lens searches the entire catalog, filters types and paginates',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map((v)=>v[1]);
  const elements=new Map(ids.map(id=>[id,node(id)])), $=id=>elements.get(id);
  const tab=Object.assign(node('button'),{dataset:{storageView:'space'}});
  const mode=Object.assign(node('button'),{dataset:{lensMode:'type'}});$('storageLensModes').append(mode);
  const chats=Array.from({length:520},(_,i)=>({id:`group${i}@chatroom`,name:`日常群 ${i}`,bytes:600-i,count:1}));
  chats[519].name='项目 ＡＢＣ 讨论群';
  chats.push({id:'wxid_nick',name:'项目 ABC 联系人',bytes:75,count:1},{id:'',bytes:1,count:1});
  const called=[];
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:s=>s==='[data-storage-view]'?[tab]:[]},
    Option:class{},window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,input){called.push({action,input});return action==='stats'?{ok:true,scan:{finished:1},chats,breakdown:[],pending:[]}:{ok:true,rows:[]};}}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  tab.onclick();await new Promise(setImmediate);
  assert.equal($('storageBars').children.length,8);
  assert.match($('storageLensPage').textContent,/第 1 \/ 66 页/);
  $('storageLensNext').onclick();
  assert.match($('storageLensPage').textContent,/第 2 \/ 66 页/);
  assert.equal($('storageBars').children[0].children[0].children[0].textContent,'9');
  const query=$('storageLensQuery'), kind=$('storageLensKind');
  query.value='项目 abc';query.oninput();
  assert.equal($('storageBars').children.length,2);
  kind.value='group';kind.onchange();await new Promise(setImmediate);
  assert.match($('storageLensPage').textContent,/第 1 \/ 1 页 · 1 项/);
  assert.equal(called.filter(c=>c.action==='lens').at(-1).input.chat,'group519@chatroom');
  kind.value='contact';kind.onchange();
  assert.equal(called.filter(c=>c.action==='lens').at(-1).input.chat,'wxid_nick');
  query.value='不存在';query.oninput();
  assert.match($('storageBars').children[0].textContent,/没有匹配的会话/);
  assert.match($('storageLensDetail').children[0].textContent,/没有可查看的会话/);
  assert.equal($('storageLensNext').disabled,true);
  mode.onclick();assert.equal($('storageLensSearchTools').hidden,true);assert.equal($('storageLensPager').hidden,true);
});

test('file detail displays unverified historical senders; the list passes the combined scope to bulk keep',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map((v)=>v[1]);
  const elements=new Map(ids.map(id=>[id,node(id)])), $=id=>elements.get(id);
  const sample={id:'pdf',name:'报告.pdf',kind:'document',size:20,links:1,historyEligible:true,history:{chat:'项目群',sender:'小王',sent:1000}};
  const calls=[];let notify;
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{},window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(cb){notify=cb;},
      async wxStorage(action,input){calls.push({action,input});
        if(action==='stats')return {ok:true,scan:{finished:1},historySupported:true,breakdown:[],pending:[]};
        if(action==='list')return {ok:true,total:1,bytes:20,rows:[sample]};
        if(action==='attachment-history-file')return {ok:true,history:{state:'partial'},rows:[{id:'proof',chat:'room',chatName:'项目群',sender:'小王',sent:1000,sizeMatches:true,verified:0}]};
        if(action==='attachment-history-chats')return {ok:true,rows:[{id:'room',name:'项目群'}]};
        if(action==='attachment-history-start')return {ok:true,state:'running'};
        if(action==='keep-scope')return {ok:true,kept:1};
        return {ok:true};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  $('storageAllFiles').onclick();await new Promise(setImmediate);
  $('storageRows').children[0].children[0].onclick();await new Promise(setImmediate);
  assert.equal($('storageSendingHistory').hidden,false);
  const line=$('storageSendingRows').children[0];
  assert.equal(line.children[0].children[0].textContent,'项目群');
  assert.match(line.children[0].children[1].textContent,/小王/);
  assert.match(line.children[1].textContent,/副本未验证/);
  assert.match($('storageSendingNote').textContent,/索引尚未完成/);
  $('storageDetail').close();
  $('storageSender').value='小王';$('storageExtension').value='PDF';$('storageSentFrom').value='2026-11-24';
  $('storageFilters').onchange({target:$('storageSentFrom')});await new Promise(setImmediate);
  const filters=calls.findLast(c=>c.action==='list').input.filters;
  assert.equal(filters.sender,'小王');assert.equal(filters.extension,'PDF');assert.ok(filters.sentFrom>0);
  $('storageDetailSummary').children[1].children[2].onclick();await new Promise(setImmediate);
  const keep=calls.find(c=>c.action==='keep-scope');
  assert.equal(keep.input.filters.sender,'小王');assert.equal(keep.input.filters.sentFrom,filters.sentFrom);
  notify({connectionId:'sample',phase:'attachment-history',state:'paused'});
  assert.equal($('storageAttachmentIndexAction').textContent,'继续索引');
});

test('unavailable scan history offers a retry rather than presenting an empty scan',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const elements=new Map(ids.map(id=>[id,node(id)])), $=id=>elements.get(id);
  let shouldFail=true, requests=[];
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{},window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action){requests.push(action);return shouldFail?{ok:false,code:'index_busy'}:{ok:true,scan:null,breakdown:[],pending:[]};}}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  assert.equal($('storageIntro').hidden,true);
  assert.equal($('storageHistorySpinner').hidden,true);
  assert.equal($('storageHistoryRetry').hidden,false);
  shouldFail=false;await $('storageHistoryRetry').onclick();
  assert.equal($('storageIntro').hidden,false,'the scan desk only appears once the index confirms no prior scan');
  assert.equal($('storageHistoryState').hidden,true);
  assert.deepEqual(requests,['stats','stats']);
});

test('all-filtered selection ignores list paging and opens the automatically prepared basket',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[];
  const sample={id:'file',name:'内测视频.mp4',kind:'video',links:1,size:10};
  let selected=false;
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,input){
        calls.push({action,input});
        if(action==='bulk-select'){selected=true;return {ok:true,selection:{token:'selection-snapshot',total:250,bytes:2500,matches:252}};}
        if(action==='list')return {ok:true,rows:[{...sample,bulkSelected:selected}],total:252};
        if(action==='review')return {ok:true,token:'review-session',items:[{...sample,bulkSelected:true,state:'needs_backup'}],summary:{total:250,ready:0,needs:250,blocked:0}};
        return {ok:true,scan:{finished:1},breakdown:[],pending:[]};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  $('storageAllFiles').onclick();await new Promise(resolve=>setImmediate(resolve));
  const button=$('storageDetailSummary').children[1].children[1];
  assert.equal(button.textContent,'全选当前筛选结果');
  button.onclick();await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  assert.match($('storageSelected').textContent,/250 项/);
  assert.equal($('storageReviewDialog').hidden,false);
  assert.equal(calls.find(c=>c.action==='review').input.bulkToken,'selection-snapshot');
  assert.equal(calls.find(c=>c.action==='review').input.ids.length,0);
  assert.equal($('storageBackup').hidden,false);
});

test('scanner immediately activates, shows real progress and keeps diagnostics on failure',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id);
  $('storageScanSteps').append(...['prepare','scan','hash','publish'].map(step=>Object.assign(node('li'),{dataset:{scanStep:step}})));
  let receive,acceptStart;
  const started=new Promise(resolve=>{acceptStart=resolve;});
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(fn){receive=fn;},
      async wxStorage(action){if(action==='start')return started;return {ok:true};}}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  const run=$('storageScanPrimary').onclick();
  assert.equal($('storageIntro').dataset.active,'true');
  assert.equal($('storageScanTitle').textContent,'正在准备扫描');
  acceptStart({ok:true});await run;
  receive({connectionId:'sample',phase:'hash',count:802,bytes:1024,skipped:2,candidates:100,checked:23,reused:11});
  assert.match($('storageScanDescription').textContent,/23 \/ 100.*11/);
  assert.equal($('storageScanBytes').textContent,'1 KB');
  assert.equal($('storageScanSteps').children[2].attrs['aria-current'],'step');
  receive({connectionId:'sample',phase:'error',step:'hash',code:'index_timeout',count:802});
  assert.equal($('storageIntro').dataset.active,'false');
  assert.equal($('storageScanTitle').textContent,'核对重复未完成');
  assert.match($('storageScanDiagnostic').textContent,/尚无完整扫描结果.*index_timeout/);
  assert.equal($('storageScanPrimary').textContent,'重新扫描');
});

test('rescanning always uses the magnifier and restores the existing view after cancel or completion',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id);
  const calls=[];let receive;
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(fn){receive=fn;},
      async wxStorage(action){calls.push(action);return {ok:true,...(action==='stats'?{scan:{finished:1},breakdown:[],pending:[]}:{} )};}}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  assert.equal($('storageWorkbench').hidden,false);
  assert.equal($('storageIntro').hidden,true);
  const start=$('storageScan').onclick();
  assert.equal($('storageIntro').hidden,false);
  assert.equal($('storageIntro').dataset.active,'true');
  assert.equal($('storageWorkbench').hidden,true);
  assert.equal($('storageCancel').hidden,false);
  await start;
  receive({connectionId:'sample',phase:'hash',count:123,candidates:12,checked:2});
  assert.equal($('storageIntro').dataset.active,'true');
  await $('storageCancel').onclick();
  assert.equal(calls.at(-1),'cancel');
  receive({connectionId:'sample',phase:'canceled'});
  assert.equal($('storageWorkbench').hidden,false);
  await $('storageScan').onclick();
  receive({connectionId:'sample',phase:'publish',count:123});
  assert.equal($('storageIntro').dataset.active,'true');
  assert.equal($('storageCancel').hidden,true);
  receive({connectionId:'sample',phase:'done',count:123});
  assert.equal($('storageIntro').hidden,true);
  assert.equal($('storageWorkbench').hidden,false);
  assert.doesNotMatch(html,/\bid="storageInline(?:Progress|Bar|Step|Count|Cancel)"/);
});

test('file names and source tags are prominent; hover and detail load previews without opening documents',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[];
  const row={id:'doc',name:'项目报价单.xlsx',nameOfChat:'项目交付群',chat:'room',kind:'document',openable:true,links:1,size:8192,time:100};
  let timer=null;
  const ctx=vm.createContext({$,currentPage:'storage',setTimeout:fn=>{timer=fn;return 1;},clearTimeout:()=>{timer=null;},
    document:{createElement:node,querySelectorAll:()=>[]},Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,input){
        calls.push({action,input});
        return {ok:true,...({stats:{scan:{finished:100},breakdown:[{kind:'document',count:1,bytes:8192}],pending:[]},list:{rows:[row],total:1},
          thumbnails:{results:[{id:row.id,url:'data:image/png;base64,AA=='}]}}[action]||{})};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  $('storageDocuments').onclick();await new Promise(resolve=>setImmediate(resolve));
  const file=$('storageRows').children[0], info=file.children[1], link=info.children[0];
  assert.equal(link.textContent,row.name);
  assert.ok(info.children[1].children.some(x=>x.textContent==='XLSX'&&x.className.includes('tone-sheet')));
  assert.ok(info.children[1].children.some(x=>x.textContent===row.nameOfChat));
  link.getBoundingClientRect=()=>({left:90,top:140,bottom:160,right:160});
  link.onmouseenter();await timer();
  assert.equal($('storageHover').hidden,false);
  assert.equal($('storageHoverName').textContent,row.name);
  assert.equal(calls.filter(x=>x.action==='thumbnails').at(-1).input.mode,'detail');
  link.onmouseleave();assert.equal($('storageHover').hidden,true);
  link.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageDetail').open,true);
  assert.equal($('storageLookup').open,false);
  assert.match($('storagePreviewStatus').textContent,/文档缩略预览/);
  assert.equal(calls.some(x=>x.action==='open-document'||x.action==='chat-options'),false);
  await $('storagePreviewButton').onclick();
  assert.equal(calls.at(-1).action,'open-document');
});

test('model results appear only after explicit analysis and do not populate the basket',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[];
  const file={id:'fixture',name:'合同.txt',kind:'document',size:100,links:2,basis:'文件元数据',analysis:{reason:'名字像合同，先核对。',category:'工作资料',decision:'keep'}};
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,input){calls.push({action,input});
        if(action==='intelligence-advice')return {ok:true,model:'测试模型',sent:1,analyzed:1,available:20,nextOffset:12,rows:[file]};
        if(action==='list')return {ok:true,rows:[file],total:1};
        return {ok:true,scan:{finished:1},breakdown:[],pending:[]};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  assert.equal(calls.some(x=>x.action==='intelligence-advice'),false);
  $('storageAdviceKind').value='document';$('storageRunAdvice').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.find(x=>x.action==='intelligence-advice').input.kind,'document');
  assert.match($('storageAdviceStatus').textContent,/测试模型.*1 \/ 1/);
  assert.equal($('storageAdviceResults').children[0].children[1].children[1].textContent,'名字像合同，先核对。');
  assert.equal($('storageSelected').textContent,'还没有选任何文件');
  $('storageAdviceNext').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(x=>x.action==='intelligence-advice').at(-1).input.offset,12);
  $('storageAllFiles').onclick();await new Promise(resolve=>setImmediate(resolve));
  const action=$('storageRows').children[0].children[4].children[0];
  assert.equal(action.textContent,'加入清理篮');assert.equal(action.disabled,false);
});

test('similar comparison reports global request activity; switching direction filters cached results only',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[];
  const refs=['similar','different','unknown'].map(status=>({id:status,name:`${status}.jpg`,status,kind:'image',links:1}));
  let finish, animations=0;
  $('storageFaceWall').animate=()=>{animations++;return {cancel(){}};};
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},window:{
    matchMedia:()=>({matches:false}),bridge:{wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,_input,quiet){calls.push({action,quiet});
        if(action==='stats')return {ok:true,scan:{finished:1},breakdown:[],pending:[]};
        if(action==='reference')return {ok:true,id:'reference',name:'reference.jpg',url:'data:image/png;base64,AAAA'};
        if(action==='similar')return new Promise(resolve=>{finish=resolve;});
        return {ok:true,rows:[]};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  $('storagePickReference').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageRefThumb').src,'data:image/png;base64,AAAA');
  assert.equal($('storageFaceWall').attrs['aria-busy'],'true');
  assert.equal(calls.find(c=>c.action==='similar').quiet,false);
  finish({ok:true,results:refs,total:3,engine:'hash'});await new Promise(resolve=>setImmediate(resolve));
  const wall=$('storageFaceWall');
  assert.equal(wall.attrs['aria-busy'],'false');
  assert.deepEqual(wall.children.map(tile=>tile.children[1].children[0].textContent),['different.jpg','unknown.jpg']);
  $('storageOnly').onclick();
  assert.deepEqual(wall.children.map(tile=>tile.children[1].children[0].textContent),['similar.jpg']);
  assert.equal($('storageFaceBulk').hidden,true);
  $('storageExclude').onclick();
  assert.equal(animations,2);
  assert.equal(calls.filter(c=>c.action==='similar').length,1);
});

test('file detail facets support multi-select, exclusion, and same-scope cross-page selection',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[];
  const sample={id:'file',name:'会议.mp4',kind:'video',links:1,size:10};
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:()=>[]},window:{bridge:{
    wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
    async wxStorage(action,input){calls.push({action,input});
      if(action==='stats')return {ok:true,scan:{finished:1},breakdown:[],pending:[],chats:[{id:'room',name:'项目群'}]};
      if(action==='list')return {ok:true,rows:[sample],total:300};
      if(action==='bulk-select')return {ok:true,selection:{token:'bulk',total:200,matches:300}};
      return {ok:false};
    }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  $('storageAllFiles').onclick();await new Promise(resolve=>setImmediate(resolve));
  function toggle(key,index){
    const input=$(`storage${key}Facet`).children.at(-1).children[index].children[0];input.checked=true;input.onchange();
  }
  toggle('Kind',0);toggle('Kind',2);
  toggle('Chat',0);toggle('Chat',1);
  const reverse=$('storageChatFacet').children[0].children[0].children[0];reverse.checked=true;reverse.onchange();
  toggle('Verdict',0);toggle('Verdict',1);
  assert.equal($('storageRows').inert,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageRows').inert,false);
  const scope=calls.filter(c=>c.action==='list').at(-1).input.filters;
  const payload=JSON.parse(JSON.stringify(scope));
  assert.deepEqual(payload.kindSet,{values:['image','document'],exclude:false});
  assert.deepEqual(payload.chatSet,{values:[null,'room'],exclude:true});
  assert.deepEqual(payload.verdictSet,{values:['candidate','check'],exclude:false});
  assert.match($('storageChatFacetLabel').textContent,/排除 2 项/);
  $('storageDetailSummary').children[1].children[1].onclick();
  assert.equal(calls.find(c=>c.action==='bulk-select').input.filters,scope);
  await new Promise(resolve=>setImmediate(resolve));
  $('storageReset').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.action==='list').at(-1).input.filters.chatSet,undefined);
});

test('storage UX upgrades: largeOld card, duplicate keep-one-select-extras, lens attach hint, explicit AI batch actions, and list export',async()=>{
  const ids=[...html.matchAll(/\bid="(storage[^"]+)"/g)].map(v=>v[1]);
  const nodes=new Map(ids.map(id=>[id,node(id)])), $=id=>nodes.get(id), calls=[], copied=[];
  const tabs=['overview','space','advice','similar'].map(v=>Object.assign(node('button'),{dataset:{storageView:v}}));
  const dupKeep={id:'dup-1',name:'原图_带会话.jpg',kind:'image',size:4096,allocated:4096,time:200,links:1,digest:'abcd1234',chat:'room1',nameOfChat:'核心群'};
  const dupExtra={id:'dup-2',name:'副本_重复.jpg',kind:'image',size:4096,allocated:4096,time:100,links:1,digest:'abcd1234'};
  const aiKeep={id:'ai-keep',name:'发票.pdf',kind:'document',size:1024,links:1,basis:'文件名',analysis:{decision:'keep',reason:'报销凭证',category:'票据'}};
  const aiRev={id:'ai-rev',name:'旧广告.jpg',kind:'image',size:2048,links:1,basis:'文件名',analysis:{decision:'review',reason:'疑为群广告',category:'临时图'}};
  const ctx=vm.createContext({$,currentPage:'storage',document:{createElement:node,querySelectorAll:s=>s==='[data-storage-view]'?tabs:[]},
    Option:class{constructor(name,value){this.name=name;this.value=value;}},
    window:{bridge:{
      copyText:async(text)=>{copied.push(text);},
      wxStatus:async()=>({connected:true,connectionId:'sample'}),onWxStatus(){},onWxStorageProgress(){},
      async wxStorage(action,input){
        calls.push({action,input});
        if(action==='stats')return {ok:true,scan:{finished:100},historySupported:true,breakdown:[{kind:'image',count:2,bytes:8192}],groups:{files:2,candidates:0,large:104857600},chats:[{id:'',bytes:4096,count:1},{id:'room1',name:'核心群',bytes:4096,count:1}],pending:[]};
        if(action==='attachment-history-start')return {ok:true,state:'paused',finished:1,total:5,scanned:10};
        if(action==='attachment-history-chats')return {ok:true,rows:[]};
        if(action==='list')return {ok:true,rows:[dupKeep,dupExtra],total:2,bytes:8192};
        if(action==='intelligence-advice')return {ok:true,model:'测试模型',sent:2,analyzed:2,available:2,nextOffset:null,rows:[aiKeep,aiRev]};
        if(action==='keep-scope')return {ok:true,kept:input.filters.ids.length};
        if(action==='lens')return {ok:true,rows:[]};
        if(action==='review')return {ok:true,token:'rev-1',items:[{...dupExtra,state:'needs_backup'}],summary:{total:1,ready:0,needs:1,blocked:0}};
        return {ok:true};
      }}}});
  await vm.runInContext(js+'\nbindWechatStorage(); ensureWechatStorage()',ctx);
  assert.equal($('storageLargeBytes').textContent,'100 MB');

  tabs[1].onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageLensAttachHint').hidden,false);

  $('storageRunAdvice').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageAdviceBatch').hidden,false);
  assert.equal($('storageSelected').textContent,'还没有选任何文件','explicit batch required before selecting basket');
  await $('storageAdviceKeepAll').onclick();
  assert.deepEqual(calls.find(c=>c.action==='keep-scope').input.filters.ids,['ai-keep']);
  await $('storageAdviceQueueReview').onclick();
  assert.match($('storageSelected').textContent,/已选 1 项/);

  $('storageClear').onclick();await new Promise(resolve=>setImmediate(resolve));
  $('storageCategories').children[1].onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageDupBar').hidden,false);
  assert.match($('storageDupNote').textContent,/1 组重复图片/);
  await $('storageDupSelectExtras').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.match($('storageSelected').textContent,/已选 1 项/);

  await $('storageExportList').onclick();
  assert.match(copied[0],/原图_带会话\.jpg/);
  assert.match(copied[0],/副本_重复\.jpg/);

  $('storageBasketBar').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('storageTrash').hidden,false);
  assert.match($('storageReviewNote').textContent,/可直接移入废纸篓/);
});
