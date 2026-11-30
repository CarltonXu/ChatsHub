'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const read=(file)=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');

test('preload reports foreground start and completion without data or IPC signature changes',async()=>{
  let bridge;
  const requests=[], events=[];
  vm.runInNewContext(read('preload.js'),{process:{platform:'darwin'},require(name){
    if(name!=='electron')return require(path.join(__dirname,'..',name));
    return {contextBridge:{exposeInMainWorld(_name,api){bridge=api;}},ipcRenderer:{invoke(channel,...args){
      return new Promise((resolve,reject)=>requests.push({channel,args,resolve,reject}));
    }}};
  }});
  bridge.onRequestActivity((event)=>events.push({...event}));
  const query=bridge.wxStorage('list',{q:'private'});
  const api=bridge.testApi({token:'secret'});
  const polling=bridge.getMessages('private',20,0,true);
  const thumbnail=bridge.wxStorage('thumbnails',{ids:['private']});
  const scan=bridge.wxStorage('start',{});
  assert.deepEqual(events,[{id:1,kind:'storage-list',pending:true},{id:2,kind:'test-api',pending:true}]);
  assert.deepEqual(requests[2].args,['private',20,0,true]);
  assert.deepEqual(requests[0].args,['list',{q:'private'}]);
  requests[1].reject(new Error('failed'));await assert.rejects(api,/failed/);
  requests[0].resolve({data:'private'});await query;
  for(const request of requests.slice(2))request.resolve({ok:true});
  await Promise.all([polling,thumbnail,scan]);
  assert.deepEqual(events.slice(2),[{id:2,pending:false},{id:1,pending:false}]);
});

function node(id='',selectors=[]){
  return {id,children:[],attrs:{},hidden:false,parent:null,selectors,
    append(child){this.children.push(child);child.parent=this;},
    getClientRects(){return this.hidden || this.parent&&!this.parent.getClientRects().length ? [] : [{}];},
    hasAttribute(name){return Object.hasOwn(this.attrs,name);},
    querySelectorAll(query){return this.children.flatMap(child=>[...(child.matches(query)?[child]:[]),...child.querySelectorAll(query)]);},
    setAttribute(name,value){this.attrs[name]=value;},removeAttribute(name){delete this.attrs[name];},
    matches(query){return query.split(', ').some(key=>selectors.includes(key));},
    closest(query){return this.matches(query)?this:this.parent?.closest(query);},
    querySelector(query){for(const child of this.children){const hit=child.matches(query)?child:child.querySelector(query);if(hit)return hit;}return null;},
    classList:{add(){}}};
}

test('loading covers only each result region and clears overlapping and closed-dialog requests',()=>{
  const page=node('page'), controls=node('controls'), modal=node('search',['dialog']);
  const region=()=>node('', ['.request-region']);
  const listRegion=region(), threadRegion=region(), modalRegion=region();
  const rows=node('storageRows'), messages=node('messageList'), search=node('wxSearchResults');
  page.append(controls);page.append(listRegion);page.append(threadRegion);modal.append(modalRegion);
  listRegion.append(rows);threadRegion.append(messages);modalRegion.append(search);
  modal.hidden=true;
  const template={content:{firstElementChild:{cloneNode(){
    const feedback=node('', ['.request-feedback']);feedback.hidden=true;
    feedback.append(node('', ['.request-feedback-label']));return feedback;
  }}}};
  const ids={storageRows:rows,messageList:messages,wxSearchResults:search,requestActivityTemplate:template};
  let receive, close, now=0, next=0;
  const timers=new Map();
  const tick=(ms)=>{
    const until=now+ms;
    for(;;){const item=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!item||item[1].at>until)break;
      timers.delete(item[0]);now=item[1].at;item[1].fn();}
    now=until;
  };
  vm.runInNewContext(read('renderer/request-activity.js'),{
    window:{bridge:{onRequestActivity(fn){receive=fn;}}},
    document:{getElementById:id=>ids[id],addEventListener:(_event,fn)=>{close=fn;}},
    performance:{now:()=>now},setTimeout:(fn,ms)=>{timers.set(++next,{fn,at:now+ms});return next;},clearTimeout:id=>timers.delete(id),
  });
  const start=(id,kind='storage-list')=>receive({id,kind,pending:true});
  const end=id=>receive({id,pending:false});
  start(1);const feedback=listRegion.children[1];
  assert.equal(rows.attrs['aria-busy'],'true');assert.equal(feedback.hidden,true);
  tick(30);end(1);tick(180);assert.equal(feedback.hidden,true);
  start(2);tick(180);assert.equal(feedback.hidden,false);assert.match(feedback.children[0].textContent,/加载文件列表/);
  start(3);start(4,'get-messages');tick(180);
  const threadOverlay=threadRegion.children[1];assert.equal(threadOverlay.hidden,false);
  assert.equal(controls.children.length,0);assert.equal(page.children.length,3);
  end(4);end(3);tick(300);
  assert.equal(threadOverlay.hidden,true);assert.equal(feedback.hidden,false);assert.equal(rows.attrs['aria-busy'],'true');
  end(2);tick(0);assert.equal(feedback.hidden,true);assert.equal(rows.attrs['aria-busy'],undefined);
  start(5,'wx-search');assert.equal(modalRegion.children.length,1); // hidden dialogs never receive new feedback
  modal.hidden=false;modal.open=true;start(6,'wx-search');tick(180);
  const searchOverlay=modalRegion.children[1];assert.equal(searchOverlay.hidden,false);
  modal.open=false;close({target:modal});assert.equal(searchOverlay.hidden,true);
  end(6);tick(300);assert.equal(searchOverlay.hidden,true);assert.equal(search.attrs['aria-busy'],undefined);
});

test('the loading visual has no window or pane-wide backdrop',()=>{
  const html=read('renderer/index.html'), css=read('renderer/styles.css');
  const template=html.match(/<template id="requestActivityTemplate">([\s\S]*?)<\/template>/)[1];
  assert.match(template,/<div class="request-feedback" role="status"/);
  assert.doesNotMatch(template,/request-overlay/);
  const feedback=css.match(/^\.request-feedback\s*\{([^}]+)\}/m)[1];
  assert.match(feedback,/position:\s*absolute/);
  assert.match(feedback,/width:\s*fit-content/);
  assert.doesNotMatch(feedback,/\binset\s*:|backdrop-filter|(?:min-)?height\s*:\s*100%/);
});
