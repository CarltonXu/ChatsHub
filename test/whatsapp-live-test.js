'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {embeddedSender, resolveWhatsAppSender}=require('../src/whatsapp/sender-identity');
const renderer=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
const between=(a,b)=>renderer.slice(renderer.indexOf(a),renderer.indexOf(b));
const functions=between('function waDisplayName','function formatMessageText')+between('function mergeWhatsAppMessage','async function loadThreadImage')+between('async function refreshLiveData','// ---- API 页');
const message=(id,timestamp,senderName=null)=>({id,timestamp,senderName,author:'900@lid',body:id});

test('group names can come from the message, contact records or a verified library alias, never from the group ID',async()=>{
  const group={from:'234@g.us',author:null,rawData:{id:{participant:{_serialized:'900@lid'}},notifyName:'成员昵称'}};
  assert.deepEqual(embeddedSender(group),{id:'900@lid',name:'成员昵称',number:null});
  assert.deepEqual(embeddedSender({from:'234@g.us'}),{id:null,name:null,number:null});
  const noContact={getContactById:async()=>{throw Error('not found');}};
  assert.equal((await resolveWhatsAppSender(noContact,group,new Map())).name,'成员昵称');
  const viaAlias={getContactById:async id=>id.endsWith('@lid')?null:{name:'通讯录备注',id},getContactLidAndPhone:async()=>[{lid:'900@lid',pn:'123456789@c.us'}]};
  assert.equal((await resolveWhatsAppSender(viaAlias,{from:'234@g.us',author:'900@lid'},new Map())).name,'通讯录备注');
  assert.equal((await resolveWhatsAppSender(viaAlias,{from:'234@g.us',author:'900@lid'},new Map(),false)).number,null);
});

test('live deltas render before an index request, preserve names and advance the history cursor once',async()=>{
  const renders=[];let complete;
  const ctx=vm.createContext({renders,original:message('old',1,'本机备注'),fresh:message('new',2),refreshChats:()=>new Promise(r=>{complete=r;}),
    loadMessages:()=>{},unreadSnapshot:()=>null,coversUnreadSnapshot:()=>false,updateThreadJumps(){},document:{hidden:false}});
  vm.runInContext(`let livePending=null,liveRefreshing=false,currentState='ready',currentPage='chats',chatRequest=null,threadLoading=false,threadContext=false,currentChatId='group',currentChat={id:'group'},currentMessages=[original],waHistoryOffset=1,latestStatus={readyAt:'a'},waViewedUnread;
function renderMessages(){renders.push(currentMessages.map(m=>m.senderName));}
${functions}`,ctx);
  const running=vm.runInContext("refreshLiveData({chatIds:['group'],deltas:[{chatId:'group',item:fresh}]})",ctx);
  assert.equal(JSON.stringify(renders),JSON.stringify([['本机备注','本机备注']]));
  assert.equal(vm.runInContext('waHistoryOffset',ctx),2);
  complete();await running;
  assert.equal(vm.runInContext('senderLabel({author:"900@lid"},"群名",true)',ctx),'未提供昵称的成员');
});

test('a desktop index update reloads the active thread only when its latest message changes', async () => {
  const loaded = [];
  const ctx = vm.createContext({ loaded,
    loadMessages: async (chat, live) => loaded.push([chat.lastMessageId, live]),
    $: () => ({ hidden: false }), document: { hidden: false },
  });
  vm.runInContext(`
    let livePending=null,liveRefreshing=false,currentState='ready',currentPage='chats',chatRequest=null,threadLoading=false,threadContext=false;
    let currentChatId='group',currentChat={id:'group',lastMessageId:'1',lastMessageTime:10},nextId='1',currentMessages=[];
    const latestStatus={readyAt:'a',source:'desktop'};
    async function refreshChats(){currentChat={...currentChat,lastMessageId:nextId};}
    ${functions}
  `, ctx);
  await vm.runInContext(`refreshLiveData({ indexOnly: true })`, ctx);
  assert.deepEqual(loaded, []);
  await vm.runInContext(`nextId='2'; refreshLiveData({ indexOnly: true })`, ctx);
  assert.deepEqual(loaded, [['2', true]]);
  await vm.runInContext(`threadContext=true; nextId='3'; refreshLiveData({ indexOnly: true })`, ctx);
  assert.deepEqual(loaded, [['2', true]], 'the search-result view is not displaced by a live update');
});

test('lightweight live window checks additional pages after a burst and gives up safely when the old edge is not found',async()=>{
  const calls=[];
  const ctx=vm.createContext({old:message('old',1),fresh:message('new',3),read:async(limit,offset)=>{calls.push([limit,offset]);return {ok:true,messages:offset?[message('old',1)]:[message('new',3)]};}});
  vm.runInContext(functions,ctx);
  const r=await vm.runInContext('readWhatsAppLiveWindow(read,[old],()=>true)',ctx);
  assert.deepEqual(calls,[[50,undefined],[100,1]]);
  assert.equal(r.contiguous,true);
  assert.equal(Array.from(r.messages,m=>m.id).join(','),'old,new');
  const unconnected=await vm.runInContext('readWhatsAppLiveWindow(async()=>({ok:true,messages:[fresh],complete:true}),[old],()=>true)',ctx);
  assert.equal(unconnected.contiguous,false);
});

test('formatMessageText resolves @mentions with invisible directional marks and renderThreadSubtitle builds group count header',()=>{
  const formatSnippet=between('function escapeRegExp','// ---- 页面切换');
  const ctx=vm.createContext({escapeHtml:(s)=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')});
  vm.runInContext(formatSnippet,ctx);
  const formatted=vm.runInContext('formatMessageText("Hi @\\u2068900111222\\u2069 和 @800222", [{id:"900111222@lid",name:"张伟 (工号88)"},{id:"800222",name:"Alex"}])',ctx);
  assert.equal(formatted,'Hi @张伟 (工号88) 和 @Alex');

  const {renderThreadSubtitle}=require('../renderer/shared-tools');
  const makeNode=(tag)=>({tag,attrs:{},classList:{vals:new Set(),add(c){this.vals.add(c);},remove(c){this.vals.delete(c);}},
    children:[],textContent:'',setAttribute(k,v){this.attrs[k]=v;},appendChild(c){this.children.push(c);},
    replaceChildren(...items){this.children=items;},get ownerDocument(){return doc;}});
  const doc={createElementNS:(_ns,tag)=>makeNode(tag),createElement:(tag)=>makeNode(tag)};
  const el=makeNode('p');
  renderThreadSubtitle(el,{isGroup:true,count:24,label:'群聊 · 只读记录'});
  assert.equal(el.classList.vals.has('thread-subtitle-group'),true);
  assert.equal(el.children[0].children[0].tag,'svg');
  assert.equal(el.children[0].children[1].textContent,'24 人');
  assert.equal(el.children[1].textContent,'· 群聊 · 只读记录');
  renderThreadSubtitle(el,{isGroup:false,label:'单聊 · 只读记录'});
  assert.equal(el.classList.vals.has('thread-subtitle-group'),false);
  assert.equal(el.textContent,'单聊 · 只读记录');
});
