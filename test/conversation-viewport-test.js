'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const read=(file)=>fs.readFileSync(path.join(__dirname,'../renderer',file),'utf8');
const source=read('wechat-ui.js');
const wxThread=source.slice(source.indexOf('  function rememberThread'),source.indexOf('  function messageBubble'));

function fixture(respond){
  const controls=new Map(), threadCache=new Map();
  const $=id=>{if(!controls.has(id))controls.set(id,{value:''});return controls.get(id);};
  const stream={children:[],clientHeight:100,top:0,
    get firstElementChild(){return this.children[0];},
    get scrollHeight(){return this.children.length*20;},
    get scrollTop(){return this.top;},set scrollTop(n){this.top=Math.max(0,Math.min(n,this.scrollHeight-this.clientHeight));},
    replaceChildren(){this.children=[];this.top=0;},append(...nodes){this.children.push(...nodes);},
    prepend(fragment){this.children.unshift(...fragment.nodes);},insertBefore(node,cursor){this.children.splice(this.children.indexOf(cursor),0,node);}
  };
  const ctx=vm.createContext({resolveWechatRecalls:require('../renderer/wechat-recall').resolveWechatRecalls,stream,stack:stream,edge:{pause(){},follow(){stream.scrollTop=stream.scrollHeight;}},threadCache,$,performance:{now:()=>0},console:{info(){},error(){}},
    wx:{classList:{add(){}}},wxRows:new Map(),unreadSnapshot(){},coversUnreadSnapshot(){return false;},
    applyMessageFilter(){},applyChatsFilter(){},reconcileActiveChat(){},clearMedia(){},setAvatar(){},hydrateThreadAvatars(){},updateLatestJump(){},
    document:{createDocumentFragment(){return {nodes:[],append(node){this.nodes.push(node);}};}},
    window:{bridge:{wxMessages:async(id,offset)=>respond(id,offset)}}});
  vm.runInContext(`let status={connected:true,connectionId:'test'}, messageRun=0, viewedUnread, loadingThread, retryOffset, selected, nextMessage, liveQueued=false, historyWindow=false, seen=new Map();
  function messageBubble(_chat,m){seen.set(m.id,m);return {dataset:{timestamp:String(m.timestamp),messageId:m.id},remove(){stream.children.splice(stream.children.indexOf(this),1);},get nextElementSibling(){return stream.children[stream.children.indexOf(this)+1];}};}
  ${wxThread}`,ctx);
  return {open:(chat,offset=0)=>vm.runInContext(`thread({id:${JSON.stringify(chat)}},${offset})`,ctx),stream,$,threadCache};
}
const messages=(chat,from,to)=>Array.from({length:to-from+1},(_,i)=>({id:`${chat}-${from+i}`,timestamp:from+i}));
const page=(chat,from,to,nextOffset=null)=>({ok:true,messages:messages(chat,from,to),nextOffset});
const ids=(stream)=>Array.from(stream.children,(node)=>node.dataset.messageId);
const atLatest=(stream)=>assert.equal(stream.scrollTop,stream.scrollHeight-stream.clientHeight);

test('WeChat reopens cached chats at newest and keeps the viewport when loading older rows',async()=>{
  let opened=0;
  const f=fixture((chat,offset)=>chat==='b'?page('b',1,12):offset?page('a',1,10):++opened===1?page('a',11,30,20):page('a',12,31,20));
  await f.open('a');atLatest(f.stream);
  f.stream.scrollTop=60;await f.open('a',20);
  assert.equal(f.stream.scrollTop,260,'prepending older rows keeps the same visible message');
  f.stream.scrollTop=20;await f.open('b');atLatest(f.stream);
  await f.open('a');atLatest(f.stream);assert.equal(ids(f.stream).at(-1),'a-31');
  f.stream.scrollTop=10;f.$('wxMessageSearch').value='old query';await f.open('a');
  atLatest(f.stream);assert.equal(f.$('wxMessageSearch').value,'');
});

test('WeChat cache keeps the newest 500 rows instead of the old viewport; a disjoint page replaces the cache',async()=>{
  let newest=0;
  const f=fixture((chat,offset)=>chat==='b'?page('b',1,12):offset===20?page('a',1,580):offset?{ok:false}:++newest===1?page('a',581,600,20):page('a',1000,1019,21));
  await f.open('a');f.stream.scrollTop=0;await f.open('a',20);f.stream.scrollTop=0;await f.open('b');
  const cached=f.threadCache.get('test:a').messages;
  assert.equal(cached.length,500);assert.equal(cached[0].id,'a-101');assert.equal(cached.at(-1).id,'a-600');
  await f.open('a');atLatest(f.stream);assert.deepEqual(ids(f.stream),messages('a',1000,1019).map(m=>m.id));
});

test('a newer recall notice removes only its original and not a resend',async()=>{
  const original={id:'original',timestamp:1,recallIdentity:{server:'target'},body:'原内容'};
  const notice={id:'notice',timestamp:2,type:'revoked',recallTarget:'target',body:'You recalled a message'};
  const resend={id:'resend',timestamp:3,recallIdentity:{server:'new'},body:original.body};
  const f=fixture((_chat,offset)=>({ok:true,nextOffset:null,messages:offset?[original]:[notice,resend]}));
  await f.open('group');await f.open('group',1);
  assert.deepEqual(f.stream.children.map(node=>node.dataset.messageId),['notice','resend']);
});

test('WhatsApp initial and cached refreshes go newest; live refresh can preserve reading position',async()=>{
  const wa=read('renderer.js');
  const load=wa.slice(wa.indexOf('async function readWhatsAppLiveWindow'),wa.indexOf('async function loadThreadImage'))+wa.slice(wa.indexOf('async function loadMessages'),wa.indexOf('async function refreshLiveData'));
  const controls=new Map(), renders=[];
  const ctx=vm.createContext({renders,$:id=>{
    if(!controls.has(id))controls.set(id,{value:'',classList:{toggle(){}}});return controls.get(id);
  },setAvatar(){},updateThreadCoverage(){},showThreadNotice(){},updateThreadJumps(){},unreadSnapshot(){},coversUnreadSnapshot(){return false;},
    mergeThread:(older,newer)=>[...older,...newer],window:{bridge:{cachedThread:async()=>messages('a',1,8),getMessages:async()=>page('a',7,12)}}});
  vm.runInContext(`let messageRequest=0,currentState='ready',threadLoading,waViewedUnread,currentMessages=[],threadComplete,
    waHistoryOffset,waHistoryFailed,waHistoryLimited,threadContext,focusedMessageId,currentThreadCached,currentChatIsGroup,waMessageEdge={pause(){}},
    currentChatName='a',threadStage,currentChat={id:'a'},livePending,latestStatus={cache:{available:true}};
    function renderMessages(options){renders.push(!!options?.preserve);}
    ${load}`,ctx);
  await vm.runInContext('loadMessages(currentChat)',ctx);
  await vm.runInContext('loadMessages(currentChat,true)',ctx);
  assert.deepEqual(renders,[false,false,true]);
});

test('newest alignment follows delayed media and viewport resizing, but not after scrolling into history',()=>{
  const script=read('message-edge.js');
  const listeners={}, watched=[];
  let resize, updates=0, allowResume=true;
  const viewport={scrollHeight:900,clientHeight:0,scrollTop:0,addEventListener(name,fn){listeners[name]=fn;}};
  const stack={};
  const ctx=vm.createContext({viewport,stack,update:()=>updates++,canResume:()=>allowResume,
    ResizeObserver:class{constructor(fn){resize=fn;}observe(node){watched.push(node);}}});
  vm.runInContext(`${script}\nconst edge=bindLatestMessageEdge(viewport,stack,update,canResume);edge.follow();`,ctx);
  assert.deepEqual(watched,[viewport,stack]);
  assert.equal(viewport.scrollTop,0,'hidden pane waits for layout');
  viewport.clientHeight=350;resize();assert.equal(viewport.scrollTop,550);
  viewport.scrollHeight=1180;resize();assert.equal(viewport.scrollTop,830,'late media expansion stays at newest');
  viewport.scrollTop=500;listeners.scroll();
  viewport.scrollHeight=1300;resize();assert.equal(viewport.scrollTop,500,'scrollbar or touch scroll releases newest alignment');
  viewport.scrollTop=950;listeners.scroll();
  viewport.scrollHeight=1450;resize();assert.equal(viewport.scrollTop,1100,'returning to the bottom resumes alignment');
  listeners.wheel({deltaY:-10});viewport.scrollHeight=1510;resize();assert.equal(viewport.scrollTop,1100);
  allowResume=false;viewport.scrollTop=1160;listeners.scroll();
  viewport.scrollHeight=1600;resize();assert.equal(viewport.scrollTop,1160,'filtered results or a historical hit do not resume automatic following');
  assert.ok(updates>0);
});

test('WhatsApp defaults to the first shown conversation and replaces a previous selection only on platform switches',()=>{
  const js=read('renderer.js');
  const source=js.slice(js.indexOf('function openFirstWhatsAppChat'),js.indexOf('function openChat('));
  const {firstConversationInList,conversationKind}=require('../renderer/conversation-list');
  const opened=[], workspace={hidden:true};
  const ctx=vm.createContext({opened,workspace,firstConversationInList,conversationKind,conversationListView:()=> 'grouped',waUnreadFor:()=>0,$:()=>workspace,window:{matchMedia:()=>({matches:false})}});
  vm.runInContext(`let currentPage='chats',currentState='ready',currentChatId=null,chatSearchQuery='',waExpansion=new Map();
    let allChats=[{id:'contact',name:'联系人'},{id:'group@g.us',name:'首个可见群聊'}];
    let redraws=0;
    function renderChatList(){redraws++;}
    function openChat(chat,id,ref,reveal){currentChatId=chat.id;opened.push([chat.id,reveal]);}
    ${source}
    openFirstWhatsAppChat();workspace.hidden=false;openFirstWhatsAppChat();openFirstWhatsAppChat();
    currentChatId='contact';openFirstWhatsAppChat(true);
    waExpansion.set('group',false);waExpansion.set('contact',false);openFirstWhatsAppChat(true);
    if(redraws!==1||waExpansion.get('group')!==true)throw Error('collapsed fallback not revealed');`,ctx);
  assert.equal(JSON.stringify(opened),JSON.stringify([['group@g.us',true],['group@g.us',true],['group@g.us',true]]));
});

test('conversation modes put unread from every category on top or flatten by activity, without duplicates', () => {
  const { arrangeConversations, firstConversationInList } = require('../renderer/conversation-list');
  const rows = [
    { id: 'group@chatroom', lastMessageTime: 10, unreadCount: 2 },
    { id: 'gh_channel', lastMessageTime: 20, unreadCount: 1 },
    { id: 'contact', lastMessageTime: 30, unreadCount: 4 },
    { id: 'recent-read', lastMessageTime: 40, unreadCount: 0 },
  ];
  const unreadFor = (row) => row.unreadCount;
  const keys = (entries) => entries.map((entry) => entry.id);
  const grouped = arrangeConversations(rows, 'wechat', { unreadFor });
  assert.deepEqual(keys(grouped.unread), ['contact', 'gh_channel', 'group@chatroom']);
  assert.deepEqual(keys(Object.values(grouped.buckets).flat()), ['recent-read']);
  const mode = 'flat';
  assert.deepEqual(keys(arrangeConversations(rows, 'wechat', { mode, unreadFor }).flat), ['recent-read', 'contact', 'gh_channel', 'group@chatroom']);
  assert.equal(firstConversationInList(rows, 'wechat', new Map([['contact', false]]), '', { unreadFor }).id, 'contact');
  assert.equal(firstConversationInList(rows, 'wechat', new Map(), '', { mode }).id, 'recent-read');
  rows[2].unreadCount = 0;
  const updated = arrangeConversations(rows, 'wechat', { unreadFor });
  assert.deepEqual(keys(updated.unread), ['gh_channel', 'group@chatroom']);
  assert.deepEqual(keys(updated.buckets.contact), ['recent-read', 'contact']);
});

test('General settings offers both conversation view previews below the theme picker', () => {
  const html = read('index.html');
  assert.match(html, /data-settings-panel="general"[\s\S]+?id="appearancePicker"[\s\S]+?id="conversationViewPicker"[\s\S]+?id="chkAutoLaunch"/);
  assert.doesNotMatch(html, /(?:wa|wx)InboxView/);
  const picker = html.match(/id="conversationViewPicker"[\s\S]*?<\/fieldset>/)[0];
  assert.deepEqual([...picker.matchAll(/name="conversationView" value="([^"]+)"/g)].map(([, value]) => value), ['grouped', 'flat']);
  assert.match(picker, /value="grouped" checked/);
  assert.equal([...picker.matchAll(/class="conversation-view-preview"/g)].length, 2);
});

test('the shared inbox view defaults to grouped and restores the saved choice on reload', () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  const load = () => {
    const options = ['grouped', 'flat'].map((value) => ({ value, checked: false }));
    let change;
    const control = { querySelectorAll: () => options, addEventListener: (event, listener) => { assert.equal(event, 'change'); change = listener; } };
    const context = vm.createContext({ localStorage: storage, control, redraws: 0 });
    vm.runInContext(read('conversation-list.js') + '\nbindConversationListView(control, () => redraws++);', context);
    const select = (value) => {
      for (const option of options) option.checked = option.value === value;
      change({ target: options.find((option) => option.checked) });
    };
    return { context, select, checked: () => options.find((option) => option.checked)?.value };
  };
  const { context, select, checked } = load();
  assert.equal(checked(), 'grouped');
  select('flat');
  assert.equal(data.get('chatshub.inbox-view'), 'flat');
  assert.equal(vm.runInContext('conversationListView()', context), 'flat');
  assert.equal(context.redraws, 1);
  select('flat');
  assert.equal(context.redraws, 1);
  assert.equal(load().checked(), 'flat');
  select('grouped');
  assert.equal(load().checked(), 'grouped');
});

test('WeChat day markers are shared with WhatsApp labels and reconcile after prepend/filter',()=>{
  const source=read('message-edge.js');
  const stack={children:[],insertBefore(node,row){node.parent=this;this.children.splice(this.children.indexOf(row),0,node);}};
  const make=(timestamp=undefined)=>({dataset:{timestamp},remove(){this.parent.children.splice(this.parent.children.indexOf(this),1);}});
  const current=new Date(2026,10,24,12)/1000, previous=new Date(2026,10,23,12)/1000;
  const a=make(current),b=make(current),older=make(previous);
  stack.children=[a,b];
  const ctx=vm.createContext({stack,document:{createElement:()=>make()}});
  vm.runInContext(source,ctx);
  const refresh=()=>vm.runInContext('syncMessageDays(stack)',ctx);
  refresh();assert.equal(stack.children[0].textContent,'2026年11月24日周二');
  stack.children.unshift(older);refresh();
  assert.deepEqual(stack.children.filter(n=>n.className==='message-day').map(n=>n.textContent),['2026年11月23日周一','2026年11月24日周二']);
  a.hidden=true;refresh();assert.equal(stack.children[3].textContent,'2026年11月24日周二');
  b.hidden=true;refresh();assert.equal(stack.children.filter(n=>n.className==='message-day').length,1);
});


test('message avatar is top-aligned and bubble tails center up to a capped offset',()=>{
  const css=read('styles.css'), wa=read('renderer.js');
  assert.match(css,/\.msg \{[^}]*align-items: flex-start/);
  assert.match(css,/\.message-avatar \{ width: 34px; height: 34px; border-radius: 7px/);
  assert.match(css,/\.message-bubble::before \{[^}]*top: min\(50%, 18px\)[^}]*translateY\(-50%\)/);
  assert.match(wa,/message-header[^\n]*message-meta-time[^\n]*message-bubble/);
  const {threadClockLabel}=require('../renderer/message-edge');
  assert.equal(threadClockLabel(new Date(2026,10,24,9,25,7)),'09:25:07');
  assert.equal(threadClockLabel(new Date(NaN)),'');
});
