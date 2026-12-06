'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { catalog, buildCatalogRequest } = require('../src/api/api-catalog');
const markup = fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
const js = fs.readFileSync(require.resolve('../renderer/api-workbench.js'),'utf8');

function element(text = '') {
  return { textContent:text, value:'', dataset:{}, attributes:{}, children:[], events:{}, open:false,
    append(...nodes) {this.children.push(...nodes);}, replaceChildren(...nodes) {this.children=nodes;},
    setAttribute(key,value) {this.attributes[key]=value;}, addEventListener(key,cb) {this.events[key]=cb;},
    showModal() {this.open=true;}, close() {this.open=false; this.events.close?.();}, focus() {this.focused=true;},
  };
}
async function main() {
  const elements = new Map([...markup.matchAll(/\sid="([^"]+)"/g)].map(([,id])=>[id,element()]));
  const get = (id) => elements.get(id);
  assert.match(markup,/<button form="apiConsoleForm" type="submit"[^>]+id="apiConsoleRun"/);
  assert.doesNotMatch(markup,/<details id="apiConsoleExample" open/);
  const viewport={matches:true};
  let settle, copied, sent=0, onAddress, inspected, lastRequest;
  const bridge={apiCatalog:catalog,compileApiRequest:buildCatalogRequest,copyText:async(text)=>{copied=text;},testApi:request=>{lastRequest=request;sent++;return new Promise((resolve)=>{settle=resolve;});}};
  const window={bridge,matchMedia:()=>viewport,chatshubApiBaseUrl:'http://127.0.0.1:7001',addEventListener(_name,fn){onAddress=fn;},showApiAudit(id){inspected=id;}};
  vm.runInNewContext(js+'\nbuildApiWorkbench();',{
    document:{getElementById:get,createElement:()=>element()},window,
    Option:class {constructor(text,value){this.text=text;this.value=value;}},URLSearchParams,
  });
  assert.deepEqual(get('apiEndpointList').children.map(row=>row.children[1].children[0].textContent),['最近活跃会话','查找联系人与群','查找群聊','解析会话标识','群成员快照']);
  get('apiCategories').children.find(({textContent})=>textContent==='导出与报告').onclick();
  assert.deepEqual(get('apiEndpointList').children.map(row=>row.children[1].children[0].textContent),['导出会话','导出群聊','会话证据底稿']);
  get('apiCatalogSearch').value='voice-transcribe';
  get('apiCatalogSearch').events.input?.();
  assert.deepEqual(get('apiEndpointList').children.map(row=>row.children[1].children[0].textContent),['语音转写']);
  get('apiCatalogSearch').value='';
  get('apiCatalogSearch').events.input?.();
  get('apiCategories').children.find(({textContent})=>textContent==='系统与能力').onclick();
  const open = () => get('apiEndpointList').children[0].children[2].onclick();
  open();
  assert.equal(get('apiConsole').dataset.panel,'request');
  assert.equal(get('apiConsoleMethod').textContent,'GET');
  assert.equal(get('apiConsolePath').textContent,'/health');
  assert.equal(get('apiConsoleExample').open,false);
  assert.equal(sent,0,'opening the console does not execute an API request');
  await get('apiConsoleCopy').onclick();
  assert.match(copied,/127\.0\.0\.1:7001\/health/);
  window.chatshubApiBaseUrl='http://[::1]:7443'; onAddress();
  await get('apiConsoleCopy').onclick();
  assert.match(copied,/\[::1\]:7443\/health/);
  assert.doesNotMatch(copied,/7001|Authorization/);
  assert.match(get('apiConsoleCopyNote').textContent,/复制/);
  assert.equal(get('apiConsoleRunNote').textContent,'');
  const pending=get('apiConsoleForm').onsubmit({preventDefault(){}});
  assert.equal(get('apiConsole').dataset.panel,'response');
  assert.equal(get('apiConsoleResponseView').attributes['aria-pressed'],'true');
  assert.equal(get('apiConsoleRun').disabled,true);
  assert.equal(get('apiConsoleStatus').textContent,'请求中…');
  settle({ok:true,status:200,elapsed:15,body:'{"ok":true}',truncated:true,nextOffset:'20',requestId:'3b35f077-9801-4f3f-9321-108c2d287b93'});
  await pending;
  assert.equal(get('apiConsoleStatus').textContent,'HTTP 200');
  assert.equal(get('apiConsoleElapsed').textContent,'15 ms');
  assert.match(get('apiConsoleRunNote').textContent,/80 KiB.*20/);
  assert.equal(get('apiConsoleRun').disabled,false);
  assert.equal(get('apiConsoleCopyResult').hidden,false);
  await get('apiConsoleCopyResult').onclick();
  assert.equal(copied,'{"ok":true}');
  get('apiConsoleRequestView').onclick();
  assert.equal(get('apiConsole').dataset.panel,'request');
  assert.equal(get('apiConsoleOpenAudit').hidden,false);
  get('apiConsoleOpenAudit').onclick();
  assert.equal(get('apiConsole').open,false);
  assert.equal(inspected,'3b35f077-9801-4f3f-9321-108c2d287b93');
  viewport.matches=false;
  open();
  const again=get('apiConsoleForm').onsubmit({preventDefault(){}});
  assert.equal(get('apiConsole').dataset.panel,'request','wide panel does not change its view');
  get('apiConsole').close();
  settle({ok:true,status:200,elapsed:18,body:'stale response'});
  await again;
  assert.equal(get('apiConsoleResult').textContent,'');
  get('apiCategories').children.find(({textContent})=>textContent==='消息与检索').onclick();
  get('apiEndpointList').children[1].children[2].onclick();
  const first=get('apiConsoleForm').onsubmit({preventDefault(){}});
  settle({ok:true,body:JSON.stringify({hits:[],nextCursor:'fixture-cursor',coverage:{scanned:3000,state:'in_progress'}})});
  await first;
  assert.match(get('apiConsoleRunNote').textContent,/3,000.*本批未命中/);
  assert.equal(get('apiConsoleNextCursor').hidden,false);
  const previous=sent;
  get('apiConsoleNextCursor').onclick();
  assert.equal(sent,previous+1);
  assert.deepEqual(JSON.parse(lastRequest.payload),{cursor:'fixture-cursor'});
  settle({ok:true,body:JSON.stringify({hits:[],nextCursor:null,coverage:{scanned:8100,state:'complete'}})});
  await new Promise(setImmediate);
  assert.match(get('apiConsoleRunNote').textContent,/8,100.*已搜索完/);
  assert.equal(get('apiConsoleNextCursor').hidden,true);
  console.log('API console UI: folded cURL, explicit submit, narrow response switch, independent receipt fields and stale-response cleanup.');
}
main().catch((error)=>{console.error(error);process.exitCode=1;});
