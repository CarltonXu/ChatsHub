'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const listSource = fs.readFileSync(require.resolve('../renderer/conversation-list.js'),'utf8');
const ui = listSource.slice(0,listSource.indexOf('function updateConversationBadge')) + ['conversation-unread','wechat-emoji','message-edge','wechat-recall','wechat-media-cache','wechat-credentials-ui','wechat-ui'].map((name) => fs.readFileSync(require.resolve(`../renderer/${name}.js`),'utf8')).join('\n');
const renderer = fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
const styles = fs.readFileSync(require.resolve('../renderer/styles.css'),'utf8');
const html = fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
const tick = () => new Promise((resolve)=>setImmediate(resolve));
function element() {
  const cls=new Set(), listeners={}; let label='';
  return {dataset:{},children:[],get options(){return this.children;},value:'',get textContent(){return label+this.children.map(n=>typeof n==='string'?n:n.textContent).join('');},set textContent(value){label=String(value);this.children=[];},hidden:false,scrollTop:0,open:false,isConnected:true,focus(){},
    scrollHeight:100, clientHeight:100, get firstElementChild(){return this.children[0] || null;},
    get parentElement(){return this.parent;},get nextElementSibling(){return this.parent?.children[this.parent.children.indexOf(this)+1]||null;},
    insertBefore(node, next){node.parent=this;this.children.splice(this.children.indexOf(next), 0, node);},
    remove(){if(this.parent)this.parent.children.splice(this.parent.children.indexOf(this),1);this.parent=null;},
    showModal(){this.open=true;},close(){this.open=false;listeners.close?.();},
    classList:{add:(x)=>cls.add(x),remove:(x)=>cls.delete(x),contains:(x)=>cls.has(x)},
    replaceChildren(...nodes){this.children=[];this.append(...nodes);},append(...nodes){for(const n of nodes)if(n && typeof n==='object')n.parent=this;this.children.push(...nodes);},
    prepend(fragment){for(const n of fragment.children)n.parent=this;this.children.unshift(...fragment.children);},setAttribute(){},removeAttribute(){},listeners,addEventListener(name,fn){const first=listeners[name];listeners[name]=first?(e)=>{first(e);fn(e);}:fn;} };
}
async function main() {
  assert.ok(html.indexOf('agent-guide-card') < html.indexOf('api-directory'));
  for (const id of ['btnSettingsWxShare', 'btnWxManageApi', 'btnSettingsWaShare', 'btnWaManageApi']) {
    const tag = html.match(new RegExp(`<button\\b[^>]*\\bid="${id}"[^>]*>`))?.[0];
    assert.ok(tag && !/\bhidden\b/.test(tag), `${id} must not start hidden`);
  }
  const elements=new Map();
  const $=(id)=>{ if(!elements.has(id)) elements.set(id,element()); return elements.get(id); };
  $('wxWorkspace').hidden=true;
  const filesCategoryBtn=element();filesCategoryBtn.dataset.wxCategory='files';
  const mediaCategoryBtn=element();mediaCategoryBtn.dataset.wxCategory='media';
  $('wxSearchCategories').children=[filesCategoryBtn,mediaCategoryBtn];
  let onStatus, onDataChanged, openChat, openOther, fetches=0, reads=0, failNext=false, changed=false, liveCallback, fallback, refreshGate, liveListGate, historyMode = false, historyReads = [];
  const notices=[],clearedBadges=[],documentActions=[],voiceActions=[],players=[],observerByRoot=new Map(),avatarRequests=[],richLinks=[],copiedAccounts=[],searchInputs=[],windowInputs=[];
  let imageMode=false,imageReads=0,imageGate;const png='data:image/png;base64,AA==';
  let videoMode=false,finishVideo,videoReads=0,lastVideoRequest;
  let documentMode=false;
  let voiceMode=false;
  let unreadCounts;
  const bridge={
    platform:'darwin',
    wxStatus:async()=>({connected:false,saved:true,hasRuntime:true,restoreState:'connecting',connectionId:null}),
    onWxStatus:(cb)=>{onStatus=cb;},
    onWxDataChanged:(cb)=>{onDataChanged=cb;},
    wxShare:async(shared, connectionId)=>({ok:true, connected:true, shared, hasRuntime:true, saved:true, connectionId,unreadAccount:'account-a'}),
    wxAccountStatus:async()=>({connected:true, saved:true, secureStorage:true, accounts:[], account:'fixture'}),
    wxDbReveal:async()=>({ok:true,key:'a'.repeat(64)}),
    wxDbCopy:async()=>({ok:true}),
    wxDbKey:async({action,key})=>{assert.equal(action,'test'); return key === 'b'.repeat(64) ? {ok:true,token:'verified'} : {ok:false,error:'验证失败'};},
    wxChats:async(id)=>{ fetches++; assert.equal(id,'fixture-a'); if(liveListGate)await liveListGate; return {ok:true,total:2,chats:[{id:'testchat',name:'约定',isGroup:false,
      unreadCount:changed ? 5 : 3,lastMessageTime:changed ? 3 : 1,lastMessageId:changed?'3':'1'},{id:'other',name:'另一个会话',isGroup:false}]}; },
    wxMessageAvatars:async()=>({ok:true,avatars:{}}),
    wxChatAvatars:async(ids)=>{avatarRequests.push([...ids]);return {ok:true,avatars:Object.fromEntries(ids.map(id=>[id,[png]]))};},
    wxImage:async()=>{imageReads++;if(imageGate)await imageGate;return {ok:true,url:png,quality:'preview'};},
    wxVideo:input=>{videoReads++;lastVideoRequest=input;return new Promise(resolve=>{finishVideo=resolve;});},
    wxDocument:async(input)=>{documentActions.push(input);return input.action==='open'?{ok:true}:{ok:false,error:'本机没有找到这份附件。'};},
    wxOpenLink:async(input)=>{richLinks.push(input);return {ok:true};},
    wxSearch:async input=>{
      searchInputs.push(input);
      if(input.category==='files'&&!input.continue)return {ok:true,hasMore:true,coverage:{totalConversations:1,checkedConversations:1,failedConversations:0,scanned:10,matches:1},
        hits:[{kind:'message',conversation:{id:'other',name:'另一个会话'},message:{id:'f1',senderName:'刘训',senderId:'u1',type:'document',attachment:{name:'报告.docx',size:2048},timestamp:9}}]};
      if(input.category==='files'&&input.continue)return {ok:true,hasMore:false,coverage:{totalConversations:1,checkedConversations:1,failedConversations:0,scanned:25,matches:2},
        hits:[{kind:'message',conversation:{id:'other',name:'另一个会话'},message:{id:'f2',senderName:'刘训',senderId:'u1',type:'document',attachment:{name:'清单.xlsx',size:4096},timestamp:8}}]};
      if(input.category==='media')return {ok:true,hasMore:false,coverage:{totalConversations:1,checkedConversations:1,failedConversations:0,scanned:10,matches:1},
        hits:[{kind:'message',conversation:{id:'other',name:'另一个会话'},message:{id:'0123456789abcdef0123456789abcdef',senderName:'刘训',senderId:'u1',type:'image',timestamp:9}}]};
      if(!input.continue)return {ok:true,hits:[],hasMore:true,coverage:{scanned:3000,matches:0}};
      return {ok:true,hasMore:false,coverage:{totalConversations:2,checkedConversations:2,failedConversations:0,scanned:8100,matches:1},
        hits:[{kind:'message',conversation:{id:'other',name:'另一个会话'},message:{id:'old',senderName:'李明',senderId:'author',body:'历史里的命中',timestamp:9}}]};
    },
    wxGroupMembers:async()=>({ok:true,members:[{id:'u1',name:'刘训'}]}),
    wxMessageWindow:async input=>{
      windowInputs.push(input);
      return {ok:true,targetId:input.id,nextAnchor:{before:8,skip:1},messages:[{id:'before',timestamp:8,type:'chat',body:'前文'},{id:input.id,timestamp:9,type:'chat',body:'历史里的命中'},{id:'after',timestamp:10,type:'chat',body:'后文'}]};
    },
    copyText:async(text)=>{copiedAccounts.push(text);},
    wxVoice:async(input)=>{voiceActions.push(input);return input.action==='play'?{ok:true,url:'data:audio/wav;base64,AA==',durationMs:2000}:{ok:true,text:'离线结果',durationMs:2000};},
    wxMessages:async(id,offset,connection,limit,interactive)=>{
      if(videoMode&&id==='other')return {ok:true,nextOffset:null,messages:[
        {id:'notice',timestamp:19,type:'system',senderName:'微信系统',body:'Simon invited Li mo',noticeParts:[{text:'Simon',name:true},{text:' invited '},{text:'Li mo',name:true}]},
        {id:'video',timestamp:20,type:'video'},
        {id:'articles',timestamp:21,type:'structured',body:'文章',rich:{kind:'share',label:'公众号文章',publisher:'产品手记',articles:[{title:'本周更新',description:'改动摘要',url:'https://mp.weixin.qq.com/s/1',cover:'https://mmbiz.qpic.cn/demo'},{title:'第二篇',url:'https://mp.weixin.qq.com/s/2'}]}},
        {id:'card',timestamp:22,type:'structured',body:'联系人',rich:{kind:'contact',title:'李明',username:'wxid_fixture'}}]};
      if(imageMode&&id==='testchat')return {ok:true,nextOffset:null,messages:[{id:'image-9',timestamp:9,type:'image'}]};
      if (documentMode && id==='other') return {ok:true,nextOffset:null,messages:[{id:'h4',timestamp:4,body:'报表.pdf',type:'document',attachment:{name:'报表.pdf',openable:true,size:1024}}]};
      if (voiceMode && id==='testchat') return {ok:true,nextOffset:null,messages:[{id:'voice1',timestamp:8,type:'audio',durationMs:2000,voiceRef:{chatId:'testchat',timestamp:8,server:'9223372036854775807',local:7}}]};
      if (historyMode && id === 'other' && interactive) {
        historyReads.push([offset,limit]);
        if (!offset) return {ok:true,nextOffset:20,messages:[{id:'h3',timestamp:3,body:'[破涕为笑] [未知标签]',type:'chat'}]};
        return {ok:true,nextOffset:offset===20?120:null,messages:[{id:offset===20?'h2':'h1',timestamp:offset===20?2:1,body:'历史',type:'chat'}]};
      }
      assert.equal(limit,20,'first paint and live refresh request only the latest 20');
      reads++; assert.equal(connection,'fixture-a');
      if (id === 'other') return {ok:true,nextOffset:20,messages:[{id:'h3',timestamp:3,body:'[破涕为笑] [未知标签]',type:'chat'}]};
      assert.equal(id,'testchat');
      if (refreshGate) return refreshGate;
      if (failNext) {failNext=false;return {ok:false,error:'暂时读取失败'};}
      if (changed && offset === 0) return {ok:true,nextOffset:100,messages:[{id:'3',timestamp:3,body:'最新消息',type:'chat'}]};
      if (changed && offset === 100) return {ok:true,nextOffset:null,messages:[{id:'1',body:'合同已确认',type:'chat'},{id:'2',timestamp:2,body:'新群消息',type:'chat'}]};
      assert.equal(offset,0);
      return {ok:true,nextOffset:null,messages:[{id:'1',timestamp:1,body:'合同已确认',type:'chat',senderName:'示例'}]};
    },
  };
  const ctx=vm.createContext({ $, performance, URL, crypto:require('node:crypto'), currentPage:'chats', wechatSummaryScope:null, exportSnapshot:null, summarySnapshot:null, viewerScope:null, updateAddedSources(){}, setAvatar(avatar,name,url){avatar.painted=url;}, notifyApp(...notice){notices.push(notice);},
    Audio:class{constructor(url){this.src=url;this.paused=true;players.push(this);}async play(){this.paused=false;this.onplaying?.();}pause(){this.paused=true;}load(){}removeAttribute(){this.src='';}},
    clearTimeout(){liveCallback=null;}, setTimeout(cb){liveCallback=cb;return 1;},
    window:{bridge,matchMedia:()=>({matches:false}),addEventListener(){},setInterval(cb){fallback=cb;}},
    document:{addEventListener(){},hasFocus:()=>true,querySelector:(selector)=>selector === 'dialog[open]' ? null : element(),createElement:element,createDocumentFragment:element},
    IntersectionObserver:class { constructor(callback,{root}={}){this.callback=callback;this.nodes=[];observerByRoot.set(root,this);} disconnect(){this.nodes=[];} observe(node){this.nodes.push(node);} unobserve(node){this.nodes=this.nodes.filter(item=>item!==node);} }, Option:class { constructor(text,value){this.text=text;this.value=value;} },
    clearConversationBadge:(_list,id)=>clearedBadges.push(id),
    renderConversationGroups:(list,rows,options)=>{
      unreadCounts = rows.map(options.unreadFor);
      for(const row of rows)options.onAvatar?.(row,element(),element(),element());
      if(rows.length) openChat=()=>options.open(rows.find(({id})=>id==='testchat'));
      if(rows.length > 1) openOther=()=>options.open(rows.find(({id})=>id==='other'));
    },
    selectConversationSource:(_provider,options)=>{ $('wxWorkspace').hidden=false; vm.runInContext(`conversationSourceNotices.select('wechat'); renderConversationSourceNotices(); ensureWechatConversations(${JSON.stringify(options) ?? ''})`,ctx); },
    switchPage:()=>vm.runInContext('ensureWechatConversations()',ctx),
  });
  vm.runInContext(renderer.slice(renderer.indexOf('function renderAccessTag'),renderer.indexOf('function renderWaApiAccess')) + ui+'\nbindWechat()',ctx);
  await tick();
  assert.equal($('addedWxDetail').dataset.state,'pending');
  assert.equal($('addedWxApi').hidden,true);
  assert.equal($('wxConnectionSetup').open,false);
  $('chatWx').onclick();
  assert.match($('wxChatNote').textContent,/正在用已保存/);
  onStatus({connected:true,hasRuntime:true,saved:true,restoreState:'restored',connectionId:'fixture-a',unreadAccount:'account-a'});
  await tick();
  assert.equal($('addedWxDetail').textContent,'已连接');
  assert.equal($('addedWxApi').hidden,false);
  assert.equal($('wxConnectionSetupTitle').textContent,'更换连接');
  $('wxConnectionSetup').open=true;
  const permissionButtons = [$('btnSettingsWxShare')];
  assert.ok(permissionButtons.every((button)=>!button.disabled && button.textContent === '开放 API' && button.dataset.action === 'grant'));
  await permissionButtons[0].onclick();
  assert.ok(permissionButtons.every((button)=>!button.disabled && button.textContent === '撤销 API 权限' && button.dataset.action === 'revoke'));
  assert.equal($('settingsWxAccess').dataset.access,'open');
  assert.equal($('wxApiAccessStatus').dataset.access,'open');
  assert.deepEqual(notices.at(-1),['微信 API 权限已开放']);
  assert.equal($('addedWxApi').textContent,'API 已开放');
  assert.equal($('wxConnectionSetup').open,true,'permission updates keep manually expanded setup open');
  await permissionButtons[0].onclick();
  assert.ok(permissionButtons.every((button)=>!button.disabled && button.textContent === '开放 API'));
  assert.equal($('settingsWxAccess').dataset.access,'closed');
  assert.deepEqual(notices.at(-1),['微信 API 权限已撤销']);
  assert.equal(fetches,1,'restore while viewing WeChat automatically requests the list');
  assert.match($('wxChatNote').textContent,/2 个会话/);
  await tick();
  assert.equal(reads,1,'the first visible WeChat conversation opens when the list loads');
  const messageRows = () => $('wxMessageStack').children.filter(row=>row.dataset.messageId);
  const dateRows = () => $('wxMessageStack').children.filter(row=>row.className==='message-day');
  assert.equal(dateRows().length,1);
  assert.match(dateRows()[0].textContent,/1970年1月1日/);
  assert.equal($('wxThreadTitle').textContent,'约定');
  const lazy=observerByRoot.get($('wxSessionScroll'));
  assert.equal(avatarRequests.length,0,'offscreen rows do not request avatars');
  assert.equal(lazy.nodes.length,2);
  const contactAvatar=lazy.nodes[1];
  lazy.callback([{target:contactAvatar,isIntersecting:true}]);await tick();
  assert.deepEqual(avatarRequests,[['other']]);assert.equal(contactAvatar.painted[0],png);
  const [messageAvatar,messageContent]=messageRows()[0].children;
  assert.equal(messageAvatar.className,'message-avatar');
  assert.equal(messageContent.children[0].className,'message-header');
  assert.equal(messageContent.children[0].children[0].textContent,'示例');
  assert.equal(messageContent.children[0].children[1].className,'message-meta-time');
  assert.match(messageContent.children[0].children[1].textContent,/^\d{2}:\d{2}:01$/);
  assert.equal(messageContent.children[0].children[1].dateTime,'1970-01-01T00:00:01.000Z');
  assert.equal(messageContent.children[1].className,'message-bubble');
  assert.equal(messageRows()[0].children[1].children[1].children[0].textContent,'合同已确认');
  assert.deepEqual(clearedBadges,['testchat']);
  $('chatWx').onclick();
  await tick();
  assert.equal(fetches,1,'reopening the current connection reuses the loaded session list');
  const cachedNode = messageRows()[0];
  failNext=true;
  openChat(); await tick();
  assert.equal($('wxRetryThread').hidden,false);
  $('wxRetryThread').onclick(); await tick();
  assert.equal(reads,3);
  assert.equal($('wxRetryThread').hidden,true);
  assert.equal(messageRows().length,1);
  const original = messageRows()[0];
  assert.equal(original,cachedNode,'reopening and revalidating an unchanged thread preserves its rendered messages');
  changed = true;
  let releaseList;liveListGate=new Promise(resolve=>{releaseList=resolve;});
  $('wxMessages').scrollHeight = 700;
  $('wxMessages').scrollTop = 50;
  onDataChanged({connectionId:'fixture-a',transport:'native',chatId:'testchat'}); liveCallback(); await tick();
  assert.equal(reads,5,'live refresh follows the next page to the loaded edge');
  assert.equal(messageRows().length,3,'message bubbles paint while the session list is blocked');
  releaseList();liveListGate=null;await tick();
  assert.equal(messageRows()[0],original,'preserves the existing DOM');
  assert.deepEqual(messageRows().slice(1).map((row)=>row.children[1].children[1].children[0].textContent),['新群消息','最新消息']);
  assert.deepEqual(Array.from(unreadCounts),[2,0],'new badge counts only messages added after the local read');
  assert.equal($('conversationNavCount').textContent, '2');
  assert.deepEqual(clearedBadges,['testchat'],'background refresh while reading history must not clear the new badge');
  $('wxMessages').scrollTop = 600;
  $('wxMessages').listeners.scroll();
  assert.deepEqual(clearedBadges,['testchat','testchat'],'reaching the latest messages clears the new badge');
  assert.equal($('conversationNavCount').hidden, true);
  $('wxMessages').scrollHeight = 100;
  fallback(); liveCallback(); await tick();
  assert.equal(reads,6);
  assert.equal(messageRows().length,3,'fallback does not duplicate rows');
  onDataChanged({connectionId:'fixture-a',transport:'native',chatId:'other'});liveCallback();await tick();
  assert.equal(reads,6,'an unrelated session event refreshes only the list');
  openOther(); await tick();
  assert.deepEqual(messageRows().map((row)=>row.dataset.messageId),['h3']);
  let finishRefresh;
  refreshGate = new Promise((resolve)=>{finishRefresh=resolve;});
  openChat();
  assert.equal(reads,8,'switching back still asks the database for the latest page');
  assert.deepEqual(messageRows().map((row)=>row.dataset.messageId),['1','2','3'],
    'switching A → B → A attaches cached bubbles before the database responds');
  finishRefresh({ok:true,nextOffset:null,messages:[{id:'3',timestamp:3,body:'最新消息',type:'chat'},{id:'4',timestamp:4,body:'切换期间收到的消息',type:'chat'}]});
  await tick();
  refreshGate = null;
  assert.deepEqual(messageRows().map((row)=>row.dataset.messageId),['1','2','3','4'],
    'the latest page appends new bubbles without losing or duplicating cached messages');
  assert.match($('wxMessageNote').textContent,/已加载 4 条消息/);
  assert.equal(dateRows().length,1,'merging a page on the same day retains one separator');
  historyMode = true;
  openOther(); await tick();
  const messageStream = $('wxMessages'), messageStack = $('wxMessageStack');
  assert.equal(messageStack.children.find((n)=>n.dataset.messageId==='h3').children[1].children[1].children[0].textContent,'😂 [未知标签]');
  messageStream.scrollTop = 0;
  messageStream.listeners.wheel({deltaY:-30});
  messageStream.listeners.wheel({deltaY:-30});
  await tick();
  assert.deepEqual(historyReads, [[0,20],[20,100]],'one top gesture requests one 100-row page');
  messageStream.scrollTop = 0;
  messageStream.listeners.wheel({deltaY:-30}); await tick();
  assert.deepEqual(historyReads, [[0,20],[20,100],[120,100]]);
  assert.deepEqual(messageRows().slice(0,2).map((row)=>row.dataset.messageId),['h1','h2']);
  messageStream.listeners.wheel({deltaY:-30}); await tick();
  assert.equal(historyReads.length,3,'stop at the database boundary');
  assert.equal(dateRows().length,1,'history pages on the same day share a separator');
  $('wxMessageSearch').value='未知标签';
  assert.ok(messageRows().every((row)=>!row.hidden),'typing in the thread search input must not hide loaded rows');
  assert.equal(dateRows().length,1);
  $('wxMessageSearch').value='';
  messageStream.scrollHeight = 700;
  messageStream.scrollTop = 50;
  messageStream.listeners.scroll();
  assert.equal($('wxLatestMessages').hidden,false,'show a jump even during ordinary history scrolling');
  messageStream.scrollTo = ({top}) => { messageStream.scrollTop = top; };
  $('wxLatestMessages').onclick();
  assert.equal(messageStream.scrollTop,600);
  assert.equal($('wxLatestMessages').hidden,true,'hide when back at the bottom');
  assert.equal(historyReads.length,3,'ordinary jump uses already loaded messages');
  documentMode=true;
  openOther();await tick();
  const doc=messageStack.children.find(row=>row.dataset.messageId==='h4').children[1].children[1].children[0].children[0];
  assert.equal(doc.children[0].children[1].children[0].textContent,'报表.pdf');
  await doc.children[0].onclick();assert.equal(documentActions.at(-1).action,'open');assert.equal(doc.children[2].hidden,true);
  await doc.children[1].onclick();assert.equal(documentActions.at(-1).action,'reveal');assert.match(doc.children[2].textContent,/本机没有找到/);
  voiceMode=true;openChat();await tick();
  const voice=messageStack.children.find(row=>row.dataset.messageId==='voice1').children[1].children[1].children[0].children[0];
  const [bar,,transcript]=voice.children;const [play,convert]=bar.children;
  assert.equal(play.children[2].textContent,'0:02');
  await play.onclick();assert.equal(voiceActions.at(-1).action,'play');assert.deepEqual(voiceActions.at(-1).voiceRef,{chatId:'testchat',timestamp:8,server:'9223372036854775807',local:7});assert.equal(bar.dataset.state,'playing');
  await play.onclick();assert.equal(bar.dataset.state,'paused');
  await play.onclick();assert.equal(players.length,1);
  await convert.onclick();assert.equal(voiceActions.at(-1).action,'transcribe');assert.equal(transcript.textContent,'离线结果');
  openOther();await tick();assert.equal(players[0].paused,true);assert.equal(players[0].src,'');
  voiceMode=false;imageMode=true;
  openChat();await tick();
  const imageBody=()=>messageRows().find(row=>row.dataset.messageId==='image-9').children[1].children[1].children[0];
  let body=imageBody();assert.match(body.children[0].className,/wx-image-frame wx-media-placeholder/);
  const mediaObserver=observerByRoot.get($('wxMessages'));
  let releaseImage;imageGate=new Promise(resolve=>{releaseImage=resolve;});
  mediaObserver.callback([{target:body,isIntersecting:true}]);await tick();
  assert.equal(imageReads,1);assert.equal(body.children[0].children[0].className,'wx-media-spinner');
  openOther();await tick();releaseImage();imageGate=null;await tick();
  openChat();
  assert.match(imageBody().children[0].className,/message-media-button wx-image-frame/,'the completed request supplies a preview even after leaving its conversation');
  assert.ok(messageRows().find(row=>row.dataset.messageId==='image-9').children[1].children[1].classList.contains('is-bare-media'),'standalone image bubbles render framelessly without bubble background');
  await tick();assert.equal(imageReads,1,'switching back does not re-read a cached preview');
  videoMode=true;openOther();await tick();
  const notice=messageRows().find(row=>row.dataset.messageId==='notice');
  assert.match(notice.className,/wx-system-notice/);
  assert.equal(notice.children[0].textContent,'Simon invited Li mo');
  assert.deepEqual(notice.children[0].children.filter(part=>part.className==='wx-notice-name').map(part=>part.textContent),['Simon','Li mo']);
  const richBox=id=>messageRows().find(row=>row.dataset.messageId===id).children[1].children[1].children[0].children[0];
  const articleCard=richBox('articles');
  assert.equal(articleCard.dataset.kind,'share');
  assert.match(articleCard.textContent,/产品手记.*本周更新.*改动摘要.*第二篇/);
  const [firstArticle,secondArticle]=articleCard.children[1].children;
  assert.equal(firstArticle.children[1].referrerPolicy,'no-referrer');
  await secondArticle.onclick();
  assert.equal(richLinks[0].url,'https://mp.weixin.qq.com/s/2');
  assert.equal(richLinks[0].connectionId,'fixture-a');
  const contactCard=richBox('card');assert.equal(contactCard.dataset.kind,'contact');
  assert.match(contactCard.textContent,/微信名片.*李明.*wxid_fixture/);
  await contactCard.children[1].children[1].children.at(-1).onclick();
  assert.deepEqual(copiedAccounts,['wxid_fixture']);
  const videoBody=messageRows().find(row=>row.dataset.messageId==='video').children[1].children[1].children[0];
  const videoFrame=videoBody.children[0];
  assert.equal(videoFrame.className,'wx-video-frame');assert.equal(videoFrame.dataset.state,'pending');
  mediaObserver.callback([{target:videoBody,isIntersecting:true}]);await tick();
  assert.equal(videoFrame.dataset.state,'loading');
  finishVideo({ok:false,error:'暂时无法读取视频',code:'video_missing'});await tick();
  assert.equal(videoBody.children[0],videoFrame);assert.equal(videoFrame.dataset.state,'failed');
  assert.match(videoFrame.textContent,/视频加载失败.*暂时无法读取视频/);
  videoFrame.children[0].children.at(-1).onclick();await tick();assert.equal(videoReads,2);
  assert.equal(lastVideoRequest.refresh,true);assert.equal(lastVideoRequest.timestamp,20);
  const asset=(hex)=>`chatshub-media://local/${hex.repeat(48)}`;
  finishVideo({ok:true,url:asset('a'),poster:asset('b'),alternates:[{url:asset('c'),poster:asset('d')}]});await tick();
  const firstVideo=videoFrame.children[1];
  assert.equal(firstVideo.poster,asset('b'));
  firstVideo.error={code:4};firstVideo.onerror();
  assert.equal(videoFrame.dataset.state,'loading');assert.equal(videoReads,2,'the alternate does not require a second search');
  const video=videoFrame.children[1];assert.equal(video.src,asset('c'));assert.equal(video.poster,asset('d'));
  video.onloadedmetadata();
  assert.equal(videoBody.children[0],videoFrame);assert.equal(videoFrame.dataset.state,'ready');
  assert.equal(videoFrame.children[0],video);
  video.error={code:3};video.onerror();
  assert.equal(videoBody.children[0],videoFrame);assert.equal(videoFrame.dataset.state,'failed');
  assert.match(videoFrame.textContent,/应用内播放器解码失败/);
  $('wxSearchAccount').onclick();$('wxQuery').value='命中';$('wxSearchForm').onsubmit({preventDefault(){}});await tick();
  assert.equal(searchInputs[0].scope,'account');assert.equal(Object.hasOwn(searchInputs[0],'from'),false);
  assert.match($('wxSearchNote').textContent,/8,100 条消息/);
  await $('wxSearchResults').children[0].children[0].onclick();
  assert.equal($('wxSearchDialog').open,false);assert.equal(windowInputs[0].id,'old');
  assert.deepEqual(messageRows().map(row=>row.dataset.messageId),['before','old','after']);
  assert.ok(messageRows()[1].classList.contains('wx-search-jump-target'));assert.equal($('wxLatestMessages').hidden,false);
  $('wxMessageSearch').onclick();$('wxQuery').value='命中';$('wxSearchForm').onsubmit({preventDefault(){}});await tick();
  assert.equal($('wxQuery').value,'命中');
  assert.equal(searchInputs[1].continue,true);assert.equal(searchInputs[1].requestId,searchInputs[0].requestId);
  assert.equal(searchInputs[2].scope,'conversation');assert.equal(searchInputs[2].id,'other');assert.equal(searchInputs[3].continue,true);
  assert.match($('wxSearchScope').textContent,/全部本机历史/);
  assert.match(styles,/\.wx-search-avatar img\s*\{[^}]*position\s*:\s*absolute;\s*inset\s*:\s*0;/,'search hit avatar overlays fallback initials cleanly');
  assert.match(styles,/\.workspace-form \.wx-search-field input\s*\{[^}]*width:\s*auto;[^}]*flex:\s*1\b/,'search input stays inline on the same row as chips and lens');
  assert.match(styles,/\.workspace-form \.wx-popover-search input\s*\{[^}]*width:\s*auto;[^}]*flex:\s*1\b/,'member filter input stays inline on the same row as lens');
  assert.match(html,/<button[^>]*id="wxSearchSubmit"[^>]*\bhidden\b/,'search submit button stays hidden for instant search bar');
  assert.match(html,/class="wx-search-lens"[\s\S]*id="wxQuery"/,'leading search lens precedes wxQuery input');
  assert.equal(html.includes('id="wxSearchNext"'),false,'manual pagination buttons are replaced by infinite scroll');
  $('wxQuery').value='';
  filesCategoryBtn.onclick();await tick();
  assert.equal(searchInputs.at(-1).category,'files');
  assert.equal(searchInputs.at(-1).q,'');
  assert.ok($('wxSearchResults').children[0].children[0].children[0].classList.contains('is-file-icon'));
  assert.match($('wxSearchResults').children[0].textContent,/报告\.docx.*2\.0K/);
  $('wxSearchResults').scrollHeight=600;$('wxSearchResults').clientHeight=200;$('wxSearchResults').scrollTop=380;
  $('wxSearchResults').listeners.scroll();await tick();
  assert.equal(searchInputs.at(-1).continue,true);
  assert.equal($('wxSearchResults').children.length,2,'scroll appends next batch without clearing');
  assert.match($('wxSearchNote').textContent,/共 2 条结果/);
  mediaCategoryBtn.onclick();await tick();await tick();
  assert.equal(searchInputs.at(-1).category,'media');
  assert.ok($('wxSearchResults').classList.contains('is-media-grid'));
  assert.equal($('wxSearchResults').children[0].children[0].className,'wx-media-tile');
  assert.ok(imageReads>=2,'media category hydrates image thumbnails');
  $('wxSearchDialog').close();
  $('wxLatestMessages').onclick();await tick();
  assert.ok(!messageRows().some(row=>row.dataset.messageId==='old'),'latest view replaces the historical window');
  $('wxWorkspace').hidden=true;
  $('chatWxInWx').onclick();await tick();
  assert.equal($('wxThreadTitle').textContent,'约定','switching back from WhatsApp selects the first WeChat conversation');
  $('wxWorkspace').hidden = true;
  vm.runInContext("conversationSourceNotices.select('whatsapp')", ctx);
  const previousWxChats = bridge.wxChats;
  bridge.wxChats = async () => ({ ok: true, total: 1, chats: [{ id: 'testchat', name: '约定', unreadCount: 8, lastMessageTime: 10 }] });
  const readsBeforeBackgroundChange = reads;
  ctx.currentPage = 'settings';
  onDataChanged({ connectionId: 'fixture-a', transport: 'file' });
  await liveCallback();
  await tick();
  assert.equal($('chatWxNotice').hidden, false);
  assert.equal($('conversationNavCount').hidden, false);
  assert.equal($('conversationNavCount').textContent, '3', 'the background badge excludes five previously viewed messages');
  assert.equal(reads, readsBeforeBackgroundChange, 'an inactive platform refresh reads only the conversation list');
  assert.equal($('wxMarkAllRead').hidden, false);
  $('wxMarkAllRead').onclick();
  assert.equal($('conversationNavCount').hidden, true, 'clearing local history updates the navigation immediately');
  assert.equal($('wxMarkAllRead').hidden, true);
  bridge.wxChats = previousWxChats;
  onStatus({connected:false,hasRuntime:true,saved:true,restoreState:'failed',restoreError:'无法读取目录',connectionId:null});
  assert.equal($('chatWxNotice').hidden, true);
  assert.equal($('conversationNavCount').hidden, true);
  assert.ok(permissionButtons.every((button)=>button.disabled));
  assert.equal(messageRows().length,0,'the prior thread is cleared after the connection is lost');
  assert.match($('wxNote').textContent,/无法读取目录/);
  onDataChanged({connectionId:'fixture-a'});
  assert.equal(liveCallback,null,'stale account events are ignored');
  ctx.currentPage = 'settings';
  $('wxConfig').hidden=false; $('wxAdvanced').open=true;
  onStatus({connected:true,saved:true,hasRuntime:true,connectionId:'fixture-b'});
  await tick();
  const field = $('wxDbValue');
  assert.equal(field.readOnly,true);
  await $('wxDbReveal').onclick();
  assert.equal(field.type,'text');
  assert.equal(field.value,'a'.repeat(64));
  await $('wxDbReveal').onclick();
  assert.equal(field.type,'password');
  assert.notEqual(field.value,'a'.repeat(64));
  await $('wxDbCopy').onclick();
  assert.match($('wxDbFieldNote').textContent,/已复制/);
  $('wxDbReplace').onclick();
  assert.equal(field.readOnly,false);
  assert.equal(field.value,'');
  await $('wxDbForm').onsubmit({preventDefault(){}});
  assert.equal($('wxDbSave').disabled,true);
  field.value = 'b'.repeat(64);
  await $('wxDbForm').onsubmit({preventDefault(){}});
  assert.equal($('wxDbSave').disabled,false);
  field.oninput();
  assert.equal($('wxDbSave').disabled,true);
  const selectedAccount = {connected:false,hasRuntime:true,accounts:['账号 A'],connectionId:null};
  onStatus(selectedAccount);
  ctx.document.activeElement = null;
  $('wxForm').querySelectorAll = () => [];
  $('wxAccount').value = '0';
  bridge.wxCheckPermission = async () => ({ok:true});
  await $('wxAccount').onchange();
  await tick();
  const enteredKey = 'f'.repeat(64);
  bridge.wxOpen = async (index,key) => {
    assert.equal(index,0);
    assert.equal(key,enteredKey);
    return {...selectedAccount,ok:false,error:'读取库未能初始化（reader_init_failed）'};
  };
  $('wxKey').value = enteredKey;
  await $('wxForm').onsubmit({preventDefault(){}});
  assert.equal($('wxStepVerifyState').textContent,'连接失败');
  assert.match($('wxVerifyNote').textContent,/reader_init_failed/);
  assert.equal($('wxKey').value,'');
  $('wxKey').oninput();
  assert.equal($('wxVerifyNote').textContent,'');
  console.log('WeChat workspace: startup-driven list fetch, thread IPC + bubbles, refresh reuse, retry and account isolation.');
}
main().catch((err)=>{console.error(err);process.exitCode=1;});
